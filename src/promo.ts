import { Page } from "playwright-core";

// Conservative promo dialog guard: closes bonus-credit promo dialogs by their explicit close/dismiss button ONLY.
// Never clicks claim/accept/decline. Selectors should be confirmed live before relying on them.
export async function closePromoDialogs(page: Page): Promise<boolean> {
  const promoDialogs = page.locator("div[role='dialog'], flow-promo-dialog, .promo-modal, .bonus-credits-dialog");
  const count = await promoDialogs.count().catch(() => 0);
  if (!count) return false;

  let closedAny = false;
  for (let i = 0; i < count; i++) {
    const dialog = promoDialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) continue;

    // Look for explicit close or dismiss buttons (e.g. "Close", "Dismiss", "No thanks", "X" button)
    // NEVER click claim/accept/decline/redeem.
    const closeBtn = dialog.getByRole("button", { name: /^(close|dismiss|no thanks|skip|not now)$/i }).first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click({ timeout: 3000 }).catch(() => {});
      closedAny = true;
      continue;
    }

    const ariaClose = dialog.locator("button[aria-label*='Close' i], button[aria-label*='Dismiss' i], .close-button, button.close").first();
    if (await ariaClose.isVisible().catch(() => false)) {
      await ariaClose.click({ timeout: 3000 }).catch(() => {});
      closedAny = true;
    }
  }
  return closedAny;
}
