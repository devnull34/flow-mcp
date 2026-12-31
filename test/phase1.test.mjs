// Charge safety, spending caps, media diffing and local-server faults: no browser, no credits. Run with `npm test`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-phase1-"));
const OUT = join(scratch, "out");
process.env.FLOW_MCP_HOME = join(scratch, "home");
process.env.FLOW_MCP_OUTPUT = OUT;
process.env.FLOW_MCP_PAUSE_MIN_S = "0";
process.env.FLOW_MCP_PAUSE_MAX_S = "0";
delete process.env.GEMINI_API_KEY;
after(() => rmSync(scratch, { recursive: true, force: true }));

const { CreditBudget, JobQueue, markNotCharged, markSubmitted, parseCredits } = await import("../dist/queue.js");
const { freshMedia, isContinuationQuestion } = await import("../dist/flow.js");
const { LocalCore, narrateHere, projectDir, reserveNarration, strictInputs } = await import("../dist/core.js");
const { parseRange, sendMedia } = await import("../dist/server.js");
const { isHeadlessUserAgent, wantsHeadless } = await import("../dist/chrome.js");

const params = (extra = {}) => ({ prompt: "p", type: "video", max_credits: 25, output_dir: OUT, file_stem: "scene-01", ...extra });
const settled = async (...jobs) => {
  for (let i = 0; i < 400 && jobs.some((j) => j.status === "queued" || j.status === "running"); i++) await new Promise((r) => setTimeout(r, 5));
};
const fail = (message, first) => async (job) => {
  first?.(job);
  throw new Error(message);
};

describe("charge outcome", () => {
  const outcome = async (runner, p) => {
    const job = new JobQueue(runner).add(params(p));
    await settled(job);
    return job;
  };
  test("a failure before the submit charged nothing", async () => {
    const job = await outcome(fail("picker did not open"));
    assert.deepEqual([job.status, job.charged, job.next_action, job.submitted], ["failed", "no", "retry", false]);
  });
  test("a pre-submit failure says what to fix", async () => {
    assert.equal((await outcome(fail("Not signed in. Run `npm run login`"))).next_action, "reauth");
    assert.equal((await outcome(fail("Flow quotes 30 credits for this scene, above max_credits=25."))).next_action, "fix_input");
    assert.equal((await outcome(fail("Signed in, but no project is open."))).next_action, "retry");
  });
  test("any failure after the submit may have been charged", async () => {
    const job = await outcome(fail("Timed out", (j) => markSubmitted(j, 12)));
    assert.deepEqual([job.charged, job.next_action, job.submitted, job.spent_credits], ["maybe", "reconcile", true, 12]);
  });
  test("Flow's own 'not charged' clears it and refunds the budget", async () => {
    const budget = new CreditBudget(20);
    const refused = (j) => {
      markSubmitted(j, 12);
      markNotCharged(j, "fix_input");
    };
    const job = await outcome(fail("refused", refused), { budget });
    assert.deepEqual([job.charged, job.next_action, job.submitted, job.spent_credits], ["no", "fix_input", false, 0]);
    assert.equal(budget.remaining, 20);
  });
  test("a finished job reports yes, no or maybe by what it spent", async () => {
    const spend = (n) => outcome(async (j) => (markSubmitted(j, n), []));
    assert.equal((await spend(12)).charged, "yes");
    assert.equal((await spend(0)).charged, "no");
    assert.equal((await spend(undefined)).charged, "maybe");
  });
});

describe("retry", () => {
  test("refuses a submitted job unless forced", async () => {
    let runs = 0;
    const queue = new JobQueue(fail("Timed out", (j) => (runs++, markSubmitted(j, 12))));
    const job = queue.add(params());
    await settled(job);
    assert.throws(() => queue.retry(job.id), /flow_assets.*flow_download.*force: true/s);
    assert.equal(job.status, "failed");
    assert.equal(runs, 1);
    queue.retry(job.id, true);
    await settled(job);
    assert.equal(runs, 2);
  });
  test("refuses charged: maybe even without the submitted flag", async () => {
    const queue = new JobQueue(fail("x"));
    const job = queue.add(params());
    await settled(job);
    job.charged = "maybe";
    assert.throws(() => queue.retry(job.id), /may have been charged/);
  });
  test("forced, then cancelled before it runs: still not safe to run", async () => {
    const queue = new JobQueue(fail("Timed out", (j) => markSubmitted(j, 12)));
    const [a, b] = [queue.add(params()), queue.add(params())];
    await settled(a, b);
    queue.retry(a.id, true);
    queue.retry(b.id, true);
    queue.cancel(b.id);
    assert.throws(() => queue.retry(b.id), /may have been charged/);
    await settled(a);
  });

  const twoFailed = async () => {
    const core = new LocalCore();
    const queue = new JobQueue(fail("boom", (j) => j.params.file_stem === "paid" && markSubmitted(j, 12)));
    core.queue = queue;
    const [safe, paid] = [queue.add(params({ file_stem: "safe" })), queue.add(params({ file_stem: "paid" }))];
    await settled(safe, paid);
    return { core, safe, paid };
  };
  test("bulk retry runs the safe jobs and lists the rest, even with force", async () => {
    for (const force of [false, true]) {
      const { core, safe, paid } = await twoFailed();
      const out = await core.retry({ force });
      assert.deepEqual(out.retried, [safe.id]);
      assert.deepEqual(out.skipped.map((s) => s.id), [paid.id]);
      assert.match(out.skipped[0].reason, /may have been charged/);
      await settled(safe, paid);
      assert.equal(paid.attempts, 1);
    }
  });
  test("naming an unsafe job refuses the whole list; force runs it", async () => {
    const { core, safe, paid } = await twoFailed();
    await assert.rejects(core.retry({ job_ids: [safe.id, paid.id], force: false }), /Nothing was queued/);
    assert.equal(safe.attempts, 1);
    assert.deepEqual((await core.retry({ job_ids: [paid.id], force: true })).retried, [paid.id]);
    await settled(paid);
    assert.equal(paid.attempts, 2);
  });
  test("a finished free batch can still remake its failed images", async () => {
    const core = new LocalCore();
    const queue = new JobQueue(async (j) => {
      markSubmitted(j);
      if (!j.params.agent_numbers) j.failed_scenes = [2];
      return [];
    });
    core.queue = queue;
    const batch = queue.add(params({ type: "image", agent_scenes: ["a", "b"] }));
    await settled(batch);
    const out = await core.retry({ force: false });
    assert.equal(out.retried.length, 1);
    const again = queue.get(out.retried[0]);
    assert.deepEqual([again.params.agent_scenes, again.params.agent_numbers], [["b"], [2]]);
    await settled(again);
  });
});

describe("parseCredits", () => {
  test("reads plain and comma-grouped numbers", () => {
    const cases = { "1,200 credits": 1200, "25": 25, "1 credit": 1, "0 credits": 0, "12,345 Google Flow credits": 12345 };
    for (const [text, n] of Object.entries(cases)) assert.equal(parseCredits(text), n, text);
  });
  test("returns null for anything unclear", () => {
    for (const text of ["", "Add AI credits", "1,20 credits", "1.200 credits", "12 or 15 credits", "-5 credits"]) assert.equal(parseCredits(text), null, text);
  });
});

describe("CreditBudget (max_total_credits)", () => {
  test("shrinks with every submit and refuses what no longer fits", () => {
    const b = new CreditBudget(30);
    b.spend(12);
    b.spend(12);
    assert.equal(b.remaining, 6);
    assert.throws(() => b.spend(12), /only 6 of max_total_credits=30/);
    b.spend(6);
    assert.equal(b.remaining, 0);
    b.spend(0);
  });
  test("fails closed on an unreadable quote", () => {
    for (const quote of [null, undefined, NaN]) assert.throws(() => new CreditBudget(100).spend(quote), /Could not read/);
  });
  test("a job over budget stops before it counts as submitted", async () => {
    const budget = new CreditBudget(20);
    const queue = new JobQueue(async (j) => (markSubmitted(j, 12), []));
    const [a, b] = [queue.add(params({ budget })), queue.add(params({ budget }))];
    await settled(a, b);
    assert.deepEqual([a.charged, b.status, b.charged, b.next_action, b.submitted], ["yes", "failed", "no", "fix_input", false]);
    assert.equal(b.spent_credits, undefined);
  });
  test("generate shares one budget across its scenes", async () => {
    const core = new LocalCore();
    core.queue = new JobQueue(async () => []);
    const scenes = [{ type: "video", prompt: "a" }, { type: "video", prompt: "b" }];
    await core.generate({ project: "budget", max_total_credits: 30, scenes });
    const [a, b] = core.queue.list();
    assert.equal(a.params.budget.total, 30);
    assert.equal(a.params.budget, b.params.budget);
    await settled(a, b);
  });
});

describe("freshMedia", () => {
  const tile = (id, extra = {}) => ({ id, kind: "video", label: "", busy: false, failed: false, ...extra });
  const fresh = (tiles, had, kind = "video") => freshMedia({ evaluate: async () => tiles }, had, kind);
  const A = "title:Woman climbing wall";
  test("finds a new video that shares an existing title", async () => {
    assert.deepEqual(await fresh([tile(A), tile("title:B"), tile(A)], ["title:B", A]), [A]);
  });
  test("ignores existing videos, however many share a title", async () => {
    assert.deepEqual(await fresh([tile(A), tile(A)], [A, A]), []);
  });
  test("a new one still rendering is not mistaken for the finished old one", async () => {
    assert.deepEqual(await fresh([tile(A, { busy: true }), tile(A)], [A]), []);
  });
  test("two new takes with one title both count", async () => {
    assert.deepEqual(await fresh([tile(A), tile(A)], []), [A, A]);
  });
  test("media ids are new only when never seen; uploads and wrong kinds are skipped", async () => {
    const tiles = [tile("u1", { label: "fm-ab-start.png" }), tile("i1", { kind: "image" }), tile("v1"), tile("v0")];
    assert.deepEqual(await fresh(tiles, ["v0"]), ["v1"]);
  });
});

describe("projectDir", () => {
  test("refuses names that are not a folder of their own", () => {
    for (const name of ["..", ".", "...", ""]) assert.throws(() => projectDir(name), /not a usable project name/, name);
  });
  test("keeps everything else inside the films folder", () => {
    for (const name of ["HotelPromo", "../../etc", "..\\x", "C:\\Windows", "a b"]) assert.equal(resolve(projectDir(name), ".."), resolve(OUT), name);
  });
});

describe("unknown options", () => {
  const scene = { type: "video", prompt: "a" };
  test("a misspelled max_credit is refused on a scene and on the call", () => {
    assert.throws(() => strictInputs.generate.parse({ project: "p", scenes: [{ ...scene, max_credit: 0 }] }), /max_credit/);
    assert.throws(() => strictInputs.generate.parse({ project: "p", max_credit: 0, scenes: [scene] }), /max_credit/);
    assert.throws(() => strictInputs.extend.parse({ project: "p", asset: "a", prompt: "b", max_credit: 0 }), /max_credit/);
  });
  test("valid calls still pass, with defaults filled in", () => {
    const out = strictInputs.generate.parse({ project: "p", max_credits: 5, max_total_credits: 40, scenes: [{ ...scene, max_credits: 3, duration: 8 }] });
    assert.equal(out.scenes[0].retries, 1);
    assert.equal(strictInputs.retry.parse({}).force, false);
    strictInputs.edit.parse({ project: "p", asset: "a", prompt: "b", acknowledge_cost: true });
    strictInputs.continue_shot.parse({ project: "p", from_asset: "a", prompt: "b", acknowledge_cost: true });
    strictInputs.agent.parse({ project: "p", scenes: ["a"], references: [{ image: "asset:x", name: "x", kind: "place" }] });
  });
});

describe("sendMedia", () => {
  const dir = join(OUT, "media");
  let server, base;
  before(async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ten.mp4"), "0123456789");
    writeFileSync(join(dir, "empty.mp4"), "");
    server = createServer((req, res) => sendMedia(req, res, join(dir, req.url.slice(1))));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  const get = async (name, range) => {
    const res = await fetch(`${base}/${name}`, { headers: range ? { range } : {} });
    return [res.status, res.headers.get("content-range"), await res.text()];
  };
  test("a range past the end answers 416 and the server lives on", async () => {
    assert.deepEqual(await get("ten.mp4", "bytes=50-"), [416, "bytes */10", ""]);
    assert.deepEqual(await get("ten.mp4"), [200, null, "0123456789"]);
  });
  test("bytes=-3 is the last three bytes", async () => {
    assert.deepEqual(await get("ten.mp4", "bytes=-3"), [206, "bytes 7-9/10", "789"]);
    assert.deepEqual(await get("ten.mp4", "bytes=-50"), [206, "bytes 0-9/10", "0123456789"]);
  });
  test("ordinary ranges", async () => {
    assert.deepEqual(await get("ten.mp4", "bytes=2-4"), [206, "bytes 2-4/10", "234"]);
    assert.deepEqual(await get("ten.mp4", "bytes=8-99"), [206, "bytes 8-9/10", "89"]);
  });
  test("backwards, empty and malformed ranges answer 416", async () => {
    for (const r of ["bytes=5-2", "bytes=-", "bytes=-0", "bytes=a-b"]) assert.equal((await get("ten.mp4", r))[0], 416, r);
    assert.equal(parseRange("items=0-1", 10), undefined);
  });
  test("an empty file", async () => {
    assert.deepEqual(await get("empty.mp4"), [200, null, ""]);
    assert.deepEqual(await get("empty.mp4", "bytes=0-"), [416, "bytes */0", ""]);
  });
  test("a folder is not a file", async () => {
    mkdirSync(join(dir, "folder.mp4"));
    assert.equal((await get("folder.mp4"))[0], 404);
  });
});

describe("narration files", () => {
  test("skips names that are taken, even when its first guess is stale", () => {
    const dir = join(OUT, "voices");
    mkdirSync(dir, { recursive: true });
    for (const n of ["01", "02"]) writeFileSync(join(dir, `narration-${n}.m4a`), "take");
    assert.equal(reserveNarration(dir, 1), join(dir, "narration-03.m4a"));
    assert.equal(reserveNarration(dir), join(dir, "narration-04.m4a"));
  });
  test("a failed take leaves no placeholder behind", async () => {
    await assert.rejects(narrateHere({ project: "failed-take", engine: "kokoro", text: "hi", voice: "nobody" }), /no voice "nobody"/);
    assert.ok(existsSync(join(OUT, "failed-take")));
    assert.deepEqual(readdirSync(join(OUT, "failed-take")), []);
  });
});

describe("isContinuationQuestion", () => {
  const own = 'Use I2V, Flow\'s first frame animation tool. Do not use R2V. She asks "Would you like some tea?" and waits.';
  const was = "All media\nNeed help?";
  const ask = (now, busy = false) => isContinuationQuestion(`${was}\n${now}`, was, own, busy);
  test("ignores our own prompt, whole or cut short, and what was there before", () => {
    assert.equal(ask(own), false);
    assert.equal(ask(`You: ${own}`), false);
    assert.equal(ask('Use I2V, Flow\'s first frame animation tool. Do not use R2V. She asks "Would you like some…'), false);
    assert.equal(ask(""), false);
  });
  test("ignores a bare I2V or R2V and the prompt box's placeholder", () => {
    assert.equal(ask("Using I2V now."), false);
    assert.equal(ask("What do you want to create?"), false);
    assert.equal(ask("What's next?"), false);
  });
  test("finds a new question, but not while Flow is working", () => {
    for (const q of ["Would you like to use I2V or R2V", "Which do you prefer: the frame or the avatar", "Do you want me to go on", "Shall I use the avatar?"]) {
      assert.equal(ask(`${own}\n${q}`), true, q);
      assert.equal(ask(`${own}\n${q}`, true), false, q);
    }
  });
});

describe("Chrome window", () => {
  test("visible unless FLOW_MCP_HEADLESS=1, and FLOW_MCP_HEADED=1 wins", () => {
    assert.equal(wantsHeadless({}), false);
    assert.equal(wantsHeadless({ FLOW_MCP_HEADLESS: "0" }), false);
    assert.equal(wantsHeadless({ FLOW_MCP_HEADLESS: "1" }), true);
    assert.equal(wantsHeadless({ FLOW_MCP_HEADLESS: "1", FLOW_MCP_HEADED: "1" }), false);
  });
  test("recognises a windowless Chrome", () => {
    assert.equal(isHeadlessUserAgent("Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/143.0.0.0 Safari/537.36"), true);
    assert.equal(isHeadlessUserAgent("Mozilla/5.0 (Windows NT 10.0) Chrome/143.0.0.0 Safari/537.36"), false);
  });
});
