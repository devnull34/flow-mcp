// Moving and committing files, renders that fail, per-attempt settings and downloads by GUID: no browser, no credits.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-phase3-"));
process.env.FLOW_MCP_HOME = join(scratch, "home");
process.env.FLOW_MCP_OUTPUT = join(scratch, "out");
process.env.FLOW_MCP_CDP_PORT = "1"; // nothing answers there: no test may reach a real Chrome
after(() => rmSync(scratch, { recursive: true, force: true }));

const { moveFile, samePath } = await import("../dist/platform.js");
const { commitFile } = await import("../dist/commit-file.js");
const { assemble, renderThenCommit } = await import("../dist/assemble.js");
const { attemptParams } = await import("../dist/core.js");
const { DownloadTracker } = await import("../dist/remote-download.js");

let dir;
let count = 0;
beforeEach(() => mkdirSync((dir = join(scratch, `t${++count}`))));
const put = (name, bytes) => {
  writeFileSync(join(dir, name), Buffer.from(bytes));
  return join(dir, name);
};
const pad = Buffer.alloc(16);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), pad]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pad]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), pad]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), pad]);
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), pad]);
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE"), pad]);
const fail = (code) => Object.assign(new Error(code), { code });

describe("moveFile", () => {
  test("renames, replacing what was there", () => {
    const src = put("a", "new");
    const dest = put("b", "old");
    moveFile(src, dest);
    assert.equal(readFileSync(dest, "utf8"), "new");
    assert.deepEqual(readdirSync(dir), ["b"]);
  });

  // Another drive: only a rename inside the destination folder works.
  const otherDrive = (src) => (from, to) => {
    if (from === src) throw fail("EXDEV");
    renameSync(from, to);
  };

  test("copies to another drive and leaves nothing behind", () => {
    const src = put("a", "new");
    const dest = put("b", "old");
    moveFile(src, dest, otherDrive(src));
    assert.equal(readFileSync(dest, "utf8"), "new");
    assert.deepEqual(readdirSync(dir), ["b"]);
  });

  test("keeps both files when the copy cannot be put in place", () => {
    const src = put("a", "new");
    const dest = put("b", "old");
    assert.throws(() => moveFile(src, dest, (from) => { throw fail(from === src ? "EXDEV" : "ENOSPC"); }), /ENOSPC/);
    assert.equal(readFileSync(src, "utf8"), "new");
    assert.equal(readFileSync(dest, "utf8"), "old");
    assert.deepEqual(readdirSync(dir).sort(), ["a", "b"]);
  });

  test("passes on any other error without copying", () => {
    const src = put("a", "new");
    assert.throws(() => moveFile(src, join(dir, "b"), () => { throw fail("ENOENT"); }), /ENOENT/);
    assert.deepEqual(readdirSync(dir), ["a"]);
  });
});

describe("commitFile", () => {
  for (const [name, kind, bytes] of [["mp4", "video", MP4], ["png", "image", PNG], ["jpeg", "image", JPEG], ["webp", "image", WEBP], ["zip", "zip", ZIP], ["wav", "audio", WAV]]) {
    test(`accepts a real ${name}`, () => {
      const dest = put("dest", "old");
      assert.equal(commitFile(put("src", bytes), dest, { kind }), dest);
      assert.deepEqual(readFileSync(dest), bytes);
      assert.deepEqual(readdirSync(dir), ["dest"]);
    });
  }

  for (const [what, kind, bytes, error] of [
    ["an empty file", undefined, "", /empty/],
    ["a ZIP as a video", "video", ZIP, /not a video/],
    ["an MP4 as an image", "image", MP4, /not an image/],
    ["a PNG as a ZIP", "zip", PNG, /not a zip/],
    ["a WebP as audio", "audio", WEBP, /not an audio/],
    ["a web page as a video", "video", "<!doctype html><html></html>", /not a video/],
  ]) {
    test(`refuses ${what} and leaves the old file alone`, () => {
      const src = put("src", bytes);
      const dest = put("dest", "old");
      assert.throws(() => commitFile(src, dest, { kind }), error);
      assert.equal(readFileSync(dest, "utf8"), "old");
      assert.deepEqual(readdirSync(dir).sort(), ["dest", "src"]);
    });
  }

  test("refuses a file that is not there", () => assert.throws(() => commitFile(join(dir, "gone"), join(dir, "dest")), /not found/));

  test("puts the file back when the last rename fails", () => {
    const src = put("src", MP4);
    const dest = put("dest", "old");
    const move = (from, to) => {
      if (to === dest) throw fail("EPERM");
      renameSync(from, to);
    };
    assert.throws(() => commitFile(src, dest, { kind: "video", move }), /EPERM/);
    assert.equal(readFileSync(dest, "utf8"), "old");
    assert.deepEqual(readFileSync(src), MP4);
    assert.deepEqual(readdirSync(dir).sort(), ["dest", "src"]);
  });
});

describe("rendering a film", () => {
  test("a finished render replaces the old film", async () => {
    const out = put("final.mp4", "old");
    const result = await renderThenCommit(out, async (part) => {
      assert.equal(basename(part), "final.part.mp4");
      assert.equal(dirname(part), dir);
      writeFileSync(part, MP4);
      assert.equal(readFileSync(out, "utf8"), "old");
      return "ok";
    });
    assert.equal(result, "ok");
    assert.deepEqual(readFileSync(out), MP4);
    assert.deepEqual(readdirSync(dir), ["final.mp4"]);
  });

  test("a failed render leaves the old film and no half-made one", async () => {
    const out = put("final.mp4", "old");
    await assert.rejects(renderThenCommit(out, async (part) => {
      writeFileSync(part, "half");
      throw new Error("ffmpeg failed");
    }), /ffmpeg failed/);
    assert.equal(readFileSync(out, "utf8"), "old");
    assert.deepEqual(readdirSync(dir), ["final.mp4"]);
  });

  test("refuses its own working file as a clip, and does not delete it", async () => {
    const clip = put("final.part.mp4", MP4);
    await assert.rejects(assemble({ dir, clips: [clip], music_volume: 0, output_name: "final" }), /cannot be one of its inputs/);
    assert.ok(existsSync(clip));
  });
});

describe("samePath", () => {
  test("ignores case on Windows only", () => {
    assert.ok(samePath("C:\\a\\Final.mp4", "C:\\a\\final.mp4", "win32"));
    assert.ok(samePath("C:/a/b/../Final.mp4", "c:\\A\\final.mp4", "win32"));
    assert.ok(!samePath("C:\\a\\final.mp4", "C:\\b\\final.mp4", "win32"));
    assert.ok(!samePath("/a/Final.mp4", "/a/final.mp4", "linux"));
    assert.ok(samePath("/a/b/../final.mp4", "/a/final.mp4", "linux"));
  });
});

describe("settings for one attempt", () => {
  test("a retry with reference_previous starts from the caller's own references", async () => {
    const job = { params: { prompt: "p", type: "image", reference_from: "prev", reference_images: ["one.png", "two.png"], budget: { total: 5 } } };
    const asked = structuredClone(job.params);
    const files = () => ["scene-01.mp4", "scene-01.png"];
    const first = await attemptParams(job.params, files);
    const second = await attemptParams(job.params, files);
    assert.deepEqual(first.reference_images, ["scene-01.png", "one.png", "two.png"]);
    assert.deepEqual(second.reference_images, first.reference_images);
    assert.deepEqual(job.params, asked);
    assert.equal(first.budget, job.params.budget, "the credit budget stays shared");
  });

  test("changing an attempt's references never reaches the job", async () => {
    const params = { prompt: "p", type: "image", reference_images: ["one.png"] };
    (await attemptParams(params, () => undefined)).reference_images.push("other.png");
    assert.deepEqual(params.reference_images, ["one.png"]);
  });

  test("says which scene is missing its result", async () => {
    await assert.rejects(attemptParams({ reference_from: "prev" }, () => []), /reference_previous.*prev/);
    await assert.rejects(attemptParams({ chain_from: "prev" }, () => ["a.png"]), /chain_previous.*prev/);
  });
});

describe("downloads by GUID", () => {
  const setup = () => {
    const chrome = new EventEmitter();
    const tracker = new DownloadTracker();
    tracker.listen(chrome, (guid) => `/dl/${guid}`);
    return {
      tracker,
      begin: (guid) => chrome.emit("Browser.downloadWillBegin", { guid }),
      progress: (guid, state, filePath) => chrome.emit("Browser.downloadProgress", { guid, state, filePath }),
    };
  };
  const tick = () => new Promise((r) => setTimeout(r, 1));

  test("an overlapping download that finishes first is not taken", async () => {
    const { tracker, begin, progress } = setup();
    begin("earlier");
    const before = tracker.now();
    const got = tracker.next(before, 5000, tick);
    begin("ours");
    begin("other");
    progress("earlier", "completed");
    progress("other", "completed");
    let settled = false;
    void got.then(() => (settled = true));
    for (let i = 0; i < 10; i++) await tick();
    assert.equal(settled, false);
    progress("ours", "inProgress");
    progress("ours", "completed");
    assert.deepEqual(await got, { guid: "ours", path: "/dl/ours" });
  });

  test("uses the path Chrome reports", async () => {
    const { tracker, begin, progress } = setup();
    begin("g");
    progress("g", "completed", "/elsewhere/g");
    assert.equal((await tracker.next(new Set(), 1000, tick)).path, "/elsewhere/g");
  });

  test("ignores progress for a download it never saw begin", async () => {
    const { tracker, progress } = setup();
    progress("stranger", "completed", "/x");
    await assert.rejects(tracker.next(new Set(), 10, tick), /never started/);
  });

  test("reports a cancelled or unfinished download", async () => {
    const { tracker, begin, progress } = setup();
    begin("g");
    await assert.rejects(tracker.next(new Set(), 10, tick), /did not finish/);
    progress("g", "canceled");
    await assert.rejects(tracker.next(new Set(), 1000, tick), /canceled/);
  });
});
