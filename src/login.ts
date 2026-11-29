#!/usr/bin/env node
// One-time setup: opens the dedicated Chrome profile on Flow, in a visible window, so the user can sign in by hand.
// A headless Flow Chrome cannot show a window, so it is restarted visibly first - unless a flow-mcp server is busy
// with it, because closing Chrome mid-generation would lose work that may already be paid for.
import { existsSync, readFileSync } from "node:fs";
import { getFlowPage, preferredMode, PROFILE_DIR, restartFlowChrome, runningMode } from "./chrome.js";
import { PORT, TOKEN_FILE } from "./server.js";

async function serverBusy(): Promise<boolean> {
  if (!existsSync(TOKEN_FILE)) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/status`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() },
      body: JSON.stringify({ detailed: false }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return false;
    const status = (await res.json()) as { jobs?: { status: string }[] };
    return (status.jobs ?? []).some((j) => j.status === "queued" || j.status === "running");
  } catch {
    return false;
  }
}

if ((await runningMode()) === "headless") {
  if (await serverBusy()) {
    console.error("The Flow Chrome is running headless and flow-mcp is generating with it. Run this again when the queue is empty (flow_status).");
    process.exit(1);
  }
  console.log("Restarting the Flow Chrome as a visible window...");
  await restartFlowChrome("visible");
}
const page = await getFlowPage("visible");
await page.bringToFront();
console.log(`Chrome is open on ${page.url()}`);
console.log(`Profile: ${PROFILE_DIR}`);
console.log("Sign in to Google in that window, then open or create a Flow project. The session is kept for next time.");
if (preferredMode().mode === "headless") {
  console.log("Your browser mode is headless: once signed in, switch back with flow_browser (mode: headless) or in Flow Studio.");
}
process.exit(0);
