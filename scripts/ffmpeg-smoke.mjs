// Runs the parts that hand paths to ffmpeg, with the real one: joining, a voiceover, the watermark mask, a clip's last frame.
// Free, no browser. `npm run build && node scripts/ffmpeg-smoke.mjs`; CI runs it on Windows, where drive letters bite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "flow mcp smoke-")); // a space, like many Windows user folders
process.env.FLOW_MCP_HOME = join(dir, "home");
const { assemble } = await import("../dist/assemble.js");
const { extractLastFrame } = await import("../dist/chain.js");
const { FFMPEG, FFPROBE } = await import("../dist/platform.js");

try {
  // Dark clips with a small bright four-point star in the corner, standing in for the watermark.
  const clips = ["0x203040", "0x402030"].map((color, i) => {
    const file = join(dir, `scene-0${i + 1}.mp4`);
    execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=${color}:s=640x360:r=24:d=2`, "-f", "lavfi", "-i", "sine=440:r=48000:d=2",
      "-vf", "geq=lum='if(lte(pow(abs(X-588)/12,2/3)+pow(abs(Y-308)/12,2/3),1),235,lum(X,Y))':cb='cb(X,Y)':cr='cr(X,Y)'", "-pix_fmt", "yuv420p", "-shortest", file]);
    return file;
  });
  const voice = join(dir, "voice.wav");
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=300:r=48000:d=3", voice]);

  const film = await assemble({ dir, clips, voiceover: voice, music_volume: 0.25, output_name: "film", remove_watermark: true });
  assert.match(film.watermark, /painted out/);
  assert.ok(Math.abs(film.duration - 4) < 0.3, `duration ${film.duration}`);
  const seconds = Number(execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", film.output], { encoding: "utf8" }));
  assert.ok(Math.abs(seconds - 4) < 0.3, `file lasts ${seconds}`);
  // The star is gone: the brightest pixel in the corner is dark again.
  const corner = execFileSync(FFMPEG, ["-v", "error", "-ss", "1", "-i", film.output, "-frames:v", "1", "-vf", "crop=40:40:568:288,format=gray", "-f", "rawvideo", "-"]);
  assert.ok(Math.max(...corner) < 120, `corner still shows ${Math.max(...corner)}`);
  assert.ok(statSync(await extractLastFrame(film.output)).size > 0);
  console.log("ffmpeg smoke test passed:", execFileSync(FFMPEG, ["-version"], { encoding: "utf8" }).split("\n")[0].trim());
} finally {
  rmSync(dir, { recursive: true, force: true });
}
