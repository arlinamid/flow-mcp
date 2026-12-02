import { readFileSync } from "node:fs";
import { panelInbox, panelMark, panelMessages, panelPost, panelReply } from "./panel.js";
import { captionPreviewHere, captionSetupHere, captionsHere, narrateHere, presenterHere, promptCheckHere, blockingHere, storyboardHere, qcHere, deliverHere, gradeHere, autocutHere, brollHere, musicFitHere, clipReviewHere, platformsHere, transcribeHere, voicesHere, type Core } from "./core.js";
import { PORT, TOKEN_FILE } from "./server.js";
import { updateHere } from "./update.js";

// The owner process could not be reached. `sent` says whether the request may have reached it: false only when the
// connection was refused (nothing listens on the port any more, so nothing was done), true when it broke mid-call (the
// owner may have started the work, and spent credits, before it died).
export class OwnerUnreachable extends Error {
  constructor(readonly sent: boolean, cause: unknown) {
    super(`The flow-mcp process that drives Flow could not be reached (${sent ? "it stopped during the call" : "nothing listens on port " + PORT}).`, { cause });
  }
}

export const errorCode = (err: unknown): string | undefined => {
  for (let e: unknown = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
};

// Used when another flow-mcp process (Studio or a second Claude client) already owns the Flow tab and queue.
async function call(method: string, args: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${PORT}/api/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() },
      body: JSON.stringify(args ?? {}),
    });
  } catch (err) {
    throw new OwnerUnreachable(errorCode(err) !== "ECONNREFUSED", err);
  }
  const data = (await res.json()) as { error?: string; unknown_method?: string; owner?: { version?: string; pid?: number; started?: string } };
  if (res.status === 404 && (data.unknown_method || data.error === "Not found.")) {
    // The process that owns the Flow window was started from older code than this one (often the AI app's own
    // flow-mcp, which only reloads when that app restarts). An older owner may not even send `owner`.
    const who = data.owner ? `version ${data.owner.version}, pid ${data.owner.pid}, running since ${data.owner.started}` : "an older version";
    throw new Error(
      `The flow-mcp process that drives the Flow window (${who}) is older than this one and has no "${method}" yet. ` +
        `Restart the app that started it (for example Claude Desktop, or a running Flow Studio) so it loads the new code, then try again. Nothing was done.`,
    );
  }
  if (!res.ok) throw new Error(data.error ?? `flow-mcp owner process answered ${res.status}`);
  return data;
}

export class RemoteCore implements Core {
  status = (a: unknown) => call("status", a);
  browser = (a: unknown) => call("browser", a);
  generate = (a: unknown) => call("generate", a);
  cancel = (a: unknown) => call("cancel", a);
  retry = (a: unknown) => call("retry", a);
  assets = (a: unknown) => call("assets", a);
  download = (a: unknown) => call("download", a);
  assemble = (a: unknown) => call("assemble", a);
  techniques = (a: unknown) => call("techniques", a);
  // Run here, not in the owner: they never touch Chrome, and the owner may be running older code.
  voices = voicesHere;
  prompt_check = promptCheckHere;
  qc = qcHere;
  deliver = deliverHere;
  grade = gradeHere;
  autocut = autocutHere;
  broll = brollHere;
  music_fit = musicFitHere;
  clip_review = clipReviewHere;
  platforms = platformsHere;
  // The thread is a file every process shares, so a client needs no round trip to the owner.
  panel_post = async (a: Parameters<Core["panel_post"]>[0]) => panelPost(a);
  panel_messages = async (a: Parameters<Core["panel_messages"]>[0]) => panelMessages(a);
  panel_inbox = async (a: Parameters<Core["panel_inbox"]>[0]) => panelInbox(a);
  panel_reply = async (a: Parameters<Core["panel_reply"]>[0]) => panelReply(a);
  panel_mark = async (a: Parameters<Core["panel_mark"]>[0]) => panelMark(a);
  blocking = blockingHere;
  storyboard = storyboardHere;
  narrate = narrateHere;
  // git, npm and the build run here; the owner is then asked to hand over (it may be older code than this process).
  update = updateHere;
  new_project = (a: unknown) => call("new_project", a);
  projects = () => call("projects", {});
  open_project = (a: unknown) => call("open_project", a);
  extend = (a: unknown) => call("extend", a);
  scene = (a: unknown) => call("scene", a);
  timeline = (a: unknown) => call("timeline", a);
  character = (a: unknown) => call("character", a);
  characters = () => call("characters", {});
  character_edit = (a: unknown) => call("character_edit", a);
  edit = (a: unknown) => call("edit", a);
  trash = (a: unknown) => call("trash", a);
  discard = (a: unknown) => call("discard", a);
  set_key = (a: unknown) => call("set_key", a);
  continue_shot = (a: unknown) => call("continue_shot", a);
  agent = (a: unknown) => call("agent", a);
  outputs = () => call("outputs", {});
  // Captions, like narration, run here: they never touch the Flow Chrome.
  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Long waits are split up so no single HTTP request outlives fetch's header timeout.
  async wait(a: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
    const deadline = Date.now() + a.timeout_seconds * 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const out = (await call("wait", { ...a, timeout_seconds: Math.max(5, Math.min(120, left)) })) as { finished: boolean };
      if (out.finished || left <= 120) return out;
    }
  }
}
