// Owner health and tasks, taking over from a dead owner, no-spend, dry run, compact status, the profile lock and flow_doctor:
// no browser, no credits. Everything runs on scratch folders and ports of its own.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const freePort = () =>
  new Promise((ok) => {
    const s = createSocket().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-phase4-"));
const PORT = await freePort();
const env = {
  FLOW_MCP_HOME: join(scratch, "home"),
  FLOW_MCP_OUTPUT: join(scratch, "out"),
  FLOW_MCP_PORT: String(PORT),
  FLOW_MCP_CDP_PORT: "1", // nothing answers there: no test may reach a real Chrome
  FLOW_MCP_CHROME: join(scratch, "no-chrome"),
  FLOW_MCP_PAUSE_MIN_S: "0",
  FLOW_MCP_PAUSE_MAX_S: "0",
  FLOW_MCP_FFMPEG: join(scratch, "no-ffmpeg"),
  FLOW_MCP_FFPROBE: join(scratch, "no-ffprobe"),
};
Object.assign(process.env, env);
for (const name of ["FLOW_MCP_NO_SPEND", "FLOW_MCP_REMOTE_CHROME", "FLOW_MCP_CDP_URL"]) delete process.env[name];
const children = [];
after(() => {
  for (const c of children) c.kill();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
});

const { chromeIsElsewhere, reachChrome } = await import("../dist/chrome.js");
const { LocalCore, jobList, strictInputs } = await import("../dist/core.js");
const { success, failure } = await import("../dist/envelope.js");
const { FlowError, describeError } = await import("../dist/errors.js");
const { BusyError } = await import("../dist/mutex.js");
const { readLock, takeLock } = await import("../dist/platform.js");
const { JobQueue, markSubmitted } = await import("../dist/queue.js");
const { RemoteCore, ownerIsGone } = await import("../dist/remote.js");
const { TaskRegistry, closeServer, startServer } = await import("../dist/server.js");
const { tabAnswers } = await import("../dist/doctor.js");
const { VERSION } = await import("../dist/version.js");

const until = async (ok, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (await ok()) return;
  assert.fail("timed out waiting");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scene = (extra = {}) => ({ type: "video", prompt: "a", ...extra });
const makeCore = (runner = async () => []) => {
  const core = new LocalCore();
  core.queue = new JobQueue(runner);
  return core;
};
const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;

describe("version", () => {
  test("comes from package.json, whose main is the built entry", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(VERSION, pkg.version);
    assert.ok(existsSync(new URL(`../${pkg.main}`, import.meta.url)));
    for (const file of ["plugin.json", ".claude-plugin/plugin.json", "package-lock.json"]) {
      assert.equal(JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")).version, pkg.version, file);
    }
  });
});

describe("owner and client", () => {
  // The one server of this test process, with slow methods standing in for Flow.
  const core = makeCore();
  let release;
  core.assets = () => new Promise((ok) => (release = ok));
  core.characters = async () => { throw new BusyError("job:ab12"); };
  core.trash = async () => { await sleep(1200); throw new FlowError("SOME_CODE", "went wrong", { charged: "no", next_action: "fix_input" }); };
  const base = `http://127.0.0.1:${PORT}`;
  const headers = () => ({ "content-type": "application/json", "x-flow-token": readFileSync(join(env.FLOW_MCP_HOME, "token"), "utf8") });
  const post = (method, extra = {}, body = {}) => fetch(`${base}/api/${method}`, { method: "POST", headers: { ...headers(), ...extra }, body: JSON.stringify(body) });

  test("health says version, pid and busy", async () => {
    assert.equal(await startServer(core), "owner");
    const health = async () => (await fetch(`${base}/api/health`)).json();
    const h = await health();
    assert.deepEqual([h.name, h.version, h.pid, h.busy], ["flow-mcp", VERSION, process.pid, false]);
    let done;
    const held = core.tab.run("job:x", () => new Promise((r) => (done = r)));
    assert.equal((await health()).busy, true);
    done();
    await held;
  });

  test("slow work answers with a task id, and polling brings the result", async () => {
    const res = await post("assets", { "x-flow-async": "1" });
    const { task_id, status } = await res.json();
    assert.deepEqual([res.status, status], [202, "running"]);
    const poll = async (id = task_id) => (await fetch(`${base}/api/tasks/${id}`, { headers: headers() })).json();
    assert.equal((await poll()).status, "running");
    release([{ name: "Fox" }]);
    await until(async () => (await poll()).status === "done");
    // Still there afterwards, in case the answer was lost.
    assert.deepEqual((await poll()).result, [{ name: "Fox" }]);
    assert.equal((await poll("owner-nope")).code, "NO_SUCH_TASK");
    assert.equal((await fetch(`${base}/api/tasks/${task_id}`)).status, 401);
  });

  test("a client gets the results and the errors of quick and slow calls alike", async () => {
    const remote = new RemoteCore();
    release = undefined;
    const slow = remote.assets({});
    await until(() => release);
    setTimeout(() => release(["late"]), 1300);
    assert.deepEqual(await slow, ["late"]);
    assert.ok(Array.isArray(await remote.techniques({})));
    await assert.rejects(remote.characters(), (e) => e instanceof BusyError && e.running_tool === "job:ab12");
    await assert.rejects(remote.trash({ name: "x" }), (e) => e.code === "SOME_CODE" && e.details.next_action === "fix_input");
    await assert.rejects(remote.trash({}), (e) => e.code === "BAD_INPUT");
  });

  test("a closing owner finishes its job, starts nothing new, then lets the port go", async () => {
    let finish;
    core.queue = new JobQueue(() => new Promise((ok) => (finish = () => ok(["a.mp4"]))));
    const { jobs: [first, second] } = await core.generate({ project: "closing", scenes: [scene(), scene()] });
    const closed = closeServer();
    const remote = new RemoteCore(() => assert.fail("must not take over from an owner that still answers"));
    await assert.rejects(remote.generate({ project: "closing", scenes: [scene()] }), (e) => e.code === "OWNER_CLOSING" && e.details.charged === "no");
    assert.equal((await remote.status({ detailed: false })).jobs.length, 2);
    finish();
    await closed;
    assert.deepEqual([core.queue.get(first.id).status, core.queue.get(second.id).status], ["done", "paused"]);
    await assert.rejects(fetch(`${base}/api/health`), ownerIsGone);
  });

  test("only a refused connection makes a client take over, once", async () => {
    const local = makeCore();
    let takeovers = 0;
    const remote = new RemoteCore(async () => (takeovers++, { role: "owner", core: local }));
    const [status] = await Promise.all([remote.status({ detailed: false }), remote.techniques({})]);
    assert.deepEqual([status.jobs, takeovers], [[], 1]);
  });

  test("an error answer or a lost connection never makes it take over", async () => {
    const answers = { health: (res) => res.end(JSON.stringify({ name: "flow-mcp", features: ["tasks", "dry_run"] })), generate: (res) => (res.statusCode = 500, res.end("{}")) };
    const owner = createServer((req, res) => answers[req.url.split("/").pop()](res)).listen(PORT, "127.0.0.1");
    await new Promise((r) => owner.once("listening", r));
    try {
      const remote = new RemoteCore(() => assert.fail("took over"));
      const call = { project: "p", scenes: [scene()] };
      await assert.rejects(remote.generate(call), /answered 500/);
      answers.generate = (res) => res.destroy();
      await assert.rejects(remote.generate(call), (e) => e.code === "OUTCOME_UNKNOWN" && e.details.charged === "maybe" && e.details.next_action === "reconcile");
      await assert.rejects(remote.generate({ ...call, dry_run: true }), (e) => e.details.charged === "no");
      // An owner that would drop the flag must never see a dry run.
      answers.health = (res) => res.end(JSON.stringify({ name: "flow-mcp", features: [] }));
      answers.generate = () => assert.fail("handed over");
      await assert.rejects(remote.generate({ ...call, dry_run: true }), /older version without dry_run/);
    } finally {
      owner.closeAllConnections();
      await new Promise((r) => owner.close(r));
    }
  });
});

describe("TaskRegistry", () => {
  test("quick work comes back finished; failures keep code and details", async () => {
    const tasks = new TaskRegistry();
    assert.deepEqual((await tasks.start(Promise.resolve(7))).result, 7);
    const failed = await tasks.start(Promise.reject(new Error("Timed out waiting for Flow")), true);
    assert.deepEqual([failed.status, failed.code, failed.details.charged], ["failed", "TIMEOUT", "maybe"]);
  });
});

describe("the MCP process", () => {
  const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const start = (extra) => {
    const child = spawn(process.execPath, [entry], { env: { ...process.env, ...env, ...extra }, stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    let buffer = "";
    const waiting = new Map();
    child.stdout.on("data", (d) => {
      buffer += d;
      for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) {
        const msg = JSON.parse(buffer.slice(0, i));
        waiting.get(msg.id)?.(msg.result);
      }
    });
    let id = 0;
    const send = (method, params) => new Promise((ok) => (waiting.set(++id, ok), child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)));
    const ready = send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    return { child, ready, tool: (name, args = {}) => send("tools/call", { name, arguments: args }), exited: new Promise((r) => child.once("exit", r)) };
  };

  test("ends with its app, and a client then takes over; answers carry the envelope", async () => {
    const extra = { FLOW_MCP_PORT: String(await freePort()), FLOW_MCP_HOME: join(scratch, "home-mcp"), FLOW_MCP_NO_SPEND: "1" };
    const owner = start(extra);
    assert.equal((await owner.ready).serverInfo.version, VERSION);
    const client = start(extra);
    await client.ready;
    const ownerPid = async () => (await client.tool("flow_doctor")).structuredContent.details.owner?.pid;
    assert.equal(await ownerPid(), owner.child.pid);

    const ok = (await client.tool("flow_techniques", { category: "camera" })).structuredContent;
    assert.deepEqual([ok.ok, ok.code, Array.isArray(ok.details)], [true, "OK", true]);
    const refused = await client.tool("flow_generate", { project: "p", scenes: [{ prompt: "a" }] });
    assert.deepEqual([refused.isError, refused.structuredContent.ok, refused.structuredContent.code, refused.structuredContent.details.charged], [true, false, "NO_SPEND", "no"]);
    assert.equal(JSON.parse(refused.content[0].text).code, "NO_SPEND");

    owner.child.stdin.end();
    assert.equal(await owner.exited, 0);
    assert.equal((await client.tool("flow_status", { detailed: false })).structuredContent.ok, true);
    assert.equal(await ownerPid(), client.child.pid);
    client.child.stdin.end();
    assert.equal(await client.exited, 0);
  });
});

describe("error envelope", () => {
  test("a timeout is never offered as safe to run again", () => {
    for (const err of [new Error("locator.click: Timeout 30000ms exceeded"), new DOMException("The operation timed out.", "TimeoutError"), new Error("Timed out waiting")]) {
      assert.deepEqual(describeError(err, true).details, { charged: "maybe", next_action: "reconcile", phase: "unknown" });
      assert.notEqual(describeError(err).details.next_action, "retry");
    }
  });
  test("success and failure have one shape, next to the readable text", () => {
    const good = success({ a: 1 }, { b: 2 });
    assert.deepEqual(good.structuredContent, { ok: true, code: "OK", message: "", details: { a: 1, b: 2 } });
    assert.deepEqual(JSON.parse(good.content[0].text), { a: 1, b: 2 });
    const bad = failure(new BusyError("job:1"));
    assert.deepEqual([bad.isError, bad.structuredContent.code, bad.structuredContent.details.running_tool], [true, "BUSY", "job:1"]);
    assert.equal(success({ still_working: true, note: "n" }).structuredContent.code, "STILL_WORKING");
  });
});

describe("FLOW_MCP_NO_SPEND=1", () => {
  afterEach(() => void delete process.env.FLOW_MCP_NO_SPEND);
  const calls = (core, extra = {}) => ({
    generate: () => core.generate({ project: "ns", scenes: [scene()], ...extra }),
    edit: () => core.edit({ project: "ns", asset: "a", prompt: "b", ...extra }),
    extend: () => core.extend({ project: "ns", asset: "a", prompt: "b", seconds: 8, max_credits: 25, ...extra }),
    continue_shot: () => core.continue_shot({ project: "ns", from_asset: "a", prompt: "b", mode: "exact", ...extra }),
  });
  test("the core itself refuses every paid call, and a client refuses before handing over", async () => {
    process.env.FLOW_MCP_NO_SPEND = "1";
    for (const core of [makeCore(), new RemoteCore()]) {
      for (const [name, call] of Object.entries(calls(core))) await assert.rejects(call(), (e) => e.code === "NO_SPEND" && e.details.charged === "no", name);
    }
  });
  test("a failed clip is not retried; a batch of free images is", async () => {
    let runs = 0;
    const core = makeCore(async () => { runs++; throw new Error("no"); });
    const { jobs: [clip] } = await core.generate({ project: "ns", scenes: [scene()] });
    const { jobs: [batch] } = await core.agent({ project: "ns", scenes: ["a"] });
    await until(() => [clip, batch].every((j) => core.queue.get(j.id).status === "failed"));
    process.env.FLOW_MCP_NO_SPEND = "1";
    await assert.rejects(core.retry({ job_ids: [clip.id], force: true }), (e) => e.code === "NO_SPEND");
    const out = await core.retry({});
    assert.deepEqual([out.retried, out.skipped.map((s) => s.id)], [[batch.id], [clip.id]]);
    await until(() => runs === 3);
  });
  test("the last step before the click refuses too, and so does a dry run", () => {
    const job = (params) => ({ params: { type: "video", ...params } });
    assert.throws(() => markSubmitted(job({ dry_run: true }), 0), /dry run/);
    process.env.FLOW_MCP_NO_SPEND = "1";
    assert.throws(() => markSubmitted(job(), 12), /NO_SPEND/);
    assert.throws(() => markSubmitted(job({ type: "image" }), 3), /NO_SPEND/);
    markSubmitted(job({ type: "image" }), 0);
  });
  test("a dry run is allowed, queues nothing and asks Flow once per price", async () => {
    process.env.FLOW_MCP_NO_SPEND = "1";
    const core = makeCore(() => assert.fail("queued"));
    const asked = [];
    core.runJob = async (job) => {
      asked.push(job.params);
      if (!job.params.edit_asset) job.quoted_credits = job.params.duration * 3;
      job.settings = { model: "m" };
      return [];
    };
    const out = await core.generate({ project: "ns", dry_run: true, max_total_credits: 40, scenes: [scene({ duration: 4 }), scene({ prompt: "b", duration: 4 }), scene({ duration: 10, max_credits: 20 })] });
    assert.deepEqual([out.estimated_credits, out.within_max_total_credits, asked.length, asked.every((p) => p.dry_run)], [54, false, 2, true]);
    assert.deepEqual(out.scenes.map((s) => [s.quoted_credits, s.within_max_credits]), [[12, true], [12, true], [30, false]]);
    for (const [name, call] of Object.entries(calls(core, { dry_run: true }))) assert.equal((await call()).dry_run, true, name);
    assert.equal((await calls(core, { dry_run: true }).edit()).estimated_credits, null);
    assert.equal(core.queue.list().length, 0);
  });
  test("the paid tools accept dry_run", () => {
    strictInputs.generate.parse({ project: "p", dry_run: true, scenes: [{ prompt: "a" }] });
    strictInputs.extend.parse({ project: "p", asset: "a", prompt: "b", dry_run: true });
    strictInputs.edit.parse({ project: "p", asset: "a", prompt: "b", acknowledge_cost: true, dry_run: true });
    strictInputs.continue_shot.parse({ project: "p", from_asset: "a", prompt: "b", acknowledge_cost: true, dry_run: true });
  });
});

describe("compact status", () => {
  const job = (n, status, extra = {}) => ({ id: `j${n}`, status, params: { prompt: "x".repeat(500), output_dir: "o", file_stem: "s" }, files: [], attempts: 1, createdAt: `2026-01-01T00:00:${String(n).padStart(2, "0")}Z`, finishedAt: `2026-01-01T01:00:${String(n).padStart(2, "0")}Z`, ...extra });
  const jobs = [
    job(0, "failed", { submitted: true, charged: "maybe" }), // older than every finished one, and still to be looked at
    ...Array.from({ length: 15 }, (_, i) => job(i + 1, i % 2 ? "done" : "failed")),
    job(20, "running"), job(21, "queued"), job(22, "paused"),
  ];
  test("ten newest finished jobs, all unfinished or uncertain ones, prompts clipped", () => {
    const out = jobList(jobs);
    assert.deepEqual(out.jobs.map((j) => j.id), ["j0", ...Array.from({ length: 10 }, (_, i) => `j${i + 6}`), "j20", "j21", "j22"]);
    assert.ok(out.jobs.every((j) => j.prompt.length === 160));
    assert.equal(out.jobs_omitted, 5);
  });
  test("detailed gives everything; flow_wait lists every job it was asked about", async () => {
    const core = makeCore();
    core.queue = { recent: () => jobs, get: (id) => jobs.find((j) => j.id === id), pausedReason: null, stopped: null };
    core.queue.recent = () => jobs.slice(1, 16);
    const full = await core.wait({ timeout_seconds: 5, detailed: true });
    assert.deepEqual([full.jobs.length, full.jobs[0].prompt.length, full.jobs_omitted], [15, 500, undefined]);
    assert.equal((await core.wait({ timeout_seconds: 5 })).jobs.length, 10);
    assert.equal((await core.status({ detailed: false })).jobs.length, 10);
    const named = await core.wait({ timeout_seconds: 5, job_ids: jobs.slice(1, 14).map((j) => j.id) });
    assert.deepEqual([named.jobs.length, named.jobs[0].prompt.length], [13, 160]);
  });
});

describe("profile lock", () => {
  const file = join(scratch, "locks", "profile.lock");
  const write = (pid, started) => writeFileSync(file, JSON.stringify({ pid, started }));
  test("free, taken, and taken again by the same process", () => {
    assert.equal(readLock(file).state, "free");
    assert.equal(takeLock(file), undefined);
    assert.deepEqual([readLock(file).state, readLock(file).pid], ["held", process.pid]);
    assert.equal(takeLock(file), undefined);
  });
  test("a live holder keeps it and is left running", async () => {
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    children.push(holder);
    await sleep(300);
    write(holder.pid, new Date().toISOString());
    assert.equal(takeLock(file).pid, holder.pid);
    assert.equal(holder.exitCode, null);
    // The same number, but that process began long after the lock was written: it is somebody else.
    write(holder.pid, "2020-01-01T00:00:00.000Z");
    assert.equal(readLock(file).state, "stale");
  });
  test("a dead process or a broken file does not hold it", () => {
    for (const setUp of [() => write(deadPid, new Date().toISOString()), () => writeFileSync(file, "{")]) {
      setUp();
      assert.equal(readLock(file).state, "stale");
      assert.equal(takeLock(file), undefined);
      assert.equal(readLock(file).pid, process.pid);
    }
  });
});

describe("remote Chrome", () => {
  test("three tries, then a clear error and never a local Chrome", async () => {
    let tries = 0;
    await assert.rejects(reachChrome(async () => (tries++, false), true, 1), (e) => e.code === "REMOTE_CHROME_UNREACHABLE" && /No local Chrome was opened/.test(e.message));
    assert.equal(tries, 3);
    assert.equal(await reachChrome(async () => ++tries === 5, true, 1), true);
    assert.equal(await reachChrome(async () => false, false, 1), false);
  });
  test("is told by either setting", () => {
    assert.deepEqual([{}, { FLOW_MCP_REMOTE_CHROME: "1" }, { FLOW_MCP_REMOTE_CHROME: "0" }, { FLOW_MCP_CDP_URL: "http://10.0.0.2:9333" }].map(chromeIsElsewhere), [false, true, false, true]);
  });
});

describe("checks before scene 1 is paid for", () => {
  const refuse = async (scenes, code) => {
    const core = makeCore(() => assert.fail("queued"));
    await assert.rejects(core.generate({ project: "pre", scenes }), (e) => e.code === code && e.details.charged === "no");
    assert.equal(core.queue.list().length, 0);
  };
  mkdirSync(join(scratch, "in"), { recursive: true });
  const clip = join(scratch, "in", "a.mp4");
  writeFileSync(clip, "x");
  test("ffmpeg is missing", async () => {
    await refuse([scene(), scene({ chain_previous: true })], "FFMPEG_MISSING");
    await refuse([scene({ first_frame: clip })], "FFMPEG_MISSING");
    await refuse([scene({ type: "image" }), scene({ type: "image", reference_previous: true }), scene()], "FFMPEG_MISSING");
  });
  test("a file is missing, or the scene before gives no still", async () => {
    await refuse([scene(), scene({ last_frame: join(scratch, "gone.png") })], "FILE_NOT_FOUND");
    await refuse([scene({ reference_images: ["asset:Pip", join(scratch, "gone.png")] })], "FILE_NOT_FOUND");
    await refuse([scene(), scene({ type: "image", reference_previous: true })], "BAD_REFERENCE");
  });
  test("a set of free stills that build on each other needs no ffmpeg", async () => {
    const { jobs } = await makeCore().generate({ project: "pre", scenes: [scene({ type: "image" }), scene({ type: "image", reference_previous: true })] });
    assert.equal(jobs.length, 2);
  });
});

describe("flow_doctor", () => {
  test("reports without Chrome or ffmpeg, and opens nothing", async () => {
    const out = await makeCore().doctor();
    assert.deepEqual([out.healthy, out.chrome.reachable, out.login.signed_in, out.ffmpeg, out.ffprobe, out.no_spend], [false, false, null, null, null, false]);
    assert.deepEqual([out.owner.version, out.owner.pid, out.tabs.hung], [VERSION, process.pid, []]);
    assert.ok(out.disk.every((d) => d.free_gb >= 0));
    assert.match(out.problems.join("\n"), /No Chrome answers[\s\S]*ffmpeg and ffprobe not found/);
  });
  test("a client reports it too when no owner is left", async () => {
    const out = await new RemoteCore().doctor();
    assert.equal(out.owner, null);
    assert.match(out.problems.join("\n"), /No flow-mcp process owns/);
  });
  test("a tab that never answers is hung, within the time allowed", async () => {
    const silent = createSocket(() => {}).listen(0, "127.0.0.1");
    await new Promise((r) => silent.once("listening", r));
    const from = Date.now();
    assert.equal(await tabAnswers(`ws://127.0.0.1:${silent.address().port}/x`, 200), false);
    assert.ok(Date.now() - from < 1500);
    silent.close();
  });
});
