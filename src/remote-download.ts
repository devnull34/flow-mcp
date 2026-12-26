// Downloads when Chrome runs on ANOTHER computer (its CDP port reached through an SSH tunnel). Chrome then writes files
// to that computer's disk, so watching local folders never finds them, and Playwright's download.saveAs() reads a local
// path too. Everything here goes over the CDP connection we already have, with no ssh/scp or shared folder: Chrome
// reports each finished download and its path, and an <input type=file> pointed at that path lets the page read the bytes.
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { CDPSession, Page } from "playwright-core";
import { getBrowser } from "./chrome.js";

// A folder on Chrome's computer, in that computer's own path style. Chrome creates it.
const REMOTE_DIR = process.env.FLOW_MCP_REMOTE_DOWNLOADS ?? "/tmp/flow-mcp-downloads";
const CHUNK = 4 * 1024 * 1024;

interface RemoteDownload {
  state: "inProgress" | "completed" | "canceled";
  path: string;
}

let session: CDPSession | undefined;
const downloads = new Map<string, RemoteDownload>();

// Chrome names its own system in its user agent; a different one from ours means it is not on this computer. Two
// computers with the same system look alike, so FLOW_MCP_REMOTE_CHROME=1 (or 0) settles it by hand.
export function isRemoteChrome(userAgent: string, platform: string = process.platform, override = process.env.FLOW_MCP_REMOTE_CHROME): boolean {
  if (override === "1" || override === "0") return override === "1";
  const theirs = /Windows/.test(userAgent) ? "win32" : /Macintosh/.test(userAgent) ? "darwin" : /Linux|CrOS/.test(userAgent) ? "linux" : undefined;
  return theirs !== undefined && theirs !== platform;
}

// Called before every download, like the local override, because another CDP client attaching resets the folder.
export async function watchRemoteDownloads(): Promise<void> {
  // The old session goes first: Chrome drops a session's download override when that session ends.
  await session?.detach().catch(() => {});
  session = await (await getBrowser()).newBrowserCDPSession();
  session.on("Browser.downloadWillBegin", ({ guid }) => downloads.set(guid, { state: "inProgress", path: `${REMOTE_DIR}/${guid}` }));
  session.on("Browser.downloadProgress", ({ guid, state, filePath }) => {
    const d = downloads.get(guid);
    if (!d) return;
    d.state = state;
    if (filePath) d.path = filePath;
  });
  await session.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: REMOTE_DIR, eventsEnabled: true });
}

export const remoteDownloadsNow = (): string[] => [...downloads.keys()];

// Waits for a download that is not in `before`, copies it into `localDir` and returns the local path.
export async function fetchRemoteDownload(page: Page, before: Set<string>, localDir: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(250);
    for (const [guid, d] of downloads) {
      if (before.has(guid) || d.state === "inProgress") continue;
      if (d.state === "canceled") throw new Error("The remote Chrome canceled the download (is its disk full, or its download folder not writable?).");
      return await copyFromChrome(page, d.path, join(localDir, guid));
    }
  }
  throw new Error(`Flow started the download but the remote Chrome never reported it finished (its folder: ${REMOTE_DIR}).`);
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
