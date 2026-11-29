#!/usr/bin/env node
// Studio panel watcher / hook. Reads the panel <-> assistant thread (<FLOW_MCP_HOME or ~/.flow-mcp>/panel/messages.json)
// that the Flow Studio panel writes when the user asks for help or sends a suggestion.
//
//   node scripts/panel-watch.mjs --hook    Print the open panel requests (nothing when there are none). For a Claude
//                                          Code UserPromptSubmit or SessionStart hook: its output joins the context,
//                                          so the assistant sees panel requests on every turn.
//   node scripts/panel-watch.mjs --watch   Keep running and print one line per new panel message as it arrives. For a
//                                          live watcher (Claude Code's Monitor tool, a terminal, /loop).
//   node scripts/panel-watch.mjs           Print how many requests are open.
//
// The assistant answers with the flow_panel_inbox and flow_panel_reply MCP tools. No dependencies; never fails a
// hook (any error prints nothing and exits 0).
import { existsSync, readFileSync, watch, watchFile } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const HOME = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
const FILE = join(HOME, "panel", "messages.json");
const mode = process.argv.includes("--watch") ? "watch" : process.argv.includes("--hook") ? "hook" : "count";

const load = () => {
  try {
    return existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [];
  } catch {
    return [];
  }
};
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const where = (m) => {
  const c = m.context ?? {};
  const bits = [c.tab, c.scene ? `scene ${c.scene}` : ""].filter(Boolean).join(" ");
  return bits ? ` (${bits})` : "";
};
const line = (m) =>
  `[flow panel] ${m.kind} ${m.id}${where(m)}: ${clip(m.text.replace(/\s+/g, " "), 300)}` +
  (m.context?.prompt ? ` | current prompt: ${clip(String(m.context.prompt).replace(/\s+/g, " "), 300)}` : "");

if (mode === "count") {
  const open = load().filter((m) => m.from === "panel" && m.status === "open");
  console.log(open.length ? `${open.length} open request(s) from the Flow Studio panel.` : "Nothing open from the Flow Studio panel.");
  process.exit(0);
}

if (mode === "hook") {
  try {
    const open = load().filter((m) => m.from === "panel" && m.status === "open");
    if (open.length) {
      console.log(`The user has ${open.length} open request(s) in the Flow Studio panel. Read them with flow_panel_inbox and answer each with flow_panel_reply (include a proposal for prompt help):`);
      for (const m of open.slice(-10)) console.log("- " + line(m));
    }
  } catch {}
  process.exit(0);
}

// watch: report every panel message that arrives after start, once.
const seen = new Set(load().map((m) => m.id));
const check = () => {
  for (const m of load()) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    if (m.from === "panel") console.log(line(m));
  }
};
console.log(`[flow panel] watching ${FILE}`);
let t;
const soon = () => {
  clearTimeout(t);
  t = setTimeout(check, 250);
};
try {
  watch(dirname(FILE), soon);
} catch {
  // The folder may not exist yet; the poll below covers it.
}
watchFile(FILE, { interval: 2000 }, soon);
