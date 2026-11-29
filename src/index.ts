#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_CAPABILITIES_META_KEY, McpServer, inputRequired, type CallToolResult, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { autocut, DEFAULT_FILLERS } from "./studio/autocut.js";
import { broll } from "./studio/broll.js";
import { deliver } from "./studio/deliver.js";
import { grade, LOOK_IDS, LOOKS } from "./studio/grade.js";
import { musicFit } from "./studio/musicfit.js";
import { PLATFORM_IDS, PLATFORMS } from "./studio/platforms.js";
import { qc } from "./studio/qc.js";
import { TaskCancelled, activeTasks, installTasks, startTask, taskCreatedResult, taskFlavor, type TaskControl } from "./tasks.js";
import { z } from "zod";
import { LocalCore, promptCheckHere, shapes, type Core } from "./core.js";
import { adviseScene } from "./promptcraft.js";
import { PLAYBOOK } from "./playbook.js";
import { RemoteCore } from "./remote.js";
import { startServer, studioUrl } from "./server.js";

const local = new LocalCore();
const role = await startServer(local);
const core: Core = role === "client" ? new RemoteCore() : local;
const studio = role === "none" ? undefined : studioUrl();

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// Every answer goes out twice, as the 2025-06-18+ spec asks: as JSON text for models and older clients, and as
// structuredContent for clients that read it. structuredContent must be an object, so a list comes back as { items }.
const reply = async (work: Promise<unknown>, extra: object = {}): Promise<CallToolResult> => {
  try {
    const data = await work;
    const body = Array.isArray(data) ? data : { ...(data as object), ...extra };
    const structured = (Array.isArray(body) ? { items: body } : body) as Record<string, unknown>;
    return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }], structuredContent: structured };
  } catch (err) {
    const error = { error: err instanceof Error ? err.message : String(err) };
    return { content: [{ type: "text", text: JSON.stringify(error, null, 2) }], structuredContent: error, isError: true };
  }
};

// A client that sent a progressToken hears from a slow call every 10 s, so one that resets its timeout on progress
// (resetTimeoutOnProgress) keeps waiting instead of giving up on work that is still going.
const heartbeat = (tool: string, ctx?: ServerContext): (() => void) => {
  const progressToken = ctx?.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return () => {};
  const started = Date.now();
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    const seconds = Math.round((Date.now() - started) / 1000);
    ctx!.mcpReq
      .notify({ method: "notifications/progress", params: { progressToken, progress, message: `${tool}: Flow is still working (${seconds} s)` } })
      .catch(() => {});
  }, 10_000);
  return () => clearInterval(timer);
};

// Most AI apps stop waiting on a tool after about a minute (the MCP default, and Codex's), but Flow is often slower: a
// character edit takes one to two minutes. The work carried on while the app reported "Request timed out", so finished
// work looked failed - and a shot was once paid for twice. No call holds on longer than this now; anything slower hands
// back a task id and keeps going, and flow_wait collects the answer.
// FLOW_MCP_PATIENCE_MS lowers it for an app with a shorter limit (and lets a test reach the slow path quickly).
const PATIENCE_MS = Number(process.env.FLOW_MCP_PATIENCE_MS ?? 45_000);
const WAIT_MS = Math.max(5_000, PATIENCE_MS - 5_000);
type Task = { task_id: string; tool: string; started: string; status: "running" | "done" | "failed"; result?: unknown; error?: string };
const tasks = new Map<string, Task>();

const patient = async (tool: string, work: Promise<unknown>, ctx?: ServerContext): Promise<unknown> => {
  const task: Task = { task_id: `task-${randomUUID().slice(0, 8)}`, tool, started: new Date().toISOString(), status: "running" };
  const settled = work.then(
    (result) => {
      task.status = "done";
      task.result = result;
    },
    (err) => {
      task.status = "failed";
      task.error = err instanceof Error ? err.message : String(err);
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((r) => (timer = setTimeout(() => r("late"), PATIENCE_MS)));
  const stopBeat = heartbeat(tool, ctx);
  const first = await Promise.race([settled.then(() => "settled" as const), late]);
  clearTimeout(timer);
  stopBeat();
  if (first === "settled") return work;
  tasks.set(task.task_id, task);
  return {
    still_working: true,
    task_id: task.task_id,
    note: `Flow is still on it - this is not a failure. Call flow_wait with job_ids ["${task.task_id}"] for the result, and do not call ${tool} again: the work has not stopped.`,
  };
};

// Task ids are answered from here, queued job ids by the queue; either way the call comes back inside the app's limit.
async function waitFor({ job_ids, timeout_seconds }: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
  const deadline = Date.now() + Math.min(timeout_seconds * 1000, WAIT_MS);
  const isTask = (id: string) => tasks.has(id) || id.startsWith("task-");
  const mine = (job_ids ?? []).filter(isTask);
  const jobs = job_ids?.filter((id) => !isTask(id));
  while (Date.now() < deadline && mine.some((id) => tasks.get(id)?.status === "running")) await new Promise((r) => setTimeout(r, 1000));
  // A task id this process never issued belongs to a tool process that has since restarted: its answer is gone, but the
  // work may well have happened, so say that instead of reporting it finished.
  const done = mine.map(
    (id) =>
      tasks.get(id) ?? {
        task_id: id,
        status: "unknown",
        note: "This tool restarted since that call, so its answer is lost. Check Flow (flow_assets, flow_characters) for what it did before running it again.",
      },
  );
  const tasksFinished = done.every((t) => t.status !== "running");
  if (mine.length && !jobs?.length) return { finished: tasksFinished, tasks: done };
  const left = Math.max(5, Math.floor((deadline - Date.now()) / 1000));
  const queued = (await core.wait({ job_ids: jobs, timeout_seconds: left })) as { finished: boolean };
  return mine.length ? { ...queued, finished: queued.finished && tasksFinished, tasks: done } : queued;
}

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

function skillGuide({ name, file }: { name?: string; file?: string }): unknown {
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

// ---- Long calls: MCP tasks where the app supports them -----------------------------------------------------------
// A generation or a render can take minutes. An app that speaks MCP Tasks (the 2026-07-28 extension, or 2025-11-25
// task calls) gets a task at once and polls it to the end; any other app gets the old behaviour: the answer within
// about 45 s, or still_working + a task id for flow_wait.
type JobLike = { id: string; status: string; scene?: string; progress?: string };

function describeJobs(jobs: JobLike[]): string {
  const done = jobs.filter((j) => j.status === "done").length;
  const failed = jobs.filter((j) => j.status === "failed").length;
  const running = jobs.find((j) => j.status === "running");
  const parts = [`${done} of ${jobs.length} done`];
  if (failed) parts.push(`${failed} failed`);
  if (running) parts.push(`${running.scene ?? running.id}: ${running.progress ?? "running"}`);
  else if (jobs.some((j) => j.status === "queued")) parts.push("waiting in Flow's queue");
  return parts.join("; ");
}

// Queued work (generations, edits, agent batches) finishes when its jobs do, so the task follows them to the end and
// answers with their files. Cancelling stops jobs Flow has not started; one already generating cannot be stopped.
async function settleJobs(queued: unknown, task: TaskControl): Promise<unknown> {
  const q = queued as { jobs?: JobLike[] };
  const ids = (q.jobs ?? []).map((j) => j.id);
  if (!ids.length) return queued;
  task.onCancel(async () => {
    for (const id of ids) await core.cancel({ job_id: id }).catch(() => undefined);
    task.progress("Cancel asked: jobs not yet started are cancelled; one already generating in Flow finishes.");
  });
  for (;;) {
    const waited = (await core.wait({ job_ids: ids, timeout_seconds: 40 })) as { finished: boolean; jobs: JobLike[] };
    task.progress(describeJobs(waited.jobs));
    if (waited.finished) {
      if (task.signal.aborted && waited.jobs.every((j) => j.status === "cancelled")) throw new TaskCancelled("Cancelled before Flow started on it; nothing was spent.");
      return { ...q, ...waited };
    }
  }
}

function background(
  server: McpServer,
  ctx: ServerContext,
  tool: string,
  pollIntervalMs: number,
  run: (task?: TaskControl) => Promise<unknown>,
): Promise<CallToolResult> {
  const flavor = taskFlavor(server, ctx);
  if (!flavor) return reply(patient(tool, run(undefined), ctx));
  const record = startTask(tool, flavor, { pollIntervalMs, message: `${tool} started.` }, async (task) => {
    try {
      return await reply(Promise.resolve(await run(task)));
    } catch (err) {
      // A cancellation must reach the task as one; everything else answers the way the tool always does.
      if (err instanceof TaskCancelled || (task.signal.aborted && err instanceof Error && err.name === "AbortError")) throw err;
      return reply(Promise.reject(err));
    }
  });
  return Promise.resolve(taskCreatedResult(record));
}

/** A queued Flow job as a task: queue it, then (as a task) follow it to its files. */
const followJobs = (start: () => Promise<unknown>) => async (task?: TaskControl) => {
  const result = await start();
  return task ? settleJobs(result, task) : result;
};

// ---- Approvals inside MCP ------------------------------------------------------------------------------------------
// Spending credits and deleting are the user's call, so where the app can show a prompt (elicitation) flow-mcp asks
// the user itself instead of trusting the model to have asked. It is written once in the 2026-07-28 form (an
// input_required result, then a retry carrying the answer); the SDK turns it into a real elicitation/create request
// for 2025-era clients. An app that cannot show prompts keeps the old rules (max_credits, acknowledge_cost).
const canAsk = (server: McpServer, ctx: ServerContext): boolean => {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()) as { elicitation?: object } | undefined;
  return !!caps?.elicitation;
};

type Verdict = "approved" | "declined" | "unsupported" | InputRequiredResult;

function approval(server: McpServer, ctx: ServerContext, key: string, message: string): Verdict {
  if (!canAsk(server, ctx)) return "unsupported";
  const answer = ctx.mcpReq.inputResponses?.[key] as { action?: string; content?: { approve?: unknown } } | undefined;
  if (answer) return answer.action === "accept" && answer.content?.approve !== false ? "approved" : "declined";
  return inputRequired({
    inputRequests: {
      [key]: inputRequired.elicit({
        message,
        requestedSchema: {
          type: "object",
          properties: { approve: { type: "boolean", title: "Go ahead", description: "Untick, or press Decline, to stop.", default: true } },
          required: ["approve"],
        },
      }),
    },
  });
}

const declined = (what: string) => reply(Promise.resolve({ declined: true, note: `The user declined in the approval prompt. ${what}` }));

// Runs `work` only once the user has approved (or the app cannot ask). `needsFlag` = without a prompt, the call also
// needs acknowledge_cost: true, i.e. the model has to have asked.
async function gated(
  server: McpServer,
  ctx: ServerContext,
  message: string,
  onDecline: string,
  work: () => Promise<CallToolResult>,
  needsFlag?: { acknowledged: boolean | undefined; ask: string },
): Promise<CallToolResult | InputRequiredResult> {
  const verdict = approval(server, ctx, "approve", message);
  if (verdict === "declined") return declined(onDecline);
  if (typeof verdict === "object") return verdict;
  if (verdict === "unsupported" && needsFlag && needsFlag.acknowledged !== true) {
    return reply(Promise.reject(new Error(`${needsFlag.ask} This app shows no approval prompts, so ask the user first and call again with acknowledge_cost: true.`)));
  }
  return work();
}

const INSTRUCTIONS =
  "flow-mcp drives Google Flow (video and image generation) in the user's own Chrome. Call flow_status first: it says what " +
  "the user must fix before generating and returns the prompt playbook. Anything that spends credits (videos, flow_edit, " +
  "flow_continue, retries of videos) or moves media to Flow's Trash needs the user's OK: apps with approval prompts get " +
  "asked by flow-mcp itself; elsewhere ask the user before calling. Images are free. Slow calls answer still_working " +
  "with a task_id: collect it with flow_wait instead of calling the tool again (apps with MCP Tasks get a real task " +
  "instead and poll it). Workflow guides (short film, UGC ad, " +
  "captions, image batches, narration) are served as MCP skills; apps without skills support read them with flow_skills.";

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
  const taskTools: { execution?: unknown }[] = [];
  const track = <T extends { execution?: unknown }>(tool: T): T => (taskTools.push(tool), tool);

  server.registerTool(
    "flow_status",
    {
      title: "Flow status",
      description:
        "Check the Flow Chrome session (signed in, project open, plan, credits left) and the generation queue. Call this first; it says what the user must fix before generating, and returns the prompt playbook.",
      inputSchema: z.object(shapes.status),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => {
      const running = activeTasks();
      return reply(core.status(args), {
        studio,
        playbook: PLAYBOOK,
        ...(tasks.size ? { slow_calls: [...tasks.values()].map(({ result, ...t }) => t) } : {}),
        ...(running.length ? { background_tasks: running } : {}),
      });
    },
  );

  server.registerTool(
    "flow_browser",
    {
      title: "Flow browser mode: visible or headless",
      description:
        "Show or change how the dedicated Flow Chrome runs: visible (a window you can watch; needed to sign in to Google) or headless (no window). The choice is saved. A running Chrome is restarted in the new mode only while no job is queued or generating; otherwise it switches when you call again with the queue empty. FLOW_MCP_HEADLESS in the server's environment overrides the saved choice. Headless Chrome is visible as such to Google, which may ask to sign in again: then run npm run login, sign in, and switch back.",
      inputSchema: z.object(shapes.browser),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_browser", core.browser(args), ctx)),
  );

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
    (args) => reply(Promise.resolve().then(() => skillGuide(args))),
  );

  track(
    server.registerTool(
      "flow_generate",
      {
        title: "Queue Flow generations",
        description:
          "Queue one clip or image per scene in the open Flow project. Runs one at a time with human-like pauses and spends the user's Google AI credits (per video, at 720p: Omni 1.2 Flash 3 a second up to 10 s and 6 a second after, so 30 for 10 s and 60 for 15 s; at 360p a third of that; Veo 3.1 Lite 10; images 0). Each scene is checked against max_credits using Flow's own quote before anything is spent. Returns job ids immediately; use flow_wait for results.",
        inputSchema: z.object(shapes.generate),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => {
        const videos = args.scenes.filter((scene) => scene.type !== "image");
        if (!videos.length) return background(server, ctx, "flow_generate", 3000, followJobs(() => core.generate(args)));
        const ceiling = videos.reduce((sum, scene) => sum + scene.max_credits, 0);
        // The user deciding on the spend sees the same pre-flight advice the model would get from flow_prompt_check.
        const flagged = args.scenes.map((scene, i) => ({ n: i + 1, a: adviseScene(scene) })).filter((x) => x.a.length);
        const advice = flagged.length
          ? ` Before you agree: ${flagged.slice(0, 3).map((x) => `scene ${x.n}: ${x.a[0]}`).join(" ")}${flagged.length > 3 ? ` (+${flagged.length - 3} more scenes with advice)` : ""}`
          : "";
        return gated(
          server,
          ctx,
          `Spend Google AI credits in Flow? ${videos.length} video clip(s) for "${args.project}", at most ${ceiling} credits in all. ` +
            `Each clip is checked against Flow's own quote first and skipped if it costs more than its cap.` +
            (videos.length < args.scenes.length ? ` The ${args.scenes.length - videos.length} image(s) are free.` : "") +
            advice,
          "No scenes were queued and nothing was spent.",
          () => background(server, ctx, "flow_generate", 5000, followJobs(() => core.generate(args))),
        );
      },
    ),
  );

  server.registerTool(
    "flow_wait",
    {
      title: "Wait for Flow jobs",
      description:
        "Wait for queued jobs (default: all), or for the task_id of a call that answered still_working, then return their status, results and file paths. Comes back within about 40 s even when they are still running: call again until finished is true.",
      inputSchema: z.object(shapes.wait),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => reply(waitFor(args)),
  );

  server.registerTool(
    "flow_cancel",
    {
      title: "Cancel a queued Flow job",
      description: "Cancel a job that has not started yet. A running generation cannot be cancelled.",
      inputSchema: z.object(shapes.cancel),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) => reply(core.cancel(args)),
  );

  track(
    server.registerTool(
      "flow_retry",
      {
        title: "Retry failed Flow jobs",
        description: "Put failed jobs back in the queue with the same settings and file names (default: all failed jobs). Scenes already retry once on their own when Flow reports a failure. An image batch that finished with some images still failed (its job lists failed_scenes) is not run again whole: only those images are made again, saved under their own scene numbers.",
        inputSchema: z.object(shapes.retry),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async (args, ctx) => {
        // Only videos cost anything to redo; a batch of images (or no failed jobs at all) needs no approval.
        const queued = (await core.wait({ job_ids: args.job_ids, timeout_seconds: 5 }).catch(() => ({ jobs: [] }))) as { jobs?: { status: string; type?: string }[] };
        const videos = (queued.jobs ?? []).filter((job) => job.status === "failed" && job.type === "video").length;
        if (!videos) return background(server, ctx, "flow_retry", 3000, followJobs(() => core.retry(args)));
        return gated(
          server,
          ctx,
          `Retry ${videos} failed video job(s) in Flow? Each may spend credits again, up to its own cap (max_credits).`,
          "Nothing was re-queued.",
          () => background(server, ctx, "flow_retry", 5000, followJobs(() => core.retry(args))),
        );
      },
    ),
  );

  server.registerTool(
    "flow_assets",
    {
      title: "List project media",
      description: "List the images and videos in the open Flow project (title and kind). Titles can be used as 'asset:<title>' in flow_generate or with flow_download.",
      inputSchema: z.object(shapes.assets),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_assets", core.assets(args), ctx)),
  );

  track(
    server.registerTool(
      "flow_download",
      {
        title: "Download existing project media",
        description:
          "Download media that already exists in the Flow project, without regenerating it (no credits, including 1080p/2K upscales). Matches by the start of the title. `collection` fetches a whole Flow collection as ONE ZIP (originals, each under its own title): agent image batches put their images in a collection named <folder>-<job id> and download it that way.",
        inputSchema: z.object(shapes.download),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_download", 2000, () => core.download(args)),
    ),
  );

  track(
    server.registerTool(
      "flow_agent_images",
      {
        title: "Fast image batch via Flow's agent",
        description:
          "Hand up to 50 image scenes to Flow's own Agent mode, which renders them all in parallel (minutes for a whole batch instead of one paced job per scene) and enriches each prompt itself. Images only, 0 credits. Pass `references` (characters, places, objects, each with a short name) to attach them once in the agent's composer, the way its + button does, and `scene_references` to say which scenes use which, so a whole story stays on-model. Scenes the agent drops are asked for again, then made one by one with their references. The finished images are moved into one Flow collection (<folder>-<job id>) and downloaded as ONE ZIP of originals, not one by one; if that download stops, the job fails without making anything again and flow_download with `collection` fetches them. Less exact than flow_generate: the agent picks the wording, no techniques, and each image is matched back to its scene by its stored prompt. Returns a job id; use flow_wait.",
        inputSchema: z.object(shapes.agent),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_agent_images", 5000, followJobs(() => core.agent(args))),
    ),
  );

  track(
    server.registerTool(
      "flow_edit",
      {
        title: "Edit an existing video",
        description:
          "Video-to-video edit of a clip already in the Flow project (relight, change weather/background, remove or restyle objects) using Flow's edit view. To redo only PART of a clip with a price shown first, use flow_generate with reference_videos [{ video: 'asset:<title>', from, to, use: 'edit' }] instead. Ask for ONE change per edit and describe only that change: flow-mcp adds 'keep everything else exactly the same' itself, and a long prompt that re-describes the scene gets the scene redrawn. After about four edits stacked on one clip, faces and details drift: go back to an earlier version. Queued like a generation; use flow_wait for the file. Spends credits without a prior quote (about 20 for a 4 s clip): flow-mcp asks the user in an approval prompt where the app supports one; otherwise ask the user and pass acknowledge_cost: true.",
        inputSchema: z.object(shapes.edit),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) =>
        gated(
          server,
          ctx,
          `Edit the video "${args.asset}" in Flow ("${args.prompt}")? Flow shows no price for edits beforehand; a 4 s clip cost about 20 credits when measured.`,
          "Nothing was queued and nothing was spent.",
          () => background(server, ctx, "flow_edit", 5000, followJobs(() => core.edit(args))),
          { acknowledged: args.acknowledge_cost, ask: "flow_edit spends credits without a quote." },
        ),
    ),
  );

  track(
    server.registerTool(
      "flow_continue",
      {
        title: "Continue a clip, keeping a character attached",
        description:
          "Start a new clip from the last frame of one already in the project, for a continuous take across a cut. It saves the source clip's real final frame, animates it through Flow's agent mode, and downloads the result. mode 'exact' (default) gives an invisible join - the clip opens on the actual last frame - but attached characters are ignored, so the likeness must come from that frame; mode 'likeness' keeps a character or your avatar locked at the cost of an only-approximate opening frame. Flow cannot do both at once. Agent mode shows no credit quote beforehand: flow-mcp asks the user in an approval prompt where the app supports one; otherwise ask the user and pass acknowledge_cost: true. Queued like a generation; use flow_wait for the file.",
        inputSchema: z.object(shapes.continue_shot),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) =>
        gated(
          server,
          ctx,
          `Make a new clip continuing "${args.from_asset}" in Flow? Agent mode shows no price beforehand; expect roughly what a video of that length costs.`,
          "Nothing was generated and nothing was spent.",
          () => background(server, ctx, "flow_continue", 5000, followJobs(() => core.continue_shot(args))),
          { acknowledged: args.acknowledge_cost, ask: "flow_continue spends credits without a quote." },
        ),
    ),
  );

  server.registerTool(
    "flow_trash",
    {
      title: "Move an item to Flow's Trash",
      description:
        "Move one image, video or scene in the open Flow project to Flow's Trash, by its exact title from flow_assets. Recoverable: Flow keeps it in Trash with a Restore button. Never deletes permanently. Flow asks no confirmation of its own: flow-mcp asks the user in an approval prompt where the app supports one; otherwise confirm with the user before calling. Refuses if two items share the title.",
      inputSchema: z.object(shapes.trash),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args, ctx) =>
      gated(
        server,
        ctx,
        `Move "${args.name}" to Flow's Trash? It disappears from the project at once; Flow keeps it in Trash, where it can be restored.`,
        "Nothing was moved.",
        () => reply(patient("flow_trash", core.trash(args), ctx)),
      ),
  );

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
    "flow_new_project",
    {
      title: "Start a new Flow project",
      description: "Create a new, empty Google Flow project and open it in the Flow window, optionally with a name - for starting a film or ad from scratch. Free. Characters belong to a project, so make them again in the new one.",
      inputSchema: z.object(shapes.new_project),
      annotations: { openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_new_project", core.new_project(args), ctx)),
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

  server.registerTool(
    "flow_prompt_check",
    {
      title: "Check scenes before spending",
      description:
        "Free and instant, never touches Flow: shows the EXACT prompt flow_generate would send for each scene (with the no-subtitles, one-continuous-shot, spoken-words and character-lock clauses flow-mcp adds) and advice on what will likely go wrong: a spoken line too long or too short for the clip (about 2.8 words a second after the first), no sound described (Omni then adds generic music), four or more moving people, a device named to rule it out, a clear straw, a product flipped over, a turn while tracking, references with no stated job or skipped by frames, a cut inside a one-shot clip, non-Latin on-screen text. Run it on every paid batch and fix the advice first. Same input as flow_generate's scenes.",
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
    (args) => reply(core.techniques(args)),
  );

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

  track(
    server.registerTool(
      "flow_blocking",
      {
        title: "3D blocking rehearsal (previs)",
        description:
          "Free, local, no Flow: render a rough 3D rehearsal of a shot as an mp4 (three.js): grey stand-ins (person mannequin, car, box, sphere, wall...) moving along keyframed paths and a keyframed camera (position, look point, lens in mm, optional hand-held wobble). Feed it to flow_generate as reference_videos [{ video, use: 'blocking' }] with a prompt that describes the real look: the model then follows the camera path, framing and timing far more closely than from words alone, and the same rehearsal can be reused for other characters, places or styles. Returns the file and an 8-frame contact sheet to check first. Metres, y up, ground at y = 0.",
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
        "Free, local, no Flow: draw a numbered storyboard sheet (panels with shot size and camera move labels, red action arrows, blue camera arrows, a legend and notes) or, with ONE panel, a direction frame (arrows and circled notes drawn on a single still: 'turns to camera', 'hair moves'). Panel pictures are your own stills (free Nano Banana images or sketches). Returns the PNG and a prompt_clause: attach the PNG as a reference image (never as first_frame) and end the prompt with the clause; a multi-panel sheet also needs cuts: true.",
      inputSchema: z.object(shapes.storyboard),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) => reply(core.storyboard(args)),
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
  const wordSchema = z.object({ text: z.string(), start: z.number().min(0), end: z.number().min(0) });

  track(
    server.registerTool(
      "flow_qc",
      {
        title: "Quality-check a finished film",
        description:
          `Run the delivery checks on a video and get a verdict: PASS, WARN (look and decide) or FAIL (fix before delivering), each with a fix. Checks format (H.264/yuv420p, 48 kHz sound, faststart), the platform's frame, length and size limits, loudness (within 1 LU of the target) and true peak, black frames and black flashes, frozen frames at the joins between clips (read from flow_assemble's timeline), and long silences. Also writes a contact sheet and, for a platform, one with the strips its buttons cover tinted red, plus a short list of what only a person can judge. Local and free. Platforms: ${platformList}.`,
        inputSchema: z.object({
          video: z.string().min(1).describe("Absolute path of the video."),
          platform: z.enum(PLATFORM_IDS).optional().describe("Where it is going: checks that platform's frame, limits, loudness and safe zones."),
          target_lufs: z.number().min(-30).max(-9).optional().describe("Loudness target without a platform. Default -14."),
          joins: z.array(z.number().min(0)).optional().describe("Seconds where clips meet, if the film was not made by flow_assemble."),
          sheets: z.boolean().default(true).describe("Write the contact sheets."),
        }),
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
        inputSchema: z.object({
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
        }),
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
        inputSchema: z.object({
          video: z.string().min(1).describe("Absolute path of the clip."),
          look: z.enum(LOOK_IDS).default("none"),
          strength: z.number().min(0).max(1).default(0.7).describe("How much of the look, 0-1."),
          auto_correct: z.boolean().default(true).describe("Fix levels and casts first (ignored when match_to is given)."),
          match_to: z.string().optional().describe("Absolute path of a clip or still to match, e.g. the first clip of the film."),
          output_name: z.string().optional().describe("File name. Default: <clip>-graded.mp4 next to it."),
        }),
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
        inputSchema: z.object({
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
        }),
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
        inputSchema: z.object({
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
        }),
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
        inputSchema: z.object({
          music: z.string().min(1).describe("Absolute path of the music."),
          seconds: z.number().min(1).max(7200).optional().describe("Target length; or give video."),
          video: z.string().optional().describe("Take the length from this film."),
          ending: z.enum(["fade", "bar"]).default("fade"),
          fade_seconds: z.number().min(0.5).max(8).default(2.5),
          loop_from: z.number().min(0).optional().describe("Where a loop may start, seconds (snapped to a bar line)."),
          output_name: z.string().optional(),
          output_dir: z.string().optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args, ctx) => studio(ctx, "flow_music_fit", (signal, onStep) => musicFit({ ...args, signal, onStep })),
    ),
  );

  installTasks(server, taskTools);
  return server;
}

serveStdio(buildServer, { onerror: (err) => console.error(`flow-mcp: ${err.message}`) });
