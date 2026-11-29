// flow_autocut: tighten a talking take the way an editor would - dead air out, a natural breath kept, filler words
// ("um", "uh") out, every cut placed at the quietest moment nearby and eased with a 12 ms fade so it never clicks.
// Silences come from the sound itself (no speech model needed); fillers need word timings (from flow_transcribe,
// passed as `words`, or heard here with whisper.cpp).

import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { transcribe, type Word } from "../captions.js";
import { ffmpeg, percentile, probeMedia, rmsEnvelope } from "./media.js";

export const DEFAULT_FILLERS = ["um", "uh", "uhm", "umm", "er", "erm", "ah", "hmm", "mm", "mhm"];

export interface AutocutOptions {
  video: string;
  /** What to take out. Default ["silences"]. */
  remove?: ("silences" | "fillers")[];
  /** Shortest pause that counts as dead air, seconds. Default 0.7. */
  min_silence?: number;
  /** How much of each removed pause to keep, so speech still breathes, seconds. Default 0.3. */
  keep_pause?: number;
  /** Words to cut as fillers (whole words, any case). Default: um, uh, er, erm, ah, hmm... */
  fillers?: string[];
  /** Word timings (e.g. flow_transcribe's words); without them fillers are heard with whisper.cpp. */
  words?: Word[];
  language?: string;
  /** hard: plain jump cuts; punch_in: every other stretch slightly zoomed (8%), which hides the jump. Default hard. */
  jump_cut?: "hard" | "punch_in";
  /** Report the cuts without rendering. */
  dry_run?: boolean;
  output_name?: string;
  signal?: AbortSignal;
  onStep?: (message: string) => void;
}

interface Cut {
  from: number;
  to: number;
  reason: string;
}

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");

export async function autocut(o: AutocutOptions): Promise<{
  output?: string;
  cut_list: string;
  before: number;
  after: number;
  removed_seconds: number;
  cuts: Cut[];
  stretches: number;
  threshold_db: number;
  noise_floor_db: number;
}> {
  const step = o.onStep ?? (() => {});
  const remove = new Set(o.remove ?? ["silences"]);
  const minSilence = Math.max(0.25, o.min_silence ?? 0.7);
  const keep = Math.max(0, Math.min(minSilence - 0.1, o.keep_pause ?? 0.3));
  const info = await probeMedia(o.video, o.signal);
  if (!info.audio) throw new Error(`"${basename(o.video)}" has no sound, so there is nothing to listen for.`);
  const duration = info.duration;

  step("listening");
  const { db, windowSeconds: w } = await rmsEnvelope(o.video, 20, { signal: o.signal });
  const floor = percentile(db, 0.1);
  const speech = percentile(db, 0.9);
  // Between the room's noise and the speech: a third of the way up, at least 6 dB over the floor.
  const threshold = Math.max(floor + 6, floor + (speech - floor) * 0.33);
  const at = (t: number) => db[Math.min(db.length - 1, Math.max(0, Math.round(t / w)))];
  // The quietest instant within +-r of t: where a cut is least audible.
  const quietest = (t: number, r = 0.08) => {
    let best = t;
    for (let x = t - r; x <= t + r; x += w) if (x >= 0 && x <= duration && at(x) < at(best)) best = x;
    return best;
  };

  const cuts: Cut[] = [];
  // Where the sound ends: often before the picture (a take's audio can stop a little early), and silence after the
  // last word counts as the end, not as an inner pause.
  const soundEnd = Math.min(duration, db.length * w);
  if (remove.has("silences")) {
    let start = -1;
    for (let i = 0; i <= db.length; i++) {
      const silent = i < db.length && db[i] < threshold;
      if (silent && start < 0) start = i;
      if (!silent && start >= 0) {
        const a = start * w;
        const b = Math.min(duration, i * w);
        if (b - a >= minSilence) {
          // Leading and trailing silence keep a short pad; a pause inside speech keeps a breath on either side.
          const atEnd = b >= soundEnd - 0.02;
          const from = a <= 0.02 ? 0 : a + keep / 2;
          const to = atEnd ? duration : b - keep / 2;
          if (to - from > 0.12) cuts.push({ from, to, reason: a <= 0.02 ? "silence at the start" : atEnd ? "silence at the end" : `pause of ${(b - a).toFixed(1)} s` });
        }
        start = -1;
      }
    }
    // Keep a little air at the very start and end so the film does not open or close mid-breath.
    const head = cuts.find((c) => c.from === 0);
    if (head) head.to = Math.max(0, head.to - Math.min(0.15, keep));
    const tail = cuts.find((c) => c.to === duration);
    if (tail) tail.from = Math.min(duration, tail.from + Math.min(0.2, keep));
  }

  if (remove.has("fillers")) {
    const words = o.words?.length ? o.words : (step("hearing the words"), (await transcribe(o.video, o.language ?? "auto")).words);
    const fillers = new Set((o.fillers?.length ? o.fillers : DEFAULT_FILLERS).map(norm));
    for (const word of words) {
      if (!fillers.has(norm(word.text))) continue;
      const from = quietest(Math.max(0, word.start - 0.04));
      const to = quietest(Math.min(duration, word.end + 0.04));
      if (to - from > 0.08) cuts.push({ from, to, reason: `filler "${word.text.trim()}"` });
    }
  }

  // Merge overlapping or nearly touching cuts; drop slivers.
  cuts.sort((a, b) => a.from - b.from);
  const merged: Cut[] = [];
  for (const c of cuts) {
    const last = merged.at(-1);
    if (last && c.from - last.to < 0.08) {
      last.to = Math.max(last.to, c.to);
      if (!last.reason.includes(c.reason)) last.reason += ` + ${c.reason}`;
    } else merged.push({ ...c });
  }
  const keepSpans: { from: number; to: number }[] = [];
  let t = 0;
  for (const c of merged) {
    if (c.from - t >= 0.15) keepSpans.push({ from: t, to: c.from });
    t = Math.max(t, c.to);
  }
  if (duration - t >= 0.15) keepSpans.push({ from: t, to: duration });
  if (!keepSpans.length) throw new Error("Everything would be cut: the take may be silent, or min_silence is too small.");
  if (keepSpans.length > 400) throw new Error(`That would make ${keepSpans.length} cuts; raise min_silence (now ${minSilence} s) for fewer, longer stretches.`);

  const after = keepSpans.reduce((s, k) => s + (k.to - k.from), 0);
  const r3 = (x: number) => Number(x.toFixed(3));
  const report = {
    cuts: merged.map((c) => ({ from: r3(c.from), to: r3(c.to), reason: c.reason })),
    before: r3(duration),
    after: r3(after),
    removed_seconds: r3(duration - after),
    stretches: keepSpans.length,
    threshold_db: Number(threshold.toFixed(1)),
    noise_floor_db: Number(floor.toFixed(1)),
  };
  const stem = join(dirname(o.video), (o.output_name ?? `${basename(o.video).replace(/\.\w+$/, "")}-tight`).replace(/[^\w.-]+/g, "_").replace(/\.mp4$/, ""));
  const cutList = `${stem}.cuts.json`;
  writeFileSync(cutList, JSON.stringify({ source: o.video, ...report, keep: keepSpans.map((k) => ({ from: r3(k.from), to: r3(k.to) })) }, null, 1));
  if (o.dry_run || !merged.length) return { ...report, cut_list: cutList };

  step(`cutting ${merged.length} place(s)`);
  const hasVideo = Boolean(info.video);
  const W = info.video ? Math.round(info.video.width / 2) * 2 : 0;
  const H = info.video ? Math.round(info.video.height / 2) * 2 : 0;
  const parts: string[] = [];
  const labels: string[] = [];
  keepSpans.forEach((k, i) => {
    const len = k.to - k.from;
    const fade = Math.min(0.012, len / 4);
    if (hasVideo) {
      const punch = o.jump_cut === "punch_in" && i % 2 === 1 ? `,crop=iw/1.08:ih/1.08,scale=${W}:${H}` : "";
      parts.push(`[0:v]trim=start=${k.from.toFixed(3)}:end=${k.to.toFixed(3)},setpts=PTS-STARTPTS${punch},setsar=1[v${i}]`);
      labels.push(`[v${i}]`);
    }
    parts.push(`[0:a]atrim=start=${k.from.toFixed(3)}:end=${k.to.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:d=${fade.toFixed(3)},afade=t=out:st=${(len - fade).toFixed(3)}:d=${fade.toFixed(3)}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  const graph = `${parts.join(";")};${labels.join("")}concat=n=${keepSpans.length}:v=${hasVideo ? 1 : 0}:a=1${hasVideo ? "[v]" : ""}[a]`;
  const output = `${stem}.${hasVideo ? "mp4" : "m4a"}`;
  await ffmpeg(
    [
      "-i", o.video, "-filter_complex", graph, ...(hasVideo ? ["-map", "[v]"] : []), "-map", "[a]",
      ...(hasVideo ? ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"] : []),
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", output,
    ],
    { signal: o.signal, duration: after, onProgress: (f) => step(`rendering ${Math.round(f * 100)}%`) },
  );
  return { output, ...report, cut_list: cutList };
}
