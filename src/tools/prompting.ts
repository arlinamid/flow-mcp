// Prompting help: workflow guides (skills), the free prompt check, technique presets.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { promptCheckHere, shapes } from "../core.js";
import { reply, type ToolContext } from "./shared.js";

// flow_skills serves the skills catalog (loaded once in index.ts) to apps without the MCP Skills extension.
function skillGuide({ skills, skillsDir: SKILLS_DIR }: ToolContext, { name, file }: { name?: string; file?: string }): unknown {
  const entries = (skills?.entries ?? []).map((e) => ({ name: e.frontmatter.name, description: e.frontmatter.description }));
  if (!name) return { skills: entries, note: "Pass a name to read its SKILL.md, and file (e.g. references/PROMPTS.md) for a file it links to." };
  if (!entries.some((e) => e.name === name)) throw new Error(`No skill "${name}". Skills: ${entries.map((e) => e.name).join(", ")}.`);
  const dir = join(SKILLS_DIR, name);
  const path = resolve(dir, file ?? "SKILL.md");
  const rel = relative(dir, path);
  if (rel.startsWith("..") || resolve(path) === resolve(dir) || !existsSync(path)) {
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => relative(dir, join(d.parentPath, d.name)).replace(/\\/g, "/"));
    throw new Error(`Skill "${name}" has no file "${file}". Files: ${files.join(", ")}.`);
  }
  return { skill: name, file: rel.replace(/\\/g, "/"), text: readFileSync(path, "utf8") };
}

export function register(server: McpServer, context: ToolContext): void {
  server.registerTool(
    "flow_skills",
    {
      title: "Workflow guides",
      description:
        "Step-by-step guides for making things with flow-mcp: a short film, a UGC product ad, captions, image batches, narration. With no name it lists them; with a name it returns that guide's SKILL.md, and `file` returns a file it links to. The same guides are served as MCP skills to apps that support them.",
      inputSchema: z.object({
        name: z.string().optional().describe("Skill name from the list, e.g. 'flow-short-film'."),
        file: z.string().optional().describe("A file inside the skill, e.g. 'references/PROMPTS.md'. Default SKILL.md."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => reply(Promise.resolve().then(() => skillGuide(context, args))),
  );

  server.registerTool(
    "flow_prompt_check",
    {
      title: "Check scenes before spending",
      description:
        "Free and instant, never touches Flow: shows the EXACT prompt flow_generate would send for each scene (with the no-subtitles, one-continuous-shot, spoken-words and character-lock clauses flow-mcp adds) and advice on what will likely go wrong: a spoken line too long or too short for the clip (about 2.8 words a second after the first), no sound described (Omni then adds generic music), no lighting described, four or more moving people, a device named to rule it out, a clear straw, a product flipped over, a turn while tracking, references with no stated job or skipped by frames, a cut inside a one-shot clip, non-Latin on-screen text. Run it on every paid batch and fix the advice first. Same input as flow_generate's scenes.",
      inputSchema: z.object(shapes.prompt_check),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => reply(promptCheckHere(args)),
  );

  server.registerTool(
    "flow_techniques",
    {
      title: "Film technique presets",
      description:
        "List ready-made prompt phrases for camera moves, product shots, first→last-frame transitions and image commands. Pass an id as a scene's `technique` in flow_generate.",
      inputSchema: z.object(shapes.techniques),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => reply(context.core.techniques(args)),
  );
}
