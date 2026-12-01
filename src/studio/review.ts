// flow_clip_review: looks at a finished clip the way an editor would before deciding what to do with it - is it worth
// keeping, how much of it is good, where should the next part start, and how is the camera moving there - so that an
// extension (flow_extend) carries on from a good frame instead of from wherever the clip happened to stop.
// Local and free: ffmpeg decodes small grey frames, everything else is arithmetic; the words come from whisper.cpp
// when it is installed. Thresholds were set on Omni clips (360p/720p, 24 fps).
import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { transcribe, type Word } from "../captions.js";
import { detectSilences, ffmpeg, fmt, percentile, probeMedia, type Span } from "./media.js";

export interface ReviewOptions {
  video: string;
  listen?: boolean;
}

export interface ReviewIssue {
  kind: "cut" | "freeze" | "soft" | "black" | "fade" | "stall" | "dip";
  from: number;
  to: number;
  note: string;
}

const RATE = 8; // frames looked at per second (every 1/8 s, the playbook's check)
const W = 160;

interface Frame {
  t: number;
  luma: number;
  sharp: number;
  diff: number;
  px: Uint8Array;
}

async function greyFrames(video: string, width: number, height: number): Promise<Frame[]> {
  const h = Math.max(2, Math.round((height * W) / width / 2) * 2);
  const { stdout } = await ffmpeg(["-i", video, "-an", "-vf", `fps=${RATE},scale=${W}:${h},format=gray`, "-f", "rawvideo", "-"], {});
  const size = W * h;
  const frames: Frame[] = [];
  for (let i = 0; (i + 1) * size <= stdout.length; i++) {
    const px = new Uint8Array(stdout.buffer, stdout.byteOffset + i * size, size);
    let sum = 0;
    for (let k = 0; k < size; k++) sum += px[k];
    // Laplacian variance: how much fine detail the frame holds (falls when the picture smears or morphs).
    let lsum = 0, lsq = 0, n = 0;
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < W - 1; x++) {
        const c = y * W + x;
        const l = 4 * px[c] - px[c - 1] - px[c + 1] - px[c - W] - px[c + W];
        lsum += l;
        lsq += l * l;
        n++;
      }
    const prev = frames[i - 1]?.px;
    let d = 0;
    if (prev) for (let k = 0; k < size; k++) d += Math.abs(px[k] - prev[k]);
    frames.push({ t: i / RATE, luma: sum / size, sharp: lsq / n - (lsum / n) ** 2, diff: prev ? d / size : 0, px });
  }
  (frames as unknown as { h: number }).h = h;
  return frames;
}

// The camera's movement between two frames: the shift and zoom that best line one up with the other (coarse search on
// the middle of the frame). Positive dx = the picture moves right (the camera pans left), scale > 1 = pushing in.
function motionBetween(a: Uint8Array, b: Uint8Array, h: number): { dx: number; dy: number; scale: number; explained: number } {
  let best = { dx: 0, dy: 0, scale: 1, err: Infinity };
  let still = Infinity;
  const cx = W / 2, cy = h / 2;
  const x0 = Math.round(W * 0.2), x1 = Math.round(W * 0.8), y0 = Math.round(h * 0.2), y1 = Math.round(h * 0.8);
  for (const scale of [0.94, 0.95, 0.96, 0.97, 0.98, 0.99, 1, 1.01, 1.02, 1.03, 1.04, 1.05, 1.06])
    for (let dy = -6; dy <= 6; dy++)
      for (let dx = -8; dx <= 8; dx++) {
        let err = 0, n = 0;
        for (let y = y0; y < y1; y += 2)
          for (let x = x0; x < x1; x += 2) {
            // Bilinear: rounding to whole pixels hid small zooms under its own error.
            const fx = cx + (x - cx) / scale - dx, fy = cy + (y - cy) / scale - dy;
            const ix = Math.floor(fx), iy = Math.floor(fy);
            if (ix < 0 || iy < 0 || ix >= W - 1 || iy >= h - 1) continue;
            const ax = fx - ix, ay = fy - iy, k = iy * W + ix;
            const v = (a[k] * (1 - ax) + a[k + 1] * ax) * (1 - ay) + (a[k + W] * (1 - ax) + a[k + W + 1] * ax) * ay;
            err += Math.abs(b[y * W + x] - v);
            n++;
          }
        err /= n || 1;
        if (scale === 1 && dx === 0 && dy === 0) still = err;
        if (err < best.err) best = { dx, dy, scale, err };
      }
  // How much of the change a plain camera move explains (1 = all of it). People moving, parallax and the model
  // redrawing things are not camera moves, and then the description says so instead of guessing.
  return { dx: best.dx, dy: best.dy, scale: best.scale, explained: still > 0 ? 1 - best.err / still : 1 };
}

function describeMotion(m: { dx: number; dy: number; scale: number; explained: number }, seconds: number): string {
  const parts: string[] = [];
  if (m.dx === 0 && m.dy === 0 && m.scale === 1) return "The camera is still (or moves too little to measure)";
  if (m.explained < 0.25) return "The movement there is mostly people or things moving (or parallax), not one simple camera move: describe the camera from the clip itself";
  const perSec = (v: number) => Math.abs(v) / seconds;
  const zoomRate = (m.scale - 1) / seconds; // per second
  if (zoomRate > 0.01) parts.push(`pushes in${zoomRate > 0.08 ? " quickly" : " slowly"} (or the subject comes closer)`);
  if (zoomRate < -0.01) parts.push(`pulls back${zoomRate < -0.08 ? " quickly" : " slowly"}`);
  if (perSec(m.dx) >= 2) parts.push(`${m.dx > 0 ? "pans or tracks left" : "pans or tracks right"}${perSec(m.dx) > 8 ? " fast" : ""}`);
  if (perSec(m.dy) >= 2) parts.push(m.dy > 0 ? "tilts or cranes up" : "tilts or cranes down");
  return parts.length ? `The camera ${parts.join(" and ")}` : "The camera is still (or moves too little to measure)";
}

function median(values: number[]): number {
  return values.length ? percentile(values, 0.5) : 0;
}

export async function clipReview(o: ReviewOptions) {
  const info = await probeMedia(o.video);
  if (!info.video) throw new Error(`"${basename(o.video)}" has no picture to review.`);
  const duration = info.video.duration ?? info.duration;
  const frames = await greyFrames(o.video, info.video.width, info.video.height);
  const h = (frames as unknown as { h: number }).h;
  if (frames.length < RATE) throw new Error("The clip is shorter than a second: nothing to review.");

  const diffs = frames.slice(1).map((f) => f.diff);
  const motion = median(diffs);
  const issues: ReviewIssue[] = [];

  // Hard cuts: one frame changes far more than motion explains. Omni makes multi-shot clips unless told not to.
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].diff > Math.max(28, motion * 5)) issues.push({ kind: "cut", from: frames[i].t, to: frames[i].t, note: `the picture jumps at ${fmt(frames[i].t)}: a cut or a jump` });
  }
  // Freezes in a moving clip: several frames in a row with no change.
  if (motion > 1.5) {
    for (let i = 1; i < frames.length; ) {
      let j = i;
      while (j < frames.length && frames[j].diff < 0.35) j++;
      if (j - i >= 3) issues.push({ kind: "freeze", from: frames[i - 1].t, to: frames[j - 1].t, note: `the picture stops moving ${fmt(frames[i - 1].t)}-${fmt(frames[j - 1].t)}` });
      i = j + 1;
    }
  }
  // Smearing / morphing: detail drops SUDDENLY against the second before it. A camera move or a longer lens changes
  // detail too, but gradually (the runner clip's arc onto a 50 mm lens read as "soft" with a plain threshold), so only
  // a fall of 40%+ within a few frames counts, and it lasts until detail is back to 80% of where it was.
  const prevMedian = (i: number) => median(frames.slice(Math.max(0, i - RATE), i).map((f) => f.sharp));
  for (let i = RATE; i < frames.length; ) {
    const ref = prevMedian(i);
    if (!(frames[i].sharp < ref * 0.6)) {
      i++;
      continue;
    }
    let j = i;
    while (j < frames.length && frames[j].sharp < ref * 0.8) j++;
    if (j - i >= 3) {
      const recovers = j < frames.length;
      issues.push({
        kind: recovers ? "dip" : "soft",
        from: frames[i].t,
        to: frames[j - 1].t,
        note: recovers
          ? `the picture smears ${fmt(frames[i].t)}-${fmt(frames[j - 1].t)} and recovers: check those frames for a morph`
          : `the picture smears from ${fmt(frames[i].t)} and never recovers`,
      });
    }
    i = j + 1;
  }
  // The opening: a fade-in from black, or a first half second much softer than the second after it (the model
  // settling into the picture), is trimmed off the head.
  let openUntil = 0;
  const firstLit = frames.findIndex((f) => f.luma >= 18);
  if (firstLit > 0) openUntil = frames[firstLit].t;
  const settled = median(frames.slice(RATE / 2, RATE * 1.5).map((f) => f.sharp));
  const firstSharp = frames.findIndex((f) => f.sharp >= settled * 0.6);
  if (firstSharp > 0 && frames[firstSharp].t <= 1.5) openUntil = Math.max(openUntil, frames[firstSharp].t);
  if (openUntil > 0) issues.push({ kind: "dip", from: 0, to: openUntil, note: `the opening ${firstLit > 0 ? "rises out of black" : "is smeared"} until ${fmt(openUntil)}` });
  // Black or fading tail.
  const dark = frames.findIndex((f, k) => frames.slice(k).every((g) => g.luma < 18));
  if (dark >= 0 && dark < frames.length - 1) issues.push({ kind: "black", from: frames[dark].t, to: duration, note: `black from ${fmt(frames[dark].t)}` });
  else {
    const tail = frames.slice(-RATE);
    if (tail.length === RATE && tail[0].luma > 30 && tail[tail.length - 1].luma < tail[0].luma * 0.55) issues.push({ kind: "fade", from: tail[0].t, to: duration, note: "fades out over the last second" });
  }
  // Motion dying at the end: a still last stretch in a moving clip makes a lifeless start for the next part.
  const lastSecond = median(frames.slice(-RATE).map((f) => f.diff));
  if (motion > 2 && lastSecond < motion * 0.3) issues.push({ kind: "stall", from: Math.max(0, duration - 1), to: duration, note: "the motion dies down in the last second" });

  // Words: a cut must never land inside one.
  let words: Word[] = [];
  let heard: string | undefined;
  if (o.listen !== false && info.audio) {
    words = await transcribe(o.video).then(
      (t) => t.words,
      (e: Error) => {
        heard = `words not checked: ${e.message.split("\n")[0].slice(0, 160)}`;
        return [];
      },
    );
  }
  const silences: Span[] = info.audio ? await detectSilences(o.video, 0.2).catch(() => []) : [];

  // The head: past a bad opening, and past a stray sound before the first real line (a half word, a breath the model
  // put in: "This." at 0.05-0.35 s on matcha v3), cutting in the quiet gap after it.
  let keepFrom = openUntil;
  const firstWord = words[0];
  if (firstWord && firstWord.start < 0.6 && words[1] && words[1].start - firstWord.end >= 0.4 && firstWord.text.replace(/[^\p{L}\p{N}]/gu, "").length <= 5)
    keepFrom = Math.max(keepFrom, (firstWord.end + words[1].start) / 2);
  const startInside = words.find((w) => w.start < keepFrom && w.end > keepFrom);
  if (startInside) keepFrom = Math.max(0, startInside.start - 0.05);
  keepFrom = +keepFrom.toFixed(2);

  // The good stretch: from the head to the first problem that does not recover (a recovering dip is a fix, not an end).
  const enders = issues.filter((i) => i.kind !== "dip" && i.from > keepFrom).sort((a, b) => a.from - b.from);
  const firstEnd = enders.find((i) => i.from > keepFrom + 0.5);
  let goodUntil = firstEnd ? Math.max(0, firstEnd.from - 0.15) : duration;
  // Keep clear of a word: step back to the gap before it.
  const inside = words.find((w) => w.start < goodUntil && w.end > goodUntil);
  if (inside) {
    const prev = words.filter((w) => w.end <= inside.start).pop();
    goodUntil = prev ? (prev.end + inside.start) / 2 : Math.max(0, inside.start - 0.05);
  }
  const atEnd = goodUntil >= duration - 1 / 24;
  const usable = goodUntil - keepFrom;

  // Where the next part should start, and what the camera is doing there.
  const tIndex = Math.min(frames.length - 1, Math.max(1, Math.round(goodUntil * RATE) - 1));
  // Over a quarter second for fast moves and a whole second for slow ones (a slow push hardly moves a pixel in 0.25 s);
  // the span a plain camera move explains best is the one described.
  const spans = [2, RATE / 2, RATE].map((n) => Math.max(0, tIndex - n)).filter((b, i, all) => b < tIndex && all.indexOf(b) === i);
  const tried = spans.map((b) => ({ back: b, m: motionBetween(frames[b].px, frames[tIndex].px, h) }));
  const { back, m } = tried.reduce((x, y) => (y.m.explained > x.m.explained ? y : x));
  const camera = describeMotion(m, (tIndex - back) / RATE);

  let verdict: "extend" | "trim_and_extend" | "regenerate";
  const reasons: string[] = [];
  if (usable < 2 || usable < duration * 0.4) {
    verdict = "regenerate";
    reasons.push(`only ${fmt(usable)} of ${fmt(duration)} is usable`);
  } else if (atEnd) {
    verdict = "extend";
    reasons.push("the whole clip holds up; extend from its end");
  } else {
    verdict = "trim_and_extend";
    reasons.push(`good until ${fmt(goodUntil)}${firstEnd ? ` (then ${firstEnd.note})` : ""}`);
  }
  if (keepFrom > 0) reasons.push(`cut the first ${fmt(keepFrom)} (${issues.find((i) => i.from === 0)?.note ?? "a stray sound before the first line"})`);
  const fixes = issues.filter((i) => i.kind === "dip" && i.from > keepFrom).map((i) => ({ from: Math.max(0, i.from - 0.25), to: Math.min(duration, i.to + 0.25), how: "flow_generate with reference_videos [{ video, from, to, use: \"edit\" }] on that stretch, or cut around it" }));

  // A contact sheet (12 moments + the continue frame last) and the continue frame itself, next to the clip.
  const outDir = join(dirname(o.video), "_review");
  mkdirSync(outDir, { recursive: true });
  const stem = basename(o.video).replace(/\.\w+$/, "");
  const sheet = join(outDir, `${stem}-sheet.jpg`);
  const frame = join(outDir, `${stem}-continue-${goodUntil.toFixed(2)}s.jpg`);
  const moments = Array.from({ length: 11 }, (_, i) => +((duration * i) / 11).toFixed(2)).concat([+Math.max(0, goodUntil - 1 / 24).toFixed(3)]);
  const select = moments.map((t) => `lt(abs(t-${t}),${(0.5 / (info.video!.fps || 24)).toFixed(4)})`).join("+");
  await ffmpeg(["-i", o.video, "-an", "-vf", `select='${select}',scale=320:-2,tile=4x3`, "-frames:v", "1", "-q:v", "3", sheet]).catch(() => undefined);
  await ffmpeg(["-ss", Math.max(0, goodUntil - 1 / 24).toFixed(3), "-i", o.video, "-frames:v", "1", "-q:v", "2", frame]).catch(() => undefined);

  const spokenNearEnd = words.filter((w) => w.end > goodUntil - 1.5 && w.start < goodUntil).map((w) => w.text).join(" ");
  return {
    video: o.video,
    duration: +duration.toFixed(2),
    verdict,
    why: reasons.join("; "),
    keep_from: keepFrom || undefined,
    continue_from: atEnd ? undefined : +goodUntil.toFixed(2),
    usable_seconds: +usable.toFixed(2),
    camera_at_continue: camera,
    camera_measured: { shift_x: m.dx, shift_y: m.dy, zoom: m.scale, explained: +m.explained.toFixed(2), over_seconds: (tIndex - back) / RATE },
    issues,
    fixes,
    words: words.length ? { count: words.length, last_before_cut: spokenNearEnd || undefined } : heard ?? (info.audio ? "no speech heard" : "the clip has no sound"),
    quiet_moments: silences.filter((s) => s.end - s.start >= 0.2).map((s) => ({ from: +s.start.toFixed(2), to: Number.isFinite(s.end) ? +s.end.toFixed(2) : +duration.toFixed(2) })),
    contact_sheet: sheet,
    contact_sheet_times: moments,
    continue_frame: frame,
    next_step:
      verdict === "regenerate"
        ? "Not worth extending: generate the shot again (flow_prompt_check the prompt first)."
        : `flow_extend with asset = this clip's Flow title${keepFrom > 0 ? `, start_at: ${keepFrom.toFixed(2)}` : ""}${atEnd ? "" : `, from: ${goodUntil.toFixed(2)}`}, and a prompt that keeps the camera moving the same way ("${camera.toLowerCase()}") and says what happens next. Look at continue_frame first: the new part starts from it.`,
  };
}
