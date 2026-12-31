import { randomUUID } from "node:crypto";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

// Whether a job cost credits. "maybe" is the honest answer whenever Start generation was pressed and no finished file
// came back: a timeout or a failed download proves nothing about what Flow did (a shot was paid for twice that way).
export type Charged = "no" | "maybe" | "yes";
export type NextAction = "retry" | "reconcile" | "fix_input" | "reauth";

// The number in a Flow credit text ("1,200 credits" -> 1200). Null when there is not exactly one plain whole number,
// so callers stop instead of guessing: /\d+/ read "1,200 credits" as 1.
export function parseCredits(text: string): number | null {
  const found = text.match(/-?\d[\d,.]*/g) ?? [];
  if (found.length !== 1) return null;
  return /^(\d+|\d{1,3}(,\d{3})+)$/.test(found[0]) ? Number(found[0].replace(/,/g, "")) : null;
}

// max_total_credits for one flow_generate call, shared by all its scenes and shrinking with every submit.
export class CreditBudget {
  private spent = 0;
  constructor(readonly total: number) {}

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
  progress?: string;
  note?: string;
  error?: string;
  // Scene numbers a batch still could not make after all its own retries; flow_retry redoes just these.
  failed_scenes?: number[];
  createdAt: string;
  finishedAt?: string;
}

// Call right BEFORE the click that spends credits: if the click itself throws, it may still have landed.
export function markSubmitted(job: Job, quote?: number): void {
  job.params.budget?.spend(quote);
  job.submitted = true;
  job.charged = "maybe";
  job.phase = "submitted";
  if (quote !== undefined) job.credits = job.spent_credits = quote;
}

// Only for Flow's own explicit "You have not been charged".
export function markNotCharged(job: Job, next: NextAction = "retry"): void {
  job.params.budget?.refund(job.spent_credits ?? 0);
  job.submitted = false;
  job.charged = "no";
  job.next_action = next;
  job.credits = job.spent_credits = 0;
}

// Why a job must not simply be run again, or undefined when it is safe.
export function retryBlocked(job: Job): string | undefined {
  if (!job.submitted && (!job.charged || job.charged === "no")) return undefined;
  return (
    `Job ${job.id} (${job.params.file_stem}) was already submitted to Flow and ${job.charged === "yes" ? "was" : "may have been"} charged, so running it again could pay twice. ` +
    `Look for the result with flow_assets and fetch it with flow_download (free); pass force: true only if it is not there or you want another paid take.`
  );
}

// What to do about a failure that happened before anything was submitted.
function nextAction(error: string): NextAction {
  if (/not signed in|npm run login/i.test(error)) return "reauth";
  if (/max_credits|max_total_credits|no video whose title|not found|not accept|has no "|is outside that|comes only in/i.test(error)) return "fix_input";
  return "retry";
}

export type JobRunner = (job: Job) => Promise<string[]>;

// Flow is driven like a careful person would: one generation at a time, with a
// randomised pause between them.
const PAUSE_MIN_MS = Number(process.env.FLOW_MCP_PAUSE_MIN_S ?? 25) * 1000;
const PAUSE_MAX_MS = Number(process.env.FLOW_MCP_PAUSE_MAX_S ?? 70) * 1000;

export class JobQueue {
  private jobs = new Map<string, Job>();
  private working = false;
  private lastFinished = 0;
  pausedReason: string | null = null;

  constructor(private runner: JobRunner) {}

  add(params: SceneParams): Job {
    const job: Job = {
      id: randomUUID().slice(0, 8),
      status: "queued",
      params,
      files: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    void this.work();
    return job;
  }

  get busy(): boolean {
    return this.list().some((j) => j.status === "running");
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  // Puts a failed or cancelled job back in line with the same settings and file name. Refuses one that may already have
  // been paid for unless forced. The charge fields stay until it really runs, so cancelling it again loses nothing.
  retry(id: string, force = false): Job | undefined {
    const job = this.jobs.get(id);
    if (job && (job.status === "failed" || job.status === "cancelled")) {
      const blocked = retryBlocked(job);
      if (blocked && !force) throw new Error(blocked);
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      void this.work();
    }
    return job;
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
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
        try {
          job.files = await this.runner(job);
          job.status = "done";
          job.error = undefined;
          job.phase = "done";
          job.next_action = undefined;
          job.charged = !job.submitted || job.spent_credits === 0 ? "no" : job.spent_credits === undefined ? "maybe" : "yes";
        } catch (err) {
          job.error = err instanceof Error ? err.message : String(err);
          // Failed tiles are already retried inside Flow (its own Retry button); only an agent that produced nothing
          // is re-queued here. Timeouts are never retried automatically: they may still have spent credits.
          const retryable = !job.submitted && /agent finished without creating/i.test(job.error);
          job.charged = job.submitted ? "maybe" : "no";
          job.next_action = job.submitted ? "reconcile" : (job.next_action ?? nextAction(job.error));
          job.status = retryable && job.attempts <= (job.params.retries ?? 1) ? "queued" : "failed";
        }
        job.finishedAt = new Date().toISOString();
        this.lastFinished = Date.now();
      }
    } finally {
      this.working = false;
    }
  }
}
