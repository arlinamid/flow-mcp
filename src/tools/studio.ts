// Finishing work done by flow-mcp itself (local ffmpeg, free): assembly, presenter, QC, delivery, grading, cuts, music.
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { shapes } from "../core.js";
import { autocut, DEFAULT_FILLERS } from "../studio/autocut.js";
import { broll } from "../studio/broll.js";
import { deliver } from "../studio/deliver.js";
import { grade, LOOK_IDS, LOOKS } from "../studio/grade.js";
import { musicFit } from "../studio/musicfit.js";
import { PLATFORM_IDS, PLATFORMS } from "../studio/platforms.js";
import { qc } from "../studio/qc.js";
import { background, type ToolContext } from "./shared.js";
import { clipReview } from "../studio/review.js";

export function register(server: McpServer, { core, track }: ToolContext): void {
  track(
    server.registerTool(
      "flow_assemble",
      {
        title: "Assemble clips into one video",
        description:
          "Join a project's downloaded scene clips in order into one MP4 (local ffmpeg, no credits). Keeps each clip's own sound and can lay a music track and a voiceover on top.",
        inputSchema: z.object(shapes.assemble),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => background(server, ctx, "flow_assemble", 1500, () => core.assemble(args)),
    ),
  );

  track(
    server.registerTool(
      "flow_presenter",
      {
        title: "Talking presenter over footage",
        description:
          "Build an explainer from one recording of a talking presenter (an avatar video, say): each stretch shows them full frame, with an optional slow zoom, or in a circle in a corner over another clip. Their sound plays throughout. Local and free. Add music, loudness and watermark removal afterwards with flow_assemble.",
        inputSchema: z.object(shapes.presenter),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      (args, ctx) => background(server, ctx, "flow_presenter", 1500, () => core.presenter(args)),
    ),
  );

  // ---- Studio: finishing work done by flow-mcp itself (local ffmpeg, free) ----------------------------------------
  // Each runs as an MCP task where the app supports tasks (progress as the task's status, tasks/cancel stops ffmpeg),
  // otherwise inline with the usual still_working fallback.
  const studio = (ctx: ServerContext, tool: string, work: (signal?: AbortSignal, progress?: (m: string) => void) => Promise<unknown>) =>
    background(server, ctx, tool, 1500, (task) => work(task?.signal, task ? (m) => task.progress(m) : undefined));
  const platformList = PLATFORM_IDS.map((id) => `${id} (${PLATFORMS[id].label}, ${PLATFORMS[id].width}x${PLATFORMS[id].height})`).join(", ");

  track(
    server.registerTool(
      "flow_clip_review",
      {
        title: "Review a clip like an editor",
        description:
          "Look at a finished clip before spending more on it: every 1/8 s it checks for jumps (unwanted cuts), freezes, smearing or morphing (detail falling away), black or fading tails and motion dying out, hears the words (local whisper.cpp, if installed) and measures how the camera moves. Returns a verdict - extend from the end, trim and extend, or regenerate -, continue_from (the last good moment, never inside a word) for flow_extend's `from`, the camera move there for the extension prompt, short stretches worth fixing with an edit, a contact sheet and the frame the next part would start from. Local and free. Download the clip first (flow_download).",
        inputSchema: z.object(shapes.clip_review),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_clip_review", () => clipReview(args)),
    ),
  );

  track(
    server.registerTool(
      "flow_qc",
      {
        title: "Quality-check a finished film",
        description:
          `Run the delivery checks on a video and get a verdict: PASS, WARN (look and decide) or FAIL (fix before delivering), each with a fix. Checks format (H.264/yuv420p, 48 kHz sound, faststart), the platform's frame, length and size limits, loudness (within 1 LU of the target) and true peak, black frames and black flashes, frozen frames at the joins between clips (read from flow_assemble's timeline), and long silences. Also writes a contact sheet and, for a platform, one with the strips its buttons cover tinted red, plus a short list of what only a person can judge. Local and free. Platforms: ${platformList}.`,
        inputSchema: z.object(shapes.qc),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_qc", (signal, onStep) => qc({ ...args, signal, onStep })),
    ),
  );

  track(
    server.registerTool(
      "flow_deliver",
      {
        title: "Make platform versions of a film",
        description:
          `Make one correct file per platform from a finished film: reframed to the platform's frame (crop, pad, or a blurred fill behind the whole picture), H.264 with colour tags, sound levelled to the platform's loudness in two passes, faststart, a size-capped two-pass encode where the platform limits file size, optionally trimmed to its length limit, and optionally captioned at that platform's measured safe position with the caption box kept clear of its side buttons. Every file is then checked with flow_qc. Local and free. Platforms: ${platformList}.`,
        inputSchema: z.object(shapes.deliver),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_deliver", (signal, onStep) => deliver({ ...args, signal, onStep })),
    ),
  );

  track(
    server.registerTool(
      "flow_grade",
      {
        title: "Colour-correct, match or grade a clip",
        description:
          `Colour for a clip, the way a colourist works: auto-correct (open flattened levels, take out a colour cast), match_to (map levels, colour balance and saturation onto a reference clip or still, so takes from separate generations cut together), and a look blended in by strength. Everything is measured first and the before/after numbers are returned. The sound is copied untouched. Local and free. Looks: ${LOOK_IDS.map((id) => `${id} (${LOOKS[id].label})`).join("; ")}.`,
        inputSchema: z.object(shapes.grade),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_grade", (signal, onStep) => grade({ ...args, signal, onStep })),
    ),
  );

  track(
    server.registerTool(
      "flow_autocut",
      {
        title: "Tighten a talking take",
        description:
          `Cut dead air (and, with remove: ["silences","fillers"], filler words) out of a talking take or narration, keeping a natural breath at each pause. Cuts land at the quietest moment nearby with a 12 ms fade, so none clicks; jump_cut "punch_in" zooms every other stretch by 8% to hide the jumps. Silences need nothing extra; fillers need word timings (pass flow_transcribe's words, or whisper.cpp hears them). dry_run shows the cuts without rendering. Writes a .cuts.json with every cut and kept stretch. Local and free. Default fillers: ${DEFAULT_FILLERS.join(", ")}.`,
        inputSchema: z.object(shapes.autocut),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_autocut", (signal, onStep) => autocut({ ...args, signal, onStep })),
    ),
  );

  track(
    server.registerTool(
      "flow_broll",
      {
        title: "Lay cutaways over a talking film",
        description:
          "Place cutaway clips (B-roll) over a talking film where the words call for them, while the speaker's sound keeps playing untouched. Each cutaway is matched to a word or phrase it is named for (keywords, or a folder whose file names are the keywords: coffee-mug.mp4 lands on \"coffee\" or \"mug\") or placed at a given second. The first second stays on the speaker, cutaways never overlap, and they cover at most max_share of the film. Needs word timings for keywords (flow_transcribe's words, or whisper.cpp). Local and free.",
        inputSchema: z.object(shapes.broll),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_broll", (signal, onStep) => broll({ ...args, signal, onStep })),
    ),
  );

  track(
    server.registerTool(
      "flow_music_fit",
      {
        title: "Fit music to a film's length",
        description:
          "Make a music track exactly as long as a film, on the music's own grid: the tempo, beats and bar lines are found in the audio, a long track ends with a fade that starts on a beat (ending fade) or stops on a bar line with a short release (ending bar), and a short one is looped at bar lines with a one-beat crossfade. Returns the tempo, how sure it is, and what was done. Use the result as flow_assemble's music. Local and free.",
        inputSchema: z.object(shapes.music_fit),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_music_fit", (signal, onStep) => musicFit({ ...args, signal, onStep })),
    ),
  );
}
