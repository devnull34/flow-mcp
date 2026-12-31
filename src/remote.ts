import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { HOME_DIR } from "./chrome.js";
import { OUTPUT_ROOT, assembleHere, captionPreviewHere, captionSetupHere, captionsHere, narrateHere, presenterHere, transcribeHere, voicesHere, type Core } from "./core.js";
import { doctor, type OwnerInfo } from "./doctor.js";
import { FlowError, assertMaySpend, mayCharge, type ErrorDetails } from "./errors.js";
import { BusyError } from "./mutex.js";
import { stageCopy } from "./flow.js";
import { PORT, TOKEN_FILE, type ServerRole, type TaskState } from "./server.js";

// The owner process may not be allowed to read the folders macOS protects per app (Claude Desktop's own flow-mcp got
// EPERM on a reference under ~/Desktop), while this process can. So files there are copied into HOME_DIR/uploads
// before the job is handed over, and the owner gets that path instead.
const PROTECTED = ["Desktop", "Documents", "Downloads"].map((d) => join(homedir(), d));
const FILE_KEYS = new Set(["first_frame", "last_frame", "reference_images", "image"]);

function handOver(path: string, seen: Map<string, string>): string {
  if (!isAbsolute(path) || !existsSync(path)) return path;
  const inside = (dir: string) => {
    const rel = relative(dir, path);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  if (!PROTECTED.some(inside)) return path;
  const done = seen.get(path);
  if (done) return done;
  const dir = join(HOME_DIR, "uploads");
  mkdirSync(dir, { recursive: true });
  // Hand-over copies are only needed until the job has uploaded them: clear out any older than a week.
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    try {
      if (/^ho-/.test(f) && Date.now() - statSync(p).mtimeMs > 7 * 86400_000) rmSync(p);
    } catch {}
  }
  const dest = join(dir, `ho-${Date.now().toString(36)}-${basename(path)}`);
  stageCopy(path, dest);
  seen.set(path, dest);
  return dest;
}

export function stageFiles(value: unknown, key = "", seen = new Map<string, string>()): unknown {
  if (Array.isArray(value)) return value.map((v) => stageFiles(v, key, seen));
  if (typeof value === "string") return FILE_KEYS.has(key) ? handOver(value, seen) : value;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stageFiles(v, k, seen)]));
  }
  return value;
}

type Health = OwnerInfo & { name?: string; features?: string[] };
type Failure = { error?: string; code?: string; details?: ErrorDetails; running_tool?: string };

const BASE = `http://127.0.0.1:${PORT}`;
const HEALTH_MS = 10_000;
const REQUEST_MS = 30_000;

// Nothing listens on the port, so the owner is gone and nothing was delivered. The only sign that it may be replaced: a
// timeout or an error answer comes from an owner that is still there, perhaps in the middle of a paid clip.
export function ownerIsGone(err: unknown): boolean {
  for (let e = err as { code?: string; cause?: unknown; errors?: unknown[] } | undefined; e; e = e.cause as typeof e) {
    if (e.code === "ECONNREFUSED") return true;
    if (e.errors?.length && e.errors.every(ownerIsGone)) return true;
  }
  return false;
}

async function health(): Promise<Health> {
  try {
    return (await (await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(HEALTH_MS) })).json()) as Health;
  } catch (err) {
    if (ownerIsGone(err)) throw err;
    throw new FlowError("OWNER_NOT_ANSWERING", `The flow-mcp process that owns the Flow tab did not answer (${err instanceof Error ? err.message : err}). This call was not handed to it. It may be busy with a clip: look with flow_doctor or flow_status before calling again.`, {
      charged: "no",
      next_action: "check_status",
      phase: "refused",
    });
  }
}

// What went wrong after a call was handed over: it may have been carried out, so it is never offered as safe to repeat.
const lost = (method: string, args: unknown, why: unknown) =>
  new FlowError("OUTCOME_UNKNOWN", `The connection to the flow-mcp process that owns the Flow tab was lost during ${method} (${why instanceof Error ? why.message : why}). It may still have been carried out: check flow_status and flow_assets before calling again.`, {
    charged: mayCharge(method, args) ? "maybe" : "no",
    next_action: mayCharge(method, args) ? "reconcile" : "check_status",
    phase: "unknown",
  });

const failed = (data: Failure, status: number): Error => {
  if (data.code === "BUSY") return new BusyError(data.running_tool ?? String(data.details?.running_tool ?? "another tool"));
  const message = data.error ?? `flow-mcp owner process answered ${status}`;
  return data.code ? new FlowError(data.code, message, data.details) : new Error(message);
};

const token = () => ({ "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() });

// Hands one call to the owner. An owner that knows tasks answers with a task id when the work is slow, and the result is
// fetched in short requests; an older one holds the request open until it is done.
async function call(method: string, args: unknown, h: Health): Promise<unknown> {
  const async = h.features?.includes("tasks");
  let res: Response;
  let data: unknown;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(`${BASE}/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...token(), ...(async ? { "x-flow-async": "1" } : {}) },
        body: JSON.stringify(args ?? {}),
        ...(async && method !== "wait" ? { signal: AbortSignal.timeout(REQUEST_MS) } : {}),
      });
      data = await res.json();
    } catch (err) {
      throw ownerIsGone(err) ? err : lost(method, args, err);
    }
    // Refused at the door, so nothing ran: a new owner may only just have written its token.
    if (res.status !== 401 || attempt >= 3) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!res.ok) throw failed(data as Failure, res.status);
  return res.status === 202 ? collect(method, args, (data as TaskState).task_id) : data;
}

async function collect(method: string, args: unknown, id: string): Promise<unknown> {
  for (let pause = 200, misses = 0; ; pause = Math.min(1000, pause * 1.5)) {
    await new Promise((r) => setTimeout(r, pause));
    let res: Response;
    let state: TaskState;
    try {
      res = await fetch(`${BASE}/api/tasks/${id}`, { headers: token(), signal: AbortSignal.timeout(REQUEST_MS) });
      state = (await res.json()) as TaskState;
    } catch (err) {
      // Asking again is harmless, but an owner that is gone took the task with it.
      if (ownerIsGone(err) || ++misses >= 5) throw lost(method, args, err);
      continue;
    }
    if (!res.ok) throw lost(method, args, (state as Failure).error ?? res.status);
    misses = 0;
    if (state.status === "done") return state.result;
    if (state.status === "failed") throw failed(state, 400);
  }
}

// The owner process can be a release behind, and older ones drop fields they do not know: a spending cap would vanish
// without a word, and a dry run would be a real one. So a call that sets one of these is only handed to an owner that says
// it keeps it.
function needs(h: Health, feature: string): void {
  if (h.features?.includes(feature)) return;
  throw new Error(`The flow-mcp process that owns the Flow tab runs an older version without ${feature}. Nothing was queued. Restart the app that started it${feature === "reconcile" ? "" : `, or leave ${feature} out`}.`);
}

// Used when another flow-mcp process (Studio or a second Claude client) already owns the Flow tab and queue. When that
// process is gone, `takeOver` makes this one the owner (or finds the new one).
export class RemoteCore implements Core {
  private local?: Core;
  private taking?: Promise<void>;

  constructor(private takeOver?: () => Promise<{ role: ServerRole; core: Core }>) {}

  private async send(method: keyof Core, args: unknown, features: string[] = []): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      if (this.local) return (this.local[method] as (a: unknown) => Promise<unknown>)(args);
      try {
        const h = await health();
        for (const f of features) needs(h, f);
        return await call(method, args, h);
      } catch (err) {
        if (!ownerIsGone(err)) throw err;
        if (this.local) continue; // another call already took over
        if (!this.takeOver || attempt >= 3) {
          throw new FlowError("OWNER_GONE", "The flow-mcp process that owned the Flow tab has ended, so nothing was started. Call again.", { charged: "no", next_action: "retry", phase: "refused" });
        }
        // Several calls can find out at once; one of them does it.
        this.taking ??= this.takeOver()
          .then(({ role, core }) => void (role === "client" || (this.local = core)))
          .finally(() => (this.taking = undefined));
        await this.taking;
      }
    }
  }

  private async paid(method: keyof Core, a: unknown): Promise<unknown> {
    const args = a as Record<string, unknown>;
    if (!args.dry_run) assertMaySpend(`flow_${method === "continue_shot" ? "continue" : method}`);
    return this.send(method, stageFiles(a), ["max_total_credits", "idempotency_key", "expected_seconds", "dry_run"].filter((f) => args[f] !== undefined));
  }

  status = (a: unknown) => this.send("status", a);
  generate = (a: unknown) => this.paid("generate", a);
  cancel = (a: unknown) => this.send("cancel", a);
  retry = (a: unknown) => this.paid("retry", a);
  reconcile = (a: unknown) => this.send("reconcile", a, ["reconcile"]);
  assets = (a: unknown) => this.send("assets", a);
  download = (a: unknown) => this.send("download", a);
  techniques = (a: unknown) => this.send("techniques", a);
  // Run here, not in the owner: they never touch Chrome, and the owner may be running older code.
  assemble = assembleHere;
  voices = voicesHere;
  narrate = narrateHere;
  new_project = (a: unknown) => this.send("new_project", a);
  character = (a: unknown) => this.send("character", stageFiles(a));
  characters = () => this.send("characters", {});
  character_edit = (a: unknown) => this.send("character_edit", a);
  edit = (a: unknown) => this.paid("edit", a);
  extend = (a: unknown) => this.paid("extend", a);
  trash = (a: unknown) => this.send("trash", a);
  discard = (a: unknown) => this.send("discard", a);
  set_key = (a: unknown) => this.send("set_key", a);
  continue_shot = (a: unknown) => this.paid("continue_shot", a);
  agent = (a: unknown) => this.send("agent", stageFiles(a));
  outputs = () => this.send("outputs", {});
  // Captions, like narration, run here: they never touch the Flow Chrome.
  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Also from here, so it still answers when the owner is stuck, gone or running old code.
  async doctor(): Promise<unknown> {
    if (this.local) return this.local.doctor();
    const owner = await health().catch((err): OwnerInfo | undefined => (ownerIsGone(err) ? undefined : { not_answering: true }));
    return doctor({ owner, output_root: OUTPUT_ROOT });
  }

  // Asked in short turns, so no request is held open for long.
  async wait(a: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
    const deadline = Date.now() + a.timeout_seconds * 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const out = (await this.send("wait", { ...a, timeout_seconds: Math.max(5, Math.min(20, left)) })) as { finished: boolean };
      if (out.finished || left <= 20) return out;
    }
  }
}
