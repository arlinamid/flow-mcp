#!/usr/bin/env node
// The background Flow driver: owns port 8787, the Flow tab and the job queue for every app's flow-mcp (src/daemon.ts).
// Started by an app's flow-mcp when nobody owns the port. It exits when it has handed over to a newer build
// (flow_update), and after FLOW_MCP_DAEMON_IDLE_MS (default 10 min) with no request at all and nothing queued: every
// connected app checks on it every 15 s, so that only happens once no app is using flow-mcp any more.
//
// On Windows it is started through WMI so it is not inside the starting app's job object (packaged apps such as Claude
// Desktop and Codex run in one, and Windows ends every process in it when the app closes, detached or not). A process
// started that way inherits nothing, so the app's environment arrives as a file (--env <file>), read and deleted
// before anything else is loaded: HOME_DIR, the port and the ffmpeg paths are all read from it at import time.
import { appendFileSync, readFileSync, rmSync } from "node:fs";

const envAt = process.argv.indexOf("--env");
if (envAt > 0 && process.argv[envAt + 1]) {
  const file = process.argv[envAt + 1];
  try {
    Object.assign(process.env, JSON.parse(readFileSync(file, "utf8")) as Record<string, string>);
  } finally {
    rmSync(file, { force: true });
  }
}

const { LocalCore } = await import("./core.js");
const { BUILT, lastRequestAt, onRelease, ownerIdle, PORT, startServer } = await import("./server.js");
const { OWNER_LOG } = await import("./daemon.js");

// Its own log: a process started through WMI has no stdout or stderr to redirect.
const log = (line: string) => {
  try {
    appendFileSync(OWNER_LOG, `${new Date().toISOString()} flow-mcp owner ${process.pid}: ${line}\n`);
  } catch {
    // A full disk must not stop the driver.
  }
};
process.on("uncaughtException", (err) => {
  log(`crashed: ${err.stack ?? err.message}`);
  process.exit(1);
});

const core = new LocalCore();
const role = await startServer(core, { kind: "daemon" });
if (role !== "owner") {
  // Another process bound the port first (several apps started an owner at once): it drives Flow, this one is not needed.
  log(`port ${PORT} already served (${role}), exiting.`);
  process.exit(0);
}
log(`driving Flow on port ${PORT} (build ${BUILT}).`);

onRelease(() => {
  log("handed over to a newer build, exiting.");
  setTimeout(() => process.exit(0), 200);
});

const IDLE_MS = Number(process.env.FLOW_MCP_DAEMON_IDLE_MS ?? 10 * 60_000);
if (IDLE_MS > 0) {
  setInterval(() => {
    if (Date.now() - lastRequestAt() < IDLE_MS || !ownerIdle()) return;
    log(`no app has called for ${Math.round(IDLE_MS / 1000)} s, exiting.`);
    process.exit(0);
  }, Math.min(30_000, Math.max(1000, IDLE_MS / 4))).unref();
}
