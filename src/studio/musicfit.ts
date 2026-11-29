// flow_music_fit: a music track made to fit a film's length on the music's own grid - tempo and bar lines found in
// the audio, then cut or looped at bar lines (with a one-beat crossfade at each loop) and ended with a fade that
// starts on a beat, or with a short release on a bar line. Pure analysis in Node over decoded samples; no Python.

import { basename, dirname, join } from "node:path";
import { decodeMono, ffmpeg, probeMedia } from "./media.js";

const SR = 11025;
const HOP = 256;
const FRAME_RATE = SR / HOP; // onset frames per second (about 43)
const WINDOW = 1024;
// A frame's energy rises as soon as a hit enters its 1024-sample window, so onsets read about 81 ms early (a full
// window less half a hop). Measured: the downbeat of a 120 BPM test track came out at 1.899 s instead of 2.0 s.
const LATENCY = (WINDOW - HOP / 2) / SR;

export interface Grid {
  bpm: number;
  /** 0-1: how clearly the track has a steady beat. Below about 0.25 the grid is a guess. */
  confidence: number;
  beat: number;
  bar: number;
  /** First downbeat, seconds. */
  offset: number;
}

/** Tempo, beat phase and downbeats from an onset-strength envelope (spectral-energy rise per 23 ms frame). */
export function findGrid(samples: Float32Array): Grid {
  const frames = Math.floor((samples.length - WINDOW) / HOP);
  if (frames < FRAME_RATE * 6) throw new Error("The track is too short to find its beat (needs at least 6 s).");
  // Energy per frame in two bands (whole signal and a crude high-pass) - the high band catches hats and snares.
  const onset = new Float32Array(frames);
  // The low band on its own too: beat phase and downbeats follow the kick. Hi-hats on the off-beats (most pop and
  // dance music) pulled a combined envelope a quarter-beat off in testing.
  const lowOnset = new Float32Array(frames);
  let prevLow = 0;
  let prevHigh = 0;
  for (let f = 0; f < frames; f++) {
    let low = 0;
    let high = 0;
    const base = f * HOP;
    for (let i = 1; i < WINDOW; i++) {
      const s = samples[base + i];
      low += s * s;
      const d = s - samples[base + i - 1];
      high += d * d;
    }
    low = Math.log1p(low * 100);
    high = Math.log1p(high * 100);
    lowOnset[f] = Math.max(0, low - prevLow);
    onset[f] = lowOnset[f] + Math.max(0, high - prevHigh);
    prevLow = low;
    prevHigh = high;
  }
  // Remove the slow trend so the autocorrelation sees pulses, not loudness.
  const mean = onset.reduce((a, b) => a + b, 0) / frames;
  for (let f = 0; f < frames; f++) onset[f] -= mean;

  // Autocorrelation over 60-180 BPM, weighted towards 120 (log-normal prior), the usual tempo tracker trick against
  // picking half or double time.
  const minLag = Math.floor((60 / 180) * FRAME_RATE);
  const maxLag = Math.ceil((60 / 60) * FRAME_RATE);
  let best = { lag: 0, score: -Infinity, raw: 0 };
  const ac0 = onset.reduce((a, b) => a + b * b, 0) || 1;
  const scores: number[] = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let f = lag; f < frames; f++) sum += onset[f] * onset[f - lag];
    const raw = sum / ac0;
    const bpm = (60 * FRAME_RATE) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    scores.push(raw);
    if (raw * prior > best.score) best = { lag, score: raw * prior, raw };
  }
  // Refine the lag to a fraction of a frame by a parabola through its neighbours.
  const i = best.lag - minLag;
  const y0 = scores[i - 1] ?? scores[i];
  const y2 = scores[i + 1] ?? scores[i];
  const denom = y0 - 2 * scores[i] + y2;
  const lag = best.lag + (denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0);
  const beatFrames = lag;
  const beat = beatFrames / FRAME_RATE;

  // Beat phase: the offset whose pulse train collects the most low-band onset energy (the kick), falling back to the
  // whole envelope for music with no low end.
  const lowTotal = lowOnset.reduce((a, b) => a + b, 0);
  const phaseEnv = lowTotal > 0.15 * onset.reduce((a, b) => a + Math.max(0, b + mean), 0) ? lowOnset : onset;
  let phase = 0;
  let phaseScore = -Infinity;
  for (let p = 0; p < Math.ceil(beatFrames); p++) {
    let s = 0;
    for (let t = p; t < frames; t += beatFrames) s += phaseEnv[Math.round(t)] ?? 0;
    if (s > phaseScore) {
      phaseScore = s;
      phase = p;
    }
  }
  // Downbeat: which of four beats is strongest across the track.
  let down = 0;
  let downScore = -Infinity;
  for (let b = 0; b < 4; b++) {
    let s = 0;
    for (let t = phase + b * beatFrames; t < frames; t += 4 * beatFrames) s += phaseEnv[Math.round(t)] ?? 0;
    if (s > downScore) {
      downScore = s;
      down = b;
    }
  }
  const sorted = scores.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const confidence = Math.max(0, Math.min(1, (best.raw - median) / (Math.max(...scores) - median + 1e-9) * Math.min(1, best.raw * 4)));
  return {
    bpm: Number(((60 * FRAME_RATE) / lag).toFixed(2)),
    confidence: Number(confidence.toFixed(2)),
    beat: Number(beat.toFixed(4)),
    bar: Number((beat * 4).toFixed(4)),
    offset: Number(((((phase + down * beatFrames) / FRAME_RATE + LATENCY) % (beat * 4)) || 0).toFixed(3)),
  };
}

export interface MusicFitOptions {
  music: string;
  /** Target length in seconds, or take it from `video`. */
  seconds?: number;
  video?: string;
  /** fade: fade out (starting on a beat) to end exactly at the target; bar: stop on the last bar line with a short release. Default fade. */
  ending?: "fade" | "bar";
  fade_seconds?: number;
  /** Where a loop may start when the track is too short, seconds (snapped to a bar line). Default: about a quarter in. */
  loop_from?: number;
  output_name?: string;
  output_dir?: string;
  signal?: AbortSignal;
  onStep?: (message: string) => void;
}

export async function musicFit(o: MusicFitOptions): Promise<{
  output: string;
  seconds: number;
  grid: Grid;
  loops: number;
  plan: string[];
}> {
  const step = o.onStep ?? (() => {});
  const info = await probeMedia(o.music, o.signal);
  if (!info.audio) throw new Error(`"${basename(o.music)}" has no sound.`);
  const target = o.seconds ?? (o.video ? (await probeMedia(o.video, o.signal)).duration : undefined);
  if (!target || target < 1) throw new Error("Give seconds, or a video to take the length from.");
  step("finding the beat");
  const grid = findGrid(await decodeMono(o.music, SR, { signal: o.signal }));
  const steady = grid.confidence >= 0.25;
  const barAt = (k: number) => grid.offset + k * grid.bar;
  const lastBarBefore = (t: number) => Math.max(0, Math.floor((t - grid.offset) / grid.bar));
  const plan: string[] = [];
  const ending = o.ending ?? "fade";
  const fade = Math.max(0.5, Math.min(8, o.fade_seconds ?? 2.5));

  // 1. The material: the track as is, or looped at bar lines until it is long enough.
  const segments: { from: number; to: number }[] = [];
  let loops = 0;
  const trackEnd = steady ? barAt(lastBarBefore(info.duration - 0.05)) : info.duration;
  if (info.duration >= target + 0.05) {
    segments.push({ from: 0, to: info.duration });
  } else {
    const loopFrom = steady ? barAt(Math.max(1, Math.round(((o.loop_from ?? info.duration / 4) - grid.offset) / grid.bar))) : (o.loop_from ?? info.duration / 4);
    if (trackEnd - loopFrom < 2) throw new Error("The track is too short to loop cleanly.");
    segments.push({ from: 0, to: trackEnd });
    let total = trackEnd;
    const xf = steady ? grid.beat : 0.5;
    while (total < target + fade + 1) {
      segments.push({ from: loopFrom, to: trackEnd });
      total += trackEnd - loopFrom - xf;
      loops++;
      if (loops > 40) throw new Error("Looping this track to that length would take more than 40 repeats.");
    }
    plan.push(`looped ${loops} time(s) from ${loopFrom.toFixed(2)} s to ${trackEnd.toFixed(2)} s${steady ? ` (bar lines, ${xf.toFixed(2)} s crossfade = one beat)` : " (no steady beat found: plain crossfades)"}`);
  }

  // 2. The ending, on the music's grid.
  let endFilter: string;
  if (ending === "bar" && steady) {
    // The last bar line that fits, with a 0.3 s release; silence after it to the target.
    const loopedLength = segments.reduce((s, x, i) => s + (x.to - x.from) - (i ? grid.beat : 0), 0);
    const end = barAt(lastBarBefore(Math.min(target, loopedLength) - 0.05));
    endFilter = `atrim=end=${end.toFixed(3)},afade=t=out:st=${Math.max(0, end - 0.3).toFixed(3)}:d=0.3,apad=whole_dur=${target.toFixed(3)}`;
    plan.push(`ends on the bar line at ${end.toFixed(2)} s with a 0.3 s release${target - end > 0.05 ? `, then ${(target - end).toFixed(2)} s of silence` : ""}`);
  } else {
    // A fade that starts on a beat and lands exactly on the target.
    const ideal = target - fade;
    const start = steady ? grid.offset + Math.round((ideal - grid.offset) / grid.beat) * grid.beat : ideal;
    const st = Math.max(0, Math.min(target - 0.5, start));
    endFilter = `atrim=end=${target.toFixed(3)},afade=t=out:st=${st.toFixed(3)}:d=${(target - st).toFixed(3)}`;
    plan.push(`fades out from ${st.toFixed(2)} s${steady ? " (on a beat)" : ""} to end at ${target.toFixed(2)} s`);
  }

  // 3. Render.
  const parts = segments.map((s, i) => `[0:a]atrim=start=${s.from.toFixed(3)}:end=${s.to.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[s${i}]`);
  let joined = "[s0]";
  for (let i = 1; i < segments.length; i++) {
    const out = `[j${i}]`;
    parts.push(`${joined}[s${i}]acrossfade=d=${(steady ? grid.beat : 0.5).toFixed(3)}:c1=tri:c2=tri${out}`);
    joined = out;
  }
  parts.push(`${joined}${endFilter}[out]`);
  const dir = o.output_dir ?? dirname(o.video ?? o.music);
  const name = (o.output_name ?? `${basename(o.music).replace(/\.\w+$/, "")}-${Math.round(target)}s`).replace(/[^\w.-]+/g, "_").replace(/(\.m4a)?$/, ".m4a");
  const output = join(dir, name);
  step("rendering");
  await ffmpeg(["-i", o.music, "-filter_complex", parts.join(";"), "-map", "[out]", "-c:a", "aac", "-b:a", "256k", "-ar", "48000", output], { signal: o.signal, duration: target, onProgress: (f) => step(`rendering ${Math.round(f * 100)}%`) });
  if (!steady) plan.unshift(`no steady beat found (confidence ${grid.confidence}): cut by time, not on bar lines`);
  return { output, seconds: Number(target.toFixed(3)), grid, loops, plan };
}
