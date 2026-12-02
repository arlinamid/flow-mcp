import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME_DIR } from "./chrome.js";
import type { LocalCore } from "./core.js";
import { errorCode } from "./remote.js";
import { PORT, startServer, type Health, type ServerRole } from "./server.js";

// The Flow driver (port 8787, the Flow tab, the job queue) runs in its own background process, dist/owner.js, instead
// of inside whichever app started flow-mcp first. Every app's MCP process is then a client. That is what lets
// flow_update put new code in charge of Flow: the background owner hands over to a fresh one started from the new build,
// while Codex, Claude Desktop and Claude Code keep their connections. FLOW_MCP_DAEMON=0 keeps the old behaviour (the
// first app process to bind the port drives Flow itself).

export const OWNER_JS = fileURLToPath(new URL("./owner.js", import.meta.url));
export const OWNER_LOG = join(HOME_DIR, "owner.log");
export const useDaemon = () => process.env.FLOW_MCP_DAEMON !== "0" && existsSync(OWNER_JS);

export type Probe = { state: "flow" | "other" | "free" | "busy"; health?: Health };

/** Who answers on the port: flow-mcp, some other program, nobody (free), or something too busy to answer. */
export async function probe(timeoutMs = 3000): Promise<Probe> {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const health = (await res.json().catch(() => ({}))) as Health;
    return health?.name === "flow-mcp" ? { state: "flow", health } : { state: "other" };
  } catch (err) {
    return { state: errorCode(err) === "ECONNREFUSED" ? "free" : "busy" };
  }
}

// Windows: through WMI (Win32_Process.Create), so the driver's parent is the WMI service and it is NOT in the starting
// app's job object. Packaged apps (Claude Desktop, Codex) run in a job and Windows ends every process in it when the
// app closes - a plain detached spawn died with Claude Desktop on 2026-12-02. The environment goes over in a file the
// driver reads and deletes before anything else (WMI starts it with the user's default environment instead).
// FLOW_MCP_OWNER_WMI=0 uses the plain spawn.
async function spawnOutsideJob(): Promise<boolean> {
  const envFile = join(HOME_DIR, `owner-env-${process.pid}-${Date.now()}.json`);
  writeFileSync(envFile, JSON.stringify(process.env), { mode: 0o600 });
  const command = `"${process.execPath}" "${OWNER_JS}" --env "${envFile}"`;
  const created = await new Promise<boolean>((ok) => {
    // The command line goes in through an environment variable, so no quoting can break the PowerShell line.
    const ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:FLOW_MCP_OWNER_CMD }).ReturnValue"],
      { windowsHide: true, env: { ...process.env, FLOW_MCP_OWNER_CMD: command }, stdio: ["ignore", "pipe", "ignore"] },
    );
    let out = "";
    ps.stdout.on("data", (d) => (out += d));
    ps.on("error", () => ok(false));
    ps.on("close", (code) => ok(code === 0 && out.trim() === "0"));
  });
  if (!created) rmSync(envFile, { force: true });
  else setTimeout(() => rmSync(envFile, { force: true }), 60_000).unref(); // the driver deletes it at once; this is a backstop
  return created;
}

function spawnDetached(onExit: () => void): void {
  const log = openSync(OWNER_LOG, "a");
  try {
    const child = spawn(process.execPath, [OWNER_JS], { detached: true, stdio: ["ignore", log, log], windowsHide: true, env: process.env });
    child.once("exit", onExit);
    child.once("error", onExit);
    child.unref();
  } finally {
    closeSync(log);
  }
}

/** Starts a background owner from the code on disk and waits until a flow-mcp (other than `notPid`) answers. */
export async function startOwner({ notPid, timeoutMs = 25_000 }: { notPid?: number; timeoutMs?: number } = {}): Promise<Health | null> {
  mkdirSync(HOME_DIR, { recursive: true });
  // One log, kept short: the previous one is kept as owner.log.1.
  if (existsSync(OWNER_LOG) && statSync(OWNER_LOG).size > 2 * 1024 * 1024) renameSync(OWNER_LOG, `${OWNER_LOG}.1`);
  let exited = false;
  const viaWmi = process.platform === "win32" && process.env.FLOW_MCP_OWNER_WMI !== "0" && (await spawnOutsideJob());
  if (!viaWmi) spawnDetached(() => (exited = true));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = await probe(2000);
    // Any flow-mcp other than the one handing over will do: when several clients start an owner at once, one binds
    // the port and the others exit.
    if (p.state === "flow" && p.health?.pid !== notPid) return p.health ?? null;
    if (exited && p.state !== "flow") {
      // Ours lost the race or failed; give a sibling's owner a moment to answer before giving up.
      const again = await probe(2000);
      return again.state === "flow" && again.health?.pid !== notPid ? (again.health ?? null) : null;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/**
 * Finds the Flow driver or starts one. Returns "client" when a flow-mcp owner (found or started in the background)
 * drives Flow, otherwise whatever startServer decides for this process ("owner": it drives Flow itself; "none": the
 * port belongs to another program).
 */
export async function connectOrStart(local: LocalCore): Promise<ServerRole> {
  if (!useDaemon()) return startServer(local);
  const p = await probe();
  if (p.state === "flow") return "client";
  if (p.state === "free" && (await startOwner())) return "client";
  // Another program on the port, a busy owner, or no background owner could start: the old rules decide.
  return startServer(local);
}
