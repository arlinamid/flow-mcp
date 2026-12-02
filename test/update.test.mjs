// The background Flow driver (dist/owner.js) and flow_update. An app's MCP process starts the owner when the port is
// free, a reload hands the port to a fresh owner from the build on disk, and a crashed owner is replaced on the next
// call. No Flow, no Chrome, no git pull: only tools that never touch Flow, and update's read-only check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mcpClient, scratch } from "./helpers.mjs";

const health = (port) =>
  fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json(), () => null);

async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const kill = (pid) => {
  try {
    process.kill(pid);
  } catch {}
};

test("background owner: started by the first app process, reloaded by flow_update, replaced after a crash", async () => {
  const s = scratch("daemon");
  const env = { ...s.env, FLOW_MCP_DAEMON: "1", FLOW_MCP_DAEMON_IDLE_MS: "20000", FLOW_MCP_OWNER_CHECK_MS: "0" };
  const mcp = await mcpClient(env);
  const owners = [];
  try {
    const first = await health(s.port);
    assert.equal(first?.kind, "daemon", "a background owner drives Flow, not the app's process");
    assert.ok(first.built, "health says which build it runs");
    owners.push(first.pid);
    assert.equal((await mcp.call("flow_techniques", {})).isError, false);

    // The read-only check knows about the owner and the build, and changes nothing.
    const check = await mcp.call("flow_update", { action: "check" });
    assert.equal(check.isError, false, check.error);
    assert.equal(check.owner?.pid, first.pid);
    assert.equal(check.owner.stale, false);
    assert.ok(Array.isArray(check.advice) && check.advice.length);

    // Reload: a fresh owner takes the port and the old one exits.
    const r = await mcp.call("flow_update", { action: "reload" });
    assert.equal(r.isError, false, r.error);
    assert.equal(r.reloaded, true);
    assert.equal(r.from.pid, first.pid);
    assert.notEqual(r.to.pid, first.pid);
    owners.push(r.to.pid);
    assert.equal((await health(s.port)).pid, r.to.pid);
    await until("the old owner to exit", () => !alive(first.pid), 10_000);
    assert.equal((await mcp.call("flow_techniques", {})).isError, false, "calls go to the new owner");

    // A crashed owner: the next call starts another one.
    kill(r.to.pid);
    await until("the port to free", async () => (await health(s.port)) === null, 10_000);
    assert.equal((await mcp.call("flow_techniques", {})).isError, false);
    const third = await health(s.port);
    assert.equal(third?.kind, "daemon");
    assert.ok(!owners.includes(third.pid));
    owners.push(third.pid);
  } finally {
    await mcp.close();
    for (const pid of owners) kill(pid);
  }
});

test("flow_update apply in an app without approval prompts needs acknowledge", async () => {
  const s = scratch("update-gate");
  const mcp = await mcpClient(s.env);
  try {
    const r = await mcp.call("flow_update", { action: "apply" });
    assert.equal(r.isError, true);
    assert.match(r.error, /acknowledge: true/);
  } finally {
    await mcp.close();
  }
});
