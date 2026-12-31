import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { FlowError } from "./errors.js";
import { passLock, takeLock } from "./platform.js";

export const FLOW_URL = "https://flow.google.com/";
// Flow's buttons are found by their English names ("Start generation", "Download"...), so Flow has to show in English
// whatever language the Google account uses. `hl=en` on the address does that: `hl=es` turned every label Spanish on
// an English account (2026-10-13), the choice holds through Flow's in-app navigation, and the browser's own language
// changes nothing. It only lasts until the next full page load, so every load adds it and ensureEnglish re-checks.
export const inEnglish = (url: string): string => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};
export const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;
export const HOME_DIR = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
export const PROFILE_DIR = join(HOME_DIR, "chrome-profile");
export const CDP_PORT = Number(process.env.FLOW_MCP_CDP_PORT ?? 9333);
// FLOW_MCP_CDP_URL points at a Chrome someone else runs, such as one on another computer.
export const CDP_URL = (process.env.FLOW_MCP_CDP_URL ?? `http://127.0.0.1:${CDP_PORT}`).replace(/\/+$/, "");
// Says who has the Chrome profile, so two flow-mcp processes never open it twice.
export const PROFILE_LOCK = join(HOME_DIR, "chrome-profile.lock");

// Whether the Chrome we drive is not ours to start: then a dead connection is an error, never a reason to open a local one.
export const chromeIsElsewhere = (env: NodeJS.ProcessEnv = process.env): boolean => env.FLOW_MCP_REMOTE_CHROME === "1" || Boolean(env.FLOW_MCP_CDP_URL);

const CHROME_PATHS = [
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  // Windows also installs Chrome here: 32-bit builds, and per-user installs made without admin rights.
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

let browser: Browser | null = null;

export async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

// The user agent of the Chrome behind the CDP port, which names the system it runs on.
export async function chromeUserAgent(): Promise<string> {
  const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(5000) });
  return ((await res.json()) as { "User-Agent"?: string })["User-Agent"] ?? "";
}

// Real Chrome with a dedicated profile: Google sign-in works normally and the
// session persists, while the user's everyday profile is never touched.
export function chromeExecutable(): string {
  const chromePath = CHROME_PATHS.find((p) => existsSync(p));
  if (!chromePath) throw new Error("Google Chrome not found. Set FLOW_MCP_CHROME to the Chrome executable path.");
  return chromePath;
}

// Visible unless FLOW_MCP_HEADLESS=1. FLOW_MCP_HEADED=1 (what `npm run login` sets) wins over it.
export const wantsHeadless = (env: NodeJS.ProcessEnv = process.env): boolean => env.FLOW_MCP_HEADLESS === "1" && env.FLOW_MCP_HEADED !== "1";
export const isHeadlessUserAgent = (userAgent: string): boolean => /HeadlessChrome/i.test(userAgent);

// The user agent of a windowless Chrome already on the CDP port, or undefined when there is none.
export async function runningHeadless(): Promise<string | undefined> {
  if (!(await cdpUp())) return undefined;
  const ua = await chromeUserAgent();
  return isHeadlessUserAgent(ua) ? ua : undefined;
}

// Asks the running Chrome to quit through DevTools, so its profile is saved, and waits until it is gone.
export async function closeChrome(): Promise<void> {
  const b = await chromium.connectOverCDP(CDP_URL);
  const session = await b.newBrowserCDPSession();
  await session.send("Browser.close").catch(() => {}); // the connection drops with the browser
  browser = null;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (!(await cdpUp())) return void (await new Promise((r) => setTimeout(r, 1000))); // let go of the profile lock
  }
  throw new Error(`The windowless Chrome on port ${CDP_PORT} did not close. Quit it, then run this again.`);
}

// Whether Chrome answers. A tunnel to another computer drops for a moment now and then, so that one gets three tries.
export async function reachChrome(up: () => Promise<boolean> = cdpUp, elsewhere = chromeIsElsewhere(), backoffMs = 500): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    if (await up()) return true;
    if (!elsewhere) return false;
    if (attempt === 3) break;
    await new Promise((r) => setTimeout(r, backoffMs * attempt));
  }
  throw new FlowError("REMOTE_CHROME_UNREACHABLE", `The remote Chrome does not answer at ${CDP_URL} (3 tries). Check that Chrome runs on that computer and that the tunnel to it is up. No local Chrome was opened, and nothing was generated.`, {
    charged: "no",
    next_action: "retry",
  });
}

async function waitForCdp(seconds: number): Promise<boolean> {
  for (let i = 0; i < seconds * 2; i++) {
    if (await cdpUp()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function launchChrome(): Promise<void> {
  const chromePath = chromeExecutable();
  mkdirSync(PROFILE_DIR, { recursive: true });
  const holder = takeLock(PROFILE_LOCK);
  if (holder) {
    // Another process may be opening it right now.
    if (await waitForCdp(20)) return;
    throw new FlowError("PROFILE_LOCKED", `The Flow Chrome profile is in use by process ${holder.pid} (since ${holder.started}), but no Chrome answers on port ${CDP_PORT}. Nothing was closed. Quit that Chrome window or process, then call again. (Lock file: ${PROFILE_LOCK})`, {
      charged: "no",
      next_action: "retry",
      holder_pid: holder.pid,
    });
  }
  const args = [
    `--user-data-dir=${PROFILE_DIR}`,
    `--remote-debugging-port=${CDP_PORT}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(wantsHeadless() ? ["--headless=new", "--window-size=1280,900"] : []),
    inEnglish(FLOW_URL),
  ];
  const child = spawn(chromePath, args, { detached: true, stdio: "ignore" });
  child.on("error", (err) => console.error(`[flow-mcp] could not start Chrome: ${err.message}`));
  child.unref();
  // From here Chrome itself holds the profile: it outlives this process.
  if (child.pid) passLock(PROFILE_LOCK, child.pid);
  if (await waitForCdp(20)) return;
  throw new Error(`Chrome started but CDP port ${CDP_PORT} never came up.`);
}

export async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  if (!(await reachChrome())) await launchChrome();
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch (e) {
    // On a Mac, Chrome keeps running after its last window is closed, and a new CDP connection then fails with
    // "Browser context management is not supported" (seen 2026-12-07 when the Flow window had no tabs left).
    // Opening one tab through DevTools' own endpoint brings a window back; then connect again.
    if (!/context management is not supported/i.test(String(e))) throw e;
    await fetch(`${CDP_URL}/json/new?${inEnglish(FLOW_URL)}`, { method: "PUT" }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 2500));
    browser = await chromium.connectOverCDP(CDP_URL);
  }
  return browser;
}

// The address of the open Flow tab, from Chrome's own tab list: nothing is attached, launched or touched. Undefined when
// Chrome is not running or shows no Flow tab.
export async function peekFlowUrl(): Promise<string | undefined> {
  try {
    const res = await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(1500) });
    const tabs = (await res.json()) as { type: string; url: string }[];
    const only = process.env.FLOW_MCP_TAB;
    return tabs.find((t) => t.type === "page" && FLOW_HOSTS.test(t.url) && (!only || t.url.includes(only)))?.url;
  } catch {
    return undefined;
  }
}

export async function getFlowPage(): Promise<Page> {
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  // FLOW_MCP_TAB (part of an address) makes a test copy drive its own tab and never the shared Flow window.
  const only = process.env.FLOW_MCP_TAB;
  const existing = context.pages().find((p) => FLOW_HOSTS.test(p.url()) && (!only || p.url().includes(only)));
  if (only && !existing) throw new Error(`No Flow tab whose address contains "${only}" (FLOW_MCP_TAB).`);
  if (existing) {
    await ensureEnglish(existing);
    return existing;
  }
  const page = await context.newPage();
  await page.goto(inEnglish(FLOW_URL), { waitUntil: "domcontentloaded" });
  await ensureEnglish(page);
  return page;
}

// Reloads Flow in English when it is showing in another language (a page the user opened by hand, or Flow redirecting
// to an address without hl). Sign-in pages are left alone.
export async function ensureEnglish(page: Page): Promise<void> {
  if (!/^https:\/\/flow\.google\.com\//.test(page.url())) return;
  const lang = () => page.evaluate(() => document.documentElement.lang).catch(() => "");
  const now = await lang();
  if (!now || /^en\b/i.test(now)) return;
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.lang, null, { timeout: 15_000 }).catch(() => {});
  const after = await lang();
  if (after && !/^en\b/i.test(after)) {
    throw new Error(
      `Flow is showing in "${after}" and would not switch to English. flow-mcp finds Flow's buttons by their English names. ` +
        `Add ?hl=en to the end of Flow's address in the Flow Chrome window, or set your Google account's language to English (myaccount.google.com/language).`,
    );
  }
}
