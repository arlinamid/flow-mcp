#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { installTasks } from "./tasks.js";
import { LocalCore, type Core } from "./core.js";
import { failoverCore } from "./failover.js";
import { connectOrStart } from "./daemon.js";
import { studioUrl } from "./server.js";
import * as castTools from "./tools/cast.js";
import * as flowTools from "./tools/flow.js";
import * as panelTools from "./tools/panel.js";
import * as previsTools from "./tools/previs.js";
import * as promptingTools from "./tools/prompting.js";
import { taskTracker, type ToolContext } from "./tools/shared.js";
import * as soundTools from "./tools/sound.js";
import * as studioTools from "./tools/studio.js";

const local = new LocalCore();
// Normally a background owner (dist/owner.js) drives Flow and this process is its client; see src/daemon.ts.
const role = await connectOrStart(local);
// A client takes the port over when the owner stops (src/failover.ts), so it never needs its app restarted.
const core: Core = failoverCore(local, role);
const studio = role === "none" ? undefined : studioUrl();

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// ---- Skills (MCP Skills extension, SEP-2640) --------------------------------------------------------------------------
// Workflow guides live in skills/<name>/SKILL.md (Agent Skills format). Clients that speak io.modelcontextprotocol/skills
// (Claude Code, Claude on the web, VS Code Copilot...) discover them with skills/list and read them as skill:// resources.
// flow_skills serves the same files to apps without the extension. A broken skill is skipped with a warning on stderr;
// it never stops the server.
const SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));
const skills = existsSync(SKILLS_DIR)
  ? await loadSkills(SKILLS_DIR, { onWarning: (w) => console.error(`flow-mcp skill ${w.path}: ${w.message}`) }).catch((err: Error) => {
      console.error(`flow-mcp: skills not served: ${err.message}`);
      return undefined;
    })
  : undefined;

const INSTRUCTIONS =
  "flow-mcp drives Google Flow (video and image generation) in the user's own Chrome. Call flow_status first: it says what " +
  "the user must fix before generating and returns the prompt playbook. Anything that spends credits (videos, flow_edit, " +
  "flow_continue, retries of videos) or moves media to Flow's Trash needs the user's OK: apps with approval prompts get " +
  "asked by flow-mcp itself; elsewhere ask the user before calling. Images are free. Slow calls answer still_working " +
  "with a task_id: collect it with flow_wait instead of calling the tool again (apps with MCP Tasks get a real task " +
  "instead and poll it). Workflow guides (short film, UGC ad, " +
  "captions, image batches, narration) are served as MCP skills; apps without skills support read them with flow_skills.";

// Every connected server hears about new panel messages (resources/updated for flow://panel/inbox).
panelTools.watchPanel();

// Tool registration lives in src/tools/, one module per domain, each with register(server, context). Helpers they share
// (reply, patient, background, gated, followJobs, task tracking) are in src/tools/shared.ts.
const context: Omit<ToolContext, "track"> = { core, studio, skills, skillsDir: SKILLS_DIR };

// One McpServer per connection, built by serveStdio: it serves 2026-07-28 clients (server/discover, per-request _meta)
// and 2025-era clients (initialize) from the same tool list. Jobs and slow-call tasks live outside the factory, so they
// outlast any one connection.
function buildServer(): McpServer {
  const server = new McpServer(
    {
      name: "flow-mcp",
      title: "Flow MCP",
      version: VERSION,
      description: "Drives Google Flow in a dedicated Chrome profile: video and image generation, characters, narration, captions and assembly.",
      websiteUrl: "https://github.com/GTAI-1/flow-mcp",
    },
    { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS },
  );
  skills?.attach(server);
  // Tools that can run as MCP tasks are collected by `track` and handed to installTasks.
  const taskTools = taskTracker();
  const ctx: ToolContext = { ...context, track: taskTools.track };

  flowTools.register(server, ctx);
  castTools.register(server, ctx);
  panelTools.register(server, ctx);
  promptingTools.register(server, ctx);
  soundTools.register(server, ctx);
  previsTools.register(server, ctx);
  studioTools.register(server, ctx);

  installTasks(server, taskTools.tools);
  return server;
}

serveStdio(buildServer, { onerror: (err) => console.error(`flow-mcp: ${err.message}`) });
