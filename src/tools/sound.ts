// Sound and words: narration, voices, transcription, captions.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { shapes } from "../core.js";
import { background, reply, type ToolContext } from "./shared.js";

export function register(server: McpServer, { core, track }: ToolContext): void {
  track(
    server.registerTool(
      "flow_narrate",
      {
        title: "Record narration",
        description:
          "Record narration as an .m4a, free. The default `engine: \"kokoro\"` is Kokoro, a voice that runs on this computer: no key, no daily limit, any length, 28 English voices (flow_voices lists them; default am_michael) and a `speed`. The first Kokoro take downloads its model once (326 MB, about a minute). `engine: \"gemini\"` uses Google AI Studio's text-to-speech (the same voices Flow has, a free key in ~/.flow-mcp/gemini-key, a daily limit, takes a short `style` note); if that limit is used up the line is recorded with Kokoro and the result says so. Neither costs credits. Record a whole narration in one take; flow_assemble can lay it over a film.",
        inputSchema: z.object(shapes.narrate),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_narrate", 1500, () => core.narrate(args)),
    ),
  );

  server.registerTool(
    "flow_voices",
    {
      title: "List Flow voices",
      description: "Narrator voices available for flow_narrate: Kokoro's (free, on this computer, with whether its model is downloaded yet) and Google AI Studio's (with whether a key is set up).",
      inputSchema: z.object(shapes.voices),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    () => reply(core.voices()),
  );

  track(
    server.registerTool(
      "flow_transcribe",
      {
        title: "Hear the words in a video or audio file",
        description:
          "Transcribe a video or audio file on this computer with every word's start and end time (whisper.cpp, local and free, about 100 languages; pass `language` when you know it. The first call in English downloads a 148 MB speech model once, in any other language a 574 MB one). Use the times to check a take said the right words and to cut lines out of it for flow_assemble's voice_lines.",
        inputSchema: z.object(shapes.transcribe),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (args, ctx) => background(server, ctx, "flow_transcribe", 1500, () => core.transcribe(args)),
    ),
  );

  track(
    server.registerTool(
      "flow_captions",
      {
        title: "Add captions to a video",
        description:
          "Burn spoken-word captions into a video, in the style short-form apps use, for landscape or vertical footage (local and free: whisper.cpp hears the words on this computer, nothing is uploaded). Styles: bold (big capitals, the spoken word lights up), highlight, reveal, clean, boxed. Works in about 100 languages, including ones written without spaces (Japanese, Chinese, Thai) and right to left (Arabic, Hebrew); pass `language` (en, es, tr, ja...) whenever you know it. The first call downloads a speech model once: 148 MB for English, 574 MB for other languages. Saves <name>-captions.mp4 plus an .srt. Before calling this, call flow_transcribe, show the user the words with any likely mishearings fixed, and get their OK: then pass the agreed words as `text` (matching words keep their timing), so the video is made once, right.",
        inputSchema: z.object(shapes.captions),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      (args, ctx) => background(server, ctx, "flow_captions", 1500, () => core.captions(args)),
    ),
  );
}
