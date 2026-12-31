// Downloads, followed by the id (GUID) Chrome gives each one. Chrome itself reports when a download begins, when it is
// finished and where the file is, so no folder is ever watched and nothing else that lands on disk can be taken for ours.
//
// Chrome may also run on ANOTHER computer (its CDP port reached through an SSH tunnel). It then writes files to that
// computer's disk, and Playwright's download.saveAs() reads a local path too. That case goes over the CDP connection we
// already have, with no ssh/scp or shared folder: an <input type=file> pointed at the reported path lets the page read
// the bytes.
//
// TODO (B3): fetching a tile's own media URL when the menu download fails is left out on purpose. Which size suffix is
// the original has to be measured against a menu download first.
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { CDPSession, Page } from "playwright-core";
import { CDP_URL, HOME_DIR, chromeUserAgent, getBrowser } from "./chrome.js";

// A folder on Chrome's computer, in that computer's own path style. Chrome creates it.
const REMOTE_DIR = process.env.FLOW_MCP_REMOTE_DOWNLOADS ?? "/tmp/flow-mcp-downloads";
const LOCAL_DIR = join(HOME_DIR, "downloads");
const CHUNK = 4 * 1024 * 1024;

interface Download {
  state: "inProgress" | "completed" | "canceled";
  path: string;
}

// Every download Chrome has reported, by GUID, in the order they began.
export class DownloadTracker {
  private downloads = new Map<string, Download>();

  // `pathOf` is where "allowAndName" puts a download; Chrome's own report of the path wins when it gives one, which also
  // covers a file that went elsewhere because another CDP client reset the folder.
  listen(session: Pick<CDPSession, "on">, pathOf: (guid: string) => string): void {
    session.on("Browser.downloadWillBegin", ({ guid }) => void this.downloads.set(guid, { state: "inProgress", path: pathOf(guid) }));
    session.on("Browser.downloadProgress", ({ guid, state, filePath }) => {
      const d = this.downloads.get(guid);
      if (!d) return;
      d.state = state;
      if (filePath) d.path = filePath;
    });
  }

  now(): Set<string> {
    return new Set(this.downloads.keys());
  }

  // Waits for the first download that began after `before` was taken, and only for that one: another download that
  // overlaps it, even one that finishes sooner, is never returned in its place.
  async next(before: Set<string>, timeoutMs: number, sleep: (ms: number) => Promise<unknown>): Promise<{ guid: string; path: string }> {
    const deadline = Date.now() + timeoutMs;
    let guid: string | undefined;
    for (;;) {
      guid ??= [...this.downloads.keys()].find((g) => !before.has(g));
      const d = guid === undefined ? undefined : this.downloads.get(guid);
      if (guid !== undefined && d?.state === "completed") return { guid, path: d.path };
      if (d?.state === "canceled") throw new Error("Chrome canceled the download (is its disk full, or its download folder not writable?).");
      if (Date.now() >= deadline) break;
      await sleep(250);
    }
    const waited = `within ${Math.round(timeoutMs / 1000)} s`;
    throw new Error(guid === undefined ? `Flow was asked for the download but Chrome never started one ${waited}.` : `Chrome started the download but did not finish it ${waited}.`);
  }
}

let session: CDPSession | undefined;
let remote = false; // Chrome runs on another computer
const tracker = new DownloadTracker();

// Chrome names its own system in its user agent; a different one from ours means it is not on this computer. Two
// computers with the same system look alike, so FLOW_MCP_REMOTE_CHROME=1 (or 0) settles it by hand, and so does a
// FLOW_MCP_CDP_URL on another host.
const otherHost = !["127.0.0.1", "localhost", "[::1]"].includes(new URL(CDP_URL).hostname);
export function isRemoteChrome(userAgent: string, platform: string = process.platform, override = process.env.FLOW_MCP_REMOTE_CHROME ?? (otherHost ? "1" : undefined)): boolean {
  if (override === "1" || override === "0") return override === "1";
  const theirs = /Windows/.test(userAgent) ? "win32" : /Macintosh/.test(userAgent) ? "darwin" : /Linux|CrOS/.test(userAgent) ? "linux" : undefined;
  return theirs !== undefined && theirs !== platform;
}

// Points Chrome's downloads at our folder and listens to its reports. Called before every download, because another CDP
// client attaching resets the folder browser-wide.
export async function watchDownloads(): Promise<void> {
  remote = isRemoteChrome(await chromeUserAgent().catch(() => ""));
  if (!remote) mkdirSync(LOCAL_DIR, { recursive: true });
  // The old session goes first: Chrome drops a session's download override when that session ends.
  await session?.detach().catch(() => {});
  session = await (await getBrowser()).newBrowserCDPSession();
  tracker.listen(session, (guid) => (remote ? `${REMOTE_DIR}/${guid}` : join(LOCAL_DIR, guid)));
  await session.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: remote ? REMOTE_DIR : LOCAL_DIR, eventsEnabled: true });
}

// The downloads known before the click, to hand to fetchDownload after it.
export const downloadsNow = (): Set<string> => tracker.now();

// Waits for the download the click started and returns its path on this computer.
export async function fetchDownload(page: Page, before: Set<string>, timeoutMs: number): Promise<string> {
  const { guid, path } = await tracker.next(before, timeoutMs, (ms) => page.waitForTimeout(ms));
  if (remote) return copyFromChrome(page, path, join(LOCAL_DIR, guid));
  if (!existsSync(path)) throw new Error(`Chrome reported the download finished, but the file is not at ${path}.`);
  return path;
}

async function copyFromChrome(page: Page, remotePath: string, localPath: string): Promise<string> {
  const cdp = await page.context().newCDPSession(page);
  try {
    // Never attached to the document, so neither Flow nor its upload handling sees it.
    const { result } = await cdp.send("Runtime.evaluate", { expression: `Object.assign(document.createElement("input"), { type: "file" })` });
    const objectId = result.objectId;
    if (!objectId) throw new Error("no file input");
    await cdp.send("DOM.setFileInputFiles", { files: [remotePath], objectId });
    const call = async <T>(functionDeclaration: string, ...args: number[]): Promise<T> => {
      const r = await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value as T;
    };
    const size = await call<number>("function () { return this.files[0]?.size ?? 0; }");
    if (!size) throw new Error("the file is missing or empty there");
    mkdirSync(join(localPath, ".."), { recursive: true });
    const fd = openSync(localPath, "w");
    try {
      let done = 0;
      while (done < size) {
        const base64 = await call<string>(
          `function (from, to) {
            return new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(this.files[0].slice(from, to));
            });
          }`,
          done,
          Math.min(done + CHUNK, size),
        );
        const bytes = Buffer.from(base64, "base64");
        if (!bytes.length) throw new Error(`reading stopped at ${done} of ${size} bytes`);
        writeSync(fd, bytes);
        done += bytes.length;
      }
    } finally {
      closeSync(fd);
    }
    return localPath;
  } catch (err) {
    rmSync(localPath, { force: true });
    throw new Error(`The download finished on the remote Chrome (${remotePath}) but could not be copied here: ${(err as Error).message}`);
  } finally {
    await cdp.detach().catch(() => {});
  }
}
