// Characters: create, restyle, list.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { shapes } from "../core.js";
import { background, patient, reply, type ToolContext } from "./shared.js";

export function register(server: McpServer, { core, track }: ToolContext): void {
  track(
    server.registerTool(
      "flow_character",
      {
        title: "Create a reusable character",
        description:
          "Create a reusable Flow character (person, mascot, product) so it looks the same in every scene. Free. Give `describe` and Flow draws the portrait first, or `image` to use a picture you already have; optionally a personality and a stock voice. Afterwards pass 'asset:<name>' in a scene's reference_images.",
        inputSchema: z.object(shapes.character),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_character", 3000, () => core.character(args)),
    ),
  );

  track(
    server.registerTool(
      "flow_character_edit",
      {
        title: "Restyle an existing character",
        description:
          "Change how an existing character looks without creating a new one (Flow redraws the portrait in place, free), and save the new portrait to <films>/_cast. The character keeps its name, personality and voice, so every scene that references it picks up the new look. Pass `look` with the full updated description so scene prompts stop quoting the old one. With no `change` it only saves the current portrait.",
        inputSchema: z.object(shapes.character_edit),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_character_edit", 3000, () => core.character_edit(args)),
    ),
  );

  server.registerTool(
    "flow_characters",
    {
      title: "List characters",
      description: "List the reusable characters in the open Flow project. Each can be used in a scene as 'asset:<name>'.",
      inputSchema: z.object(shapes.characters),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (_args, ctx) => reply(patient("flow_characters", core.characters(), ctx)),
  );
}
