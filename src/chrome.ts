import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

export const FLOW_URL = "https://flow.google.com/";
// Flow's buttons are found by their English names ("Start generation", "Download"...), so Flow has to show in English
// whatever language the Google account uses. `hl=en` on the address does that: `hl=es` turned every label Spanish on
// an English account (2026-10-13), the choice holds through Flow's in-app navigation, and the browser's own language
// changes nothing. It only lasts until the next full page load, so every load adds it and ensureEnglish re-checks.
export const inEnglish = (url: string): string => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};
const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;
export const HOME_DIR = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
export const PROFILE_DIR = join(HOME_DIR, "chrome-profile");
export const CDP_PORT = Number(process.env.FLOW_MCP_CDP_PORT ?? 9333);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;

const CHROME_PATHS = [
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  // Windows also installs Chrome here: 32-bit builds, and per-user installs made without admin rights.
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

let browser: Browser | null = null;

// ---- Browser mode: a visible Flow window, or headless -------------------------------------------------------------
// The choice is a saved setting (<FLOW_MCP_HOME>/settings.json, set with flow_browser or the Studio panel), which the
// environment variable FLOW_MCP_HEADLESS (1/0) overrides for one server. It decides how Chrome STARTS. A Flow Chrome
// that is already running is used as it is, whatever its mode: refusing it (as the first headless build did) failed
// every job until someone closed the window by hand, and closing it ourselves could cut off a generation or a sign-in.
// Switching therefore happens only on request, with the queue idle (core.browser / npm run login).
// Headless Chrome says so in its user agent; flow-mcp does not hide that (no bot-detection evasion), so Google may ask
// to sign in again or show reCAPTCHA more often - sign in with the visible window, then switch back.
export type BrowserMode = "visible" | "headless";
const SETTINGS_FILE = join(HOME_DIR, "settings.json");

/** The mode FLOW_MCP_HEADLESS forces on this server, if it is set to something recognisable. */
export function envMode(): BrowserMode | undefined {
  const v = process.env.FLOW_MCP_HEADLESS?.trim().toLowerCase();
  if (!v) return undefined;
  if (["1", "true", "yes", "on", "headless"].includes(v)) return "headless";
  if (["0", "false", "no", "off", "visible"].includes(v)) return "visible";
  return undefined;
}

function readSettings(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** How Chrome should start, and why. */
export function preferredMode(): { mode: BrowserMode; source: "environment" | "setting" | "default" } {
  const env = envMode();
  if (env) return { mode: env, source: "environment" };
  const saved = readSettings().browser;
  if (saved === "headless" || saved === "visible") return { mode: saved, source: "setting" };
  return { mode: "visible", source: "default" };
}

function saveSetting(key: string, value: unknown): void {
  mkdirSync(HOME_DIR, { recursive: true });
  const tmp = `${SETTINGS_FILE}.${process.pid}.tmp`;
  const next = { ...readSettings(), [key]: value };
  if (value === undefined) delete next[key];
  writeFileSync(tmp, JSON.stringify(next, null, 2));
  renameSync(tmp, SETTINGS_FILE);
}

export function savePreferredMode(mode: BrowserMode): void {
  saveSetting("browser", mode);
}

/** The Flow project flow-mcp works in (set by flow_open_project / flow_new_project), or undefined = whichever is open. */
export function pinnedProject(): string | undefined {
  const id = readSettings().project;
  return typeof id === "string" && /^[0-9a-f-]{36}$/.test(id) ? id : undefined;
}

export function savePinnedProject(id: string | undefined): void {
  saveSetting("project", id);
}

/** The mode of the Flow Chrome that is running now, or null when none is. */
export async function runningMode(): Promise<BrowserMode | null> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const details = (await res.json()) as { "User-Agent"?: string };
    return /HeadlessChrome\//.test(details["User-Agent"] ?? "") ? "headless" : "visible";
  } catch {
    return null;
  }
}

/** Closes the dedicated Flow Chrome (never the user's everyday Chrome: only the one on the CDP port). */
export async function closeFlowChrome(): Promise<void> {
  if (!(await cdpUp())) return;
  try {
    const b = browser?.isConnected() ? browser : await chromium.connectOverCDP(CDP_URL);
    const session = await b.newBrowserCDPSession();
    await session.send("Browser.close").catch(() => {});
  } catch {
    // Already going away.
  }
  browser = null;
  for (let i = 0; i < 40 && (await cdpUp()); i++) await new Promise((r) => setTimeout(r, 250));
  if (await cdpUp()) throw new Error(`The Flow Chrome on port ${CDP_PORT} did not close. Close it by hand and try again.`);
  // Chrome needs a moment to release the profile lock before the next one can use it.
  await new Promise((r) => setTimeout(r, 800));
}

async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

// Real Chrome with a dedicated profile: Google sign-in works normally and the
// session persists, while the user's everyday profile is never touched.
export function chromeExecutable(): string {
  const chromePath = CHROME_PATHS.find((p) => existsSync(p));
  if (!chromePath) throw new Error("Google Chrome not found. Set FLOW_MCP_CHROME to the Chrome executable path.");
  return chromePath;
}

async function launchChrome(headless: boolean, url: string = FLOW_URL): Promise<void> {
  const chromePath = chromeExecutable();
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      ...(headless ? ["--headless", "--window-size=1440,900"] : []),
      "--no-first-run",
      "--no-default-browser-check",
      inEnglish(url),
    ],
    { detached: true, stdio: "ignore", windowsHide: headless },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Chrome started but CDP port ${CDP_PORT} never came up.`);
}

/**
 * Restarts the Flow Chrome in `mode`, back on the Flow page it was showing (the open project), so a switch never
 * leaves the next job with "no project open".
 */
export async function restartFlowChrome(mode: BrowserMode): Promise<void> {
  let url: string | undefined;
  try {
    const res = await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(1500) });
    const pages = (await res.json()) as { type?: string; url?: string }[];
    url = pages.find((p) => p.type === "page" && /^https:\/\/flow\.google\.com\/project\//.test(p.url ?? ""))?.url ?? pages.find((p) => p.type === "page" && FLOW_HOSTS.test(p.url ?? ""))?.url;
  } catch {
    // No Chrome running, or it is closing: start on Flow's home page.
  }
  await closeFlowChrome();
  await launchChrome(mode === "headless", url ?? FLOW_URL);
}

/** Connects to the running Flow Chrome, or starts one in `launchMode` (default: the preferred mode). */
export async function getBrowser(launchMode: BrowserMode = preferredMode().mode): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  if (!(await cdpUp())) await launchChrome(launchMode === "headless");
  browser = await chromium.connectOverCDP(CDP_URL);
  return browser;
}

export async function getFlowPage(launchMode: BrowserMode = preferredMode().mode): Promise<Page> {
  const b = await getBrowser(launchMode);
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  const existing = context.pages().find((p) => FLOW_HOSTS.test(p.url()));
  if (existing) {
    await ensureEnglish(existing);
    return existing;
  }
  const page = await context.newPage();
  await page.goto(inEnglish(FLOW_URL), { waitUntil: "domcontentloaded" });
  await ensureEnglish(page);
  return page;
}

// Reloads Flow in English when it is showing in another language (a page the user opened by hand, or Flow redirecting
// to an address without hl). Sign-in pages are left alone.
export async function ensureEnglish(page: Page): Promise<void> {
  if (!/^https:\/\/flow\.google\.com\//.test(page.url())) return;
  const lang = () => page.evaluate(() => document.documentElement.lang).catch(() => "");
  const now = await lang();
  if (!now || /^en\b/i.test(now)) return;
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.lang, null, { timeout: 15_000 }).catch(() => {});
  const after = await lang();
  if (after && !/^en\b/i.test(after)) {
    throw new Error(
      `Flow is showing in "${after}" and would not switch to English. flow-mcp finds Flow's buttons by their English names. ` +
        `Add ?hl=en to the end of Flow's address in the Flow Chrome window, or set your Google account's language to English (myaccount.google.com/language).`,
    );
  }
}
