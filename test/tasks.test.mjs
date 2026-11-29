// MCP Tasks regression tests. flow-mcp implements both task protocols on top of SDK internals (the SDK ships neither),
// so these pin the wire behaviour:
//   A. 2026-07-28 Tasks extension over raw JSON-RPC, every response checked against ext-tasks' own V2 schemas;
//   B. 2025-11-25 tasks through ext-tasks' official session client.
// Local renders only (flow_assemble, flow_grade on ffmpeg test clips): nothing touches Flow.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { NM, ROOT, hasFfmpeg, makeClip, rawServer, scratch, sleep } from "./helpers.mjs";

const ffmpeg = hasFfmpeg();
const s = scratch("tasks");
const v2 = await import(NM("@modelcontextprotocol/ext-tasks/dist/core/v2/index.js"));
const valid = (schema, value) => {
  const r = schema.safeParse(value);
  return r.success ? "" : JSON.stringify(r.error.issues.slice(0, 2));
};
let clips = [], long = "";
before(() => {
  if (!ffmpeg) return;
  clips = [makeClip(join(s.base, "clip-01.mp4")), makeClip(join(s.base, "clip-02.mp4"))];
  long = makeClip(join(s.base, "long.mp4"), { seconds: 40, size: "1920x1080", rate: 30 });
});

async function pollToEnd(srv, taskId, maxMs = 180_000) {
  const t0 = Date.now();
  for (;;) {
    const r = await srv.send("tasks/get", { taskId });
    if (r.error) return { error: r.error };
    assert.equal(valid(v2.GetTaskResultV2Schema, r.result), "", "tasks/get matches GetTaskResultV2Schema");
    if (["completed", "failed", "cancelled"].includes(r.result.status)) return r.result;
    if (Date.now() - t0 > maxMs) throw new Error(`task ${taskId} still ${r.result.status}`);
    await sleep(Math.min(r.result.pollIntervalMs ?? 1000, 1500));
  }
}

test("2026-07-28 Tasks extension", { skip: !ffmpeg && "ffmpeg not installed" }, async (t) => {
  const srv = rawServer(s.env, v2.TASKS_EXTENSION_ID_V2);
  let created;
  try {
    await t.test("discover declares the extension and no 2025 capability", async () => {
      const disc = (await srv.send("server/discover")).result;
      assert.ok(disc?.capabilities?.extensions?.[v2.TASKS_EXTENSION_ID_V2] !== undefined);
      assert.equal(disc?.capabilities?.tasks, undefined);
      const list = (await srv.send("tools/list")).result;
      assert.ok(!list.tools.some((x) => x.execution), "no 2025 `execution` field on the 2026 wire");
    });

    await t.test("a local render runs as a task and completes with a valid CallToolResult", async () => {
      created = (await srv.send("tools/call", { name: "flow_assemble", arguments: { project: "TaskTest", clips, output_name: "task-film" } })).result;
      assert.equal(created?.resultType, "task");
      assert.equal(valid(v2.CreateTaskResultV2Schema, created), "");
      const done = await pollToEnd(srv, created.taskId);
      assert.equal(done.status, "completed");
      assert.equal(valid(v2.CallToolResultV2Schema, done.result), "");
      assert.ok(existsSync(done.result.structuredContent.output) && statSync(done.result.structuredContent.output).size > 10000);
    });

    await t.test("without the extension the same call is a plain result, never a task", async () => {
      const plain = (await srv.send("tools/call", { name: "flow_assemble", arguments: { project: "TaskTest", clips, output_name: "plain-film" } }, false)).result;
      assert.notEqual(plain?.resultType, "task");
      assert.ok(Array.isArray(plain?.content) && plain?.structuredContent?.output);
    });

    await t.test("protocol errors and acks", async () => {
      assert.equal((await srv.send("tasks/get", { taskId: created.taskId }, false)).error?.code, -32021);
      assert.equal((await srv.send("tasks/get", { taskId: "00000000-0000-0000-0000-000000000000" })).error?.code, -32602);
      const upd = await srv.send("tasks/update", { taskId: created.taskId, inputResponses: { nothing: { action: "accept", content: {} } } });
      assert.equal(valid(v2.UpdateTaskResultV2Schema, upd.result), "");
      const cancelDone = await srv.send("tasks/cancel", { taskId: created.taskId });
      assert.equal(valid(v2.CancelTaskResultV2Schema, cancelDone.result), "");
      assert.equal((await srv.send("tasks/get", { taskId: created.taskId })).result.status, "completed", "a finished task stays completed");
    });

    await t.test("a tool error inside a task is completed + isError, never failed", async () => {
      const bad = (await srv.send("tools/call", { name: "flow_assemble", arguments: { project: "NoSuchFolder" } })).result;
      const end = await pollToEnd(srv, bad.taskId);
      assert.equal(end.status, "completed");
      assert.equal(end.result.isError, true);
    });

    await t.test("tasks/cancel stops a running render", async () => {
      const job = (await srv.send("tools/call", { name: "flow_grade", arguments: { video: long, look: "film", output_name: "cancel-me" } })).result;
      await sleep(1500);
      assert.ok(!(await srv.send("tasks/cancel", { taskId: job.taskId })).error);
      const end = await pollToEnd(srv, job.taskId);
      assert.equal(end.status, "cancelled");
    });
  } finally {
    await srv.kill();
  }

  await t.test("a restarted flow-mcp still answers a finished task", async () => {
    const srv2 = rawServer(s.env, v2.TASKS_EXTENSION_ID_V2);
    try {
      await srv2.send("server/discover");
      const again = await srv2.send("tasks/get", { taskId: created.taskId });
      assert.equal(again.result?.status, "completed");
      assert.equal(valid(v2.GetTaskResultV2Schema, again.result), "");
    } finally {
      await srv2.kill();
    }
  });

  await t.test("a task orphaned by a dead process reads failed with a reason", async () => {
    const srv3 = rawServer(s.env, v2.TASKS_EXTENSION_ID_V2);
    const orphan = (await srv3.send("tools/call", { name: "flow_grade", arguments: { video: long, look: "warm", output_name: "orphan" } })).result;
    await sleep(1500);
    await srv3.kill();
    const srv4 = rawServer(s.env, v2.TASKS_EXTENSION_ID_V2);
    try {
      await srv4.send("server/discover");
      const ghost = await srv4.send("tasks/get", { taskId: orphan.taskId });
      assert.equal(ghost.result?.status, "failed");
      assert.match(ghost.result?.error?.message ?? "", /stopped while/);
    } finally {
      await srv4.kill();
    }
  });
});

test("2025-11-25 tasks through the ext-tasks session client", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const { Client } = await import(NM("@modelcontextprotocol/client/dist/index.mjs"));
  const { StdioClientTransport } = await import(NM("@modelcontextprotocol/client/dist/stdio.mjs"));
  const { createTaskSessionFromClient, resultFromTaskOutcome } = await import(NM("@modelcontextprotocol/ext-tasks/dist/client/index.js"));
  const { ListTasksResultV1Schema } = await import(NM("@modelcontextprotocol/ext-tasks/dist/core/v1/index.js"));
  const client = new Client({ name: "flow-mcp-test-v1", version: "0" }, { capabilities: { tasks: { requests: { tools: { call: {} } } } } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env: s.env, cwd: ROOT, stderr: "ignore" }));
  const session = createTaskSessionFromClient(client, { endpointId: "flow-mcp-test" });
  try {
    const caps = client.getServerCapabilities();
    assert.ok(caps?.tasks?.requests?.tools?.call !== undefined && caps?.tasks?.cancel !== undefined, "initialize declares 2025 tasks");
    const tool = (await client.listTools()).tools.find((x) => x.name === "flow_assemble");
    assert.equal(tool?.execution?.taskSupport, "optional");
    const execution = await session.callTool("flow_assemble", { project: "TaskTestV1", clips, output_name: "v1-film" }, { task: { preference: "prefer" } });
    assert.equal(execution.kind, "task");
    const { outcome } = await execution.settle();
    const result = resultFromTaskOutcome(outcome);
    assert.ok(result?.structuredContent?.output && existsSync(result.structuredContent.output));
    const listed = await client.request({ method: "tasks/list", params: {} }, ListTasksResultV1Schema);
    assert.ok(listed.tasks.length >= 1 && listed.tasks.every((x) => x.taskId && x.status));
  } finally {
    await session.close();
    await client.close();
  }
});
