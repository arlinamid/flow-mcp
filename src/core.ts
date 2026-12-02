import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { updateHere } from "./update.js";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { envMode, getFlowPage, pinnedProject, preferredMode, restartFlowChrome, runningMode, savePreferredMode } from "./chrome.js";
import { assemble, voiceTrack } from "./assemble.js";
import { GEMINI_VOICES, geminiKey, saveGeminiKey, speakWithGemini } from "./gemini.js";
import { KOKORO_DEFAULT_VOICE, KOKORO_MB, KOKORO_VOICES, kokoroInstalled, kokoroReady, speakWithKokoro } from "./kokoro.js";
import { extractFirstFrame, extractFrameAt, extractLastFrame } from "./chain.js";
import { burnCaptions, captionedName, captionSetup, previewCaptions, transcribe, type CaptionPosition } from "./captions.js";
import { captionPlacement, platform as platformSpec, PLATFORM_IDS } from "./studio/platforms.js";
import { presenter } from "./presenter.js";
import { characterLook, createCharacter, createProject, downloadAsset, downloadCollection, trashAsset, editCharacter, getFlowState, listAssets, listProjects, openProject, setJobProject, forgetCharacter, listCharacters, rememberCharacter, runAgentBatch, runContinue, runEdit, runExtend, runGeneration, runScene, sceneTimeline } from "./flow.js";
import { JobQueue, type Job } from "./queue.js";
import { BIN, COMPUTER, moveToBin } from "./platform.js";
import { TECHNIQUES, techniqueById } from "./techniques.js";
import { renderBlocking, renderStoryboard, nextName } from "./previs.js";
import { panelInbox, panelMark, panelMessages, panelPost, panelReply } from "./panel.js";
import { qc } from "./studio/qc.js";
import { deliver } from "./studio/deliver.js";
import { grade, LOOK_IDS } from "./studio/grade.js";
import { autocut } from "./studio/autocut.js";
import { broll } from "./studio/broll.js";
import { musicFit } from "./studio/musicfit.js";
import { clipReview } from "./studio/review.js";
import { PLATFORMS } from "./studio/platforms.js";
import { adviseEdit, adviseScene, clipSeconds, adviseExtend, composeEditPrompt, composeExtendPrompt, composePrompt, secondsFor, spokenWords } from "./promptcraft.js";

export const OUTPUT_ROOT = process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out");
const words = (s: string) => s.split(/[^a-z0-9]+/i).filter((w) => w.length > 3).map((w) => w.toLowerCase());

// Always a folder directly inside OUTPUT_ROOT: slashes become "_", and leading dots go, so ".." can no longer climb
// out of the films folder (#28).
export const projectDir = (project: string) => {
  const name = project.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "");
  if (!name) throw new Error(`"${project}" cannot be a folder name. Use letters or numbers, e.g. "HotelPromo".`);
  return resolve(OUTPUT_ROOT, name);
};

const sceneSchema = z.object({
  prompt: z.string().min(1).describe("Full English prompt for one clip: action, shot and camera move, location, style, light, sound. Describe setting and characters in full and the camera in cinematographer's terms (shot size, lens, height and angle, one move with its speed and end frame): detail buys control."),
  type: z.enum(["video", "image"]).default("video"),
  model: z
    .string()
    .optional()
    .describe("Model label as shown in Flow, e.g. 'Omni 1.2 Flash' (Flow's default video model since 2026-11-21), 'Veo 3.1 - Lite', 'Nano Banana Pro'. Omni 1.1 Flash, Veo 3.1 - Fast and Veo 3.1 - Quality leave Flow on Dec 5. Images default to the newest Nano Banana (2.1 today); video omitted keeps Flow's current model."),
  aspect_ratio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]).optional().describe("Video supports 16:9 and 9:16 only."),
  duration: z.number().int().min(3).max(15).optional().describe("Video length in seconds. Omni 1.2 Flash: any whole second from 3 to 15. Omni 1.1 Flash: 4, 6, 8 or 10. Veo 3.1 clips are fixed at 8 s."),
  resolution: z.enum(["360p", "720p"]).optional().describe("Video resolution. Omni models only."),
  max_credits: z.number().int().min(0).default(25).describe("Safety cap: the scene is skipped (nothing spent) if Flow quotes more credits than this."),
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
  reference_videos: z
    .array(
      z.object({
        video: z.string().min(1).describe("Absolute path of a video file, or 'asset:<title>' for a video already in the Flow project (see flow_assets)."),
        from: z.number().min(0).optional().describe("Use the video from this second (Flow's trim start). Default: its start."),
        to: z.number().positive().optional().describe("Use the video up to this second (Flow's trim end). Default: its end."),
        use: z
          .enum(["edit", "motion", "camera", "blocking", "likeness", "style"])
          .optional()
          .describe("What the video is for, said to the model in words: edit = change this part of the video and keep everything else; motion = copy how the people move; camera = copy the camera move; blocking = a flow_blocking rehearsal: copy its camera path, framing, positions and timing, render the real look the prompt describes; likeness = the person or object to keep; style = only its look."),
      }),
    )
    .max(3)
    .optional()
    .describe(
      "Video only, Omni models: up to 3 videos attached as ingredients, to be EDITED (a trimmed part of a clip, e.g. from 2 to 6 s) or IMITATED (motion, camera move, likeness, style). Flow then sets the clip's length itself (it ignores `duration`) and quotes it counted up to the trim END, not the trimmed span: 3-7 s of a clip was quoted as 7 s (720p: 3 credits a second up to 10 s). The quote is read after attaching and checked against max_credits. A LOCAL video used from a later second is cut out with ffmpeg before upload, so only the part is priced; a project (asset:) video is priced up to its trim end. Cannot be combined with first/last frames. Uploading a new video needs the user to have answered Flow's 'Rights to use this video' prompt once themselves; an 'asset:' video needs nothing.",
    ),
  download_quality: z.enum(["original", "upscaled"]).optional().describe("'upscaled' fetches 1080p video / 2K image (free, slower). Default original."),
  retries: z.number().int().min(0).max(3).default(1).describe("Automatic retries when Flow itself reports the generation failed."),
  technique: z.string().optional().describe("Id from flow_techniques (e.g. 'orbit-360'); its exact phrase is appended to the prompt. One per scene."),
  on_screen_text: z
    .boolean()
    .optional()
    .describe("Video only: true when words SHOULD appear in the picture (a sign, a title card). By default every video prompt forbids subtitles and on-screen text, because Omni otherwise burns in its own garbled captions."),
  cuts: z
    .boolean()
    .optional()
    .describe("Video only: true lets the clip cut between camera setups. By default every video prompt asks for ONE continuous shot, because Omni otherwise turns a prompt into a little multi-shot story."),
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

const wordSchema = z.object({ text: z.string(), start: z.number().min(0), end: z.number().min(0) });

// Raw shapes double as MCP input schemas and, wrapped in z.object, as HTTP body validators.
const captionFields = {
  platform: z
    .enum(PLATFORM_IDS)
    .optional()
    .describe("Where the video is going (tiktok, reels, shorts, youtube...): keeps the captions out of the strips that app's own buttons and text cover - sets the height (unless you give a number) and narrows the caption box away from the side buttons."),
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
  browser: {
    mode: z
      .enum(["visible", "headless"])
      .optional()
      .describe("visible: the Flow Chrome window shows (needed to sign in). headless: no window. Leave out to only see the current mode."),
  },
  status: { detailed: z.boolean().default(true).describe("false skips the plan/credits readout, which briefly opens Flow's account panel.") },
  generate: {
    project: z.string().min(1).describe("Folder name for the downloaded clips, e.g. 'HotelPromo'."),
    scenes: z.array(sceneSchema).min(1).max(100),
  },
  wait: {
    job_ids: z.array(z.string()).optional().describe("Job ids from a queued call, or the task_id of a call that answered still_working. Default: every queued job."),
    timeout_seconds: z.number().int().min(5).max(900).default(40).describe("An MCP call returns after at most 40 s whatever this says, so call again until finished is true."),
  },
  cancel: { job_id: z.string() },
  retry: { job_ids: z.array(z.string()).optional().describe("Jobs to re-queue. Default: every failed job.") },
  assets: {
    kind: z.enum(["image", "video", "scene"]).optional(),
    library: z.boolean().default(true).describe("Also list what is filed in the Library's collections (agent batches move their images there). false = All media only, faster."),
  },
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
    scenes: z.array(z.string().min(1)).min(1).max(50).describe("One image description per scene, in order."),
    aspect_ratio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]).default("16:9"),
    download_quality: z.enum(["original", "upscaled"]).optional(),
    references: z
      .array(
        z.object({
          image: z.string().min(1).describe("Absolute image path, or 'asset:<title>' for an image or character already in the Flow project."),
          name: z.string().min(1).max(40).describe("Short name the scenes use for it, e.g. 'Ines' or 'the station'."),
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
        "'kokoro' (the default) is Kokoro, a free voice that runs on this computer: no key, no quota, any length; the first take downloads its model once (326 MB). 'gemini' uses Google AI Studio's text-to-speech - the same voices Flow has, free on the AI Studio tier but with a daily limit, needs a key in ~/.flow-mcp/gemini-key; when that limit is used up the take is recorded with Kokoro instead and the result says so.",
      ),
    text: z.string().min(1).max(3000).describe("The line to speak. About 2.5 words per second: 25 words fit 10 s, 75 words fit 30 s. Record a whole narration in one take."),
    voice: z
      .string()
      .min(1)
      .optional()
      .describe("Voice name from flow_voices for the chosen engine. Defaults: am_michael for Kokoro (try af_heart, af_bella, bf_emma), Charon for Google (Aoede, Gacrux...)."),
    speed: z.number().min(0.5).max(2).optional().describe("Kokoro only: speaking speed, 1 = normal. 0.9 is a calmer narrator pace."),
    style: z.string().max(200).optional().describe("Delivery note for the 'gemini' engine, e.g. 'slowly and warmly'. Keep it to a few words: long notes make the model ramble."),
  },
  edit: {
    project: z.string().min(1).describe("Local folder for the edited clip."),
    asset: z.string().min(1).describe("Title (or title prefix) of a video already in the Flow project; see flow_assets."),
    prompt: z.string().min(1).describe("The ONE change to make, e.g. 'change the time of day to golden hour', 'remove the cup', 'make it snow'. Say only what changes; flow-mcp adds 'keep everything else exactly the same'."),
    acknowledge_cost: z
      .literal(true)
      .optional()
      .describe("true once the user has agreed to the cost. Flow shows no quote for edits, so max_credits cannot protect you: a 4 s clip cost 20 credits when measured. Apps that support approval prompts ask the user themselves and need no flag; others refuse without it."),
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
      .optional()
      .describe("true once the user has agreed to the cost. Agent mode shows no credit quote before it runs, so max_credits cannot protect you. Apps that support approval prompts ask the user themselves and need no flag; others refuse without it."),
    download_quality: z.enum(["original", "upscaled"]).optional(),
    force: z
      .boolean()
      .optional()
      .describe("Skip the guard that refuses to run when Flow already holds a fresh-looking continuation of this clip. Only pass it when you have checked the grid and genuinely want another paid take."),
  },
  trash: { name: z.string().min(1).describe("Exact title of the item to move to Flow's Trash, as listed by flow_assets.") },
  set_key: { key: z.string().min(1).max(200) },
  update: {
    action: z
      .enum(["check", "apply", "reload"])
      .default("check")
      .describe(
        "check: is a newer flow-mcp on GitHub, and does the Flow driver run the build on disk (free, changes nothing). apply: pull it (fast-forward only), npm install if the dependencies changed, build, and restart the Flow driver on the new build. reload: only restart the Flow driver on what is built here now.",
      ),
    acknowledge: z.boolean().optional().describe("apply in an app without approval prompts: true once the user has agreed to pull and run the new code."),
  },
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
  projects: {},
  open_project: {
    project: z.string().min(1).describe("The project's id, its flow.google.com/project/... address, or its exact title from flow_projects."),
    rename_to: z.string().max(80).optional().describe("Also give it this name."),
  },
  extend: {
    project: z.string().min(1).describe("Local folder for the result."),
    asset: z.string().min(1).describe("Title (or title prefix) of the video in the Flow project to extend; see flow_assets."),
    prompt: z
      .string()
      .min(1)
      .describe("What happens next, as one continuous shot: the action, how the camera keeps moving (the same way it moves at the end of the clip), the light and the sound. flow_clip_review gives the end-of-clip motion to repeat."),
    seconds: z.number().int().min(3).max(10).default(4).describe("Length of the new part (Flow's Extend Length, 3-10 s)."),
    from: z
      .number()
      .min(0.5)
      .optional()
      .describe("Cut the clip to end here (seconds, on the original clip) before extending, so the new part starts from a good frame - flow_clip_review's continue_from. Default: the whole clip."),
    start_at: z
      .number()
      .min(0.04)
      .optional()
      .describe("Also cut the head: the clip starts here (seconds) - flow_clip_review's keep_from (a smeared opening, a stray syllable). Default: from the start."),
    max_credits: z.number().int().min(0).describe("Refuse if Flow quotes more than this for the extension (4 s on a 360p clip quoted 4)."),
    download_quality: z.enum(["original", "upscaled"]).optional(),
  },
  scene: {
    project: z.string().min(1).describe("Local folder for the stitched file."),
    scene: z.string().min(1).optional().describe("Edit this existing scene (its title in flow_assets) instead of building a new one."),
    clips: z
      .array(
        z.object({
          asset: z.string().min(1).optional().describe("A video already in the Flow project, by title (flow_assets)."),
          file: z.string().min(1).optional().describe("Or a video on this computer: it is uploaded first (Flow asks the user once about the rights to it)."),
          keep: z.number().int().min(1).optional().describe("When editing a scene: its clip number n (1-based, as it is now), kept in this slot."),
          from: z.number().min(0).optional().describe("Use the clip from this second of it (default: its start). flow_clip_review's keep_from."),
          to: z.number().min(0.5).optional().describe("Use the clip up to this second of it (default: its end). flow_clip_review's continue_from."),
        }),
      )
      .min(1)
      .max(20)
      .describe("The final cut, in play order. Building: at least two clips, the first one becomes the scene. Editing: list every clip the scene should end up with - keep: n for its own clips (any order: they are moved), asset/file for new ones; its clips you leave out are removed. from/to are set on Flow's timeline, frame-accurate."),
    title: z.string().max(80).optional().describe("Name for the scene in Flow."),
  },
  timeline: {
    name: z.string().min(1).describe("Title (or title prefix) of a scene or video in the Flow project."),
  },
  clip_review: {
    video: z.string().min(1).describe("A clip on this computer (flow_download it first)."),
    listen: z.boolean().default(true).describe("Also hear the speech (local whisper.cpp, if installed) so a cut never lands inside a word."),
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
  techniques: { category: z.enum(["camera", "product", "transition", "effect", "image"]).optional() },
  blocking: {
    project: z.string().min(1).describe("Local folder the rehearsal video is saved in."),
    output_name: z.string().optional().describe("File name (default blocking-NN.mp4)."),
    duration: z.number().min(1).max(15).default(6).describe("Seconds, 1-15: make it the length the clip should be."),
    aspect: z.enum(["16:9", "9:16", "1:1"]).default("16:9"),
    actors: z
      .array(
        z.object({
          name: z.string().min(1),
          shape: z.enum(["person", "car", "box", "sphere", "cylinder", "cone", "wall"]).describe("person = a 1.75 m mannequin whose nose shows where it faces; car = a 4.4 m car block."),
          color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Hex colour; give each moving thing its own so the model can tell them apart."),
          size: z.tuple([z.number().positive(), z.number().positive(), z.number().positive()]).optional().describe("[width, height, depth] in metres (person: height only matters)."),
          keys: z
            .array(z.object({ t: z.number().min(0), at: z.tuple([z.number(), z.number(), z.number()]).describe("[x, y, z] in metres; y is up, the ground is y = 0, the camera usually looks toward -z."), face: z.number().optional().describe("Heading in degrees (0 = toward +z, 90 = toward +x). Left out: it faces where it moves.") }))
            .min(1)
            .describe("Where it is at each moment; smooth curves pass through the keys. One key = it stands still."),
        }),
      )
      .min(1)
      .max(16),
    camera: z.object({
      keys: z
        .array(z.object({ t: z.number().min(0), at: z.tuple([z.number(), z.number(), z.number()]).describe("Camera position, metres."), look: z.tuple([z.number(), z.number(), z.number()]).describe("The point it looks at."), lens: z.number().min(10).max(300).optional().describe("Focal length in mm (full frame); 24 wide, 35 default, 50 natural, 85 portrait.") }))
        .min(1)
        .describe("The camera move as keyframes: a crane down is a high key then a low one; an orbit is keys around the subject with the same look point."),
      handheld: z.number().min(0).max(1).optional().describe("0 = perfectly smooth, 1 = strong hand-held wobble."),
      ease: z.enum(["smooth", "linear"]).optional().describe("smooth (default) eases in at the start and out at the end."),
    }),
    ground: z.object({ color: z.string().optional(), grid: z.boolean().optional() }).optional(),
    light: z
      .object({
        preset: z.enum(["day", "golden", "dusk", "night", "overcast", "studio"]).optional().describe("Time of day and quality of the light; the render is lit to match."),
        from: z.tuple([z.number(), z.number(), z.number()]).optional().describe("Direction from the scene toward the light (x, y, z), e.g. [0, 3, -30] = a low sun far ahead along -z. Default per preset."),
        notes: z.string().max(200).optional().describe("Extra light words for light_text, e.g. 'warm practical lamps along the railing'."),
      })
      .optional()
      .describe("How the rehearsal is lit. flow_blocking returns light_text: where that light falls against the camera at the start and the end (backlight, side light from frame left...)."),
    background: z.string().optional().describe("Sky colour, hex."),
  },
  storyboard: {
    project: z.string().min(1).describe("Local folder the sheet is saved in."),
    output_name: z.string().optional().describe("File name (default storyboard-NN.png)."),
    title: z.string().max(80).optional(),
    panels: z
      .array(
        z.object({
          image: z.string().optional().describe("Absolute path of the panel's picture (a free Nano Banana still or sketch). Without one the panel shows its `action` text."),
          shot: z.string().max(40).optional().describe("Shot size / angle, e.g. 'extreme low angle', 'over the shoulder'."),
          camera: z.string().max(40).optional().describe("Camera move, e.g. 'push in', 'pan right', 'static'."),
          action: z.string().max(140).optional().describe("One line on what happens."),
          light: z.string().max(100).optional().describe("How this shot is lit: source, direction against the camera, quality, time of day ('low warm sun from frame left'). Printed under the panel's label and written into prompt_clause, because pencil panels show no light."),
          seconds: z.number().positive().max(15).optional().describe("How long this shot runs."),
          arrows: z
            .array(z.object({ kind: z.enum(["action", "camera"]).describe("action = red (where people/objects go), camera = blue (how the camera moves)."), points: z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])).min(2).max(8).describe("[x, y] as fractions of the panel, 0,0 = top left; 3+ points make a curve."), label: z.string().max(40).optional() }))
            .max(6)
            .optional(),
          marks: z.array(z.object({ at: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]), label: z.string().max(40) })).max(6).optional().describe("Circled spots with a word: 'hair moves', 'CREAK'."),
        }),
      )
      .min(1)
      .max(12)
      .describe("One panel = an annotated direction frame (arrows drawn on that one picture). Several = a numbered storyboard sheet."),
    notes: z.array(z.string().max(120)).max(8).optional().describe("Notes box on a sheet: pace, mood, what matters ('attacker is quick', 'dust, weight, momentum')."),
    columns: z.number().int().min(1).max(4).optional(),
    aspect: z.enum(["16:9", "9:16", "1:1"]).default("16:9").describe("The shape of each panel: the clip's shape."),
    legend: z.boolean().optional().describe("Show the red/blue legend on a sheet (default true)."),
  },
  qc: {
    video: z.string().min(1).describe("Absolute path of the video."),
    platform: z.enum(PLATFORM_IDS).optional().describe("Where it is going: checks that platform's frame, limits, loudness and safe zones."),
    target_lufs: z.number().min(-30).max(-9).optional().describe("Loudness target without a platform. Default -14."),
    joins: z.array(z.number().min(0)).optional().describe("Seconds where clips meet, if the film was not made by flow_assemble."),
    sheets: z.boolean().default(true).describe("Write the contact sheets."),
  },
  deliver: {
    video: z.string().min(1).describe("Absolute path of the finished film."),
    platforms: z.array(z.enum(PLATFORM_IDS)).min(1).max(PLATFORM_IDS.length),
    fit: z.enum(["auto", "crop", "pad", "blur"]).default("auto").describe("auto crops when the shapes are close and uses blur (the picture whole, a blurred copy filling the frame) when they are not."),
    focus_x: z.number().min(0).max(1).optional().describe("Crop: which part to keep across, 0 = left, 0.5 = centre (default), 1 = right."),
    focus_y: z.number().min(0).max(1).optional().describe("Crop: which part to keep down, 0 = top, 0.5 = centre."),
    captions: z
      .object({
        style: z.enum(["bold", "highlight", "reveal", "clean", "boxed"]).default("bold"),
        text: z.string().max(50_000).optional().describe("The agreed words (see the flow-captions skill); matching words keep their timing."),
        words: z.array(wordSchema).optional().describe("Word timings from flow_transcribe, so nothing has to be heard again."),
        language: z.string().optional(),
        color: z.string().optional(),
        letters: z.enum(["as_said", "capitals", "lowercase"]).optional(),
        names: z.array(z.string()).optional(),
        size: z.union([z.enum(["small", "medium", "large"]), z.number().min(40).max(250)]).optional(),
      })
      .optional()
      .describe("Burn captions into each version at that platform's safe position. Get the user's OK on the words first."),
    trim_to_limit: z.boolean().default(false).describe("Cut a film that runs past a platform's length limit (half-second fade) instead of only reporting it."),
    output_dir: z.string().optional().describe("Folder for the files. Default: next to the film."),
  },
  grade: {
    video: z.string().min(1).describe("Absolute path of the clip."),
    look: z.enum(LOOK_IDS).default("none"),
    strength: z.number().min(0).max(1).default(0.7).describe("How much of the look, 0-1."),
    auto_correct: z.boolean().default(true).describe("Fix levels and casts first (ignored when match_to is given)."),
    match_to: z.string().optional().describe("Absolute path of a clip or still to match, e.g. the first clip of the film."),
    output_name: z.string().optional().describe("File name. Default: <clip>-graded.mp4 next to it."),
  },
  autocut: {
    video: z.string().min(1).describe("Absolute path of the take (video or audio)."),
    remove: z.array(z.enum(["silences", "fillers"])).min(1).default(["silences"]),
    min_silence: z.number().min(0.25).max(10).default(0.7).describe("Shortest pause that counts as dead air, seconds."),
    keep_pause: z.number().min(0).max(2).default(0.3).describe("How much of each removed pause stays, seconds."),
    fillers: z.array(z.string().min(1)).optional(),
    words: z.array(wordSchema).optional().describe("Word timings from flow_transcribe (needed for fillers without whisper.cpp)."),
    language: z.string().optional(),
    jump_cut: z.enum(["hard", "punch_in"]).default("hard"),
    dry_run: z.boolean().default(false),
    output_name: z.string().optional().describe("Default: <take>-tight.mp4 next to it."),
  },
  broll: {
    video: z.string().min(1).describe("Absolute path of the talking film."),
    broll: z
      .array(
        z.object({
          clip: z.string().min(1).describe("Absolute path of the cutaway."),
          keywords: z.array(z.string().min(1)).optional().describe("Words or phrases that call for it."),
          at: z.number().min(0).optional().describe("Or an exact second in the film."),
          seconds: z.number().min(0.6).max(30).optional(),
          from: z.number().min(0).optional().describe("Where in the cutaway to start."),
        }),
      )
      .optional(),
    folder: z.string().optional().describe("A folder of cutaways, named for what they show."),
    words: z.array(wordSchema).optional(),
    language: z.string().optional(),
    seconds: z.number().min(0.6).max(30).default(2.5).describe("Default cutaway length."),
    min_gap: z.number().min(0).max(30).default(1.5),
    max_share: z.number().min(0.05).max(0.9).default(0.4),
    output_name: z.string().optional().describe("Default: <film>-broll.mp4 next to it."),
  },
  music_fit: {
    music: z.string().min(1).describe("Absolute path of the music."),
    seconds: z.number().min(1).max(7200).optional().describe("Target length; or give video."),
    video: z.string().optional().describe("Take the length from this film."),
    ending: z.enum(["fade", "bar"]).default("fade"),
    fade_seconds: z.number().min(0.5).max(8).default(2.5),
    loop_from: z.number().min(0).optional().describe("Where a loop may start, seconds (snapped to a bar line)."),
    output_name: z.string().optional(),
    output_dir: z.string().optional(),
  },
  platforms: {},
  panel_post: {
    kind: z.enum(["help", "suggestion", "ask"]).describe("help = improve this prompt; suggestion = an idea or a change for the assistant; ask = a question."),
    text: z.string().min(1).max(4000),
    context: z.record(z.string(), z.unknown()).optional().describe("What the panel shows: tab, scene number, its prompt, the shot settings."),
  },
  panel_messages: { since: z.string().optional().describe("Only messages after this id.") },
  panel_inbox: { all: z.boolean().optional().describe("true = the last 40 messages as context, not just the last 8.") },
  panel_reply: {
    reply_to: z.string().optional().describe("Id of the panel request this answers (from flow_panel_inbox). Leave out to push a message or proposal unasked."),
    text: z.string().min(1).max(8000).describe("What the user reads in the panel: short, plain words."),
    proposal: z
      .object({
        tab: z.enum(["shots", "frames"]).describe("Which list the scenes go into."),
        mode: z.enum(["update", "append", "replace"]).describe("update = rewrite the prompts of the numbered scenes; append = add scenes; replace = the whole list becomes these scenes."),
        scenes: z
          .array(
            z.object({
              index: z.number().int().min(1).optional().describe("Scene number to update (1-based); needed for mode update."),
              prompt: z.string().min(1).max(8000),
              technique: z.string().optional(),
            }),
          )
          .min(1)
          .max(50),
      })
      .optional()
      .describe("Scene prompts the user can apply in the panel with one click."),
  },
  panel_mark: { id: z.string().min(1), status: z.enum(["applied", "dismissed"]) },
  prompt_check: {
    scenes: z
      .array(sceneSchema)
      .min(1)
      .max(100)
      .describe("The scenes exactly as they would go to flow_generate."),
  },
};

type Args<K extends keyof typeof shapes> = z.infer<z.ZodObject<(typeof shapes)[K]>>;

// The highest file number a queued job will write. An agent batch is ONE job that writes scene-NN for every scene, so
// counting it as one number let a flow_generate queued behind a 4-image batch save its image as scene-02, over the
// batch's second image (2026-11-29, LanternBoard).
const lastSceneNumber = (j: Job) => {
  const base = Number(j.params.file_stem.match(/\d+/)?.[0] ?? 0);
  const scenes = j.params.agent_scenes;
  if (!scenes?.length) return base;
  return Math.max(base, ...(j.params.agent_numbers ?? scenes.map((_, i) => base + i)));
};

export const jobView = ({ id, status, params, files, attempts, credits, progress, note, error, failed_scenes }: Job) => ({
  id,
  status,
  type: params.type,
  project: params.output_dir,
  scene: params.file_stem,
  prompt: params.prompt,
  attempts,
  credits,
  progress,
  files,
  note,
  error,
  failed_scenes,
});

// One implementation runs in whichever process owns the Flow tab; the other process talks to it over HTTP (remote.ts).
export interface Core {
  status(a: Args<"status">): Promise<unknown>;
  browser(a: Args<"browser">): Promise<unknown>;
  generate(a: Args<"generate">): Promise<unknown>;
  wait(a: Args<"wait">): Promise<unknown>;
  cancel(a: Args<"cancel">): Promise<unknown>;
  retry(a: Args<"retry">): Promise<unknown>;
  assets(a: Args<"assets">): Promise<unknown>;
  download(a: Args<"download">): Promise<unknown>;
  assemble(a: Args<"assemble">): Promise<unknown>;
  techniques(a: Args<"techniques">): Promise<unknown>;
  prompt_check(a: Args<"prompt_check">): Promise<unknown>;
  qc(a: Args<"qc">): Promise<unknown>;
  deliver(a: Args<"deliver">): Promise<unknown>;
  grade(a: Args<"grade">): Promise<unknown>;
  autocut(a: Args<"autocut">): Promise<unknown>;
  broll(a: Args<"broll">): Promise<unknown>;
  music_fit(a: Args<"music_fit">): Promise<unknown>;
  platforms(): Promise<unknown>;
  panel_post(a: Args<"panel_post">): Promise<unknown>;
  panel_messages(a: Args<"panel_messages">): Promise<unknown>;
  panel_inbox(a: Args<"panel_inbox">): Promise<unknown>;
  panel_reply(a: Args<"panel_reply">): Promise<unknown>;
  panel_mark(a: Args<"panel_mark">): Promise<unknown>;
  blocking(a: Args<"blocking">): Promise<unknown>;
  storyboard(a: Args<"storyboard">): Promise<unknown>;
  voices(): Promise<unknown>;
  narrate(a: Args<"narrate">): Promise<unknown>;
  new_project(a: Args<"new_project">): Promise<unknown>;
  projects(): Promise<unknown>;
  open_project(a: Args<"open_project">): Promise<unknown>;
  extend(a: Args<"extend">): Promise<unknown>;
  clip_review(a: Args<"clip_review">): Promise<unknown>;
  scene(a: Args<"scene">): Promise<unknown>;
  timeline(a: Args<"timeline">): Promise<unknown>;
  character(a: Args<"character">): Promise<unknown>;
  characters(): Promise<unknown>;
  character_edit(a: Args<"character_edit">): Promise<unknown>;
  edit(a: Args<"edit">): Promise<unknown>;
  trash(a: Args<"trash">): Promise<unknown>;
  discard(a: Args<"discard">): Promise<unknown>;
  set_key(a: Args<"set_key">): Promise<unknown>;
  update(a: Args<"update">): Promise<unknown>;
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

const BUSY = "A generation is running in the Flow tab. Wait for it to finish (flow_wait), then retry.";

const LOST_JOB =
  "This flow-mcp process has no record of this job: the process that queued it stopped or restarted. Flow may have made it (and charged for it): look at the project with flow_assets before running it again.";

export class LocalCore implements Core {
  private queue: JobQueue = new JobQueue(async (job) => {
    setJobProject(job.project);
    const { chain_from, reference_from } = job.params;
    if (reference_from) {
      const still = this.queue.get(reference_from)?.files.find((f) => /\.(jpe?g|png|webp)$/i.test(f));
      if (!still) throw new Error(`reference_previous: the previous scene (${reference_from}) produced no image.`);
      job.params.reference_images = [still, ...(job.params.reference_images ?? [])].slice(0, 3);
    }
    // A clip given as the first frame means "carry on from where it ends", so a clip made in an earlier call can be
    // continued after the user has looked at it.
    const ff = job.params.first_frame;
    if (ff && !ff.startsWith("asset:") && /\.(mp4|webm|mov)$/i.test(ff))
      job.params.first_frame = job.params.first_frame_at !== undefined ? await extractFrameAt(ff, job.params.first_frame_at) : await extractLastFrame(ff);
    // And a clip given as the last frame means "end where it begins": with both, a middle clip can be redone without
    // touching the clips on either side.
    const lf = job.params.last_frame;
    if (lf && !lf.startsWith("asset:") && /\.(mp4|webm|mov)$/i.test(lf)) job.params.last_frame = await extractFirstFrame(lf);
    if (chain_from) {
      const clip = this.queue.get(chain_from)?.files.find((f) => /\.(mp4|webm|mov)$/i.test(f));
      if (!clip) throw new Error(`chain_previous: the previous scene (${chain_from}) produced no video, so this scene was skipped.`);
      job.params.first_frame = await extractLastFrame(clip);
    }
    if (job.params.continue_from) return runContinue(job);
    if (job.params.agent_scenes) return runAgentBatch(job);
    if (job.params.edit_asset) return runEdit(job);
    if (job.params.extend_asset) return runExtend(job);
    if (job.params.scene_clips) return runScene(job);
    return runGeneration(job);
  });

  async status({ detailed }: Args<"status">) {
    const flow = await getFlowState(detailed && !this.queue.busy);
    const preferred = preferredMode();
    return {
      flow,
      browser: { preferred: preferred.mode, source: preferred.source, running: await runningMode() },
      pacing: this.queue.pausedReason,
      output_root: OUTPUT_ROOT,
      jobs: this.queue.list().map(jobView),
    };
  }

  // Shows or changes the browser mode. A change is saved at once; the running Chrome is restarted in the new mode only
  // while nothing is queued or generating, because closing it mid-job would lose work that may already be paid for.
  async browser({ mode }: Args<"browser">) {
    if (mode) {
      const forced = envMode();
      if (forced && forced !== mode) {
        throw new Error(`FLOW_MCP_HEADLESS=${process.env.FLOW_MCP_HEADLESS} in this server's environment keeps it ${forced}. Remove that variable from the MCP server's configuration (and restart it) to choose the mode here.`);
      }
      savePreferredMode(mode);
    }
    const preferred = preferredMode();
    let running = await runningMode();
    const busy = this.queue.list().some((j) => j.status === "queued" || j.status === "running");
    let switched = false;
    let note: string | undefined;
    if (mode && running && running !== preferred.mode) {
      if (busy) {
        note = `Saved. The Flow Chrome stays ${running} until the queue is empty (jobs are queued or running); call flow_browser again then to restart it ${preferred.mode}.`;
      } else {
        await restartFlowChrome(preferred.mode);
        await getFlowPage(preferred.mode);
        running = await runningMode();
        switched = true;
      }
    }
    if (!note && running && running !== preferred.mode) note = `The running Flow Chrome is ${running}; it is used as it is. Call flow_browser with mode "${preferred.mode}" while the queue is empty to restart it.`;
    if (!note && !running) note = `No Flow Chrome is running; the next Flow job starts it ${preferred.mode}.`;
    const state = mode || switched ? await getFlowState(false).catch(() => undefined) : undefined;
    const signedOutHeadless = state && !state.signedIn && running === "headless";
    return {
      preferred: preferred.mode,
      source: preferred.source,
      running,
      switched,
      ...(note ? { note } : {}),
      ...(state ? { signed_in: state.signedIn, in_project: state.inProject } : {}),
      ...(signedOutHeadless ? { hint: "The headless Chrome is not signed in to Google. Run `npm run login` (it opens a visible window), sign in, then switch back to headless." } : {}),
    };
  }

  async generate({ project, scenes }: Args<"generate">) {
    const invalid = scenes.findIndex((s, i) => s.chain_previous && (i === 0 || s.first_frame || s.type === "image"));
    if (invalid >= 0) {
      throw new Error(`Scene ${invalid + 1}: chain_previous needs a preceding video scene in the same call and cannot be combined with first_frame.`);
    }
    const noPrev = scenes.findIndex((s, i) => s.reference_previous && i === 0);
    if (noPrev >= 0) throw new Error("Scene 1 has no previous scene to reference.");
    const unknown = scenes.find((s) => s.technique && !techniqueById(s.technique));
    if (unknown) throw new Error(`Unknown technique "${unknown.technique}". Call flow_techniques for valid ids.`);
    for (const [i, sc] of scenes.entries()) {
      if (!sc.reference_videos?.length) continue;
      if (sc.type === "image") throw new Error(`Scene ${i + 1}: reference_videos are for video scenes only.`);
      if (sc.first_frame || sc.last_frame || sc.chain_previous) throw new Error(`Scene ${i + 1}: a video reference cannot go with first/last frames or chain_previous (Flow's Ingredients and Frames modes exclude each other). Nothing was queued.`);
      const bad = sc.reference_videos.find((v) => v.to !== undefined && v.to <= (v.from ?? 0));
      if (bad) throw new Error(`Scene ${i + 1}: a video's \`to\` (${bad.to}) must come after its \`from\` (${bad.from ?? 0}). Nothing was queued.`);
    }

    const output_dir = projectDir(project);
    // Continue numbering after whatever is already on disk or queued, so reruns never overwrite earlier scenes.
    const onDisk = existsSync(output_dir) ? readdirSync(output_dir).map((f) => Number(f.match(/^scene-(\d+)/)?.[1] ?? 0)) : [];
    const queued = this.queue.list().filter((j) => j.params.output_dir === output_dir && j.params.file_stem.startsWith("scene")).map(lastSceneNumber);
    const offset = Math.max(0, ...onDisk, ...queued);
    const jobs: Job[] = [];
    const advice: { scene: number; advice: string[] }[] = [];
    for (const [i, { chain_previous, reference_previous, technique, outfit, on_screen_text, cuts, ...scene }] of scenes.entries()) {
      const notes = adviseScene(scenes[i]);
      if (notes.length) advice.push({ scene: offset + i + 1, advice: notes });
      jobs.push(
        this.queue.add({
          ...scene,
          prompt: composePrompt(scenes[i]),
          chain_from: chain_previous ? jobs[i - 1].id : undefined,
          reference_from: reference_previous ? jobs[i - 1].id : undefined,
          output_dir,
          file_stem: `scene-${String(offset + i + 1).padStart(2, "0")}`,
        }),
      );
    }
    return { output_dir, jobs: jobs.map(jobView), ...(advice.length ? { advice } : {}) };
  }

  /** Nothing queued or generating: the Flow driver may hand over to a newer build (flow_update). */
  isIdle(): boolean {
    return !this.queue.list().some((j) => j.status === "queued" || j.status === "running");
  }

  async wait({ job_ids, timeout_seconds }: Args<"wait">) {
    const pick = () => (job_ids ? job_ids.map((id) => this.queue.get(id)).filter((j): j is Job => Boolean(j)) : this.queue.list());
    const deadline = Date.now() + timeout_seconds * 1000;
    while (Date.now() < deadline && pick().some((j) => j.status === "queued" || j.status === "running")) {
      await new Promise((r) => setTimeout(r, 3000));
    }
    const jobs = pick();
    // A job id this queue never had was queued by another flow-mcp process that has since stopped (this one took over
    // the port) or restarted. Saying "finished" with no jobs would read as "nothing happened", while Flow may well have
    // made it and charged for it: the 2026-09-20 double spend began with exactly that empty answer.
    const unknown = (job_ids ?? []).filter((id) => !this.queue.get(id));
    return {
      finished: jobs.every((j) => j.status !== "queued" && j.status !== "running"),
      pacing: this.queue.pausedReason,
      jobs: [...jobs.map(jobView), ...unknown.map((id) => ({ id, status: "unknown", note: LOST_JOB }))],
    };
  }

  async cancel({ job_id }: Args<"cancel">) {
    const job = this.queue.cancel(job_id);
    if (!job) throw new Error(`No job with id ${job_id}. Use flow_status to list jobs.`);
    return jobView(job);
  }

  async retry({ job_ids }: Args<"retry">) {
    const ids = job_ids ?? this.queue.list().filter((j) => j.status === "failed" || j.failed_scenes?.length).map((j) => j.id);
    const jobs: Job[] = [];
    for (const id of ids) {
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
      const again = this.queue.retry(id);
      if (again) jobs.push(again);
    }
    if (!jobs.length) throw new Error("Nothing to retry: no failed jobs, and no batch with failed images.");
    return { jobs: jobs.map(jobView) };
  }

  async assets({ kind, library }: Args<"assets">) {
    if (this.queue.busy) throw new Error(BUSY);
    return (await listAssets(library !== false)).filter((a) => !kind || a.kind === kind).map(({ name, kind, collection }) => ({ name, kind, ...(collection ? { collection } : {}) }));
  }

  async download({ project, assets, quality, collection }: Args<"download">) {
    if (this.queue.busy) throw new Error(BUSY);
    if (!assets.length && !collection) throw new Error("Name the assets to download, or a collection.");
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

  async assemble({ project, voice_lines, ...rest }: Args<"assemble">) {
    const dir = projectDir(project);
    if (!voice_lines?.length) return assemble({ dir, ...rest });
    mkdirSync(dir, { recursive: true });
    const track = await voiceTrack(voice_lines, join(dir, `${rest.output_name.replace(/[^\w.-]+/g, "_")}-voice.wav`));
    const film = await assemble({ dir, ...rest, voiceover: track.file });
    return { ...film, voice: track };
  }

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
    const queued = this.queue.list().filter((j) => j.params.output_dir === output_dir && j.params.file_stem.startsWith(prefix)).map(lastSceneNumber);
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

  async edit({ project, asset, prompt, download_quality }: Args<"edit">) {
    const output_dir = projectDir(project);
    const job = this.queue.add({ prompt: composeEditPrompt(prompt), type: "video", max_credits: 0, edit_asset: asset, download_quality, output_dir, file_stem: this.nextStem(output_dir, "edit") });
    const advice = adviseEdit(prompt);
    return { output_dir, jobs: [jobView(job)], ...(advice.length ? { advice } : {}) };
  }

  // Flow's composer takes a start frame OR a character, never both; agent mode takes both, so this goes that way.
  async continue_shot({ project, from_asset, prompt, attach, aspect_ratio, mode, download_quality, force }: Args<"continue_shot">) {
    // A lost queue entry is not proof that nothing ran: when the owner process is replaced mid-job the job vanishes
    // while Flow carries on and charges for it. Re-running then spends twice, which is exactly what happened on
    // 2026-09-20. Flow's own grid is the only honest record, so ask it before starting another paid generation.
    if (!force) {
      const recent = (await listAssets()).slice(0, 6).filter((a) => a.kind === "video");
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
    const job = this.queue.add({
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
    });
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
    if (this.queue.busy) throw new Error(BUSY);
    return trashAsset(name);
  }

  async new_project({ title }: Args<"new_project">) {
    if (this.queue.busy) throw new Error(BUSY);
    const made = await createProject(title);
    return { ...made, note: "The Flow window now has this empty project open; every generation goes into it. Characters belong to a project, so make them again here." };
  }

  async projects() {
    if (this.queue.busy) throw new Error(BUSY);
    const items = await listProjects();
    const pinned = pinnedProject();
    return { items: items.map((p) => ({ ...p, ...(p.id === pinned ? { chosen: true } : {}) })), note: pinned ? "`chosen` is the project jobs go into." : "No project chosen yet: jobs go into whichever one the Flow window has open. flow_open_project picks one." };
  }

  async open_project({ project, rename_to }: Args<"open_project">) {
    if (this.queue.busy) throw new Error(BUSY);
    const opened = await openProject(project, rename_to);
    return { ...opened, note: "Every job from now on goes into this project, even if the Flow window is moved elsewhere. Characters belong to a project." };
  }

  async extend({ project, asset, prompt, seconds, from, start_at, max_credits, download_quality }: Args<"extend">) {
    if (start_at !== undefined && from !== undefined && from - start_at < 1) throw new Error(`start_at (${start_at}) and from (${from}) leave less than a second of the clip.`);
    const output_dir = projectDir(project);
    const job = this.queue.add({
      prompt: composeExtendPrompt(prompt),
      type: "video",
      max_credits,
      extend_asset: asset,
      extend_seconds: seconds,
      extend_from: from,
      extend_start: start_at,
      download_quality,
      output_dir,
      file_stem: this.nextStem(output_dir, "extend"),
    });
    const advice = adviseExtend(prompt, seconds);
    return { output_dir, jobs: [jobView(job)], ...(advice.length ? { advice } : {}) };
  }

  clip_review(a: Args<"clip_review">) {
    return clipReviewHere(a);
  }

  async timeline({ name }: Args<"timeline">) {
    if (this.queue.busy) throw new Error(BUSY);
    return sceneTimeline(name);
  }

  async scene({ project, scene, clips, title }: Args<"scene">) {
    for (const [i, c] of clips.entries()) {
      const given = [c.asset, c.file, c.keep].filter((v) => v !== undefined).length;
      if (given !== 1) throw new Error(`Clip ${i + 1}: give exactly one of asset (a Flow title), file (a video on this computer) or keep (a clip of the scene being edited).`);
      if (c.keep !== undefined && !scene) throw new Error(`Clip ${i + 1}: keep only works when editing a scene (pass scene).`);
      if (c.file && !existsSync(c.file)) throw new Error(`Clip ${i + 1}: file not found: ${c.file}`);
      if (c.from !== undefined && c.to !== undefined && c.to - c.from < 0.5) throw new Error(`Clip ${i + 1}: from-to keeps less than half a second.`);
    }
    const kept = clips.filter((c) => c.keep !== undefined).map((c) => c.keep);
    if (new Set(kept).size !== kept.length) throw new Error("Each clip of the scene can be kept once.");
    if (!scene && clips.length < 2) throw new Error("A new scene needs at least two clips.");
    const output_dir = projectDir(project);
    const job = this.queue.add({ prompt: scene ? `edit scene ${scene}` : `scene of ${clips.length} clips`, type: "video", max_credits: 0, scene_clips: clips, scene_edit: scene, scene_title: title, output_dir, file_stem: this.nextStem(output_dir, "scene") });
    return { output_dir, jobs: [jobView(job)] };
  }

  async character(a: Args<"character">) {
    if (this.queue.busy) throw new Error(BUSY);
    if (!a.image && !a.describe) throw new Error("Pass either `describe` (Flow draws the portrait) or `image`.");
    const made = await createCharacter(a);
    // Every scene quotes the saved description in its character lock, so a character made from a picture must not
    // inherit an older description saved under the same name: it described someone else (a "Maya" with a ponytail and
    // a mustard sweater, when the new picture showed loose hair and a grey tee).
    if (a.describe) rememberCharacter(a.name, a.describe);
    else if (a.look) rememberCharacter(a.name, a.look);
    else forgetCharacter(a.name);
    return { ...made, use_as: `asset:${a.name}` };
  }

  async character_edit({ name, change, look }: Args<"character_edit">) {
    if (this.queue.busy) throw new Error(BUSY);
    const out = await editCharacter(name, change);
    // Every scene that references the character quotes this description in its character lock, so it has to describe
    // the NEW look - "deep navy coat" left in it would argue with a portrait whose coat is now red.
    if (look) rememberCharacter(name, look);
    else if (change) rememberCharacter(name, `${characterLook(name) ?? ""} Changed since, and this wins over anything above: ${change.replace(/[.\s]+$/, "")}`.trim());
    return { ...out, use_as: `asset:${name}` };
  }

  async characters() {
    if (this.queue.busy) throw new Error(BUSY);
    return (await listCharacters()).map((name) => ({ name, use_as: `asset:${name}` }));
  }

  // Panel only: deliberately NOT registered as an MCP tool, so a key typed into Flow Studio never reaches Claude.
  async set_key({ key }: Args<"set_key">) {
    return saveGeminiKey(key);
  }

  voices = voicesHere;
  prompt_check = promptCheckHere;
  qc = qcHere;
  deliver = deliverHere;
  grade = gradeHere;
  autocut = autocutHere;
  broll = brollHere;
  music_fit = musicFitHere;
  platforms = platformsHere;
  panel_post = async (a: Args<"panel_post">) => panelPost(a);
  panel_messages = async (a: Args<"panel_messages">) => panelMessages(a);
  panel_inbox = async (a: Args<"panel_inbox">) => panelInbox(a);
  panel_reply = async (a: Args<"panel_reply">) => panelReply(a);
  panel_mark = async (a: Args<"panel_mark">) => panelMark(a);
  blocking = blockingHere;
  storyboard = storyboardHere;
  narrate = narrateHere;
  update = updateHere;

  async techniques({ category }: Args<"techniques">) {
    return TECHNIQUES.filter((t) => !category || t.category === category);
  }
}

// Narration never touches Chrome, so it runs in whichever process gets the call. A client then never depends on the
// owner's code: Claude Desktop's own flow-mcp process can be a release behind until the user restarts the app.
const fileIn = (project: string, name: string | undefined, stem: string, ext: string) => {
  const dir = projectDir(project);
  if (!name) return nextName(dir, stem, ext);
  const clean = basename(name).replace(/[^\w.-]+/g, "_").replace(new RegExp(`(\\.${ext})?$`, "i"), `.${ext}`);
  return join(dir, clean);
};

// Free and local: a rough 3D rehearsal of the shot (three.js, grey stand-ins, keyframed camera) as an mp4.
export async function blockingHere(a: Args<"blocking">) {
  const late = [...a.actors.flatMap((x) => x.keys), ...a.camera.keys].find((k) => k.t > a.duration);
  if (late) throw new Error(`A key at ${late.t} s is past the ${a.duration} s duration.`);
  const r = await renderBlocking({ ...a, output: fileIn(a.project, a.output_name, "blocking", "mp4") });
  return {
    ...r,
    next: `Look at contact_sheet (8 frames across the shot) before using it. Put camera_text (the camera move in cinematographer's words, computed from the keyframes) and light_text (where the light falls against the camera at the start and the end) into the prompt: the video alone is not enough, and a grey rehearsal says nothing about light. Then generate with reference_videos: [{ video: "${r.output.replace(/\\/g, "/")}", use: "blocking" }] and a prompt that says what each stand-in really is, which way each person faces relative to the camera at the start and at the end ("she runs away from the camera at first; at the end the camera is ahead of her and sees her face" - the orange plate marks a mannequin's front), and the full look (setting, characters, light, weather, materials), with images of the subject, place or style as reference_images if you have them. Uploading it needs the user to have answered Flow's 'Rights to use this video' prompt once. The clip runs as long as the rehearsal.`,
  };
}

// Free and local: an annotated direction frame (one panel) or a numbered storyboard sheet, as a PNG.
export async function storyboardHere(a: Args<"storyboard">) {
  const r = await renderStoryboard({ ...a, output: fileIn(a.project, a.output_name, "storyboard", "png") });
  return {
    ...r,
    next:
      r.panels > 1
        ? `Look at the sheet, then generate ONE video scene with reference_images: ["${r.output.replace(/\\/g, "/")}"], cuts: true, a duration that fits all panels, and a prompt that describes the real characters and setting and ends with prompt_clause.`
        : `Look at the frame, then generate with reference_images: ["${r.output.replace(/\\/g, "/")}"] (as a reference, NOT as first_frame, or the arrows end up in the video) and a prompt that describes the scene and ends with prompt_clause.`,
  };
}

// The finishing tools run where they are called (local ffmpeg, no Flow), like narration, so the panel's API and the
// MCP tools share one implementation. The MCP tools add task progress and cancellation on top.
export const qcHere = (a: Args<"qc">) => qc(a);
export const deliverHere = (a: Args<"deliver">) => deliver(a);
export const gradeHere = (a: Args<"grade">) => grade(a);
export const autocutHere = (a: Args<"autocut">) => autocut(a);
export const brollHere = (a: Args<"broll">) => broll(a);
export const musicFitHere = (a: Args<"music_fit">) => musicFit(a);
export const clipReviewHere = (a: Args<"clip_review">) => clipReview(a);
export const platformsHere = async () => ({
  platforms: Object.values(PLATFORMS).map((p) => ({ id: p.id, label: p.label, width: p.width, height: p.height, max_seconds: p.maxSeconds })),
  looks: LOOK_IDS,
});

// Free and local: the exact prompt each scene would send, and what to fix before credits are spent.
export async function promptCheckHere({ scenes }: Args<"prompt_check">) {
  const unknown = scenes.find((s) => s.technique && !techniqueById(s.technique));
  if (unknown) throw new Error(`Unknown technique "${unknown.technique}". Call flow_techniques for valid ids.`);
  const checked = scenes.map((scene, i) => {
    const words = scene.type === "image" || scene.on_screen_text ? 0 : spokenWords(scene.prompt);
    return {
      scene: i + 1,
      type: scene.type,
      ...(words ? { spoken_words: words, seconds: clipSeconds(scene) ?? null, seconds_needed: secondsFor(words) } : {}),
      advice: adviseScene(scene),
      prompt: composePrompt(scene),
    };
  });
  const flagged = checked.filter((c) => c.advice.length).length;
  return {
    summary: flagged ? `${flagged} of ${checked.length} scene(s) have advice: fix them before spending credits.` : `All ${checked.length} scene(s) look ready.`,
    scenes: checked,
  };
}

export async function voicesHere() {
  // The panel words itself from these, so a PC never reads "this Mac".
  const place = { computer: COMPUTER, bin: BIN, platform: process.platform };
  return { kokoro: KOKORO_VOICES, kokoro_installed: kokoroInstalled(), kokoro_ready: kokoroReady(), kokoro_mb: KOKORO_MB, gemini: GEMINI_VOICES, gemini_ready: Boolean(geminiKey()), place };
}

export async function narrateHere({ project, text, voice, engine, speed, style }: Args<"narrate">) {
  const output_dir = projectDir(project);
  mkdirSync(output_dir, { recursive: true });
  const taken = readdirSync(output_dir).map((f) => Number(f.match(/^narration-(\d+)/)?.[1] ?? 0));
  const target = join(output_dir, `narration-${String(Math.max(0, ...taken) + 1).padStart(2, "0")}.m4a`);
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
    if (!/\b429\b|quota|RESOURCE_EXHAUSTED|rate limit/i.test(String((err as Error).message))) throw err;
    const spoken = await speakWithKokoro(line, KOKORO_DEFAULT_VOICE, target);
    return {
      output_dir, credits: 0, engine: "kokoro", voice: KOKORO_DEFAULT_VOICE, fell_back_from: "gemini", ...spoken,
      note: `Google AI Studio's daily limit is used up, so this take was recorded with Kokoro (${KOKORO_DEFAULT_VOICE}) instead. Record it again with ${v} once the limit resets.`,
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

export async function presenterHere({ project, ...a }: Args<"presenter">) {
  return presenter({ ...a, dir: projectDir(project) });
}

// A platform sets where captions may sit; an explicit numeric position still wins over the platform's height.
const placeFor = <T extends { platform?: string; position?: CaptionPosition }>(a: T) => {
  if (!a.platform) return a;
  const { position, safe } = captionPlacement(platformSpec(a.platform));
  return { ...a, position: typeof a.position === "number" ? a.position : position, safe };
};

export async function captionPreviewHere(a: Args<"caption_preview">) {
  return previewCaptions(a.video, placeFor(a));
}

export async function captionsHere({ project, ...a }: Args<"captions">) {
  // Save next to the video when it is already one of the user's films, otherwise in a Captions folder.
  const rel = relative(OUTPUT_ROOT, dirname(a.video));
  const inFilms = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const dir = project ? projectDir(project) : inFilms ? dirname(a.video) : projectDir("Captions");
  mkdirSync(dir, { recursive: true });
  return burnCaptions(a.video, placeFor(a), captionedName(dir, a.video));
}

export async function captionSetupHere() {
  return captionSetup();
}
