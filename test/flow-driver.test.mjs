// The Flow driver (dist/flow.js) against a FAKE Flow: static pages in test/fixtures/flow that copy the DOM Flow shows
// (see fake-flow.js), served from a local HTTP server and opened in the system Chrome with a throwaway profile. This
// covers the code where the costly bugs in CLAUDE.md's log lived - which tile is "new", downloads and their file
// names, failed tiles, the scene timeline - without Google Flow, without credits and without touching ~/.flow-mcp:
// FLOW_MCP_HOME, FLOW_MCP_OUTPUT, the home folder (so "~/Downloads") and the temp folder all point at a scratch dir.
// Never connects to the real Flow Chrome (CDP 9333) and never opens flow.google.com.
//
// Left out, because they open the real Flow tab through getFlowPage(): runGeneration, runAgentBatch, listAssets,
// downloadAsset, collectAndDownload, sceneTimeline, trashAsset. Their page-level pieces are tested here instead.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { DIST, ROOT, hasChrome, scratch } from "./helpers.mjs";

const FIXTURES = join(ROOT, "test", "fixtures", "flow");
const SCENARIOS = JSON.parse(readFileSync(join(FIXTURES, "scenarios.json"), "utf8"));
const chrome = hasChrome();
const noChrome = !chrome && "Chrome not installed";

// ---- scratch environment, set BEFORE dist/flow.js is imported (its folders are fixed at import) -------------------
const s = scratch("driver");
const chromeEnv = { ...process.env };
const userHome = join(s.base, "user");
const tmp = join(s.base, "tmp");
mkdirSync(join(userHome, "Downloads"), { recursive: true });
mkdirSync(tmp, { recursive: true });
Object.assign(process.env, {
  FLOW_MCP_HOME: s.home,
  FLOW_MCP_OUTPUT: s.out,
  FLOW_MCP_CDP_PORT: String(Number(s.port) + 1),
  HOME: userHome,
  USERPROFILE: userHome,
  TEMP: tmp,
  TMP: tmp,
  TMPDIR: tmp,
});
const OWN_DOWNLOADS = join(s.home, "downloads");
const USER_DOWNLOADS = join(userHome, "Downloads");

// ---- the files Flow's Download menu hands back (magic bytes are all the driver reads) -----------------------------
const pad = (n, byte = 0) => Buffer.alloc(n, byte);
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF\0"), pad(400, 7), Buffer.from([0xff, 0xd9])]);
const mp4 = (tag) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isomiso2"), Buffer.from(`mdat ${tag} `), pad(600, 1)]);
const MP4 = mp4("clip");
const TAKES = [mp4("take one"), mp4("take two")];
const GIF = Buffer.concat([Buffer.from("GIF89a"), pad(100, 2)]);
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), pad(200, 32)]);

// A stored (uncompressed) ZIP, written by hand so the test needs no zip tool.
function zip(entries) {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const FILES = {
  "still.jpg": JPEG,
  "still-2k.png": PNG_1PX,
  "clip.mp4": MP4,
  "anim.gif": GIF,
  "takes.zip": zip([["take-1.mp4", TAKES[0]], ["take-2.mp4", TAKES[1]]]),
};

// ---- local server: the fixture pages, Flow's "files" and its signed thumbnails --------------------------------------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
function serve() {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "");
    if (path.startsWith("files/") && FILES[path.slice(6)]) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment" });
      return res.end(FILES[path.slice(6)]);
    }
    if (path.startsWith("asb/")) {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(PNG_1PX);
    }
    const file = normalize(join(FIXTURES, path || "project.html"));
    if (!file.startsWith(FIXTURES) || !existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

let flow, context, page, server, base;

before(async () => {
  flow = await import(DIST("flow.js"));
  if (!chrome) return;
  server = await serve();
  base = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = await import("playwright-core");
  const { chromeExecutable } = await import(DIST("chrome.js"));
  // A persistent context is Chrome's default browser context, the one flow.ts points at its download folder over CDP
  // (Browser.setDownloadBehavior with no context id) - the same as the real Flow Chrome it attaches to.
  context = await chromium.launchPersistentContext(join(s.base, "chrome-profile"), {
    executablePath: chromeExecutable(),
    headless: true,
    viewport: { width: 1000, height: 700 },
    env: chromeEnv,
    args: ["--no-first-run", "--no-default-browser-check", "--hide-scrollbars"],
  });
  page = context.pages()[0] ?? (await context.newPage());
});

after(async () => {
  await context?.close().catch(() => {});
  server?.close();
  rmSync(s.base, { recursive: true, force: true, maxRetries: 3 });
});

async function open(scenario = "mixed") {
  await page.goto(`${base}/project.html?s=${scenario}`);
  await page.waitForFunction(() => window.__flowReady === true);
  await page.mouse.move(1, 1);
}
const logOf = () => page.evaluate(() => window.__flow.log);
const idOf = (scenario, title) => SCENARIOS[scenario].tiles.find((t) => t.title === title)?.id;
const MIXED = {
  newImage: idOf("mixed", "Red fox in snow"),
  upload: idOf("mixed", "fm-1a2b3c4d-start.png"),
  oldMeadow: idOf("mixed", "Old meadow"),
  oldPier: idOf("mixed", "Old pier"),
  oldHarbour: idOf("mixed", "Old harbour"),
  oldLighthouse: idOf("mixed", "Old lighthouse"),
  oldDunes: idOf("mixed", "Old dunes"),
};
// What a "before" snapshot taken ahead of the new tiles would hold.
const KNOWN = [MIXED.oldMeadow, "title:Old fox clip", MIXED.oldPier, MIXED.oldHarbour, MIXED.oldLighthouse, MIXED.oldDunes];
const files = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);

// ---- pure helpers -------------------------------------------------------------------------------------------------

test("newestNanoBanana: highest version that is not Lite, from Flow's own menu names", () => {
  // The menu as mapped 2026-10-13 / 2026-11-21 (the agent panel's radios carry a banana emoji).
  assert.equal(flow.newestNanoBanana(["Nano Banana Pro", "Nano Banana 2 Lite", "Nano Banana 2.1"]), 2);
  assert.equal(flow.newestNanoBanana(["🍌 Nano Banana Pro", "🍌 Nano Banana 2.1", "🍌 Nano Banana 2 Lite"]), 1);
  // A later model is picked with no code change; versions compare as numbers, not text.
  assert.equal(flow.newestNanoBanana(["Nano Banana 2.1", "Nano Banana 3", "Nano Banana 3 Lite"]), 1);
  assert.equal(flow.newestNanoBanana(["Nano Banana 2.9", "Nano Banana 2.10"]), 1);
  assert.equal(flow.newestNanoBanana(["Nano Banana 2", "Nano Banana 2.1"]), 1);
  // Nothing numbered (or only Lite): -1, the caller then leaves the menu alone.
  assert.equal(flow.newestNanoBanana(["Omni 1.2 Flash", "Veo 3.1 - Fast"]), -1);
  assert.equal(flow.newestNanoBanana(["Nano Banana 2 Lite", "Nano Banana Pro"]), -1);
  assert.equal(flow.newestNanoBanana([]), -1);
});

test("matchScenes: paraphrased agent prompts go back to their scenes, in any tile order", () => {
  const scenes = [
    "A red fox sits in fresh snow at dawn, breath steaming",
    "An old lighthouse on a cliff during a storm, waves crashing",
    "A child flies a yellow kite over sand dunes",
  ];
  // Tiles finish in any order and the agent rewords each prompt.
  const prompts = [
    "Yellow kite flown by a young child above golden sand dunes, warm afternoon",
    "Photoreal fox, red fur, sitting in fresh snow at dawn with steaming breath",
    "Stormy sea: an old lighthouse stands on a cliff as huge waves are crashing",
  ];
  assert.deepEqual(flow.matchScenes(scenes, prompts), [[1], [2], [0]]);
  // An extra take goes to its best scene as a second entry; a scene with no picture stays empty.
  assert.deepEqual(flow.matchScenes(scenes, [prompts[1], "Another red fox sitting in fresh snow at dawn, breath steaming"]), [[0, 1], [], []]);
  // A prompt that is nobody's scene is left out.
  assert.deepEqual(flow.matchScenes(scenes, ["A bowl of ramen on a wooden table"]), [[], [], []]);
});

test("matchScenes: a long shared style paragraph does not drown each scene's own words", () => {
  const style = "Pencil storyboard sketch, grey mannequin figures, rough cross-hatching, white paper, red arrows for action, blue arrows for camera";
  const own = ["runner sprints along riverside promenade", "lantern glows inside paper shade", "camera cranes above rooftops city", "cyclist brakes hard puddle splash"];
  const scenes = own.map((o) => `${style}. ${o}.`);
  // Each picture's stored prompt repeats the style text but only part of its own scene.
  const prompts = [own[3], own[0], own[2], own[1]].map((o) => `${style}. ${o.split(" ").slice(0, 3).join(" ")}.`);
  assert.deepEqual(flow.matchScenes(scenes, prompts), [[1], [3], [2], [0]]);
});

// ---- the grid: which tiles count ------------------------------------------------------------------------------------

test("mediaIds: one handle per tile, media id for images, title for id-less videos; no collection, no error tile", { skip: noChrome }, async () => {
  await open();
  assert.deepEqual(await flow.mediaIds(page), [
    "title:Lantern at dusk",
    MIXED.upload,
    "title:A paper lantern floats over a dark lake at dusk, slow push-in",
    "title:Kite over dunes",
    MIXED.newImage,
    "title:Paper boat drifting",
    "title:Lighthouse takes",
    MIXED.oldMeadow,
    "title:Old fox clip",
    MIXED.oldPier,
    MIXED.oldHarbour,
    MIXED.oldLighthouse,
    MIXED.oldDunes,
  ]);
});

test("freshMedia: skips fm- uploads, NN% tiles, videos with no thumbnail yet, and the wrong kind", { skip: noChrome }, async () => {
  await open();
  // Left out on purpose: the fm-1a2b3c4d upload, "Lantern at dusk" (42%, no thumbnail), the prompt-titled video with
  // no thumbnail and no % yet (the 2026-10-16 lost clip), "Kite over dunes" (thumbnail but still "100%").
  assert.deepEqual(await flow.freshMedia(page, KNOWN), [MIXED.newImage, "title:Paper boat drifting", "title:Lighthouse takes"]);
  assert.deepEqual(await flow.freshMedia(page, KNOWN, "image"), [MIXED.newImage]);
  assert.deepEqual(await flow.freshMedia(page, KNOWN, "video"), ["title:Paper boat drifting", "title:Lighthouse takes"]);
  // Everything known: nothing fresh.
  assert.deepEqual(await flow.freshMedia(page, await flow.mediaIds(page)), []);
});

test("freshMedia: a busy tile counts once Flow finishes it", { skip: noChrome }, async () => {
  await open();
  const prompt = "A paper lantern floats over a dark lake at dusk, slow push-in";
  const videos = () => flow.freshMedia(page, KNOWN, "video");
  // The prompt-titled tile gets a % and Flow's own short title...
  await page.evaluate((p) => window.__flow.update(p, { title: "Lantern over lake", progress: 0 }), prompt);
  assert.ok(!(await videos()).includes("title:Lantern over lake"));
  await page.evaluate(() => window.__flow.update("Lantern over lake", { progress: 100, thumb: true }));
  assert.ok(!(await videos()).includes("title:Lantern over lake"), "a thumbnail with 100% still showing is not done");
  await page.evaluate(() => window.__flow.update("Lantern over lake", { progress: undefined }));
  assert.ok((await videos()).includes("title:Lantern over lake"));
  // An upload stays ours to ignore even once processed.
  assert.ok(!(await flow.freshMedia(page, KNOWN)).includes(MIXED.upload));
});

// Found by this suite (fixed 2026-12-01): an id-less video is known only by its title, and Flow reuses its own titles
// ("Woman climbing granite wall" twice, CLAUDE.md 2026-09-21). A new take titled like an older clip in the "before"
// snapshot used to never be fresh, so waitForNewMedia waited out its 12 minutes on a finished, paid clip. freshMedia
// now counts copies of a title.
test("freshMedia: a new video that reuses an older clip's title still counts", { skip: noChrome }, async () => {
  await open("duplicate-title");
  const before = ["title:Woman climbing granite wall", idOf("duplicate-title", "Old pier")];
  // The "before" snapshot had ONE tile with this title; now there are two.
  assert.equal((await flow.mediaIds(page)).filter((id) => id === "title:Woman climbing granite wall").length, 2);
  assert.equal((await flow.freshMedia(page, before, "video")).length, 1);
});

// ---- failed tiles -----------------------------------------------------------------------------------------------------

test("newErrorTiles: only failed tiles above the first known tile count", { skip: noChrome }, async () => {
  await open();
  assert.equal(await flow.newErrorTiles(page, KNOWN), 1, "the old failure below the known tiles is not this job's");
  assert.equal(await flow.newErrorTiles(page, []), 2, "nothing known: every failed tile counts");
  assert.equal(await flow.newErrorTiles(page, ["title:Lantern at dusk"]), 1, "a known tile right under the new failure");
  assert.equal(await flow.newErrorTiles(page, [MIXED.oldDunes]), 2);
});

test("retryNewErrorTiles: counts in a dry run; presses Flow's Retry on the new failure only", { skip: noChrome }, async () => {
  await open();
  assert.deepEqual(await flow.retryNewErrorTiles(page, KNOWN, true), { errors: 1, reachedKnown: false, retried: 0 });
  assert.equal(await page.locator("flow-error-tile").count(), 2, "a dry run presses nothing");

  assert.deepEqual(await flow.retryNewErrorTiles(page, KNOWN), { errors: 1, reachedKnown: true, retried: 1 });
  const log = await logOf();
  assert.deepEqual(log.filter((e) => e.event === "retry").map((e) => e.title), ["A red fox sitting in snow"]);
  assert.equal(await flow.newErrorTiles(page, KNOWN), 0);
  assert.equal(await page.locator("flow-error-tile").count(), 1, "the old failure is left alone");
  // The retried render shows up at the top and, once done, is fresh.
  await page.waitForFunction(() => document.querySelector("flow-grid-tile-container img[data-media-id^='9f9f9f9f']"));
  assert.deepEqual(await flow.freshMedia(page, KNOWN, "image"), ["9f9f9f9f-0000-4000-8000-000000000001", MIXED.newImage]);
});

test("retryNewErrorTiles: walks a virtual grid down past what is mounted", { skip: noChrome }, async () => {
  await open("long");
  const total = await page.evaluate(() => window.__flow.total());
  const mountedAtTop = (await flow.mediaIds(page)).length;
  assert.ok(mountedAtTop < total / 2, `the fake grid is virtual (${mountedAtTop} of ${total} mounted)`);
  const known = [idOf("long", "Old meadow")];
  // From the top neither the failure (row 9) nor the known tile (row 11) is mounted.
  assert.equal(await flow.newErrorTiles(page, known), 0);
  assert.deepEqual(await flow.retryNewErrorTiles(page, known, true), { errors: 1, reachedKnown: false, retried: 0 });
  assert.deepEqual(await flow.retryNewErrorTiles(page, known), { errors: 1, reachedKnown: true, retried: 1 });
  assert.deepEqual((await logOf()).filter((e) => e.event === "retry").map((e) => e.title), ["A far failure"]);
  assert.equal(await page.evaluate(() => window.__flow.count("error")), 1, "the failure under the known tile stays");
  assert.equal(await page.evaluate(() => document.querySelector(".page-container").scrollTop), 0, "left at the top");
});

// ---- downloads --------------------------------------------------------------------------------------------------------

test("downloadMedia: an image half under the prompt box, through the hover toolbar, named by its bytes", { skip: noChrome }, async () => {
  await open();
  // Row 2 starts at y = 312 and the prompt box covers y >= 380: the tile's centre is under the composer.
  const box = await page.locator('flow-grid-tile-container[aria-label="Red fox in snow"]').boundingBox();
  assert.ok(box.y + box.height / 2 > 380, "the target starts out covered");
  const stem = join(s.out, "Driver", "scene-01");
  mkdirSync(join(s.out, "Driver"), { recursive: true });
  assert.deepEqual(await flow.downloadMedia(page, MIXED.newImage, stem), [`${stem}.jpeg`]);
  assert.deepEqual(readFileSync(`${stem}.jpeg`), JPEG);
  const log = await logOf();
  assert.ok(log.some((e) => e.event === "hover" && e.title === "Red fox in snow"), "a real pointer move opened its toolbar");
  assert.deepEqual(log.filter((e) => e.event === "menu").map((e) => e.how), ["more-options"], "More options, not a right-click");
  assert.deepEqual(log.filter((e) => e.event === "download").map((e) => e.file), ["still.jpg"]);
  // Chrome wrote it into <FLOW_MCP_HOME>/downloads (under a bare id), and it was moved out from there.
  assert.ok(existsSync(OWN_DOWNLOADS));
  assert.deepEqual(files(OWN_DOWNLOADS), []);
  assert.deepEqual(files(USER_DOWNLOADS), [], "nothing went to ~/Downloads");
});

test("downloadMedia: an id-less video by its title handle comes down as .mp4", { skip: noChrome }, async () => {
  await open();
  const stem = join(s.out, "Driver", "clip-01");
  assert.deepEqual(await flow.downloadMedia(page, "title:Paper boat drifting", stem), [`${stem}.mp4`]);
  assert.deepEqual(readFileSync(`${stem}.mp4`), MP4);
  assert.deepEqual((await logOf()).filter((e) => e.event === "download").map((e) => e.file), ["clip.mp4"], "720p Original size, not the GIF");
});

test("downloadMedia: a ZIP of takes unpacks to stem.mp4 and stem-v2.mp4, the ZIP kept as stem-takes.zip", { skip: noChrome }, async () => {
  await open();
  const stem = join(s.out, "Driver", "scene-02");
  assert.deepEqual(await flow.downloadMedia(page, "title:Lighthouse takes", stem), [`${stem}.mp4`, `${stem}-v2.mp4`]);
  assert.deepEqual(readFileSync(`${stem}.mp4`), TAKES[0]);
  assert.deepEqual(readFileSync(`${stem}-v2.mp4`), TAKES[1]);
  assert.deepEqual(readFileSync(`${stem}-takes.zip`), FILES["takes.zip"]);
  assert.deepEqual(files(OWN_DOWNLOADS), []);
});

// KNOWN GAP (found by this suite): unpackTakes extracts into mkdtemp(<tmp>/flow-takes-*) and moves the takes out, but
// never removes that folder, so every multi-take download leaves an empty folder in the system temp dir.
test("downloadMedia: unpacking takes leaves nothing behind in the temp folder", { skip: noChrome }, async () => {
  await open();
  const leftovers = () => files(tmp).filter((f) => f.startsWith("flow-takes-"));
  const beforeCount = leftovers().length;
  await flow.downloadMedia(page, "title:Lighthouse takes", join(s.out, "Driver", "scene-03"));
  assert.equal(leftovers().length, beforeCount);
});

test("downloadMedia: quality 'upscaled' takes the upscale when the plan allows it", { skip: noChrome }, async () => {
  await open();
  const stem = join(s.out, "Driver", "scene-04");
  assert.deepEqual(await flow.downloadMedia(page, MIXED.newImage, stem, "upscaled"), [`${stem}.png`]);
  assert.deepEqual((await logOf()).filter((e) => e.event === "download").map((e) => e.file), ["still-2k.png"]);
});

test("downloadMedia: an upload tile (menu offers only Delete) fails in words, saying what Flow offered", { skip: noChrome }, async () => {
  await open();
  await assert.rejects(flow.downloadMedia(page, MIXED.upload, join(s.out, "Driver", "never")), /tile menu has no Download item\. It offered: deleteDelete|It offered: .*Delete/);
  assert.ok(!existsSync(join(s.out, "Driver", "never.jpeg")));
});

// ---- waitForDownloadedFile on its own: our folder first, ~/Downloads only as a careful fallback (#28) -------------

test("waitForDownloadedFile: takes a finished file from the tool's own folder, ignoring .crdownload and old files", { skip: noChrome }, async () => {
  mkdirSync(OWN_DOWNLOADS, { recursive: true });
  writeFileSync(join(OWN_DOWNLOADS, "already-there"), JPEG);
  const before = flow.downloadsNow();
  assert.ok(before.has(`${OWN_DOWNLOADS}/already-there`));
  const waiting = flow.waitForDownloadedFile(page, before, 10_000);
  setTimeout(() => writeFileSync(join(OWN_DOWNLOADS, "abc.crdownload"), MP4.subarray(0, 100)), 200);
  setTimeout(() => writeFileSync(join(OWN_DOWNLOADS, "5f1c-guid"), MP4), 1200);
  assert.equal(await waiting, join(OWN_DOWNLOADS, "5f1c-guid"));
  rmSync(OWN_DOWNLOADS, { recursive: true, force: true });
});

test("waitForDownloadedFile: from ~/Downloads only Flow's kinds, and only as a copy", { skip: noChrome }, async () => {
  const before = flow.downloadsNow();
  const waiting = flow.waitForDownloadedFile(page, before, 10_000);
  // Someone else's PDF lands first (issue #28: two PDFs were moved out of a user's Downloads as scene-02.bin).
  setTimeout(() => writeFileSync(join(USER_DOWNLOADS, "invoice.pdf"), PDF), 200);
  setTimeout(() => writeFileSync(join(USER_DOWNLOADS, "flow-still.jpg"), JPEG), 1500);
  const got = await waiting;
  assert.match(got, /from-downloads-\d+-flow-still\.jpg$/);
  assert.ok(got.startsWith(OWN_DOWNLOADS));
  assert.deepEqual(readFileSync(got), JPEG);
  assert.deepEqual(files(USER_DOWNLOADS), ["flow-still.jpg", "invoice.pdf"], "the user's files stay where they were");
  rmSync(OWN_DOWNLOADS, { recursive: true, force: true });
  for (const f of files(USER_DOWNLOADS)) rmSync(join(USER_DOWNLOADS, f));
});

test("waitForDownloadedFile: says so when nothing arrives", { skip: noChrome }, async () => {
  await assert.rejects(flow.waitForDownloadedFile(page, flow.downloadsNow(), 1200), /no file arrived/);
});

// ---- the scene timeline as data ---------------------------------------------------------------------------------------

const EXPECTED_TIMELINE = {
  pixels_per_second: 101,
  total: 8.04,
  playhead: 5.5,
  clips: [
    { clip: 1, start: 0, end: 3.79, length: 3.79, selected: false, handles: { left: 0, right: 3.79 } },
    { clip: 2, start: 3.79, end: 8.04, length: 4.25, selected: true, handles: { left: 3.79, right: 8.04 } },
  ],
};

test("readTimeline: clips, handles, playhead and total off the ruler, at any scroll", { skip: noChrome }, async () => {
  await page.goto(`${base}/timeline.html`);
  await page.waitForFunction(() => window.__flowReady === true);
  assert.deepEqual(await flow.readTimeline(page), EXPECTED_TIMELINE);
  // Scrolled sideways (the first clip and the first second marks off screen): the same numbers.
  await page.evaluate(() => (document.querySelector(".timeline-area").scrollLeft = 260));
  assert.deepEqual(await flow.readTimeline(page), EXPECTED_TIMELINE);
  // With no player clocks the total comes from the last clip's end.
  await page.evaluate(() => document.querySelector("flow-playback-control").remove());
  assert.deepEqual(await flow.readTimeline(page), EXPECTED_TIMELINE);
  // No timeline at all: a clear error, not NaNs.
  await page.evaluate(() => document.querySelector("flow-scene-timeline").remove());
  await assert.rejects(flow.readTimeline(page), /scene timeline is not on screen/);
});
