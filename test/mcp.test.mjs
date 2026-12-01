// The MCP surface through the official v2 client: the tool list, schemas, structured results, errors, resources and
// the tools that never touch Flow. A scratch home and port, so a real Studio or Claude's own flow-mcp is never hit.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { DIST, mcpClient, scratch } from "./helpers.mjs";

const s = scratch("mcp");
process.env.FLOW_MCP_HOME = s.home;
const store = await import(DIST("panel.js"));
let mcp;
before(async () => {
  mcp = await mcpClient(s.env);
});
after(async () => {
  await mcp?.close();
});

const EXPECTED = [
  "flow_status", "flow_browser", "flow_skills", "flow_generate", "flow_wait", "flow_cancel", "flow_retry", "flow_assets",
  "flow_download", "flow_trash", "flow_agent_images", "flow_edit", "flow_continue", "flow_character", "flow_character_edit",
  "flow_characters", "flow_panel_inbox", "flow_panel_reply", "flow_prompt_check", "flow_storyboard", "flow_blocking",
  "flow_techniques", "flow_narrate", "flow_voices", "flow_captions", "flow_transcribe", "flow_assemble", "flow_qc",
  "flow_deliver", "flow_grade", "flow_autocut", "flow_broll", "flow_music_fit", "flow_new_project", "flow_presenter",
  "flow_projects", "flow_open_project", "flow_extend", "flow_scene", "flow_clip_review", "flow_timeline",
];

test("every expected tool is listed, with a title, a description and annotations", async () => {
  const { tools } = await mcp.client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of EXPECTED) assert.ok(names.includes(n), `missing ${n}`);
  for (const t of tools) {
    assert.ok(t.description && t.description.length > 30, `${t.name} has a description`);
    assert.ok(t.annotations, `${t.name} has annotations`);
    assert.equal(t.inputSchema?.type, "object", `${t.name} has an object input schema`);
  }
});

test("server info: version from package.json, instructions present", async () => {
  const info = mcp.client.getServerVersion();
  const { version } = (await import("../package.json", { with: { type: "json" } })).default;
  assert.equal(info.version, version);
  assert.ok(mcp.client.getInstructions()?.length > 50);
});

test("flow_prompt_check returns the exact prompt and advice as structured content", async () => {
  const r = await mcp.call("flow_prompt_check", { scenes: [{ prompt: 'She says "Hello." Kitchen hum, morning light.', duration: 4 }, { type: "image", prompt: "A mug" }] });
  assert.equal(r.isError, false);
  assert.equal(r.scenes.length, 2);
  assert.match(r.scenes[0].prompt, /ONE CONTINUOUS SHOT/);
  assert.ok(Array.isArray(r.scenes[0].advice));
  assert.ok(Array.isArray(r.content) && r.content[0].type === "text", "JSON text alongside structuredContent");
});

test("validation errors come back as isError results, not crashes", async () => {
  const r = await mcp.call("flow_prompt_check", { scenes: [] });
  assert.equal(r.isError, true);
  const t = await mcp.call("flow_prompt_check", { scenes: [{ prompt: "x", technique: "no-such-technique" }] });
  assert.equal(t.isError, true);
  assert.match(t.error, /Unknown technique/);
});

test("techniques by category, including effects", async () => {
  const r = await mcp.call("flow_techniques", { category: "effect" });
  const ids = r.items.map((x) => x.id);
  assert.ok(ids.includes("trigger-transform") && ids.includes("sketch-to-footage"));
});

test("skills: listed and readable; ../ is refused", async () => {
  const list = await mcp.call("flow_skills", {});
  assert.ok(JSON.stringify(list).includes("flow-short-film"));
  const read = await mcp.call("flow_skills", { name: "flow-short-film", file: "references/PROMPTS.md" });
  assert.match(read.text, /flow_prompt_check/);
  const escape = await mcp.call("flow_skills", { name: "flow-short-film", file: "../../package.json" });
  assert.equal(escape.isError, true);
});

test("resources: the panel inbox and the skills", async () => {
  const { resources } = await mcp.client.listResources();
  const uris = resources.map((r) => r.uri);
  assert.ok(uris.includes("flow://panel/inbox"));
  assert.ok(uris.some((u) => u.startsWith("skill://flow-short-film/")));
  const inbox = await mcp.client.readResource({ uri: "flow://panel/inbox" });
  assert.ok(JSON.parse(inbox.contents[0].text).note);
});

test("panel round trip through the MCP tools", async () => {
  // The panel writes through HTTP in real use; here the store is written directly in the same scratch home.
  const q = store.panelPost({ kind: "help", text: "Improve shot 1", context: { tab: "shots", scene: 1 } });
  const inbox = await mcp.call("flow_panel_inbox", {});
  assert.ok(inbox.open.some((m) => m.id === q.id));
  const reply = await mcp.call("flow_panel_reply", { reply_to: q.id, text: "Done.", proposal: { tab: "shots", mode: "update", scenes: [{ index: 1, prompt: "A better prompt." }] } });
  assert.equal(reply.kind, "proposal");
  assert.equal((await mcp.call("flow_panel_inbox", {})).open.length, 0);
});

test("flow_voices and flow_wait answer without Flow", async () => {
  const v = await mcp.call("flow_voices", {});
  assert.ok(v.kokoro?.length > 10);
  const w = await mcp.call("flow_wait", { timeout_seconds: 5 });
  assert.equal(w.finished, true);
});
