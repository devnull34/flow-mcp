import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function ffmpegBin(): string {
  return process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";
}

export function ffprobeBin(): string {
  return process.env.FLOW_MCP_FFPROBE ?? "ffprobe";
}

export async function requireFfmpeg(): Promise<void> {
  try {
    await execFileAsync(ffmpegBin(), ["-version"]);
  } catch (err: any) {
    throw new Error(`ffmpeg is not installed or not working (${ffmpegBin()}).`);
  }
}

export async function runFfmpeg(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(ffmpegBin(), args);
}

export async function probeMedia(filePath: string): Promise<any> {
  const { stdout } = await execFileAsync(ffprobeBin(), [
    "-v", "quiet",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    filePath,
  ]);
  return JSON.parse(stdout);
}
