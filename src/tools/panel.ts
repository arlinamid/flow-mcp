// The Studio panel's thread: inbox and reply tools, and the flow://panel/inbox resource.
import { mkdirSync, watch } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { shapes } from "../core.js";
import { PANEL_DIR, PANEL_FILE, panelInbox } from "../panel.js";
import { reply, type ToolContext } from "./shared.js";

// Every connected server hears about new panel messages: the file is watched (any process may write it) and each
// change becomes a resources/updated notification for flow://panel/inbox. Best effort: a client that did not
// subscribe, or a transport that has gone, is simply skipped.
const PANEL_URI = "flow://panel/inbox";
const liveServers = new Set<McpServer>();
let panelTimer: NodeJS.Timeout | undefined;

/** Starts watching the panel thread (once per process). */
export function watchPanel(): void {
  try {
    mkdirSync(PANEL_DIR, { recursive: true });
    watch(PANEL_DIR, (_event, file) => {
      if (file && !String(file).startsWith("messages.json") ) return;
      clearTimeout(panelTimer);
      panelTimer = setTimeout(() => {
        for (const srv of liveServers) srv.server.sendResourceUpdated({ uri: PANEL_URI }).catch(() => liveServers.delete(srv));
      }, 300);
    });
  } catch (err) {
    console.error(`flow-mcp: cannot watch ${PANEL_FILE} for panel messages: ${(err as Error).message}`);
  }
}

export function register(server: McpServer, { core }: ToolContext): void {
  server.registerTool(
    "flow_panel_inbox",
    {
      title: "Read requests from the Studio panel",
      description:
        "Requests the user sent from the Flow Studio panel: 'help' (improve this scene's prompt; context carries the scene number, its prompt and the shot settings), 'suggestion' and 'ask'. Returns the open ones and the latest exchange. Answer each with flow_panel_reply. The panel shows your answer and, if you include a proposal, an Apply button that puts the prompts into its Shots or Frames list. Check it when the panel watcher or hook reports new messages, or when the user mentions the panel.",
      inputSchema: z.object(shapes.panel_inbox),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => reply(Promise.resolve(panelInbox(args))),
  );

  server.registerTool(
    "flow_panel_reply",
    {
      title: "Answer in the Studio panel",
      description:
        "Send an answer to the Flow Studio panel, for a request (reply_to its id) or unasked. `proposal` carries scene prompts the user can apply with one click: mode update rewrites the numbered scenes, append adds scenes, replace sets the whole list. Write prompts by the playbook: full descriptions, the light (source, direction against the camera, quality, time of day), the camera in cinematographer's terms, the sound, one action per clip, and lines sized to the clip. Run flow_prompt_check on them first. Applying a proposal spends nothing; the user still presses Roll.",
      inputSchema: z.object(shapes.panel_reply),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) => reply(core.panel_reply(args)),
  );

  // The thread as a resource: clients that subscribe hear about every new panel message.
  server.registerResource(
    "panel-inbox",
    PANEL_URI,
    { title: "Studio panel inbox", description: "Open requests from the Flow Studio panel and the latest exchange.", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(panelInbox({}), null, 1) }] }),
  );
  liveServers.add(server);
}
