import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { probe } from "./daemon.js";
import { BUILT, builtOnDisk, handOffHere, ownerIdle, ownsPort, PORT, TOKEN_FILE, type Health } from "./server.js";

// flow_update: see whether a newer flow-mcp is on GitHub, pull it, install and build it, and put it in charge of Flow.
// The Flow driver is a background process (src/daemon.ts), so "in charge" means: it hands the port to a fresh owner
// started from the new build. Each app's own flow-mcp process (the tool list, and the tools that run there: captions,
// narration, previs, checks) keeps the code it started with until that app restarts; the answer says so.
// Runs in the caller (like narration): it only touches git, npm and the files, and the owner may be older code.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VERSION: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const WIN = process.platform === "win32";

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((ok, fail) => {
    // npm is npm.cmd on Windows, which Node only starts through a shell. The arguments are fixed words, never input.
    const child = spawn(cmd, args, { cwd: ROOT, shell: WIN && cmd === "npm", windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      fail(new Error(`${cmd} could not be started: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) ok(out.trim());
      else fail(new Error(`${cmd} ${args.join(" ")} failed${code === null ? " (timed out)" : ` (exit ${code})`}: ${out.trim().split("\n").slice(-8).join("\n")}`));
    });
  });
}
const git = (...args: string[]) => run("git", args, 90_000);

function newestSource(dir: string): number {
  let newest = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestSource(p) : e.name.endsWith(".ts") ? statSync(p).mtimeMs : 0);
  }
  return newest;
}

export type UpdateInfo = {
  root: string;
  git: boolean;
  branch?: string;
  upstream?: string;
  fetched?: boolean;
  fetch_error?: string;
  behind?: number;
  ahead?: number;
  commits?: string[];
  uncommitted?: string[];
  version: { here: string; upstream?: string };
  build: { on_disk?: string; this_process: string; source_newer: boolean };
  owner?: Health & { stale: boolean };
  update_available: boolean;
  advice: string[];
};

export async function inspect(fetchRemote = true): Promise<UpdateInfo> {
  const onDisk = builtOnDisk();
  const sourceNewer = Boolean(onDisk) && existsSync(join(ROOT, "src")) && newestSource(join(ROOT, "src")) > Date.parse(onDisk!);
  const found = await probe();
  const owner = found.state === "flow" && found.health ? { ...found.health, stale: !found.health.built || (!!onDisk && found.health.built < onDisk) } : undefined;
  const info: UpdateInfo = {
    root: ROOT,
    git: existsSync(join(ROOT, ".git")),
    version: { here: VERSION },
    build: { on_disk: onDisk, this_process: BUILT, source_newer: sourceNewer },
    owner,
    update_available: false,
    advice: [],
  };
  if (info.git) {
    info.branch = await git("rev-parse", "--abbrev-ref", "HEAD");
    info.upstream = await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}").catch(() => undefined);
    info.uncommitted = (await git("status", "--porcelain", "--untracked-files=no")).split("\n").filter(Boolean);
    if (info.upstream) {
      if (fetchRemote) {
        await git("fetch", "--quiet", info.upstream.split("/")[0]).then(
          () => (info.fetched = true),
          (err: Error) => (info.fetch_error = err.message),
        );
      }
      const counts = await git("rev-list", "--left-right", "--count", "HEAD...@{u}").catch((err: Error) => {
        info.fetch_error ??= err.message;
        return "0 0";
      });
      const [ahead, behind] = counts.split(/\s+/).map(Number);
      Object.assign(info, { ahead, behind });
      info.commits = behind ? (await git("log", "--format=%h %s", "-n", "20", "HEAD..@{u}")).split("\n").filter(Boolean) : [];
      info.version.upstream = await git("show", "@{u}:package.json").then((t) => JSON.parse(t).version as string, () => undefined);
      info.update_available = behind > 0;
    }
  }
  const a = info.advice;
  if (!info.git) a.push("This copy of flow-mcp is not a git checkout (installed from npm?), so it cannot pull updates itself: update it the way it was installed.");
  else if (!info.upstream) a.push(`Branch ${info.branch} follows no remote branch, so there is nothing to pull. Switch to main (git switch main) or set one (git branch -u origin/${info.branch}). action "reload" still puts the build on disk in charge of Flow.`);
  else if (info.fetch_error) a.push(`Could not reach ${info.upstream.split("/")[0]}: ${info.fetch_error.split("\n")[0]}`);
  else if (info.behind) {
    a.push(`${info.behind} new commit(s) on ${info.upstream}${info.version.upstream && info.version.upstream !== VERSION ? ` (version ${info.version.upstream}, this is ${VERSION})` : ""}: flow_update with action "apply" pulls, builds and restarts the Flow driver.`);
    if (info.uncommitted?.length) a.push(`There are uncommitted changes (${info.uncommitted.length} file(s)): commit or stash them first, apply refuses to pull over them.`);
    if (info.ahead) a.push(`This branch also has ${info.ahead} commit(s) of its own, so it cannot simply fast-forward: merge by hand.`);
  } else a.push(`Up to date with ${info.upstream}.`);
  if (sourceNewer) a.push("The source has changed since the last build: apply (or npm run build) builds it.");
  if (owner?.stale) a.push(`The Flow driver (pid ${owner.pid}${owner.kind ? `, ${owner.kind}` : ", older flow-mcp"}) runs an older build than the one on disk: action "reload" restarts it on the new build.`);
  if (onDisk && BUILT < onDisk) a.push("This app's own flow-mcp process runs an older build than the one on disk: restart the app to load it (new tools and the tools that run in the app).");
  return info;
}

const RESTART_NOTE =
  "Each app's own flow-mcp process (Codex, Claude Desktop, Claude Code) keeps the code it started with: its tool list and the tools that run in it (captions, narration, previs, checks) update when that app restarts. The Flow driver and the Studio panel run the new build now.";

/** Puts the build on disk in charge of Flow: the owner hands the port to a fresh background owner. */
export async function reloadOwner(): Promise<{ reloaded: boolean | "scheduled"; from?: Health; to?: Health; note: string }> {
  const found = await probe();
  if (found.state !== "flow") return { reloaded: false, note: "No Flow driver is running; the next Flow call starts one from the build on disk." };
  const from = found.health!;
  if (ownsPort()) {
    // flow_update running on the owner itself (from the panel, or an app process that drives Flow). Inside a panel
    // request the request itself is still open, so the hand-over waits for it to finish.
    if (ownerIdle()) return { reloaded: true, from, to: await handOffHere(), note: RESTART_NOTE };
    const deadline = Date.now() + 60_000;
    const tick = setInterval(() => {
      if (ownerIdle()) {
        clearInterval(tick);
        handOffHere().catch((err: Error) => console.error(`flow-mcp: hand-over failed: ${err.message}`));
      } else if (Date.now() > deadline) clearInterval(tick);
    }, 500);
    return { reloaded: "scheduled", from, note: `The Flow driver restarts on the new build as soon as the calls in progress finish. ${RESTART_NOTE}` };
  }
  const res = await fetch(`http://127.0.0.1:${PORT}/api/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() },
    body: "{}",
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; to?: Health };
  if (res.status === 404) {
    throw new Error(
      `The Flow driver (pid ${from.pid}, running since ${from.started}) is an older flow-mcp that cannot hand over. Stop that process if it is a standalone one, or restart the app that started it; the next Flow call then starts a driver from the new build.`,
    );
  }
  if (!res.ok) throw new Error(data.error ?? `The Flow driver answered ${res.status}.`);
  return { reloaded: true, from, to: data.to, note: RESTART_NOTE };
}

export async function updateHere({ action }: { action: "check" | "apply" | "reload" }): Promise<unknown> {
  if (action === "check") return inspect();
  if (action === "reload") return { ...(await reloadOwner()), build: { on_disk: builtOnDisk() } };

  const info = await inspect();
  if (!info.git) throw new Error(info.advice[0]);
  const steps: string[] = [];
  let pulled = false;
  if (info.upstream && info.fetch_error) throw new Error(`Could not fetch ${info.upstream}: ${info.fetch_error}. Nothing was changed.`);
  if (info.behind) {
    if (info.uncommitted?.length) throw new Error(`Uncommitted changes in ${info.uncommitted.map((l) => l.slice(3)).join(", ")}: commit or stash them first. Nothing was changed.`);
    if (info.ahead) throw new Error(`Branch ${info.branch} has ${info.ahead} commit(s) of its own and ${info.behind} new on ${info.upstream}: merge by hand. Nothing was changed.`);
    const before = await git("rev-parse", "HEAD");
    await git("pull", "--ff-only", "--quiet");
    pulled = true;
    steps.push(`Pulled ${info.behind} commit(s) from ${info.upstream}.`);
    const changed = (await git("diff", "--name-only", before, "HEAD")).split("\n");
    if (changed.some((f) => f === "package.json" || f === "package-lock.json")) {
      // install, not ci: ci deletes node_modules first, and a failure halfway would break every flow-mcp on this computer.
      await run("npm", ["install", "--no-audit", "--no-fund"], 10 * 60_000);
      steps.push("Dependencies changed: npm install done.");
    }
  }
  if (pulled || info.build.source_newer || !info.build.on_disk) {
    await run("npm", ["run", "build"], 5 * 60_000);
    steps.push("Built (npm run build).");
  }
  if (!steps.length) steps.push(info.upstream ? `Already up to date with ${info.upstream}; nothing to pull or build.` : info.advice[0]);
  const after = await inspect(false);
  const reload = after.owner?.stale ? await reloadOwner() : { reloaded: false, note: after.owner ? "The Flow driver already runs the build on disk." : "No Flow driver is running; the next Flow call starts one from the new build." };
  return { steps, version: after.version.here, build: after.build, ...reload, advice: after.advice };
}
