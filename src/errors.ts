import { BusyError } from "./mutex.js";
import { nextAction, noSpend, type Charged, type NextAction } from "./queue.js";

export { noSpend } from "./queue.js";

// The core methods that can end in a charge. When one of these is cut off, the money may be gone.
export const CAN_CHARGE = new Set(["generate", "edit", "extend", "continue_shot", "retry"]);
export const mayCharge = (method: string, args: unknown): boolean => CAN_CHARGE.has(method) && !(args as { dry_run?: boolean } | undefined)?.dry_run;

export interface ErrorDetails {
  charged?: Charged;
  next_action?: NextAction | "check_status";
  phase?: string;
  [key: string]: unknown;
}

// An error with a code a caller can act on. `details` travels with it from the owner process to a client.
export class FlowError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: ErrorDetails = {},
  ) {
    super(message);
  }
}

// Refuses anything that can cost credits while FLOW_MCP_NO_SPEND=1 is set.
export function assertMaySpend(what: string): void {
  if (!noSpend()) return;
  throw new FlowError("NO_SPEND", `FLOW_MCP_NO_SPEND=1 is set, so ${what} was refused and nothing was charged. dry_run: true still gives the price; only the user can lift this, by removing that setting.`, {
    charged: "no",
    next_action: "fix_input",
    phase: "refused",
  });
}

// What an error looks like to a caller: always a code, whether anything was charged, and what to do next. `charges` is
// for the tools that can spend credits: when one of those ends without a clear answer, it may have been paid for.
export function describeError(err: unknown, charges = false): { code: string; message: string; details: ErrorDetails } {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof BusyError) return { code: err.code, message, details: { running_tool: err.running_tool, charged: "no", next_action: "retry", phase: "refused" } };
  if (err instanceof FlowError) return { code: err.code, message, details: { charged: "no", next_action: nextAction(message), phase: "refused", ...err.details } };
  // A timeout proves nothing about what happened, so it is never offered as safe to run again.
  if ((err as { name?: string } | null)?.name === "TimeoutError" || /timed? ?out|timeout/i.test(message)) {
    return { code: "TIMEOUT", message, details: charges ? { charged: "maybe", next_action: "reconcile", phase: "unknown" } : { charged: "no", next_action: "check_status", phase: "unknown" } };
  }
  return { code: "ERROR", message, details: { charged: "no", next_action: nextAction(message), phase: "refused" } };
}
