import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CACHE_DIR as CAPTIONS_DIR } from "./captions.js";
import { HOME_DIR } from "./chrome.js";
import { OUTPUT_ROOT, shapes, strictInputs, type Core } from "./core.js";
import { FlowError, describeError, mayCharge, noSpend, type ErrorDetails } from "./errors.js";
import { VERSION } from "./version.js";

export const PORT = Number(process.env.FLOW_MCP_PORT ?? 8787);
export const TOKEN_FILE = join(HOME_DIR, "token");
const UPLOAD_DIR = join(HOME_DIR, "uploads");
const STUDIO_HTML = fileURLToPath(new URL("../studio/index.html", import.meta.url));
const MAX_UPLOAD = 200 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".gif": "image/gif",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
};

const json = (res: ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        fail(new Error("Body too large."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

const inside = (file: string, dir: string) => resolve(file).startsWith(resolve(dir) + sep);

// The byte range a Range header asks for: undefined = send the whole file (no header, another unit, several ranges),
// null = it cannot be satisfied (416).
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  if (!header?.startsWith("bytes=") || header.includes(",")) return undefined;
  const [, from, to] = header.match(/^bytes=(\d*)-(\d*)$/) ?? [];
  if (!from && !to) return null;
  // "bytes=-N" is the LAST N bytes.
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  return start > end ? null : { start, end };
}

export function sendMedia(req: IncomingMessage, res: ServerResponse, file: string) {
  if (!(inside(file, OUTPUT_ROOT) || inside(file, UPLOAD_DIR) || inside(file, CAPTIONS_DIR)) || !existsSync(file) || !statSync(file).isFile()) return json(res, 404, { error: "Not found." });
  const { size } = statSync(file);
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = parseRange(req.headers.range, size);
  if (range === null) return void res.writeHead(416, { "content-range": `bytes */${size}`, "content-length": 0 }).end();
  // A file that vanishes or is locked mid-read must end this response, not the whole process.
  const send = (opts?: { start: number; end: number }) => createReadStream(file, opts).on("error", () => res.destroy()).pipe(res);
  if (range) {
    const { start, end } = range;
    res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    return send(range);
  }
  res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
  send();
}

// Calls handed over by another process. A request that stays open for minutes dies on fetch's own limits while the work
// carries on, so the caller gets a task id at once and asks for the result in short requests.
export type TaskState =
  | { task_id: string; status: "running" }
  | { task_id: string; status: "done"; result: unknown }
  | { task_id: string; status: "failed"; error: string; code: string; details: ErrorDetails };

interface Task {
  state: TaskState;
  work: Promise<unknown>;
  endedAt?: number;
  collected?: boolean;
}

export class TaskRegistry {
  private tasks = new Map<string, Task>();

  constructor(private keepMs = 3600_000) {}

  // Starts watching `work`. Quick work is answered straight away: the finished state comes back instead of a running one.
  async start(work: Promise<unknown>, charges = false, graceMs = 1000): Promise<TaskState> {
    for (const [id, t] of this.tasks) if (t.endedAt && Date.now() - t.endedAt > this.keepMs) this.tasks.delete(id);
    const task_id = `owner-${randomBytes(6).toString("hex")}`;
    const entry: Task = { state: { task_id, status: "running" }, work };
    entry.work = work.then(
      (result) => (entry.state = { task_id, status: "done", result }),
      (err) => {
        const { message, code, details } = describeError(err, charges);
        entry.state = { task_id, status: "failed", error: message, code, details };
      },
    ).then(() => (entry.endedAt = Date.now()));
    this.tasks.set(task_id, entry);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([entry.work, new Promise((r) => (timer = setTimeout(r, graceMs)))]);
    clearTimeout(timer);
    if (entry.state.status !== "running") this.tasks.delete(task_id);
    return entry.state;
  }

  // Kept after it is read, in case the answer is lost on the way.
  get(id: string): TaskState | undefined {
    const t = this.tasks.get(id);
    if (t?.endedAt) t.collected = true;
    return t?.state;
  }

  // Every task has ended, and its caller has the answer or had `graceMs` to fetch it.
  async drain(graceMs = 10_000): Promise<void> {
    await Promise.all([...this.tasks.values()].map((t) => t.work));
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && [...this.tasks.values()].some((t) => !t.collected && Date.now() - (t.endedAt ?? 0) < graceMs)) await new Promise((r) => setTimeout(r, 250));
  }
}

// What still answers while the process is closing down: looking, not doing.
const WHILE_CLOSING = new Set(["status", "wait", "cancel", "doctor", "outputs", "voices", "techniques"]);

export type OwnedCore = Core & { restore?: () => void; busy?: () => boolean; drain?: () => Promise<void> };

let closeOwned: (() => Promise<void>) | undefined;

// Ends this process's ownership: no new work, the job under way is finished, then the port is let go. It keeps the port
// until then, so no other process can start driving the Flow tab in the middle of a job.
export const closeServer = (): Promise<void> => closeOwned?.() ?? Promise.resolve();

export type ServerRole = "owner" | "client" | "none";

// Serves the Studio panel and a JSON API on localhost. Returns "client" when another flow-mcp process already
// owns the port (that process owns the Flow tab and the queue), "none" when the port is taken by something else.
export async function startServer(core: OwnedCore): Promise<ServerRole> {
  mkdirSync(UPLOAD_DIR, { recursive: true });
  const token = randomBytes(24).toString("hex");
  const tasks = new TaskRegistry();
  let closing = false;
  const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

  const server = createServer(async (req, res) => {
    try {
      // The Host check blocks DNS-rebinding; the token blocks other local pages from driving the queue.
      if (!allowedHosts.has(req.headers.host ?? "")) return json(res, 403, { error: "Bad host." });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (req.method === "GET" && url.pathname === "/api/health") {
        const features = ["max_total_credits", "idempotency_key", "expected_seconds", "reconcile", "tasks", "dry_run"];
        return json(res, 200, { name: "flow-mcp", version: VERSION, pid: process.pid, busy: core.busy?.() ?? false, closing, no_spend: noSpend(), features });
      }
      // A browser or other local page calling MCP over HTTP (FLOW_MCP_HTTP=1): needs both a local Origin and the
      // bearer token, so nothing on another site can drive this process.
      if (url.pathname === "/mcp") {
        if (process.env.FLOW_MCP_HTTP !== "1") return json(res, 404, { error: "Not found." });
        const origin = req.headers.origin;
        const allowedOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
        if (origin && !allowedOrigins.has(origin)) return json(res, 403, { error: "Bad origin." });
        if (req.headers.authorization !== `Bearer ${token}`) return json(res, 403, { error: "Missing or wrong bearer token." });
        return json(res, 200, { name: "flow-mcp", version: VERSION });
      }
      if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(readFileSync(STUDIO_HTML, "utf8").replace("__FLOW_TOKEN__", token));
      }

      const given = req.headers["x-flow-token"] ?? url.searchParams.get("token");
      if (given !== token) return json(res, 401, { error: "Missing or wrong token." });

      if (req.method === "GET" && url.pathname === "/media") return sendMedia(req, res, url.searchParams.get("path") ?? "");

      if (req.method === "POST" && url.pathname === "/api/upload") {
        const name = basename(url.searchParams.get("name") ?? "upload").replace(/[^\w.-]+/g, "_");
        const path = join(UPLOAD_DIR, `${randomBytes(4).toString("hex")}-${name}`);
        writeFileSync(path, await readBody(req, MAX_UPLOAD));
        return json(res, 200, { path });
      }

      const task = req.method === "GET" && url.pathname.match(/^\/api\/tasks\/([\w-]+)$/)?.[1];
      if (task) {
        const state = tasks.get(task);
        return state ? json(res, 200, state) : json(res, 404, { error: `No task ${task} here.`, code: "NO_SUCH_TASK" });
      }

      const method = url.pathname.match(/^\/api\/(\w+)$/)?.[1] as keyof Core | undefined;
      if (req.method === "POST" && method && Object.hasOwn(shapes, method) && typeof core[method] === "function") {
        const raw = (await readBody(req, 1024 * 1024)).toString() || "{}";
        const shape = (shapes as Record<string, z.ZodRawShape>)[method];
        const schema = (strictInputs as Record<string, z.ZodType>)[method] ?? (shape && z.object(shape));
        const args = schema?.parse(JSON.parse(raw));
        if (closing && !WHILE_CLOSING.has(method)) {
          throw new FlowError("OWNER_CLOSING", "The flow-mcp process that owns the Flow tab is closing down, so nothing was started. Call again in a moment: another process takes over.", { charged: "no", next_action: "retry", phase: "refused" });
        }
        const work = (core[method] as (a: unknown) => Promise<unknown>)(args);
        // Only another flow-mcp process asks for this; the panel waits for its answer.
        if (req.headers["x-flow-async"] !== "1") return json(res, 200, await work);
        const state = await tasks.start(work, mayCharge(method, args));
        if (state.status === "running") return json(res, 202, state);
        return state.status === "done" ? json(res, 200, state.result) : json(res, 400, state);
      }
      json(res, 404, { error: "Not found." });
    } catch (err) {
      if (res.headersSent) return void res.destroy();
      if (err instanceof z.ZodError) {
        const error = err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
        return json(res, 400, { error, code: "BAD_INPUT", details: { charged: "no", next_action: "fix_input", phase: "refused" } });
      }
      const { message, code, details } = describeError(err);
      json(res, code === "BUSY" ? 409 : 400, { error: message, code, details, running_tool: details.running_tool });
    }
  });

  const listening = await new Promise<boolean>((ok) => {
    server.once("error", () => ok(false));
    server.listen(PORT, "127.0.0.1", () => {
      // Only the owner reads the job journal back, and before the first request can come in.
      core.restore?.();
      ok(true);
    });
  });
  if (listening) {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
    closeOwned = async () => {
      closing = true;
      await core.drain?.();
      await tasks.drain();
      server.close();
      server.closeAllConnections();
    };
    return "owner";
  }
  // The port is taken. Who has it matters enormously: becoming a second LOCAL core means two processes drive the same
  // Flow tab with separate queues, which is how a shot got generated and charged twice while flow_status reported an
  // empty queue (2026-09-20). Claude Desktop starts several of these at once and the owner is often still booting, or
  // busy inside a Playwright call, so one 2 s health check timing out proves nothing.
  for (let attempt = 0; attempt < 8; attempt++) {
    const other = (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
      (r) => r.json(),
      () => null,
    )) as { name?: string } | null;
    if (other?.name === "flow-mcp") return "client";
    // A valid answer from something that is NOT us means the port belongs to an unrelated program, and driving Flow
    // locally is safe.
    if (other) {
      core.restore?.();
      return "none";
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  // Never confirmed, but something holds the port and it is most likely a busy sibling. Defer to it: a client whose
  // calls fail loudly is far better than a second process silently spending the user's credits.
  return "client";
}
