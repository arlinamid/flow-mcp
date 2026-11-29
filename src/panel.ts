// The Studio panel <-> assistant channel. The panel posts requests (help with a prompt, a suggestion, a question);
// the assistant reads them with flow_panel_inbox and answers with flow_panel_reply, optionally with a proposal the
// panel can apply in one click (new or rewritten scene prompts). It can also push a proposal unasked.
//
// One JSON file under HOME, so every flow-mcp process sees the same thread: the panel talks to whichever process owns
// the port, while the assistant's own MCP process (and scripts/panel-watch.mjs, the hook/watcher) read the same file.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "./chrome.js";

export const PANEL_DIR = join(HOME_DIR, "panel");
export const PANEL_FILE = join(PANEL_DIR, "messages.json");
const KEEP = 200;

export type PanelKind = "help" | "suggestion" | "ask" | "reply" | "proposal";
export type PanelStatus = "open" | "answered" | "applied" | "dismissed" | "info";

export interface ProposalScene { index?: number; prompt: string; technique?: string }
export interface Proposal { tab: "shots" | "frames"; mode: "update" | "append" | "replace"; scenes: ProposalScene[] }

export interface PanelMessage {
  id: string;
  at: string;
  from: "panel" | "assistant";
  kind: PanelKind;
  text: string;
  /** What the panel was showing: tab, scene number, its prompt, the shot settings. */
  context?: Record<string, unknown>;
  proposal?: Proposal;
  reply_to?: string;
  status: PanelStatus;
}

function load(): PanelMessage[] {
  try {
    return existsSync(PANEL_FILE) ? (JSON.parse(readFileSync(PANEL_FILE, "utf8")) as PanelMessage[]) : [];
  } catch {
    return [];
  }
}

function store(all: PanelMessage[]): void {
  mkdirSync(PANEL_DIR, { recursive: true });
  const tmp = `${PANEL_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all.slice(-KEEP), null, 1));
  renameSync(tmp, PANEL_FILE);
}

const shortId = () => randomUUID().slice(0, 8);

/** A request from the panel. */
export function panelPost(m: { kind: "help" | "suggestion" | "ask"; text: string; context?: Record<string, unknown> }): PanelMessage {
  const msg: PanelMessage = { id: shortId(), at: new Date().toISOString(), from: "panel", kind: m.kind, text: m.text.trim(), context: m.context, status: "open" };
  store([...load(), msg]);
  return msg;
}

/** The thread for the panel (newest last), optionally only what changed after a message id or time. */
export function panelMessages(o: { since?: string } = {}): { messages: PanelMessage[]; open: number } {
  const all = load();
  const i = o.since ? all.findIndex((m) => m.id === o.since || m.at === o.since) : -1;
  const messages = i >= 0 ? all.slice(i + 1) : all.slice(-60);
  return { messages, open: all.filter((m) => m.from === "panel" && m.status === "open").length };
}

/** What the assistant still has to answer, plus the latest exchange for context. */
export function panelInbox(o: { all?: boolean } = {}): { open: PanelMessage[]; recent: PanelMessage[]; note: string } {
  const all = load();
  const open = all.filter((m) => m.from === "panel" && m.status === "open");
  const recent = o.all ? all.slice(-40) : all.slice(-8);
  return {
    open,
    recent,
    note: open.length
      ? `${open.length} open request(s) from the Studio panel. Answer each with flow_panel_reply (reply_to its id); for prompt help include a proposal so the user can apply it with one click.`
      : "Nothing open from the Studio panel.",
  };
}

/** The assistant's answer (reply_to a request), or a message/proposal pushed to the panel unasked. */
export function panelReply(r: { reply_to?: string; text: string; proposal?: Proposal }): PanelMessage {
  const all = load();
  if (r.reply_to) {
    const q = all.find((m) => m.id === r.reply_to);
    if (!q) throw new Error(`No panel message with id ${r.reply_to}. flow_panel_inbox lists them.`);
    q.status = "answered";
  }
  const msg: PanelMessage = {
    id: shortId(),
    at: new Date().toISOString(),
    from: "assistant",
    kind: r.proposal ? "proposal" : "reply",
    text: r.text.trim(),
    proposal: r.proposal,
    reply_to: r.reply_to,
    status: r.proposal ? "open" : "info",
  };
  store([...all, msg]);
  return msg;
}

/** The panel marks a proposal applied or dismissed, or closes a request it no longer needs. */
export function panelMark(m: { id: string; status: "applied" | "dismissed" }): PanelMessage {
  const all = load();
  const msg = all.find((x) => x.id === m.id);
  if (!msg) throw new Error(`No panel message with id ${m.id}.`);
  msg.status = m.status;
  store(all);
  return msg;
}
