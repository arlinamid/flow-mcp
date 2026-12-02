// Helpers every tool module uses: how an answer goes out, slow calls, MCP tasks, and approvals.
import { randomUUID } from "node:crypto";
import { CLIENT_CAPABILITIES_META_KEY, McpServer, inputRequired, type CallToolResult, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import type { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { TaskCancelled, startTask, taskCreatedResult, taskFlavor, type TaskControl } from "../tasks.js";
import type { Core } from "../core.js";

/**
 * What a tool module needs, besides the connection's server, to register its tools: each module exports
 * `register(server, context)`.
 */
export type ToolContext = {
  core: Core;
  /** The Studio panel's tokenised link, or undefined when this process serves no panel. */
  studio: string | undefined;
  /** The skills catalog loaded once at startup (undefined when none could be loaded), and its folder. */
  skills: Awaited<ReturnType<typeof loadSkills>> | undefined;
  skillsDir: string;
  /** Marks a registered tool as able to run as an MCP task (handed to installTasks). */
  track: <T extends { execution?: unknown }>(tool: T) => T;
};

/** The task tools of one server: `track` collects them, installTasks receives `tools`. */
export function taskTracker(): { tools: { execution?: unknown }[]; track: ToolContext["track"] } {
  const tools: { execution?: unknown }[] = [];
  const track = <T extends { execution?: unknown }>(tool: T): T => (tools.push(tool), tool);
  return { tools, track };
}

// Every answer goes out twice, as the 2025-06-18+ spec asks: as JSON text for models and older clients, and as
// structuredContent for clients that read it. structuredContent must be an object, so a list comes back as { items }.
export const reply = async (work: Promise<unknown>, extra: object = {}): Promise<CallToolResult> => {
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
/** Slow calls that answered still_working, by task id. Module-level, so they outlive a connection. */
export const tasks = new Map<string, Task>();

export const patient = async (tool: string, work: Promise<unknown>, ctx?: ServerContext): Promise<unknown> => {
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
export async function waitFor(core: Core, { job_ids, timeout_seconds }: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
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
export async function settleJobs(core: Core, queued: unknown, task: TaskControl): Promise<unknown> {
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

export function background(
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
export const followJobs = (core: Core, start: () => Promise<unknown>) => async (task?: TaskControl) => {
  const result = await start();
  return task ? settleJobs(core, result, task) : result;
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
export async function gated(
  server: McpServer,
  ctx: ServerContext,
  message: string,
  onDecline: string,
  work: () => Promise<CallToolResult>,
  needsFlag?: { acknowledged: boolean | undefined; ask: string; flag?: string },
): Promise<CallToolResult | InputRequiredResult> {
  const verdict = approval(server, ctx, "approve", message);
  if (verdict === "declined") return declined(onDecline);
  if (typeof verdict === "object") return verdict;
  if (verdict === "unsupported" && needsFlag && needsFlag.acknowledged !== true) {
    return reply(Promise.reject(new Error(`${needsFlag.ask} This app shows no approval prompts, so ask the user first and call again with ${needsFlag.flag ?? "acknowledge_cost"}: true.`)));
  }
  return work();
}
