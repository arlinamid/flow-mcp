// The Studio panel <-> assistant thread (one shared JSON file under FLOW_MCP_HOME).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { DIST, scratch } from "./helpers.mjs";

const s = scratch("panel");
process.env.FLOW_MCP_HOME = s.home;
const panel = await import(DIST("panel.js"));

test("a panel request shows up in the assistant's inbox", () => {
  const m = panel.panelPost({ kind: "help", text: "Improve shot 2", context: { tab: "shots", scene: 2, prompt: "She walks." } });
  assert.equal(m.status, "open");
  assert.ok(existsSync(panel.PANEL_FILE));
  const inbox = panel.panelInbox();
  assert.equal(inbox.open.length, 1);
  assert.equal(inbox.open[0].context.scene, 2);
  assert.match(inbox.note, /1 open request/);
});

test("a reply with a proposal answers the request; the panel marks it applied", () => {
  const [q] = panel.panelInbox().open;
  const r = panel.panelReply({ reply_to: q.id, text: "Here is a fuller shot 2.", proposal: { tab: "shots", mode: "update", scenes: [{ index: 2, prompt: "A fuller prompt." }] } });
  assert.equal(r.kind, "proposal");
  assert.equal(r.status, "open");
  assert.equal(panel.panelInbox().open.length, 0);
  const marked = panel.panelMark({ id: r.id, status: "applied" });
  assert.equal(marked.status, "applied");
  const { messages } = panel.panelMessages();
  assert.deepEqual(messages.map((m) => `${m.from}:${m.status}`), ["panel:answered", "assistant:applied"]);
});

test("messages since an id; unknown ids are refused", () => {
  const all = panel.panelMessages().messages;
  assert.equal(panel.panelMessages({ since: all[0].id }).messages.length, all.length - 1);
  assert.throws(() => panel.panelReply({ reply_to: "nope", text: "x" }), /No panel message/);
  assert.throws(() => panel.panelMark({ id: "nope", status: "dismissed" }), /No panel message/);
});

test("an unasked message from the assistant is info, not open", () => {
  const m = panel.panelReply({ text: "Tip: check the prompts before rolling." });
  assert.equal(m.kind, "reply");
  assert.equal(m.status, "info");
});
