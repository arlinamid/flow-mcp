// Unit tests for the Google Flow UI adapter (src/flow-ui.ts). No Chrome, no Flow: it checks that every selector the
// driver uses lives in the adapter and is covered by the live check (scripts/flow-ui-check.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DIST, ROOT } from "./helpers.mjs";

const ui = await import(DIST("flow-ui.js"));

// Exported functions that are not locators: page reads and label builders.
const NOT_LOCATORS = new Set(["scrollGridToTop", "scrollGridDown", "scrollGridBy", "blurSideMenu", "readErrorMessage", "savedFrameTitle", "setExtendLength"]);

test("every exported locator has an entry in CHECKS, and every check names an export", () => {
  const locators = Object.entries(ui)
    .filter(([name, v]) => typeof v === "function" && !NOT_LOCATORS.has(name))
    .map(([name]) => name);
  const checked = new Set(ui.CHECKS.map((c) => c.name));
  assert.deepEqual(locators.filter((n) => !checked.has(n)), [], "locators without a check");
  assert.deepEqual([...checked].filter((n) => typeof ui[n] !== "function"), [], "checks without a locator");
  assert.equal(checked.size, ui.CHECKS.length, "a check is listed twice");
  for (const c of ui.CHECKS) assert.equal(typeof c.locate, "function", c.name);
});

test("every CSS name has a check", () => {
  assert.deepEqual(
    Object.keys(ui.SEL).filter((k) => !ui.CSS_CHECKS.some((c) => c.name === k)),
    [],
  );
});

test("the tile id snippet is valid JavaScript and uses the adapter's names", () => {
  const fn = (0, eval)(ui.TILE_ID_JS);
  assert.equal(typeof fn, "function");
  assert.match(ui.TILE_ID_JS, new RegExp(ui.SEL.collectionTile));
  // Without a DOM: a stand-in tile with a media id, one with only a title, and a collection.
  const el = (attrs, inner) => ({ getAttribute: (a) => attrs[a] ?? null, querySelector: (s) => (inner ? inner(s) : null) });
  assert.equal(fn(el({}, (s) => (s.startsWith("img[data-media-id]") ? el({ "data-media-id": "abc" }) : null))), "abc");
  assert.equal(fn(el({ "aria-label": "Fox" })), "title:Fox");
  assert.equal(fn(el({}, (s) => (s === ui.SEL.collectionTile ? el({}) : null))), undefined);
});

test("labels the driver passes in", () => {
  assert.equal(ui.RADIO.variants(3), "x3");
  assert.equal(ui.RADIO.seconds(8), "8s");
  assert.ok(ui.RADIO.resolution("720p").test("720p HD"));
  assert.equal(ui.savedFrameTitle("Clip"), "Saved frame from Clip");
  assert.equal(ui.LENGTH_SECONDS.exec("Length 7 Sec")?.[1], "7");
  assert.equal("Pip accessibility_new".replace(ui.ICON_LIGATURES, "").trim(), "Pip");
  assert.ok(ui.PREVIEWED_CLASS.test("asset-item asset-item-active"));
});

test("flow.ts finds nothing on the page by itself: every selector goes through flow-ui.ts", () => {
  const code = readFileSync(join(ROOT, "src", "flow.ts"), "utf8")
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
  for (const pattern of [/getByRole\(/, /getByText\(/, /getByLabel\(/, /\.locator\(/, /querySelector(All)?\(\s*["'`]/, /["'`]flow-[a-z-]*(tile|panel|container|box|menu)\b/, /\.ProseMirror/, /aria-[a-z]+/]) {
    assert.doesNotMatch(code, pattern, `flow.ts still has ${pattern}`);
  }
});
