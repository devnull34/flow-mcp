import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { assemble, voiceTrack } from "./assemble.js";
import { GEMINI_VOICES, geminiKey, saveGeminiKey, speakWithGemini } from "./gemini.js";
import { KOKORO_DEFAULT_VOICE, KOKORO_MB, KOKORO_VOICES, kokoroReady, speakWithKokoro } from "./kokoro.js";
import { extractFirstFrame, extractFrameAt, extractLastFrame } from "./chain.js";
import { burnCaptions, captionedName, captionSetup, previewCaptions, transcribe } from "./captions.js";
import { presenter } from "./presenter.js";
import { CLASSIC_ASPECTS, IMAGE_ASPECTS, characterLook, createCharacter, createProject, downloadAsset, downloadCollection, trashAsset, editCharacter, endSubmission, findMedia, getFlowState, listAssets, peekFlowState, saveMedia, forgetCharacter, listCharacters, rememberCharacter, runAgentBatch, runContinue, runEdit, runExtend, runGeneration } from "./flow.js";
import { CreditBudget, JobQueue, canRetry, retryBlocked, type Job, type SceneParams } from "./queue.js";
import { doctor } from "./doctor.js";
import { FlowError, assertMaySpend, noSpend } from "./errors.js";
import { VERSION } from "./version.js";
import { JobStore, isSettled } from "./job-store.js";
import { BusyError, NamedMutex } from "./mutex.js";
import { AccountFlaggedError } from "./notice-watch.js";
import { BIN, COMPUTER, FFMPEG, FFMPEG_HINT, moveToBin, toolVersion } from "./platform.js";
import { TECHNIQUES, techniqueById } from "./techniques.js";

export const OUTPUT_ROOT = process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out");
const words = (s: string) => s.split(/[^a-z0-9]+/i).filter((w) => w.length > 3).map((w) => w.toLowerCase());

// The folder a project's files go in, always one inside the films folder: "..", "." and "" would be the films folder's
// parent or the films folder itself.
export function projectDir(project: string): string {
  const name = project.replace(/[^\w.-]+/g, "_");
  const dir = resolve(OUTPUT_ROOT, name);
  if (/^\.*$/.test(name) || dirname(dir) !== resolve(OUTPUT_ROOT)) throw new Error(`"${project}" is not a usable project name. Use letters, numbers, dashes or underscores.`);
  return dir;
}

// Strict: a misspelled "max_credit" used to be dropped without a word, and the scene ran on the default cap.
const sceneSchema = z.strictObject({
  prompt: z.string().min(1).describe("Full English prompt for one clip: action, shot and camera move, location, style, light, sound."),
  type: z.enum(["video", "image"]).default("video"),
  model: z
    .string()
    .optional()
    .describe("Model label as shown in Flow, e.g. 'Omni 1.2 Flash' (Flow's default video model since 2026-11-21), 'Veo 3.1 - Lite', 'Nano Banana Pro'. Images default to the newest Nano Banana (Nano Banana 3 since 2026-12-08); video omitted keeps Flow's current model."),
  aspect_ratio: z.enum(IMAGE_ASPECTS).optional().describe("Images: 21:9, 16:9, 4:3, 3:2, 5:4, 4:1, 8:1, 9:16, 3:4, 2:3, 4:5, 1:4, 1:8 or 1:1 (all but 16:9, 9:16, 4:3, 3:4 and 1:1 need Nano Banana 3, the default, or 2.1). Video: 16:9 or 9:16 only."),
  duration: z.number().int().min(3).max(15).optional().describe("Video length in seconds. Omni 1.2 Flash: any whole second from 3 to 15. Veo 3.1 - Lite: 4, 6 or 8 (8 when left out)."),
  resolution: z.enum(["360p", "720p"]).optional().describe("Video resolution. Omni models only."),
  max_credits: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Safety cap: the scene is skipped (nothing spent) if Flow quotes more credits than this. Default: the call's max_credits, else 25."),
  variants: z.number().int().min(1).max(4).optional().describe("Outputs per prompt (each one spends credits). Default 1."),
  first_frame: z
    .string()
    .optional()
    .describe("First frame: absolute image path, 'asset:<title>' for an image already in the Flow project, or the absolute path of a finished clip (.mp4) to start exactly on its last frame - chain_previous across separate calls."),
  first_frame_at: z
    .number()
    .min(0)
    .optional()
    .describe("When first_frame is a clip: start from the frame at this second instead of its last frame, e.g. right where the speech ends, so dead time at the end of a take is skipped. Cut that clip at the same second in flow_assemble's `trims` and the join stays invisible."),
  last_frame: z
    .string()
    .optional()
    .describe("Last frame: absolute image path, 'asset:<title>', or the absolute path of a finished clip (.mp4) to end exactly where that clip begins. With first_frame set to the clip before, this redoes a middle clip and keeps both cuts invisible."),
  reference_images: z
    .array(z.string())
    .max(3)
    .optional()
    .describe(
      "Reference media: absolute image paths, or 'asset:<title>' for media or characters already in the Flow project. Flow's COMPOSER takes references OR first/last frames on a video scene, never both, so with frames set these are skipped and the job says so. Flow itself can do both via agent mode (save the last frame, Animate it, then add the character).",
    ),
  download_quality: z.enum(["original", "upscaled"]).optional().describe("'upscaled' fetches 1080p video / 2K image (free, slower). Default original."),
  retries: z.number().int().min(0).max(3).default(1).describe("Automatic retries when Flow itself reports the generation failed."),
  technique: z.string().optional().describe("Id from flow_techniques (e.g. 'orbit-360'); its exact phrase is appended to the prompt. One per scene."),
  on_screen_text: z
    .boolean()
    .optional()
    .describe("Video only: true when words SHOULD appear in the picture (a sign, a title card). By default every video prompt forbids subtitles and on-screen text, because Omni otherwise burns in its own garbled captions."),
  outfit: z
    .string()
    .max(300)
    .optional()
    .describe("What a referenced character wears in this scene when it differs from their saved look, e.g. 'a plain cream crewneck sweatshirt'. The character lock then keeps face, hair and build but takes the clothes from here."),
  reference_previous: z
    .boolean()
    .optional()
    .describe("Use the previous scene's finished image as an extra reference, so this scene inherits its exact drawing of the characters, style and palette. Best way to keep a set of stills on-model."),
  chain_previous: z
    .boolean()
    .optional()
    .describe("Continue the previous scene in this call: its last frame becomes this scene's first frame. Not valid on the first scene or together with first_frame."),
});

const idempotency_key = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Any text of your own that names this one request. Calling again with the same key returns the job(s) already made instead of buying them twice, even after a restart (kept 30 days). Only a job that ended before anything was submitted is made anew. Use a new key for every new request.");

const dry_run = z
  .boolean()
  .optional()
  .describe("true = spend nothing: checks the request against the open Flow project and answers with Flow's own price (where Flow shows one) and the settings it would use. Start generation is never pressed and no job is queued; only the composer's settings are moved. Allowed with FLOW_MCP_NO_SPEND=1.");

// Raw shapes double as MCP input schemas and, wrapped in z.object, as HTTP body validators.
const captionFields = {
  video: z.string().min(1).describe("Absolute path of the video to caption: any MP4 or MOV on this computer, such as a film made with flow_assemble."),
  style: z
    .enum(["bold", "highlight", "reveal", "clean", "boxed"])
    .default("bold")
    .describe(
      "bold: big capitals, 1-3 words at a time, the spoken word lights up (the short-form look). highlight: the spoken word sits on a coloured block. reveal: words appear as they are said. clean: classic subtitles. boxed: white words on a dark band.",
    ),
  position: z
    .union([z.enum(["bottom", "middle", "top"]), z.number().min(0).max(100)])
    .default("bottom")
    .describe("bottom, middle or top - or a number for an exact height: how far down the frame the middle of the caption sits, 0 = top edge, 100 = bottom edge."),
  size: z
    .union([z.enum(["small", "medium", "large"]), z.number().min(40).max(250)])
    .default("medium")
    .describe("small, medium, large, or a percentage of the style's normal size (100 = medium, 150 = half again as big)."),
  lead: z
    .number()
    .min(-0.5)
    .max(0.5)
    .optional()
    .describe("Seconds the highlight runs ahead of the voice. Default 0.12; raise it if words still light up late, lower it if early."),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Highlight colour as #RRGGBB, for bold, highlight and reveal."),
  letters: z
    .enum(["as_said", "capitals", "lowercase"])
    .optional()
    .describe("as_said keeps normal capitals (sentence starts, names); capitals is the high-energy short-form look; lowercase is the calm, casual look, and names still keep their capital in it. Default: capitals for bold, as_said for the rest."),
  names: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe("Lowercase only: names to keep capitalised even where they start a sentence (e.g. [\"Juno\"]). Names in the middle of a sentence are found by themselves."),
  text: z.string().max(50_000).optional().describe("Corrected words, to fix anything misheard. Timings are kept for every word that still matches; a line break starts a new caption."),
  words: z
    .array(z.object({ text: z.string().min(1), start: z.number().min(0), end: z.number().min(0) }))
    .max(5000)
    .optional()
    .describe("Word timings to use instead of hearing the whole video, e.g. from flow_transcribe on each clip of a joined film, shifted by where each clip starts in it. Use it when the film's own sound (music, a train, crowd) throws the timing off. text still corrects the words on top."),
  language: z
    .string()
    .default("auto")
    .describe(
      "Spoken language as a code: en, es, fr, de, pt, tr, ja, zh, ar... Pass it whenever you know it. auto detects it (a 60 MB detector downloads once). English uses a 148 MB model; every other language a 574 MB one, each downloaded the first time.",
    ),
};

export const shapes = {
  status: {
    detailed: z
      .boolean()
      .optional()
      .describe("Left out: the plan and credits, every job that is unfinished or uncertain, and the 10 most recently finished ones, prompts cut to 160 characters. true: every job with its full prompt. false: like left out, but skips the plan/credits readout, which briefly opens Flow's account panel."),
  },
  doctor: {},
  generate: {
    project: z.string().min(1).describe("Folder name for the downloaded clips, e.g. 'HotelPromo'."),
    scenes: z.array(sceneSchema).min(1).max(100),
    // A cap given once for the whole call used to be dropped without a word (unknown key), and every scene ran on the
    // default 25: two "quote only" test clips with max_credits 0 were generated and charged (2026-12-16).
    max_credits: z.number().int().min(0).optional().describe("Safety cap for every scene that does not set its own (default 25). 0 = quote only, nothing is generated."),
    max_total_credits: z.number().int().min(0).optional().describe("Spending cap for the whole call: every submitted scene uses up its quote, and a scene that no longer fits (or whose quote cannot be read) is not started. Forced retries of these scenes count against it too."),
    idempotency_key,
    dry_run,
  },
  wait: {
    job_ids: z.array(z.string()).optional().describe("Job ids from a queued call, or the task_id of a call that answered still_working. Default: every queued job."),
    timeout_seconds: z.number().int().min(5).max(900).default(40).describe("An MCP call returns after at most 40 s whatever this says, so call again until finished is true."),
    detailed: z.boolean().optional().describe("true: every job with its full prompt. Default: prompts cut to 160 characters and, without job_ids, only the 10 most recently finished jobs next to the unfinished ones."),
  },
  cancel: { job_id: z.string() },
  reconcile: { job_id: z.string().describe("A job whose charged is 'maybe': interrupted, timed out, or failed after it was submitted.") },
  retry: {
    job_ids: z.array(z.string()).optional().describe("Jobs to re-queue. Default: every failed job that is safe to run again; the others are listed under skipped. Paused jobs (left waiting by a restart or a stopped queue) only start when named here."),
    resume: z.boolean().default(false).describe("Start a queue that was stopped because Flow warned about the account. Only after the user has looked at the Flow window and said to go on. Paused jobs still have to be named in job_ids."),
    force: z.boolean().default(false).describe("Run the named job_ids again even though they were already submitted and may have been charged. Only after flow_assets shows the result is not in Flow, or when the user wants another paid take. Ignored without job_ids."),
  },
  assets: { kind: z.enum(["image", "video", "scene"]).optional() },
  download: {
    project: z.string().min(1).describe("Local folder name under the output root."),
    assets: z.array(z.string().min(1)).max(30).default([]).describe("Titles (or title prefixes) from flow_assets, in the order they should be numbered."),
    quality: z.enum(["original", "upscaled"]).default("original"),
    collection: z
      .string()
      .min(1)
      .optional()
      .describe("Name of a Flow collection: every image in it comes down in ONE ZIP (originals), each under its own title. Use it to fetch a batch whose download stopped."),
  },
  assemble: {
    project: z.string().min(1).describe("Same project name used in flow_generate."),
    clips: z.array(z.string()).optional().describe("Absolute clip paths in play order. Default: every scene-NN.mp4 in the project folder (first variant of each)."),
    music: z.string().optional().describe("Absolute path to a music file; looped and trimmed to the film length."),
    music_volume: z.number().min(0).max(1).default(0.25),
    end_hold: z.object({ seconds: z.number().min(0).max(10), fade: z.number().min(0).max(10).optional() }).optional().describe("Hold the last frame this many seconds at the end, fading to black over its last `fade` seconds."),
    music_curve: z.array(z.object({ at: z.number().min(0), volume: z.number().min(0).max(2) })).optional().describe("Music level over the film on top of music_volume: {at: seconds, volume}, straight lines between points. Fade in, drop for a quiet moment, rise for the ending."),
    duck_music: z.boolean().optional().describe("Pull the music down automatically while the voiceover speaks, and let it back up in the gaps."),
    clip_volume: z
      .number()
      .min(0)
      .max(1)
      .default(1)
      .describe("Volume of the clips' own sound, 0-1. Lower it (around 0.2-0.3) so a narration sits clearly on top; 1 keeps it as recorded."),
    voiceover: z.string().optional().describe("Absolute path to a voiceover audio file, starts at 0:00."),
    voice_lines: z
      .array(
        z.object({
          file: z.string().min(1).describe("Take to cut the line from: audio or video (its sound is used)."),
          from: z.number().min(0).optional().describe("Start of the line within the take, seconds (from flow_transcribe word times)."),
          to: z.number().min(0).optional().describe("End of the line within the take, seconds."),
          at: z.number().min(0).describe("Where the line starts in the film, seconds."),
          max_seconds: z.number().min(0.2).optional().describe("Longest it may last; a longer line is sped up slightly (at most 1.25x)."),
        }),
      )
      .max(60)
      .optional()
      .describe(
        "A timed voiceover built from separate lines, each placed at its own moment in the film - for example lines cut from several Flow takes in your avatar's voice, each landing on the title it describes. Replaces `voiceover`.",
      ),
    output_name: z.string().default("final"),
    hold_last_frame: z.boolean().default(true).describe("Freeze the final frame so a longer voiceover is not cut off."),
    trims: z
      .array(
        z
          .object({
            from: z.number().min(0).optional(),
            to: z.number().min(0).optional(),
            volume: z.number().min(0).max(2).optional().describe("This clip's own sound level, 1 = as made. Lower a take whose background noise is louder than the clip before it, so the room does not jump at the cut."),
            fade_in: z.number().min(0).max(2).optional().describe("Seconds to fade this clip's sound in (trimmed edges always get 0.015 s so a cut never clicks)."),
            fade_out: z.number().min(0).max(2).optional().describe("Seconds to fade this clip's sound out."),
            soften_in: z.number().min(0).max(3).optional().describe("For a clip that continues the one before from its last frame: if it starts noticeably sharper than that clip ends (a visible 'skip' at the join), it opens equally soft and sharpens over this many seconds (1 is good). Measured automatically; does nothing when the two already match."),
            saturation: z.number().min(0.5).max(2).optional().describe("Scales this clip's colour (1 = as is). For a clip animated from the last frame of the one before, which can come back paler, so the join shows: measure both sides and match."),
            crop: z
              .object({
                x: z.number().min(0).max(1).optional().describe("Left edge, as a fraction of the width. Default: centred."),
                y: z.number().min(0).max(1).optional().describe("Top edge, as a fraction of the height. Default: centred."),
                w: z.number().min(0.1).max(1).describe("Width kept, as a fraction (0.8 = a 1.25x punch-in)."),
                h: z.number().min(0.1).max(1).optional().describe("Height kept; defaults to w, which keeps the frame's shape."),
              })
              .optional()
              .describe("Punch in on part of this clip, e.g. {x: 0, y: 0, w: 0.78} drops the bottom and right edges to hide something the model put in a corner."),
          })
          .nullable(),
      )
      .optional()
      .describe("One entry per clip, in play order: the seconds of that clip to keep, e.g. [{from: 0.6}, null, {to: 8.4}] cuts a dead start off clip 1 and an awkward pause off the end of clip 3 (null keeps a clip whole). The same clip may be listed twice with two windows to cut a repeated or fluffed line out of its middle. Use flow_transcribe's word times to find the cut points, and never cut inside a stray sound at the start of a take."),
    end_card: z
      .object({
        text: z.string().min(1).max(120).describe("The words, e.g. 'Link in bio' or 'Desk lamp · link below'. A line break starts a new line."),
        seconds: z.number().min(1).max(10).optional().describe("How long it shows. Default 2.5."),
      })
      .optional()
      .describe("A closing card: big centred words over the film's own last frame, blurred and darkened. Free, made on this computer."),
    inserts: z
      .array(
        z.object({
          clip: z.string().min(1).describe("Absolute path of the cutaway clip, e.g. a product close-up."),
          over: z.number().int().min(1).describe("Which clip it covers, counting from 1 in play order."),
          at: z.number().min(0).describe("Where it starts, in seconds into that clip's kept part (after its trim)."),
          seconds: z.number().min(0.2).optional().describe("How long it shows. Default: as long as the cutaway lasts, or to the end of the covered clip."),
          from: z.number().min(0).optional().describe("Start inside the cutaway clip. Default 0."),
          volume: z.number().min(0).max(1).optional().describe("The cutaway's own sound under the covered clip's sound. Default 0.3."),
          crop: z
            .object({ x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional(), w: z.number().min(0.1).max(1), h: z.number().min(0.1).max(1).optional() })
            .optional()
            .describe("Crop the cutaway like a clip's `trims` crop (fractions), e.g. to take a vertical picture out of a 16:9 export."),
        }),
      )
      .optional()
      .describe("B-roll cutaways: show another clip's picture over part of a clip while that clip's own sound keeps playing - the person keeps talking over the product shot and the picture cuts back to them mid-take, in sync and at the same loudness. Better than voice_lines when the line comes from one of the film's own clips."),
    size: z
      .string()
      .regex(/^\d{2,4}x\d{2,4}$/)
      .optional()
      .describe("Film size as WIDTHxHEIGHT, e.g. '1080x1920' for a phone-ready vertical master. Default: the biggest clip, after any crop."),
    loudness: z
      .number()
      .min(-30)
      .max(-9)
      .optional()
      .describe("Level the finished film's sound to this loudness in LUFS. Flow's takes come out near -24, which is quiet on a phone; social video sits around -14."),
    remove_watermark: z
      .boolean()
      .optional()
      .describe("Paint out the sparkle mark Google's video models put in the bottom-right corner, found automatically and filled from the pixels around it (no crop). The invisible SynthID mark stays, and platforms still expect an AI-content label."),
    watermark_margin: z.number().min(0).max(40).optional().describe("With remove_watermark: grow the mask by this many pixels and make it a diamond. Use about 10 after a long Extend chain, where the mark has been redrawn thicker. Look at the corner afterwards."),
  },
  transcribe: {
    video: z.string().min(1).describe("Absolute path of a video or audio file on this computer."),
    language: z.string().default("auto").describe("Spoken language code (en, es, tr, ja...) or auto. Pass it whenever you know it."),
    words: z.boolean().default(true).describe("Include every word with its start and end time in seconds."),
  },
  caption_preview: captionFields,
  presenter: {
    project: z.string().min(1).describe("Films folder to save into."),
    presenter: z.string().min(1).describe("Absolute path of the talking recording (an avatar video, say). Its sound plays throughout."),
    segments: z
      .array(
        z.object({
          from: z.number().min(0).describe("Start in the recording, in seconds."),
          to: z.number().min(0).describe("End in the recording, in seconds."),
          layout: z.enum(["full", "corner"]).describe("full: the presenter fills the frame. corner: a circle in the corner over `background`."),
          zoom: z
            .object({ from: z.number().min(1).max(3).optional(), to: z.number().min(1).max(3).optional(), x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional() })
            .optional()
            .describe("Full layout only. A slow move from `from` to `to`, where 1 is the whole frame; x and y are the point to zoom toward, as fractions of the frame (default 0.5, 0.45)."),
          background: z
            .object({
              clip: z.string().min(1),
              from: z.number().min(0).optional(),
              retime: z.array(z.object({ from: z.number().min(0), to: z.number().min(0), speed: z.number().min(0.1).max(8) })).optional().describe("Parts of the clip to play faster or slower, so its action lands on the presenter's words. Times are in the original clip; `from` above is measured after this."),
            })
            .optional()
            .describe("Corner layout only: the clip behind the presenter, and where in it to start."),
          shrink: z.number().min(0.1).max(3).optional().describe("Corner layout only: animate from full frame into the circle over this many seconds at the start of the stretch."),
        }),
      )
      .min(1)
      .describe("The film in order. Each stretch is cut in as listed."),
    corner: z
      .object({
        position: z.enum(["bottom-right", "bottom-left", "top-right", "top-left"]).optional(),
        size: z.number().min(0.15).max(0.7).optional().describe("Circle diameter as a fraction of the frame's height. Default 0.36: readable on a phone."),
        face: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0.1).max(1) }).optional().describe("The square of the recording to show in the circle: centre x, centre y, width, as fractions of the recording."),
        margin: z.number().min(0).max(0.2).optional(),
        ring_color: z.string().optional(),
      })
      .optional(),
    size: z.string().regex(/^\d{2,4}x\d{2,4}$/).optional().describe("Film size. Default 1920x1080."),
    output_name: z.string().optional(),
  },
  captions: {
    ...captionFields,
    project: z.string().optional().describe("Films folder to save into. Default: the video's own folder when it is already in the films folder, otherwise 'Captions'."),
  },
  caption_setup: {},
  agent: {
    project: z.string().min(1).describe("Folder name for the downloaded images."),
    scenes: z.array(z.string().min(1)).min(1).max(20).describe("One image description per scene, in order (Flow's Agent caps batches at 20)."),
    aspect_ratio: z.enum(IMAGE_ASPECTS).default("16:9").describe("Any of Flow's 14 image shapes: 21:9, 16:9, 4:3, 3:2, 5:4, 4:1, 8:1, 9:16, 3:4, 2:3, 4:5, 1:4, 1:8, 1:1."),
    download_quality: z.enum(["original", "upscaled"]).optional(),
    references: z
      .array(
        z.strictObject({
          image: z.string().min(1).describe("Absolute image path, or 'asset:<title>' for an image or character already in the Flow project."),
          name: z.string().min(1).max(40).describe("Short name the scenes use for it, e.g. 'Ines' or 'the station'."),
          kind: z
            .enum(["character", "place", "object"])
            .optional()
            .describe("'place' makes it the setting: its layout, landforms, props and light are kept, seen from each scene's own angle. 'character' (default) and 'object' keep only the likeness, never the reference's pose or background."),
        }),
      )
      .max(10)
      .optional()
      .describe(
        "Reference images for the whole batch (characters, places, objects), attached once in the agent's composer like the + button does, so every scene stays on-model. Pair with scene_references to say which scenes use which.",
      ),
    scene_references: z
      .array(z.array(z.string()))
      .optional()
      .describe("One list per scene, in scene order: the reference names that scene uses (empty list for none). Without it the agent decides which references fit each scene."),
  },
  voices: {},
  narrate: {
    project: z.string().min(1).describe("Folder for the narration audio."),
    engine: z
      .enum(["kokoro", "gemini"])
      .default("kokoro")
      .describe(
        "'kokoro' (the default) is Kokoro, a free voice that runs on this computer: no key, no quota, any length; the first take downloads its engine and model once (about 500 MB). 'gemini' uses Google AI Studio's text-to-speech - the same voices Flow has, free on the AI Studio tier but with a daily limit, needs a key in ~/.flow-mcp/gemini-key; when that limit is used up the take is recorded with Kokoro instead and the result says so.",
      ),
    text: z.string().min(1).max(3000).describe("The line to speak. About 2.5 words per second: 25 words fit 10 s, 75 words fit 30 s. Record a whole narration in one take."),
    voice: z
      .string()
      .min(1)
      .optional()
      .describe("Voice name from flow_voices for the chosen engine. Defaults: am_michael for Kokoro (try af_heart, af_bella, bf_emma), Charon for Google (Aoede, Gacrux...)."),
    speed: z.number().min(0.5).max(2).optional().describe("Kokoro only: speaking speed, 1 = normal. 0.9 is a calmer narrator pace."),
    style: z.string().max(200).optional().describe("Delivery note for the 'gemini' engine, e.g. 'slowly and warmly'. Keep it to a few words: long notes make the model ramble. Words like 'quiet', 'hushed', 'soft' or 'close to the mic' make it WHISPER (no voiced sound at all); for a tense read that is still spoken, say e.g. 'full clear voice, uneasy'."),
  },
  edit: {
    project: z.string().min(1).describe("Local folder for the edited clip."),
    asset: z.string().min(1).describe("Title (or title prefix) of a video already in the Flow project; see flow_assets."),
    prompt: z.string().min(1).describe("What to change, e.g. 'change the time of day to golden hour', 'remove the cup', 'make it snow'."),
    acknowledge_cost: z
      .literal(true)
      .describe("Must be true. Flow shows no quote for edits, so max_credits cannot protect you: a 4 s clip cost 20 credits when measured. The real cost is reported on the finished job."),
    idempotency_key,
    dry_run,
    download_quality: z.enum(["original", "upscaled"]).optional(),
  },
  extend: {
    project: z.string().min(1).describe("Local folder for the extended clip."),
    asset: z.string().min(1).describe("Title (or title prefix) of a video already in the Flow project; see flow_assets. Flow adds the new seconds to this same clip, so extend it again for a longer shot."),
    prompt: z
      .string()
      .min(1)
      .describe("What happens next, as one continuous moment: who does what, any spoken line in quotes at the moment it is said. 'Continue the scene seamlessly for N seconds' and 'keep the same characters, style and lighting' are added unless the prompt already says so."),
    seconds: z.number().int().min(3).max(10).default(8).describe("How many seconds to add, 3 to 10 per extension."),
    max_credits: z.number().int().min(0).default(25).describe("Safety cap: nothing is generated if Flow quotes more than this. 1 credit a second on a 360p clip, 3 on a 720p one: 10 s at 720p is 30, above the default."),
    expected_seconds: z.number().min(1).max(600).optional().describe("How long the clip should be in all after this extension, e.g. 14 for a 6 s clip plus 8. If it is already that long, nothing is generated: that stops a repeated call from extending it twice."),
    idempotency_key,
    dry_run,
    download_quality: z.enum(["original", "upscaled"]).optional(),
  },
  continue_shot: {
    project: z.string().min(1).describe("Local folder for the new clip."),
    from_asset: z.string().min(1).describe("Title (or title prefix) of the video to continue from; see flow_assets."),
    prompt: z.string().min(1).describe("What happens in the new clip, written as one continuous shot with one camera move."),
    attach: z
      .array(z.string().min(1))
      .max(3)
      .optional()
      .describe("Characters or avatars to keep attached, by name, e.g. ['Me'] for your own Flow avatar or ['Pip']. This is the whole point of this tool: the normal composer cannot hold a character and a start frame at the same time."),
    aspect_ratio: z.enum(["16:9", "9:16"]).default("16:9"),
    mode: z
      .enum(["exact", "likeness"])
      .default("exact")
      .describe(
        "'exact' uses Flow's first-frame animation (I2V): the clip begins on the source clip's real last frame, invisible cut, but attached characters are IGNORED - the likeness has to come from the frame itself. 'likeness' uses reference-to-video (R2V): the character stays locked but the opening frame is only approximate. Flow cannot do both; this is a model limit, not a UI one.",
      ),
    acknowledge_cost: z
      .literal(true)
      .describe("Must be true. Agent mode shows no credit quote before it runs, so max_credits cannot protect you; the real cost is reported on the finished job."),
    idempotency_key,
    dry_run,
    download_quality: z.enum(["original", "upscaled"]).optional(),
    force: z
      .boolean()
      .optional()
      .describe("Skip the guard that refuses to run when Flow already holds a fresh-looking continuation of this clip. Only pass it when you have checked the grid and genuinely want another paid take."),
  },
  trash: { name: z.string().min(1).describe("Exact title of the item to move to Flow's Trash, as listed by flow_assets.") },
  set_key: { key: z.string().min(1).max(200) },
  discard: { path: z.string().min(1).describe("A saved film, still, narration or whole project folder inside the films folder, to move to this computer's bin (Mac Trash, Windows Recycle Bin).") },
  outputs: {},
  characters: {},
  character_edit: {
    name: z.string().min(1).describe("Character to change, as listed by flow_characters."),
    change: z
      .string()
      .min(1)
      .max(600)
      .optional()
      .describe(
        "What to change about the look, e.g. 'make his coat red, keep everything else the same'. Leave it out to only save the character's current portrait (after a change made by hand in Flow, or one whose portrait never arrived).",
      ),
    look: z
      .string()
      .min(1)
      .max(1500)
      .optional()
      .describe(
        "The character's whole description AFTER the change, e.g. the old one with 'navy coat' swapped for 'red coat'. Scenes quote it word for word to hold the design, so a stale colour in it fights the new portrait. Without it, the change is added to the end of the old description.",
      ),
  },
  new_project: {
    title: z.string().max(80).optional().describe("Name for the new project, e.g. 'Desk lamp UGC ad'. Default: Flow's own date-and-time name."),
  },
  character: {
    name: z.string().min(1).max(60).describe("Character name; scenes then reference it as 'asset:<name>' in reference_images."),
    describe: z
      .string()
      .max(1200)
      .optional()
      .describe("What the character looks like. Flow draws the portrait first (free image), then builds the character from it. Use this or `image`."),
    image: z
      .string()
      .min(1)
      .optional()
      .describe("Existing picture instead of `describe`: absolute path, or 'asset:<title>' of an image already in the Flow project."),
    aspect_ratio: z.enum(["3:4", "1:1", "9:16", "16:9", "4:3"]).optional().describe("Frame for the drawn portrait when using `describe`. Default 3:4."),
    look: z
      .string()
      .max(1200)
      .optional()
      .describe("With `image`: the person in the picture in words (face, hair, clothes). Every scene's character lock quotes it word for word, so describe only what the picture shows. Without it, an older description saved under the same name is dropped."),
    personality: z.string().max(500).optional().describe("How the character acts; Flow uses it when crafting scenes."),
    voice: z.string().optional().describe("Flow voice name, e.g. 'Charon' (male, informative) or 'Aoede' (female, breezy)."),
  },
  techniques: { category: z.enum(["camera", "product", "transition", "image"]).optional() },
};

// The tools that can spend credits refuse unknown options, so a typo fails loudly instead of losing a safety cap.
export const strictInputs = {
  generate: z.strictObject(shapes.generate),
  agent: z.strictObject(shapes.agent),
  edit: z.strictObject(shapes.edit),
  extend: z.strictObject(shapes.extend),
  continue_shot: z.strictObject(shapes.continue_shot),
  retry: z.strictObject(shapes.retry),
};

type Args<K extends keyof typeof shapes> = z.infer<z.ZodObject<(typeof shapes)[K]>>;

export const jobView = ({ id, status, params, files, attempts, credits, quoted_credits, spent_credits, phase, submitted, charged, next_action, progress, note, error, failed_scenes, media_ids, notice, idempotency_key }: Job) => ({
  id,
  status,
  project: params.output_dir,
  scene: params.file_stem,
  prompt: params.prompt,
  attempts,
  credits,
  quoted_credits,
  spent_credits,
  phase,
  submitted,
  charged,
  next_action,
  progress,
  files,
  note,
  error,
  failed_scenes,
  media_ids,
  notice,
  idempotency_key,
});

const PROMPT_CLIP = 160;
const FINISHED_SHOWN = 10;
const clip = (text: string) => (text.length > PROMPT_CLIP ? `${text.slice(0, PROMPT_CLIP - 1)}…` : text);

// The jobs as a status answer lists them. Everything still to be dealt with is always there (waiting, running, paused, or
// possibly charged); finished work is cut to the newest few, and the answer says how many were left out.
export function jobList(jobs: Job[], detailed = false, everyJob = detailed): { jobs: ReturnType<typeof jobView>[]; jobs_omitted?: number } {
  const finished = jobs.filter(isSettled);
  const newest = [...finished].sort((a, b) => (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt)).slice(0, FINISHED_SHOWN);
  const shown = everyJob ? jobs : jobs.filter((j) => !isSettled(j) || newest.includes(j));
  const omitted = jobs.length - shown.length;
  return {
    jobs: shown.map(jobView).map((j) => (detailed ? j : { ...j, prompt: clip(j.prompt) })),
    ...(omitted ? { jobs_omitted: omitted } : {}),
  };
}

// One implementation runs in whichever process owns the Flow tab; the other process talks to it over HTTP (remote.ts).
export interface Core {
  status(a: Args<"status">): Promise<unknown>;
  doctor(): Promise<unknown>;
  generate(a: Args<"generate">): Promise<unknown>;
  wait(a: Args<"wait">): Promise<unknown>;
  cancel(a: Args<"cancel">): Promise<unknown>;
  retry(a: Args<"retry">): Promise<unknown>;
  reconcile(a: Args<"reconcile">): Promise<unknown>;
  assets(a: Args<"assets">): Promise<unknown>;
  download(a: Args<"download">): Promise<unknown>;
  assemble(a: Args<"assemble">): Promise<unknown>;
  techniques(a: Args<"techniques">): Promise<unknown>;
  voices(): Promise<unknown>;
  narrate(a: Args<"narrate">): Promise<unknown>;
  new_project(a: Args<"new_project">): Promise<unknown>;
  character(a: Args<"character">): Promise<unknown>;
  characters(): Promise<unknown>;
  character_edit(a: Args<"character_edit">): Promise<unknown>;
  edit(a: Args<"edit">): Promise<unknown>;
  extend(a: Args<"extend">): Promise<unknown>;
  trash(a: Args<"trash">): Promise<unknown>;
  discard(a: Args<"discard">): Promise<unknown>;
  set_key(a: Args<"set_key">): Promise<unknown>;
  continue_shot(a: Args<"continue_shot">): Promise<unknown>;
  agent(a: Args<"agent">): Promise<unknown>;
  outputs(): Promise<unknown>;
  transcribe(a: Args<"transcribe">): Promise<unknown>;
  caption_preview(a: Args<"caption_preview">): Promise<unknown>;
  captions(a: Args<"captions">): Promise<unknown>;
  presenter(a: Args<"presenter">): Promise<unknown>;
  caption_setup(): Promise<unknown>;
}

// Flow's own voices: still offered when giving a character a voice, but narration no longer goes through Flow.
export const VOICES = [
  { name: "Achernar", description: "female, soft, high pitch" },
  { name: "Achird", description: "male, friendly, mid pitch" },
  { name: "Algenib", description: "male, gravelly, low pitch" },
  { name: "Algieba", description: "male, easy-going, mid-low pitch" },
  { name: "Alnilam", description: "male, firm, mid-low pitch" },
  { name: "Aoede", description: "female, breezy, mid pitch" },
  { name: "Autonoe", description: "female, bright, mid pitch" },
  { name: "Callirrhoe", description: "female, easy-going, mid pitch" },
  { name: "Charon", description: "male, informative, lower pitch" },
  { name: "Despina", description: "female, smooth, mid pitch" },
  { name: "Enceladus", description: "male, breathy, lower pitch" },
  { name: "Erinome", description: "female, clear, mid pitch" },
  { name: "Fenrir", description: "male, excitable, younger pitch" },
  { name: "Gacrux", description: "female, mature, mid pitch" },
  { name: "Iapetus", description: "male, clear, mid-low pitch" },
];

const CLIP = /\.(mp4|webm|mov)$/i;

// The settings for ONE attempt at a job, with the previous scene's still, clip ends and so on filled in. Always a copy:
// writing them into job.params made a retry add the previous still again and push the caller's own references out.
export async function attemptParams(params: SceneParams, filesOf: (jobId: string) => string[] | undefined): Promise<SceneParams> {
  const p: SceneParams = { ...params, reference_images: params.reference_images && [...params.reference_images] };
  const { chain_from, reference_from } = p;
  if (reference_from) {
    const still = filesOf(reference_from)?.find((f) => /\.(jpe?g|png|webp)$/i.test(f));
    if (!still) throw new Error(`reference_previous: the previous scene (${reference_from}) produced no image.`);
    p.reference_images = [still, ...(p.reference_images ?? [])].slice(0, 3);
  }
  // A clip given as the first frame means "carry on from where it ends", so a clip made in an earlier call can be
  // continued after the user has looked at it.
  const ff = p.first_frame;
  if (ff && !ff.startsWith("asset:") && CLIP.test(ff)) p.first_frame = p.first_frame_at !== undefined ? await extractFrameAt(ff, p.first_frame_at) : await extractLastFrame(ff);
  // And a clip given as the last frame means "end where it begins": with both, a middle clip can be redone without
  // touching the clips on either side.
  const lf = p.last_frame;
  if (lf && !lf.startsWith("asset:") && CLIP.test(lf)) p.last_frame = await extractFirstFrame(lf);
  if (chain_from) {
    const clip = filesOf(chain_from)?.find((f) => CLIP.test(f));
    if (!clip) throw new Error(`chain_previous: the previous scene (${chain_from}) produced no video, so this scene was skipped.`);
    p.first_frame = await extractLastFrame(clip);
  }
  return p;
}

export class LocalCore implements Core {
  private tab = new NamedMutex();
  // The job flow_reconcile is looking for right now: it must not be run again meanwhile.
  private reconciling?: string;
  private media = { find: findMedia, save: saveMedia };
  private queue: JobQueue = new JobQueue((job) => this.tab.run(`job:${job.id}`, () => this.runJob(job).finally(endSubmission)), new JobStore());

  // Called once, by the process that owns the Flow tab (server.ts): brings back the jobs of an earlier run.
  restore(): void {
    this.queue.restore();
  }

  // Everything that drives the Flow tab outside the queue. Refuses at once when something else has it.
  private async onTab<T>(tool: string, work: () => Promise<T>): Promise<T> {
    return this.tab.tryRun(tool, async () => {
      try {
        return await work();
      } catch (err) {
        if (err instanceof AccountFlaggedError) this.queue.stop(err.message);
        throw err;
      } finally {
        endSubmission();
      }
    });
  }

  // The answer for an idempotency key that already has its job.
  private reuse(key: string | undefined) {
    const job = this.queue.byKey(key);
    return job && { output_dir: job.params.output_dir, reused: [job.id], jobs: [jobView(job)] };
  }

  private async runJob(job: Job): Promise<string[]> {
    if (job.params.continue_from) return runContinue(job);
    if (job.params.agent_scenes) return runAgentBatch(job);
    if (job.params.edit_asset) return runEdit(job);
    if (job.params.extend_asset) return runExtend(job);
    if (job.params.dry_run) {
      // The clips and stills this would build on do not exist yet; only whether there is a first frame changes the price.
      const { chain_from, first_frame, ...p } = job.params;
      return runGeneration(job, { ...p, first_frame: first_frame ?? chain_from });
    }
    return runGeneration(job, await attemptParams(job.params, (id) => this.queue.get(id)?.files));
  }

  // The plan and credits need the tab, so they are only read when nothing else is using it.
  async status({ detailed }: Args<"status">) {
    const read = detailed === false || !this.tab.free ? undefined : await this.onTab("flow_status", () => getFlowState(true)).catch((err) => {
      if (err instanceof BusyError) return undefined;
      throw err;
    });
    const flow = read ?? (await peekFlowState());
    return { flow, tab_used_by: this.tab.running, pacing: this.queue.pausedReason, stopped: this.queue.stopped ?? undefined, output_root: OUTPUT_ROOT, no_spend: noSpend() || undefined, ...jobList(this.queue.recent(), detailed) };
  }

  // Something is using the Flow tab or a job is running, for /api/health.
  busy(): boolean {
    return !this.tab.free || Boolean(this.queue.running);
  }

  // Before this process ends: the job under way is finished, the ones behind it are paused.
  async drain(): Promise<void> {
    await this.queue.drain();
    while (!this.tab.free) await new Promise((r) => setTimeout(r, 250));
  }

  async doctor() {
    return doctor({
      owner: { version: VERSION, pid: process.pid, busy: this.busy(), no_spend: noSpend(), tab_used_by: this.tab.running, queue_stopped: this.queue.stopped ?? undefined },
      output_root: OUTPUT_ROOT,
    });
  }

  // Reads the price and settings of each job without queueing or starting it. Flow is asked once for scenes that differ
  // only in their words.
  private async dryRun(tool: string, params: SceneParams[], note?: string) {
    return this.onTab(tool, async () => {
      const asked = new Map<string, Job>();
      const scenes = [];
      for (const p of params) {
        const { prompt, file_stem, budget, max_credits, chain_from, reference_from, ...same } = p;
        const key = JSON.stringify([same, Boolean(chain_from)]);
        let job = asked.get(key);
        if (!job) {
          job = { id: "dry-run", status: "running", params: { ...p, dry_run: true }, files: [], attempts: 1, createdAt: new Date().toISOString() };
          try {
            await this.runJob(job);
          } catch (err) {
            if (err instanceof AccountFlaggedError || params.length === 1) throw err;
            throw new Error(`${file_stem}: ${err instanceof Error ? err.message : err}`);
          }
          asked.set(key, job);
        }
        const quote = job.quoted_credits;
        scenes.push({ scene: file_stem, quoted_credits: quote ?? null, ...(quote === undefined ? {} : { max_credits, within_max_credits: quote <= max_credits }), settings: job.settings, note: job.note });
      }
      const total = scenes.every((s) => s.quoted_credits !== null) ? scenes.reduce((sum, s) => sum + s.quoted_credits!, 0) : null;
      const cap = params[0].budget?.total;
      return {
        dry_run: true,
        charged: "no",
        estimated_credits: total,
        ...(cap === undefined || total === null ? {} : { max_total_credits: cap, within_max_total_credits: total <= cap }),
        scenes,
        note: [note, "Nothing was generated, queued or charged. Send the same request without dry_run to run it."].filter(Boolean).join(" "),
      };
    });
  }

  // Everything a later scene will need, checked before the first one is paid for: chain_previous used to fail on a missing
  // ffmpeg only after scene 1 had been bought.
  private async preflight(scenes: { n: number; scene: Args<"generate">["scenes"][number]; previous?: Args<"generate">["scenes"][number] }[]): Promise<void> {
    const fail = (code: string, message: string) => {
      throw new FlowError(code, `${message} Nothing was generated.`, { charged: "no", next_action: "fix_input", phase: "preflight" });
    };
    const isFile = (f: string | undefined): f is string => Boolean(f) && !f!.startsWith("asset:");
    for (const { n, scene, previous } of scenes) {
      const gone = [scene.first_frame, scene.last_frame, ...(scene.reference_images ?? [])].filter(isFile).find((f) => !existsSync(f));
      if (gone) fail("FILE_NOT_FOUND", `Scene ${n}: file not found: ${gone}.`);
      if (scene.reference_previous && previous?.type === "video") fail("BAD_REFERENCE", `Scene ${n}: reference_previous needs an image scene before it, and scene ${n - 1} is a video. Use chain_previous to carry on from a clip.`);
    }
    // reference_previous itself needs no ffmpeg, so a set of free stills still works without it.
    const paid = scenes.some(({ scene }) => scene.type === "video");
    const needs = scenes.find(({ scene: s }) => s.chain_previous || [s.first_frame, s.last_frame].some((f) => isFile(f) && CLIP.test(f)) || (paid && s.reference_previous));
    if (needs && !(await toolVersion(FFMPEG))) fail("FFMPEG_MISSING", `Scene ${needs.n} builds on another clip or still, which needs ffmpeg, and "${FFMPEG}" does not run here. Install it: ${FFMPEG_HINT} (or set FLOW_MCP_FFMPEG).`);
  }

  async generate({ project, scenes, max_credits, max_total_credits, idempotency_key, dry_run }: Args<"generate">) {
    if (!dry_run) assertMaySpend("flow_generate");
    const invalid = scenes.findIndex((s, i) => s.chain_previous && (i === 0 || s.first_frame || s.type === "image"));
    if (invalid >= 0) {
      throw new Error(`Scene ${invalid + 1}: chain_previous needs a preceding video scene in the same call and cannot be combined with first_frame.`);
    }
    const noPrev = scenes.findIndex((s, i) => s.reference_previous && i === 0);
    if (noPrev >= 0) throw new Error("Scene 1 has no previous scene to reference.");
    const wideVideo = scenes.findIndex((s) => s.type !== "image" && s.aspect_ratio && s.aspect_ratio !== "16:9" && s.aspect_ratio !== "9:16");
    if (wideVideo >= 0) throw new Error(`Scene ${wideVideo + 1}: video comes only in 16:9 or 9:16; ${scenes[wideVideo].aspect_ratio} is for images.`);
    const onlyNew = scenes.findIndex(
      (s) => s.type === "image" && s.aspect_ratio && !CLASSIC_ASPECTS.includes(s.aspect_ratio) && s.model && /\bpro\b|\blite\b/i.test(s.model),
    );
    if (onlyNew >= 0) {
      throw new Error(`Scene ${onlyNew + 1}: ${scenes[onlyNew].aspect_ratio} images come only from Nano Banana 3 (the default: leave model out) or 2.1. ${scenes[onlyNew].model} makes 16:9, 9:16, 4:3, 3:4 and 1:1.`);
    }
    const unknown = scenes.find((s) => s.technique && !techniqueById(s.technique));
    if (unknown) throw new Error(`Unknown technique "${unknown.technique}". Call flow_techniques for valid ids.`);

    const keyOf = (i: number) => idempotency_key && `${idempotency_key}#${i + 1}`;
    await this.preflight(scenes.map((scene, i) => ({ n: i + 1, scene, previous: scenes[i - 1] })).filter((_, i) => dry_run || !this.queue.byKey(keyOf(i))));

    const output_dir = projectDir(project);
    // Continue numbering after whatever is already on disk or queued, so reruns never overwrite earlier scenes.
    const onDisk = existsSync(output_dir) ? readdirSync(output_dir).map((f) => Number(f.match(/^scene-(\d+)/)?.[1] ?? 0)) : [];
    const queued = this.queue.recent().filter((j) => j.params.output_dir === output_dir).map((j) => Number(j.params.file_stem.match(/\d+/)?.[0] ?? 0));
    const offset = Math.max(0, ...onDisk, ...queued);
    const jobs: Job[] = [];
    const plans: SceneParams[] = [];
    const reused: string[] = [];
    const budget = max_total_credits === undefined ? undefined : new CreditBudget(max_total_credits);
    for (const [i, { chain_previous, reference_previous, technique, outfit, on_screen_text, ...scene }] of scenes.entries()) {
      const phrase = technique ? techniqueById(technique)!.phrase : "";
      // A referenced character must come out identical, not merely similar, so the scene says so explicitly. The
      // wording stays medium-neutral: the same lock has to serve a flat cartoon character and a photoreal avatar.
      const cast = (scene.reference_images ?? [])
        .filter((r) => r.startsWith("asset:"))
        .map((r) => r.slice(6).trim())
        .filter((n) => characterLook(n) !== undefined || /^[\w .'-]{1,60}$/.test(n));
      // With an outfit the lock still pins face, hair and build, but the clothes come from the scene: otherwise the
      // saved look (Skye's denim shirt) fights a costume the prompt asks for.
      const lock = cast.length
        ? ` CHARACTER LOCK — ${cast.join(" and ")} must match the reference image exactly, as if copying it: same head shape and size, same face, same eyes, same hair, same skin, same build and proportions,${outfit ? "" : " same clothing items in the same colours,"} same hands, and the same rendering style and level of realism as the reference. Never redesign, ${outfit ? "" : "restyle, "}re-proportion, re-age or re-colour them${outfit ? "" : ", and never swap an item for a similar one"}.${cast
            .map((n) => (characterLook(n) ? ` ${n} is exactly: ${characterLook(n)}.` : ""))
            .join("")}${outfit ? ` WARDROBE IN THIS SCENE: ${outfit.trim().replace(/\.$/, "")}. This replaces any clothing in the reference image or the description above, and stays identical for the whole scene.` : ""}`
        : "";
      // Omni burns its own subtitles into talking clips now and then, garbled ("thyel", "voch"), even when the prompt
      // says "no captions" near the end (protein soda clip 1, 15 credits). Every video therefore opens AND closes on it,
      // unless the scene really wants words in the picture. Captions are added afterwards by flow_captions.
      const noText = scene.type !== "image" && !on_screen_text;
      const textFirst = noText ? "NO SUBTITLES, NO CAPTIONS, NO TEXT OF ANY KIND ON SCREEN. " : "";
      const textLast = noText
        ? " NO TEXT ON SCREEN: never add subtitles, captions, titles, speech transcripts, words or letters anywhere in the picture, at any moment; any speech is heard only, never written."
        : "";
      const inherit = reference_previous
        ? " Match the previous image exactly for the subject's appearance, colour palette, lighting and rendering style; this is the same scene a moment later."
        : "";
      const key = keyOf(i);
      const existing = dry_run ? undefined : this.queue.byKey(key);
      if (existing) {
        jobs.push(existing);
        reused.push(existing.id);
        continue;
      }
      const previous = dry_run ? "the previous scene" : jobs[i - 1]?.id;
      const params: SceneParams = {
        ...scene,
        max_credits: scene.max_credits ?? max_credits ?? 25,
        budget,
        prompt: `${textFirst}${scene.prompt.trim().replace(/\.?$/, ".")}${phrase ? ` ${phrase}` : ""}${lock}${inherit}${textLast}`,
        chain_from: chain_previous ? previous : undefined,
        reference_from: reference_previous ? previous : undefined,
        output_dir,
        file_stem: `scene-${String(offset + i + 1).padStart(2, "0")}`,
      };
      if (dry_run) plans.push(params);
      else jobs.push(this.queue.add(params, key));
    }
    if (dry_run) return this.dryRun("flow_generate", plans);
    return { output_dir, ...(reused.length ? { reused } : {}), jobs: jobs.map(jobView) };
  }

  async wait({ job_ids, timeout_seconds, detailed }: Args<"wait">) {
    const pick = () => (job_ids ? job_ids.map((id) => this.queue.get(id)).filter((j): j is Job => Boolean(j)) : this.queue.recent());
    const deadline = Date.now() + timeout_seconds * 1000;
    while (Date.now() < deadline && pick().some((j) => j.status === "queued" || j.status === "running")) {
      await new Promise((r) => setTimeout(r, 3000));
    }
    const jobs = pick();
    return {
      finished: jobs.every((j) => j.status !== "queued" && j.status !== "running"),
      pacing: this.queue.pausedReason,
      stopped: this.queue.stopped ?? undefined,
      // Jobs asked for by id are all listed.
      ...jobList(jobs, detailed, detailed || Boolean(job_ids)),
    };
  }

  async cancel({ job_id }: Args<"cancel">) {
    const job = this.queue.cancel(job_id);
    if (!job) throw new Error(`No job with id ${job_id}. Use flow_status to list jobs.`);
    return jobView(job);
  }

  async retry({ job_ids, force, resume }: Args<"retry">) {
    if (resume) {
      this.queue.resume();
      const paused = this.queue.recent().filter((j) => j.status === "paused");
      if (!job_ids) return { resumed: true, retried: [], skipped: paused.map((j) => ({ id: j.id, reason: "paused: name it in job_ids to start it" })), jobs: [] };
    }
    this.queue.assertNotStopped();
    const ids = job_ids ?? this.queue.recent().filter((j) => j.status === "failed" || j.status === "interrupted" || j.failed_scenes?.length).map((j) => j.id);
    // Batches of agent images are free; everything else is priced by Flow only once it runs.
    if (job_ids?.some((id) => this.queue.get(id) && !this.queue.get(id)!.params.agent_scenes)) assertMaySpend("flow_retry");
    const jobs: Job[] = [];
    const skipped: { id: string; reason: string }[] = [];
    // The failed images of a finished batch are free and known to be missing, so only a batch that did cost something
    // is held back.
    const blockedBy = (j: Job) => (j.status === "done" && j.charged !== "yes" ? undefined : retryBlocked(j));
    const reasonFor = (id: string): string | undefined => {
      const job = this.queue.get(id);
      if (!job) return "no such job";
      if (this.reconciling === id) return "flow_reconcile is looking for its result right now";
      if (!canRetry(job) && !(job.status === "done" && job.failed_scenes?.length)) return `nothing to retry: it is ${job.status}`;
      if (noSpend() && !job.params.agent_scenes) return "FLOW_MCP_NO_SPEND=1 is set, and this job can cost credits";
      return force && job_ids ? undefined : blockedBy(job);
    };
    // Jobs named by hand: refuse before any of them is queued, so half a list never runs.
    const unsafe = (job_ids ?? []).filter((id) => {
      const job = this.queue.get(id);
      return !force && job && (canRetry(job) || job.failed_scenes?.length) && blockedBy(job);
    });
    if (unsafe.length) throw new Error(`${unsafe.map((id) => reasonFor(id)).join(" ")} Nothing was queued.`);
    for (const id of ids) {
      const reason = reasonFor(id);
      if (reason) {
        skipped.push({ id, reason });
        continue;
      }
      const job = this.queue.get(id);
      const p = job?.params;
      if (job?.failed_scenes?.length && p?.agent_scenes && job.status === "done") {
        // A batch that finished with some images still failed: make just those again, under their own scene numbers,
        // instead of re-running the whole batch. The list moves to the new job, so it is never retried twice.
        const base = Number(p.file_stem.match(/\d+/)?.[0] ?? 1);
        const numbers = p.agent_numbers ?? p.agent_scenes.map((_, i) => base + i);
        const pick = job.failed_scenes.map((n) => numbers.indexOf(n)).filter((i) => i >= 0);
        job.failed_scenes = undefined;
        jobs.push(
          this.queue.add({
            ...p,
            prompt: `Agent batch: ${pick.length} failed image(s) again`,
            agent_scenes: pick.map((i) => p.agent_scenes![i]),
            agent_numbers: pick.map((i) => numbers[i]),
            agent_scene_refs: p.agent_scene_refs ? pick.map((i) => p.agent_scene_refs![i]) : undefined,
            file_stem: `scene-${String(numbers[pick[0]]).padStart(2, "0")}`,
          }),
        );
        continue;
      }
      const again = this.queue.retry(id, force);
      if (again) jobs.push(again);
    }
    if (!jobs.length && !skipped.length) throw new Error("Nothing to retry: no failed jobs, and no batch with failed images.");
    return { retried: jobs.map((j) => j.id), skipped, jobs: jobs.map(jobView) };
  }

  // Finds out what became of a job that may have been charged. Only looks and downloads: it never generates, and never
  // decides by itself which clip is the right one unless Flow's own id says so.
  async reconcile({ job_id }: Args<"reconcile">) {
    const job = this.queue.get(job_id);
    if (!job) throw new Error(`No job with id ${job_id}. Use flow_status to list jobs.`);
    if (job.status === "done") return { reconciled: true, job: jobView(job) };
    if (job.status === "queued" || job.status === "running") throw new Error(`Job ${job_id} is ${job.status}, so there is nothing to look for yet. Use flow_wait.`);
    if (!retryBlocked(job)) throw new Error(`Job ${job_id} was never submitted to Flow, so nothing was charged and there is nothing to find. flow_retry runs it.`);
    return this.onTab("flow_reconcile", () => {
      this.reconciling = job_id;
      return this.findResult(job).finally(() => (this.reconciling = undefined));
    });
  }

  private async findResult(job: Job) {
    const { params } = job;
    const ids = job.media_ids ?? [];
    const { matches, candidates, project, note } = await this.media.find(ids, params.type);
    if (matches.length) {
      mkdirSync(params.output_dir, { recursive: true });
      const files = await this.media.save(matches, params.type, join(params.output_dir, params.file_stem), params.download_quality);
      if (matches.length < ids.length) job.note = [job.note, `${matches.length} of ${ids.length} results found in Flow`].filter(Boolean).join(" · ");
      this.queue.resolve(job, files);
      return { reconciled: true, job: jobView(job) };
    }
    const elsewhere = job.flow_project && project && job.flow_project !== project ? `This job ran in another Flow project (https://flow.google.com/project/${job.flow_project}): open that one in the Flow window and call this again.` : undefined;
    const batch = params.agent_scenes ? `Images of a batch may be in the Flow collection "${basename(params.output_dir)}-${job.id}": flow_download with collection fetches them.` : undefined;
    const extended = params.extend_asset ? `An extension lands in the clip itself ("${params.extend_asset}"): download it and check its length.` : undefined;
    return {
      reconciled: false,
      reason: note ?? elsewhere ?? (ids.length ? "None of the ids Flow gave this job is in the open project." : "Flow gave no id for this job's result, so it cannot be told apart for certain."),
      next: [batch, extended, "Nothing was picked, downloaded or generated. Show the user these candidates: flow_download fetches the right one for free, then flow_cancel closes this job. Only if it is not there, flow_retry with force: true makes it again."].filter(Boolean).join(" "),
      candidates: candidates.map(({ name, kind }) => ({ name, kind })),
      job: jobView(job),
    };
  }

  async assets({ kind }: Args<"assets">) {
    return (await this.onTab("flow_assets", listAssets)).filter((a) => !kind || a.kind === kind).map(({ name, kind }) => ({ name, kind }));
  }

  async download({ project, assets, quality, collection }: Args<"download">) {
    if (!assets.length && !collection) throw new Error("Name the assets to download, or a collection.");
    return this.onTab("flow_download", () => this.downloadAll(project, assets, quality, collection));
  }

  private async downloadAll(project: string, assets: string[], quality: "original" | "upscaled", collection?: string) {
    const dir = projectDir(project);
    mkdirSync(dir, { recursive: true });
    const files: string[] = collection ? await downloadCollection(collection, dir) : [];
    // Numbering from 1 every call overwrote clips fetched earlier - it destroyed a finished shot once. Carry on from
    // the highest clip-NN already on disk instead.
    let next = Math.max(0, ...readdirSync(dir).map((f) => Number(f.match(/^clip-(\d+)/)?.[1] ?? 0))) + 1;
    for (const name of assets) {
      try {
        files.push(...(await downloadAsset(name, join(dir, `clip-${String(next++).padStart(2, "0")}`), quality)));
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : err} (downloaded so far: ${files.length})`);
      }
    }
    return { dir, files };
  }

  assemble = assembleHere;
  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Everything already downloaded, newest project first, so the panel can show past work after a restart.
  async outputs() {
    if (!existsSync(OUTPUT_ROOT)) return { root: OUTPUT_ROOT, projects: [] };
    const media = /\.(mp4|webm|mov|gif|jpe?g|png|webp|m4a|mp3|wav|aiff?)$/i;
    const projects = readdirSync(OUTPUT_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const dir = join(OUTPUT_ROOT, d.name);
        const files = readdirSync(dir)
          .filter((f) => media.test(f) && !f.endsWith("-lastframe.jpg"))
          .map((f) => ({ name: f, path: join(dir, f), kind: /\.(mp4|webm|mov)$/i.test(f) ? "video" : /\.(m4a|mp3|wav|aiff?)$/i.test(f) ? "audio" : "image", mtime: statSync(join(dir, f)).mtimeMs }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return { name: d.name, dir, files, mtime: Math.max(0, ...files.map((f) => f.mtime)) };
      })
      .filter((p) => p.files.length)
      .sort((a, b) => b.mtime - a.mtime);
    return { root: OUTPUT_ROOT, projects };
  }

  private nextStem(output_dir: string, prefix: string): string {
    const onDisk = existsSync(output_dir) ? readdirSync(output_dir).map((f) => Number(f.match(new RegExp(`^${prefix}-(\\d+)`))?.[1] ?? 0)) : [];
    const queued = this.queue.recent().filter((j) => j.params.output_dir === output_dir && j.params.file_stem.startsWith(prefix)).map((j) => Number(j.params.file_stem.match(/\d+/)?.[0] ?? 0));
    return `${prefix}-${String(Math.max(0, ...onDisk, ...queued) + 1).padStart(2, "0")}`;
  }

  async agent({ project, scenes, aspect_ratio, download_quality, references, scene_references }: Args<"agent">) {
    const output_dir = projectDir(project);
    if (scene_references && scene_references.length !== scenes.length) {
      throw new Error(`scene_references has ${scene_references.length} entries for ${scenes.length} scenes; give one list per scene (empty for none).`);
    }
    const known = new Set((references ?? []).map((r) => r.name.toLowerCase()));
    const unknown = [...new Set((scene_references ?? []).flat().filter((n) => !known.has(n.toLowerCase())))];
    if (unknown.length) throw new Error(`scene_references names ${unknown.map((n) => `"${n}"`).join(", ")}, which is not in references.`);
    for (const r of references ?? []) {
      if (!r.image.startsWith("asset:") && !existsSync(r.image)) throw new Error(`Reference image not found: ${r.image}`);
    }
    const job = this.queue.add({
      agent_refs: references?.length ? references : undefined,
      agent_scene_refs: references?.length ? scene_references : undefined,
      prompt: `Agent batch: ${scenes.length} images`,
      type: "image",
      max_credits: 0,
      aspect_ratio,
      download_quality,
      agent_scenes: scenes,
      output_dir,
      file_stem: this.nextStem(output_dir, "scene"),
    });
    return { output_dir, jobs: [jobView(job)] };
  }

  async edit({ project, asset, prompt, download_quality, idempotency_key, dry_run }: Args<"edit">) {
    if (!dry_run) assertMaySpend("flow_edit");
    const earlier = dry_run ? undefined : this.reuse(idempotency_key);
    if (earlier) return earlier;
    const output_dir = projectDir(project);
    const params: SceneParams = { prompt, type: "video", max_credits: 0, edit_asset: asset, download_quality, output_dir, file_stem: this.nextStem(output_dir, "edit") };
    if (dry_run) return this.dryRun("flow_edit", [params], "Flow shows no price for edits; a 4 s clip cost 20 credits when it was measured.");
    const job = this.queue.add(params, idempotency_key);
    return { output_dir, jobs: [jobView(job)] };
  }

  // Lengthens a clip with Flow's own Extend, which continues it seamlessly in the same tile. The prompt is framed the way
  // that worked in the user's own tests: "Continue the scene seamlessly for N seconds ... Keep the same ... style".
  async extend({ project, asset, prompt, seconds, max_credits, expected_seconds, download_quality, idempotency_key, dry_run }: Args<"extend">) {
    if (!dry_run) assertMaySpend("flow_extend");
    const earlier = dry_run ? undefined : this.reuse(idempotency_key);
    if (earlier) return earlier;
    const output_dir = projectDir(project);
    const body = prompt.trim().replace(/\.?$/, ".");
    const opening = /^\s*continue\b/i.test(body) ? "" : `Continue the scene seamlessly for ${seconds} seconds, picking up exactly where the clip ends. `;
    const keep = /\b(keep|maintain)\b[^.]*\b(same|style|look)\b/i.test(body) ? "" : " Keep the same characters, look, style, lighting and camera as the clip so far.";
    const text = `NO SUBTITLES, NO CAPTIONS, NO TEXT OF ANY KIND ON SCREEN. ${opening}${body}${keep} NO TEXT ON SCREEN: never add subtitles, captions, titles, speech transcripts, words or letters anywhere in the picture, at any moment; any speech is heard only, never written.`;
    const params: SceneParams = { prompt: text, type: "video", max_credits, duration: seconds, extend_asset: asset, expected_seconds, download_quality, output_dir, file_stem: this.nextStem(output_dir, "extend") };
    if (dry_run) return this.dryRun("flow_extend", [params]);
    const job = this.queue.add(params, idempotency_key);
    return { output_dir, jobs: [jobView(job)] };
  }

  // Flow's composer takes a start frame OR a character, never both; agent mode takes both, so this goes that way.
  async continue_shot({ project, from_asset, prompt, attach, aspect_ratio, mode, download_quality, force, idempotency_key, dry_run }: Args<"continue_shot">) {
    if (!dry_run) assertMaySpend("flow_continue");
    const earlier = dry_run ? undefined : this.reuse(idempotency_key);
    if (earlier) return earlier;
    // A lost queue entry is not proof that nothing ran: when the owner process is replaced mid-job the job vanishes
    // while Flow carries on and charges for it. Re-running then spends twice, which is exactly what happened on
    // 2026-09-20. Flow's own grid is the only honest record, so ask it before starting another paid generation.
    if (!force && !dry_run) {
      const recent = (await this.onTab("flow_continue", listAssets)).slice(0, 6).filter((a) => a.kind === "video");
      const source = from_asset.toLowerCase();
      const echo = recent.find((a) => {
        const n = a.name.toLowerCase();
        return n !== source && !n.startsWith(source) && words(n).some((w) => words(source).includes(w));
      });
      if (echo) {
        throw new Error(
          `Flow already holds a recent clip called "${echo.name}", which looks like a continuation of "${from_asset}" that may have just been generated and charged for. ` +
            `Check it with flow_assets / flow_download before spending again. Pass force: true if you really do want another take.`,
        );
      }
    }
    const output_dir = projectDir(project);
    const params: SceneParams = {
      prompt,
      type: "video",
      max_credits: 0,
      continue_from: from_asset,
      attach,
      continue_mode: mode,
      aspect_ratio,
      download_quality,
      output_dir,
      file_stem: this.nextStem(output_dir, "shot"),
    };
    if (dry_run) return this.dryRun("flow_continue", [params], "Flow's agent shows no price before it runs; count on the price of a new clip of the same length.");
    const job = this.queue.add(params, idempotency_key);
    return { output_dir, jobs: [jobView(job)] };
  }

  // Moves a file or a project folder from the films folder to the system's bin - recoverable from there, never
  // erased. Anything outside the films folder is refused, so a bad path can never reach the rest of the Mac.
  async discard({ path }: Args<"discard">) {
    const target = resolve(path);
    // relative() works with either separator; a path that climbs out ("..") or lands on another drive is refused.
    const rel = relative(OUTPUT_ROOT, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Only things inside your films folder can be moved to the bin from here.");
    if (!existsSync(target)) throw new Error("That file is already gone.");
    return { trashed: target, to: moveToBin(target), bin: BIN };
  }

  async trash({ name }: Args<"trash">) {
    return this.onTab("flow_trash", () => trashAsset(name));
  }

  async new_project({ title }: Args<"new_project">) {
    const made = await this.onTab("flow_new_project", () => createProject(title));
    return { ...made, note: "The Flow window now has this empty project open; every generation goes into it. Characters belong to a project, so make them again here." };
  }

  async character(a: Args<"character">) {
    if (!a.image && !a.describe) throw new Error("Pass either `describe` (Flow draws the portrait) or `image`.");
    if (!a.image) this.queue.assertNotStopped(); // drawing the portrait is a generation too
    const made = await this.onTab("flow_character", () => createCharacter(a));
    // Every scene quotes the saved description in its character lock, so a character made from a picture must not
    // inherit an older description saved under the same name: it described someone else (a "Maya" with a ponytail and
    // a mustard sweater, when the new picture showed loose hair and a grey tee).
    if (a.describe) rememberCharacter(a.name, a.describe);
    else if (a.look) rememberCharacter(a.name, a.look);
    else forgetCharacter(a.name);
    return { ...made, use_as: `asset:${a.name}` };
  }

  async character_edit({ name, change, look }: Args<"character_edit">) {
    if (change) this.queue.assertNotStopped();
    const out = await this.onTab("flow_character_edit", () => editCharacter(name, change));
    // Every scene that references the character quotes this description in its character lock, so it has to describe
    // the NEW look - "deep navy coat" left in it would argue with a portrait whose coat is now red.
    if (look) rememberCharacter(name, look);
    else if (change) rememberCharacter(name, `${characterLook(name) ?? ""} Changed since, and this wins over anything above: ${change.replace(/[.\s]+$/, "")}`.trim());
    return { ...out, use_as: `asset:${name}` };
  }

  async characters() {
    return (await this.onTab("flow_characters", listCharacters)).map((name) => ({ name, use_as: `asset:${name}` }));
  }

  // Panel only: deliberately NOT registered as an MCP tool, so a key typed into Flow Studio never reaches Claude.
  async set_key({ key }: Args<"set_key">) {
    return saveGeminiKey(key);
  }

  voices = voicesHere;
  narrate = narrateHere;

  async techniques({ category }: Args<"techniques">) {
    return TECHNIQUES.filter((t) => !category || t.category === category);
  }
}

// Narration never touches Chrome, so it runs in whichever process gets the call. A client then never depends on the
// owner's code: Claude Desktop's own flow-mcp process can be a release behind until the user restarts the app.
export async function voicesHere() {
  // The panel words itself from these, so a PC never reads "this Mac".
  const place = { computer: COMPUTER, bin: BIN, platform: process.platform };
  return { kokoro: KOKORO_VOICES, kokoro_ready: kokoroReady(), kokoro_mb: KOKORO_MB, gemini: GEMINI_VOICES, gemini_ready: Boolean(geminiKey()), place };
}

// Takes the next free narration-NN by creating it ("wx" fails if it exists), so two takes recorded at once, even in two
// processes, never write to the same file.
export function reserveNarration(dir: string, from?: number): string {
  let n = from ?? Math.max(0, ...readdirSync(dir).map((f) => Number(f.match(/^narration-(\d+)/)?.[1] ?? 0))) + 1;
  for (; ; n++) {
    const target = join(dir, `narration-${String(n).padStart(2, "0")}.m4a`);
    try {
      closeSync(openSync(target, "wx"));
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

export async function narrateHere(a: Args<"narrate">) {
  const output_dir = projectDir(a.project);
  mkdirSync(output_dir, { recursive: true });
  const target = reserveNarration(output_dir);
  try {
    return await recordNarration(a, output_dir, target);
  } catch (err) {
    rmSync(target, { force: true });
    throw err;
  }
}

async function recordNarration({ text, voice, engine, speed, style }: Args<"narrate">, output_dir: string, target: string) {
  const line = text.trim();
  if (engine === "kokoro") {
    const v = voice ?? KOKORO_DEFAULT_VOICE;
    return { output_dir, credits: 0, engine, voice: v, ...(await speakWithKokoro(line, v, target, speed)) };
  }
  const v = voice ?? "Charon";
  try {
    return { output_dir, credits: 0, engine, voice: v, ...(await speakWithGemini(line, v, target, style)) };
  } catch (err) {
    // The free AI Studio tier has a daily limit. Running out of it should not stop the film: Kokoro records the line
    // now, and the note says how to get the Google voice back once the limit resets.
    const why = String((err as Error).message);
    if (!/\b429\b|quota|RESOURCE_EXHAUSTED|rate limit/i.test(why)) throw err;
    // The per-minute limit is waited out inside speakWithGemini; reaching here with it means Google kept refusing.
    const daily = !/per-minute limit/.test(why);
    const spoken = await speakWithKokoro(line, KOKORO_DEFAULT_VOICE, target);
    return {
      output_dir, credits: 0, engine: "kokoro", voice: KOKORO_DEFAULT_VOICE, fell_back_from: "gemini", ...spoken,
      note: daily
        ? `Google AI Studio's daily limit is used up, so this take was recorded with Kokoro (${KOKORO_DEFAULT_VOICE}) instead. Record it again with ${v} once the limit resets.`
        : `Google AI Studio kept refusing (per-minute limit) after waiting, so this take was recorded with Kokoro (${KOKORO_DEFAULT_VOICE}). Record it again with ${v} in a minute, one take at a time.`,
    };
  }
}

// Captions never touch Flow or its queue: whisper.cpp hears the words, a headless Chrome of its own draws them. So,
// like narration, they run in whichever process gets the call and never wait for the owner to be restarted.
export async function transcribeHere({ video, language, words }: Args<"transcribe">) {
  const t = await transcribe(video, language);
  return {
    text: t.text,
    word_count: t.words.length,
    language: t.language,
    model: t.model,
    ...(words ? { words: t.words.map((w) => ({ text: w.text, start: Number(w.start.toFixed(2)), end: Number(w.end.toFixed(2)) })) } : {}),
  };
}

// Joining clips never touches Chrome either, and a long render must not hold a request to the owner open.
export async function assembleHere({ project, voice_lines, ...rest }: Args<"assemble">) {
  const dir = projectDir(project);
  if (!voice_lines?.length) return assemble({ dir, ...rest });
  mkdirSync(dir, { recursive: true });
  const track = await voiceTrack(voice_lines, join(dir, `${rest.output_name.replace(/[^\w.-]+/g, "_")}-voice.wav`));
  const film = await assemble({ dir, ...rest, voiceover: track.file });
  return { ...film, voice: track };
}

export async function presenterHere({ project, ...a }: Args<"presenter">) {
  return presenter({ ...a, dir: projectDir(project) });
}

export async function captionPreviewHere(a: Args<"caption_preview">) {
  return previewCaptions(a.video, a);
}

export async function captionsHere({ project, ...a }: Args<"captions">) {
  // Save next to the video when it is already one of the user's films, otherwise in a Captions folder.
  const rel = relative(OUTPUT_ROOT, dirname(a.video));
  const inFilms = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const dir = project ? projectDir(project) : inFilms ? dirname(a.video) : projectDir("Captions");
  mkdirSync(dir, { recursive: true });
  return burnCaptions(a.video, a, captionedName(dir, a.video));
}

export async function captionSetupHere() {
  return captionSetup();
}
