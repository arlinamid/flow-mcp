// flow_broll: lay cutaway clips over a talking film where the words call for them ("...the coffee..." -> the coffee
// shot), while the speaker's sound keeps playing. Each cutaway is matched to a word or phrase in the transcript, or
// placed at a given second; the first second stays on the speaker (the hook), placements never overlap, and no more
// than `max_share` of the film is covered. The speaker's audio is copied untouched, so lip-sync cannot drift.

import { readdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { transcribe, type Word } from "../captions.js";
import { ffmpeg, probeMedia } from "./media.js";

export interface BrollItem {
  clip: string;
  /** Words or phrases that call for this shot; the first unused match places it. */
  keywords?: string[];
  /** Or an exact second in the film. */
  at?: number;
  seconds?: number;
  /** Where in the cutaway to start, seconds. */
  from?: number;
}

export interface BrollOptions {
  video: string;
  broll?: BrollItem[];
  /** A folder of cutaways; each file's name gives its keywords ("coffee-cup.mp4" -> coffee, cup). */
  folder?: string;
  words?: Word[];
  language?: string;
  /** Default length of a cutaway, seconds. Default 2.5. */
  seconds?: number;
  /** Least time between two cutaways, seconds. Default 1.5. */
  min_gap?: number;
  /** Most of the film that cutaways may cover, 0-1. Default 0.4. */
  max_share?: number;
  output_name?: string;
  signal?: AbortSignal;
  onStep?: (message: string) => void;
}

const STOP = new Set("the a an and or of to in on at for with my your our this that is are was it its clip shot broll b roll final v1 v2 take".split(" "));
const stem = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").replace(/(ies)$/, "y").replace(/(es|s|ing|ed)$/, "");

function keywordsFromName(file: string): string[] {
  return basename(file, extname(file))
    .split(/[-_\s.]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w));
}

export async function broll(o: BrollOptions): Promise<{
  output: string;
  placed: { clip: string; at: number; seconds: number; matched?: string }[];
  not_placed: { clip: string; reason: string }[];
  covered_seconds: number;
  covered_share: number;
}> {
  const step = o.onStep ?? (() => {});
  const info = await probeMedia(o.video, o.signal);
  if (!info.video) throw new Error(`"${basename(o.video)}" has no picture to cut away from.`);
  const items: BrollItem[] = [...(o.broll ?? [])];
  if (o.folder) {
    for (const f of readdirSync(o.folder)) if (/\.(mp4|mov|m4v|webm)$/i.test(f)) items.push({ clip: join(o.folder, f), keywords: keywordsFromName(f) });
  }
  if (!items.length) throw new Error("No cutaways: pass broll items or a folder of clips.");

  const needWords = items.some((i) => i.at === undefined && i.keywords?.length);
  const words = needWords ? (o.words?.length ? o.words : (step("hearing the words"), (await transcribe(o.video, o.language ?? "auto")).words)) : [];
  const stems = words.map((w) => stem(w.text));
  const used = new Set<number>();
  const gap = o.min_gap ?? 1.5;
  const maxCover = (o.max_share ?? 0.4) * info.duration;
  const placed: { clip: string; at: number; seconds: number; from: number; matched?: string; w: number; h: number }[] = [];
  const notPlaced: { clip: string; reason: string }[] = [];
  const free = (a: number, b: number) => placed.every((p) => b + gap <= p.at || a >= p.at + p.seconds + gap);
  let covered = 0;

  step("placing the cutaways");
  for (const item of items) {
    const clipInfo = await probeMedia(item.clip, o.signal).catch(() => undefined);
    if (!clipInfo?.video) {
      notPlaced.push({ clip: item.clip, reason: "not a readable video" });
      continue;
    }
    const from = Math.max(0, item.from ?? 0);
    const want = Math.min(item.seconds ?? o.seconds ?? 2.5, clipInfo.duration - from);
    let at: number | undefined;
    let matched: string | undefined;
    if (item.at !== undefined) {
      at = item.at;
    } else if (item.keywords?.length) {
      for (const phrase of item.keywords) {
        const parts = phrase.split(/\s+/).map(stem).filter(Boolean);
        for (let i = 0; i + parts.length <= stems.length && at === undefined; i++) {
          if (used.has(i) || !parts.every((p, k) => stems[i + k] === p)) continue;
          // A beat before the word, so the picture lands with it; never in the first second.
          const t = Math.max(1, words[i].start - 0.15);
          const len = Math.min(want, info.duration - t);
          if (len >= 0.6 && free(t, t + len)) {
            at = t;
            matched = words.slice(i, i + parts.length).map((w) => w.text.trim()).join(" ");
            used.add(i);
          }
        }
        if (at !== undefined) break;
      }
    }
    if (at === undefined) {
      notPlaced.push({ clip: item.clip, reason: item.keywords?.length ? `none of ${item.keywords.map((k) => `"${k}"`).join(", ")} is said where there is room` : "no keywords and no time given" });
      continue;
    }
    const seconds = Math.min(want, info.duration - at);
    if (seconds < 0.6) {
      notPlaced.push({ clip: item.clip, reason: `too close to the end (${at.toFixed(1)} s)` });
      continue;
    }
    if (item.at !== undefined && !free(at, at + seconds)) {
      notPlaced.push({ clip: item.clip, reason: `overlaps another cutaway at ${at.toFixed(1)} s` });
      continue;
    }
    if (covered + seconds > maxCover) {
      notPlaced.push({ clip: item.clip, reason: `would cover more than ${Math.round((o.max_share ?? 0.4) * 100)}% of the film` });
      continue;
    }
    covered += seconds;
    placed.push({ clip: item.clip, at, seconds, from, matched, w: clipInfo.video.width, h: clipInfo.video.height });
  }
  if (!placed.length) throw new Error(`No cutaway could be placed: ${notPlaced.map((n) => `${basename(n.clip)} (${n.reason})`).join("; ")}.`);

  placed.sort((a, b) => a.at - b.at);
  const W = Math.round(info.video.width / 2) * 2;
  const H = Math.round(info.video.height / 2) * 2;
  const fps = Math.min(60, info.video.fps || 30);
  // Each cutaway: its window, filling the frame (cropped to the film's shape), shifted to its moment, laid over.
  const parts = placed.map(
    (p, i) => `[${i + 1}:v]trim=start=${p.from.toFixed(3)}:duration=${p.seconds.toFixed(3)},setpts=PTS-STARTPTS+${p.at.toFixed(3)}/TB,scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=${fps.toFixed(3)},setsar=1[c${i}]`,
  );
  let last = "[base]";
  const chain = [`[0:v]fps=${fps.toFixed(3)},setsar=1[base]`];
  placed.forEach((p, i) => {
    const out = i === placed.length - 1 ? "[v]" : `[o${i}]`;
    chain.push(`${last}[c${i}]overlay=0:0:eof_action=pass:enable='between(t,${p.at.toFixed(3)},${(p.at + p.seconds).toFixed(3)})'${out}`);
    last = out;
  });
  const name = (o.output_name ?? `${basename(o.video).replace(/\.\w+$/, "")}-broll`).replace(/[^\w.-]+/g, "_").replace(/(\.mp4)?$/, ".mp4");
  const output = join(dirname(o.video), name);
  step(`laying ${placed.length} cutaway(s)`);
  await ffmpeg(
    [
      "-i", o.video, ...placed.flatMap((p) => ["-i", p.clip]),
      "-filter_complex", [...parts, ...chain].join(";"), "-map", "[v]", "-map", "0:a?",
      "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", output,
    ],
    { signal: o.signal, duration: info.duration, onProgress: (f) => step(`rendering ${Math.round(f * 100)}%`) },
  );
  const r2 = (x: number) => Number(x.toFixed(2));
  return {
    output,
    placed: placed.map((p) => ({ clip: p.clip, at: r2(p.at), seconds: r2(p.seconds), ...(p.matched ? { matched: p.matched } : {}) })),
    not_placed: notPlaced,
    covered_seconds: r2(covered),
    covered_share: r2(covered / info.duration),
  };
}
