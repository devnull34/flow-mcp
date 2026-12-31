import type { Page } from "playwright-core";

export type NoticeCode = "account_flagged" | "auth_required" | "quota_exceeded" | "rate_limited" | "refused";
export interface Notice {
  code: NoticeCode;
  text: string;
}

// Flow (or Google) says the account looks suspicious. Everything stops: another submit can only make it worse.
export class AccountFlaggedError extends Error {
  constructor(readonly notice: string) {
    super(`Flow warned about this account: "${notice}" The whole queue is stopped and nothing will be retried. Look at the Flow window before going on.`);
  }
}

// Most serious first: a text that fits several gets the first one.
const CODES: [NoticeCode, RegExp][] = [
  ["account_flagged", /(unusual|suspicious)[\s_]+activity|account (has been |is |was )?(temporarily )?(flagged|suspended|restricted|disabled)/i],
  ["auth_required", /signed out|sign in (again|to continue)|session (has )?(expired|ended)|unauthenticated/i],
  ["quota_exceeded", /quota|(not enough|insufficient|out of|no more) (ai )?credits|(daily|weekly|monthly|24.hour) (limit|window)|reached (your|the) limit/i],
  ["rate_limited", /rate.?limit|too many requests|too (quickly|fast)|slow down/i],
  ["refused", /violat|against our polic|prominent people|(can.?t|cannot|unable to|couldn.?t) (generate|create)/i],
];

export function classifyNotice(text: string | undefined): NoticeCode | undefined {
  return text ? CODES.find(([, re]) => re.test(text))?.[0] : undefined;
}

// Toasts and alerts by their ARIA roles and the Material snack bar, never by Flow's own class names. Tiles and the prompt
// box are left out on purpose: they quote the user's prompt, which may well say "unusual activity".
const NOTICES = '[role="alert"], [role="status"], [aria-live="assertive"], [aria-live="polite"], mat-snack-bar-container';
export async function readNotices(page: Page): Promise<string[]> {
  return page.evaluate(
    (sel) =>
      [...document.querySelectorAll<HTMLElement>(sel)]
        .filter((e) => !e.closest("flow-grid-tile-container, flow-prompt-box"))
        .map((e) => (e.innerText || e.textContent || "").replace(/\s+/g, " ").trim())
        .filter((t) => t && t.length < 500),
    NOTICES,
  );
}

const flat = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();

// Looks for notices every `everyMs` until stopped (a toast is on screen for a few seconds). It only reads the page.
// `ignore` holds texts that are not news: what was showing before the click.
export function watchNotices(page: Page, prompt = "", ignore: string[] = [], everyMs = 700): { seen: Notice[]; stop: () => void } {
  const seen: Notice[] = [];
  const known = new Set(ignore.map(flat));
  const own = flat(prompt);
  let stopped = false;
  void (async () => {
    while (!stopped) {
      for (const text of await readNotices(page).catch(() => [] as string[])) {
        const key = flat(text);
        if (known.has(key)) continue;
        known.add(key);
        // Our own prompt read back ("12% <prompt>") is not a notice.
        const code = classifyNotice(own ? key.split(own).join(" ") : key);
        if (code && !own.includes(key)) seen.push({ code, text });
      }
      await new Promise((r) => setTimeout(r, everyMs).unref());
    }
  })();
  return { seen, stop: () => void (stopped = true) };
}
