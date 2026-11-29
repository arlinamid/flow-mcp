// Previs: storyboard sheets and 3D blocking rehearsals (local, free, no Flow).
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { shapes } from "../core.js";
import { background, reply, type ToolContext } from "./shared.js";

export function register(server: McpServer, { core, track }: ToolContext): void {
  track(
    server.registerTool(
      "flow_blocking",
      {
        title: "3D blocking rehearsal (previs)",
        description:
          "Free, local, no Flow: render a rough 3D rehearsal of a shot as an mp4 (three.js): grey stand-ins (person mannequin, car, box, sphere, wall...) moving along keyframed paths and a keyframed camera (position, look point, lens in mm, optional hand-held wobble). Feed it to flow_generate as reference_videos [{ video, use: 'blocking' }] with a prompt that describes the real look: the model then follows the camera path, framing and timing far more closely than from words alone, and the same rehearsal can be reused for other characters, places or styles. `light` (day, golden, dusk, night, overcast, studio, and a direction) lights the render; the result's light_text says where that light falls against the camera at the start and the end (backlight, side light from frame left...), to paste into the prompt with camera_text. Returns the file and an 8-frame contact sheet to check first. Metres, y up, ground at y = 0.",
        inputSchema: z.object(shapes.blocking),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      (args, ctx) => background(server, ctx, "flow_blocking", 3000, () => core.blocking(args)),
    ),
  );

  server.registerTool(
    "flow_storyboard",
    {
      title: "Storyboard sheet or direction frame",
      description:
        "Free, local, no Flow: draw a numbered storyboard sheet (panels with shot size and camera move labels, red action arrows, blue camera arrows, a light line per panel, a legend and notes) or, with ONE panel, a direction frame (arrows and circled notes drawn on a single still: 'turns to camera', 'hair moves'). Panel pictures are your own stills (free Nano Banana images or sketches). Returns the PNG and a prompt_clause: attach the PNG as a reference image (never as first_frame) and end the prompt with the clause; a multi-panel sheet also needs cuts: true.",
      inputSchema: z.object(shapes.storyboard),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) => reply(core.storyboard(args)),
  );
}
