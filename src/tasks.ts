// MCP Tasks for long tool calls - generations that take minutes, renders, transcriptions, studio work.
//
// One task store serves both task protocols an app may speak:
// - the Tasks extension of protocol 2026-07-28 (`io.modelcontextprotocol/tasks`, SEP-2663): the client declares the
//   extension in each request's _meta capabilities, the server answers tools/call with a CreateTaskResult
//   (resultType "task"), and the client polls tasks/get, answers input with tasks/update, stops with tasks/cancel;
// - the task augmentation of protocol 2025-11-25: the client declares `capabilities.tasks` at initialize and sends
//   `task: {ttl}` on tools/call for a tool whose `execution.taskSupport` allows it; the server answers
//   `{ task }` and serves tasks/get, tasks/result, tasks/list and tasks/cancel.
// A client that speaks neither never sees a task: the tool answers as it always did (in under a minute, with a
// still_working + flow_wait fallback for slow calls).
//
// SDK 2.4 implements neither protocol (typescript-sdk#2189), but lets a server register the methods and pass a task
// result through tools/call; both were checked on the wire. The 2025-11-25 `task` request parameter is not handed to
// tool callbacks, so a thin wrapper around the SDK's tools/call handler carries it in AsyncLocalStorage (the official
// ext-tasks package uses the same handler map on the client side). If a future SDK hides that map, 2025-11-25 tasks
// switch off with a warning and everything else keeps working.
//
// Task records are written to <FLOW_MCP_HOME>/tasks/<id>.json, so a task outlives the connection that started it, a
// sibling flow-mcp process can answer for it, and a task whose process died reads "failed" with a plain explanation
// instead of vanishing (an empty answer is how a shot once got paid for twice).

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { HOME_DIR } from "./chrome.js";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const TASK_DIR = join(HOME_DIR, "tasks");
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const KEEP_FILES = 300;

type Status = "working" | "input_required" | "completed" | "failed" | "cancelled";
/** "extension" = 2026-07-28 Tasks extension; "legacy" = 2025-11-25 task augmentation. */
export type TaskFlavor = "extension" | "legacy";
type RpcError = { code: number; message: string; data?: unknown };

interface TaskRecord {
  taskId: string;
  tool: string;
  flavor: TaskFlavor;
  status: Status;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
  result?: CallToolResult;
  error?: RpcError;
  /** pid of the flow-mcp process running it; a dead owner means the task can never finish. */
  owner: number;
}

/** What a long-running tool gets while it runs as a task. */
export interface TaskControl {
  readonly taskId: string;
  /** Aborted when the client sends tasks/cancel. */
  readonly signal: AbortSignal;
  /** Short progress line, shown to the client as the task's statusMessage. */
  progress(message: string): void;
  /** Runs on tasks/cancel, e.g. to cancel queued Flow jobs. Cancellation is cooperative. */
  onCancel(fn: () => void | Promise<void>): void;
}

/** Throw from a task when it stopped because it was cancelled. */
export class TaskCancelled extends Error {
  constructor(message = "Cancelled.") {
    super(message);
    this.name = "TaskCancelled";
  }
}

interface Live {
  record: TaskRecord;
  controller: AbortController;
  cancelHooks: (() => void | Promise<void>)[];
  settled: Promise<void>;
  lastWrite: number;
}

const live = new Map<string, Live>();
const now = () => new Date().toISOString();

// ---- persistence -------------------------------------------------------------------------------------------------

const fileOf = (taskId: string) => join(TASK_DIR, `${taskId}.json`);
const validId = (taskId: string) => /^[0-9a-f-]{36}$/.test(taskId);

function persist(record: TaskRecord): void {
  try {
    mkdirSync(TASK_DIR, { recursive: true });
    const tmp = `${fileOf(record.taskId)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record));
    renameSync(tmp, fileOf(record.taskId));
  } catch (err) {
    // A full disk must not break the tool call itself; the task still lives in memory.
    console.error(`flow-mcp: could not save task ${record.taskId}: ${(err as Error).message}`);
  }
}

const expired = (r: TaskRecord) => r.ttlMs !== null && Date.parse(r.createdAt) + r.ttlMs < Date.now();

function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A task by id, from this process or from disk; undefined when unknown or purged. */
function lookup(taskId: string): TaskRecord | undefined {
  const mine = live.get(taskId)?.record;
  if (mine) return mine;
  if (!validId(taskId) || !existsSync(fileOf(taskId))) return undefined;
  let record: TaskRecord;
  try {
    record = JSON.parse(readFileSync(fileOf(taskId), "utf8")) as TaskRecord;
  } catch {
    return undefined;
  }
  if (!terminal(record.status) && !alive(record.owner)) {
    // Its process is gone, so it will never finish. Say so instead of reporting "working" for ever.
    record.status = "failed";
    record.statusMessage = `flow-mcp stopped while ${record.tool} was running, so this task cannot finish.`;
    record.error = {
      code: ProtocolErrorCode.InternalError,
      message: `${record.statusMessage} The work may still have happened: check Flow (flow_assets) and the films folder before running it again.`,
    };
    record.lastUpdatedAt = now();
    persist(record);
  }
  return record;
}

/** Drops expired task files and keeps the folder to a few hundred entries. Best effort, once per process. */
function prune(): void {
  try {
    if (!existsSync(TASK_DIR)) return;
    const files = readdirSync(TASK_DIR).filter((f) => f.endsWith(".json"));
    const records: { file: string; created: number; gone: boolean }[] = [];
    for (const f of files) {
      try {
        const r = JSON.parse(readFileSync(join(TASK_DIR, f), "utf8")) as TaskRecord;
        records.push({ file: f, created: Date.parse(r.createdAt), gone: expired(r) && (terminal(r.status) || !alive(r.owner)) });
      } catch {
        records.push({ file: f, created: 0, gone: true });
      }
    }
    records.sort((a, b) => b.created - a.created);
    records.forEach((r, i) => {
      if (r.gone || i >= KEEP_FILES) rmSync(join(TASK_DIR, r.file), { force: true });
    });
    for (const f of readdirSync(TASK_DIR)) if (f.endsWith(".tmp")) rmSync(join(TASK_DIR, f), { force: true });
  } catch {
    // Housekeeping only.
  }
}
prune();

const terminal = (s: Status) => s === "completed" || s === "failed" || s === "cancelled";

// ---- running a task ------------------------------------------------------------------------------------------------

export interface TaskOptions {
  /** How often the client should poll. Flow generations: a few seconds; local renders: about one. */
  pollIntervalMs: number;
  ttlMs?: number | null;
  /** First status line. */
  message?: string;
}

/**
 * Creates the task (durably, before returning, as both specs require) and runs `run` in the background.
 * `run` resolving = completed (also for an isError tool result); throwing TaskCancelled = cancelled;
 * throwing a ProtocolError = failed with that JSON-RPC error; any other throw = completed with an isError result,
 * which is what the same tool would have answered without a task.
 */
export function startTask(tool: string, flavor: TaskFlavor, options: TaskOptions, run: (control: TaskControl) => Promise<CallToolResult>): TaskRecord {
  const stamp = now();
  const record: TaskRecord = {
    taskId: randomUUID(),
    tool,
    flavor,
    status: "working",
    statusMessage: options.message ?? `${tool} is running.`,
    createdAt: stamp,
    lastUpdatedAt: stamp,
    ttlMs: options.ttlMs === undefined ? DEFAULT_TTL_MS : options.ttlMs,
    pollIntervalMs: options.pollIntervalMs,
    owner: process.pid,
  };
  persist(record);
  const entry: Live = { record, controller: new AbortController(), cancelHooks: [], settled: Promise.resolve(), lastWrite: Date.now() };
  live.set(record.taskId, entry);

  const finish = (patch: Partial<TaskRecord>) => {
    Object.assign(record, patch, { lastUpdatedAt: now() });
    persist(record);
  };
  const control: TaskControl = {
    taskId: record.taskId,
    signal: entry.controller.signal,
    progress(message) {
      if (terminal(record.status) || !message || message === record.statusMessage) return;
      record.statusMessage = message.slice(0, 500);
      record.lastUpdatedAt = now();
      // Progress changes often; the file only needs to be roughly current.
      if (Date.now() - entry.lastWrite > 2000) {
        entry.lastWrite = Date.now();
        persist(record);
      }
    },
    onCancel(fn) {
      entry.cancelHooks.push(fn);
    },
  };

  entry.settled = (async () => {
    try {
      const result = await run(control);
      finish({ status: "completed", result, statusMessage: result.isError ? `${tool} finished with an error.` : `${tool} finished.` });
    } catch (err) {
      if (err instanceof TaskCancelled || (entry.controller.signal.aborted && (err as Error)?.name === "AbortError")) {
        finish({ status: "cancelled", statusMessage: (err as Error).message || "Cancelled." });
      } else if (err instanceof ProtocolError) {
        finish({ status: "failed", error: { code: err.code, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) }, statusMessage: err.message });
      } else {
        const message = err instanceof Error ? err.message : String(err);
        finish({ status: "completed", result: { content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }], structuredContent: { error: message }, isError: true }, statusMessage: message });
      }
    } finally {
      // Keep the record for tasks/get, drop the run state.
      setTimeout(() => live.delete(record.taskId), 10 * 60 * 1000).unref();
    }
  })();
  return record;
}

async function cancelTask(taskId: string): Promise<TaskRecord> {
  const entry = live.get(taskId);
  const record = entry?.record ?? lookup(taskId);
  if (!record) throw notFound();
  if (!entry || terminal(record.status) || entry.controller.signal.aborted) return record;
  record.statusMessage = "Cancelling...";
  record.lastUpdatedAt = now();
  entry.controller.abort();
  for (const hook of entry.cancelHooks) await Promise.resolve(hook()).catch(() => {});
  persist(record);
  return record;
}

const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

function known(taskId: string): TaskRecord {
  const record = lookup(taskId);
  if (!record) throw notFound();
  if (expired(record) && terminal(record.status)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task has expired");
  return record;
}

/** Live tasks of this process, for flow_status. */
export function activeTasks(): { task_id: string; tool: string; status: Status; message?: string; started: string }[] {
  return [...live.values()]
    .map((e) => e.record)
    .filter((r) => !terminal(r.status))
    .map((r) => ({ task_id: r.taskId, tool: r.tool, status: r.status, message: r.statusMessage, started: r.createdAt }));
}

// ---- wire shapes ---------------------------------------------------------------------------------------------------

function extensionTask(r: TaskRecord, withPayload: boolean): Record<string, unknown> {
  return {
    taskId: r.taskId,
    status: r.status,
    ...(r.statusMessage ? { statusMessage: r.statusMessage } : {}),
    createdAt: r.createdAt,
    lastUpdatedAt: r.lastUpdatedAt,
    ttlMs: r.ttlMs,
    pollIntervalMs: r.pollIntervalMs,
    // In 2026-07-28 every result names its kind; the stored result is the plain tool answer.
    ...(withPayload && r.status === "completed" && r.result ? { result: { resultType: "complete", ...r.result } } : {}),
    ...(withPayload && r.status === "failed" && r.error ? { error: r.error } : {}),
  };
}

function legacyTask(r: TaskRecord): Record<string, unknown> {
  return {
    taskId: r.taskId,
    status: r.status,
    ...(r.statusMessage ? { statusMessage: r.statusMessage } : {}),
    createdAt: r.createdAt,
    lastUpdatedAt: r.lastUpdatedAt,
    ttl: r.ttlMs,
    pollInterval: r.pollIntervalMs,
  };
}

/** The tools/call answer that hands the client its task. */
export function taskCreatedResult(r: TaskRecord): CallToolResult {
  // A short text too: the SDK's 2025 encoder will not let a task body default into an empty tools/call success, and
  // a client that only shows content still learns what happened.
  const content = [{ type: "text", text: `${r.tool} is running as task ${r.taskId}; poll tasks/get for its result.` }];
  const body = r.flavor === "extension" ? { resultType: "task", ...extensionTask(r, false), content } : { task: legacyTask(r), content };
  return body as unknown as CallToolResult;
}

// ---- negotiation ---------------------------------------------------------------------------------------------------

const taskParam = new AsyncLocalStorage<{ task?: unknown }>();
let legacyHook = false;

type Caps = { extensions?: Record<string, unknown>; tasks?: { requests?: { tools?: { call?: unknown } } } } | undefined;

const requestCaps = (ctx: ServerContext): Caps | null => {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return envelope ? ((envelope[CLIENT_CAPABILITIES_META_KEY] as Caps) ?? {}) : null;
};

/**
 * Whether this tools/call may be answered with a task, and in which protocol. Never a task for a client that did not
 * ask for one: the 2026 extension needs the extension in this request's capabilities; 2025-11-25 needs the client's
 * tasks capability and a `task` parameter on this very call.
 */
export function taskFlavor(server: McpServer, ctx: ServerContext): TaskFlavor | null {
  const perRequest = requestCaps(ctx);
  if (perRequest) return perRequest.extensions?.[TASKS_EXTENSION] !== undefined ? "extension" : null;
  if (!legacyHook) return null;
  const caps = server.server.getClientCapabilities() as Caps;
  const store = taskParam.getStore();
  return store?.task !== undefined && caps?.tasks?.requests?.tools?.call !== undefined ? "legacy" : null;
}

function requireTaskCapability(server: McpServer, ctx: ServerContext, flavor: TaskFlavor): void {
  const perRequest = requestCaps(ctx);
  const ok = perRequest ? perRequest.extensions?.[TASKS_EXTENSION] !== undefined : flavor === "legacy" && (server.server.getClientCapabilities() as Caps)?.tasks !== undefined;
  if (!ok) {
    throw new MissingRequiredClientCapabilityError(
      { requiredCapabilities: flavor === "extension" ? { extensions: { [TASKS_EXTENSION]: {} } } : ({ tasks: {} } as Record<string, unknown>) },
      "Missing required client capability",
    );
  }
}

const TaskIdParams = z.object({ taskId: z.string().min(1) }).passthrough();
const UpdateParams = z.object({ taskId: z.string().min(1), inputResponses: z.record(z.string(), z.unknown()).optional() }).passthrough();
const ListParams = z.object({ cursor: z.string().optional() }).passthrough();
const AnyResult = z.object({}).passthrough();

/**
 * Wires tasks into a server: capabilities, the tasks/* methods, task-capable tools marked for 2025-11-25 clients, and
 * the tools/call wrapper that carries the 2025-11-25 `task` parameter. Call after every tool is registered, before
 * the server is connected.
 */
export function installTasks(server: McpServer, taskTools: { execution?: unknown }[]): void {
  server.server.registerCapabilities({
    extensions: { [TASKS_EXTENSION]: {} },
    // 2025-11-25 vocabulary; the 2026-07-28 encoder drops it from server/discover.
    tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
  } as Record<string, unknown>);
  for (const tool of taskTools) tool.execution = { taskSupport: "optional" };

  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, (request: { params?: { task?: unknown } }, ctx: unknown) => unknown> })._requestHandlers;
  const inner = handlers?.get("tools/call");
  if (handlers instanceof Map && inner) {
    handlers.set("tools/call", (request, ctx) => taskParam.run({ task: request.params?.task }, () => inner(request, ctx)));
    legacyHook = true;
  } else if (!legacyHook) {
    console.error("flow-mcp: this SDK hides its tools/call handler, so 2025-11-25 task calls are answered without tasks.");
  }

  const register = (method: string, params: z.ZodTypeAny, handler: (params: Record<string, unknown>, ctx: ServerContext) => Promise<Record<string, unknown>>) => {
    try {
      server.server.setRequestHandler(method, { params, result: AnyResult }, handler as never);
    } catch (err) {
      console.error(`flow-mcp: ${method} not served: ${(err as Error).message}`);
    }
  };
  const modern = (ctx: ServerContext) => requestCaps(ctx) !== null;

  register("tasks/get", TaskIdParams, async (params, ctx) => {
    const record = known(String(params.taskId));
    requireTaskCapability(server, ctx, record.flavor);
    return modern(ctx) || record.flavor === "extension" ? { resultType: "complete", ...extensionTask(record, true) } : legacyTask(record);
  });

  register("tasks/update", UpdateParams, async (params, ctx) => {
    requireTaskCapability(server, ctx, "extension");
    known(String(params.taskId));
    // No flow-mcp task asks for input mid-run (approvals happen before a task is created), so there is never an
    // outstanding request: the spec says to ignore responses for keys that are not outstanding, and acknowledge.
    return { resultType: "complete" };
  });

  register("tasks/cancel", TaskIdParams, async (params, ctx) => {
    const record = known(String(params.taskId));
    requireTaskCapability(server, ctx, record.flavor);
    const after = await cancelTask(record.taskId);
    return modern(ctx) || after.flavor === "extension" ? { resultType: "complete" } : legacyTask(after);
  });

  // 2025-11-25 only: the result of a finished task (waits for it), and the list of tasks.
  register("tasks/result", TaskIdParams, async (params, ctx) => {
    const record = known(String(params.taskId));
    requireTaskCapability(server, ctx, "legacy");
    await live.get(record.taskId)?.settled;
    const done = lookup(record.taskId) ?? record;
    if (done.status === "completed" && done.result) return done.result as unknown as Record<string, unknown>;
    if (done.status === "failed" && done.error) throw new ProtocolError(done.error.code, done.error.message, done.error.data);
    if (done.status === "cancelled") throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "The task was cancelled, so it has no result.");
    throw new ProtocolError(ProtocolErrorCode.InternalError, `The task is ${done.status} and has no result yet.`);
  });

  register("tasks/list", ListParams, async (_params, ctx) => {
    requireTaskCapability(server, ctx, "legacy");
    const records = new Map<string, TaskRecord>();
    if (existsSync(TASK_DIR)) {
      for (const f of readdirSync(TASK_DIR)) {
        if (!f.endsWith(".json")) continue;
        const r = lookup(f.slice(0, -5));
        if (r && r.flavor === "legacy" && !(expired(r) && terminal(r.status))) records.set(r.taskId, r);
      }
    }
    for (const e of live.values()) if (e.record.flavor === "legacy") records.set(e.record.taskId, e.record);
    const tasks = [...records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
    return { tasks: tasks.map(legacyTask) };
  });
}
