// flow_qc: the delivery checks from the flow-delivery skill, run in one go, with a verdict a person can act on.
// FAIL = fix before delivering. WARN = look at it and decide (and tell the user). PASS = nothing to do.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { timelineOf } from "../assemble.js";
import { detectBlack, detectFreezes, detectSilences, ffmpeg, fmt, measureLoudness, probeMedia, type Loudness, type MediaInfo, type Span } from "./media.js";
import { platform, type Platform } from "./platforms.js";

export type Verdict = "PASS" | "WARN" | "FAIL";
export interface Check {
  id: string;
  status: Verdict;
  message: string;
  fix?: string;
}

export interface QcOptions {
  video: string;
  platform?: string;
  /** Loudness target when no platform is given. Default -14 LUFS. */
  target_lufs?: number;
  /** Seconds where clips meet; read from flow_assemble's <film>.timeline.json when not given. */
  joins?: number[];
  /** Make the contact sheets (one frame a second; the second tints the platform's covered strips). Default true. */
  sheets?: boolean;
  signal?: AbortSignal;
  onStep?: (message: string) => void;
}

export interface QcReport {
  verdict: Verdict;
  file: string;
  platform?: string;
  summary: string;
  checks: Check[];
  measurements: {
    duration: number;
    size_mb: number;
    video?: MediaInfo["video"];
    audio?: MediaInfo["audio"];
    faststart?: boolean;
    loudness?: Loudness;
    black: Span[];
    freezes: Span[];
    silences: Span[];
    joins: number[];
  };
  contact_sheet?: string;
  safe_zone_sheet?: string;
  /** What only a person can judge, with where to look. Not part of the verdict. */
  review: string[];
}

const worst = (checks: Check[]): Verdict => (checks.some((c) => c.status === "FAIL") ? "FAIL" : checks.some((c) => c.status === "WARN") ? "WARN" : "PASS");
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const ratio = (w: number, h: number) => `${w / gcd(w, h)}:${h / gcd(w, h)}`;

function readJoins(video: string): { joins: number[]; endHold: number } {
  try {
    const t = JSON.parse(readFileSync(timelineOf(video), "utf8")) as { joins?: number[]; end_hold?: number };
    return { joins: (t.joins ?? []).filter((n) => Number.isFinite(n)), endHold: t.end_hold ?? 0 };
  } catch {
    return { joins: [], endHold: 0 };
  }
}

export async function qc(o: QcOptions): Promise<QcReport> {
  const step = o.onStep ?? (() => {});
  const p: Platform | undefined = o.platform ? platform(o.platform) : undefined;
  const target = p?.lufs ?? o.target_lufs ?? -14;
  const ceiling = p?.truePeak ?? -1;

  step("reading the file");
  const info = await probeMedia(o.video, o.signal);
  const checks: Check[] = [];
  const review: string[] = [];
  const add = (c: Check) => checks.push(c);
  const fixHint = p ? `flow_deliver with platforms ["${p.id}"]` : "flow_deliver";

  // ---- format ----
  if (!info.video) add({ id: "video", status: "FAIL", message: "There is no picture in this file." });
  else {
    const { codec, width, height, fps, pixFmt } = info.video;
    const codecOk = codec === "h264" && (!pixFmt || pixFmt === "yuv420p");
    add({
      id: "codec",
      status: codecOk ? "PASS" : "WARN",
      message: codecOk
        ? "H.264, yuv420p: plays everywhere."
        : pixFmt === "yuvj420p"
          ? `${codec} yuvj420p (full-range colour, common from phones and stills): many players show it washed out or crushed.`
          : `${codec}${pixFmt ? ` ${pixFmt}` : ""}: some apps and phones re-encode or refuse this.`,
      ...(codecOk ? {} : { fix: `${fixHint} re-encodes to H.264 yuv420p.` }),
    });
    if (p) {
      const exact = width === p.width && height === p.height;
      const sameShape = Math.abs(width / height - p.width / p.height) < 0.01;
      add({
        id: "frame",
        status: exact ? "PASS" : sameShape ? "WARN" : "FAIL",
        message: exact
          ? `${width}x${height}, ${p.label}'s frame.`
          : sameShape
            ? `${width}x${height} has ${p.label}'s shape but not its ${p.width}x${p.height} size.`
            : `${width}x${height} (${ratio(width, height)}) is not ${p.label}'s ${p.width}x${p.height} (${ratio(p.width, p.height)}): the app will crop or letterbox it.`,
        ...(exact ? {} : { fix: `${fixHint} reframes it (fit crop, pad or blur).` }),
      });
    }
    if (fps < 23 || fps > 61) add({ id: "fps", status: "WARN", message: `${fps.toFixed(2)} frames a second is unusual for social video (24-60 expected).` });
  }
  if (!info.audio) add({ id: "audio", status: "FAIL", message: "There is no sound track. Apps show a muted icon and many reject silent ads.", fix: "flow_assemble with music, or keep the clips' sound." });
  else if (info.audio.sampleRate !== 48000) add({ id: "audio_rate", status: "WARN", message: `Sound at ${info.audio.sampleRate} Hz; 48000 Hz is the video standard.`, fix: `${fixHint} resamples it.` });
  else add({ id: "audio", status: "PASS", message: `Sound: ${info.audio.codec}, 48 kHz, ${info.audio.channels === 1 ? "mono" : info.audio.channels === 2 ? "stereo" : `${info.audio.channels} channels`}.` });

  if (info.faststart === false) add({ id: "faststart", status: "WARN", message: "The MP4 index is at the end of the file, so web playback waits for the whole download.", fix: `${fixHint}, or ffmpeg -i in.mp4 -c copy -movflags +faststart out.mp4.` });
  else if (info.faststart) add({ id: "faststart", status: "PASS", message: "Faststart: playback can begin before the download ends." });

  if (p) {
    add(
      info.duration > p.maxSeconds
        ? { id: "length", status: "FAIL", message: `${fmt(info.duration)} is longer than ${p.label}'s ${fmt(p.maxSeconds)}${p.thirdParty?.some((t) => t.startsWith("maxSeconds")) ? " (a third-party figure; check the app)" : ""}.`, fix: `Cut it down, or ${fixHint} with trim_to_limit: true.` }
        : { id: "length", status: "PASS", message: `${fmt(info.duration)}, within ${p.label}'s ${fmt(p.maxSeconds)}.` },
    );
    if (p.maxBytes) {
      add(
        info.size > p.maxBytes
          ? { id: "size", status: "FAIL", message: `${(info.size / 1e6).toFixed(1)} MB is over ${p.label}'s ${(p.maxBytes / 1e6).toFixed(0)} MB.`, fix: `${fixHint} fits the bitrate to the size limit.` }
          : { id: "size", status: "PASS", message: `${(info.size / 1e6).toFixed(1)} MB, under ${p.label}'s ${(p.maxBytes / 1e6).toFixed(0)} MB.` },
      );
    }
  }

  // ---- sound ----
  let loudness: Loudness | undefined;
  let silences: Span[] = [];
  if (info.audio) {
    step("measuring loudness");
    loudness = await measureLoudness(o.video, { signal: o.signal });
    if (!loudness || !Number.isFinite(loudness.integrated)) add({ id: "loudness", status: "FAIL", message: "The sound track is silent or too quiet to measure." });
    else {
      const off = loudness.integrated - target;
      add({
        id: "loudness",
        status: Math.abs(off) <= 1 ? "PASS" : Math.abs(off) <= 2 ? "WARN" : "FAIL",
        message: `${loudness.integrated.toFixed(1)} LUFS against a ${target} target (${off > 0 ? "+" : ""}${off.toFixed(1)} LU); range ${Number.isFinite(loudness.range) ? loudness.range.toFixed(1) : "?"} LU.`,
        ...(Math.abs(off) <= 1 ? {} : { fix: `flow_assemble with loudness: ${target}, or ${fixHint}.` }),
      });
      if (Number.isFinite(loudness.truePeak)) {
        add({
          id: "true_peak",
          status: loudness.truePeak <= ceiling ? "PASS" : "FAIL",
          message: `True peak ${loudness.truePeak.toFixed(1)} dBTP (ceiling ${ceiling}).`,
          ...(loudness.truePeak <= ceiling ? {} : { fix: `${fixHint} limits the peaks.` }),
        });
      }
    }
    step("looking for silences");
    silences = await detectSilences(o.video, 2, { signal: o.signal });
    const long = silences.filter((s) => Math.min(s.end, info.duration) - s.start >= 2);
    add(
      long.length
        ? { id: "silence", status: "WARN", message: `Silence over 2 s at ${long.map((s) => `${fmt(s.start)}-${fmt(Math.min(s.end, info.duration))}`).join(", ")}. Fine if intended (a pause, a fade-out).`, fix: "flow_autocut removes dead air from talking takes." }
        : { id: "silence", status: "PASS", message: "No silence over 2 s." },
    );
  }

  // ---- picture ----
  let black: Span[] = [];
  let freezes: Span[] = [];
  const { joins: fromTimeline, endHold } = o.joins ? { joins: o.joins, endHold: 0 } : readJoins(o.video);
  if (info.video) {
    step("looking for black frames");
    black = await detectBlack(o.video, { signal: o.signal });
    const atEnd = black.filter((b) => b.end >= info.duration - 0.1);
    const atStart = black.filter((b) => b.start <= 0.05 && b.end < info.duration - 0.1);
    const middle = black.filter((b) => !atEnd.includes(b) && !atStart.includes(b));
    const flashes = middle.filter((b) => b.end - b.start < 0.15);
    if (flashes.length) add({ id: "black_flash", status: "FAIL", message: `A black flash (a frame or two) at ${flashes.map((b) => fmt(b.start)).join(", ")}: a bad edit point.`, fix: "Adjust that clip's trims in flow_assemble." });
    if (middle.length > flashes.length) add({ id: "black", status: "WARN", message: `Black at ${middle.filter((b) => !flashes.includes(b)).map((b) => `${fmt(b.start)}-${fmt(b.end)}`).join(", ")}. Fine for an intended fade.` });
    if (atEnd.length) add({ id: "black_tail", status: "WARN", message: `The film ends on ${(info.duration - atEnd[0].start).toFixed(2)} s of black. Fine for a fade-out; otherwise trim it.`, fix: "flow_assemble trims or end_hold instead of black." });
    if (atStart.length) add({ id: "black_head", status: "WARN", message: `It opens on ${atStart[0].end.toFixed(2)} s of black: the first frame is what people see while scrolling.` });
    if (!black.length) add({ id: "black", status: "PASS", message: "No black frames." });

    step("looking for frozen frames");
    freezes = (await detectFreezes(o.video, { signal: o.signal })).map((f) => ({ start: f.start, end: Math.min(f.end, info.duration) }));
    // A deliberate hold at the end (end_hold, a frozen last frame) is not a fault.
    const holdStart = endHold > 0 ? info.duration - endHold - 0.1 : Infinity;
    // Black is also "frozen"; it is reported once, as black.
    const insideBlack = (f: Span) => black.some((b) => f.start >= b.start - 0.05 && f.end <= b.end + 0.05);
    const real = freezes.filter((f) => f.start < holdStart && !insideBlack(f));
    // At a join every repeated frame counts: that is the hitch. Elsewhere a slow pan or a very clean shot repeats a
    // frame now and then (whole-pixel moves), so back-to-back micro-freezes are joined and only a stretch of a quarter
    // second or more is worth a look.
    // flow_assemble writes joins to 3 decimals (55/24 s -> 2.292) while ffmpeg reports the freeze ending at 2.291667,
    // so a freeze that ends exactly on a join fell just outside a strict "inside" test and passed as a mere WARN.
    const SLACK = 0.05;
    const hitches = real.filter((f) => fromTimeline.some((j) => Math.abs(f.start - j) < 0.2 || (j > f.start - SLACK && j < f.end + SLACK)));
    const merged: Span[] = [];
    for (const f of real.filter((x) => !hitches.includes(x)).sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && f.start - last.end <= 0.05) last.end = Math.max(last.end, f.end);
      else merged.push({ ...f });
    }
    const others = merged.filter((f) => f.end - f.start >= 0.25);
    if (hitches.length) add({ id: "hitch", status: "FAIL", message: `The picture freezes at a join at ${hitches.map((f) => `${fmt(f.start)} (${(f.end - f.start).toFixed(2)} s)`).join(", ")}: the hitch viewers notice.`, fix: "Re-run flow_assemble (it trims each clip's sound to its picture), or trim that clip a frame earlier." });
    if (others.length) add({ id: "freeze", status: "WARN", message: `Frozen picture at ${others.map((f) => `${fmt(f.start)} (${(f.end - f.start).toFixed(2)} s)`).join(", ")}. Fine for a deliberate still; ${fromTimeline.length ? "not at a join" : "no timeline, so joins are unknown"}.` });
    if (!hitches.length && !others.length) add({ id: "freeze", status: "PASS", message: fromTimeline.length ? `No frozen frames (${fromTimeline.length} join(s) checked).` : "No frozen frames." });
  }

  // ---- sheets ----
  let contact: string | undefined;
  let safeSheet: string | undefined;
  if (info.video && o.sheets !== false) {
    step("making contact sheets");
    const stem = join(dirname(o.video), basename(o.video).replace(/\.\w+$/, ""));
    const n = Math.max(1, Math.min(24, Math.ceil(info.duration)));
    const every = info.duration / n;
    const vertical = info.video.height > info.video.width;
    const cell = vertical ? "scale=240:-2" : "scale=360:-2";
    const cols = vertical ? 8 : 6;
    const rows = Math.ceil(n / cols);
    contact = `${stem}-contact.png`;
    await ffmpeg(["-v", "error", "-i", o.video, "-vf", `fps=1/${every.toFixed(4)},${cell},tile=${cols}x${rows}:padding=4:color=white`, "-frames:v", "1", contact], { signal: o.signal });
    if (p) {
      const s = p.safe;
      const tint = [
        s.top && `drawbox=x=0:y=0:w=iw:h=ih*${s.top}:color=red@0.38:t=fill`,
        s.bottom && `drawbox=x=0:y=ih*${1 - s.bottom}:w=iw:h=ih*${s.bottom}:color=red@0.38:t=fill`,
        s.left && `drawbox=x=0:y=0:w=iw*${s.left}:h=ih:color=red@0.38:t=fill`,
        s.right && `drawbox=x=iw*${1 - s.right}:y=0:w=iw*${s.right}:h=ih:color=red@0.38:t=fill`,
      ].filter(Boolean).join(",");
      safeSheet = `${stem}-safe-${p.id}.png`;
      await ffmpeg(["-v", "error", "-i", o.video, "-vf", `fps=1/${every.toFixed(4)},scale=${p.width}:${p.height}:force_original_aspect_ratio=decrease,pad=${p.width}:${p.height}:(ow-iw)/2:(oh-ih)/2,${tint},${cell},tile=${cols}x${rows}:padding=4:color=white`, "-frames:v", "1", safeSheet], { signal: o.signal });
      review.push(
        `Safe zones: in ${basename(safeSheet)} no caption, face or product may sit in a red strip (${p.label} covers top ${Math.round(s.top * 100)}%, bottom ${Math.round(s.bottom * 100)}%${s.right ? `, right ${Math.round(s.right * 100)}%` : ""}). If one does: flow_captions with platform "${p.id}" (or flow_deliver with captions), which keeps them clear.`,
      );
    }
  }

  const verdict = worst(checks);
  const fails = checks.filter((c) => c.status === "FAIL").length;
  const warns = checks.filter((c) => c.status === "WARN").length;
  return {
    verdict,
    file: o.video,
    ...(p ? { platform: p.id } : {}),
    summary: `${verdict}: ${fails} to fix, ${warns} to look at, ${checks.length - fails - warns} fine${p ? ` for ${p.label}` : ""}.`,
    checks,
    measurements: {
      duration: Number(info.duration.toFixed(3)),
      size_mb: Number((info.size / 1e6).toFixed(2)),
      video: info.video,
      audio: info.audio,
      faststart: info.faststart,
      loudness,
      black,
      freezes,
      silences: silences.map((s) => ({ start: s.start, end: Math.min(s.end, info.duration) })),
      joins: fromTimeline,
    },
    ...(contact && existsSync(contact) ? { contact_sheet: contact } : {}),
    ...(safeSheet && existsSync(safeSheet) ? { safe_zone_sheet: safeSheet } : {}),
    review: [
      ...review,
      ...(info.video ? ["Motion: step through every move at 8 frames a second for morphs (hands, products, faces mid-turn)."] : []),
      ...(info.audio ? ["Words: captions match the audio (names, numbers); no caption over a face."] : []),
    ],
  };
}
