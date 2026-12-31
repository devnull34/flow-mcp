import { randomUUID } from "node:crypto";
import { isSettled, type JobStore } from "./job-store.js";
import { AccountFlaggedError, type Notice } from "./notice-watch.js";

// "paused": waiting, but only starts when asked (flow_retry). "interrupted": flow-mcp stopped while it was under way.
export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "paused" | "interrupted";

// Whether a job cost credits. "maybe" is the honest answer whenever Start generation was pressed and no finished file
// came back: a timeout or a failed download proves nothing about what Flow did (a shot was paid for twice that way).
export type Charged = "no" | "maybe" | "yes";
export type NextAction = "retry" | "reconcile" | "fix_input" | "reauth";

// FLOW_MCP_NO_SPEND=1: nothing that can cost credits runs in this process, whoever asks.
export const noSpend = (env: NodeJS.ProcessEnv = process.env): boolean => env.FLOW_MCP_NO_SPEND === "1";

// The number in a Flow credit text ("1,200 credits" -> 1200). Null when there is not exactly one plain whole number,
// so callers stop instead of guessing: /\d+/ read "1,200 credits" as 1.
export function parseCredits(text: string): number | null {
  const found = text.match(/-?\d[\d,.]*/g) ?? [];
  if (found.length !== 1) return null;
  return /^(\d+|\d{1,3}(,\d{3})+)$/.test(found[0]) ? Number(found[0].replace(/,/g, "")) : null;
}

// max_total_credits for one flow_generate call, shared by all its scenes and shrinking with every submit.
export class CreditBudget {
  constructor(
    readonly total: number,
    private spent = 0,
    private id: string = randomUUID(),
  ) {}

  // Jobs read back from disk each carry a copy of their call's budget. They share one again, at the highest amount any
  // copy saw, so a restart can only make the cap tighter.
  static reviveAll(jobs: Job[]): void {
    const shared = new Map<string, CreditBudget>();
    for (const { params } of jobs) {
      if (!params.budget) continue;
      const { total, spent, id } = params.budget;
      const budget = shared.get(id) ?? new CreditBudget(total, spent, id);
      budget.spent = Math.max(budget.spent, spent);
      shared.set(id, budget);
      params.budget = budget;
    }
  }

  get remaining(): number {
    return this.total - this.spent;
  }

  // Throws when the quote is unreadable or does not fit in what is left; changes nothing.
  check(quote: number | null | undefined): number {
    if (quote === null || quote === undefined || !Number.isFinite(quote) || quote < 0) {
      throw new Error("Could not read Flow's credit quote, so max_total_credits cannot be kept. Nothing was generated.");
    }
    if (quote > this.remaining) {
      throw new Error(`Flow quotes ${quote} credits, but only ${this.remaining} of max_total_credits=${this.total} are left. Nothing was generated.`);
    }
    return quote;
  }

  spend(quote: number | null | undefined): void {
    this.spent += this.check(quote);
  }

  refund(credits: number): void {
    this.spent = Math.max(0, this.spent - credits);
  }
}

export interface SceneParams {
  prompt: string;
  type: "video" | "image";
  max_credits: number;
  budget?: CreditBudget;
  // Only read the price and settings: Start generation is never pressed.
  dry_run?: boolean;
  duration?: number;
  resolution?: "360p" | "720p";
  model?: string;
  aspect_ratio?: string;
  variants?: number;
  first_frame?: string;
  first_frame_at?: number;
  last_frame?: string;
  reference_images?: string[];
  chain_from?: string;
  reference_from?: string;
  edit_asset?: string;
  // Title of a video in the Flow project to lengthen with Flow's Extend; `duration` is the seconds to add (3-10).
  extend_asset?: string;
  // How long that video should be afterwards: the job stops when it already is.
  expected_seconds?: number;
  agent_scenes?: string[];
  // The scene number each agent scene is saved as. A retry of scenes 7 and 12 keeps scene-07 and scene-12; without it
  // the numbers run on from file_stem.
  agent_numbers?: number[];
  // Reference images for an agent batch: attached once as ingredients in the agent composer (absolute paths, uploaded
  // once, or "asset:<title>"), with a short name each, plus which of them every scene uses (names, per scene).
  agent_refs?: { image: string; name: string; kind?: "character" | "place" | "object" }[];
  agent_scene_refs?: string[][];
  // Flow asset names of agent_refs after upload, so a retry round re-attaches without uploading again.
  agent_ref_assets?: string[];
  continue_from?: string;
  attach?: string[];
  continue_mode?: "exact" | "likeness";
  retries?: number;
  download_quality?: "original" | "upscaled";
  output_dir: string;
  file_stem: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  params: SceneParams;
  files: string[];
  attempts: number;
  // spent_credits once submitted, the quote before that; kept for older clients.
  credits?: number;
  quoted_credits?: number;
  // Set when the job is submitted (at the quoted price), 0 again if Flow says it charged nothing. With charged "maybe"
  // it is the amount at stake.
  spent_credits?: number;
  phase?: string;
  // Start generation was (or may have been) pressed. Cleared only when Flow itself says nothing was charged.
  submitted?: boolean;
  charged?: Charged;
  next_action?: NextAction;
  // Flow's ids of the results, from its reply to the submit or from the finished tiles: what flow_reconcile looks for.
  media_ids?: string[];
  // The Flow project (uuid) it was submitted in.
  flow_project?: string;
  // Dry run only: the settings Flow showed.
  settings?: Record<string, unknown>;
  // A warning Flow showed while the job ran.
  notice?: Notice;
  idempotency_key?: string;
  progress?: string;
  note?: string;
  error?: string;
  // Scene numbers a batch still could not make after all its own retries; flow_retry redoes just these.
  failed_scenes?: number[];
  createdAt: string;
  finishedAt?: string;
}

// How each queued job is written to the journal. Jobs outside the queue (a character's portrait, one scene of a batch)
// have no entry.
const journal = new WeakMap<Job, () => void>();

// Best effort: a record that could not be updated still says what was last known, which errs on the side of "maybe".
export function persist(job: Job): void {
  try {
    journal.get(job)?.();
  } catch (err) {
    console.error(`[flow-mcp] could not save job ${job.id}: ${err instanceof Error ? err.message : err}`);
  }
}

// Call right BEFORE the click that spends credits: if the click itself throws, it may still have landed. The record is
// on disk before this returns, and when it cannot be written it throws, so nothing is ever bought without a trace.
export function markSubmitted(job: Job, quote?: number): void {
  // The last line of defence, whatever called this: a dry run or a no-spend process never reaches the click.
  if (job.params.dry_run) throw new Error("This is a dry run, so nothing was generated.");
  if (noSpend() && (job.params.type === "video" || quote)) throw new Error("FLOW_MCP_NO_SPEND=1 is set, so nothing was generated.");
  const earlier = { submitted: job.submitted, charged: job.charged, phase: job.phase, credits: job.credits, spent_credits: job.spent_credits };
  job.params.budget?.spend(quote);
  job.submitted = true;
  job.charged = "maybe";
  job.phase = "submit_attempted";
  if (quote !== undefined) job.credits = job.spent_credits = quote;
  try {
    journal.get(job)?.();
  } catch (err) {
    job.params.budget?.refund(quote ?? 0);
    Object.assign(job, earlier);
    throw new Error(`Could not write the job record, so nothing was generated: ${err instanceof Error ? err.message : err}`);
  }
}

export function rememberMedia(job: Job, ids: string[]): void {
  const all = [...new Set([...(job.media_ids ?? []), ...ids])];
  if (all.length === (job.media_ids?.length ?? 0)) return;
  job.media_ids = all;
  persist(job);
}

// Only for Flow's own explicit "You have not been charged".
export function markNotCharged(job: Job, next: NextAction = "retry"): void {
  job.params.budget?.refund(job.spent_credits ?? 0);
  job.submitted = false;
  job.charged = "no";
  job.next_action = next;
  job.credits = job.spent_credits = 0;
  persist(job);
}

// Why a job must not simply be run again, or undefined when it is safe.
export function retryBlocked(job: Job): string | undefined {
  if (!job.submitted && (!job.charged || job.charged === "no")) return undefined;
  return (
    `Job ${job.id} (${job.params.file_stem}) was already submitted to Flow and ${job.charged === "yes" ? "was" : "may have been"} charged, so running it again could pay twice. ` +
    `Call flow_reconcile first, or look for the result with flow_assets and fetch it with flow_download (all free); pass force: true only if it is not there or you want another paid take.`
  );
}

// What to do about a failure that happened before anything was submitted.
export function nextAction(error: string): NextAction {
  if (/not signed in|npm run login/i.test(error)) return "reauth";
  if (/max_credits|max_total_credits|no video whose title|not found|not accept|has no "|is outside that|comes only in/i.test(error)) return "fix_input";
  return "retry";
}

// Whether a finished job cost anything, by what it submitted and spent.
const chargedWhenDone = (job: Job): Charged => (!job.submitted || job.spent_credits === 0 ? "no" : job.spent_credits === undefined ? "maybe" : "yes");

export const canRetry = (job: Job): boolean => ["failed", "cancelled", "paused", "interrupted"].includes(job.status);

export type JobRunner = (job: Job) => Promise<string[]>;

// Flow is driven like a careful person would: one generation at a time, with a
// randomised pause between them.
const PAUSE_MIN_MS = Number(process.env.FLOW_MCP_PAUSE_MIN_S ?? 25) * 1000;
const PAUSE_MAX_MS = Number(process.env.FLOW_MCP_PAUSE_MAX_S ?? 70) * 1000;

export class JobQueue {
  private jobs = new Map<string, Job>();
  private working = false;
  private lastFinished = 0;
  // Settled jobs from an earlier run: kept for idempotency keys and chaining, left out of recent().
  private old = new Set<string>();
  pausedReason: string | null = null;
  // This process is closing down: the running job is finished, nothing else starts.
  private draining = false;
  // Why the whole queue is stopped (Flow warned about the account), or null.
  stopped: string | null = null;

  constructor(
    private runner: JobRunner,
    private store?: JobStore,
  ) {}

  // Reads the journal back. Only for the process that owns the Flow tab: in any other, the owner's running jobs would
  // look interrupted.
  restore(): void {
    if (!this.store) return;
    this.stopped = this.store.loadStop();
    for (const job of this.store.load()) {
      if (this.jobs.has(job.id)) continue;
      this.track(job);
      if (isSettled(job)) this.old.add(job.id);
    }
  }

  private track(job: Job): void {
    this.jobs.set(job.id, job);
    if (this.store) journal.set(job, () => this.store!.save(job));
  }

  // The job already made for this key, unless it ended without ever being submitted (then it is safe to buy anew).
  byKey(key: string | undefined): Job | undefined {
    if (!key) return undefined;
    return this.list().reverse().find((j) => j.idempotency_key === key && !((j.status === "failed" || j.status === "cancelled") && !retryBlocked(j)));
  }

  get running(): Job | undefined {
    return this.list().find((j) => j.status === "running");
  }

  // Lets the running job finish and pauses the ones behind it, for flow_retry in the next process.
  async drain(): Promise<void> {
    this.draining = true;
    this.pauseQueued();
    while (this.running) await new Promise((r) => setTimeout(r, 250));
  }

  private pauseQueued(): void {
    for (const job of this.list().filter((j) => j.status === "queued")) {
      job.status = "paused";
      persist(job);
    }
  }

  assertNotStopped(): void {
    if (this.draining) throw new Error("This flow-mcp process is closing down, so nothing was started. Call again in a moment.");
    if (this.stopped) throw new Error(`The queue is stopped, so nothing was started. ${this.stopped} When that is settled, call flow_retry with resume: true.`);
  }

  // Stops everything still waiting. Nothing starts again until resume(), and then only the jobs named to retry().
  stop(reason: string): void {
    this.stopped = reason;
    try {
      this.store?.saveStop(reason);
    } catch (err) {
      console.error(`[flow-mcp] could not save that the queue is stopped: ${err instanceof Error ? err.message : err}`);
    }
    this.pauseQueued();
  }

  resume(): void {
    this.store?.saveStop(null);
    this.stopped = null;
  }

  add(params: SceneParams, idempotency_key?: string): Job {
    const existing = this.byKey(idempotency_key);
    if (existing) return existing;
    this.assertNotStopped();
    const job: Job = {
      id: randomUUID().slice(0, 8),
      status: "queued",
      params,
      files: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
      idempotency_key,
    };
    this.track(job);
    persist(job);
    void this.work();
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  // This run's jobs plus older ones that still need something done.
  recent(): Job[] {
    return this.list().filter((j) => !this.old.has(j.id));
  }

  // The result of a job that ended uncertain has been found and saved.
  resolve(job: Job, files: string[]): void {
    job.files = files;
    job.status = "done";
    job.phase = "done";
    job.error = job.next_action = job.progress = undefined;
    job.submitted = true;
    job.charged = chargedWhenDone(job);
    job.finishedAt = new Date().toISOString();
    persist(job);
  }

  // Puts a failed, cancelled, paused or interrupted job back in line with the same settings and file name. Refuses one that may already have
  // been paid for unless forced. The charge fields stay until it really runs, so cancelling it again loses nothing.
  retry(id: string, force = false): Job | undefined {
    const job = this.jobs.get(id);
    if (job && canRetry(job)) {
      const blocked = retryBlocked(job);
      if (blocked && !force) throw new Error(blocked);
      this.assertNotStopped();
      this.old.delete(id);
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      persist(job);
      void this.work();
    }
    return job;
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    // An uncertain job can be closed once it is known what became of it; its charge fields stay as they are.
    if (job && (job.status === "queued" || job.status === "paused" || job.status === "interrupted" || (job.status === "failed" && retryBlocked(job)))) {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      persist(job);
    }
    return job;
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const job = this.list().find((j) => j.status === "queued");
        if (!job) return;
        if (this.lastFinished) {
          const pause = PAUSE_MIN_MS + Math.random() * (PAUSE_MAX_MS - PAUSE_MIN_MS);
          const remaining = this.lastFinished + pause - Date.now();
          if (remaining > 0) {
            this.pausedReason = `pacing: next generation in ${Math.ceil(remaining / 1000)}s`;
            await new Promise((r) => setTimeout(r, remaining));
            this.pausedReason = null;
          }
        }
        if (job.status !== "queued") continue;
        job.status = "running";
        job.attempts++;
        job.phase = "preparing";
        job.submitted = false;
        job.charged = job.next_action = undefined;
        job.credits = job.quoted_credits = job.spent_credits = undefined;
        job.media_ids = job.notice = undefined;
        persist(job);
        try {
          job.files = await this.runner(job);
          job.status = "done";
          job.error = undefined;
          job.phase = "done";
          job.next_action = undefined;
          job.charged = chargedWhenDone(job);
        } catch (err) {
          job.error = err instanceof Error ? err.message : String(err);
          // Failed tiles are already retried inside Flow (its own Retry button); only an agent that produced nothing
          // is re-queued here. Timeouts are never retried automatically: they may still have spent credits.
          const retryable = !this.draining && !job.submitted && /agent finished without creating/i.test(job.error);
          job.charged = job.submitted ? "maybe" : "no";
          job.next_action = job.submitted ? "reconcile" : (job.next_action ?? nextAction(job.error));
          job.status = retryable && job.attempts <= (job.params.retries ?? 1) ? "queued" : "failed";
          if (err instanceof AccountFlaggedError) {
            job.notice = { code: "account_flagged", text: err.notice };
            this.stop(err.message);
          }
        }
        job.finishedAt = new Date().toISOString();
        this.lastFinished = Date.now();
        persist(job);
      }
    } finally {
      this.working = false;
    }
  }
}
