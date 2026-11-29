// Manual end-to-end check: node scripts/e2e.mjs <project> '<scenes json>'
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const [project, scenesJson] = process.argv.slice(2);
// "auto" opens with the 2026-07-28 protocol (server/discover) and falls back to the 2025 handshake.
const client = new Client({ name: "e2e", version: "0" }, { versionNegotiation: { mode: "auto" } });
await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: process.env }));
const call = async (name, args = {}) =>
  (await client.callTool({ name, arguments: args }, { timeout: 960_000 })).structuredContent;

console.log("PROTOCOL", client.getProtocolEra());
console.log("STATUS", JSON.stringify((await call("flow_status")).flow));
const gen = await call("flow_generate", { project, scenes: JSON.parse(scenesJson) });
console.log("QUEUED", gen.jobs.map((j) => j.id), gen.output_dir);
let done;
do {
  done = await call("flow_wait", { timeout_seconds: 60 });
  console.log(new Date().toISOString().slice(11, 19), done.pacing ?? "", done.jobs.map((j) => `${j.id}:${j.status}${j.progress ? ` ${j.progress}` : ""}`).join("  "));
} while (!done.finished);
console.log("RESULT", JSON.stringify(done.jobs, null, 1));
await client.close();
process.exit(0);
