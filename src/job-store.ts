import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "./chrome.js";
import { CreditBudget, retryBlocked, type Job } from "./queue.js";

// Settled jobs are kept this long, for idempotency keys; a job that may have been charged is never dropped.
const KEEP_MS = 30 * 86400_000;

// Done with, nothing left to find out.
export const isSettled = (job: Job): boolean => job.status === "done" || job.status === "cancelled" || (job.status === "failed" && !retryBlocked(job));

// What a job from an earlier process becomes. Nothing ever starts by itself: a job that was waiting is paused, and one
// that was under way may have been charged.
export function reviveJob(job: Job): Job {
  if (job.status !== "queued" && job.status !== "running" && job.status !== "paused") return job;
  if (job.status === "running" || retryBlocked(job)) {
    return { ...job, status: "interrupted", charged: "maybe", next_action: "reconcile", progress: undefined, error: "flow-mcp stopped while this job was under way, so Flow may have finished it and charged for it. Use flow_reconcile." };
  }
  return { ...job, status: "paused", charged: "no", next_action: "retry", progress: undefined };
}

// One JSON file per job, written beside the target and renamed into place, so a crash leaves the old file or the new
// one and never half of either.
export class JobStore {
  constructor(
    private dir = join(HOME_DIR, "jobs"),
    private stopFile = join(HOME_DIR, "queue-stopped.json"),
  ) {}

  save(job: Job): void {
    mkdirSync(this.dir, { recursive: true });
    this.write(join(this.dir, `${job.id}.json`), job);
  }

  // Reads only (apart from clearing out old settled jobs): what a restored job became is written when it next changes.
  load(): Job[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const jobs: Job[] = [];
    for (const name of names.filter((n) => /^[\w-]+\.json$/.test(n))) {
      const file = join(this.dir, name);
      try {
        const job = JSON.parse(readFileSync(file, "utf8")) as Job;
        if (!job.id || !job.params) throw new Error("not a job");
        if (isSettled(job) && Date.now() - Date.parse(job.finishedAt ?? job.createdAt) > KEEP_MS) rmSync(file, { force: true });
        else jobs.push(reviveJob(job));
      } catch (err) {
        console.error(`[flow-mcp] could not read the job record ${file}: ${err instanceof Error ? err.message : err}`);
      }
    }
    CreditBudget.reviveAll(jobs);
    return jobs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  // The reason the queue was stopped outlives a restart too.
  saveStop(reason: string | null): void {
    if (reason === null) return rmSync(this.stopFile, { force: true });
    mkdirSync(HOME_DIR, { recursive: true });
    this.write(this.stopFile, { reason });
  }

  loadStop(): string | null {
    try {
      return (JSON.parse(readFileSync(this.stopFile, "utf8")) as { reason?: string }).reason ?? null;
    } catch {
      return null;
    }
  }

  private write(file: string, data: unknown): void {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flush: true });
    for (let attempt = 1; ; attempt++) {
      try {
        return renameSync(tmp, file);
      } catch (err) {
        // On Windows a virus scanner or indexer holding the old file refuses the rename for a moment.
        if (attempt >= 6 || !["EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "")) {
          rmSync(tmp, { force: true });
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
      }
    }
  }
}
