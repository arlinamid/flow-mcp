import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { HOME_DIR, getFlowPage, inEnglish, pinnedProject, runningMode, savePinnedProject } from "./chrome.js";
import type { Job } from "./queue.js";
import { extractZip } from "./platform.js";
import { cutVideoPart } from "./chain.js";
import * as ui from "./flow-ui.js";

export interface FlowState {
  url: string;
  signedIn: boolean;
  inProject: boolean;
  /** The project open in the Flow tab now (id from the address, title from its name box). */
  project?: { id: string; title?: string };
  /** The project jobs go into (flow_open_project / flow_new_project), when one was chosen. */
  pinned_project?: string;
  plan?: string;
  credits_remaining?: number;
  composer?: string;
  composer_layout?: "agent-first";
  hint?: string;
}

const IMAGE_TIMEOUT_MS = 3 * 60_000;
const VIDEO_TIMEOUT_MS = 12 * 60_000;
const FAILURE_TEXT = /failed|couldn.t|unable/i;

const pause = (page: Page, ms: number) => page.waitForTimeout(ms);

// `detailed` opens the account panel to read the balance, so it must not run while a generation is driving the page.
export async function getFlowState(detailed = false): Promise<FlowState> {
  const page = await getFlowPage();
  const url = page.url();
  // Signed-out visitors are bounced to the marketing page or Google's sign-in.
  const signedIn = !/\/about|accounts\.google\.com/.test(url);
  const inProject = /\/project\//.test(url);
  const state: FlowState = { url, signedIn, inProject };
  const openId = projectOf(url);
  if (openId) state.project = { id: openId, title: (await ui.projectTitle(page).inputValue({ timeout: 1500 }).catch(() => "")) || undefined };
  const pinned = pinnedProject();
  if (pinned) state.pinned_project = pinned;
  if (!signedIn) state.hint = "Not signed in. Run `npm run login` and sign in to Google in the Flow Chrome window.";
  else if (!inProject) state.hint = pinned
    ? "Signed in; the next job opens the chosen project by itself."
    : "Signed in, but no project is open. Pick one with flow_projects + flow_open_project, or make one with flow_new_project.";
  else if (detailed) {
    state.plan = await ui.accountDetails(page).innerText().then((t) => t.trim().split("\n")[0], () => undefined);
    state.credits_remaining = await readCredits(page).catch(() => undefined);
    state.composer = await ui.settingsTrigger(page).innerText().then((t) => t.replace(/\s+/g, " ").trim(), () => undefined);
    // Some accounts get Flow's agent-first composer: no generation-settings button (upstream #24, #18). Generations
    // refuse there with a clear message; say it up front instead of at the first job.
    if (/\/project\/[0-9a-f-]{36}\/?(\?|$)/.test(url) && !(await ui.settingsTrigger(page).isVisible().catch(() => false))) {
      state.composer_layout = "agent-first";
      state.hint = "Flow shows its agent-first composer on this account (no generation-settings button). flow-mcp cannot drive that layout yet: flow_generate, flow_edit and flow_extend will refuse without spending; flow_agent_images may still work. See README > Known limits.";
    }
  }
  return state;
}

const projectOf = (url: string) => url.match(/\/project\/([0-9a-f-]{36})/)?.[1];

// Which project a job works in. The queue sets it for each job from the project chosen when the job was queued, so a
// later flow_open_project cannot pull a queued job into another project; tools outside the queue use the pinned one.
// With neither, work happens in whatever project the Flow tab has open (the old behaviour, upstream issue #20).
let jobProject: string | undefined;
export function setJobProject(id: string | undefined): void {
  jobProject = id;
}

// getFlowState for work: first makes sure the Flow tab is in the target project. getFlowState itself never navigates
// (flow_status calls it, and must not move the page under a running job).
async function workState(): Promise<FlowState> {
  const target = jobProject ?? pinnedProject();
  if (target) {
    const page = await getFlowPage();
    const url = page.url();
    if (projectOf(url) !== target && !/\/about|accounts\.google\.com/.test(url)) {
      await page.goto(inEnglish(`https://flow.google.com/project/${target}`), { waitUntil: "domcontentloaded" });
      await pause(page, 2500);
      if (projectOf(page.url()) !== target)
        throw new Error(`Flow did not open the chosen project (${target}); it may have been deleted. Pick another with flow_projects and flow_open_project.`);
    }
  }
  return getFlowState();
}

// Menus close on Escape; the account panel does not and needs its own close button.
async function dismissOverlays(page: Page): Promise<void> {
  await leaveSideMenu(page);
  await page.keyboard.press("Escape");
  const closePanel = ui.closeAccountPanel(page);
  if (await closePanel.isVisible().catch(() => false)) await closePanel.click({ timeout: 5000 }).catch(() => {});
  await clearBackdrops(page);
}

// Some of Flow's menus ignore Escape (the agent's model menu did, 2026-10-13), and the invisible backdrop behind an
// open menu ("cdk-overlay-backdrop settings-menu-backdrop") then swallows every click on the page: that is how an agent
// batch failed with "Could not switch Agent mode on". Clicking the backdrop is how such a menu closes, picking nothing.
async function clearBackdrops(page: Page): Promise<void> {
  const showing = ui.overlayBackdrops(page);
  for (let i = 0; i < 4 && (await showing.count().catch(() => 0)); i++) {
    await showing.last().click({ force: true, timeout: 4000 }).catch(() => {});
    await pause(page, 500);
  }
}

// With the agent moved into its side panel ("Use side panel"), the bottom bar and its switch are gone until the panel
// is closed (#24, reported live on Windows): close it so the switch can be found.
async function closeAgentSidePanel(page: Page): Promise<void> {
  const close = ui.agentPanelClose(page);
  if (await close.isVisible().catch(() => false)) {
    await close.click({ timeout: 5000 }).catch(() => {});
    await pause(page, 800);
  }
}

// true / false = the switch and its state; null = this layout has no agent switch at all.
async function agentIsOn(page: Page): Promise<boolean | null> {
  let toggle = ui.agentToggle(page);
  if (!(await toggle.isVisible().catch(() => false))) {
    await closeAgentSidePanel(page);
    toggle = ui.agentToggle(page);
    if (!(await toggle.isVisible().catch(() => false))) return null;
  }
  const state = (await toggle.getAttribute(ui.ATTR.pressed, { timeout: 2000 }).catch(() => null)) ?? (await toggle.getAttribute(ui.ATTR.checked, { timeout: 2000 }).catch(() => null));
  if (state === "true" || state === "false") return state === "true";
  const name = ((await toggle.getAttribute(ui.ATTR.title, { timeout: 2000 }).catch(() => null)) ?? (await toggle.innerText({ timeout: 2000 }).catch(() => ""))).trim();
  if (/^Turn off/i.test(name)) return true;
  if (/^Turn on/i.test(name)) return false;
  return null;
}

// The agent's own image model, set to the newest Nano Banana like single images. Best effort: a batch never fails over it.
// Since 2026-11-21 it is a radio group "Model" inside the "Image defaults" sub-panel (radios "🍌 Nano Banana 2.1" ...).
async function pickAgentImageModel(page: Page): Promise<void> {
  const radios = ui.agentModelRadios(page);
  if (!(await radios.first().isVisible().catch(() => false))) return;
  const names = (await radios.evaluateAll((els, attr) => els.map((e) => e.getAttribute(attr) ?? e.textContent ?? ""), ui.ATTR.title)).map((t) => t.replace(/\s+/g, " ").trim());
  const index = newestNanoBanana(names);
  if (index >= 0 && !(await radios.nth(index).isChecked().catch(() => true))) await radios.nth(index).click({ timeout: 4000 }).catch(() => {});
  await pause(page, 400);
}

// The agent settings panel replaces the composer, hiding the Agent button. Back leaves it; since 2026-11-21 the defaults
// sit one level deeper ("Image defaults"), so it can take two Backs. Changes there save as they are made.
async function closeAgentSettings(page: Page): Promise<void> {
  const back = ui.agentPanelBack(page);
  for (let i = 0; i < 3 && (await back.isVisible().catch(() => false)); i++) {
    await clearBackdrops(page);
    await back.click({ timeout: 5000 }).catch(() => {});
    await pause(page, 800);
  }
}

// The balance only shows inside the account panel. That panel also holds "Sign out": never touch anything else in it.
async function readCredits(page: Page): Promise<number | undefined> {
  await dismissOverlays(page);
  await scrollToTop(page);
  await ui.accountDetails(page).click({ timeout: 5000 });
  const link = ui.creditsLink(page);
  try {
    await link.waitFor({ state: "visible", timeout: 5000 });
    const n = Number((await link.innerText()).replace(/[^\d]/g, ""));
    return Number.isNaN(n) ? undefined : n;
  } finally {
    await dismissOverlays(page);
    await pause(page, 300);
  }
}

export async function mediaIds(page: Page): Promise<string[]> {
  return page.evaluate(
    ([js, tile]) => [...document.querySelectorAll(tile)].map(eval(js)).filter(Boolean) as string[],
    [ui.TILE_ID_JS, ui.SEL.tile] as const,
  );
}

// The grid is virtualised and the top bar hides once it is scrolled, so every step starts from the top,
// where new tiles appear.
async function scrollToTop(page: Page): Promise<void> {
  await ui.scrollGridToTop(page);
  await pause(page, 400);
}

// Titles survive re-scans; the signed thumbnail URL used as a fallback handle does not (Flow re-signs it), so
// anything that has to find the same tile again should go through here.
const tileOf = (page: Page, asset: FlowAsset) => (asset.name ? ui.tileByTitle(page, asset.name) : ui.mediaTile(page, asset.id!));

// A failed generation becomes a <flow-error-tile> ("Failed ... You have not been charged") with Flow's own Retry
// button. Old failures can sit anywhere in the grid, so only error tiles above the first already-known tile count.
export async function newErrorTiles(page: Page, known: Iterable<string>): Promise<number> {
  const tiles = await page.evaluate(([js, sel]: [string, typeof ui.SEL]) => {
    const idOf = eval(js) as (t: Element) => string | undefined;
    return [...document.querySelectorAll(sel.tile)].map((t) => ({ id: idOf(t), error: !!t.querySelector(sel.errorTile) }));
  }, [ui.TILE_ID_JS, ui.SEL] as [string, typeof ui.SEL]);
  // Counted the same way as freshMedia, so a new tile that shares an older one's title does not end the walk early.
  const fresh = newTileFlags(tiles.map((t) => t.id), [...known]);
  let errors = 0;
  for (const [i, t] of tiles.entries()) {
    if (t.id && !fresh[i]) break;
    if (t.error) errors++;
  }
  return errors;
}

// Flow says WHY on the tile (".error-message-text"): a busy server, or a policy refusal such as "This prompt might
// violate our policies about generating prominent people". The second never succeeds on retry, so it must not be
// retried and the user must see Flow's own words, not a generic "failed".
async function errorReason(page: Page): Promise<string> {
  return ui.readErrorMessage(page).catch(() => "");
}
// "third-party content providers" (seen live 2026-12-01 on a clip with a cartoon film as its video reference): a
// refusal over the INPUT, not a busy server, so Flow's Retry only repeats it.
const POLICY = /polic|violat|prominent|safety|not allowed|guideline|third[- ]party content|content provider/i;

// Flow's Retry replaces the failed tile with a fresh render of the same prompt and settings, free of charge.
// Tiles produced by Agent mode only offer Delete, so the button may not be there at all.
async function retryErrorTile(page: Page, tile: Locator): Promise<boolean> {
  await hoverTile(page, tile);
  const retry = ui.tileRetry(tile);
  if (!(await retry.isVisible({ timeout: 2000 }).catch(() => false))) return false;
  await retry.click({ timeout: 10_000 });
  await pause(page, 1500);
  await scrollToTop(page);
  return true;
}

// Big batches put more new tiles in the grid than Flow renders at once, so this walks down from the top, pressing
// Retry on every failed tile it meets, until it reaches a tile that existed before the job (or the end of the grid).
// Agent-mode failures offer no Retry button; the walk then stops and reports what it counted.
export async function retryNewErrorTiles(
  page: Page,
  known: Iterable<string>,
  dryRun = false,
): Promise<{ errors: number; reachedKnown: boolean; retried: number }> {
  const ids = [...known];
  let errors = 0;
  let retried = 0;
  let reachedKnown = false;
  let retryable = true;
  for (let pass = 0; pass < 80; pass++) {
    await scrollToTop(page);
    let found = false;
    for (let step = 0; step < 60 && !found && !reachedKnown; step++) {
      const state = await page.evaluate(([known, js, sel, title]: [string[], string, typeof ui.SEL, string]) => {
        const seen = new Set(known);
        for (const tile of document.querySelectorAll(sel.tile)) {
          const id = (eval(js) as (t: Element) => string | undefined)(tile);
          const name = tile.getAttribute(title);
          if ((id && seen.has(id)) || (name && seen.has(name))) return "known";
          if (tile.querySelector(sel.errorTile)) return "error";
        }
        return "none";
      }, [ids, ui.TILE_ID_JS, ui.SEL, ui.ATTR.title] as [string[], string, typeof ui.SEL, string]);
      if (state === "known") reachedKnown = true;
      else if (state === "error") {
        found = true;
        errors++;
        if (dryRun) break;
        retryable = await retryErrorTile(page, ui.firstErrorTile(page));
        if (!retryable) break;
        retried++;
      } else {
        const moved = await ui.scrollGridDown(page);
        if (!moved) reachedKnown = true;
        await pause(page, 400);
      }
    }
    // A successful Retry reshuffles the grid (the new render jumps to the top), so the walk starts again.
    if (!found || dryRun || !retryable) break;
  }
  await scrollToTop(page);
  return { errors, reachedKnown, retried };
}

type MediaKind = "image" | "video";

// New tiles that can be the result we are waiting for. Three things looked "new" here without being it (2026-10-09:
// 31 finished clips reported failed with "tile menu has no Download item. It offered: Delete"):
// - our OWN uploads (first/last frames, references - always named fm-<job>-...): an upload's tile shows up while it is
//   still processing and only gets its final id a moment later, after the "before" snapshot, so it read as new;
// - a tile of the wrong kind, such as the still that "Save frame" makes on the way to a continuation clip;
// - a tile still rendering ("NN%").
export async function freshMedia(page: Page, before: string[], kind?: MediaKind): Promise<string[]> {
  const tiles = await page.evaluate(
    ([js, sel, title]) => {
      const idOf = eval(js) as (t: Element) => string | undefined;
      return [...document.querySelectorAll(sel.tile)].map((t) => ({
        id: idOf(t),
        kind: t.querySelector(sel.videoTile) ? "video" : t.querySelector(sel.imageTile) ? "image" : "other",
        label: t.getAttribute(title) ?? "",
        // For the first seconds after Start generation, before any "NN%" shows, a new video tile is titled with the
        // prompt itself and has no thumbnail; then it takes a short title of Flow's own and counts up; finished, it
        // has its thumbnail (watched live 2026-10-16, a 4 s clip: prompt title at 9 s, "0%" at 12 s, 100% at 34 s,
        // thumbnail at 35 s). The old test - no "NN%" means done - took the tile in those first seconds and lost a
        // user's clip. A video without its thumbnail counts as busy.
        busy:
          /\d+%/.test((t as HTMLElement).innerText) ||
          (!!t.querySelector(sel.videoTile) && !t.querySelector(sel.videoReady)),
      }));
    },
    [ui.TILE_ID_JS, ui.SEL, ui.ATTR.title] as const,
  );
  const fresh = newTileFlags(tiles.map((t) => t.id), before);
  const ours = tiles.filter((t, i) => fresh[i] && t.id && !t.label.startsWith("fm-") && !t.busy && (!kind || t.kind === kind));
  return [...new Set(ours.map((t) => t.id!))];
}

/**
 * Which tiles (listed newest first, as the grid shows them) were not there `before`. A video at rest is known only by
 * "title:<its title>", and Flow reuses titles ("Woman climbing granite wall" twice), so this counts copies instead of
 * asking "was this id seen": the oldest copies are matched against `before` from the bottom up, and any copy left over
 * at the top is new. With a plain includes() a new take that shared an older clip's title was never seen, and the job
 * waited out its 12 minutes on a finished, paid clip (found by the fake-Flow fixture, 2026-12-01).
 */
export function newTileFlags(ids: (string | undefined)[], before: string[]): boolean[] {
  const left = new Map<string, number>();
  for (const id of before) left.set(id, (left.get(id) ?? 0) + 1);
  const fresh = ids.map(() => true);
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i];
    if (id && (left.get(id) ?? 0) > 0) {
      left.set(id, left.get(id)! - 1);
      fresh[i] = false;
    }
  }
  return fresh;
}

async function waitForNewMedia(page: Page, before: string[], count: number, timeoutMs: number, job?: Job, kind?: MediaKind): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let retriesLeft = job?.params.retries ?? 1;
  let failures = 0;
  let seen = "";
  while (Date.now() < deadline) {
    await pause(page, 2000);
    const fresh = await freshMedia(page, before, kind);
    // New tiles are listed first, so anything beyond the requested count is not ours.
    if (fresh.length >= count) {
      const picked = fresh.slice(0, count);
      // A video has no media id and is tracked by its title, which Flow may still change right after finishing: take
      // it only once the same titles show twice running, or the download looks for a name that no longer exists.
      const settled = !picked.some((id) => id.startsWith("title:")) || picked.join("|") === seen;
      if (settled) return picked;
      seen = picked.join("|");
      if (job) job.progress = "Flow is finishing the video";
      continue;
    }
    const progress = await page.evaluate(
      (tile) => [...document.querySelectorAll(tile)].slice(0, 8).map((t) => (t as HTMLElement).innerText.match(/\d+%/)?.[0]).filter(Boolean),
      ui.SEL.tile,
    );
    if (job) job.progress = progress.join(", ") || undefined;
    const errors = progress.length ? 0 : await newErrorTiles(page, before);
    if (!errors) continue;
    failures += errors;
    const reason = await errorReason(page);
    if (POLICY.test(reason)) {
      const hint = /prominent|public figure|celebrit/i.test(reason)
        ? " Flow thinks a face in this scene looks like a real, well-known person, usually one from an uploaded photo or a character made from one. Retrying will not change that: use a character drawn from a description (flow_character with `describe`) instead."
        : /third[- ]party content|content provider/i.test(reason)
          ? " Flow will not build on material it takes for someone else's content: usually an attached video or image (a film clip, a cartoon in a known studio's style, a branded product). Retrying will not change that: attach your own footage or a free Nano Banana still instead, or leave the reference out."
          : " Retrying the same prompt will not change that.";
      if (job) job.credits = 0;
      throw new Error(`Flow refused this generation on policy grounds: "${reason}" Nothing was charged.${hint}`);
    }
    if (retriesLeft > 0) {
      retriesLeft--;
      if (job) job.progress = "Flow failed, retrying";
      const retried = await retryErrorTile(page, ui.firstErrorTile(page));
      if (retried) continue;
    }
    if (fresh.length) return fresh;
    // Flow says on the tile that a failed generation is not charged; the quote read before it must not stand as spent.
    if (job) job.credits = 0;
    throw new Error(`Flow failed this generation ${failures} time(s) ("${reason || "Sorry, this image/video failed to generate"}"). Nothing was charged. Try again later or reword the prompt.`);
  }
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Flow to finish.`);
}

async function openSettings(page: Page): Promise<void> {
  const probe = ui.settingsProbe(page);
  // Some accounts get an agent-first composer with no generation-settings button at all (#24, #18: it is missing, or
  // present but display:none). Say so at once instead of timing out after 30 s on a button the user cannot see.
  if (!(await probe.isVisible().catch(() => false)) && !(await ui.settingsTrigger(page).isVisible().catch(() => false))) {
    await closeAgentSidePanel(page);
    await ui.settingsTrigger(page).waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
    if (!(await ui.settingsTrigger(page).isVisible().catch(() => false))) {
      throw new Error(
        "Flow shows its agent-first composer here: there is no generation-settings button (model, aspect, length) to drive. flow-mcp does not support that layout yet (upstream issue #24). flow_agent_images may still work; otherwise nothing was generated and no credits were spent.",
      );
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await probe.isVisible().catch(() => false)) return;
    await ui.settingsTrigger(page).click({ timeout: 8000 });
    await probe.waitFor({ state: "visible", timeout: 3000 }).catch(() => {});
  }
  if (!(await probe.isVisible().catch(() => false))) throw new Error("Could not open Flow's generation settings popover.");
}

async function pickRadio(page: Page, name: string | RegExp): Promise<void> {
  const radio = ui.radio(page, name);
  // The Escape that closes the model menu when no model change is needed can close the whole settings popover with
  // it (a brand-new project already on the newest Nano Banana: "Flow has no "x2" option"), so reopen it and look again.
  if (!(await radio.isVisible().catch(() => false))) await openSettings(page).catch(() => undefined);
  if (!(await radio.isVisible().catch(() => false))) {
    throw new Error(`Flow has no "${name}" option for the current mode/model.`);
  }
  if (!(await radio.isChecked())) {
    await radio.click();
    await pause(page, 500);
  }
}

// Image jobs use the newest Nano Banana unless another model is named (the user's call, 2026-10-13: "should always
// default to latest"). The menu then held Nano Banana Pro, 2 Lite and 2.1 - the plain "Nano Banana 2" was gone, and
// asking for it by name picked whichever came first. The newest is the highest version number that is not a Lite model,
// read from Flow's own menu, so a later 2.2 or 3 is picked with no code change.
export const LATEST_IMAGE_MODEL = "latest";
const LEGACY_IMAGE_MODEL = /^\s*(nano banana( 2)?|latest)?\s*$/i;
export function newestNanoBanana(names: string[]): number {
  const version = (n: string) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = version(n);
    if (!v || /\blite\b/i.test(n)) return;
    const b = best < 0 ? undefined : version(names[best])!;
    const newer = !b || v.some((x, k) => x !== (b[k] ?? 0) && v.slice(0, k).every((y, j) => y === (b[j] ?? 0)) && x > (b[k] ?? 0));
    if (newer) best = i;
  });
  return best;
}

async function pickModel(page: Page, model: string): Promise<void> {
  const button = ui.modelMenuButton(page);
  const latest = model === LATEST_IMAGE_MODEL;
  if (!latest && (await button.innerText()).toLowerCase().includes(model.toLowerCase())) return;
  await button.click();
  const items = ui.menuItems(page);
  await items.first().waitFor({ state: "visible", timeout: 5000 });
  const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const index = latest ? newestNanoBanana(names) : names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
  const shown = (await button.innerText()).replace(/\s+/g, " ");
  if (index < 0 || (latest && shown.includes(names[index]))) {
    // Nothing to change (already the newest, or no numbered Nano Banana here at all): close the menu, pick nothing.
    await page.keyboard.press("Escape");
    await clearBackdrops(page);
    if (index < 0 && !latest) throw new Error(`Model "${model}" not found. Available here: ${names.join(", ")}`);
    return;
  }
  await items.nth(index).click();
  await pause(page, 700);
}

// Omni 1.1 Flash offers 4s/6s/8s/10s radios. Omni 1.2 Flash (2026-11-21) has a "Length" slider instead: an
// <input type=range> 0..12 that reads "Length 3 Sec" .. "Length 15 Sec" in the popover. The slider's own value is not
// in seconds, so it is moved by keys from its first step and the popover's own "<N> Sec" text is checked.
async function pickDuration(page: Page, seconds: number): Promise<void> {
  const slider = ui.lengthSlider(page);
  if (!(await slider.isVisible().catch(() => false))) return pickRadio(page, ui.RADIO.seconds(seconds));
  const pane = ui.settingsPopover(page).last();
  const shown = async () => Number(ui.LENGTH_SECONDS.exec(await pane.innerText().catch(() => ""))?.[1] ?? NaN);
  await slider.focus();
  await page.keyboard.press("Home");
  await pause(page, 300);
  const min = await shown();
  const steps = Number(await slider.getAttribute("max")) - Number(await slider.getAttribute("min"));
  if (Number.isNaN(min) || seconds < min || seconds > min + steps) {
    throw new Error(`This model's clips run ${Number.isNaN(min) ? "a different range" : `${min} to ${min + steps} s`}; ${seconds} s is not one of them.`);
  }
  for (let i = 0; i < seconds - min; i++) await page.keyboard.press("ArrowRight");
  await pause(page, 500);
  if ((await shown()) !== seconds) throw new Error(`Flow's length slider did not land on ${seconds} s (it shows ${await shown()} s).`);
}

// Applies the scene settings and returns the credit cost Flow quotes for them.
// One Escape does not always shut the settings popover (2026-10-30: it stayed open after a run and its credit label
// swallowed the next click on the prompt box, so flow_character timed out). Check it is gone, and try again.
async function closeSettings(page: Page): Promise<void> {
  const popover = ui.settingsPopover(page);
  for (let i = 0; i < 3; i++) {
    if (!(await popover.count())) return;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await page.keyboard.press("Escape");
    await pause(page, 400);
  }
  if (await popover.count()) await ui.settingsTrigger(page).click({ timeout: 5000 }).catch(() => undefined);
}

async function applySettings(page: Page, job: Job): Promise<number> {
  const s = job.params;
  const framesMode = Boolean(s.first_frame || s.last_frame);
  await openSettings(page);
  await pickRadio(page, s.type === "image" ? ui.RADIO.image : ui.RADIO.video);
  if (s.type === "video") await pickRadio(page, framesMode ? ui.RADIO.frames : ui.RADIO.ingredients);
  if (s.aspect_ratio) await pickRadio(page, s.aspect_ratio);
  const model = s.type === "image" && LEGACY_IMAGE_MODEL.test(s.model ?? "") ? LATEST_IMAGE_MODEL : s.model;
  if (model) await pickModel(page, model);
  if (s.type === "video" && s.resolution) await pickRadio(page, ui.RADIO.resolution(s.resolution));
  // A video ingredient sets the length itself (the slider disappears), so a duration is not picked then.
  if (s.type === "video" && s.duration && !s.reference_videos?.length) await pickDuration(page, s.duration);
  await pickRadio(page, ui.RADIO.variants(s.variants ?? 1));
  await pause(page, 600);
  // The quote is "<N> credits". Low balances add an "Add AI credits" banner link that the old /credits?$/ also matched.
  const costText = await ui.creditQuote(page).innerText();
  const cost = Number(costText.match(/\d+/)?.[0] ?? NaN);
  await closeSettings(page);
  if (Number.isNaN(cost)) throw new Error(`Could not read the credit cost from Flow ("${costText}").`);
  return cost;
}

const ASSET_PREFIX = "asset:";
const VIDEO_EXT = /\.(mp4|mov|webm|m4v)$/i;

// Waits for THIS upload by its own name until Flow has finished processing it (its picture carries a media id), so
// a half-processed upload can never be taken for the next generation's result.
async function waitForUpload(page: Page, name: string, timeoutMs: number): Promise<void> {
  // Images get a data-media-id once processed and keep their file name as the title. An uploaded VIDEO (mapped
  // 2026-11-29) is titled WITHOUT its extension ("fm-7e2affff-vref1") and, once processed, its tile holds a <video>
  // and no image or media id; a "NN%" shows while it processes.
  const isVideo = VIDEO_EXT.test(name);
  const tile = ui.uploadTile(page, isVideo ? name.replace(VIDEO_EXT, "") : name, isVideo);
  await tile
    .first()
    .waitFor({ state: "attached", timeout: timeoutMs })
    .catch(() => {
      throw new Error(`Flow did not finish processing the upload "${name}" within ${Math.round(timeoutMs / 1000)}s.`);
    });
  await pause(page, 1000);
}

// Uploads under a unique filename so the asset can be picked unambiguously afterwards.
// "asset:<name>" refers to something already in the Flow project (image, video, character) and skips the upload.
async function uploadAsset(page: Page, job: Job, file: string, label: string): Promise<string> {
  if (file.startsWith(ASSET_PREFIX)) return file.slice(ASSET_PREFIX.length).trim();
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const name = `fm-${job.id}-${label}${extname(file).toLowerCase()}`;
  const staged = join(mkdtempSync(join(tmpdir(), "flow-mcp-")), name);
  copyFileSync(file, staged);
  await scrollToTop(page);
  await ui.addMediaMenu(page).click();
  const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
  await ui.uploadMenuItem(page).click();
  await (await chooser).setFiles(staged);
  await answerRightsDialog(page, name, job);
  await waitForUpload(page, name, 90_000).catch((err) => {
    throw VIDEO_EXT.test(name) ? new Error(`The video "${name}" did not appear in Flow (was the rights question cancelled?). Nothing was spent.`) : err;
  });
  // Flow titles an uploaded video without its extension, and the pickers list it under that title.
  return VIDEO_EXT.test(name) ? name.replace(VIDEO_EXT, "") : name;
}

// Uploading a VIDEO opens "Rights to use this video" (Cancel / I agree / I agree, do not show again), mapped
// 2026-11-29. Saying the user holds the rights is the user's statement to make, never ours: flow-mcp never presses
// I agree. With the Flow window visible it WAITS for the user to answer it there (FLOW_MCP_RIGHTS_WAIT_MS, default
// 2 minutes) and carries on; headless, or when nobody answers, it cancels and says how to answer it once.
async function answerRightsDialog(page: Page, name: string, job?: Job): Promise<void> {
  const dialog = ui.rightsDialog(page);
  if (!(await dialog.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false))) return;
  const refuse = (why: string) =>
    new Error(
      `Flow asks you to confirm you have the rights to the video you upload ("${name}"), and only you can answer that${why}. ` +
        `In the Flow window, answer it when it appears (choose "I agree, do not show again" so it stops asking), or upload any video once yourself (+ -> Upload) and answer it there. ` +
        `Or pass a video that is already in the project as "asset:<title>". Nothing was spent.`,
    );
  if ((await runningMode()) !== "visible") {
    await ui.cancelButton(dialog).click().catch(() => undefined);
    throw refuse(" (the Flow Chrome is headless, so there is no window to answer it in)");
  }
  const waitMs = Number(process.env.FLOW_MCP_RIGHTS_WAIT_MS ?? 120_000);
  const before = job?.progress;
  if (job) job.progress = "waiting for you: answer Flow's 'Rights to use this video' question in the Flow window";
  await page.bringToFront().catch(() => undefined);
  const answered = await dialog.waitFor({ state: "hidden", timeout: waitMs }).then(() => true, () => false);
  if (job) job.progress = before;
  if (!answered) {
    await ui.cancelButton(dialog).click().catch(() => undefined);
    throw refuse(` (nobody answered it within ${Math.round(waitMs / 1000)} s)`);
  }
  // Cancel also closes it; then the upload never appears, and the caller's wait for the tile says so.
}

// The frame pickers attach on click; the ingredients picker only previews and needs "Add to prompt".
// Option names are "<asset name>" or "<asset name> Image|Video", so match on the prefix.
export async function attachAsset(page: Page, opener: Locator, assetName: string): Promise<void> {
  const list = ui.assetList(page);
  const all = ui.pickerTab(page, ui.TAB.all);
  const shows = (l: Locator, ms: number) => l.waitFor({ state: "visible", timeout: ms }).then(() => true, () => false);
  // Twice on 2026-10-09 (a character, then an uploaded still) the click on the opener produced no picker at all, and
  // the job died waiting for it. It never reproduced when replayed, so it was something transient in the way - most
  // likely the upload menu still closing. Like the settings popover, the picker gets three tries, with Escape in
  // between to clear whatever caught the click. The Start/End frame pickers have no tabs, hence list OR All tab.
  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt++) {
    if (attempt) {
      await page.keyboard.press("Escape");
      await pause(page, 800);
    }
    await opener.click();
    opened = await Promise.race([shows(list, 5000), shows(all, 5000)]);
  }
  if (!opened) throw new Error(`Flow's media picker did not open (three tries) while attaching "${assetName}". Nothing was generated.`);
  // The picker reopens on whichever tab was used last (Characters, after a character), so start from All each time.
  if ((await all.isVisible().catch(() => false)) && (await all.getAttribute(ui.ATTR.selected)) !== "true") {
    await all.click();
    await pause(page, 1000);
  }
  await list.waitFor({ state: "visible", timeout: 10_000 });
  let option = ui.optionByName(list, assetName);
  // Voices, characters and avatars live behind their own tabs, so look there when "All" does not have it.
  if (!(await option.isVisible().catch(() => false))) {
    for (const tab of ui.TAB.fallbacks) {
      const t = ui.pickerTab(page, tab);
      if (!(await t.isVisible().catch(() => false))) continue;
      await t.click();
      await pause(page, 1200);
      option = ui.optionByName(list, assetName);
      if (await option.isVisible().catch(() => false)) break;
    }
  }
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click();
  const add = ui.addToPrompt(page);
  if (await add.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false)) await add.click().catch(() => {});
  await list.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 500);
}

// The picker shows the selected video's trim as two clock readings, "mm:ss:ff" (24 frames a second): start, end.
const clockSeconds = (t: string) => {
  const [m, sec, f] = t.split(":").map(Number);
  return m * 60 + sec + f / 24;
};

// Trim handles (mapped 2026-11-29) are div[role=slider] "Trim start" / "Trim end" with aria-valuenow in seconds, but
// those numbers lag and get mixed up while dragging; the clock readings are what Flow uses. Arrow keys do NOT move
// them (they moved the picker's tabs), so they are dragged with the mouse and the clock is checked after each drag.
async function setTrim(page: Page, from: number | undefined, to: number | undefined): Promise<{ from: number; to: number }> {
  const startH = ui.trimStart(page);
  const endH = ui.trimEnd(page);
  await endH.waitFor({ state: "visible", timeout: 10_000 });
  const clocks = async () => (await ui.trimClocks(page).allInnerTexts()).map(clockSeconds);
  const length = Number(await endH.getAttribute(ui.ATTR.valueMax)) || (await clocks())[1];
  const a = Math.max(0, Math.min(from ?? 0, length));
  const b = Math.max(a, Math.min(to ?? length, length));
  const s0 = await startH.boundingBox();
  const e0 = await endH.boundingBox();
  if (!s0 || !e0) throw new Error("Flow's trim handles are not on screen.");
  const pps = (e0.x - s0.x) / length;
  const drag = async (h: Locator, dx: number) => {
    const box = await h.boundingBox();
    if (!box || Math.abs(dx) < 0.5) return;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + dx, y, { steps: 12 });
    await page.mouse.up();
    await pause(page, 500);
  };
  for (let i = 0; i < 3; i++) {
    const [now] = await clocks();
    if (Math.abs(now - a) <= 0.1) break;
    await drag(startH, (a - now) * pps);
  }
  for (let i = 0; i < 3; i++) {
    const [, now] = await clocks();
    if (Math.abs(now - b) <= 0.1) break;
    await drag(endH, (b - now) * pps);
  }
  const [gotA, gotB] = await clocks();
  if (Math.abs(gotA - a) > 0.25 || Math.abs(gotB - b) > 0.25) {
    throw new Error(`Flow's trim landed on ${gotA.toFixed(2)}-${gotB.toFixed(2)} s instead of ${a.toFixed(2)}-${b.toFixed(2)} s. Nothing was generated.`);
  }
  return { from: gotA, to: gotB };
}

// A video ingredient: Videos tab -> the video (its preview shows Play, the trim handles and the clock) -> trim ->
// Add to prompt. Clicking an option that is ALREADY previewed attaches it at once, untrimmed, so only an option that
// is not previewed yet is clicked.
export async function attachVideo(page: Page, assetName: string, from?: number, to?: number): Promise<{ from: number; to: number }> {
  const opener = ui.addIngredients(page);
  const list = ui.assetList(page);
  const videos = ui.pickerTab(page, ui.TAB.videos);
  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt++) {
    if (attempt) {
      await page.keyboard.press("Escape");
      await pause(page, 800);
    }
    await opener.click();
    opened = await videos.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false);
  }
  if (!opened) throw new Error(`Flow's media picker did not open (three tries) while attaching the video "${assetName}". Nothing was generated.`);
  await videos.click();
  await pause(page, 1200);
  // Flow's asset search is not dependable (it answered "No assets found." for a title it had found a minute earlier)
  // and it keeps its text between openings, so: empty it, look in the list itself (scrolling it), and only then search.
  const search = ui.searchAssets(page);
  const searchable = await search.isVisible().catch(() => false);
  if (searchable && (await search.inputValue().catch(() => ""))) {
    await search.fill("");
    await pause(page, 1200);
  }
  const option = ui.optionByName(list, assetName);
  const found = async () => (await option.count()) > 0;
  await list.waitFor({ state: "visible", timeout: 10_000 }).catch(() => undefined);
  for (let i = 0; i < 12 && !(await found()); i++) {
    await list.evaluate((el) => el.scrollBy(0, el.clientHeight)).catch(() => undefined);
    await pause(page, 600);
  }
  if (!(await found()) && searchable) {
    await search.fill(assetName);
    await pause(page, 1500);
  }
  await option.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
  await option.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {
    throw new Error(`No video named "${assetName}" in this Flow project (Videos tab). Nothing was generated.`);
  });
  // The previewed option is marked by the class asset-item-active (aria-selected stays "false"); the tab previews its
  // first video and a search previews its only match, so both are already active.
  const dbg = (m: string) => process.env.FLOW_MCP_DEBUG && console.error(`[attachVideo] ${m}`);
  dbg(`option class "${await option.getAttribute("class")}", options ${await ui.options(list).count()}`);
  if (!ui.PREVIEWED_CLASS.test((await option.getAttribute("class")) ?? "")) {
    dbg("clicking option");
    await option.click();
    await pause(page, 2000);
  }
  let span = { from: 0, to: 0 };
  dbg(`list visible ${await list.isVisible().catch(() => false)}`);
  if (await list.isVisible().catch(() => false)) {
    span = await setTrim(page, from, to);
    await ui.addToPrompt(page).click();
  }
  await list.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 500);
  return span;
}

// "Clear prompt" empties the text but did not reliably take ingredient chips away (one stayed, 2026-11-29). A chip
// shows a cancel icon on a real pointer hover, and a click then removes it.
export async function removeIngredientChips(page: Page): Promise<void> {
  const chips = ui.ingredientChips(page);
  for (let i = 0; i < 8 && (await chips.count()); i++) {
    const box = await chips.first().boundingBox();
    if (!box) break;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await pause(page, 500);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await pause(page, 700);
  }
}

// After a video ingredient is attached Flow drops the Length slider ("Length based on ingredient · 7s") and quotes for
// the trimmed length, so the quote taken before attaching was for the wrong clip.
export async function quoteNow(page: Page): Promise<{ credits: number; seconds?: number }> {
  await openSettings(page);
  const costText = await ui.creditQuote(page).innerText();
  const lengthText = await ui.ingredientLength(page).innerText().catch(() => "");
  await closeSettings(page);
  const credits = Number(costText.match(/\d+/)?.[0] ?? NaN);
  if (Number.isNaN(credits)) throw new Error(`Could not read the credit cost from Flow ("${costText}").`);
  const seconds = Number(lengthText.match(/(\d+)\s*s\b/)?.[1] ?? NaN);
  return { credits, ...(Number.isNaN(seconds) ? {} : { seconds }) };
}

async function typePrompt(page: Page, prompt: string): Promise<void> {
  const box = ui.promptBox(page);
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  // Enter submits in Flow, so the prompt goes in as a single line.
  await page.keyboard.type(prompt.replace(/\s*\n+\s*/g, " ").trim(), { delay: 8 });
  await pause(page, 500);
}

export type DownloadQuality = "original" | "upscaled";

export async function downloadMedia(page: Page, mediaId: string, targetStem: string, quality: DownloadQuality = "original"): Promise<string[]> {
  // A tile that has just finished rendering is still settling and the grid re-renders around it, so give it a moment.
  await scrollToTop(page);
  await pause(page, 2500);
  const tile = ui.mediaTile(page, mediaId);
  await tile.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
    throw new Error(
      `The finished file is in Flow but could not be found again in the grid${mediaId.startsWith("title:") ? ` (looked for "${mediaId.slice(6)}")` : ""}. ` +
        `Nothing is lost: flow_download fetches it by its title without spending credits again.`,
    );
  });
  // Grab the title NOW, while the id still resolves, so the download can re-find this exact tile later even if the
  // virtualised grid unmounts and remounts it between steps.
  const title = (await tile.getAttribute(ui.ATTR.title).catch(() => null)) ?? undefined;
  return downloadTile(page, tileByIdOrTitle(page, mediaId, title), targetStem, quality);
}

type TileResolver = () => Promise<Locator>;

// Re-finds the tile on every attempt instead of trusting one handle that may have been unmounted by the virtual grid:
// by id first, then by title. NOT a confirmed root cause for the post-generation download failures - the failure has
// never reproduced on a settled tile - but it removes one whole class of staleness, and the menu dump below is what
// will actually explain the next one. An empty "Untitled Scene" placeholder holds no media and its menu has no
// Download, so :has([src]) makes sure we never grab one by title.
function tileByIdOrTitle(page: Page, id: string, title?: string): TileResolver {
  return async () => {
    const byId = ui.mediaTile(page, id);
    if (await byId.count()) return byId;
    if (title) {
      const byTitle = ui.tileByTitleWithMedia(page, title);
      if (await byTitle.count()) return byTitle;
    }
    throw new Error(
      `The finished tile is no longer in the grid${title ? ` ("${title}")` : ""}. The media is still in Flow: flow_download fetches it without spending credits again.`,
    );
  };
}

const DOWNLOAD_DIR = join(HOME_DIR, "downloads");
let downloadsReady = false;

// Playwright keeps a download in a per-connection temp file it can delete from under us; pointing Chrome itself at a
// directory we own makes the bytes ours the moment they land.
async function useOwnDownloadDir(page: Page): Promise<void> {
  // Setting this once per process was not enough: another CDP client attaching resets it browser-wide, and Chrome
  // quietly goes back to ~/Downloads. Every file we "could not download" tonight was sitting there the whole time,
  // so this is re-asserted before every single download rather than cached behind a flag.
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: DOWNLOAD_DIR, eventsEnabled: true }).catch(() => {});
  downloadsReady = true;
}

// Chrome's own Downloads folder, where files land whenever the override above has been reset out from under us.
const SYSTEM_DOWNLOADS = join(homedir(), "Downloads");

// Everything already sitting in either folder, so a new arrival can be told apart from what was there before.
export function downloadsNow(): Set<string> {
  const seen = new Set<string>();
  for (const dir of [DOWNLOAD_DIR, SYSTEM_DOWNLOADS]) if (existsSync(dir)) for (const f of readdirSync(dir)) seen.add(`${dir}/${f}`);
  return seen;
}

// What Flow ever hands back: stills, clips, GIFs and ZIPs of takes or collections. Anything else in ~/Downloads is not ours.
const FLOW_KINDS = new Set([".jpeg", ".png", ".webp", ".mp4", ".gif", ".zip"]);

// New, finished files in one folder since `before`.
function arrivals(dir: string, before: Set<string>, since: number): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const f of readdirSync(dir)) {
    if (before.has(`${dir}/${f}`) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
    const path = join(dir, f);
    try {
      const st = statSync(path);
      if (st.isFile() && st.mtimeMs >= since) out.push(path);
    } catch {
      // Gone between the listing and the stat: not ours either way.
    }
  }
  return out;
}

// Waits for a file to finish arriving in our download directory and returns it.
// ~/Downloads is only a fallback, and it belongs to the user (#28): two PDFs downloaded in another browser during a run
// were taken as results, MOVED out of ~/Downloads and saved as scene-02.bin. So from there a file is accepted only when
// its bytes are a kind Flow sends, it appeared after the download began, and it is COPIED - the user's file stays put.
export async function waitForDownloadedFile(page: Page, before: Set<string>, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const since = Date.now() - 2_000;
  let stable: { path: string; size: number } | undefined;
  while (Date.now() < deadline) {
    // Every quarter second: an image is there in well under a second, and a size that held still across two checks
    // still proves Chrome has finished writing it.
    await pause(page, 250);
    // Our own folder first; Chrome's folder only when nothing has arrived in ours.
    const own = arrivals(DOWNLOAD_DIR, before, since);
    const candidates = own.length ? own : arrivals(SYSTEM_DOWNLOADS, before, since);
    for (const path of candidates) {
      const size = statSync(path).size;
      if (stable?.path === path && stable.size === size && size > 0) {
        if (own.length) return path;
        if (!FLOW_KINDS.has(extensionOf(path))) {
          before.add(`${SYSTEM_DOWNLOADS}/${basename(path)}`);
          continue;
        }
        mkdirSync(DOWNLOAD_DIR, { recursive: true });
        const copy = join(DOWNLOAD_DIR, `from-downloads-${Date.now()}-${basename(path).replace(/[^\w.-]+/g, "_")}`);
        copyFileSync(path, copy);
        return copy;
      }
      stable = { path, size };
    }
  }
  throw new Error("Flow started the download but no file arrived in either the tool's folder or ~/Downloads.");
}

// Flow's prompt box floats over the bottom of the grid, so in a short window a tile scrolled "into view" can still
// sit under it, and a press there lands on the prompt box (mapped live 2026-11-29 on a 929x917 Windows window: the
// second Ctrl+click of a selection hit div.ingredient-bar-container, so batches would not go into their collection).
// Scrolls the grid until the point we mean to press really belongs to the tile, and returns that point.
async function clearPoint(page: Page, tile: Locator, at = 0.4): Promise<{ x: number; y: number } | undefined> {
  await tile.scrollIntoViewIfNeeded().catch(() => {});
  for (let attempt = 0; attempt < 4; attempt++) {
    const box = await tile.boundingBox();
    if (!box) return undefined;
    const point = { x: box.x + box.width / 2, y: box.y + box.height * at };
    const ours = await tile
      .evaluate((t, p) => {
        const hit = document.elementFromPoint(p.x, p.y);
        return !!hit && t.contains(hit);
      }, point)
      .catch(() => false);
    if (ours) return point;
    // Bring the tile up to just under the top bar, well clear of the prompt box.
    await ui.scrollGridBy(page, Math.round(box.y - 140));
    await pause(page, 400);
  }
  return undefined;
}

// Flow reveals a tile's controls on a genuine pointer move, so the mouse is driven to the tile itself.
async function hoverTile(page: Page, tile: Locator, settleMs = 900): Promise<void> {
  const point = await clearPoint(page, tile, 0.5);
  if (point) await page.mouse.move(point.x, point.y);
  else await tile.hover();
  await pause(page, settleMs);
}

// Chrome's "allowAndName" writes each download under a bare id with NO extension, so there is nothing to copy from
// the filename and everything was landing as .mp4 - including stills, which arrived as clip-01.mp4. Read the first
// bytes instead and name the file after what it actually is.
function extensionOf(file: string): string {
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpeg";
  if (head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG") return ".png";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (head.subarray(4, 8).toString("latin1") === "ftyp") return ".mp4";
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return ".gif";
  // Flow hands back a ZIP when one tile holds several takes (a generation made at x2-x4): the takes come bundled.
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  // Anything else is unknown. Naming it .mp4 (the old fallback) made two ZIPs look like broken videos and broke a cut.
  return ".bin";
}

// Unpacks a multi-take ZIP into <stem>.mp4, <stem>-v2.mp4, ... - the same names a multi-variant generation gets - so
// every take is usable instead of one unplayable archive. The ZIP is kept beside them, renamed, in case it is wanted.
function unpackTakes(zip: string, targetStem: string): string[] {
  const work = mkdtempSync(join(tmpdir(), "flow-takes-"));
  const out: string[] = [];
  try {
    const takes = extractZip(zip, work).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const [i, path] of takes.entries()) {
      const dest = `${targetStem}${i ? `-v${i + 1}` : ""}${extensionOf(path)}`;
      renameSync(path, dest);
      out.push(dest);
    }
  } finally {
    // Every multi-take download used to leave its empty flow-takes-* folder in the temp dir.
    rmSync(work, { recursive: true, force: true });
  }
  renameSync(zip, `${targetStem}-takes.zip`);
  if (!out.length) throw new Error("Flow sent a ZIP with nothing usable inside it.");
  return out;
}

// ---- Collections: the whole batch in ONE download (mapped live 2026-11-07, the user's idea) ----------------------
// Left menu "Library" -> `Create collection` adds an entry to list "Collections" with a textbox "Rename item".
// Cmd+click (Ctrl elsewhere - not checked on a PC) selects grid tiles (an inner ".selected"); dragging one of them
// with the key still held drops the whole selection on a collection entry. That MOVES the images out of All media
// into the collection, which also shows in the grid as a <flow-collection-tile>. In the collection's own view
// (/project/<id>/collection/<uuid>) the top bar's `More options` has `Download collection`: one ZIP of the originals,
// each named "<title with _>_<first 8 characters of its media id>.jpg". 1 image came down in 1.2 s.
const SELECT_KEY = process.platform === "darwin" ? "Meta" : "Control";

export class CollectionError extends Error {}

async function ensureCollection(page: Page, name: string): Promise<Locator> {
  const entry = ui.collectionEntry(page, name);
  if (await entry.isVisible().catch(() => false)) return entry;
  if (await entry.count().catch(() => 0)) {
    // It exists but the Library section is folded away.
    await ui.toggleLibrary(page).click({ timeout: 4000 }).catch(() => {});
    await leaveSideMenu(page);
    await pause(page, 600);
    if (await entry.isVisible().catch(() => false)) return entry;
  }
  const create = ui.createCollection(page);
  if (!(await create.isVisible().catch(() => false)))
    throw new CollectionError('Flow\'s left-hand menu shows no "Create collection" button, so the images could not be gathered into one download.');
  await create.click({ timeout: 5000 });
  const box = ui.renameItemBox(page);
  await box.waitFor({ state: "visible", timeout: 8000 }).catch(() => {
    throw new CollectionError("Flow made a collection but offered no name box for it.");
  });
  await box.fill(name);
  await box.press("Enter");
  await leaveSideMenu(page);
  await pause(page, 1000);
  if (!(await entry.isVisible().catch(() => false))) throw new CollectionError(`The new collection "${name}" does not show in Flow's left-hand menu.`);
  return entry;
}

const isSelected = (tile: Locator) => ui.selectedMark(tile).count().then((n) => n > 0, () => false);

async function selectClick(page: Page, tile: Locator): Promise<void> {
  // Upper middle of the tile: clear of the hover buttons in the corners and the title along the bottom - and never
  // under the prompt box.
  const point = await clearPoint(page, tile);
  if (!point) return;
  await page.mouse.move(point.x, point.y);
  await pause(page, 120);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await pause(page, 220);
}

// Selects exactly these tiles (anything selected before is let go first) and returns the last one selected, which is
// on screen and becomes the drag handle.
async function selectTiles(page: Page, ids: string[]): Promise<string | undefined> {
  for (const tile of await ui.selectedTiles(page).all()) {
    const id = await tile.evaluate((t, js) => (eval(js) as (t: Element) => string | undefined)(t), ui.TILE_ID_JS).catch(() => undefined);
    if (!id || !ids.includes(id)) await selectClick(page, tile);
  }
  await scrollToTop(page);
  const left = new Set(ids);
  let last: string | undefined;
  for (let step = 0; step < 200 && left.size; step++) {
    for (const id of [...left]) {
      const tile = ui.mediaTile(page, id);
      if (!(await tile.count())) continue;
      if (!(await isSelected(tile))) await selectClick(page, tile);
      if (await isSelected(tile)) {
        left.delete(id);
        last = id;
      }
    }
    if (!left.size) break;
    const moved = await ui.scrollGridDown(page);
    if (!moved) break;
    await pause(page, 700);
  }
  // The handle has to be on screen for the drag.
  if (last) await ui.mediaTile(page, last).scrollIntoViewIfNeeded().catch(() => {});
  return last;
}

async function dragSelectionTo(page: Page, handle: string, entry: Locator): Promise<void> {
  const start = await clearPoint(page, ui.mediaTile(page, handle));
  const target = await entry.boundingBox();
  if (!start || !target) throw new CollectionError("The images or the collection were not on screen for the drag.");
  const { x, y } = start;
  await page.mouse.move(x, y);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 8, { steps: 4 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
  await pause(page, 500);
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await pause(page, 1500);
}

// Media ids inside the open collection view (small, but walked like the grid in case it is long).
async function idsInView(page: Page): Promise<Set<string>> {
  const ids = new Set<string>();
  await scrollToTop(page);
  for (let step = 0; step < 100; step++) {
    for (const id of await mediaIds(page)) ids.add(id);
    const moved = await ui.scrollGridDown(page);
    if (!moved) break;
    await pause(page, 600);
  }
  return ids;
}

async function openCollection(page: Page, name: string): Promise<void> {
  await ensureProjectGrid(page);
  const entry = await ensureCollection(page, name);
  await entry.click({ timeout: 5000 });
  await leaveSideMenu(page);
  await page.waitForURL(/\/collection\//, { timeout: 15_000 }).catch(() => {
    throw new CollectionError(`Flow did not open the collection "${name}".`);
  });
  await pause(page, 2500);
}

// In the collection's own view: top bar More options -> Download collection -> one ZIP.
async function downloadOpenCollection(page: Page, timeoutMs: number): Promise<string> {
  await useOwnDownloadDir(page);
  await page.mouse.move(2, 2); // no tile toolbar may be showing: tiles have their own "More options"
  // Flow hides its top bar once the grid is scrolled, and counting the collection scrolls it.
  await scrollToTop(page);
  await pause(page, 600);
  const before = downloadsNow();
  // The top bar's own button lives in <flow-more-options-menu>; every tile in the collection also carries a hidden
  // "More options", and .first() picked one of those once the collection held 20 (click timed out).
  await ui.topBarMoreOptions(page).click({ timeout: 8000 });
  const item = ui.downloadCollectionItem(page);
  if (!(await item.waitFor({ state: "visible", timeout: 6000 }).then(() => true, () => false))) {
    await page.keyboard.press("Escape").catch(() => {});
    throw new CollectionError('The collection\'s menu has no "Download collection".');
  }
  await item.click();
  const zip = await waitForDownloadedFile(page, before, timeoutMs).catch(() => {
    throw new CollectionError("Flow was asked for the collection's ZIP but no file arrived.");
  });
  if (extensionOf(zip) !== ".zip") throw new CollectionError(`Flow's collection download was not a ZIP (${extensionOf(zip)}).`);
  return zip;
}

// Unpacks a collection ZIP. With `wanted`, each image is saved as its stem (matched by the media id in its name);
// without, every image keeps its own name. Returns the saved files and the ids that were not in the ZIP.
function unpackCollection(zip: string, dir: string, wanted?: { id: string; stem: string }[]): { files: string[]; saved: Map<string, string> } {
  const work = mkdtempSync(join(tmpdir(), "flow-collection-"));
  try {
    const entries = extractZip(zip, work);
    const files: string[] = [];
    const saved = new Map<string, string>();
    if (!wanted) {
      mkdirSync(dir, { recursive: true });
      for (const p of entries) {
        const dest = join(dir, basename(p, extname(p)).replace(/[^\w.-]+/g, "_") + extensionOf(p));
        copyFileSync(p, dest);
        files.push(dest);
      }
      return { files, saved };
    }
    const byId = new Map<string, string>();
    for (const p of entries) {
      const tag = basename(p, extname(p)).match(/_([0-9a-f]{8})$/)?.[1];
      if (tag) byId.set(tag, p);
    }
    for (const w of wanted) {
      const p = byId.get(w.id.slice(0, 8));
      if (!p) continue;
      const dest = `${w.stem}${extensionOf(p)}`;
      copyFileSync(p, dest);
      files.push(dest);
      saved.set(w.id, dest);
    }
    return { files, saved };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(zip, { force: true });
  }
}

// Moves these grid images into the collection `name` and fetches them all in one ZIP, each saved as its stem.
// Never falls back to another way of downloading (the user's rule: a failed step stops and says so): it throws a
// CollectionError naming where the images are.
export async function collectAndDownload(page: Page, job: Job | undefined, name: string, wanted: { id: string; stem: string }[]): Promise<Map<string, string>> {
  try {
    return await collectAndDownloadOnce(page, job, name, wanted);
  } catch (err) {
    // Any failure in here (a Playwright timeout included) is a download problem, never a reason to generate again.
    if (err instanceof CollectionError) throw err;
    await ensureProjectGrid(page).catch(() => {});
    throw new CollectionError(`Gathering the images into the collection "${name}" stopped: ${(err as Error).message.split("\n")[0]}`);
  }
}

async function collectAndDownloadOnce(page: Page, job: Job | undefined, name: string, wanted: { id: string; stem: string }[]): Promise<Map<string, string>> {
  const ids = wanted.map((w) => w.id);
  let inside = new Set<string>();
  // A collection made earlier in this batch may already hold some of them (they are no longer in All media then).
  await ensureProjectGrid(page);
  if (await ui.collectionEntry(page, name).count().catch(() => 0)) {
    await openCollection(page, name);
    inside = await idsInView(page);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const todo = ids.filter((id) => !inside.has(id));
    if (!todo.length) break;
    await ensureProjectGrid(page);
    const entry = await ensureCollection(page, name);
    if (job) step(job, `selecting ${todo.length} image(s) for the collection`);
    const handle = await selectTiles(page, todo);
    if (!handle) throw new CollectionError(`None of the ${todo.length} image(s) could be selected in Flow's grid.`);
    if (job) step(job, `moving ${todo.length} image(s) into the collection "${name}"`);
    await dragSelectionTo(page, handle, entry);
    await openCollection(page, name);
    // the collection page lists images moved in during this visit only after a fresh load (same cause as the ZIP)
    await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
    await ui.anyTile(page).waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await pause(page, 2000);
    inside = await idsInView(page);
  }
  if (!page.url().includes("/collection/")) {
    await openCollection(page, name);
    inside = await idsInView(page);
  }
  const notMoved = ids.filter((id) => !inside.has(id));
  if (notMoved.length) {
    await ensureProjectGrid(page).catch(() => {});
    throw new CollectionError(
      `${notMoved.length} of ${ids.length} image(s) would not go into the collection "${name}"; they are still in All media. ` +
        `Nothing was downloaded one by one instead.`,
    );
  }
  // Flow builds the ZIP in the page from the images it has loaded, and one that has only just arrived can be left out
  // (2026-11-07: 1 of 2 missing, both there on the next try). So the ZIP is checked against the list and the
  // collection downloaded again for whatever is missing.
  // Which image becomes which file, written down first: if the download stops, downloadCollection can still name
  // every file after its scene instead of Flow's title.
  writeManifest(name, wanted);
  const saved = new Map<string, string>();
  let pending = wanted;
  const here = page.url();
  for (let attempt = 0; attempt < 4 && pending.length; attempt++) {
    // The collection page only lists images moved in during this visit once it is loaded afresh: without a reload
    // its ZIP held 8 of 20 three times running; after one, all 20.
    if (attempt) await pause(page, attempt * 5000);
    await page.goto(inEnglish(here), { waitUntil: "domcontentloaded" });
    await ui.anyTile(page).waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await pause(page, 2500);
    if (job) step(job, `downloading the collection "${name}" as one ZIP${attempt ? ` (again, for ${pending.length} missing)` : ""}`);
    const zip = await downloadOpenCollection(page, 60_000 + ids.length * 3000);
    for (const [id, file] of unpackCollection(zip, "", pending).saved) saved.set(id, file);
    pending = pending.filter((w) => !saved.has(w.id));
  }
  await ensureProjectGrid(page).catch(() => {});
  if (pending.length)
    throw new CollectionError(`The collection "${name}" downloaded 4 times, but ${pending.length} of ${ids.length} image(s) were never in its ZIP.`);
  return saved;
}

const MANIFESTS = join(HOME_DIR, "collections");
const manifestFile = (name: string) => join(MANIFESTS, `${name.replace(/[^\w.-]+/g, "_")}.json`);

function writeManifest(name: string, wanted: { id: string; stem: string }[]): void {
  mkdirSync(MANIFESTS, { recursive: true });
  const old = existsSync(manifestFile(name)) ? (JSON.parse(readFileSync(manifestFile(name), "utf8")) as { id: string; stem: string }[]) : [];
  const merged = [...old.filter((o) => !wanted.some((w) => w.id === o.id)), ...wanted];
  writeFileSync(manifestFile(name), JSON.stringify(merged, null, 1));
}

// The whole collection in one ZIP. A collection made by an image batch is saved under the batch's scene names (its
// manifest says which image is which scene) in the batch's own folder; any other collection keeps Flow's titles in
// `dir`.
export async function downloadCollection(name: string, dir: string): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await openCollection(page, name);
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await pause(page, 3000);
  const zip = await downloadOpenCollection(page, 300_000);
  const manifest = existsSync(manifestFile(name)) ? (JSON.parse(readFileSync(manifestFile(name), "utf8")) as { id: string; stem: string }[]) : undefined;
  const out = unpackCollection(zip, dir, manifest);
  await ensureProjectGrid(page).catch(() => {});
  return out.files;
}

// Flow titles clips itself and happily reuses a title: two takes of the same scene both came back as "Woman climbing
// granite wall", which makes a clip impossible to identify by name and cost real time tonight. Renaming each finished
// tile to our own scene name fixes it at the source - the user's suggestion, and the right one.
async function renameTile(page: Page, tile: Locator, title: string): Promise<boolean> {
  try {
    await hoverTile(page, tile);
    const more = ui.tileMoreOptions(tile);
    if (!(await more.isVisible({ timeout: 3000 }).catch(() => false))) return false;
    await more.click();
    const rename = ui.renameMenuItem(page);
    if (!(await rename.isVisible({ timeout: 4000 }).catch(() => false))) {
      await page.keyboard.press("Escape");
      return false;
    }
    await rename.click();
    await pause(page, 1200);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(title, { delay: 8 });
    await page.keyboard.press("Enter");
    await pause(page, 1500);
    return true;
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }
}

async function downloadTile(page: Page, target: Locator | TileResolver, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  await useOwnDownloadDir(page);
  const resolve: TileResolver = typeof target === "function" ? target : async () => target;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const tile = await resolve();
      const before = downloadsNow();
      // Flow only shows a tile's toolbar for a real pointer move over it - Playwright's hover() does not trigger it.
      // The toolbar's "More options" beats a right-click, which can land on the <video> and raise Chrome's own menu.
      await hoverTile(page, tile, 250);
      const more = ui.tileMoreOptions(tile);
      // isVisible() answers at once whatever timeout it is given, so wait for the button itself.
      if (await more.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false)) await more.click();
      else await tile.click({ button: "right" });
      const download = ui.downloadMenuItem(page);
      if (!(await download.isVisible({ timeout: 8000 }).catch(() => false))) {
        // Saying what Flow actually offered turns "locator timed out" into something that explains itself next time.
        const items = await ui.anyMenuItem(page).evaluateAll((ms) => ms.map((m) => (m.textContent ?? "").replace(/\s+/g, " ").trim()));
        throw new Error(items.length ? `Flow's tile menu has no Download item. It offered: ${items.join(" | ")}` : "Flow's tile menu did not open.");
      }
      await download.click({ timeout: 10_000 });
      // Size submenu: "720p Original size" / "1K Original size", or the best upscale the plan allows.
      const original = ui.originalSizeItem(page);
      if (await original.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false)) {
        const upscaled = ui.upscaledItem(page);
        const wanted = quality === "upscaled" && (await upscaled.isVisible().catch(() => false)) ? upscaled : original;
        await wanted.click();
      }
      // Upscales are rendered on demand, so they can take minutes to appear.
      const file = await waitForDownloadedFile(page, before, quality === "upscaled" ? 600_000 : 180_000);
      const kind = extensionOf(file);
      let saved: string[];
      if (kind === ".zip") saved = unpackTakes(file, targetStem);
      else {
        const target = `${targetStem}${kind}`;
        renameSync(file, target);
        saved = [target];
      }
      await page.keyboard.press("Escape");
      await scrollToTop(page);
      return saved;
    } catch (err) {
      lastError = err;
      await page.keyboard.press("Escape").catch(() => {});
      await pause(page, 2000);
    }
  }
  throw lastError;
}

// The left-hand "Project navigation" (All media, Images, Videos, Characters...). Its Collapse button (a setting Flow
// keeps for every project) turns it into a strip of icons with no labels, and getByText("Characters") then found
// nothing visible. Each item's text holds its icon name and its label whether or not the label shows, so it is found by
// label in both states. (Why the menu used to vanish altogether: see leaveSideMenu.)
async function clickProjectNav(page: Page, item: string): Promise<boolean> {
  const button = ui.projectNavItem(page, item);
  if (!(await button.isVisible().catch(() => false))) return false;
  await button.click({ timeout: 5000 });
  await leaveSideMenu(page);
  return true;
}

// The left-hand menu is a Material drawer, and Escape shuts it whenever the keyboard focus is inside it. Clicking
// "All media" left the focus there, so the very next Escape (dismissOverlays runs before almost every step) shut the
// menu for the rest of the session: the user's menu vanished, "All media" was hidden from then on, and each later click
// on it waited out Playwright's 30 s default (traced with DEBUG=pw:api, 2026-10-13). Take the focus out first.
async function leaveSideMenu(page: Page): Promise<void> {
  await ui.blurSideMenu(page).catch(() => {});
}
async function openProjectNav(page: Page, item: string): Promise<void> {
  if (await clickProjectNav(page, item)) return;
  // A page load shows the menu again in whatever state the user keeps it, and changes nothing about that choice.
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await pause(page, 3000);
  if (!(await clickProjectNav(page, item))) throw new Error(`Flow's left-hand menu is not showing, so "${item}" could not be opened. Show the menu in the Flow window and try again.`);
}

// All media: through the left-hand menu when it shows. When it does not (collapsed and scrolled away), the top bar's
// Filter menu does the same job: nothing ticked, newest first. `thorough` (the start of a job) checks that menu; a
// plain grid scan does not, so a hidden menu costs nothing.
async function showAllMedia(page: Page, thorough = false): Promise<void> {
  if (await clickProjectNav(page, ui.NAV.allMedia).catch(() => false)) return;
  const filter = ui.filterButton(page);
  if (!thorough || !(await filter.isVisible().catch(() => false))) return;
  await filter.click({ timeout: 5000 }).catch(() => {});
  await pause(page, 600);
  if (await ui.checkedFilters(page).count().catch(() => 0)) {
    await ui.clearAllFilters(page).click({ timeout: 4000 }).catch(() => {});
    await pause(page, 600);
  }
  // New tiles must come first: everything that finds a fresh result looks at the top of the grid.
  const newest = ui.sortNewest(page);
  if ((await newest.count().catch(() => 0)) && !(await newest.first().isChecked().catch(() => true))) {
    await newest.first().click({ force: true, timeout: 4000 }).catch(() => {});
    await pause(page, 600);
  }
  await page.keyboard.press("Escape");
  await clearBackdrops(page);
}

async function ensureProjectGrid(page: Page): Promise<void> {
  await dismissOverlays(page);
  const root = page.url().match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0];
  // Compared by path: an address ending in ?hl=en is already the grid.
  if (root && new URL(page.url()).pathname !== new URL(root).pathname) {
    await page.goto(inEnglish(root), { waitUntil: "domcontentloaded" });
    await pause(page, 2500);
  }
  await showAllMedia(page, true);
  await pause(page, 800);
  await scrollToTop(page);
}

// Drives one generation in the Flow tab and returns the downloaded file paths.
export async function runGeneration(job: Job): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;

  await ensureProjectGrid(page);
  // Plain composer wanted: switch the agent off where there is a switch; a layout without one already is plain (#43).
  if ((await agentIsOn(page)) === true) await setAgentMode(page, false);
  const clear = ui.clearPrompt(page);
  if (await clear.isVisible().catch(() => false)) await clear.click();
  await removeIngredientChips(page);

  const videoRefs = s.type === "video" ? (s.reference_videos ?? []) : [];
  const preQuote = await applySettings(page, job);
  // With video ingredients the real quote only exists once they are attached (they set the length); checked below,
  // and until then the job carries no credit figure (a failed upload reported "12 credits" with nothing spent).
  job.credits = videoRefs.length ? undefined : preQuote;
  if (!videoRefs.length && preQuote > s.max_credits) {
    throw new Error(
      `Flow quotes ${job.credits} credits for this scene, above max_credits=${s.max_credits}. Nothing was generated. Raise max_credits or pick a cheaper model/duration/variants.`,
    );
  }

  if (s.first_frame) {
    await attachAsset(page, ui.startFrame(page), await uploadAsset(page, job, s.first_frame, "start"));
  }
  if (s.last_frame) {
    await attachAsset(page, ui.endFrame(page), await uploadAsset(page, job, s.last_frame, "end"));
  }
  // Flow's composer offers Frames OR Ingredients, never both: a clip with first/last frames cannot also carry
  // reference images. The frames already pin the look, so the references are dropped and the job says so.
  const framesMode = s.type === "video" && Boolean(s.first_frame || s.last_frame);
  if (framesMode && s.reference_images?.length) {
    job.note = [job.note, `first/last frames were set, so ${s.reference_images.length} reference image(s) were skipped — Flow allows one or the other.`]
      .filter(Boolean)
      .join(" · ");
    s.reference_images = [];
  }
  for (const [i, ref] of (s.reference_images ?? []).entries()) {
    const name = await uploadAsset(page, job, ref, `ref${i + 1}`);
    await attachAsset(page, ui.addIngredients(page), name);
  }
  if (framesMode && videoRefs.length) {
    throw new Error("A video reference needs Flow's Ingredients mode, which first/last frames switch off. Drop the frames or the video. Nothing was generated.");
  }
  try {
    for (const [i, ref] of videoRefs.entries()) {
      // A local file used from a later second is cut first, so Flow prices the part, not everything up to its end.
      const cut = !ref.video.startsWith(ASSET_PREFIX) && (ref.from ?? 0) >= 0.5;
      const file = cut ? await cutVideoPart(ref.video, ref.from!, ref.to) : ref.video;
      const name = await uploadAsset(page, job, file, `vref${i + 1}`);
      const span = await attachVideo(page, name, cut ? undefined : ref.from, cut ? undefined : ref.to);
      const used = cut ? `${ref.from}-${ref.to ?? "end"} s, cut locally before upload` : `${span.from.toFixed(2)}-${span.to.toFixed(2)} s`;
      job.note = [job.note, `video ${i + 1} (${name}) used ${used}`].filter(Boolean).join(" · ");
    }
    const wanted = (s.reference_images ?? []).length + videoRefs.length;
    if (wanted) {
      const attached = await ui.ingredientChips(page).count();
      if (attached < wanted) throw new Error(`Only ${attached} of ${wanted} reference(s) attached in Flow; nothing was generated.`);
    }
    if (videoRefs.length) {
      const quote = await quoteNow(page);
      job.credits = quote.credits;
      if (quote.seconds) job.note = [job.note, `clip length ${quote.seconds} s, set by the video`].join(" · ");
      if (job.credits > s.max_credits) {
        throw new Error(
          `Flow quotes ${job.credits} credits for this scene${quote.seconds ? ` (${quote.seconds} s, the length of the trimmed video)` : ""}, above max_credits=${s.max_credits}. Nothing was generated. Trim the video shorter, use 360p, or raise max_credits.`,
        );
      }
    }
  } catch (err) {
    // Never leave chips behind for the next job to pick up.
    await page.keyboard.press("Escape").catch(() => undefined);
    await removeIngredientChips(page).catch(() => undefined);
    throw err;
  }

  await typePrompt(page, s.prompt);
  const start = ui.startGeneration(page);
  if (!(await start.isEnabled())) throw new Error("Flow's Start generation button is disabled; the prompt or inputs were not accepted.");
  await scrollToTop(page);
  const before = await mediaIds(page);
  await start.click();

  const variants = s.variants ?? 1;
  const fresh = await waitForNewMedia(page, before, variants, s.type === "image" ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS, job, s.type === "image" ? "image" : "video");
  job.progress = undefined;

  mkdirSync(s.output_dir, { recursive: true });
  const files: string[] = [];
  for (const [i, id] of fresh.entries()) {
    const label = fresh.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem;
    // Flow names clips itself and reuses those names, so two takes of one scene come back identically titled and
    // neither can be found by name afterwards. Renaming each finished tile to the scene's own file stem makes every
    // later lookup - download, continue, assemble - unambiguous. Best effort: a failed rename must not lose the clip.
    const newTitle = `${basename(s.output_dir)}-${label}`;
    const renamed = await renameTile(page, ui.mediaTile(page, id), newTitle).catch(() => false);
    if (renamed) job.note = [job.note, `renamed in Flow to ${newTitle}`].filter(Boolean).join(" · ");
    await pause(page, 800);
    const stem = join(s.output_dir, label);
    // A video at rest has no media id, so it is tracked by its title - which the rename just changed. Looking for the
    // old title failed every such download after 30 s ("locator.waitFor: Timeout 30000ms exceeded ... aria-label=
    // <the prompt>", reported by a user, 2026-10-15) while the clip sat finished and renamed in Flow.
    const handle = renamed && id.startsWith("title:") ? `title:${newTitle}` : id;
    files.push(...(await downloadMedia(page, handle, stem, s.download_quality)));
    await pause(page, 1500);
  }
  return files;
}

export interface FlowAsset {
  name: string;
  kind: "image" | "video" | "scene";
  id?: string;
  /** Set when the item lives in a Library collection rather than in All media (agent batches move theirs there). */
  collection?: string;
}

// Walks the virtualised grid from the top and collects every tile it passes. Recycled tiles sometimes have no
// media id yet, so entries are keyed by title and the id is filled in from whichever pass saw it.
async function scanGrid(page: Page, stopAt?: (assets: FlowAsset[]) => boolean, inCollection = false): Promise<FlowAsset[]> {
  await dismissOverlays(page);
  if (!inCollection) await showAllMedia(page);
  await pause(page, 600);
  await scrollToTop(page);
  const seen = new Map<string, FlowAsset>();
  for (let step = 0; step < 200; step++) {
    const batch = await page.evaluate(
      ([js, sel, title]) =>
        [...document.querySelectorAll(sel.tile)].map((t) => ({
          name: t.getAttribute(title) ?? "",
          // A scene (several clips on one timeline) is its own tile type; lumping it in with images made it look
          // like a still in the Library and download as a ZIP of loose clips.
          kind: t.querySelector(sel.sceneTile) ? ("scene" as const) : t.querySelector(sel.videoTile) ? ("video" as const) : ("image" as const),
          id: (eval(js) as (t: Element) => string | undefined)(t),
          // A collection sits in the grid as a tile of its own (2026-11-07). It is not media, and its thumbnail
          // changes whenever something is added, so it would pass for a brand-new image.
          isCollection: !!t.querySelector(sel.collectionTile),
        })),
      [ui.TILE_ID_JS, ui.SEL, ui.ATTR.title] as const,
    );
    for (const a of batch) {
      if (!a.name || a.isCollection) continue;
      const known = seen.get(a.name);
      if (!known) seen.set(a.name, { name: a.name, kind: a.kind, id: a.id });
      else if (!known.id && a.id) known.id = a.id;
    }
    if (stopAt?.([...seen.values()])) break;
    const moved = await ui.scrollGridDown(page);
    if (!moved) break;
    await pause(page, 700);
  }
  return [...seen.values()];
}

// Characters live in their own left-nav section. With none yet, Flow shows a template chooser instead, so only
// entries that actually carry a character thumbnail count.
export async function listCharacters(): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await dismissOverlays(page);
  await openProjectNav(page, ui.NAV.characters);
  await pause(page, 2500);
  const names = await page.evaluate(
    (card) => [...document.querySelectorAll(card)].map((t) => (t as HTMLElement).innerText.replace(/\s+/g, " ").trim()).filter(Boolean),
    ui.SEL.characterTile,
  );
  await ensureProjectGrid(page).catch(() => {});
  // Strip Material icon ligatures Flow renders as text ("accessibility_new", "person") and its own avatar.
  return [...new Set(names.map((n) => n.replace(ui.ICON_LIGATURES, "").replace(/\s+/g, " ").trim()))].filter(
    (n) => n && n !== "Me",
  );
}

// A run that stopped half-way leaves Flow inside a character's editor, where the project navigation is gone. Done keeps
// whatever is on screen - leaving any other way could drop a finished edit - and then the grid is put back.
async function leaveCharacterEditor(page: Page): Promise<void> {
  if (/\/character(\/|$)/.test(new URL(page.url()).pathname)) {
    await ui.doneEditing(page).click({ timeout: 5000 }).catch(() => {});
    await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 10_000 }).catch(() => {});
  }
  await ensureProjectGrid(page).catch(() => {});
}

// The portrait's own toolbar (Download image, Delete image) sits invisible with pointer events off until a real pointer
// moves over the picture - the same rule as grid tiles - so a plain click lands on the image and times out. That, plus
// Playwright's download event, is why an edit that worked never reached disk (2026-10-02). Point at the picture, then
// download through the same watched folders as every other file.
async function savePortrait(page: Page, name: string): Promise<string> {
  await useOwnDownloadDir(page);
  const dir = join(process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out"), "_cast");
  mkdirSync(dir, { recursive: true });
  const picture = ui.characterImage(page);
  const button = ui.downloadImage(page);
  const before = downloadsNow();
  let pressed = false;
  for (let attempt = 0; attempt < 3 && !pressed; attempt++) {
    await hoverTile(page, picture);
    pressed = await button.click({ timeout: 4000 }).then(
      () => true,
      () => false,
    );
  }
  if (!pressed) throw new Error("Flow never showed the portrait's Download image button");
  const file = await waitForDownloadedFile(page, before, 90_000);
  const portrait = join(dir, `${name.replace(/[^\w.-]+/g, "_")}${extensionOf(file)}`);
  renameSync(file, portrait);
  return portrait;
}

// Opens an existing character and restyles its portrait in place (Nano Banana, free) instead of making a new one.
// Without a change it only saves the character's current portrait: for a look changed by hand in Flow, or an edit whose
// portrait never reached disk.
export async function editCharacter(name: string, change?: string, job?: Job): Promise<{ name: string; portrait?: string; note?: string }> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await leaveCharacterEditor(page);
  await dismissOverlays(page);
  await openProjectNav(page, ui.NAV.characters);
  await pause(page, 2500);

  const card = ui.characterCard(page, name);
  if (!(await card.isVisible().catch(() => false))) throw new Error(`No character called "${name}". Use flow_characters to list them.`);
  await card.scrollIntoViewIfNeeded();
  await card.click();
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await pause(page, 2000);

  if (change) {
    const portraitImg = ui.characterImage(page);
    const before = await portraitImg.getAttribute("src").catch(() => null);

    const box = ui.promptBox(page).last();
    await box.click();
    await page.keyboard.press("ControlOrMeta+a");
    // Delete leaves a full selection standing in this editor; Backspace clears it (mapped 2026-10-02).
    await page.keyboard.press("Backspace");
    // The character editor always draws a wide 16:9 picture (1376x768), whatever shape the portrait was. Told only "make
    // his coat red", it filled the frame with three Pips side by side (2026-10-02), so every edit pins a single figure.
    const told = `${change.replace(/\s*\n+\s*/g, " ").trim().replace(/[.\s]*$/, ".")} Exactly one ${name} in the picture: never add copies of ${name} or extra poses side by side.`;
    await page.keyboard.type(told, { delay: 8 });
    await pause(page, 600);
    const start = ui.startGeneration(page);
    if (!(await start.isEnabled())) throw new Error("Flow did not accept the change (Start generation stayed disabled).");
    await start.click();

    const deadline = Date.now() + 4 * 60_000;
    for (;;) {
      await pause(page, 3000);
      const now = await portraitImg.getAttribute("src").catch(() => null);
      const pct = (await ui.mainArea(page).innerText()).match(/\d+%/)?.[0];
      if (job) job.progress = pct;
      if (now && now !== before && !pct) break;
      if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to redraw the character.");
    }
    if (job) job.progress = undefined;
  }

  // From here on the edit is done in Flow. A failed download must never throw that away, so it becomes a note instead.
  let portrait: string | undefined;
  let note: string | undefined;
  try {
    portrait = await savePortrait(page, name);
  } catch (err) {
    note = `${change ? `${name} was changed in Flow, but the new` : "The"} portrait could not be saved (${err instanceof Error ? err.message : String(err)}). Call flow_character_edit with just the name to save it.`;
  }

  await leaveCharacterEditor(page);
  const clear = ui.clearPrompt(page);
  if (await clear.isVisible().catch(() => false)) await clear.click();
  return { name, portrait, note };
}

export async function listAssets(library = false): Promise<FlowAsset[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  // From a scene, clip or character view the grid is not on screen, and the scan found nothing at all (2026-10-12:
  // a scene open in Flow listed as "no scenes"). Go back to the project's All media first.
  await ensureProjectGrid(page);
  const assets = await scanGrid(page);
  await scrollToTop(page);
  if (library) assets.push(...(await scanCollections(page)));
  return assets;
}

// The Library's collections, by name (mapped 2026-11-30: list "Collections" in the left menu, one button each).
async function collectionNames(page: Page): Promise<string[]> {
  const entries = ui.collectionEntries(page);
  if ((await entries.count().catch(() => 0)) && !(await entries.first().isVisible().catch(() => false))) {
    await ui.toggleLibrary(page).click({ timeout: 4000 }).catch(() => {});
    await leaveSideMenu(page);
    await pause(page, 600);
  }
  const names = (await entries.allInnerTexts().catch(() => [])).map((t) => t.trim()).filter(Boolean);
  return [...new Set(names)];
}

// Everything filed in collections: agent batches move their images out of All media into one (2026-11-07), and users
// file media there too (upstream #26). Each collection is opened and its grid scanned; the page ends on All media.
// Nested collections show only if Flow lists them in the same menu (not seen on this account yet).
async function scanCollections(page: Page, stopAt?: (assets: FlowAsset[]) => boolean): Promise<FlowAsset[]> {
  const out: FlowAsset[] = [];
  for (const name of await collectionNames(page)) {
    const entry = ui.collectionEntry(page, name);
    if (!(await entry.isVisible().catch(() => false))) continue;
    await entry.click({ timeout: 5000 }).catch(() => undefined);
    await leaveSideMenu(page);
    if (!(await page.waitForURL(/\/collection\//, { timeout: 15_000 }).then(() => true, () => false))) continue;
    await pause(page, 2000);
    const items = await scanGrid(page, undefined, true);
    out.push(...items.map((a) => ({ ...a, collection: name })));
    if (stopAt?.(out)) break;
  }
  await ensureProjectGrid(page).catch(() => undefined);
  return out;
}

// Downloads media that already exists in the project, matched by (the start of) its title.
export async function downloadAsset(name: string, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await ensureProjectGrid(page);
  const matches = (a: FlowAsset) => a.name.toLowerCase().startsWith(name.toLowerCase());
  let found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) {
    // Not in All media: look in the Library's collections, and download it from inside its collection.
    const inLibrary = (await scanCollections(page, (assets) => assets.some(matches))).find(matches);
    if (inLibrary?.collection) {
      await ui.collectionEntry(page, inLibrary.collection).click({ timeout: 5000 });
      await leaveSideMenu(page);
      await page.waitForURL(/\/collection\//, { timeout: 15_000 });
      await pause(page, 2000);
      await scanGrid(page, (assets) => assets.some(matches), true);
      found = inLibrary;
    }
  }
  if (!found) throw new Error(`No asset whose title starts with "${name}", in All media or any collection. Use flow_assets to list titles.`);
  if (found.kind === "scene") return downloadScene(page, found, targetStem);
  try {
    return await downloadTile(page, tileOf(page, found), targetStem, quality);
  } finally {
    if (found.collection) await ensureProjectGrid(page).catch(() => undefined);
  }
}

// Moves one item in the open project to Flow's Trash. Flow keeps it there with Restore and Delete permanently, so this
// is recoverable - and it never deletes permanently. Flow asks NO confirmation (mapped 2026-10-01: the tile menu's
// "Move to trash" removes the tile at once), so whoever calls this must confirm with the user first. Matching is by
// EXACT title, and an ambiguous title is refused: Flow reuses titles, and trashing the wrong one is the worst outcome.
// How many tiles carry this exact title. scanGrid keeps one entry per title (the virtual grid shows the same tile again
// as it scrolls), so it can never see two items with the same name: trashAsset's "two share it" guard never fired,
// and Flow's agent reuses titles freely (three "Red fox sitting in snow" in one test, 2026-10-18). Images are told apart
// by their media ids; id-less videos only when two of them are on screen together.
async function countTitled(page: Page, name: string): Promise<number> {
  await scrollToTop(page);
  const ids = new Set<string>();
  let together = 0;
  for (let step = 0; step < 200; step++) {
    const found = await page.evaluate(
      ([js, title, tile, attr]) => {
        const idOf = eval(js) as (t: Element) => string | undefined;
        return [...document.querySelectorAll(tile)].filter((t) => t.getAttribute(attr) === title).map((t) => idOf(t) ?? "");
      },
      [ui.TILE_ID_JS, name, ui.SEL.tile, ui.ATTR.title] as const,
    );
    together = Math.max(together, found.length);
    for (const id of found) if (id && !id.startsWith("title:")) ids.add(id);
    const moved = await ui.scrollGridDown(page);
    if (!moved) break;
    await pause(page, 500);
  }
  await scrollToTop(page);
  return Math.max(ids.size, together);
}

export async function trashAsset(name: string): Promise<{ trashed: string }> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await ensureProjectGrid(page);
  const same = (await scanGrid(page)).filter((a) => a.name === name);
  if (!same.length) throw new Error(`Nothing in the open project is called "${name}".`);
  const copies = await countTitled(page, name);
  if (copies > 1) throw new Error(`${copies} items are called "${name}", so it isn't clear which one to trash. Rename one in Flow first.`);
  // Scan again, stopping on the tile so it stays mounted in the virtual grid (no scrollToTop before acting on it).
  await scanGrid(page, (seen) => seen.some((a) => a.name === name));
  const tile = tileOf(page, same[0]);
  await hoverTile(page, tile);
  await ui.tileMoreOptions(tile).click();
  await ui.moveToTrashItem(page).click();
  await pause(page, 2000);
  if (await tile.count()) throw new Error(`"${name}" is still in the project - Flow did not move it to Trash.`);
  await scrollToTop(page);
  return { trashed: name };
}

// A scene's tile menu downloads a ZIP of its loose clips, which is not what anyone wants. The whole scene comes out as
// ONE stitched file from inside the scene view: open the scene, press "Download scene", and Flow shows "Exporting your
// scene..." before the file arrives (a 29 s scene took a few seconds). The user showed this route; verified 2026-10-01.
// Nothing may be pressed while it exports - an Escape here cancelled an earlier attempt.
async function downloadScene(page: Page, scene: FlowAsset, targetStem: string): Promise<string[]> {
  await useOwnDownloadDir(page);
  const tile = tileOf(page, scene);
  await hoverTile(page, tile);
  const box = await tile.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  else await tile.click();
  await page.waitForURL(/\/scene\//, { timeout: 30_000 });
  await pause(page, 3000);
  const before = downloadsNow();
  await ui.downloadScene(page).click();
  const file = await waitForDownloadedFile(page, before, 600_000);
  const target = `${targetStem}${extensionOf(file)}`;
  renameSync(file, target);
  await ui.backButton(page).click().catch(() => {});
  await pause(page, 2000);
  await ensureProjectGrid(page).catch(() => {});
  return [target];
}

export interface CharacterParams {
  name: string;
  image?: string;
  describe?: string;
  aspect_ratio?: string;
  personality?: string;
  voice?: string;
}

// Creates a reusable Flow character from an image (local file, or "asset:<title>" already in the project).
// Afterwards it can be attached to any scene as reference "asset:<character name>".
// What each character looks like, so scenes can hold Flow to the same design instead of letting it redraw.
// Kept on disk so a restarted server still knows the cast.
const LOOKS_FILE = join(HOME_DIR, "characters.json");
const loadLooks = (): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(LOOKS_FILE, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
};
export const characterLook = (name: string): string | undefined => loadLooks()[name.toLowerCase()];
export function forgetCharacter(name: string): void {
  const all = loadLooks();
  if (!(name.toLowerCase() in all)) return;
  delete all[name.toLowerCase()];
  writeFileSync(LOOKS_FILE, JSON.stringify(all, null, 2));
}
export function rememberCharacter(name: string, look: string): void {
  const all = { ...loadLooks(), [name.toLowerCase()]: look.trim() };
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(LOOKS_FILE, JSON.stringify(all, null, 2));
}

export async function createCharacter(c: CharacterParams, job?: Job): Promise<{ name: string; url: string; portrait?: string }> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  // A description generates the portrait first (free image), then the character is built from that picture.
  let portrait: string | undefined;
  if (!c.image) {
    if (!c.describe) throw new Error("Pass either an image or a description for the character.");
    if (job) job.progress = "drawing the character";
    const dir = join(process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out"), "_cast");
    const made = await runGeneration({
      ...(job ?? ({ id: "char", status: "running", files: [], attempts: 1, createdAt: "" } as unknown as Job)),
      files: [],
      params: {
        prompt: c.describe,
        type: "image",
        max_credits: 0,
        aspect_ratio: (c.aspect_ratio as "3:4") ?? "3:4",
        output_dir: dir,
        file_stem: c.name.replace(/[^\w.-]+/g, "_"),
      },
    } as Job);
    portrait = made[0];
    c = { ...c, image: portrait };
  }
  const image = c.image!;
  const projectUrl = page.url();
  await dismissOverlays(page);
  await scrollToTop(page);

  // Flow dropped the "New character" tile from the Characters view (2026-11-29: the view lists characters and the
  // address stays on the project, so flow_character timed out waiting for /character). The top bar's Add media menu
  // has "Create character", which opens /character. The old route stays as the fallback.
  const viaMenu = async () => {
    await ui.addMediaMenu(page).click({ timeout: 5000 });
    const item = ui.createCharacterItem(page);
    if (!(await item.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false))) {
      await page.keyboard.press("Escape");
      return false;
    }
    await item.click();
    return page.waitForURL(/\/character$/, { timeout: 15_000 }).then(() => true, () => false);
  };
  if (!(await viaMenu().catch(() => false))) {
    await openProjectNav(page, ui.NAV.characters);
    await pause(page, 1500);
    // With no characters yet Flow jumps straight to the creation page.
    const create = ui.newCharacter(page);
    if (await create.isVisible().catch(() => false)) await create.click();
    await page.waitForURL(/\/character$/, { timeout: 15_000 });
  }

  if (image.startsWith(ASSET_PREFIX)) {
    const title = image.slice(ASSET_PREFIX.length).trim();
    await ui.addFromProject(page).click();
    const list = ui.assetList(page);
    await list.waitFor({ state: "visible", timeout: 10_000 });
    let option = ui.optionByName(list, title);
    if (!(await option.isVisible().catch(() => false))) {
      await ui.pickerTab(page, ui.TAB.uploads, false).click();
      await pause(page, 1000);
      option = ui.optionByName(list, title);
    }
    if (!(await option.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape");
      throw new Error(`No image titled "${title}" in the Flow project. Use flow_assets to list titles.`);
    }
    await option.click();
    await ui.addMediaButton(page).click();
  } else {
    if (!existsSync(image)) throw new Error(`File not found: ${image}`);
    const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
    await ui.uploadButton(page).click();
    await (await chooser).setFiles(image);
  }
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 90_000 });
  const url = page.url();

  const name = ui.characterName(page);
  await name.waitFor({ state: "visible", timeout: 15_000 });
  await name.fill(c.name);
  await name.press("Enter");
  if (c.personality) await ui.characterPersonality(page).fill(c.personality);

  if (c.voice) {
    await ui.selectVoice(page).click();
    const voices = ui.assetList(page);
    await voices.waitFor({ state: "visible", timeout: 10_000 });
    const option = ui.optionByName(voices, c.voice);
    if (!(await option.isVisible().catch(() => false))) {
      const available = (await ui.options(voices).allInnerTexts()).map((t) => t.split("\n").filter((l) => l && l !== "voice_selection").join(" - "));
      await ui.dialogClose(page).click();
      throw new Error(`Voice "${c.voice}" not found. Character was created without a voice. Available: ${available.join("; ")}`);
    }
    await option.click();
    // "Customize performance" would turn this into generating a new voice (preview + save); stock voices only.
    await ui.addToCharacter(page).click();
    await pause(page, 1000);
  }

  // Flow labels this "Done editing" or just "Done" depending on the panel state.
  await ui.doneEditing(page).click();
  await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 15_000 }).catch(() => page.goto(inEnglish(projectUrl)));
  await pause(page, 1000);
  // Flow drops the new character into the composer; leave the composer empty for the next job.
  const clear = ui.clearPrompt(page);
  if (await clear.isVisible().catch(() => false)) await clear.click();
  await showAllMedia(page);
  if (c.describe) rememberCharacter(c.name, c.describe);
  return { name: c.name, url, portrait };
}

const EDIT_TIMEOUT_MS = 10 * 60_000;

// Video-to-video edit in Flow's edit view ("make it sunset", "remove the cup"). Flow shows no quote here, so the
// cost is measured from the balance instead (a 4 s Omni clip cost 20 credits). The result is a new tile.
export async function runEdit(job: Job): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const title = s.edit_asset!;

  await ensureProjectGrid(page);
  const balance = await readCredits(page).catch(() => undefined);
  // New tiles always appear at the top, so the "before" snapshot is taken there, ahead of the search: scrolling
  // back to the top after the scan would unmount the tile we are about to click (the grid is virtualised).
  const before = await mediaIds(page);
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(title.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No video whose title starts with "${title}". Use flow_assets to list titles.`);

  const tile = tileOf(page, found);
  await tile.scrollIntoViewIfNeeded();
  await tile.click();
  await page.waitForURL(/\/edit\//, { timeout: 20_000 });
  await pause(page, 2500);

  const box = ui.promptBox(page).last();
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  const prompt = s.prompt.replace(/\s*\n+\s*/g, " ").trim();
  await page.keyboard.type(prompt, { delay: 8 });
  await pause(page, 600);
  const start = ui.startGeneration(page);
  if (!(await start.isEnabled())) throw new Error("Flow did not accept the edit prompt (Start generation stayed disabled).");
  await start.click();

  // Progress shows as "NN% <prompt>" inside the edit view and disappears when the edit is ready.
  const deadline = Date.now() + EDIT_TIMEOUT_MS;
  let seenProgress = false;
  for (;;) {
    await pause(page, 3000);
    const text = await ui.mainArea(page).innerText();
    const pct = text.match(/(\d+)%/)?.[0];
    job.progress = pct;
    if (pct) seenProgress = true;
    else if (seenProgress) break;
    const failure = text.split("\n").find((l) => FAILURE_TEXT.test(l) && !l.includes(prompt));
    if (!pct && failure && Date.now() > deadline - EDIT_TIMEOUT_MS + 15_000) throw new Error(`Flow reported a failed edit: ${failure.slice(0, 300)}`);
    if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to finish the edit.");
  }
  job.progress = undefined;

  await ui.backButton(page).click();
  await pause(page, 2500);
  await ensureProjectGrid(page);
  const fresh = await waitForNewMedia(page, before, 1, 90_000, undefined, "video");
  mkdirSync(s.output_dir, { recursive: true });
  const saved = await downloadMedia(page, fresh[0], join(s.output_dir, s.file_stem), s.download_quality);
  const after = await readCredits(page).catch(() => undefined);
  if (balance !== undefined && after !== undefined) job.credits = balance - after;
  return saved;
}

// ---- Extend (mapped 2026-11-30) ----------------------------------------------------------------------------------
// In the edit view the timeline's `Add clip` -> `Extend` appends an "Extend" block after the clip; the prompt box asks
// "What happens next?", the Settings trigger opens slider "Extend Length" (3-10 s) with a live quote, and the clip's
// right trim handle cuts its end first, so the new part starts from a frame chosen by flow_clip_review.

async function totalSeconds(page: Page): Promise<number> {
  const m = ui.TOTAL_DURATION.exec(await ui.playback(page).innerText({ timeout: 5000 }).catch(() => ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 24 : NaN;
}

// Pixels per second on the timeline, from where its second marks sit.
async function timelineScale(page: Page): Promise<number> {
  const xs = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((l) => ({ t: Number(l.textContent), x: l.getBoundingClientRect().x })), ui.SEL.timeLabel);
  const pts = xs.filter((p) => Number.isFinite(p.t));
  if (pts.length < 2) throw new Error("Could not read the timeline's second marks in Flow's edit view.");
  const a = pts[0], b = pts[pts.length - 1];
  return (b.x - a.x) / (b.t - a.t);
}

async function dragRightTrimBy(page: Page, dx: number, side: "right" | "left" = "right"): Promise<void> {
  const r = await ui.trimHandles(page, side).first().boundingBox();
  if (!r) throw new Error("Flow's edit view shows no trim handle on the clip.");
  const x0 = r.x + r.width / 2, y = r.y + r.height / 2;
  await page.mouse.move(x0, y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(x0 + (dx * i) / 12, y);
    await pause(page, 35);
  }
  await page.mouse.up();
  await waitForSaves(page);
}

// Cuts the clip to end at `to` seconds, checked against Flow's own clock and corrected (a frame is ~4 px).
async function trimClipEnd(page: Page, to: number): Promise<number> {
  const full = await totalSeconds(page);
  if (!Number.isFinite(full)) throw new Error("Could not read the clip's length in Flow's edit view.");
  if (to >= full - 1 / 24) return full;
  const pps = await timelineScale(page);
  let now = full;
  for (let attempt = 0; attempt < 4 && Math.abs(now - to) > 1.5 / 24; attempt++) {
    await dragRightTrimBy(page, (to - now) * pps);
    now = await totalSeconds(page);
  }
  if (Math.abs(now - to) > 0.25) throw new Error(`Could not cut the clip to ${to.toFixed(2)} s in Flow (it reads ${now.toFixed(2)} s). Nothing was generated.`);
  return now;
}

// Cuts the clip's head so it starts at `at` seconds: the left handle moves right and the clock loses that much.
async function trimClipStart(page: Page, at: number): Promise<number> {
  const full = await totalSeconds(page);
  if (!Number.isFinite(full)) throw new Error("Could not read the clip's length in Flow's edit view.");
  const want = full - at;
  const pps = await timelineScale(page);
  let now = full;
  for (let attempt = 0; attempt < 4 && Math.abs(now - want) > 1.5 / 24; attempt++) {
    await dragRightTrimBy(page, (now - want) * pps, "left");
    now = await totalSeconds(page);
  }
  if (Math.abs(now - want) > 0.25) throw new Error(`Could not cut the clip's first ${at.toFixed(2)} s in Flow (it reads ${now.toFixed(2)} s long). Nothing was generated.`);
  return full - now;
}

// Back to the clip's full length: a drag past either end stops at that end.
async function untrimClip(page: Page): Promise<void> {
  const pps = await timelineScale(page).catch(() => 100);
  await dragRightTrimBy(page, -30 * pps, "left").catch(() => undefined);
  await dragRightTrimBy(page, 30 * pps).catch(() => undefined);
}

async function leaveExtendMode(page: Page): Promise<void> {
  await page.keyboard.press("Escape").catch(() => undefined);
  const exit = ui.exitExtend(page);
  if (await exit.isVisible().catch(() => false)) await exit.click({ timeout: 4000 }).catch(() => undefined);
}

export async function runExtend(job: Job): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const title = s.extend_asset!;
  const seconds = s.extend_seconds ?? 4;
  trackSaves(page);

  await ensureProjectGrid(page);
  const balance = await readCredits(page).catch(() => undefined);
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(title.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No video whose title starts with "${title}". Use flow_assets to list titles.`);
  const tile = tileOf(page, found);
  await tile.scrollIntoViewIfNeeded();
  await tile.click();
  await page.waitForURL(/\/edit\//, { timeout: 20_000 });
  await pause(page, 3000);

  let started = false;
  let cutTo: number | undefined;
  let cutFrom: number | undefined;
  const fullLength = await totalSeconds(page);
  try {
    step(job, "cutting the clip");
    // Head first: afterwards the timeline starts at start_at, so the end point moves back by the same amount.
    if (s.extend_start !== undefined) cutFrom = await trimClipStart(page, s.extend_start);
    if (s.extend_from !== undefined) cutTo = (cutFrom ?? 0) + (await trimClipEnd(page, s.extend_from - (cutFrom ?? 0)));

    step(job, "opening Extend");
    for (let i = 0; i < 3 && !(await ui.extendItem(page).isVisible().catch(() => false)); i++) {
      await ui.addClip(page).click({ timeout: 5000 }).catch(() => undefined);
      await pause(page, 900);
    }
    await ui.extendItem(page).click({ timeout: 5000 }).catch(() => {
      throw new Error("Flow's edit view offered no Extend (timeline + -> Extend). Nothing was generated.");
    });
    await ui.extendPrompt(page).waitFor({ state: "visible", timeout: 10_000 });

    step(job, "setting the length");
    const slider = ui.extendLength(page);
    for (let i = 0; i < 3 && !(await slider.isVisible().catch(() => false)); i++) {
      await ui.settingsTrigger(page).last().click({ timeout: 5000 }).catch(() => undefined);
      await slider.waitFor({ state: "visible", timeout: 3000 }).catch(() => undefined);
    }
    if (!(await slider.isVisible().catch(() => false))) throw new Error("Could not open Extend's length setting. Nothing was generated.");
    const quote = await ui.setExtendLength(page, seconds);
    if (quote > s.max_credits) throw new Error(`Flow quotes ${quote} credits for this extension, above max_credits=${s.max_credits}. Nothing was generated.`);
    job.credits = quote;
    await closeSettings(page);

    step(job, "writing what happens next");
    const box = ui.extendPrompt(page);
    await box.click();
    const prompt = s.prompt.replace(/\s*\n+\s*/g, " ").trim();
    await page.keyboard.type(prompt, { delay: 8 });
    await pause(page, 600);
    const start = ui.startGeneration(page);
    if (!(await start.isEnabled().catch(() => false))) throw new Error("Flow did not accept the prompt (Start generation stayed disabled). Nothing was generated.");
    await start.click();
    started = true;
  } catch (err) {
    if (!started) {
      await leaveExtendMode(page);
      if (cutTo !== undefined || cutFrom !== undefined) await untrimClip(page);
    }
    throw err;
  }

  step(job, "extending");
  const deadline = Date.now() + EDIT_TIMEOUT_MS;
  let seenProgress = false;
  for (;;) {
    await pause(page, 3000);
    const text = await ui.mainArea(page).innerText().catch(() => "");
    const pct = text.match(/(\d+)%/)?.[0];
    job.progress = pct;
    if (pct) seenProgress = true;
    else if (seenProgress) break;
    if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to finish the extension. Check Flow before running it again: it may be charged.");
  }
  job.progress = undefined;
  await pause(page, 2000);
  const sceneLength = await totalSeconds(page);
  writeDebug(`extend-${job.id}`, `scene length ${sceneLength} (clip ${fullLength}, head cut ${cutFrom}, cut to ${cutTo})\n` + (await ui.pageBody(page).ariaSnapshot().catch(() => "")));

  // The result is NOT a new tile (first paid run, 2026-11-30): Flow stacks it on the clip's own tile as a new version
  // (a "stacks" badge; the edit history gains an "Extend" step and a "Redo Extend" button), and that tile's Download
  // now gives the whole edited take - the kept part of the clip plus the new seconds (5 s + 3 s = 8.04 s).
  if (!Number.isFinite(sceneLength) || sceneLength < seconds) throw new Error("Flow finished but the timeline does not show the extension. Look at the clip in Flow before running it again: it may be charged.");
  await ui.backButton(page).click();
  await pause(page, 2500);
  await ensureProjectGrid(page);
  const again = (await scanGrid(page, (assets) => assets.some((a) => a.name === found.name))).find((a) => a.name === found.name) ?? found;
  mkdirSync(s.output_dir, { recursive: true });
  const saved = await downloadTile(page, tileOf(page, again), join(s.output_dir, s.file_stem), s.download_quality ?? "original");
  const after = await readCredits(page).catch(() => undefined);
  if (balance !== undefined && after !== undefined) job.credits = balance - after;
  job.note = `Extended "${found.name}"${cutFrom !== undefined ? `, its first ${cutFrom.toFixed(2)} s cut,` : ""}${cutTo !== undefined ? ` from ${cutTo.toFixed(2)} s` : ""} by ${seconds} s: the file is the whole take (${sceneLength.toFixed(2)} s). Flow keeps it as a new version on the same tile; the clip's edit view shows "Redo Extend" and its history.`;
  return saved;
}

// ---- Scenes (mapped 2026-11-30) ----------------------------------------------------------------------------------
// Flow's own stitching. In a clip's edit view the timeline's + -> "Add clip" opens dialog "Select media" (generated
// videos, uploads, other projects); `Add media` puts it after the selected clip and the first add turns the clip into
// a SCENE (/scene/<uuid>, "Untitled Scene <date>"). On a scene's timeline every clip is a .cdk-drag (drag it to
// reorder) with its own left and right trim handle; right-click gives Copy / Paste / Save to Project / Download /
// Delete; `Download scene` gives one stitched mp4. The timeline scrolls in div.timeline-area, Zoom in/out change its
// scale (about 101 px a second fully in, 12.6 fully out). Nothing is generated: free.
// Trims are set on the timeline, not in the dialog: the first live run showed the dialog's trim and a trim made in the
// edit view before the scene existed both being dropped (a 0-3 s request came out 8 s, 2-5 s came out 0-5 s).

export interface SceneClip {
  asset?: string;
  file?: string;
  keep?: number;
  from?: number;
  to?: number;
}

async function waitSceneSettled(page: Page): Promise<void> {
  const busy = ui.creatingScene(page);
  for (let i = 0; i < 60 && (await busy.isVisible().catch(() => false)); i++) await pause(page, 1000);
  await pause(page, 1500);
}

const sceneClips = ui.sceneClips;

// Saves in flight, per page. A scene edit must wait for Flow's save before the next one: the first live builds lost a
// trim that way (the timeline showed it, a reload did not). Measured: a split's save (rpc oWTRd) takes ~6.4 s, then
// two short follow-ups; all done within ~10 s. A request begun before a page change (edit view -> scene) may never
// report finishing, so the list is emptied on navigation and anything older than 40 s is ignored.
const pendingSaves = new WeakMap<Page, Map<unknown, number>>();
function trackSaves(page: Page): Map<unknown, number> {
  let map = pendingSaves.get(page);
  if (map) return map;
  map = new Map();
  const m = map;
  const done = (r: unknown) => m.delete(r);
  page.on("request", (r) => {
    if (r.method() === "POST" && ui.SAVE_REQUEST.test(r.url())) m.set(r, Date.now());
  });
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) m.clear();
  });
  pendingSaves.set(page, map);
  return map;
}

async function waitForSaves(page: Page, timeoutMs = 45_000): Promise<void> {
  const map = trackSaves(page);
  await pause(page, 600); // let the edit's request start
  const deadline = Date.now() + timeoutMs;
  const busy = () => [...map.values()].some((t) => Date.now() - t < 40_000);
  let quietSince = 0;
  while (Date.now() < deadline) {
    if (busy()) quietSince = 0;
    else if (!quietSince) quietSince = Date.now();
    else if (Date.now() - quietSince >= 800) return;
    await pause(page, 200);
  }
  // Carry on: the saved scene is read back after a reload at the end, which catches a save that was lost.
}

async function zoomTimeline(page: Page, dir: "in" | "out"): Promise<void> {
  const button = dir === "in" ? ui.zoomIn(page) : ui.zoomOut(page);
  for (let i = 0; i < 10; i++) {
    if (!(await button.isVisible().catch(() => false)) || (await button.isDisabled().catch(() => true))) break;
    await button.click({ timeout: 3000 }).catch(() => undefined);
    await pause(page, 250);
  }
  await pause(page, 400);
}

// Scrolls the timeline so an element sits in the middle of the window.
async function centreOnTimeline(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  const width = (await page.evaluate(() => window.innerWidth));
  if (!box || (box.x > 120 && box.x + Math.min(box.width, 40) < width - 120)) return;
  await ui.timelineArea(page).evaluate((el, dx) => (el.scrollLeft += dx), box.x - width / 2);
  await pause(page, 400);
}

// Every clip has trim handles, invisible (opacity 0) unless the clip is selected, yet they still take the pointer.
// Neighbouring clips' handles overlap, and on a short clip they cover its body, so a press "on" a handle or a clip can
// land on another clip's handle and trim the wrong clip (the first live builds cut clip 1 to 0.1 s that way while the
// scene's clock looked right). So every press point is checked first: what is under the pointer must belong to the
// target, and a press on a clip's body must not hit any handle.
async function pressPoint(page: Page, target: Locator, body: boolean): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (!box) throw new Error("That part of Flow's scene timeline is not on screen.");
  const width = (await page.evaluate(() => window.innerWidth));
  const fx = body ? [0.5, 0.35, 0.65, 0.2, 0.8] : [0.5, 0.25, 0.75, 0.1, 0.9];
  const fy = [0.5, 0.25, 0.75];
  let blocker = "";
  for (const yf of fy)
    for (const xf of fx) {
      const x = box.x + box.width * xf, y = box.y + box.height * yf;
      if (x < 4 || x > width - 4) continue;
      const verdict = await target.evaluate(
        (el, [px, py, isBody, handleSel]) => {
          const hit = document.elementFromPoint(px as number, py as number);
          if (!hit) return "nothing";
          if (!el.contains(hit)) return `${hit.tagName.toLowerCase()}.${String((hit as HTMLElement).className).split(" ")[0]}`;
          return isBody && hit.closest(handleSel as string) ? "a handle" : "ok";
        },
        [x, y, body, `${ui.SEL.clipLeftHandle}, ${ui.SEL.clipRightHandle}`] as const,
      );
      if (verdict === "ok") return { x, y };
      blocker = verdict;
    }
  throw new Error(`Could not find a clear spot to press on Flow's scene timeline (${blocker ? `in the way: ${blocker}` : `it is off screen at x ${Math.round(box.x)}-${Math.round(box.x + box.width)} of ${width}`}).`);
}

async function dragBy(page: Page, target: Locator, dx: number): Promise<void> {
  const width = (await page.evaluate(() => window.innerWidth));
  let left = dx;
  for (let hop = 0; hop < 14 && Math.abs(left) >= 0.5; hop++) {
    await centreOnTimeline(page, target);
    const { x: x0, y } = await pressPoint(page, target, false);
    // Every hop starts and ends inside the window: a handle released off-screen left the next drag dead.
    const room = left < 0 ? -(x0 - 8) : width - 8 - x0;
    const step = left < 0 ? Math.max(left, room, -500) : Math.min(left, room, 500);
    if (Math.abs(step) < 0.5) {
      await ui.timelineArea(page).evaluate((el, d) => (el.scrollLeft += d), left < 0 ? -300 : 300);
      await pause(page, 300);
      continue;
    }
    await page.mouse.move(x0, y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(x0 + (step * i) / 10, y);
      await pause(page, 30);
    }
    await page.mouse.up();
    await waitForSaves(page);
    left -= step;
  }
}

// Trim handles only answer on the SELECTED clip: a click on its body (clear of every handle) selects it.
async function selectSceneClip(page: Page, index: number): Promise<void> {
  const clip = sceneClips(page).nth(index);
  await centreOnTimeline(page, clip);
  const isSelected = async () => /\bselected\b/.test((await clip.getAttribute("class")) ?? "");
  for (let attempt = 0; attempt < 3 && !(await isSelected()); attempt++) {
    // A transparent menu backdrop can swallow the click (seen after a split): click it away first, never Escape.
    await clearBackdrops(page);
    await centreOnTimeline(page, clip);
    const { x, y } = await pressPoint(page, clip, attempt === 0);
    await page.mouse.click(x, y);
    await pause(page, 700);
  }
  if (!(await isSelected())) {
    const box = await clip.boundingBox();
    const under = box
      ? await page.evaluate(([x, y]) => {
          const e = document.elementFromPoint(x, y);
          return e ? `${e.tagName.toLowerCase()}.${String((e as HTMLElement).className).slice(0, 60)}` : "nothing";
        }, [box.x + box.width / 2, box.y + box.height / 2] as const)
      : "no box";
    throw new Error(`Could not select clip ${index + 1} on Flow's scene timeline (under the pointer: ${under}).`);
  }
}

// The timeline as data, read off the time ruler: x -> seconds with the ruler's own scale (its second marks) and its
// zero at the first clip's left edge (the scene always starts there), so it holds at any zoom and scroll.
export interface TimelineClip {
  clip: number;
  start: number;
  end: number;
  length: number;
  selected: boolean;
  /** Where its trim handles sit on the ruler (left = start, right = end). */
  handles: { left: number; right: number };
}
export interface Timeline {
  pixels_per_second: number;
  total: number;
  playhead?: number;
  clips: TimelineClip[];
}

export async function readTimeline(page: Page): Promise<Timeline> {
  const raw = await page.evaluate((sel) => {
    const rect = (e: Element | null) => (e ? e.getBoundingClientRect() : null);
    const labels = [...document.querySelectorAll(sel.timeLabel)].map((l) => ({ t: Number(l.textContent), x: l.getBoundingClientRect().x })).filter((l) => Number.isFinite(l.t));
    const clips = [...document.querySelectorAll(sel.sceneClipBox)].map((c) => {
      const r = c.getBoundingClientRect();
      const lh = rect(c.querySelector(sel.clipLeftHandle));
      const rh = rect(c.querySelector(sel.clipRightHandle));
      return { x: r.x, w: r.width, selected: c.classList.contains("selected"), lx: lh?.x, rx: rh ? rh.x + rh.width : undefined };
    });
    const ph = rect(document.querySelector(sel.playhead));
    return { labels, clips, playheadX: ph ? ph.x + ph.width / 2 : undefined };
  }, ui.SEL);
  if (raw.labels.length < 2 || !raw.clips.length) throw new Error("Flow's scene timeline is not on screen.");
  const a = raw.labels[0], b = raw.labels[raw.labels.length - 1];
  const pps = (b.x - a.x) / (b.t - a.t);
  const x0 = raw.clips[0].x;
  const sec = (x: number) => Math.round(((x - x0) / pps) * 100) / 100;
  const clips = raw.clips.map((c, i) => ({
    clip: i + 1,
    start: sec(c.x),
    end: sec(c.x + c.w),
    length: Math.round((c.w / pps) * 100) / 100,
    selected: c.selected,
    handles: { left: sec(c.lx ?? c.x), right: sec(c.rx ?? c.x + c.w) },
  }));
  const total = await totalSeconds(page);
  return {
    pixels_per_second: Math.round(pps * 10) / 10,
    total: Number.isFinite(total) ? Math.round(total * 100) / 100 : clips[clips.length - 1].end,
    ...(raw.playheadX !== undefined ? { playhead: sec(raw.playheadX) } : {}),
    clips,
  };
}

// Each clip's length in seconds, from the ruler (about 0.01 s fully zoomed in).
async function clipSeconds(page: Page): Promise<number[]> {
  return (await readTimeline(page)).clips.map((c) => c.length);
}

// Read-only: opens a scene (or a video's edit view) and returns its timeline, then goes back to the grid.
export async function sceneTimeline(name: string): Promise<Timeline & { title: string; kind: "scene" | "video" }> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await ensureProjectGrid(page);
  const matches = (x: FlowAsset) => (x.kind === "scene" || x.kind === "video") && x.name.toLowerCase().startsWith(name.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No scene or video whose title starts with "${name}". Use flow_assets to list titles.`);
  await openTile(page, found.name, true, [found.kind], /\/(edit|scene)\//);
  try {
    await zoomTimeline(page, "in");
    return { title: found.name, kind: found.kind === "scene" ? "scene" : "video", ...(await readTimeline(page)) };
  } finally {
    await ui.backButton(page).click().catch(() => {});
    await pause(page, 2000);
    await ensureProjectGrid(page).catch(() => {});
  }
}


async function currentSeconds(page: Page): Promise<number> {
  const m = ui.CURRENT_TIME.exec(await ui.playback(page).innerText({ timeout: 5000 }).catch(() => ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 24 : NaN;
}

// The programmed ruler: the playhead goes to `t` seconds by one click on the ruler's numbered row at the x the ruler
// itself gives for t (first clip's left edge + t x pixels per second), checked on Flow's "Current time" clock and
// corrected. Measured: 1.00, 2.50 and 6.50 s exact, 4.25 s one frame off before correction. No handle is touched.
async function setPlayhead(page: Page, t: number): Promise<number> {
  let x: number | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    const g = await page.evaluate(
      (sel) => {
        const l = document.querySelector(sel.timeLabel)?.getBoundingClientRect();
        const c = document.querySelector(sel.sceneClipBox)?.getBoundingClientRect();
        return l && c ? { y: l.y + l.height / 2, x0: c.x } : null;
      },
      ui.SEL,
    );
    if (!g) throw new Error("Flow's scene timeline is not on screen.");
    const pps = await timelineScale(page);
    const width = (await page.evaluate(() => window.innerWidth));
    const want = g.x0 + t * pps;
    if (want < 40 || want > width - 40) {
      await ui.timelineArea(page).evaluate((el, dx) => (el.scrollLeft += dx), want - width / 2);
      await pause(page, 400);
      continue;
    }
    x = x === undefined ? want : x;
    await clearBackdrops(page);
    await page.mouse.click(x, g.y);
    await pause(page, 450);
    const got = await currentSeconds(page);
    if (Math.abs(got - t) <= 0.5 / 24) return got;
    x += (t - got) * pps;
  }
  const got = await currentSeconds(page);
  if (Math.abs(got - t) > 1.5 / 24) throw new Error(`Could not put Flow's playhead at ${t.toFixed(2)} s (it is at ${got.toFixed(2)} s).`);
  return got;
}

// Splits the clip under the playhead at `t`; the timeline must then hold one more clip, with a join at t.
async function splitAt(page: Page, t: number): Promise<void> {
  const before = (await readTimeline(page)).clips.length;
  await setPlayhead(page, t);
  const button = ui.splitClip(page);
  if (!(await button.isEnabled().catch(() => false))) throw new Error(`Flow will not split at ${t.toFixed(2)} s (the playhead is on a clip's edge).`);
  await button.click({ timeout: 5000 });
  await waitForSaves(page);
  const after = await readTimeline(page);
  if (after.clips.length !== before + 1) throw new Error(`Flow did not split the clip at ${t.toFixed(2)} s.`);
  if (!after.clips.some((c) => Math.abs(c.start - t) <= 0.06)) throw new Error(`Flow split the clip, but not at ${t.toFixed(2)} s.`);
}

// Sets clip `index` of the open scene to source seconds [from, to]: opened to its full length with its handles (an
// outward drag, the one move that cannot cut the wrong clip short), then cut by the programmed ruler - split at the
// exact second, delete the piece outside - and every step checked on the timeline read off the ruler. Returns the
// clip's full length.
async function trimSceneClip(page: Page, index: number, from?: number, to?: number): Promise<number> {
  // Handles looked up inside the clip itself: some clips render none until selected, so a global nth() can point at
  // the wrong clip's handle or at nothing (a re-trim waited 30 s on one).
  const left = ui.clipHandle(sceneClips(page).nth(index), "left");
  const right = ui.clipHandle(sceneClips(page).nth(index), "right");
  await zoomTimeline(page, "in");
  await selectSceneClip(page, index);
  // The playhead's hit area (16 px) sits over the handles when it rests on a clip edge - where every split leaves it.
  const parkPlayhead = async () => {
    const c = (await readTimeline(page)).clips[index];
    await setPlayhead(page, (c.start + c.end) / 2).catch(() => undefined);
  };
  await parkPlayhead();
  const lengths = async () => (await readTimeline(page)).clips.map((c) => c.length);
  const others = (all: number[], skip: number[]) => all.filter((_, k) => !skip.includes(k));
  const before = await lengths();
  for (let i = 0; i < 8; i++) {
    const was = (await lengths())[index];
    await dragBy(page, left, -2000);
    await dragBy(page, right, 2000);
    if (Math.abs((await lengths())[index] - was) < 0.03) break;
  }
  const opened = await lengths();
  const unchanged = (now: number[], ref: number[], skip: number[]) => {
    const a = others(now, skip), b = others(ref, skip);
    const k = a.findIndex((s, i) => Math.abs(s - b[i]) > 0.1);
    if (k >= 0) throw new Error(`Trimming clip ${index + 1} changed another clip's length. Check the scene in Flow.`);
  };
  unchanged(opened, before, [index]);
  const full = opened[index];
  const a = Math.max(0, Math.min(from ?? 0, full - 0.5));
  const b = Math.max(a + 0.5, Math.min(to ?? full, full));
  if (b < full - 1 / 24) {
    const start = (await readTimeline(page)).clips[index].start;
    await splitAt(page, start + b);
    await deleteSceneClip(page, index + 1);
  }
  if (a > 1 / 24) {
    const start = (await readTimeline(page)).clips[index].start;
    await splitAt(page, start + a);
    await deleteSceneClip(page, index);
  }
  const now = await lengths();
  if (now.length !== opened.length) throw new Error(`Trimming clip ${index + 1} left ${now.length} clips instead of ${opened.length}. Check the scene in Flow.`);
  if (Math.abs(now[index] - (b - a)) > 0.1) throw new Error(`Could not trim clip ${index + 1} to ${a.toFixed(2)}-${b.toFixed(2)} s (it is ${now[index].toFixed(2)} s long).`);
  unchanged(now, opened, [index]);
  return full;
}

// A zoom where the shortest clip is wide enough to grab clear of its handles (48 px), as far out as allows it.
async function zoomForMoves(page: Page): Promise<void> {
  await zoomTimeline(page, "out");
  for (let i = 0; i < 10; i++) {
    const pps = await timelineScale(page);
    const shortest = Math.min(...(await clipWidths(page)));
    if (shortest >= 48) return;
    const zin = ui.zoomIn(page);
    if (await zin.isDisabled().catch(() => true)) return;
    await zin.click({ timeout: 3000 }).catch(() => undefined);
    await pause(page, 300);
    void pps;
  }
}

// Drags clip `from` to slot `to` (0-based); Flow's clips are CDK drag items, so the pointer travels in steps.
async function moveSceneClip(page: Page, from: number, to: number): Promise<void> {
  if (from === to) return;
  await zoomForMoves(page);
  const clips = sceneClips(page);
  await centreOnTimeline(page, clips.nth(Math.min(from, to)));
  const src = await pressPoint(page, clips.nth(from), true);
  const dst = await clips.nth(to).boundingBox();
  if (!dst) throw new Error("Flow's scene timeline does not show both clips.");
  const x1 = to > from ? dst.x + dst.width * 0.75 : dst.x + dst.width * 0.25;
  await page.mouse.move(src.x, src.y);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(src.x + ((x1 - src.x) * i) / 20, src.y + (i < 20 ? 2 : 0));
    await pause(page, 40);
  }
  await pause(page, 300);
  await page.mouse.up();
  await waitForSaves(page);
}

async function deleteSceneClip(page: Page, index: number): Promise<void> {
  await zoomTimeline(page, "in");
  const clip = sceneClips(page).nth(index);
  await centreOnTimeline(page, clip);
  // Anywhere inside this clip, its own handles included: a split-off piece can be narrower than its two handles.
  // A transparent backdrop left by an earlier click swallowed the right-click once (2026-11-30), so backdrops are
  // clicked away first - never Escape, which leaves the scene editor altogether.
  const del = ui.clipMenuDelete(page);
  for (let attempt = 0; attempt < 3 && !(await del.isVisible().catch(() => false)); attempt++) {
    await clearBackdrops(page);
    const { x, y } = await pressPoint(page, clip, false);
    await page.mouse.click(x, y, { button: "right" });
    await del.waitFor({ state: "visible", timeout: 2500 }).catch(() => undefined);
  }
  const before = await sceneClips(page).count();
  await del.click({ timeout: 5000 });
  // Wait for the timeline to settle: one clip fewer, and the menu and its backdrop gone.
  for (let i = 0; i < 20 && (await sceneClips(page).count()) >= before; i++) await pause(page, 300);
  await del.waitFor({ state: "hidden", timeout: 5000 }).catch(() => undefined);
  await clearBackdrops(page);
  await waitForSaves(page);
}

// A clip's identity on the timeline is its width, i.e. its length: thumbnails are data: URIs that Flow redraws after a
// move (the first live reorder worked, and a thumbnail check reported that it had not).
const clipWidths = (page: Page) =>
  page.evaluate((sel) => [...document.querySelectorAll(sel)].map((c) => c.getBoundingClientRect().width), ui.SEL.sceneClipBox);

async function addClipToScene(page: Page, clip: { name: string; upload: boolean }): Promise<void> {
  // The + sits after the SELECTED clip, so select the last one to append at the end.
  // Flow puts the new clip after the clip under the PLAYHEAD (a build with the playhead at 0 put the third clip
  // second), so the playhead goes into the last clip by the programmed ruler, and that clip is selected as well.
  await zoomTimeline(page, "in");
  const tl = await readTimeline(page);
  const lastClip = tl.clips[tl.clips.length - 1];
  await setPlayhead(page, (lastClip.start + lastClip.end) / 2);
  await selectSceneClip(page, tl.clips.length - 1);
  for (let i = 0; i < 3 && !(await ui.addClipItem(page).isVisible().catch(() => false)); i++) {
    await ui.addClip(page).last().click({ timeout: 5000 }).catch(() => undefined);
    await pause(page, 900);
  }
  await ui.addClipItem(page).click({ timeout: 5000 }).catch(() => {
    throw new Error("Flow's timeline offered no \"Add clip\".");
  });
  const dialog = ui.selectMediaDialog(page);
  await dialog.waitFor({ state: "visible", timeout: 10_000 });
  await ui.mediaTab(dialog, clip.upload ? ui.TAB.uploads : ui.TAB.videos).click({ timeout: 4000 }).catch(() => undefined);
  await pause(page, 800);
  const option = ui.mediaOption(dialog, clip.name);
  if (!(await option.isVisible().catch(() => false))) {
    await ui.mediaSearch(dialog).fill(clip.name).catch(() => undefined);
    await pause(page, 1500);
  }
  if (!(await option.isVisible().catch(() => false))) {
    await page.keyboard.press("Escape");
    throw new Error(`"${clip.name}" is not in Flow's Select media list (${clip.upload ? "Uploads" : "Videos"}).`);
  }
  if ((await option.getAttribute(ui.ATTR.selected)) !== "true") await option.click();
  await pause(page, 1200);
  await ui.mediaAdd(dialog).click({ timeout: 5000 });
  await dialog.waitFor({ state: "hidden", timeout: 15_000 }).catch(() => undefined);
  await waitSceneSettled(page);
  await waitForSaves(page);
}

async function openTile(page: Page, name: string, exact: boolean, kinds: FlowAsset["kind"][], url: RegExp): Promise<void> {
  const matches = (a: FlowAsset) => kinds.includes(a.kind) && (a.name === name || (!exact && a.name.toLowerCase().startsWith(name.toLowerCase())));
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No ${kinds.join(" or ")} called "${name}" in the project. Use flow_assets to list titles.`);
  const tile = tileOf(page, found);
  await tile.scrollIntoViewIfNeeded();
  await hoverTile(page, tile);
  const box = await tile.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  else await tile.click();
  await page.waitForURL(url, { timeout: 20_000 });
  await pause(page, 3500);
}

// Builds or edits a scene to match `scene_clips`: the final cut in play order. Entries name a project video (asset),
// a local video (file, uploaded first) or, when editing an existing scene (scene_edit), one of its clips (keep: n,
// 1-based). Existing clips not kept are deleted; then the order is fixed; then every clip with from/to is trimmed.
export async function runScene(job: Job): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const want = s.scene_clips ?? [];
  trackSaves(page);
  await ensureProjectGrid(page);

  // Local files go up first (videos meet Flow's rights question, which only the user may answer).
  const names = new Map<number, { name: string; upload: boolean }>();
  for (const [i, c] of want.entries()) {
    if (c.file) {
      step(job, `uploading clip ${i + 1}`);
      names.set(i, { name: await uploadAsset(page, job, c.file, `clip${i + 1}`), upload: true });
    } else if (c.asset) names.set(i, { name: c.asset, upload: false });
  }

  // slot[k] = which entry of `want` timeline clip k is; existing clips that are not kept get -1.
  let slot: number[];
  await ensureProjectGrid(page);
  if (s.scene_edit) {
    step(job, "opening the scene");
    await openTile(page, s.scene_edit, false, ["scene"], /\/scene\//);
    await zoomTimeline(page, "out");
    const existing = await sceneClips(page).count();
    slot = Array.from({ length: existing }, (_, k) => want.findIndex((c) => c.keep === k + 1));
    for (const c of want) if (c.keep !== undefined && (c.keep < 1 || c.keep > existing)) throw new Error(`keep: ${c.keep} - the scene has ${existing} clips.`);
  } else {
    step(job, "opening the first clip");
    const first = names.get(0)!;
    await openTile(page, first.name, first.upload, ["video"], /\/(edit|scene)\//);
    slot = [0];
  }

  for (const [i] of want.entries()) {
    if (slot.includes(i) || !names.has(i)) continue;
    step(job, `adding clip ${i + 1} of ${want.length}`);
    await zoomTimeline(page, "in");
    const beforeLens = (await readTimeline(page)).clips.map((c) => c.length);
    await addClipToScene(page, names.get(i)!);
    await zoomTimeline(page, "in");
    const afterLens = (await readTimeline(page)).clips.map((c) => c.length);
    if (afterLens.length <= beforeLens.length) throw new Error(`Clip ${i + 1} ("${names.get(i)!.name}") did not land on the scene's timeline.`);
    // Flow inserts after the SELECTED clip; a live build put the third clip second. Find where the new clip went (the
    // slot whose removal gives back the old lengths) and drag it to the end if it is not there.
    const fits = afterLens
      .map((_, j) => j)
      .filter((j) => afterLens.filter((_, k) => k !== j).every((l, k) => Math.abs(l - beforeLens[k]) <= 0.06));
    // The first add turns a single video into a scene built from the ORIGINAL clip, so its length may change (an
    // earlier trim in its edit view is dropped); with one clip before, the new one can only be second.
    const landed = beforeLens.length === 1 ? 1 : fits.includes(afterLens.length - 1) ? afterLens.length - 1 : fits[0];
    if (landed === undefined) throw new Error(`Adding clip ${i + 1} changed the other clips. Check the scene in Flow.`);
    if (landed !== afterLens.length - 1) {
      step(job, `moving clip ${i + 1} to the end`);
      await moveSceneClip(page, landed, afterLens.length - 1);
      await zoomTimeline(page, "in");
      const moved = (await readTimeline(page)).clips.map((c) => c.length);
      const expectedOrder = [...afterLens.filter((_, k) => k !== landed), afterLens[landed]];
      if (moved.some((l, k) => Math.abs(l - expectedOrder[k]) > 0.06)) throw new Error(`Flow put clip ${i + 1} in slot ${landed + 1} and it could not be moved to the end.`);
    }
    slot.push(i);
  }
  if (!/\/scene\//.test(page.url())) throw new Error("Flow did not turn the clips into a scene.");

  try {
  for (let k = slot.length - 1; k >= 0; k--) {
    if (slot[k] !== -1) continue;
    step(job, `removing clip ${k + 1}`);
    const before = await sceneClips(page).count();
    await deleteSceneClip(page, k);
    if ((await sceneClips(page).count()) >= before) throw new Error(`Flow did not delete clip ${k + 1} from the scene.`);
    slot.splice(k, 1);
  }

  // Order: put entry 0 first, then entry 1, ... by dragging each into place; the thumbnails confirm every move.
  for (let target = 0; target < slot.length; target++) {
    const at = slot.indexOf(target);
    if (at === target) continue;
    step(job, `moving clip ${target + 1} into place`);
    await zoomForMoves(page);
    const widths = await clipWidths(page);
    const expected = [...widths];
    expected.splice(target, 0, ...expected.splice(at, 1));
    await moveSceneClip(page, at, target);
    const now = await clipWidths(page);
    // Clips of the same length cannot be told apart this way; then the move is taken on trust.
    const distinct = new Set(widths.map((w) => Math.round(w))).size === widths.length;
    if (distinct && now.some((w, k) => Math.abs(w - expected[k]) > 2)) throw new Error(`Flow did not move clip ${at + 1} to position ${target + 1}.`);
    const [moved] = slot.splice(at, 1);
    slot.splice(target, 0, moved);
  }

  // Flow's scene editor keeps a client copy that can drift from what it saves (a live run showed 4 clips on screen
  // and 3 after a reload, and a "video failed to load" state with every clip's dragging and menu disabled). The saved
  // scene is the truth: after each clip's cut the scene is reloaded and that clip checked; a mismatch gets the cut
  // again (each cut opens the clip fully first, so repeating it is safe).
  const reloadScene = async () => {
    await waitForSaves(page);
    for (let i = 0; i < 3; i++) {
      await page.reload({ waitUntil: "domcontentloaded" });
      await ui.playback(page).waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined);
      await pause(page, 3500);
      const disabled = await page.evaluate((sel) => [...document.querySelectorAll(sel)].some((c) => c.classList.contains("cdk-drag-disabled")), ui.SEL.sceneClipBox);
      if (!disabled) break;
    }
    await zoomTimeline(page, "in");
  };
  // The clip order as built (lengths in play order), to check that the saved scene kept it.
  await zoomTimeline(page, "in");
  const built = (await readTimeline(page)).clips.map((c) => c.length);
  await reloadScene();
  const expected = (await readTimeline(page)).clips.map((c) => c.length);
  if (expected.length === built.length && expected.some((l, k) => Math.abs(l - built[k]) > 0.1))
    throw new Error(`The saved scene does not keep the clips as put together (saved ${expected.map((l) => l.toFixed(2)).join(" / ")} s, built ${built.map((l) => l.toFixed(2)).join(" / ")} s). Check it in Flow.`);
  if (expected.length !== slot.length) throw new Error(`The saved scene has ${expected.length} clips, not the ${slot.length} that were put together. Check it in Flow.`);
  for (let k = 0; k < slot.length; k++) {
    const c = want[slot[k]];
    if (c.from === undefined && c.to === undefined && c.keep !== undefined) continue;
    for (let attempt = 0; ; attempt++) {
      step(job, `${attempt ? "re-trimming" : "trimming"} clip ${k + 1}`);
      const full = await trimSceneClip(page, k, c.from, c.to);
      const a = Math.max(0, Math.min(c.from ?? 0, full - 0.5));
      expected[k] = Math.max(a + 0.5, Math.min(c.to ?? full, full)) - a;
      await reloadScene();
      let now = (await readTimeline(page)).clips.map((x) => x.length);
      // A split can be saved while the delete of the piece it cut off is lost (a race in Flow's saving, seen live):
      // the piece is back after the reload, recognisable by its length - the head is `a` long, the tail full - b.
      for (let fix = 0; fix < 2 && now.length > expected.length; fix++) {
        const head = a > 1 / 24 && Math.abs(now[k] - a) <= 0.1;
        const tail = Math.abs((now[k + 1] ?? -1) - (full - expected[k] - a)) <= 0.1 && Math.abs(now[k] - expected[k]) <= 0.1;
        if (!head && !tail) break;
        step(job, `removing a cut-off piece of clip ${k + 1}`);
        await deleteSceneClip(page, head ? k : k + 1);
        await reloadScene();
        now = (await readTimeline(page)).clips.map((x) => x.length);
      }
      const ok = now.length === expected.length && now.every((l, i) => i > k || Math.abs(l - expected[i]) <= 0.1);
      if (ok) break;
      if (attempt >= 2) throw new Error(`Flow did not keep clip ${k + 1} as cut (saved: ${now.map((l) => l.toFixed(2)).join(" / ")} s; wanted clip ${k + 1} = ${expected[k].toFixed(2)} s).`);
    }
  }
  } catch (err) {
    // Say what the timeline looks like now, read off the ruler, so the next step starts from facts.
    const now = await readTimeline(page).catch(() => undefined);
    if (now) (err as Error).message += ` Timeline now: ${now.clips.map((c) => `${c.clip}: ${c.start}-${c.end} s`).join(", ")} (${now.total} s).`;
    throw err;
  }

  const titleBox = ui.projectTitle(page);
  if (s.scene_title?.trim()) {
    await titleBox.fill(s.scene_title.trim()).catch(() => undefined);
    await titleBox.press("Enter").catch(() => undefined);
    await pause(page, 1200);
  }
  const title = (await titleBox.inputValue().catch(() => "")) || s.scene_title || "";
  await zoomTimeline(page, "in");
  const timeline = await readTimeline(page);
  const total = timeline.total;

  step(job, "downloading the scene");
  await useOwnDownloadDir(page);
  const before = downloadsNow();
  await ui.downloadScene(page).click();
  const file = await waitForDownloadedFile(page, before, 600_000);
  mkdirSync(s.output_dir, { recursive: true });
  const target = `${join(s.output_dir, s.file_stem)}${extensionOf(file)}`;
  renameSync(file, target);
  await ui.backButton(page).click().catch(() => {});
  await pause(page, 2000);
  await ensureProjectGrid(page).catch(() => {});
  job.credits = 0;
  job.note = `Scene "${title}": ${slot.length} clips (${timeline.clips.map((c) => `${c.clip}: ${c.start}-${c.end} s`).join(", ")}), ${total.toFixed(2)} s, downloaded as one file. It stays in the project: flow_download "${title}" fetches it again, flow_scene with scene: "${title}" edits it.`;
  return [target];
}

// A snapshot of what Flow showed, for checking a new path after its first runs (<HOME>/debug).
function writeDebug(name: string, text: string): void {
  try {
    const dir = join(HOME_DIR, "debug");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.txt`), text.slice(0, 200_000));
  } catch {
    // never let a debug note break a paid job
  }
}

// The agent session panel hides the composer, so a toggle attempted underneath it does nothing at all. Leaving agent
// mode on then breaks the NEXT job, which expects the plain composer - a free character build failed that way. So this
// confirms the toggle actually landed rather than assuming the click worked.
async function setAgentMode(page: Page, on: boolean): Promise<void> {
  const agent = ui.agentToggle(page);
  // Playwright says why a click did not land ("<div ...> intercepts pointer events", "element is not visible"); keep
  // that, so a failure names what was in the way instead of guessing.
  let why = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    await clearBackdrops(page);
    await closeAgentSettings(page);
    const state = await agentIsOn(page);
    if (state === on) return;
    if (state === null) {
      // No switch on this layout (#43). Off is what it already is; on cannot be reached from here.
      if (!on) return;
      throw new Error("This Flow layout has no Agent switch, so agent mode cannot be turned on from here. Use flow_generate (one scene at a time) instead.");
    }
    await agent.click({ timeout: 8000 }).catch((err: Error) => {
      const lines = err.message.split("\n").map((l) => l.trim());
      why = (lines.find((l) => /intercepts pointer events|not visible|not enabled|detached|not stable/.test(l)) ?? lines[0]).slice(0, 200);
    });
    await pause(page, 1500);
  }
  const final = await agentIsOn(page);
  if (final !== on && !(final === null && !on)) {
    throw new Error(`Could not switch Agent mode ${on ? "on" : "off"}${why ? ` (${why})` : "; the click landed but the toggle did not change"}.`);
  }
}

// "Never" lets the agent generate without asking; it is switched back to "Always" as soon as the batch ends.
async function setAgentSettings(page: Page, confirm: "Always" | "Never", imageAspect?: string): Promise<void> {
  // Scoped to the prompt box: Flow added a second "Settings" button to the top bar ("View settings", seen 2026-10-13),
  // and an unscoped lookup matched both and failed every agent batch.
  // Renamed "Settings" -> "Agent settings" on 2026-11-21; either name works.
  await clearBackdrops(page);
  await ui.agentSettingsButton(page).click();
  try {
    await ui.agentSettingsHeading(page).waitFor({ state: "visible", timeout: 8000 });
    await ui.agentConfirmRadio(page, confirm).click();
    if (imageAspect) {
      // Aspect, outputs and model now live in the "Image defaults" sub-panel, and every change saves by itself.
      const defaults = ui.agentImageDefaults(page);
      if (await defaults.isVisible().catch(() => false)) {
        await defaults.click();
        await ui.imageDefaultsHeading(page).waitFor({ state: "visible", timeout: 8000 });
      }
      await ui.agentPanelRadio(page, imageAspect).click();
      await ui.agentPanelRadio(page, ui.RADIO.variants(1)).click();
      await pickAgentImageModel(page);
    }
    await pause(page, 300);
    // The old panel had a Save button; the new one saves as you go.
    const save = ui.saveButton(page);
    if (await save.isVisible().catch(() => false)) await save.click();
    await pause(page, 1200);
  } finally {
    // Saved or not, never leave the panel covering the composer: the next step needs the Agent button.
    await closeAgentSettings(page);
  }
}

// "Reuse prompt" on an agent-made tile opens the agent's session panel, which hides the normal composer.
async function closeAgentSession(page: Page): Promise<void> {
  const panel = ui.startNewSession(page);
  if (await panel.isVisible().catch(() => false)) {
    await ui.closeButton(page).click();
    await pause(page, 1000);
  }
  const clear = ui.clearPrompt(page);
  if (await clear.isVisible().catch(() => false)) await clear.click();
  else {
    await ui.promptBox(page).first().click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
  }
  await pause(page, 400);
}

const STOP_WORDS = new Set("the and with from into over under that this then than are was for her his its their onto next near across wide shot close scene image".split(" "));
const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9']{3,}/g)?.filter((w) => !STOP_WORDS.has(w)) ?? []);

// Returns, per scene, the indexes of the tiles that belong to it (best match first). A tile counts when at least
// half of the scene's meaningful words appear in the prompt Flow stored for that tile.
export function matchScenes(scenes: string[], prompts: string[]): number[][] {
  // Words that most scenes share (a long common style paragraph) say nothing about WHICH scene a picture is, and they
  // drowned the distinctive ones: 8 scenes sharing one style text matched 1 of 7 pictures (2026-11-07). Match on what
  // is particular to each scene.
  const all = scenes.map(words);
  const count = new Map<string, number>();
  for (const ws of all) for (const w of ws) count.set(w, (count.get(w) ?? 0) + 1);
  const common = (w: string) => scenes.length > 2 && (count.get(w) ?? 0) >= Math.max(2, Math.ceil(scenes.length * 0.6));
  const sceneWords = all.map((ws) => {
    const own = new Set([...ws].filter((w) => !common(w)));
    return own.size >= 3 ? own : ws;
  });
  const pairs: { scene: number; tile: number; score: number }[] = [];
  prompts.forEach((prompt, tile) => {
    const have = words(prompt);
    sceneWords.forEach((want, scene) => {
      const hit = [...want].filter((w) => have.has(w)).length;
      pairs.push({ scene, tile, score: want.size ? hit / want.size : 0 });
    });
  });
  pairs.sort((x, y) => y.score - x.score);
  const out: number[][] = scenes.map(() => []);
  const usedTiles = new Set<number>();
  // First give every scene its single best tile, then hand leftover tiles to their best scene as extra takes.
  for (const firstPass of [true, false]) {
    for (const { scene, tile, score } of pairs) {
      // a third of a scene's own words is plenty once the shared boilerplate is gone (the agent paraphrases)
      if (score < 0.3 || usedTiles.has(tile) || (firstPass && out[scene].length)) continue;
      out[scene].push(tile);
      usedTiles.add(tile);
    }
  }
  return out;
}

interface RoundOutcome {
  produced: number;
  timedOut: boolean;
  failedTiles: number;
  // What the agent wrote back, when it drew nothing (it answers in text instead of generating).
  reply?: string;
}

// Scenes per request to Flow's agent. 17 and 20 worked; 30 and 39 came back with nothing drawn (2026-11-07).
const AGENT_CHUNK = 20;

// One pass through Flow's agent for the given scene numbers: ask, wait, match the new tiles back to those scenes
// and download them. Returns how many scenes it actually delivered.
// Bulk downloads go at an even, human pace: as quick as the steps allow (about 2.5 s), then held to a random 4-4.4 s each
// (the user's call, 2026-10-19), in the spirit of the random pauses between generations. Before, each took ~5.6 s.
const downloadPace = () => 4000 + Math.random() * 400;

// Progress the panel and flow_wait show; with FLOW_MCP_DEBUG set, also a timed line on stderr to find slow steps.
const t0s = new WeakMap<Job, number>();
function step(job: Job, text: string | undefined): void {
  job.progress = text;
  if (!process.env.FLOW_MCP_DEBUG || !text) return;
  if (!t0s.has(job)) t0s.set(job, Date.now());
  console.error(`[flow-mcp ${job.id}] ${((Date.now() - t0s.get(job)!) / 1000).toFixed(1)}s ${text}`);
}

// One collection per batch, named after its folder and job, so a rerun never mixes with an older set.
const collectionFor = (job: Job) => `${basename(job.params.output_dir)}-${job.id}`;

async function agentRound(
  page: Page,
  job: Job,
  scenes: string[],
  indexes: number[],
  retry: boolean,
  files: string[],
  done: Set<number>,
): Promise<RoundOutcome> {
  const s = job.params;
  const aspect = s.aspect_ratio ?? "16:9";
  const base = Number(s.file_stem.match(/\d+/)?.[0] ?? 1);
  const numberOf = (i: number) => s.agent_numbers?.[i] ?? base + i;
  await ensureProjectGrid(page);
  const seenBefore = await scanGrid(page);
  // Ids are unique per generation; titles are not (the agent reuses wording), so only id-less tiles fall back to a name.
  const before = new Set<string>(seenBefore.map((a) => a.id).filter((v): v is string => Boolean(v)));
  const beforeNames = new Set<string>(seenBefore.filter((a) => !a.id).map((a) => a.name));
  await scrollToTop(page);

  const clear = ui.clearPrompt(page);
  if (await clear.isVisible().catch(() => false)) await clear.click();
  // Reference images ride along as ingredient chips, attached the way the + button does, once per round (the composer
  // is cleared between rounds). The script then names them, and each scene says which ones it uses.
  const refs = s.agent_refs ?? [];
  const assets = s.agent_ref_assets ?? [];
  if (refs.length) {
    for (const [k, name] of assets.entries()) {
      step(job, `attaching reference ${k + 1} of ${assets.length}`);
      await attachAsset(page, ui.addIngredients(page), name);
      await pause(page, 700);
    }
    const attached = await ui.ingredientButtons(page).count();
    if (attached < assets.length) throw new Error(`Only ${attached} of ${assets.length} reference image(s) attached in the agent composer.`);
  }
  const usesOf = (i: number) => s.agent_scene_refs?.[i];
  const script = indexes
    .map((i) => {
      const uses = usesOf(i);
      const tag = !refs.length || !uses ? "" : uses.length ? ` (use references: ${uses.join(", ")})` : " (no reference)";
      return `Scene ${numberOf(i)}${tag}: ${scenes[i].replace(/\s*\n+\s*/g, " ").trim()}`;
    })
    .join(" ");
  const legend = refs.length
    ? ` The ${refs.length} attached image(s) are references: ${refs.map((r, k) => `${assets[k] ?? `image ${k + 1}`} is ${r.name}`).join("; ")}. ` +
      `Whenever a scene shows one of them, keep it exactly as it looks in its reference (face, hair, clothing, shape, colours), ` +
      `but stage each scene as its own description says; the references are for likeness only, never copy their pose or background.`
    : "";
  const lead = retry
    ? `${indexes.length} image(s) from the last batch failed to generate. Generate them again now, one image per scene`
    : `Generate exactly ${indexes.length} separate images, one image per scene, in scene order`;
  const ask = `${lead}. Images only, never video. ${aspect} aspect ratio. Do not ask questions, generate them now.${legend} ${script}`;
  await ui.promptBox(page).first().click();
  await page.keyboard.insertText(ask);
  await pause(page, 800);
  const start = ui.startGeneration(page);
  if (!(await start.isEnabled())) throw new Error("Flow's agent did not accept the script (Start generation stayed disabled).");
  const textBefore = new Set((await ui.pageBody(page).innerText().catch(() => "")).split("\n").map((l) => l.trim()));
  await start.click();

  // The agent shows a Stop button while it works and "NN%" on every tile it is rendering.
  const deadline = Date.now() + (3 * 60_000 + indexes.length * 30_000);
  const stop = ui.stopButton(page);
  let idleSince = 0;
  let timedOut = false;
  for (;;) {
    await pause(page, 3000);
    const main = await ui.mainArea(page).innerText();
    const pending = main.match(/\d+%/g) ?? [];
    const working = pending.length > 0 || (await stop.isVisible().catch(() => false));
    step(job, working ? (pending.length ? `${pending.length} rendering` : "the agent is working") : "the agent has finished");
    if (working) idleSince = 0;
    else if (!idleSince) idleSince = Date.now();
    else if (Date.now() - idleSince > 8000) break;
    if (Date.now() > deadline) {
      // A tile that hangs must not sink the batch: stop the agent and keep whatever finished.
      timedOut = true;
      if (await stop.isVisible().catch(() => false)) await stop.click().catch(() => {});
      await pause(page, 2000);
      break;
    }
  }

  step(job, "checking for failed tiles");
  const failedTiles = await retryNewErrorTiles(page, before, true)
    .then((r) => r.errors)
    .catch(() => 0);
  const fresh = (await scanGrid(page)).filter((t) => t.id && !before.has(t.id) && !beforeNames.has(t.name) && t.kind === "image");
  if (!fresh.length) {
    // Nothing drawn: keep what the agent wrote instead, so the reason reaches the user rather than a silent retry.
    const reply = (await ui.pageBody(page).innerText().catch(() => ""))
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 25 && !textBefore.has(l) && !/^\d+%/.test(l) && !l.startsWith("Generate exactly") && !l.includes("Scene 1"))
      .join(" ")
      .slice(0, 600);
    await closeAgentSession(page);
    return { produced: 0, timedOut, failedTiles, reply: reply || undefined };
  }

  // Tiles finish in any order and the agent rewords prompts, so each image is matched back to its scene by the
  // prompt Flow stored for it ("Reuse prompt" puts that text in the composer).
  const prompts: string[] = [];
  for (const [k, tile] of fresh.entries()) {
    step(job, `matching image ${k + 1} of ${fresh.length} to its scene`);
    await scanGrid(page, (seen) => seen.some((x) => x.id === tile.id));
    const el = ui.mediaTile(page, tile.id!);
    await el.scrollIntoViewIfNeeded();
    await el.hover();
    await ui.tileReusePrompt(el).click();
    await pause(page, 900);
    prompts.push(await ui.promptBox(page).first().innerText());
  }
  await closeAgentSession(page);

  const assigned = matchScenes(
    indexes.map((i) => scenes[i]),
    prompts,
  );
  const drop = Number(process.env.FLOW_MCP_SIMULATE_MISSING ?? 0); // test hook: pretend this scene number failed
  mkdirSync(s.output_dir, { recursive: true });
  const wanted: { scene: number; id: string; stem: string }[] = [];
  for (const [n, tileIndexes] of assigned.entries()) {
    const sceneIndex = indexes[n];
    if (!tileIndexes.length || (numberOf(sceneIndex) === drop && !s.agent_numbers)) continue;
    for (const [v, tileIndex] of tileIndexes.entries())
      wanted.push({ scene: sceneIndex, id: fresh[tileIndex].id!, stem: join(s.output_dir, `scene-${String(numberOf(sceneIndex)).padStart(2, "0")}${v ? `-v${v + 1}` : ""}`) });
  }
  let produced = 0;
  if ((s.download_quality ?? "original") === "original" && wanted.length) {
    // The user's way (2026-11-07): gather the whole batch into one collection and fetch it as ONE ZIP, instead of a
    // tile menu per image (4.2 s each). Originals only; an upscaled batch still goes tile by tile.
    const saved = await collectAndDownload(page, job, collectionFor(job), wanted);
    files.push(...saved.values());
  } else {
    for (const w of wanted) {
      const started = Date.now();
      // New tiles sit at the top of the grid, so a scan is only needed when this one has scrolled out of the page.
      if (!(await ui.mediaTile(page, w.id).count())) await scanGrid(page, (seen) => seen.some((x) => x.id === w.id));
      step(job, `downloading scene ${numberOf(w.scene)}`);
      files.push(...(await downloadTile(page, ui.mediaTile(page, w.id), w.stem, s.download_quality ?? "original")));
      await pause(page, Math.max(0, downloadPace() - (Date.now() - started)));
    }
  }
  for (const scene of new Set(wanted.map((w) => w.scene))) {
    done.add(scene);
    produced++;
  }
  return { produced, timedOut, failedTiles };
}

// Hands a whole multi-scene script to Flow's own agent, which generates every image in parallel (seconds instead
// of one paced job per scene). Scenes the agent drops are asked for again, then re-run one by one as a last resort.
// Continues a clip from its own last frame WITH characters still attached - the combination the composer refuses.
// Flow's composer offers Frames OR Ingredients, never both, but agent mode does both, and this is the route the user
// demonstrated: save the clip's last frame, Animate that image (which switches Flow into agent mode by itself), then
// add the avatar or character as a second chip. Verified step by step against the live UI on 2026-09-20.
export async function runContinue(job: Job): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const balance = await readCredits(page).catch(() => undefined);

  await ensureProjectGrid(page);
  const wanted = s.continue_from!.toLowerCase();
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(wanted);
  const source = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!source) throw new Error(`No video whose title starts with "${s.continue_from}". Use flow_assets to list titles.`);

  try {
    // 1. Open the clip and park the playhead on its final frame, then let Flow save that frame as an image.
    job.progress = "saving the last frame";
    const tile = tileOf(page, source);
    await hoverTile(page, tile);
    await tile.click();
    await page.waitForURL(/\/edit\//, { timeout: 30_000 });
    await pause(page, 4000);
    await ui.skipToNextClip(page).click();
    await pause(page, 2500);
    await ui.saveFrame(page).click();
    await pause(page, 4500);
    await ui.backButton(page).click();
    await pause(page, 3500);
    await ensureProjectGrid(page);
    await scrollToTop(page);

    // 2. Animate the frame we just saved. Flow names it after the source and puts the newest copy at the top, and
    //    the click also flips Agent on, which is what lets a character ride along.
    job.progress = "loading the frame into the composer";
    const frame = ui.tileByTitle(page, ui.savedFrameTitle(source.name));
    await frame.waitFor({ state: "visible", timeout: 30_000 });
    await hoverTile(page, frame);
    await ui.tileMoreOptions(frame).click();
    await pause(page, 1500);
    await ui.animateItem(page).click();
    await pause(page, 3500);
    await setAgentMode(page, true);

    // 3. The second chip: an avatar ("Me") or any character. Only useful in likeness mode - Flow's first-frame tool
    //    (I2V) ignores extra references, and attaching one just makes the agent stop and ask which we meant.
    for (const name of s.continue_mode === "likeness" ? (s.attach ?? []) : []) {
      await attachAsset(page, ui.addIngredients(page), name);
      await pause(page, 1200);
    }

    // 4. Agent mode asks for confirmation unless told not to, which would stall an unattended run.
    await setAgentSettings(page, "Never", s.aspect_ratio ?? "16:9");
    // Agent mode treats both chips as ingredients and decides what to do with them. Attaching the saved frame is not
    // enough - without being told, the agent reads it as a style reference and stages a fresh shot. It has to be told
    // in words that the frame IS the opening frame. (Cost 15 credits to learn on 2026-09-20.)
    const cast = (s.attach ?? []).join(" and ");
    const exact = s.continue_mode !== "likeness";
    // Naming the tool settles it in one go. Flow offers first-frame animation (I2V), which continues an image exactly
    // but ignores other references, or reference-to-video (R2V), which honours a character but only approximates the
    // frame. Left unsaid, the agent stops mid-run and asks - which stalls an unattended job.
    await typePrompt(
      page,
      (exact
        ? `Use I2V, Flow's first frame animation tool. The attached frame is the FIRST FRAME of this clip: begin exactly ` +
          `on it, with the same framing, lighting, colours, wardrobe and set, and continue from there with no cut, as an ` +
          `unbroken continuation of the shot it came from. Do not use any other reference.`
        : `Use R2V, reference-to-video, with the attached frame and ${cast || "the attached reference"} both as references, ` +
          `so the look and the person stay consistent through the clip. Open as close to the attached frame as you can.`) +
        ` ${s.prompt}`,
    );
    const before = await mediaIds(page);
    job.progress = "generating";
    await ui.startGeneration(page).click();

    // The agent sometimes still stops to ask which tool to use. Nobody is watching an unattended run, so answer it.
    for (let i = 0; i < 12; i++) {
      await pause(page, 5000);
      const asking = await page.evaluate(() => /Would you like to|which you prefer|I2V|R2V/i.test(document.body.innerText));
      const working = await page.evaluate(() => /\d{1,3}%/.test(document.body.innerText));
      if (working) break;
      if (!asking) continue;
      job.progress = "answering the agent's question";
      await typePrompt(
        page,
        exact
          ? "Use I2V, first frame animation. Start exactly on that frame and continue from it with no cut. Do not use the other reference."
          : "Use R2V, reference-to-video, using both attached references so the person stays consistent.",
      );
      await page.keyboard.press("Enter");
      await pause(page, 6000);
      break;
    }

    const fresh = await waitForNewMedia(page, before, 1, VIDEO_TIMEOUT_MS, job, "video");
    job.progress = undefined;
    mkdirSync(s.output_dir, { recursive: true });
    const saved = await downloadMedia(page, fresh[0], join(s.output_dir, s.file_stem), s.download_quality);
    const after = await readCredits(page).catch(() => undefined);
    if (balance !== undefined && after !== undefined) job.credits = balance - after;
    return saved;
  } finally {
    // Leave the composer the way the rest of the driver expects to find it. Order matters: the session panel has to go
    // first and the grid has to be back, otherwise the toggles below are clicking at something that is not there.
    await closeAgentSession(page).catch(() => {});
    await pause(page, 1500);
    await ensureProjectGrid(page).catch(() => {});
    await setAgentSettings(page, "Always").catch(() => {});
    await setAgentMode(page, false).catch(() => {});
    const clear = ui.clearPrompt(page);
    if (await clear.isVisible().catch(() => false)) await clear.click().catch(() => {});
  }
}

export async function runAgentBatch(job: Job): Promise<string[]> {
  const state = await workState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const scenes = s.agent_scenes!;

  await ensureProjectGrid(page);
  const balance = await readCredits(page).catch(() => undefined);

  const files: string[] = [];
  const done = new Set<number>();
  const firstNumber = Number(s.file_stem.match(/\d+/)?.[0] ?? 1);
  const numberOf = (i: number) => s.agent_numbers?.[i] ?? firstNumber + i;
  let agentTimedOut = false;
  let failedTiles = 0;
  let agentRetries = 0;
  let agentProblem = "";
  let collectionProblem = "";
  try {
    // References are uploaded once with readable names (the agent sees them), before Agent mode hides the upload menu.
    if (s.agent_refs?.length && !s.agent_ref_assets?.length) {
      await setAgentMode(page, false);
      const assets: string[] = [];
      for (const [k, r] of s.agent_refs.entries()) {
        step(job, `uploading reference ${k + 1} of ${s.agent_refs.length} (${r.name})`);
        const label = r.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || `ref${k + 1}`;
        assets.push(await uploadAsset(page, job, r.image, label));
      }
      s.agent_ref_assets = assets;
    }
    step(job, "switching Agent mode on");
    await setAgentMode(page, true);
    step(job, "setting the agent to generate without asking");
    await setAgentSettings(page, "Never", s.aspect_ratio ?? "16:9");
    rounds: for (let round = 0; round < 3; round++) {
      const todo = scenes.map((_, i) => i).filter((i) => !done.has(i));
      if (!todo.length) break;
      if (round) {
        agentRetries += todo.length;
        job.progress = `asking the agent again for ${todo.length} scene(s)`;
      }
      for (let c = 0; c < todo.length; c += AGENT_CHUNK) {
        const chunk = todo.slice(c, c + AGENT_CHUNK);
        if (todo.length > AGENT_CHUNK) step(job, `asking the agent for scenes ${numberOf(chunk[0])}-${numberOf(chunk[chunk.length - 1])}`);
        const out = await agentRound(page, job, scenes, chunk, round > 0, files, done);
        agentTimedOut ||= out.timedOut;
        failedTiles = out.failedTiles;
        if (!out.produced) {
          // The agent drew nothing for a whole request: stop asking it, and never quietly switch to one by one.
          if (!done.size) agentProblem = `it drew nothing${out.reply ? `; it said: "${out.reply}"` : ""}.`;
          break rounds;
        }
      }
    }
  } catch (err) {
    // A download that stopped is NOT a reason to make the images again or to fetch them another way: they exist in
    // Flow. Stop, and say where they are.
    if (err instanceof CollectionError) collectionProblem = err.message;
    // Agent mode could not be used (2026-10-13: "Could not switch Agent mode on" failed a whole 11-image batch with
    // nothing made). Whatever the agent did not deliver is made one by one below instead: slower, but the batch still
    // ends with every image.
    else agentProblem = (err as Error).message;
  } finally {
    step(job, "putting the agent settings back");
    await ensureProjectGrid(page).catch(() => {});
    await closeAgentSession(page).catch(() => {});
    await setAgentMode(page, true).catch(() => {});
    await setAgentSettings(page, "Always").catch(() => {});
    await setAgentMode(page, false).catch(() => {});
  }

  // Agent mode failing outright is NOT a reason to make the whole batch one image at a time (the user, 2026-11-07:
  // "I always see you creating one by one"). Stop and say why; the one-by-one route is only for the few scenes a
  // working agent dropped.
  if (agentProblem && !done.size) {
    throw new Error(`Flow's agent could not run this batch: ${agentProblem} Nothing was made one by one instead.`);
  }
  if (collectionProblem) {
    throw new Error(
      `${collectionProblem} The images are in Flow (collection "${collectionFor(job)}" if they were moved there): ` +
        `flow_download with collection "${collectionFor(job)}" fetches them as one ZIP without generating anything. ` +
        (files.length ? `Saved before it stopped: ${files.length} file(s) in ${s.output_dir}.` : "Nothing was saved yet."),
    );
  }

  // Anything the agent still has not delivered is generated one by one, which is slower but exact.
  const missing = scenes.map((_, i) => i).filter((i) => !done.has(i));
  const failed: number[] = [];
  const stillFails = Number(process.env.FLOW_MCP_SIMULATE_FAILED ?? 0); // test hook: pretend this scene failed for good
  // A scene made one by one keeps its references: the uploaded copies when there are some, else the original files.
  const refsFor = (i: number): string[] | undefined => {
    const refs = s.agent_refs ?? [];
    if (!refs.length) return undefined;
    const uses = s.agent_scene_refs?.[i];
    const picked = refs
      .map((r, k) => ({ r, k }))
      .filter(({ r }) => !uses || uses.some((u) => u.toLowerCase() === r.name.toLowerCase()))
      .slice(0, 3);
    return picked.length ? picked.map(({ r, k }) => (s.agent_ref_assets?.[k] ? `${ASSET_PREFIX}${s.agent_ref_assets[k]}` : r.image)) : undefined;
  };
  // One by one is only for the odd scene a working agent dropped. More than a few go back as "still failed", and
  // Retry asks the agent again for just those, in bulk.
  const MAX_ONE_BY_ONE = 3;
  if (missing.length > MAX_ONE_BY_ONE) {
    failed.push(...missing.map(numberOf));
    missing.length = 0;
  }
  for (const [n, i] of missing.entries()) {
    job.progress = `re-running scene ${numberOf(i)} one by one (${n + 1}/${missing.length})`;
    if (numberOf(i) === stillFails && !job.params.agent_numbers) {
      failed.push(numberOf(i));
      continue;
    }
    const single: Job = {
      ...job,
      files: [],
      params: {
        prompt: scenes[i],
        type: "image",
        max_credits: 0,
        reference_images: refsFor(i),
        aspect_ratio: s.aspect_ratio,
        download_quality: s.download_quality,
        output_dir: s.output_dir,
        file_stem: `scene-${String(numberOf(i)).padStart(2, "0")}`,
      },
    };
    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      if (attempt || n) await pause(page, 8000);
      try {
        files.push(...(await runGeneration(single)));
        ok = true;
      } catch {
        /* one more attempt, then give up on this scene */
      }
    }
    if (!ok) failed.push(numberOf(i));
  }
  job.failed_scenes = failed.length ? failed : undefined;
  step(job, "reading the credit balance");
  const left = await readCredits(page).catch(() => undefined);
  step(job, undefined);
  files.sort();
  job.note = [
    // What still needs doing first: the panel shows only the start of a long note.
    failed.length ? `still failed: scene ${failed.join(", ")} (use Retry)` : "",
    agentProblem ? `agent mode failed (${agentProblem}), so the images were made one by one` : "",
    agentTimedOut ? "the agent stalled and was stopped" : "",
    `${done.size} of ${scenes.length} scenes came from the agent`,
    s.agent_refs?.length ? `${s.agent_refs.length} reference image(s) attached` : "",
    agentRetries ? `${agentRetries} asked again` : "",
    failedTiles ? `${failedTiles} tile(s) failed in Flow` : "",
    missing.length > failed.length ? `${missing.length - failed.length} re-run one by one` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (!files.length) throw new Error("No image could be generated for any scene. Open the Flow tab to see what Flow reported.");

  if (balance !== undefined && left !== undefined) job.credits = balance - left;
  return files;
}

// A fresh Flow project, so a film can start from scratch without anyone clicking. Mapped live (2026-10-30): Flow's home
// page has one button "New project", which opens /project/<uuid>; on the project page the name is a text box whose
// accessible name is "Editable text" (it holds Flow's default name, e.g. "Oct 29 - 22:17").
export async function createProject(title?: string): Promise<{ id: string; url: string; title: string }> {
  const page = await getFlowPage();
  await page.goto(inEnglish("https://flow.google.com/"), { waitUntil: "domcontentloaded" });
  const button = ui.newProject(page);
  await button.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
    throw new Error("Flow's home page shows no \"New project\" button. Check the Flow window is signed in.");
  });
  await button.click();
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { timeout: 30_000 }).catch(() => {
    throw new Error("Pressed \"New project\" but Flow did not open a project within 30 s.");
  });
  const id = page.url().match(/\/project\/([0-9a-f-]{36})/)![1];
  const name = ui.projectTitle(page);
  await name.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
  if (title?.trim()) {
    await name.fill(title.trim()).catch(() => undefined);
    await name.press("Enter").catch(() => undefined);
    await page.waitForTimeout(1200);
  }
  const shown = (await name.inputValue().catch(() => "")) || title || "";
  savePinnedProject(id);
  return { id, url: `https://flow.google.com/project/${id}`, title: shown };
}

export interface FlowProject {
  id: string;
  title: string;
  url: string;
}

// Flow's home page lists every project as a <flow-project-card> (mapped 2026-11-30). The list can grow as it scrolls,
// so it is read until a scroll adds nothing. Leaves the Flow tab on the home page: callers must not run under a job.
export async function listProjects(): Promise<FlowProject[]> {
  const page = await getFlowPage();
  await page.goto(inEnglish("https://flow.google.com/"), { waitUntil: "domcontentloaded" });
  if (/\/about|accounts\.google\.com/.test(page.url())) throw new Error("Not signed in. Run `npm run login` and sign in to Google in the Flow Chrome window.");
  await ui.projectCards(page).first().waitFor({ state: "attached", timeout: 30_000 }).catch(() => undefined);
  const read = () =>
    page.evaluate(
      (sel) =>
        [...document.querySelectorAll(sel.projectCard)].map((card) => ({
          href: card.querySelector(sel.projectLink)?.getAttribute("href") ?? "",
          title: (card.querySelector(sel.projectTitleText)?.textContent ?? "").trim(),
        })),
      ui.SEL,
    );
  let rows = await read();
  for (let i = 0; i < 20; i++) {
    await page.mouse.wheel(0, 4000);
    await pause(page, 900);
    const more = await read();
    if (more.length <= rows.length) break;
    rows = more;
  }
  const seen = new Set<string>();
  const out: FlowProject[] = [];
  for (const r of rows) {
    const id = projectOf(r.href);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title: r.title, url: `https://flow.google.com/project/${id}` });
  }
  return out;
}

// Opens a project by id, address or exact title (case-insensitive), makes it the one jobs go into, and optionally
// renames it. Titles repeat (Flow's default names are dates), so an ambiguous title is refused with the ids to pick from.
export async function openProject(ref: string, renameTo?: string): Promise<FlowProject> {
  const wanted = ref.trim();
  let id = projectOf(wanted) ?? (/^[0-9a-f-]{36}$/.test(wanted) ? wanted : undefined);
  let title = "";
  if (!id) {
    const all = await listProjects();
    const hits = all.filter((p) => p.title.toLowerCase() === wanted.toLowerCase());
    if (hits.length > 1) throw new Error(`${hits.length} projects are called "${wanted}": ${hits.map((p) => p.id).join(", ")}. Open one by its id.`);
    if (!hits.length) {
      const near = all.filter((p) => p.title.toLowerCase().includes(wanted.toLowerCase())).slice(0, 5);
      throw new Error(`No project is called "${wanted}".${near.length ? ` Close: ${near.map((p) => `"${p.title}" (${p.id})`).join(", ")}.` : " flow_projects lists them all."}`);
    }
    id = hits[0].id;
    title = hits[0].title;
  }
  const page = await getFlowPage();
  await page.goto(inEnglish(`https://flow.google.com/project/${id}`), { waitUntil: "domcontentloaded" });
  await pause(page, 2500);
  if (projectOf(page.url()) !== id) throw new Error(`Flow did not open project ${id}: it may not exist on this account.`);
  const name = ui.projectTitle(page);
  await name.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
  if (renameTo?.trim()) {
    await name.fill(renameTo.trim()).catch(() => undefined);
    await name.press("Enter").catch(() => undefined);
    await pause(page, 1200);
  }
  title = (await name.inputValue().catch(() => "")) || renameTo || title;
  savePinnedProject(id);
  return { id, title, url: `https://flow.google.com/project/${id}` };
}
