import { existsSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import { CDP_URL, FLOW_HOSTS, HOME_DIR, PROFILE_LOCK, chromeIsElsewhere, isHeadlessUserAgent, wantsHeadless } from "./chrome.js";
import { noSpend } from "./errors.js";
import { FFMPEG, FFMPEG_HINT, FFPROBE, readLock, toolVersion } from "./platform.js";
import { isRemoteChrome } from "./remote-download.js";
import { VERSION } from "./version.js";

// The process that owns the Flow tab, as it describes itself.
export interface OwnerInfo {
  version?: string;
  pid?: number;
  busy?: boolean;
  no_spend?: boolean;
  tab_used_by?: string;
  queue_stopped?: string;
  not_answering?: boolean;
}

interface Target {
  type: string;
  url: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

// Asks one tab for 1 + 1 over its own DevTools socket. A tab that hangs (or shows a dialog) never answers, and would block
// everything that attaches to this Chrome. Nothing is changed in the tab, and it is never closed.
export function tabAnswers(wsUrl: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise((done) => {
    let socket: WebSocket;
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {}
      done(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      socket = new WebSocket(wsUrl);
    } catch {
      return finish(false);
    }
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1+1", returnByValue: true } }));
    socket.onmessage = () => finish(true);
    socket.onerror = () => finish(false);
  });
}

const getJson = <T>(path: string): Promise<T | undefined> =>
  fetch(`${CDP_URL}${path}`, { signal: AbortSignal.timeout(3000) }).then((r) => (r.ok ? (r.json() as Promise<T>) : undefined)).catch(() => undefined);

function diskFree(dir: string): { path: string; free_gb: number } | { path: string; error: string } {
  let at = dir;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const { bavail, bsize } = statfsSync(at);
    return { path: dir, free_gb: Number(((bavail * bsize) / 1e9).toFixed(1)) };
  } catch (err) {
    return { path: dir, error: err instanceof Error ? err.message : String(err) };
  }
}

// Everything that can be wrong with the setup, in one answer. Only looks: it opens no Chrome, waits for no lock, touches no
// page and closes nothing, so it also works while a job is running or everything else is stuck.
export async function doctor(o: { owner?: OwnerInfo; output_root: string }) {
  const [version, targets, ffmpeg, ffprobe] = await Promise.all([
    getJson<{ Browser?: string; "User-Agent"?: string }>("/json/version"),
    getJson<Target[]>("/json/list"),
    toolVersion(FFMPEG),
    toolVersion(FFPROBE),
  ]);
  const ua = version?.["User-Agent"] ?? "";
  const pages = (targets ?? []).filter((t) => t.type === "page");
  const probed = await Promise.all(pages.slice(0, 30).map(async (t) => ({ title: t.title, url: t.url, answers: t.webSocketDebuggerUrl ? await tabAnswers(t.webSocketDebuggerUrl) : undefined })));
  const hung = probed.filter((t) => t.answers === false).map(({ title, url }) => ({ title, url }));
  const flow = pages.find((t) => FLOW_HOSTS.test(t.url) || /accounts\.google\.com/.test(t.url));
  const signed_in = flow ? !/\/about|accounts\.google\.com/.test(flow.url) : null;
  const remote = chromeIsElsewhere() || (ua !== "" && isRemoteChrome(ua));
  const lock = readLock(PROFILE_LOCK);
  const disk = [diskFree(HOME_DIR), diskFree(o.output_root)];
  const no_spend = noSpend() || Boolean(o.owner?.no_spend);

  const problems: string[] = [];
  if (!version) {
    problems.push(
      chromeIsElsewhere()
        ? `The remote Chrome does not answer at ${CDP_URL}. Check Chrome there and the tunnel.`
        : lock.state === "held"
          ? `No Chrome answers at ${CDP_URL}, but process ${lock.pid} holds the Flow profile. Quit that Chrome window, then try again.`
          : `No Chrome answers at ${CDP_URL}. That is normal before the first job: it opens by itself. For a first sign-in run \`npm run login\`.`,
    );
  }
  if (signed_in === false) problems.push("Flow is not signed in. Run `npm run login` and sign in by hand.");
  if (hung.length) problems.push(`${hung.length} tab(s) do not answer and can block every tool. Look at them and close them by hand; nothing was closed.`);
  if (!ffmpeg || !ffprobe) problems.push(`${[!ffmpeg && "ffmpeg", !ffprobe && "ffprobe"].filter(Boolean).join(" and ")} not found: joining, narration, captions and chain_previous will not work. Install: ${FFMPEG_HINT}`);
  for (const d of disk) if ("free_gb" in d && d.free_gb < 2) problems.push(`Only ${d.free_gb} GB free for ${d.path}.`);
  if (!o.owner) problems.push("No flow-mcp process owns the Flow tab right now; the next call takes over.");
  else if (o.owner.not_answering) problems.push("The process that owns the Flow tab does not answer. It may be busy; if that lasts, restart the app that started it.");
  else if (o.owner.version !== VERSION) problems.push(`The process that owns the Flow tab runs version ${o.owner.version ?? "older than 0.2.0"}, this one ${VERSION}. Restart the app that started it to load the new code.`);
  if (o.owner?.queue_stopped) problems.push(`The queue is stopped: ${o.owner.queue_stopped}`);

  return {
    healthy: problems.length === 0,
    problems,
    this_process: { version: VERSION, pid: process.pid, node: process.version },
    owner: o.owner ?? null,
    no_spend,
    chrome: { reachable: Boolean(version), cdp_url: CDP_URL, browser: version?.Browser, remote, headless: version ? isHeadlessUserAgent(ua) : null, headless_setting: wantsHeadless() },
    login: { signed_in, flow_url: flow?.url, note: signed_in === null ? "No Flow tab to tell from." : undefined },
    tabs: { open: pages.length, probed: probed.length, hung },
    profile_lock: lock,
    ffmpeg: ffmpeg ?? null,
    ffprobe: ffprobe ?? null,
    disk,
  };
}
