#!/usr/bin/env node
// Standalone Studio: runs the panel without Claude. If Claude's MCP process already serves it, just opens that.
import { LocalCore } from "./core.js";
import { useDaemon, probe, startOwner } from "./daemon.js";
import { PORT, startServer, studioUrl } from "./server.js";
import { openUrl } from "./platform.js";

// The background owner serves the panel when one runs or can be started; otherwise this process serves it.
const found = useDaemon() ? await probe() : undefined;
const viaDaemon = found?.state === "flow" || (found?.state === "free" && Boolean(await startOwner()));
const role = viaDaemon ? "client" : await startServer(new LocalCore(), { kind: "studio" });
const url = studioUrl();
const address = `http://127.0.0.1:${PORT}`;
if (role === "none") {
  console.error(`Port ${PORT} is used by another program. Set FLOW_MCP_PORT to a free port.`);
  process.exit(1);
}
console.log(role === "owner" ? `Flow Studio running at ${address} (Ctrl+C to stop)` : `Flow Studio is served by the running flow-mcp at ${address}`);
openUrl(url);
if (role === "client") process.exit(0);
