import { execFile, execFileSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, posix, win32 } from "node:path";

// Everything that differs between macOS, Windows and Linux lives here, so the rest of the code stays the same on all
// three. macOS is the tested platform; the Windows and Linux branches are written to each system's own documented
// tools but have not been run on a real machine yet.
export const IS_MAC = process.platform === "darwin";
export const IS_WIN = process.platform === "win32";

// How the panel names this computer and its bin, so nothing says "Mac" on a PC.
export const COMPUTER = IS_MAC ? "this Mac" : IS_WIN ? "this PC" : "this computer";
export const BIN = IS_MAC ? "the Mac's Trash" : IS_WIN ? "the Recycle Bin" : "the Trash";

export const FFMPEG_HINT = IS_MAC ? "brew install ffmpeg" : IS_WIN ? "winget install Gyan.FFmpeg" : "sudo apt install ffmpeg";

export const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";
export const FFPROBE = process.env.FLOW_MCP_FFPROBE ?? "ffprobe";

// The first line of `<tool> -version`, or undefined when it is not installed or does not run.
export function toolVersion(tool: string): Promise<string | undefined> {
  return new Promise((ok) => {
    execFile(tool, ["-version"], { timeout: 10_000, windowsHide: true }, (err, stdout) => ok(err ? undefined : stdout.split(/\r?\n/)[0].trim()));
  });
}

// PowerShell single-quoted string: the only character that needs escaping is the quote itself.
export const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function powershell(script: string, timeout = 120_000): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only asks; it never stops anything
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // there, but another user's
  }
}

// When a process started, in ms, or undefined when the system does not say.
export function processStartedAt(pid: number): number | undefined {
  try {
    const text = IS_WIN
      ? powershell(`(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`, 15_000)
      : execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
    const at = Date.parse(text.trim());
    return Number.isNaN(at) ? undefined : at;
  } catch {
    return undefined;
  }
}

export interface LockHolder {
  pid: number;
  started: string;
}

// Who holds a lock file. A dead process holds nothing, and neither does one that started after the lock was written: its
// number was used again (after a reboot, say). When the start time cannot be read, the holder counts as alive.
export function readLock(file: string): { state: "free" } | ({ state: "held" | "stale" } & Partial<LockHolder>) {
  let holder: Partial<LockHolder>;
  try {
    holder = JSON.parse(readFileSync(file, "utf8")) as Partial<LockHolder>;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "free" } : { state: "stale" };
  }
  const { pid, started } = holder;
  if (!Number.isInteger(pid) || pid! <= 0 || !isAlive(pid!)) return { state: "stale", pid, started };
  const since = pid === process.pid ? undefined : processStartedAt(pid!);
  const reused = since !== undefined && since > Date.parse(started ?? "") + 5000;
  return { state: reused ? "stale" : "held", pid, started };
}

// Takes the lock for this process, or returns who has it. The holder is never touched.
export function takeLock(file: string): Partial<LockHolder> | undefined {
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, lockText(process.pid), { flag: "wx" });
      return undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 5) throw err;
    }
    const seen = readLock(file);
    if (seen.state === "held") return seen.pid === process.pid ? undefined : { pid: seen.pid, started: seen.started };
    if (seen.state === "stale") rmSync(file, { force: true });
  }
}

const lockText = (pid: number) => JSON.stringify({ pid, started: new Date().toISOString() } satisfies LockHolder);

// Hands a lock this process holds to another one (the Chrome it just started, which outlives it).
export const passLock = (file: string, pid: number): void => writeFileSync(file, lockText(pid));

// Whether two paths name the same file. Windows ignores upper and lower case, so Final.mp4 and final.mp4 are one file.
export function samePath(a: string, b: string, platform: string = process.platform): boolean {
  return platform === "win32" ? win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase() : posix.resolve(a) === posix.resolve(b);
}

// Renames a file onto `dest`, replacing it. On Windows a virus scanner or indexer holding either file refuses that for
// a moment, so it is tried a few times.
function renameFile(src: string, dest: string, rename: typeof renameSync): void {
  for (let attempt = 1; ; attempt++) {
    try {
      return rename(src, dest);
    } catch (err) {
      if (!IS_WIN || attempt >= 6 || !["EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
    }
  }
}

// Moves a file, also onto another drive, where a plain rename answers EXDEV: then it is copied beside `dest`, flushed to
// disk and renamed, so `dest` never holds half a file, and only then is `src` removed. `rename` is there for the tests.
export function moveFile(src: string, dest: string, rename: typeof renameSync = renameSync): void {
  try {
    return renameFile(src, dest, rename);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
  }
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    copyFileSync(src, tmp);
    const fd = openSync(tmp, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameFile(tmp, dest, rename);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  // The move is done; a source that will not go is only a leftover.
  try {
    rmSync(src, { force: true });
  } catch (err) {
    console.error(`[flow-mcp] could not remove ${src} after copying it: ${err instanceof Error ? err.message : err}`);
  }
}

// Puts a file or folder in the system's own bin so it can be restored: the Mac's Trash, Windows' Recycle Bin, or the
// freedesktop Trash on Linux. Never deletes anything outright.
export function moveToBin(target: string): string {
  if (IS_MAC) {
    const bin = join(homedir(), ".Trash");
    const name = basename(target);
    const ext = extname(name);
    const dest = existsSync(join(bin, name)) ? join(bin, `${name.slice(0, name.length - ext.length)}-${Date.now()}${ext}`) : join(bin, name);
    renameSync(target, dest);
    return dest;
  }
  if (IS_WIN) {
    const kind = statSync(target).isDirectory() ? "DeleteDirectory" : "DeleteFile";
    powershell(
      `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::${kind}(${psQuote(target)}, 'OnlyErrorDialogs', 'SendToRecycleBin')`,
    );
    return BIN;
  }
  try {
    execFileSync("gio", ["trash", target], { stdio: "ignore" });
    return BIN;
  } catch {
    const bin = join(homedir(), ".local", "share", "Trash", "files");
    mkdirSync(bin, { recursive: true });
    const dest = join(bin, `${basename(target)}-${Date.now()}`);
    renameSync(target, dest);
    return dest;
  }
}

// Unpacks a ZIP with the system's own tools: tar on macOS and Windows 10+ is bsdtar, which reads ZIPs; unzip is the
// fallback (Linux, older Windows). Returns every file inside, however deeply the archive nested them.
export function extractZip(zip: string, dest: string): string[] {
  mkdirSync(dest, { recursive: true });
  try {
    execFileSync("tar", ["-xf", zip, "-C", dest], { stdio: "ignore" });
  } catch {
    execFileSync("unzip", ["-o", "-q", zip, "-d", dest], { stdio: "ignore" });
  }
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      if (f.startsWith(".") || f === "__MACOSX") continue;
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dest);
  return files;
}

// Opens a page in the default browser.
export function openUrl(url: string): void {
  try {
    if (IS_MAC) execFileSync("open", [url], { stdio: "ignore" });
    else if (IS_WIN) execFileSync("cmd", ["/c", "start", "", url], { stdio: "ignore", windowsHide: true });
    else execFileSync("xdg-open", [url], { stdio: "ignore" });
  } catch {
    // Opening the browser is a convenience; the address is printed either way.
  }
}
