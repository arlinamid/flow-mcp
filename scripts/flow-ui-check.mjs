#!/usr/bin/env node
// Read-only check of the Google Flow UI adapter (src/flow-ui.ts) against the live page: attaches to the running Flow
// Chrome over CDP (port 9333, or FLOW_MCP_CDP_PORT) and reports which adapter selectors resolve on the page now open.
// Run it after Flow changes (or before blaming the driver): a selector Flow renamed shows up as MISSING in seconds.
//
//   npm run build && node scripts/flow-ui-check.mjs           report for the Flow tab now open
//   node scripts/flow-ui-check.mjs --json                     the same as JSON
//   node scripts/flow-ui-check.mjs --url <part>               pick the tab whose address contains <part>
//
// It ONLY reads: counts and visibility of locators, attributes, the address. It never clicks, hovers, types,
// navigates, generates or downloads, never starts Chrome, and never closes it (it just lets go of the connection).
// Selectors that only exist in another state (a popover open, the edit view, agent mode on) are listed as "not on
// screen"; open that state in the Flow window by hand and run it again to check them.
// Exit code: 0 = everything expected on this view resolves, 1 = something expected is missing, 2 = no Flow Chrome/tab.
import { chromium } from "playwright-core";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = fileURLToPath(new URL("../dist/flow-ui.js", import.meta.url));
if (!existsSync(dist)) {
  console.error("dist/flow-ui.js is missing: run `npm run build` first.");
  process.exit(2);
}
const ui = await import(pathToFileURL(dist).href);

const args = process.argv.slice(2);
const json = args.includes("--json");
const urlPart = args.includes("--url") ? args[args.indexOf("--url") + 1] : undefined;
const port = Number(process.env.FLOW_MCP_CDP_PORT ?? 9333);

let browser;
try {
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 });
} catch {
  console.error(`No Flow Chrome on CDP port ${port}. Start it the usual way (npm run login, or any flow-mcp tool); this check never starts it.`);
  process.exit(2);
}
// Never browser.close(): on a CDP connection that can close the user's Chrome. Exiting drops the connection.
const done = (code) => process.exit(code);

const pages = browser.contexts().flatMap((c) => c.pages());
const flow = pages.filter((p) => p.url().includes("flow.google.com"));
const page =
  (urlPart && flow.find((p) => p.url().includes(urlPart))) || flow.find((p) => /\/project\//.test(p.url())) || flow[0];
if (!page) {
  console.error(`Chrome on port ${port} has no Flow tab open${pages.length ? ` (tabs: ${pages.map((p) => p.url()).join(", ")})` : ""}.`);
  done(2);
}

// ---- What is on screen: decided from the address and from structure, never by the selector being checked ----------
const url = new URL(page.url());
const count = async (loc) => loc.count().catch(() => 0);
const visible = async (loc) => (await count(loc)) > 0 && (await loc.first().isVisible().catch(() => false));
const path = url.pathname;
const states = new Set();
const inProject = /^\/project\/[0-9a-f-]{36}/.test(path);
if (!inProject) states.add("home page");
if (/^\/project\/[0-9a-f-]{36}\/?$/.test(path)) states.add("project page");
if (/\/collection\//.test(path)) states.add("collection view");
if (/\/edit\//.test(path)) states.add("edit view");
if (/\/scene\//.test(path)) states.add("scene view");
if (/\/character\/[0-9a-f-]{36}/.test(path)) states.add("character editor");
// Extend mode is told by its chip's text (any wording containing "extend mode"), the Add clip menu by its first item.
if (states.has("edit view") && (await visible(page.getByRole("button", { name: /extend mode/i })))) states.add("extend mode");
if (states.has("edit view") && (await visible(page.getByRole("menuitem", { name: /^Add clip$/ })))) states.add("add clip menu open");
if (await visible(page.getByRole("heading", { name: "Select media" }))) states.add("select media dialog");
if (await visible(page.getByRole("menuitem", { name: "Save to Project" }))) states.add("clip menu open");
if ((states.has("project page") || states.has("collection view")) && (await count(page.locator(ui.SEL.tile)))) states.add("grid tiles");
if (await count(page.locator(ui.SEL.errorTile))) states.add("after a failure");
if (states.has("grid tiles") && (await count(page.locator(ui.UPLOAD_TILE)))) states.add("uploads in grid");
if (await visible(ui.trimEnd(page))) states.add("video picker (trim)");
if (await visible(ui.assetList(page))) states.add("media picker open");
if (states.has("project page") && (await ui.promptBox(page).first().innerText({ timeout: 1000 }).catch(() => "")).trim()) states.add("prompt has text");

// ---- Run every check ----------------------------------------------------------------------------------------------
const started = Date.now();
const results = [];
for (const c of ui.CHECKS) {
  let found = 0;
  let shown = false;
  let error;
  try {
    const loc = await c.locate(page);
    found = await count(loc);
    shown = found > 0 && (await loc.first().isVisible().catch(() => false));
  } catch (err) {
    error = String(err?.message ?? err).split("\n")[0];
  }
  results.push({ name: c.name, where: c.where, expected: states.has(c.where), found, visible: shown, error });
}
const css = [];
for (const c of ui.CSS_CHECKS) {
  const found = await count(page.locator(ui.SEL[c.name]));
  css.push({ name: c.name, selector: ui.SEL[c.name], where: c.where, expected: states.has(c.where), found });
}
const missing = [...results.filter((r) => r.expected && !r.found), ...css.filter((r) => r.expected && !r.found)];
const report = {
  url: page.url(),
  states: [...states],
  seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
  expected: results.filter((r) => r.expected).length + css.filter((r) => r.expected).length,
  missing: missing.map((m) => m.name),
  checks: results,
  css,
};

if (json) {
  console.log(JSON.stringify(report, null, 1));
  done(missing.length ? 1 : 0);
}

// ---- Plain report -------------------------------------------------------------------------------------------------
const pad = (s, n) => (s + " ".repeat(n)).slice(0, Math.max(n, s.length));
const line = (r) =>
  `  ${r.error ? "ERR " : r.found ? (r.expected ? "ok  " : "seen") : r.expected ? "MISS" : "--  "} ${pad(r.name, 24)} ${
    r.error ? r.error : r.found ? `${r.found} found${"visible" in r ? (r.visible ? ", visible" : ", hidden") : ""}` : "not on screen"
  }`;
console.log(`Flow UI check (read-only) - ${report.url}`);
console.log(`On screen: ${report.states.join(", ") || "nothing recognised"}  (${report.seconds} s)\n`);
console.log("Expected on this view:");
for (const r of results.filter((r) => r.expected)) console.log(line(r));
for (const r of css.filter((r) => r.expected)) console.log(line({ ...r, name: `SEL.${r.name}` }));
const groups = new Map();
for (const r of results.filter((r) => !r.expected)) groups.set(r.where, [...(groups.get(r.where) ?? []), r]);
for (const r of css.filter((r) => !r.expected)) groups.set(r.where, [...(groups.get(r.where) ?? []), { ...r, name: `SEL.${r.name}` }]);
console.log("\nOther states (open them in the Flow window to check these):");
for (const [where, rs] of groups) {
  console.log(` [${where}]`);
  for (const r of rs) console.log(line(r));
}
console.log(
  `\n${missing.length ? `MISSING on this view: ${missing.map((m) => m.name).join(", ")}` : "Everything expected on this view resolves."} ` +
    `(${report.expected - missing.length} of ${report.expected} expected)`,
);
done(missing.length ? 1 : 0);
