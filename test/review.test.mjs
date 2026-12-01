// flow_clip_review on synthetic clips, each carrying one known fault (positive controls), plus a clean one that must
// pass untouched. Local only: ffmpeg makes the clips, nothing touches Flow.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DIST, FFMPEG, hasFfmpeg, scratch } from "./helpers.mjs";

const ffmpeg = hasFfmpeg();
const s = scratch("review");
process.env.FLOW_MCP_HOME = s.home;
const SRC = "testsrc2=size=640x360:rate=24";
const clips = {};

function make(name, args) {
  const out = join(s.base, `${name}.mp4`);
  execFileSync(FFMPEG, ["-v", "error", "-y", ...args, "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", out]);
  clips[name] = out;
}

before(() => {
  if (!ffmpeg) return;
  make("clean", ["-f", "lavfi", "-i", `${SRC}:duration=6`]);
  make("cut", ["-f", "lavfi", "-i", `${SRC}:duration=3`, "-f", "lavfi", "-i", "smptehdbars=size=640x360:rate=24:duration=3", "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]"]);
  make("soft", ["-f", "lavfi", "-i", `${SRC}:duration=6`, "-vf", "gblur=sigma=12:enable='gte(t,4)'"]);
  make("dip", ["-f", "lavfi", "-i", `${SRC}:duration=6`, "-vf", "gblur=sigma=12:enable='between(t,2,3)'"]);
  make("fadein", ["-f", "lavfi", "-i", `${SRC}:duration=6`, "-vf", "fade=in:st=0:d=1"]);
  make("black", ["-f", "lavfi", "-i", `${SRC}:duration=6`, "-vf", "fade=out:st=4.5:d=0.5"]);
  make("freeze", ["-f", "lavfi", "-i", `${SRC}:duration=6`, "-vf", "loop=loop=24:size=1:start=48,trim=duration=6"]);
  // A smooth push-in (zoompan jitters by whole pixels, which is not a camera move).
  make("push", ["-f", "lavfi", "-i", `${SRC}:duration=4`, "-vf", "scale=w='trunc(640*(1+0.08*t)/2)*2':h='trunc(360*(1+0.08*t)/2)*2':eval=frame,crop=640:360"]);
  make("pan", ["-f", "lavfi", "-i", `${SRC}:duration=4`, "-vf", "crop=400:225:x='t*50':y=60,scale=640:360"]);
});

const review = async (name) => (await import(DIST("studio/review.js"))).clipReview({ video: clips[name], listen: false });
const kinds = (r) => r.issues.map((i) => i.kind);

test("a clean clip: extend from the end, no issues, sheet and frame written", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const r = await review("clean");
  assert.equal(r.verdict, "extend");
  assert.deepEqual(r.issues, []);
  assert.equal(r.continue_from, undefined);
  assert.equal(r.keep_from, undefined);
  assert.ok(existsSync(r.contact_sheet) && existsSync(r.continue_frame));
});

test("a hard cut ends the good stretch just before it", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const r = await review("cut");
  assert.ok(kinds(r).includes("cut"), JSON.stringify(r.issues));
  assert.equal(r.verdict, "trim_and_extend");
  assert.ok(r.continue_from > 2.5 && r.continue_from < 3, String(r.continue_from));
});

test("smearing that never recovers ends the clip; one that recovers is a fix", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const soft = await review("soft");
  assert.ok(kinds(soft).includes("soft"), JSON.stringify(soft.issues));
  assert.ok(soft.continue_from > 3.5 && soft.continue_from < 4.1, String(soft.continue_from));
  const dip = await review("dip");
  assert.ok(kinds(dip).includes("dip"), JSON.stringify(dip.issues));
  assert.equal(dip.verdict, "extend");
  assert.ok(dip.fixes.length === 1 && dip.fixes[0].from < 2.1 && dip.fixes[0].to > 2.9, JSON.stringify(dip.fixes));
});

test("a fade-in is cut off the head; a black tail off the end", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const fin = await review("fadein");
  assert.ok(fin.keep_from > 0 && fin.keep_from <= 1, String(fin.keep_from));
  const blk = await review("black");
  assert.ok(kinds(blk).some((k) => k === "black" || k === "fade"), JSON.stringify(blk.issues));
  assert.ok(blk.continue_from < 5, String(blk.continue_from));
});

test("a freeze in a moving clip is caught", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const r = await review("freeze");
  const f = r.issues.find((i) => i.kind === "freeze");
  assert.ok(f && f.from >= 1.75 && f.from <= 2.25, JSON.stringify(r.issues));
  assert.ok(r.continue_from <= 2.1, String(r.continue_from));
});

test("the camera move at the continue point is measured", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  assert.match((await review("push")).camera_at_continue, /pushes in/);
  assert.match((await review("pan")).camera_at_continue, /pans or tracks right/);
  assert.match((await review("clean")).camera_at_continue, /still/);
});
