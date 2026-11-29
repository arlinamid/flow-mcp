// flow_grade: colour for flow-mcp films. Three layers, in the order a colourist works:
//   1. correct  - stretch flattened levels and take out a colour cast (gray-world, partial, so a sunset stays warm);
//   2. match    - map a clip's levels, colour balance and saturation onto a reference clip or still, so takes from
//                 separate generations cut together (Flow redraws colour a little differently every time);
//   3. look     - a creative grade, blended in by `strength`.
// Everything is measured first (signalstats on frames sampled across the clip) and the numbers are in the report, so
// a change can be explained and repeated. The picture is re-encoded once; the sound is copied untouched.

import { basename, dirname, join } from "node:path";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { ffmpeg, probeMedia } from "./media.js";

export const LOOKS = {
  none: { label: "No look, correction or match only", filter: "" },
  warm: { label: "Warm: golden skin, soft blues", filter: "colorbalance=rs=0.03:bs=-0.04:rm=0.04:bm=-0.04:rh=0.03:bh=-0.03,eq=saturation=1.04" },
  cool: { label: "Cool: clean blues, crisp whites", filter: "colorbalance=rs=-0.03:bs=0.04:rm=-0.03:bm=0.04:rh=-0.02:bh=0.03" },
  teal_orange: { label: "Teal and orange: the blockbuster split", filter: "colorbalance=rs=-0.06:gs=0.01:bs=0.07:rh=0.07:gh=0.01:bh=-0.07,eq=saturation=1.08" },
  film: { label: "Film: lifted blacks, rolled-off highlights, muted colour", filter: "curves=all='0/0.04 0.25/0.235 0.5/0.5 0.75/0.765 1/0.96',eq=saturation=0.92,colorbalance=rm=0.02:bm=-0.02" },
  punchy: { label: "Punchy: more contrast and colour, for social", filter: "eq=contrast=1.1:saturation=1.15" },
  bleach_bypass: { label: "Bleach bypass: hard contrast, little colour", filter: "eq=contrast=1.18:saturation=0.55" },
  mono: { label: "Black and white", filter: "hue=s=0,eq=contrast=1.06" },
  vintage: { label: "Vintage: faded print colours", filter: "curves=preset=vintage,eq=saturation=0.85" },
  night: { label: "Night: cool shadows, darker", filter: "colorbalance=bs=0.06:bm=0.04,eq=brightness=-0.03:saturation=0.85" },
} as const;
export type Look = keyof typeof LOOKS;
export const LOOK_IDS = Object.keys(LOOKS) as [Look, ...Look[]];

export interface ToneStats {
  /** Average luma, 10th and 90th percentile luma (8-bit code values, 16-235 is video range). */
  y: number;
  low: number;
  high: number;
  /** Average chroma: 128 = neutral; U above 128 leans blue, V above 128 leans red. */
  u: number;
  v: number;
  saturation: number;
  frames: number;
}

export interface GradeOptions {
  video: string;
  look?: Look;
  /** How much of the look to apply, 0-1. Default 0.7. */
  strength?: number;
  /** Fix flattened levels and colour casts first. Default true (false when match_to is given). */
  auto_correct?: boolean;
  /** A clip or still whose levels and colour this clip should match. */
  match_to?: string;
  output_name?: string;
  output_dir?: string;
  signal?: AbortSignal;
  onStep?: (message: string) => void;
}

/** Tone statistics from frames sampled across the clip (about 2 a second, at most 120). */
export async function toneStats(file: string, signal?: AbortSignal): Promise<ToneStats> {
  const info = await probeMedia(file, signal);
  const still = !info.video || /\.(jpe?g|png|webp)$/i.test(file) || info.duration < 0.2;
  const rate = still ? "" : `fps=${Math.min(2, 120 / Math.max(1, info.duration)).toFixed(4)},`;
  const { stderr } = await ffmpeg(["-v", "info", "-i", file, "-an", "-vf", `${rate}scale=480:-2:out_range=tv,format=yuv420p,signalstats,metadata=mode=print`, "-f", "null", "-"], { signal });
  const pick = (key: string) => [...stderr.matchAll(new RegExp(`lavfi\\.signalstats\\.${key}=([\\d.]+)`, "g"))].map((m) => Number(m[1]));
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const y = pick("YAVG");
  if (!y.length) throw new Error(`Could not measure the picture of "${basename(file)}".`);
  return {
    y: avg(y),
    low: avg(pick("YLOW")),
    high: avg(pick("YHIGH")),
    u: avg(pick("UAVG")),
    v: avg(pick("VAVG")),
    saturation: avg(pick("SATAVG")),
    frames: y.length,
  };
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const r2 = (x: number) => Number(x.toFixed(2));
const round = (s: ToneStats): ToneStats => ({ y: r2(s.y), low: r2(s.low), high: r2(s.high), u: r2(s.u), v: r2(s.v), saturation: r2(s.saturation), frames: s.frames });

/** A per-pixel lut for luma and chroma that takes `from` to `to` (levels, balance, saturation). */
function toneMap(from: ToneStats, to: { low: number; high: number; u: number; v: number; saturation: number }, strength = 1): { filter: string; changes: string[] } {
  const changes: string[] = [];
  const spanFrom = Math.max(20, from.high - from.low);
  const gain = clamp(1 + ((to.high - to.low) / spanFrom - 1) * strength, 0.75, 1.6);
  // Anchored on the middle of the range, so a capped stretch keeps the picture's overall brightness. Anchored on the
  // dark end, a flat clip's highlights came out darker after "correction" (77-175 became 20-152).
  const midFrom = (from.low + from.high) / 2;
  const midTo = midFrom + ((to.low + to.high) / 2 - midFrom) * strength;
  const satK = from.saturation > 1 ? clamp(1 + (to.saturation / from.saturation - 1) * strength, 0.6, 1.5) : 1;
  const du = clamp((to.u - from.u) * strength, -16, 16);
  const dv = clamp((to.v - from.v) * strength, -16, 16);
  const lowTo = midTo - (spanFrom * gain) / 2;
  if (Math.abs(gain - 1) > 0.02 || Math.abs(midTo - midFrom) > 1.5) changes.push(`levels ${from.low.toFixed(0)}-${from.high.toFixed(0)} -> ${lowTo.toFixed(0)}-${(lowTo + spanFrom * gain).toFixed(0)}`);
  if (Math.abs(du) > 1 || Math.abs(dv) > 1) changes.push(`colour balance U ${du > 0 ? "+" : ""}${du.toFixed(1)}, V ${dv > 0 ? "+" : ""}${dv.toFixed(1)}`);
  if (Math.abs(satK - 1) > 0.03) changes.push(`saturation x${satK.toFixed(2)}`);
  if (!changes.length) return { filter: "", changes };
  const y = `clip((val-${midFrom.toFixed(3)})*${gain.toFixed(4)}+${midTo.toFixed(3)},16,235)`;
  const u = `clip(128+(val-${from.u.toFixed(3)})*${satK.toFixed(4)}+${(from.u - 128 + du).toFixed(3)},16,240)`;
  const v = `clip(128+(val-${from.v.toFixed(3)})*${satK.toFixed(4)}+${(from.v - 128 + dv).toFixed(3)},16,240)`;
  return { filter: `lutyuv=y='${y}':u='${u}':v='${v}'`, changes };
}

export async function grade(o: GradeOptions): Promise<{
  output: string;
  look: Look;
  strength: number;
  applied: string[];
  before: ToneStats;
  after: ToneStats;
  reference?: ToneStats;
}> {
  const step = o.onStep ?? (() => {});
  const info = await probeMedia(o.video, o.signal);
  if (!info.video) throw new Error(`"${basename(o.video)}" has no picture to grade.`);
  const look: Look = o.look ?? "none";
  if (!(look in LOOKS)) throw new Error(`Unknown look "${look}". Looks: ${LOOK_IDS.join(", ")}.`);
  const strength = clamp(o.strength ?? 0.7, 0, 1);

  step("measuring the picture");
  const before = await toneStats(o.video, o.signal);
  const applied: string[] = [];
  const chain: string[] = [];
  let reference: ToneStats | undefined;

  if (o.match_to) {
    step("measuring the reference");
    reference = await toneStats(o.match_to, o.signal);
    const m = toneMap(before, reference);
    if (m.filter) chain.push(m.filter);
    applied.push(m.changes.length ? `match to ${basename(o.match_to)}: ${m.changes.join(", ")}` : `match to ${basename(o.match_to)}: already matches`);
  } else if (o.auto_correct !== false) {
    // Partial gray-world: a cast is pulled two thirds of the way to neutral, levels open to about 20-230.
    const target = {
      low: before.low > 28 ? 20 : before.low,
      high: before.high < 220 ? 230 : before.high,
      u: 128 + (before.u - 128) * 0.35,
      v: 128 + (before.v - 128) * 0.35,
      saturation: before.saturation,
    };
    const m = toneMap(before, target);
    if (m.filter) chain.push(m.filter);
    applied.push(m.changes.length ? `correction: ${m.changes.join(", ")}` : "correction: nothing needed");
  }

  const lookFilter = LOOKS[look].filter;
  const base = chain.length ? chain.join(",") : "null";
  let graph: string;
  if (lookFilter && strength > 0) {
    applied.push(`look: ${LOOKS[look].label}, ${Math.round(strength * 100)}%`);
    // The look blended over the corrected picture by `strength`, plane by plane.
    graph = `[0:v]scale=out_range=tv,${base},format=yuv420p,split=2[c][l];[l]${lookFilter},format=yuv420p[g];[c][g]blend=all_expr='A+(B-A)*${strength.toFixed(3)}',format=yuv420p[v]`;
  } else {
    graph = `[0:v]scale=out_range=tv,${base},format=yuv420p[v]`;
  }

  const dir = o.output_dir ?? dirname(o.video);
  const name = (o.output_name ?? `${basename(o.video).replace(/\.\w+$/, "")}-graded`).replace(/[^\w.-]+/g, "_").replace(/(\.mp4)?$/, ".mp4");
  const output = join(dir, name);
  if (output === o.video) throw new Error("output_name would overwrite the source; choose another name.");
  const staging = mkdtempSync(join(dir, ".flow-grade-"));
  const rendered = join(staging, "render.mp4");
  try {
    step("rendering");
    await ffmpeg(
      [
        "-i", o.video, "-filter_complex", graph, "-map", "[v]", "-map", "0:a?",
        "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
        "-c:a", "copy", "-movflags", "+faststart", rendered,
      ],
      { signal: o.signal, duration: info.duration, onProgress: (f) => step(`rendering ${Math.round(f * 100)}%`) },
    );
    step("measuring the result");
    const after = await toneStats(rendered, o.signal);
    renameSync(rendered, output);
    return { output, look, strength, applied, before: round(before), after: round(after), ...(reference ? { reference: round(reference) } : {}) };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
