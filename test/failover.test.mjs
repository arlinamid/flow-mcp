// Several apps share one flow-mcp owner (port + Flow tab + queue). When the owner stops, a client must take the port
// over by itself: on its next call, or from the background check when nobody is calling. Exactly one process may win,
// and a lost job must be reported as unknown, never as finished. No Flow, no Chrome: only tools that never touch it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DIST, ROOT, mcpClient, scratch } from "./helpers.mjs";

const OWNER = `const {LocalCore} = await import(${JSON.stringify(DIST("core.js"))}); const {startServer} = await import(${JSON.stringify(DIST("server.js"))}); if (await startServer(new LocalCore()) !== "owner") process.exit(1);`;

const health = (port) =>
  fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json(), () => null);

async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function startOwner(env, port) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", OWNER], { cwd: ROOT, env, stdio: "ignore" });
  const h = await until("the owner", async () => {
    const h = await health(port);
    return h?.pid === child.pid ? h : null;
  });
  return { child, pid: h.pid };
}

async function stop(child) {
  // A killed child gets a signalCode, not an exitCode.
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill();
  await gone;
}

test("a client takes the port on its next call when the owner stops, and forgets no answer", async () => {
  const s = scratch("failover-call");
  const env = { ...s.env, FLOW_MCP_OWNER_CHECK_MS: "0" };
  const owner = await startOwner(env, s.port);
  const mcp = await mcpClient(env);
  try {
    const before = await mcp.call("flow_techniques", {});
    assert.equal(before.isError, false);
    assert.equal((await health(s.port)).pid, owner.pid, "the client forwarded, it did not take the port");

    await stop(owner.child);
    const after = await mcp.call("flow_techniques", {});
    assert.equal(after.isError, false, "the call after the owner stopped still works");
    const h = await health(s.port);
    assert.equal(h?.name, "flow-mcp");
    assert.notEqual(h.pid, owner.pid, "a new process owns the port");

    // A job queued by the old owner is unknown here: reported as such, with a pointer to Flow's grid.
    const w = await mcp.call("flow_wait", { job_ids: ["job-from-the-old-owner"], timeout_seconds: 5 });
    assert.equal(w.isError, false);
    assert.equal(w.jobs[0].status, "unknown");
    assert.match(w.jobs[0].note, /flow_assets/);
  } finally {
    await mcp.close();
    await stop(owner.child);
  }
});

test("with nobody calling, exactly one of two clients takes the port and the other forwards to it", async () => {
  const s = scratch("failover-idle");
  const env = { ...s.env, FLOW_MCP_OWNER_CHECK_MS: "300" };
  const owner = await startOwner(env, s.port);
  const a = await mcpClient(env);
  const b = await mcpClient(env);
  try {
    await stop(owner.child);
    const h = await until("a new owner", async () => {
      const h = await health(s.port);
      return h && h.pid !== owner.pid ? h : null;
    });
    // Give the loser time to try too: the owner must not change hands again.
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await health(s.port)).pid, h.pid, "the port stayed with the first process that took it");

    for (const c of [a, b]) {
      const r = await c.call("flow_techniques", {});
      assert.equal(r.isError, false);
    }
    assert.equal((await health(s.port)).pid, h.pid);
  } finally {
    await a.close();
    await b.close();
    await stop(owner.child);
  }
});

test("with the background owner on, two idle clients replace a stopped owner with ONE background owner", async () => {
  const s = scratch("failover-daemon");
  const env = { ...s.env, FLOW_MCP_DAEMON: "1", FLOW_MCP_DAEMON_IDLE_MS: "15000", FLOW_MCP_OWNER_CHECK_MS: "300" };
  const owner = await startOwner(env, s.port);
  const a = await mcpClient(env);
  const b = await mcpClient(env);
  let next;
  try {
    await stop(owner.child);
    next = await until("a background owner", async () => {
      const h = await health(s.port);
      return h && h.pid !== owner.pid ? h : null;
    });
    assert.equal(next.kind, "daemon");
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal((await health(s.port)).pid, next.pid, "the port stayed with one owner");
    for (const c of [a, b]) assert.equal((await c.call("flow_techniques", {})).isError, false);
  } finally {
    await a.close();
    await b.close();
    await stop(owner.child);
    if (next?.pid) try { process.kill(next.pid); } catch {}
  }
});
