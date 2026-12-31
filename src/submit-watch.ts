import type { Page, Request, Response } from "playwright-core";

// Reads what Flow's own page gets back when Start generation is pressed. Strictly passive: it listens to the page's
// requests and replies and never sends, changes or repeats one. The reply format is not documented and may change any
// day, so everything that is not plainly understood is "unknown" and the grid stays the judge.
export interface SubmitReply {
  outcome: "accepted" | "refused" | "unknown";
  // Only an explicit refusal is "no". An accepted job is "maybe" until its file is here (Flow refunds failures).
  charged: "no" | "maybe";
  media_ids: string[];
  reason?: string;
}

const UUID = /(?:^|\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ID_KEY = /^(generated_?)?(media|asset)(_?generation)?_?ids?$/i;
const RESULT_KEY = /^(generated_?)?(media|operations?)$/i;
// What the job was made FROM, echoed back: never a result.
const INPUT_KEY = /input|reference|source|request|parent|original/i;
// The server answered before doing any work. INTERNAL, UNAVAILABLE, DEADLINE_EXCEEDED, ABORTED... may hide a started job.
const REFUSED_STATUS = /^(INVALID_ARGUMENT|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|NOT_FOUND|OUT_OF_RANGE)$/;
const REFUSED_CODE = [400, 401, 402, 403, 404, 422, 429];

function collectIds(value: unknown, out: Set<string>, ignore: Set<string>, key = "", inResult = false): void {
  if (typeof value === "string") {
    const id = ID_KEY.test(key) || (inResult && key === "name") ? value.match(UUID)?.[1].toLowerCase() : undefined;
    if (id && !ignore.has(id)) out.add(id);
  } else if (Array.isArray(value)) {
    for (const v of value) collectIds(v, out, ignore, key, inResult);
  } else if (value && typeof value === "object") {
    const within = inResult || RESULT_KEY.test(key);
    for (const [k, v] of Object.entries(value)) if (!INPUT_KEY.test(k)) collectIds(v, out, ignore, k, within);
  }
}

// `ignore`: media ids that were in the request or the grid already, so an echoed input is never taken for the result.
export function classifySubmitReply(reply: { status?: number; body?: string | null }, ignore: Iterable<string> = []): SubmitReply {
  const unknown = (reason: string, media_ids: string[] = []): SubmitReply => ({ outcome: "unknown", charged: "maybe", media_ids, reason });
  if (!reply.body?.trim()) return unknown("no readable reply");
  let data: unknown;
  try {
    data = JSON.parse(reply.body.replace(/^\)\]\}'\s*/, ""));
  } catch {
    return unknown("the reply is not JSON");
  }
  if (Array.isArray(data) && data.length === 1) data = data[0];
  if (!data || typeof data !== "object" || Array.isArray(data)) return unknown("unexpected reply");

  const ids = new Set<string>();
  collectIds(data, ids, new Set([...ignore].map((i) => i.toLowerCase())));
  const media_ids = [...ids];
  const { error } = data as { error?: { code?: unknown; status?: unknown; message?: unknown } };
  if (error) {
    const status = typeof error === "object" && typeof error.status === "string" ? error.status : "";
    const code = typeof error === "object" && typeof error.code === "number" ? error.code : reply.status;
    // The details carry Flow's own reason (e.g. an "unusual activity" code), so keep them, cut short.
    const said = typeof error === "object" && typeof error.message === "string" ? error.message : "";
    const reason = `${said} ${JSON.stringify(error)}`.trim().slice(0, 400);
    const explicit = typeof error === "object" && (status ? REFUSED_STATUS.test(status) : REFUSED_CODE.includes(code ?? 0));
    return explicit && !media_ids.length ? { outcome: "refused", charged: "no", media_ids: [], reason } : unknown(reason, media_ids);
  }
  if (!reply.status || reply.status < 200 || reply.status > 299) return unknown(`HTTP ${reply.status ?? "?"}`, media_ids);
  if (/_FAILED"/.test(reply.body)) return unknown("part of the reply says failed", media_ids);
  const started = Object.entries(data).some(([k, v]) => RESULT_KEY.test(k) && Array.isArray(v) && v.length > 0);
  return media_ids.length || started ? { outcome: "accepted", charged: "maybe", media_ids } : unknown("unexpected reply");
}

// One click can send several requests (x2 variants). One accepted is accepted; refused only when every one of them was.
export function mergeReplies(replies: SubmitReply[], pending = 0): SubmitReply {
  const media_ids = [...new Set(replies.flatMap((r) => r.media_ids))];
  if (replies.some((r) => r.outcome === "accepted")) return { outcome: "accepted", charged: "maybe", media_ids };
  if (!pending && replies.length && replies.every((r) => r.outcome === "refused")) return replies[0];
  return { outcome: "unknown", charged: "maybe", media_ids, reason: replies.find((r) => r.outcome === "unknown")?.reason };
}

// A POST to Google whose method name says "generate". NOT confirmed against the live page: when Flow calls it something
// else nothing matches, the outcome stays "unknown" and the job runs on what the grid shows, as it always did.
export function isSubmitRequest(method: string, url: string): boolean {
  if (method !== "POST") return false;
  const u = new URL(url);
  if (!/(^|\.)(google\.com|googleapis\.com)$/.test(u.hostname)) return false;
  return /generate/i.test(u.pathname) && !/token|upload|title|suggest|url|prompt|caption|status|log/i.test(u.pathname);
}

const WINDOW_MS = 20_000;
const BODY_MS = 15_000;

// Arm right before the click; stop() takes the listeners off again.
export function armSubmitWatch(page: Page, known: Iterable<string>, onReply?: (merged: SubmitReply) => void): { result: () => SubmitReply; stop: () => void } {
  const until = Date.now() + WINDOW_MS;
  const ignore = new Set(known);
  const pending = new Set<Request>();
  const replies: SubmitReply[] = [];
  let stopped = false;
  const settle = (request: Request, reply: SubmitReply) => {
    if (stopped || !pending.delete(request)) return;
    replies.push(reply);
    onReply?.(mergeReplies(replies, pending.size));
  };
  const onRequest = (request: Request) => {
    try {
      if (Date.now() > until || !isSubmitRequest(request.method(), request.url())) return;
      for (const id of request.postData()?.match(UUIDS) ?? []) ignore.add(id);
      pending.add(request);
    } catch {
      /* an unreadable request is simply not watched */
    }
  };
  const onResponse = async (response: Response) => {
    const request = response.request();
    if (!pending.has(request)) return;
    const late = new Promise<null>((r) => setTimeout(() => r(null), BODY_MS).unref());
    const body = await Promise.race([response.text().catch(() => null), late]);
    settle(request, classifySubmitReply({ status: response.status(), body }, ignore));
  };
  // A dropped connection says nothing about whether the request arrived.
  const onFailed = (request: Request) => settle(request, classifySubmitReply({ body: null }));
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);
  return {
    result: () => mergeReplies(replies, pending.size),
    stop: () => {
      stopped = true;
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onFailed);
    },
  };
}
