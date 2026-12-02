#!/usr/bin/env node
// The background Flow driver: owns port 8787, the Flow tab and the job queue for every app's flow-mcp (src/daemon.ts).
// Started by an app's flow-mcp when nobody owns the port. It exits when it has handed over to a newer build
// (flow_update), and after FLOW_MCP_DAEMON_IDLE_MS (default 10 min) with no request at all and nothing queued: every
// connected app checks on it every 15 s, so that only happens once no app is using flow-mcp any more.
import { LocalCore } from "./core.js";
import { BUILT, lastRequestAt, onRelease, ownerIdle, PORT, startServer } from "./server.js";

const core = new LocalCore();
const role = await startServer(core, { kind: "daemon" });
const stamp = () => new Date().toISOString();
if (role !== "owner") {
  // Another process bound the port first (several apps started an owner at once): it drives Flow, this one is not needed.
  console.error(`${stamp()} flow-mcp owner ${process.pid}: port ${PORT} already served (${role}), exiting.`);
  process.exit(0);
}
console.error(`${stamp()} flow-mcp owner ${process.pid}: driving Flow on port ${PORT} (build ${BUILT}).`);

onRelease(() => {
  console.error(`${stamp()} flow-mcp owner ${process.pid}: handed over to a newer build, exiting.`);
  setTimeout(() => process.exit(0), 200);
});

const IDLE_MS = Number(process.env.FLOW_MCP_DAEMON_IDLE_MS ?? 10 * 60_000);
if (IDLE_MS > 0) {
  setInterval(() => {
    if (Date.now() - lastRequestAt() < IDLE_MS || !ownerIdle()) return;
    console.error(`${stamp()} flow-mcp owner ${process.pid}: no app has called for ${Math.round(IDLE_MS / 1000)} s, exiting.`);
    process.exit(0);
  }, Math.min(30_000, Math.max(1000, IDLE_MS / 4))).unref();
}
