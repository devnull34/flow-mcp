// The Flow tab's lock, notices, submit replies, the job journal, reconciling and idempotency: no browser, no credits.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-phase2-"));
const OUT = join(scratch, "out");
process.env.FLOW_MCP_HOME = join(scratch, "home");
process.env.FLOW_MCP_OUTPUT = OUT;
process.env.FLOW_MCP_PAUSE_MIN_S = "0";
process.env.FLOW_MCP_PAUSE_MAX_S = "0";
process.env.FLOW_MCP_CDP_PORT = "1"; // nothing answers there: no test may reach a real Chrome
after(() => rmSync(scratch, { recursive: true, force: true }));

const { BusyError, NamedMutex } = await import("../dist/mutex.js");
const { AccountFlaggedError, classifyNotice, watchNotices } = await import("../dist/notice-watch.js");
const { armSubmitWatch, classifySubmitReply, isSubmitRequest, mergeReplies } = await import("../dist/submit-watch.js");
const { CreditBudget, JobQueue, markNotCharged, markSubmitted } = await import("../dist/queue.js");
const { JobStore } = await import("../dist/job-store.js");
const { compareComposer, extendedAlready, pickAsset, verifyComposer } = await import("../dist/flow.js");
const { LocalCore, strictInputs } = await import("../dist/core.js");

const params = (extra = {}) => ({ prompt: "p", type: "video", max_credits: 25, output_dir: OUT, file_stem: "scene-01", ...extra });
const until = async (ok) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ok(), "timed out waiting");
};
const settled = (...jobs) => until(() => jobs.every((j) => j.status !== "queued" && j.status !== "running"));
const never = () => new Promise(() => {});
let n = 0;
const newStore = () => {
  const dir = join(scratch, `store-${++n}`);
  return { dir, open: () => new JobStore(join(dir, "jobs"), join(scratch, `stop-${dir.at(-1)}.json`)) };
};
const restored = (store, runner = async () => []) => {
  const queue = new JobQueue(runner, store.open());
  queue.restore();
  return queue;
};
const ID = "0a1b2c3d-1111-4222-8333-444455556666";
const OTHER = "ffffffff-1111-4222-8333-444455556666";

describe("NamedMutex", () => {
  test("run waits its turn, in order, and survives a failure", async () => {
    const tab = new NamedMutex();
    const log = [];
    const job = (name, fails) => tab.run(name, async () => {
      log.push(`${name} in`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`${name} out`);
      if (fails) throw new Error("boom");
    });
    const [a] = await Promise.allSettled([job("a", true), job("b"), job("c")]);
    assert.equal(a.status, "rejected");
    assert.deepEqual(log, ["a in", "a out", "b in", "b out", "c in", "c out"]);
    assert.equal(tab.free, true);
  });
  test("tryRun fails at once with BUSY and who has it", async () => {
    const tab = new NamedMutex();
    let release;
    const held = tab.run("job:ab12", () => new Promise((r) => (release = r)));
    let ran = false;
    await assert.rejects(tab.tryRun("flow_assets", () => (ran = true)), (err) => err instanceof BusyError && err.code === "BUSY" && err.running_tool === "job:ab12");
    assert.equal(ran, false);
    release();
    await held;
    assert.equal(await tab.tryRun("flow_assets", () => 7), 7);
  });
});

describe("the Flow tab in LocalCore", () => {
  test("direct tools answer BUSY while a job runs, and status does not touch the tab", async () => {
    const core = new LocalCore();
    core.runJob = never;
    const { jobs } = await core.edit({ project: "busy", asset: "a", prompt: "b" });
    await until(() => !core.tab.free);
    const busy = (err) => err.code === "BUSY" && err.running_tool === `job:${jobs[0].id}`;
    const calls = {
      assets: () => core.assets({}),
      characters: () => core.characters(),
      download: () => core.download({ project: "busy", assets: ["x"], quality: "original" }),
      trash: () => core.trash({ name: "x" }),
      new_project: () => core.new_project({}),
      character: () => core.character({ name: "x", image: "asset:x" }),
      character_edit: () => core.character_edit({ name: "x" }),
      continue_shot: () => core.continue_shot({ project: "busy", from_asset: "x", prompt: "y", mode: "exact" }),
    };
    for (const [name, call] of Object.entries(calls)) await assert.rejects(call(), busy, name);
    const status = await core.status({ detailed: true });
    assert.equal(status.flow.passive, true);
    assert.equal(status.tab_used_by, `job:${jobs[0].id}`);
  });
});

describe("notices", () => {
  test("classifies what Flow says", () => {
    const cases = {
      "Unusual activity": "account_flagged",
      "We noticed some unusual activity. Please try again later.": "account_flagged",
      PUBLIC_ERROR_UNUSUAL_ACTIVITY: "account_flagged",
      "Suspicious activity detected on your account": "account_flagged",
      "Too many requests": "rate_limited",
      "You have reached your daily limit": "quota_exceeded",
      "Not enough credits": "quota_exceeded",
      "Your session has expired": "auth_required",
      "This prompt might violate our policies": "refused",
    };
    for (const [text, code] of Object.entries(cases)) assert.equal(classifyNotice(text), code, text);
    for (const text of ["Image downloaded", "Privacy policy", "", undefined]) assert.equal(classifyNotice(text), undefined, String(text));
  });
  test("the watcher sees a new toast, not old ones or our own prompt", async () => {
    let showing = ["Unusual activity last week"];
    const prompt = "A detective spots unusual activity in the alley";
    const watch = watchNotices({ evaluate: async () => showing }, prompt, showing, 5);
    showing = [...showing, prompt, `12% ${prompt}`];
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(watch.seen, []);
    showing = ["We noticed unusual activity"];
    await until(() => watch.seen.length);
    watch.stop();
    assert.equal(watch.seen[0].code, "account_flagged");
  });
  test("a flagged account stops the whole queue, also after a restart, until resumed", async () => {
    const store = newStore();
    let runs = 0;
    const flagged = async (job) => {
      runs++;
      markSubmitted(job, 12);
      throw new AccountFlaggedError("Unusual activity");
    };
    const queue = new JobQueue(flagged, store.open());
    const [a, b] = [queue.add(params()), queue.add(params())];
    await settled(a, b);
    assert.deepEqual([a.status, a.charged, a.next_action, a.notice.code], ["failed", "maybe", "reconcile", "account_flagged"]);
    assert.deepEqual([b.status, runs], ["paused", 1]);
    assert.throws(() => queue.add(params()), /queue is stopped/);
    assert.throws(() => queue.retry(b.id), /queue is stopped/);

    const later = restored(store);
    assert.match(later.stopped, /Unusual activity/);
    assert.throws(() => later.add(params()), /queue is stopped/);
    const core = new LocalCore();
    core.queue = later;
    await assert.rejects(core.retry({ force: false }), /queue is stopped/);
    const out = await core.retry({ resume: true });
    assert.deepEqual([out.retried, out.skipped.map((s) => s.id)], [[], [b.id]]);
    assert.equal(later.get(b.id).status, "paused");
    assert.deepEqual((await core.retry({ job_ids: [b.id], force: false })).retried, [b.id]);
    await settled(later.get(b.id));
    assert.equal(restored(store).stopped, null);
  });
});

describe("classifySubmitReply", () => {
  const reply = (body, status = 200, ignore) => classifySubmitReply({ status, body: typeof body === "string" || body === null ? body : JSON.stringify(body) }, ignore);
  test("accepted, with the ids of the results only", () => {
    const body = { media: [{ name: `media/${ID}`, input: { mediaId: OTHER } }] };
    assert.deepEqual(reply(body), { outcome: "accepted", charged: "maybe", media_ids: [ID] });
    assert.deepEqual(reply(")]}'\n" + JSON.stringify(body)).media_ids, [ID]);
    assert.equal(reply({ operations: [{ status: "PENDING" }] }).outcome, "accepted");
  });
  test("an id that was already known is no result", () => {
    assert.deepEqual([reply({ mediaId: ID }, 200, [ID]).outcome, reply({ mediaId: ID }, 200, [ID]).media_ids], ["unknown", []]);
  });
  test("an explicit refusal charged nothing", () => {
    for (const [body, status] of [
      [{ error: { code: 400, status: "INVALID_ARGUMENT", message: "Bad prompt" } }, 400],
      [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota" } }, 429],
      [[{ error: { code: 403, message: "No" } }], 403],
    ]) {
      const out = reply(body, status);
      assert.deepEqual([out.outcome, out.charged], ["refused", "no"], JSON.stringify(body));
    }
  });
  test("everything unclear is unknown and may have been charged", () => {
    const cases = [
      [null, 200], ["", 200], ["<html>", 502], ["[1,2,3]", 200], ["null", 200], [{ ok: true }, 200],
      [null, 400], ["Bad Request", 400], [{ media: [{ name: ID }] }, 500],
      [{ error: { code: 500, status: "INTERNAL", message: "x" } }, 500],
      [{ error: { code: 504, status: "DEADLINE_EXCEEDED" } }, 504],
      [{ error: { code: 409, status: "ALREADY_EXISTS" } }, 409],
      [{ error: "failed" }, 400],
      [{ error: { code: 400, status: "INVALID_ARGUMENT" }, media: [{ name: ID }] }, 400],
    ];
    for (const [body, status] of cases) {
      const out = reply(body, status);
      assert.deepEqual([out.outcome, out.charged], ["unknown", "maybe"], `${status} ${JSON.stringify(body)}`);
    }
  });
  test("several requests: refused only when all of them were", () => {
    const refused = reply({ error: { code: 400, status: "INVALID_ARGUMENT" } }, 400);
    assert.equal(mergeReplies([refused, reply({ mediaId: ID })]).outcome, "accepted");
    assert.equal(mergeReplies([refused], 1).outcome, "unknown");
    assert.equal(mergeReplies([refused, reply(null)]).outcome, "unknown");
    assert.equal(mergeReplies([refused, refused]).outcome, "refused");
    assert.equal(mergeReplies([]).outcome, "unknown");
  });
  test("only a generate POST to Google is watched", () => {
    assert.equal(isSubmitRequest("POST", "https://x.googleapis.com/v1/video:batchAsyncGenerateVideoText"), true);
    for (const [method, url] of [["GET", "https://x.googleapis.com/v1/generate"], ["POST", "https://evilgoogle.com/generate"], ["POST", "https://x.googleapis.com/v1:generateUploadUrl"], ["POST", "https://play.google.com/log"]]) {
      assert.equal(isSubmitRequest(method, url), false, url);
    }
  });
  test("the watcher only listens, and ignores ids that were in the request", async () => {
    const page = new EventEmitter();
    const request = { method: () => "POST", url: () => "https://x.googleapis.com/v1/video:generate", postData: () => JSON.stringify({ start: OTHER }) };
    const seen = [];
    const watch = armSubmitWatch(page, [], (r) => seen.push(r.media_ids));
    page.emit("request", request);
    assert.equal(watch.result().outcome, "unknown");
    page.emit("response", { request: () => request, status: () => 200, text: async () => JSON.stringify({ media: [{ name: ID }, { name: OTHER }] }) });
    await until(() => seen.length);
    assert.deepEqual([watch.result().outcome, seen], ["accepted", [[ID]]]);
    watch.stop();
    assert.equal(page.eventNames().length, 0);
  });
});

describe("composer check", () => {
  const wanted = { model: "Veo 3.1 - Lite", aspect_ratio: "9:16", duration: 8, count: 1, credits: 10, prompt: 'She says "Hi."' };
  const shown = { model: "Veo 3.1 Lite  9:16 x1", aspect_ratio: "9:16", duration: 8, count: 1, credits: 10, prompt: "She says “Hi.”\n" };
  test("passes when everything asked for shows", () => assert.deepEqual(compareComposer(wanted, shown).problems, []));
  test("a wrong or unreadable setting stops the job before Start", async () => {
    const wrong = { model: "Omni 1.2 Flash", aspect_ratio: "16:9", duration: undefined, count: 4, credits: 40, prompt: "old text She says Hi" };
    for (const [key, value] of Object.entries(wrong)) {
      const job = { params: {} };
      await assert.rejects(verifyComposer(job, wanted, async () => ({ ...shown, [key]: value })), new RegExp(`nothing was generated.*${key}:`, "s"), key);
      assert.deepEqual([job.next_action, job.submitted], ["fix_input", undefined]);
    }
  });
  test("settings nobody asked for are not compared; missing references are", () => {
    assert.deepEqual(compareComposer({ prompt: "a fox" }, { prompt: "a fox", duration: 4 }), { matched: ["prompt"], problems: [] });
    assert.equal(compareComposer({ prompt: "a fox", references: 2 }, { prompt: "Pip a fox", references: 1 }).problems.length, 1);
  });
});

describe("job journal", () => {
  test("a job that was still waiting comes back paused and never starts by itself", async () => {
    const store = newStore();
    const [running, waiting] = ((q) => [q.add(params()), q.add(params())])(new JobQueue(never, store.open()));
    assert.deepEqual([running.status, waiting.status], ["running", "queued"]);
    let runs = 0;
    const queue = restored(store, async () => (runs++, []));
    const job = queue.get(waiting.id);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([job.status, job.charged, runs], ["paused", "no", 0]);
    assert.equal(queue.get(running.id).status, "interrupted");
    queue.retry(job.id);
    await settled(job);
    assert.deepEqual([job.status, runs], ["done", 1]);
  });
  test("a job that had pressed Start comes back interrupted and is not run again", async () => {
    const store = newStore();
    const job = new JobQueue((j) => (markSubmitted(j, 12), never()), store.open()).add(params());
    // On disk before the click would have happened.
    const onDisk = JSON.parse(readFileSync(join(store.dir, "jobs", `${job.id}.json`), "utf8"));
    assert.deepEqual([onDisk.phase, onDisk.submitted, onDisk.charged, onDisk.spent_credits], ["submit_attempted", true, "maybe", 12]);
    const queue = restored(store);
    const back = queue.get(job.id);
    assert.deepEqual([back.status, back.charged, back.next_action], ["interrupted", "maybe", "reconcile"]);
    assert.throws(() => queue.retry(job.id), /may have been charged/);
  });
  test("a forced rerun that was still waiting is interrupted, not paused", async () => {
    const store = newStore();
    const saved = { id: "forced", status: "queued", submitted: true, charged: "maybe", params: params(), files: [], attempts: 1, createdAt: new Date().toISOString() };
    store.open().save(saved);
    assert.equal(restored(store).get("forced").status, "interrupted");
  });
  test("nothing is submitted when the record cannot be written", async () => {
    let full = false;
    const store = { save: () => { if (full) throw new Error("disk full"); }, saveStop() {}, loadStop: () => null, load: () => [] };
    const budget = new CreditBudget(20);
    let clicked = false;
    const job = new JobQueue(async (j) => { full = true; markSubmitted(j, 12); clicked = true; return []; }, store).add(params({ budget }));
    await settled(job);
    assert.deepEqual([clicked, job.status, job.charged, job.submitted, budget.remaining], [false, "failed", "no", false, 20]);
  });
  test("writes leave no temporary files, and a broken record does not stop the rest", async () => {
    const store = newStore();
    const job = new JobQueue(async (j) => (markSubmitted(j, 12), ["a.mp4"]), store.open()).add(params());
    await settled(job);
    assert.deepEqual(readdirSync(join(store.dir, "jobs")), [`${job.id}.json`]);
    writeFileSync(join(store.dir, "jobs", "broken.json"), "{");
    const queue = restored(store);
    assert.deepEqual([queue.list().length, queue.recent().length, queue.get(job.id).charged], [1, 0, "yes"]);
  });
  test("old settled records go, uncertain ones stay", () => {
    const store = newStore();
    const base = { params: params(), files: [], attempts: 1, createdAt: "2020-01-01T00:00:00.000Z" };
    store.open().save({ ...base, id: "old", status: "done", charged: "yes" });
    store.open().save({ ...base, id: "unsure", status: "failed", charged: "maybe", submitted: true });
    assert.deepEqual(restored(store).list().map((j) => j.id), ["unsure"]);
    assert.equal(existsSync(join(store.dir, "jobs", "old.json")), false);
  });
  test("a call's budget is shared again after a restart", async () => {
    const store = newStore();
    const budget = new CreditBudget(30);
    const queue = new JobQueue((j) => (markSubmitted(j, 12), never()), store.open());
    const [a, b, c] = [queue.add(params({ budget })), queue.add(params({ budget })), queue.add(params({ budget }))];
    const back = restored(store);
    assert.equal(back.get(b.id).params.budget.remaining, 18);
    assert.equal(back.get(b.id).params.budget, back.get(c.id).params.budget);
    assert.equal(back.get(a.id).status, "interrupted");
  });
});

describe("idempotency_key", () => {
  const make = (runner, store) => {
    const core = new LocalCore();
    core.queue = new JobQueue(runner, store);
    return core;
  };
  test("a repeated call returns the same jobs, also after a restart", async () => {
    const store = newStore();
    const core = make(async (j) => (markSubmitted(j, 12), []), store.open());
    const call = { project: "idem", idempotency_key: "k", scenes: [{ type: "video", prompt: "a" }, { type: "video", prompt: "b" }] };
    const first = await core.generate(call);
    const again = await core.generate(call);
    const ids = first.jobs.map((j) => j.id);
    assert.deepEqual([again.jobs.map((j) => j.id), again.reused, core.queue.list().length], [ids, ids, 2]);
    await settled(...core.queue.list());
    const later = make(async () => [], undefined);
    later.queue = restored(store);
    assert.deepEqual((await later.generate(call)).reused, ids);
  });
  test("edit, extend and continue honour it, before touching the tab", async () => {
    const core = make(never);
    for (const [method, args] of [["edit", { asset: "a" }], ["extend", { asset: "a", seconds: 8, max_credits: 25 }], ["continue_shot", { from_asset: "a", mode: "exact", force: true }]]) {
      const call = { project: "idem2", prompt: "x", idempotency_key: method, ...args };
      const first = await core[method](call);
      assert.deepEqual((await core[method]({ ...call, force: undefined })).reused, [first.jobs[0].id], method);
    }
  });
  test("only a job that never submitted anything is made anew", async () => {
    const outcomes = { before: [() => {}, false], after: [(j) => markSubmitted(j, 12), true], refunded: [(j) => (markSubmitted(j, 12), markNotCharged(j)), false] };
    for (const [name, [act, reused]] of Object.entries(outcomes)) {
      const queue = new JobQueue(async (j) => { act(j); throw new Error("x"); });
      const job = queue.add(params(), "k");
      await settled(job);
      assert.equal(queue.add(params(), "k") === job, reused, name);
    }
  });
  test("the paid tools accept it, and expected_seconds", () => {
    strictInputs.generate.parse({ project: "p", idempotency_key: "k", scenes: [{ prompt: "a" }] });
    strictInputs.edit.parse({ project: "p", asset: "a", prompt: "b", acknowledge_cost: true, idempotency_key: "k" });
    strictInputs.extend.parse({ project: "p", asset: "a", prompt: "b", idempotency_key: "k", expected_seconds: 14 });
    strictInputs.continue_shot.parse({ project: "p", from_asset: "a", prompt: "b", acknowledge_cost: true, idempotency_key: "k" });
  });
  test("a clip that already has the target length is not extended", () => {
    assert.equal(extendedAlready(6, 14), undefined);
    assert.equal(extendedAlready(11, 14), undefined);
    assert.match(extendedAlready(14, 14), /already 14 s/);
    assert.match(extendedAlready(13, 14), /already 13 s/);
    assert.match(extendedAlready(undefined, 14), /could not be checked/);
  });
});

describe("flow_reconcile", () => {
  const uncertain = async (media_ids, found) => {
    const core = new LocalCore();
    let runs = 0;
    core.queue = new JobQueue(async (j) => { runs++; markSubmitted(j, 12); j.media_ids = media_ids; throw new Error("Timed out"); });
    const saved = [];
    core.media = { find: async () => found, save: async (matches) => (saved.push(...matches), ["clip.mp4"]) };
    const job = core.queue.add(params());
    await settled(job);
    return { core, job, saved, runs: () => runs };
  };
  const candidates = [{ name: "A likely clip", kind: "video", id: OTHER }];
  test("picks nothing without an exact id match", async () => {
    for (const ids of [undefined, [ID]]) {
      const { core, job, saved, runs } = await uncertain(ids, { matches: [], candidates });
      const out = await core.reconcile({ job_id: job.id });
      assert.deepEqual([out.reconciled, out.candidates], [false, [{ name: "A likely clip", kind: "video" }]]);
      assert.deepEqual([job.status, job.charged, saved.length, runs()], ["failed", "maybe", 0, 1]);
    }
  });
  test("a match is downloaded and the job is done, without running again", async () => {
    const { core, job, saved, runs } = await uncertain([ID], { matches: [{ id: ID, name: "x" }], candidates });
    assert.equal((await core.reconcile({ job_id: job.id })).reconciled, true);
    assert.deepEqual([job.status, job.charged, job.next_action, job.files, saved.length, runs()], ["done", "yes", undefined, ["clip.mp4"], 1, 1]);
  });
  test("a job that was never submitted has nothing to find", async () => {
    const core = new LocalCore();
    core.queue = new JobQueue(async () => { throw new Error("no"); });
    const job = core.queue.add(params());
    await settled(job);
    await assert.rejects(core.reconcile({ job_id: job.id }), /never submitted/);
  });
});

describe("pickAsset", () => {
  const video = (name, id) => ({ name, id, kind: "video" });
  const assets = [video("Boat at dawn"), video("Boat at dusk", ID), { name: "Boat still", kind: "image" }, video("Fox")];
  test("an ambiguous start throws and lists the matches", () => {
    assert.throws(() => pickAsset(assets, "boat"), /ambiguous.*2 videos.*"Boat at dawn", "Boat at dusk"/);
  });
  test("exact title, id and a start only one has", () => {
    assert.equal(pickAsset([...assets, video("Boat")], "Boat").name, "Boat");
    assert.equal(pickAsset(assets, ID).name, "Boat at dusk");
    assert.equal(pickAsset(assets, "fo").name, "Fox");
    assert.throws(() => pickAsset(assets, "Boat still"), /No video whose title/);
  });
});
