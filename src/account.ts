import type { Page } from "playwright-core";
import { FlowError } from "./errors.js";

// FLOW_MCP_ACCOUNT: the Google account address this Flow Chrome profile is expected to be signed in as. When set,
// every paid Start is only pressed after the address shown in Flow's own account panel matches it. Neither the
// expected address nor the visible one ever appears in an error message.
export function expectedAccount(): string | undefined {
  const v = process.env.FLOW_MCP_ACCOUNT?.trim();
  return v ? v : undefined;
}

// Fails closed: an address that cannot be read counts as a mismatch.
export function accountMismatch(visible: string | undefined | null, expected = expectedAccount()): boolean {
  const e = expected?.trim().toLowerCase();
  if (!e) return false;
  const v = visible?.trim().toLowerCase();
  return !v || v !== e;
}

export function accountError(): FlowError {
  return new FlowError(
    "ACCOUNT_MISMATCH",
    "The Flow window is signed in to a different Google account than FLOW_MCP_ACCOUNT expects. Sign in again, or unset FLOW_MCP_ACCOUNT. Nothing was generated.",
    { charged: "no", next_action: "reauth" },
  );
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

// The account panel shows the signed-in address. Read it, then close the panel again.
export async function visibleAccountEmail(page: Page): Promise<string | undefined> {
  const btn = page.getByRole("button", { name: "Account details" });
  if (!(await btn.count().catch(() => 0))) return undefined;
  try {
    await btn.first().click({ timeout: 3000 });
    const text = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
    return text.match(EMAIL)?.[0];
  } catch {
    return undefined;
  } finally {
    const close = page.getByRole("button", { name: "Close account panel" });
    if (await close.first().isVisible().catch(() => false)) await close.first().click({ timeout: 3000 }).catch(() => {});
  }
}

export async function assertAccount(page: Page): Promise<void> {
  const expected = expectedAccount();
  if (!expected) return;
  const visible = await visibleAccountEmail(page);
  if (accountMismatch(visible, expected)) throw accountError();
}
