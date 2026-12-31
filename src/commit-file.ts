import { closeSync, existsSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { basename } from "node:path";
import { moveFile } from "./platform.js";

export type FileKind = "video" | "image" | "zip" | "audio";

function firstBytes(file: string): Buffer {
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  return head;
}

// Chrome's "allowAndName" writes each download under a bare id with NO extension, so there is nothing to copy from
// the filename and everything was landing as .mp4 - including stills, which arrived as clip-01.mp4. Read the first
// bytes instead and name the file after what it actually is.
export function extensionOf(file: string): string {
  const head = firstBytes(file);
  const text = (from: number, to: number) => head.subarray(from, to).toString("latin1");
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpeg";
  if (head[0] === 0x89 && text(1, 4) === "PNG") return ".png";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return ".webp";
  if (text(4, 8) === "ftyp") return ".mp4";
  if (text(0, 4) === "GIF8") return ".gif";
  // Flow hands back a ZIP when one tile holds several takes (a generation made at x2-x4): the takes come bundled.
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  // Anything else is unknown. Naming it .mp4 (the old fallback) made two ZIPs look like broken videos and broke a cut.
  return ".bin";
}

function isKind(file: string, kind: FileKind): boolean {
  const ext = extensionOf(file);
  if (kind === "video") return ext === ".mp4";
  if (kind === "zip") return ext === ".zip";
  if (kind === "image") return [".jpeg", ".png", ".webp", ".gif"].includes(ext);
  const head = firstBytes(file);
  const start = head.toString("latin1");
  // WAV, MP3 (tagged or bare frames), FLAC, Ogg, M4A.
  return (start.startsWith("RIFF") && start.slice(8, 12) === "WAVE") || /^(ID3|fLaC|OggS)/.test(start) || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) || ext === ".mp4";
}

// Puts a finished file in its place in one step: checked first, brought next to `dest` as <dest>.part, then renamed, so
// `dest` is always either the old file or the complete new one. When the last step fails, the file goes back to `src`
// rather than being lost.
export function commitFile(src: string, dest: string, { kind, move = moveFile }: { kind?: FileKind; move?: (src: string, dest: string) => void } = {}): string {
  if (!existsSync(src)) throw new Error(`File not found: ${src}`);
  if (!statSync(src).size) throw new Error(`"${basename(src)}" is empty, so it was not saved as ${dest}.`);
  if (kind && !isKind(src, kind)) throw new Error(`"${basename(src)}" is not ${kind === "image" || kind === "audio" ? "an" : "a"} ${kind} file, so it was not saved as ${dest}.`);
  const part = `${dest}.part`;
  let staged = false;
  try {
    move(src, part);
    staged = true;
    move(part, dest);
  } catch (err) {
    if (staged && !existsSync(src)) {
      try {
        move(part, src);
      } catch {
        throw new Error(`Could not save ${dest} (${(err as Error).message}). The complete file is at ${part}.`);
      }
    }
    rmSync(part, { force: true });
    throw err;
  }
  return dest;
}
