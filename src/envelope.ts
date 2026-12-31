import { describeError } from "./errors.js";

export interface Envelope {
  ok: boolean;
  code: string;
  message: string;
  details: unknown;
}

export type ToolResult = { content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown>; isError?: boolean };

const result = (envelope: Envelope, text: unknown, isError?: true): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(text, null, 2) }],
  structuredContent: { ...envelope },
  ...(isError ? { isError } : {}),
});

// The text stays what it always was, for clients that only read that; structuredContent carries { ok, code, message, details }.
export function success(data: unknown, extra: object = {}): ToolResult {
  const body = data && typeof data === "object" && !Array.isArray(data) ? { ...data, ...extra } : data;
  const { still_working, note } = (body ?? {}) as { still_working?: boolean; note?: string };
  return result({ ok: true, code: still_working ? "STILL_WORKING" : "OK", message: still_working ? (note ?? "") : "", details: body }, body);
}

export function failure(err: unknown, charges = false): ToolResult {
  const { code, message, details } = describeError(err, charges);
  return result({ ok: false, code, message, details }, { error: message, code, ...details }, true);
}
