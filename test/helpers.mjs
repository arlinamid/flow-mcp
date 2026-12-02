// Shared helpers for the test suite. Nothing here touches Google Flow or spends credits: every test runs on a scratch
// FLOW_MCP_HOME / FLOW_MCP_OUTPUT and its own port, with fixture media made locally by ffmpeg.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const DIST = (name) => pathToFileURL(join(ROOT, "dist", name)).href;
export const NM = (path) => pathToFileURL(join(ROOT, "node_modules", path)).href;
export const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";

/** A fresh scratch home + output folder, and a port unlikely to collide with a real Studio (8787). */
export function scratch(label) {
  const base = mkdtempSync(join(tmpdir(), `flow-mcp-test-${label}-`));
  const home = join(base, "home"), out = join(base, "out");
  mkdirSync(home, { recursive: true });
  mkdirSync(out, { recursive: true });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  // FLOW_MCP_DAEMON=0: the first MCP process drives Flow itself, as before the background owner existed, so a test never
  // leaves a detached owner running. test/update.test.mjs turns it on.
  return { base, home, out, port, env: { ...process.env, FLOW_MCP_HOME: home, FLOW_MCP_OUTPUT: out, FLOW_MCP_PORT: port, FLOW_MCP_DAEMON: "0" } };
}

export function hasFfmpeg() {
  try {
    execFileSync(FFMPEG, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const CHROME_PATHS = [
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter(Boolean);
export const hasChrome = () => CHROME_PATHS.some((p) => existsSync(p));

/** A small test clip (colour bars + a tone), so local tools have real media to work on. */
export function makeClip(path, { seconds = 2, size = "640x360", rate = 24 } = {}) {
  execFileSync(FFMPEG, [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
  ]);
  return path;
}

/** A connected MCP client (official v2 client) on a scratch server. */
export async function mcpClient(env, options = {}) {
  const { Client } = await import(NM("@modelcontextprotocol/client/dist/index.mjs"));
  const { StdioClientTransport } = await import(NM("@modelcontextprotocol/client/dist/stdio.mjs"));
  const client = new Client({ name: "flow-mcp-test", version: "0" }, options);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env, cwd: ROOT, stderr: "ignore" }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args }, { timeout: 120_000 });
    return { ...(r.structuredContent ?? {}), isError: r.isError === true, content: r.content };
  };
  return { client, call, close: () => client.close() };
}

/** A raw JSON-RPC line client: the 2026-07-28 protocol with per-request _meta, for protocol-level checks. */
export function rawServer(env, extensionId) {
  const child = spawn(process.execPath, [join(ROOT, "dist", "index.js")], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const waiting = new Map();
  child.stderr.on("data", () => {});
  child.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; ) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      }
    }
  });
  let id = 0;
  const meta = (tasks) => ({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "flow-mcp-test", version: "0" },
    "io.modelcontextprotocol/clientCapabilities": tasks && extensionId ? { extensions: { [extensionId]: {} } } : {},
  });
  const send = (method, params = {}, tasks = true) =>
    new Promise((ok, fail) => {
      const msgId = ++id;
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 120_000);
      waiting.set(msgId, (m) => {
        clearTimeout(timer);
        ok(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msgId, method, params: { ...params, _meta: meta(tasks) } }) + "\n");
    });
  const kill = () =>
    new Promise((ok) => {
      if (child.exitCode !== null) return ok();
      child.once("exit", () => ok());
      child.kill();
    });
  return { send, kill };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
