// The Studio finishing tools (src/studio/): flow_qc, flow_deliver, flow_broll, flow_music_fit and flow_autocut, run
// on fixture media that ffmpeg makes here (lavfi testsrc2 / sine / anullsrc / aevalsrc). No Flow, no credits, no
// whisper: autocut gets its words passed in. Every test skips itself when ffmpeg is missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { DIST, FFMPEG, hasFfmpeg, scratch } from "./helpers.mjs";

const s = scratch("studio");
Object.assign(process.env, { FLOW_MCP_HOME: s.home, FLOW_MCP_OUTPUT: s.out, FLOW_MCP_PORT: s.port });
const ffmpegOk = hasFfmpeg();
const skip = !ffmpegOk && "ffmpeg not installed";

const media = await import(DIST("studio/media.js"));
const { qc } = await import(DIST("studio/qc.js"));
const { deliver } = await import(DIST("studio/deliver.js"));
const { broll } = await import(DIST("studio/broll.js"));
const { findGrid, musicFit } = await import(DIST("studio/musicfit.js"));
const { autocut } = await import(DIST("studio/autocut.js"));

const ff = (...args) => execFileSync(FFMPEG, ["-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
const ENC = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-movflags", "+faststart"];
const dir = join(s.base, "media");
mkdirSync(dir, { recursive: true });
const at = (name) => join(dir, name);

/** The mean RGB of a region of one frame (default: the whole frame), as [r, g, b]. */
function colourAt(file, seconds, region = "") {
  const vf = `${region ? `${region},` : ""}scale=1:1`;
  const raw = execFileSync(FFMPEG, ["-v", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  return [...raw.subarray(0, 3)];
}

/** Top-level MP4 boxes in file order, read straight from the bytes (independent of the code under test). */
function topBoxes(file) {
  const fd = openSync(file, "r");
  const size = statSync(file).size;
  const head = Buffer.alloc(16);
  const types = [];
  try {
    for (let pos = 0; pos + 8 <= size && types.length < 64; ) {
      readSync(fd, head, 0, 16, pos);
      let box = head.readUInt32BE(0);
      if (box === 1) box = Number(head.readBigUInt64BE(8));
      else if (box === 0) box = size - pos;
      types.push(head.toString("latin1", 4, 8));
      if (box < 8) break;
      pos += box;
    }
  } finally {
    closeSync(fd);
  }
  return types;
}

const failing = (report) => report.checks.filter((c) => c.status !== "PASS");
const check = (report, id) => report.checks.find((c) => c.id === id);

// A 4 s clip that should pass QC: moving picture, a tone levelled to -14 LUFS, H.264 yuv420p, 48 kHz, faststart.
let clean;
async function cleanClip() {
  if (clean) return clean;
  const raw = at("clean-raw.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", ...ENC, "-shortest", raw);
  const level = await media.loudnormFilter(raw, -14, -1.5);
  clean = at("clean.mp4");
  ff("-i", raw, "-c:v", "copy", "-af", `${level},aresample=48000`, "-c:a", "aac", "-ar", "48000", "-movflags", "+faststart", clean);
  return clean;
}

// ---- flow_qc ----

test("qc: a clean clip passes every check and makes a contact sheet", { skip }, async () => {
  const r = await qc({ video: await cleanClip() });
  assert.equal(r.verdict, "PASS", JSON.stringify(failing(r)));
  assert.deepEqual(failing(r), []);
  assert.ok(Math.abs(r.measurements.loudness.integrated + 14) <= 0.5, `loudness ${r.measurements.loudness.integrated}`);
  assert.equal(r.measurements.faststart, true);
  assert.deepEqual(r.measurements.black, []);
  assert.deepEqual(r.measurements.silences, []);
  assert.ok(r.contact_sheet && existsSync(r.contact_sheet));
});

// Clip A (2 s) holds its last frame for 0.3 s (7 frames at 24 fps), then clip B starts: the hitch at a join. B begins
// on frame 55, i.e. at 55/24 = 2.2917 s.
let frozen;
function frozenAtJoin() {
  if (frozen) return frozen;
  frozen = at("freeze.mp4");
  ff(
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=2",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4.3",
    "-filter_complex", "[0:v]tpad=stop_mode=clone:stop_duration=0.3[a];[1:v]format=yuv420p[b];[a][b]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a", ...ENC, "-t", "4.3", frozen,
  );
  return frozen;
}

test("qc: a 0.3 s freeze at a join is a hitch (FAIL)", { skip }, async () => {
  const r = await qc({ video: frozenAtJoin(), joins: [55 / 24], sheets: false });
  assert.equal(r.verdict, "FAIL");
  const hitch = check(r, "hitch");
  assert.ok(hitch && hitch.status === "FAIL", JSON.stringify(failing(r)));
  const f = r.measurements.freezes[0];
  assert.ok(f && Math.abs(f.start - 2) < 0.1 && Math.abs(f.end - f.start - 0.3) < 0.08, JSON.stringify(r.measurements.freezes));
});

test("qc: the same freeze with no timeline is only a WARN, not a hitch", { skip }, async () => {
  const r = await qc({ video: frozenAtJoin(), joins: [], sheets: false });
  assert.equal(check(r, "hitch"), undefined);
  assert.equal(check(r, "freeze")?.status, "WARN");
});

// flow_assemble writes joins rounded to 3 decimals (2.292 for 55/24 = 2.29167), and freezedetect ends the freeze at the
// next clip's first frame (2.291667). The join is then a hair past the freeze's end, the "inside" test (j < f.end) fails,
// and |f.start - j| < 0.2 only covers freezes shorter than 0.2 s - so a 0.3 s freeze at a real assembled join is missed.
test("qc: a freeze ending at an assembled join (rounded to 3 decimals) is still a hitch", { skip }, async () => {
  const r = await qc({ video: frozenAtJoin(), joins: [2.292], sheets: false });
  assert.equal(check(r, "hitch")?.status, "FAIL", JSON.stringify(failing(r)));
});

test("qc: a 1.2 s black tail is reported", { skip }, async () => {
  const film = at("black-tail.mp4");
  ff(
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=3",
    "-f", "lavfi", "-i", "color=c=black:size=640x360:rate=24:duration=1.2",
    "-i", await cleanClip(),
    "-filter_complex", "[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a", ...ENC, "-t", "4.2", film,
  );
  const r = await qc({ video: film, joins: [], sheets: false });
  const tail = check(r, "black_tail");
  assert.ok(tail && tail.status === "WARN", JSON.stringify(failing(r)));
  const seconds = Number(tail.message.match(/ends on ([\d.]+) s/)?.[1]);
  assert.ok(Math.abs(seconds - 1.2) < 0.1, tail.message);
  assert.equal(check(r, "hitch"), undefined, "black is not reported again as a freeze");
});

test("qc: a 2.5 s silence is reported where it is", { skip }, async () => {
  const film = at("silence.mp4");
  const src = await cleanClip();
  ff(
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=6", "-i", src,
    "-filter_complex", "[1:a]atrim=0:1.5,asetpts=N/SR/TB[s1];anullsrc=r=48000:cl=mono:d=2.5[z];[1:a]atrim=1.5:3.5,asetpts=N/SR/TB[s2];[s1][z][s2]concat=n=3:v=0:a=1[a]",
    "-map", "0:v", "-map", "[a]", ...ENC, film,
  );
  const r = await qc({ video: film, joins: [], sheets: false });
  assert.equal(check(r, "silence")?.status, "WARN", JSON.stringify(failing(r)));
  const [gap] = r.measurements.silences;
  assert.ok(gap && Math.abs(gap.start - 1.5) < 0.1 && Math.abs(gap.end - 4) < 0.1, JSON.stringify(r.measurements.silences));
});

test("qc: a platform check flags the wrong frame and a file without faststart", { skip }, async () => {
  const film = at("no-faststart.mp4");
  ff("-i", await cleanClip(), "-c", "copy", film); // no +faststart: moov goes after mdat
  const r = await qc({ video: film, platform: "tiktok", sheets: false });
  assert.equal(check(r, "frame")?.status, "FAIL");
  assert.equal(check(r, "faststart")?.status, "WARN");
  assert.equal(r.platform, "tiktok");
});

// ---- flow_deliver ----

test("deliver: 16:9 to TikTok 9:16 with crop, pad and blur - size, faststart, loudness", { skip, timeout: 300_000 }, async () => {
  // A quiet source (about -30 LUFS), so the levelling has real work to do.
  const src = at("landscape.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=3", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=3", "-af", "volume=0.15", ...ENC, "-shortest", src);
  const bandMean = {};
  for (const fit of ["crop", "pad", "blur"]) {
    const { outputs } = await deliver({ video: src, platforms: ["tiktok"], fit, output_dir: join(dir, `deliver-${fit}`) });
    assert.equal(outputs.length, 1);
    const o = outputs[0];
    assert.equal(o.fit, fit);
    assert.equal(o.width, 1080);
    assert.equal(o.height, 1920);
    const info = await media.probeMedia(o.file);
    assert.equal(info.video.width, 1080);
    assert.equal(info.video.height, 1920);
    assert.equal(info.audio.sampleRate, 48000);
    const boxes = topBoxes(o.file);
    assert.ok(boxes.includes("moov") && boxes.includes("mdat") && boxes.indexOf("moov") < boxes.indexOf("mdat"), boxes.join(" "));
    const loud = await media.measureLoudness(o.file);
    assert.ok(Math.abs(loud.integrated + 14) <= 1, `${fit}: ${loud.integrated} LUFS`);
    assert.ok(loud.truePeak <= -1 + 0.2, `${fit}: true peak ${loud.truePeak}`);
    // The top tenth of the frame: black bars for pad, picture for crop and for blur's blurred backdrop.
    const [r, g, b] = colourAt(o.file, 1.5, "crop=iw:ih*0.1:0:0");
    bandMean[fit] = (r + g + b) / 3;
  }
  assert.ok(bandMean.pad < 12, `pad top band ${bandMean.pad}`);
  assert.ok(bandMean.crop > 30, `crop top band ${bandMean.crop}`);
  assert.ok(bandMean.blur > 20, `blur top band ${bandMean.blur}`);
});

// ---- flow_broll ----

test("broll: the cutaway shows at its time and the speaker's sound runs on untouched", { skip, timeout: 120_000 }, async () => {
  const main = at("talking.mp4");
  const insert = at("cutaway.mp4");
  ff("-f", "lavfi", "-i", "color=c=red:size=640x360:rate=24:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6", ...ENC, "-shortest", main);
  // The cutaway has its own (different, louder) sound, which must not reach the film.
  ff("-f", "lavfi", "-i", "color=c=blue:size=1280x720:rate=30:duration=3", "-f", "lavfi", "-i", "sine=frequency=1500:sample_rate=48000:duration=3", ...ENC, "-shortest", insert);
  const r = await broll({ video: main, broll: [{ clip: insert, at: 2, seconds: 1.5 }] });
  assert.equal(r.placed.length, 1);
  assert.deepEqual(r.not_placed, []);
  assert.equal(r.placed[0].at, 2);
  assert.equal(r.placed[0].seconds, 1.5);
  const isRed = ([red, g, b]) => red > 180 && g < 60 && b < 60;
  const isBlue = ([red, g, b]) => b > 180 && red < 60 && g < 60;
  assert.ok(isRed(colourAt(r.output, 1.0)), "before the cutaway: the speaker");
  assert.ok(isBlue(colourAt(r.output, 2.7)), `during: the cutaway, got ${colourAt(r.output, 2.7)}`);
  assert.ok(isRed(colourAt(r.output, 4.5)), "after: back to the speaker");
  // Sound: copied, so it decodes to exactly the speaker's samples, with no gap anywhere.
  const pcm = (file) => execFileSync(FFMPEG, ["-v", "error", "-i", file, "-map", "0:a", "-f", "md5", "-"]).toString().trim();
  assert.equal(pcm(r.output), pcm(main));
  assert.deepEqual(await media.detectSilences(r.output, 0.1), []);
  const info = await media.probeMedia(r.output);
  assert.ok(Math.abs(info.duration - 6) < 0.1, `duration ${info.duration}`);
});

test("broll: keywords place a cutaway on the word, never in the first second", { skip, timeout: 120_000 }, async () => {
  const main = at("talking.mp4");
  if (!existsSync(main)) ff("-f", "lavfi", "-i", "color=c=red:size=640x360:rate=24:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6", ...ENC, "-shortest", main);
  const insert = at("coffee-cup.mp4");
  ff("-f", "lavfi", "-i", "color=c=blue:size=640x360:rate=24:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", insert);
  const words = [
    { text: "Coffee", start: 0.2, end: 0.6 },
    { text: "is", start: 0.7, end: 0.8 },
    { text: "my", start: 2.9, end: 3.0 },
    { text: "coffee.", start: 3.1, end: 3.6 },
  ];
  const r = await broll({ video: main, broll: [{ clip: insert, keywords: ["coffee"] }], words, seconds: 1.2, output_name: "kw" });
  // "Coffee" at 0.2 s would be in the first second, which stays on the speaker: placed at max(1, 0.2 - 0.15) = 1.
  assert.equal(r.placed.length, 1);
  assert.equal(r.placed[0].at, 1);
  assert.equal(r.placed[0].matched, "Coffee");
});

// ---- flow_music_fit ----

// A click track at 120 BPM: a low thump on every beat, twice as loud on the first beat of each 4/4 bar, with the first
// downbeat at 0.25 s.
let clicks;
function clickTrack() {
  if (clicks) return clicks;
  clicks = at("clicks-120.wav");
  const tt = "(t-0.25)";
  const env = `exp(-mod(${tt},0.5)*30)*gte(t,0.25)`;
  const accent = `if(lt(mod(${tt},2),0.25),1,0.45)`;
  ff("-f", "lavfi", "-i", `aevalsrc='0.8*sin(2*PI*90*t)*${env}*${accent}':s=44100:d=16`, "-c:a", "pcm_s16le", clicks);
  return clicks;
}

test("music fit: findGrid hears 120 BPM and the downbeat of a click track", { skip }, async () => {
  const grid = findGrid(await media.decodeMono(clickTrack(), 11025));
  assert.ok(Math.abs(grid.bpm - 120) < 1, `bpm ${grid.bpm}`);
  assert.ok(Math.abs(grid.beat - 0.5) < 0.01, `beat ${grid.beat}`);
  assert.ok(Math.abs(grid.bar - 2) < 0.04, `bar ${grid.bar}`);
  assert.ok(grid.confidence >= 0.25, `confidence ${grid.confidence}`);
  // The first downbeat, modulo a bar.
  const off = ((grid.offset - 0.25) % 2 + 2) % 2;
  assert.ok(Math.min(off, 2 - off) < 0.06, `offset ${grid.offset}`);
});

test("music fit: findGrid refuses a track shorter than 6 s", () => {
  assert.throws(() => findGrid(new Float32Array(11025 * 3)), /too short/);
});

test("music fit: a 16 s track looped to 30 s on bar lines, and cut to 7 s ending on a bar", { skip, timeout: 120_000 }, async () => {
  const long = await musicFit({ music: clickTrack(), seconds: 30, output_dir: dir, output_name: "long" });
  assert.ok(long.loops >= 1, JSON.stringify(long.plan));
  assert.ok(Math.abs((await media.probeMedia(long.output)).duration - 30) < 0.1);
  assert.match(long.plan.join(" "), /looped .*bar lines/);
  const short = await musicFit({ music: clickTrack(), seconds: 7, ending: "bar", output_dir: dir, output_name: "short" });
  assert.equal(short.loops, 0);
  assert.ok(Math.abs((await media.probeMedia(short.output)).duration - 7) < 0.1);
  // The last bar line before 7 s is 6.25 s (downbeats at 0.25, 2.25, 4.25, 6.25).
  const end = Number(short.plan.join(" ").match(/bar line at ([\d.]+) s/)?.[1]);
  assert.ok(Math.abs(end - 6.25) < 0.08, short.plan.join(" "));
});

// ---- flow_autocut ----

// "Hello" 0.1-0.9, dead air 0.9-2.6, "um" 2.6-2.9, a short breath, "world" 3.2-4.0, quiet to 4.5 s. A faint noise floor
// under it, like a real room.
let take;
function talkingTake() {
  if (take) return take;
  take = at("take.mp4");
  const tone = "0.3*sin(2*PI*220*t)*(between(t,0.1,0.9)+between(t,2.6,2.9)+between(t,3.2,4.0))";
  ff(
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=4.5",
    "-f", "lavfi", "-i", `aevalsrc='${tone}+0.001*(random(0)-0.5)':s=48000:d=4.5`,
    ...ENC, "-shortest", take,
  );
  return take;
}
const takeWords = [
  { text: " Hello", start: 0.1, end: 0.9 },
  { text: " um,", start: 2.6, end: 2.9 },
  { text: " world.", start: 3.2, end: 4.0 },
];

test("autocut: with the words passed in, the filler and the dead air are cut (no whisper)", { skip }, async () => {
  const r = await autocut({ video: talkingTake(), remove: ["silences", "fillers"], words: takeWords, dry_run: true });
  assert.equal(r.output, undefined, "dry run renders nothing");
  assert.ok(existsSync(r.cut_list));
  const filler = r.cuts.find((c) => /filler "um,"/.test(c.reason));
  assert.ok(filler, JSON.stringify(r.cuts));
  assert.ok(filler.from <= 2.62 && filler.to >= 2.88, JSON.stringify(filler));
  // The pause may come back as its own cut or merged with the filler right after it ("pause of 1.7 s + filler", as
  // Ubuntu's ffmpeg 6.1 reports the silence ending a little later than a 2026 build): either way it starts in the gap.
  const pause = r.cuts.find((c) => /pause of/.test(c.reason));
  assert.ok(pause && pause.from > 0.9 && pause.from < 2.6, JSON.stringify(r.cuts));
  // Nothing of either word is cut.
  for (const w of [takeWords[0], takeWords[2]]) assert.ok(r.cuts.every((c) => c.to <= w.start + 0.01 || c.from >= w.end - 0.01), `${w.text} survives`);
  assert.ok(r.after < r.before - 1.5, `${r.before} -> ${r.after}`);
  const list = JSON.parse(readFileSync(r.cut_list, "utf8"));
  assert.ok(list.keep.length >= 2);
});

test("autocut: fillers only leaves the pauses alone; the render is as long as reported", { skip, timeout: 120_000 }, async () => {
  const r = await autocut({ video: talkingTake(), remove: ["fillers"], words: takeWords, output_name: "fillers-only" });
  assert.ok(r.cuts.length === 1 && /filler/.test(r.cuts[0].reason), JSON.stringify(r.cuts));
  assert.ok(r.output && existsSync(r.output));
  const info = await media.probeMedia(r.output);
  assert.ok(Math.abs(info.duration - r.after) < 0.12, `rendered ${info.duration}, reported ${r.after}`);
  assert.ok(info.video && info.audio);
});
