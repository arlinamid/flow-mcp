// Run after npm run build. All inputs, renders and task records live in a fresh temp folder.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client, CLIENT_INFO_META_KEY, CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";

const root = mkdtempSync(join(tmpdir(), "flow-studio-tasks-"));
const video = join(root, "fixture.mp4");
const longVideo = join(root, "long.mp4");
const encode = (...args) => execFileSync(process.env.FLOW_MCP_FFMPEG ?? "ffmpeg",
  ["-v", "error", "-nostdin", ...args], { windowsHide: true });

async function checkTasks(mode) {
  const legacy = mode === "legacy";
  const client = new Client({ name: "studio-check", version: "1" }, {
    capabilities: { tasks: { requests: { tools: { call: {} } } }, extensions: { "io.modelcontextprotocol/tasks": {} } },
    versionNegotiation: { mode },
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"],
    env: { ...process.env, FLOW_MCP_HOME: join(root, mode) } });
  // The base client's decoder rejects extension result types. Exercise the extension's wire
  // format directly, using the same stdio transport. Requests here are strictly sequential.
  let sequence = 0;
  async function request(method, params) {
    if (legacy) return client.request({ method, params }, z.looseObject({}));
    const id = ++sequence;
    const answer = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(method + " timed out")), 30_000);
      transport.onmessage = message => {
        if (message.id !== id) return;
        clearTimeout(timeout);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      };
    });
    await transport.send({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28", [CLIENT_INFO_META_KEY]: { name: "studio-check", version: "1" },
      [CLIENT_CAPABILITIES_META_KEY]: { extensions: { "io.modelcontextprotocol/tasks": {} } },
    } } });
    return answer;
  }
  async function start(name, args) {
    const result = await request("tools/call", { name, arguments: args, ...(legacy ? { task: {} } : {}) });
    if (!legacy) assert.equal(result.resultType, "task");
    const task = legacy ? result.task : result;
    assert.ok(task?.taskId, JSON.stringify(result));
    return task.taskId;
  }
  async function poll(taskId, until) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const task = await request("tasks/get", { taskId });
      if (until(task)) return task;
      assert.equal(task.status, "working", JSON.stringify(task));
      await delay(50);
    }
    assert.fail("Task timed out: " + taskId);
  }
  async function run(name, args) {
    const taskId = await start(name, args);
    const task = await poll(taskId, t => t.status === "completed");
    const result = legacy ? await request("tasks/result", { taskId }) : task.result;
    assert.ok(!result.isError, JSON.stringify(result.structuredContent));
    console.log(mode, name);
    return result.structuredContent;
  }
  try {
    if (legacy) await client.connect(transport);
    else {
      await transport.start();
      await request("server/discover", {});
    }
    const qc = await run("flow_qc", { video, platform: "shorts" });
    assert.equal(qc.verdict, "FAIL"); // fixture intentionally has the wrong frame
    assert.ok(statSync(qc.safe_zone_sheet).size);
    const delivery = await run("flow_deliver", { video, platforms: ["x"] });
    const [file] = delivery.outputs;
    assert.deepEqual([file.width, file.height], [1280, 720]);
    assert.ok(statSync(file.file).size);
    const grade = await run("flow_grade", { video, look: "warm" });
    assert.ok(statSync(grade.output).size);
    const cut = await run("flow_autocut", { video, remove: ["fillers"], words: [{ text: "um", start: 1, end: 1.5 }] });
    assert.ok(cut.after < cut.before && statSync(cut.output).size);
    const broll = await run("flow_broll", { video, broll: [{ clip: video, at: 1.5, seconds: 1 }] });
    assert.equal(broll.placed.length, 1);
    assert.ok(statSync(broll.output).size);
    const music = await run("flow_music_fit", { music: longVideo, seconds: 3 });
    assert.equal(music.seconds, 3);
    assert.ok(statSync(music.output).size);

    const previous = readFileSync(grade.output);
    const taskId = await start("flow_grade", { video: longVideo, look: "warm", output_name: "fixture-graded" });
    await poll(taskId, t => t.status === "working" && /^rendering \d+%$/.test(t.statusMessage));
    await request("tasks/cancel", { taskId });
    await poll(taskId, t => t.status === "cancelled");
    assert.deepEqual(readFileSync(grade.output), previous);
    console.log(mode, "cancelled active render");
  } finally {
    if (legacy) await client.close();
    else await transport.close();
  }
}

try {
  encode("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=48000", "-t", "5", "-c:v", "libx264", "-c:a", "aac", video);
  encode("-stream_loop", "15", "-i", video, "-c", "copy", longVideo);
  for (const mode of ["legacy", "2026-07-28"]) await checkTasks(mode);
} finally {
  rmSync(root, { recursive: true, force: true });
}
