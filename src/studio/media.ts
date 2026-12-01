// Shared media plumbing for the studio tools: ffmpeg runs that can be cancelled and report progress, a probe that
// also reads the MP4 atom order (faststart), loudness measurement, the detectors QC needs, and a mono RMS envelope.
// Everything shells out to the ffmpeg/ffprobe the rest of flow-mcp uses (FLOW_MCP_FFMPEG / FLOW_MCP_FFPROBE).

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { basename } from "node:path";
import { FFMPEG_HINT } from "../platform.js";

export const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";
export const FFPROBE = process.env.FLOW_MCP_FFPROBE ?? "ffprobe";

export interface RunOptions {
  signal?: AbortSignal;
  /** Length of the output in seconds, to turn ffmpeg's position into a fraction for `onProgress`. */
  duration?: number;
  onProgress?: (fraction: number) => void;
  /** Collect stdout as raw bytes (for PCM decodes). */
  binary?: boolean;
}

export class AbortError extends Error {
  constructor() {
    super("Stopped.");
    this.name = "AbortError";
  }
}

/** Runs a tool; resolves with its output, rejects with the last lines of stderr. Killed when `signal` aborts. */
export function runTool(cmd: string, args: string[], o: RunOptions = {}): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new AbortError());
    const progress = Boolean(o.onProgress && o.duration && cmd === FFMPEG);
    const child = spawn(cmd, progress ? ["-progress", "pipe:2", "-nostats", ...args] : args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    let err = "";
    let lastFraction = -1;
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      const text = d.toString();
      err += text;
      // Keep memory bounded on long renders: the head (stream info) and the tail (the error) are what matter.
      if (err.length > 4_000_000) err = err.slice(0, 200_000) + "\n...\n" + err.slice(-1_000_000);
      if (progress) {
        for (const m of text.matchAll(/out_time_(?:us|ms)=(\d+)/g)) {
          const fraction = Math.min(1, Number(m[1]) / 1e6 / o.duration!);
          if (fraction - lastFraction >= 0.02) {
            lastFraction = fraction;
            o.onProgress!(fraction);
          }
        }
      }
    });
    const abort = () => child.kill("SIGKILL");
    o.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (e: NodeJS.ErrnoException) => {
      o.signal?.removeEventListener("abort", abort);
      reject(e.code === "ENOENT" ? new Error(`${basename(cmd)} is not installed or not on the PATH (${FFMPEG_HINT}).`) : e);
    });
    child.on("close", (code) => {
      o.signal?.removeEventListener("abort", abort);
      if (o.signal?.aborted) return reject(new AbortError());
      const stdout = Buffer.concat(out);
      if (code === 0) return resolve({ stdout, stderr: err });
      const tail = err.split(/\r?\n/).filter((l) => l.trim() && !/^\s*(frame|fps|stream_|bitrate|total_size|out_time|dup_|drop_|speed|progress)=/.test(l)).slice(-6).join("\n");
      reject(new Error(`${basename(cmd)} failed (exit ${code}): ${tail}`));
    });
  });
}

export const ffmpeg = (args: string[], o: RunOptions = {}) => runTool(FFMPEG, ["-hide_banner", "-y", ...args], o);

// ---- probing ---------------------------------------------------------------------------------------------------

export interface MediaInfo {
  file: string;
  duration: number;
  size: number;
  bitRate?: number;
  video?: { codec: string; width: number; height: number; fps: number; pixFmt?: string; profile?: string; duration?: number; colorPrimaries?: string };
  audio?: { codec: string; sampleRate: number; channels: number; duration?: number };
  /** MP4: true when the index (moov) comes before the media (mdat), so playback can start before the download ends. */
  faststart?: boolean;
}

const rate = (r?: string) => {
  const [a, b] = String(r ?? "0/1").split("/").map(Number);
  return b ? a / b : a || 0;
};

export async function probeMedia(file: string, signal?: AbortSignal): Promise<MediaInfo> {
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const { stdout } = await runTool(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,codec_name,profile,width,height,avg_frame_rate,r_frame_rate,pix_fmt,sample_rate,channels,duration,color_primaries:format=duration,size,bit_rate", "-of", "json", file], { signal }).catch((err: Error) => {
    throw new Error(`"${basename(file)}" could not be read as media: ${err.message.split("\n").pop()}`);
  });
  const j = JSON.parse(stdout.toString()) as { streams?: Record<string, string | number>[]; format?: Record<string, string> };
  const v = j.streams?.find((s) => s.codec_type === "video" && s.codec_name !== "mjpeg" && s.codec_name !== "png");
  const a = j.streams?.find((s) => s.codec_type === "audio");
  return {
    file,
    duration: Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0),
    size: Number(j.format?.size ?? statSync(file).size),
    bitRate: j.format?.bit_rate ? Number(j.format.bit_rate) : undefined,
    video: v
      ? {
          codec: String(v.codec_name),
          width: Number(v.width),
          height: Number(v.height),
          fps: rate(String(v.avg_frame_rate)) || rate(String(v.r_frame_rate)),
          pixFmt: v.pix_fmt ? String(v.pix_fmt) : undefined,
          profile: v.profile ? String(v.profile) : undefined,
          duration: v.duration ? Number(v.duration) : undefined,
          colorPrimaries: v.color_primaries ? String(v.color_primaries) : undefined,
        }
      : undefined,
    audio: a ? { codec: String(a.codec_name), sampleRate: Number(a.sample_rate), channels: Number(a.channels), duration: a.duration ? Number(a.duration) : undefined } : undefined,
    faststart: /\.(mp4|m4v|mov|m4a)$/i.test(file) ? atomsInOrder(file) : undefined,
  };
}

/** Walks the top-level MP4 boxes: true when moov comes before mdat. */
function atomsInOrder(file: string): boolean | undefined {
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    const head = Buffer.alloc(16);
    let pos = 0;
    for (let i = 0; i < 64 && pos + 8 <= size; i++) {
      readSync(fd, head, 0, 16, pos);
      let box = head.readUInt32BE(0);
      const type = head.toString("latin1", 4, 8);
      if (box === 1) box = Number(head.readBigUInt64BE(8));
      else if (box === 0) box = size - pos;
      if (type === "moov") return true;
      if (type === "mdat") return false;
      if (box < 8) return undefined;
      pos += box;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

// ---- measurements --------------------------------------------------------------------------------------------------

export interface Loudness {
  integrated: number;
  range: number;
  truePeak: number;
}

/** EBU R128: integrated loudness (LUFS), loudness range (LU) and true peak (dBTP). */
// Read from loudnorm's JSON report (the same R128 meter as ebur128): ebur128's own summary needs `framelog=quiet`
// to keep the log small, which ffmpeg 4.2 does not have, and without it ebur128 logs a line every 100 ms.
export async function measureLoudness(file: string, o: RunOptions = {}): Promise<Loudness | undefined> {
  const { stderr } = await ffmpeg(["-nostats", "-i", file, "-vn", "-af", "loudnorm=print_format=json", "-f", "null", "-"], o);
  const json = stderr.slice(stderr.lastIndexOf("{"), stderr.lastIndexOf("}") + 1);
  try {
    const m = JSON.parse(json) as Record<string, string>;
    const integrated = Number(m.input_i);
    if (!Number.isFinite(integrated) || integrated <= -70) return undefined;
    return { integrated, range: Number(m.input_lra), truePeak: Number(m.input_tp) };
  } catch {
    return undefined;
  }
}

export interface Span {
  start: number;
  end: number;
}

/** Runs one detecting filter over the file and returns the spans it reports. */
async function detect(file: string, filter: string, kind: "black" | "freeze" | "silence", audio: boolean, o: RunOptions): Promise<Span[]> {
  const { stderr } = await ffmpeg(["-nostats", "-i", file, ...(audio ? ["-vn", "-af", filter] : ["-an", "-vf", filter]), "-f", "null", "-"], o);
  const spans: Span[] = [];
  if (kind === "black") {
    for (const m of stderr.matchAll(/black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/g)) spans.push({ start: Number(m[1]), end: Number(m[2]) });
  } else {
    const startKey = kind === "freeze" ? "freeze_start" : "silence_start";
    const endKey = kind === "freeze" ? "freeze_end" : "silence_end";
    let open: number | undefined;
    for (const line of stderr.split(/\r?\n/)) {
      const s = line.match(new RegExp(`${startKey}:\\s*(-?[\\d.]+)`));
      const e = line.match(new RegExp(`${endKey}:\\s*(-?[\\d.]+)`));
      if (s) open = Math.max(0, Number(s[1]));
      if (e && open !== undefined) {
        spans.push({ start: open, end: Number(e[1]) });
        open = undefined;
      }
    }
    // A freeze or silence that runs to the end is reported without an end.
    if (open !== undefined) spans.push({ start: open, end: Number.POSITIVE_INFINITY });
  }
  return spans;
}

export const detectBlack = (file: string, o: RunOptions = {}) => detect(file, "blackdetect=d=0.04:pix_th=0.10", "black", false, o);
export const detectFreezes = (file: string, o: RunOptions = {}) => detect(file, "freezedetect=n=0.003:d=0.06", "freeze", false, o);
export const detectSilences = (file: string, minSeconds = 2, o: RunOptions = {}) => detect(file, `silencedetect=n=-50dB:d=${minSeconds}`, "silence", true, o);

/** Mono RMS envelope in dBFS, one value per `windowMs` (default 20 ms), decoded at 16 kHz. */
export async function rmsEnvelope(file: string, windowMs = 20, o: RunOptions = {}): Promise<{ db: Float32Array; windowSeconds: number }> {
  const sr = 16000;
  const { stdout } = await ffmpeg(["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(sr), "-f", "s16le", "-"], { ...o, binary: true });
  const samples = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 2));
  const per = Math.round((sr * windowMs) / 1000);
  const db = new Float32Array(Math.ceil(samples.length / per));
  for (let w = 0; w < db.length; w++) {
    let sum = 0;
    const end = Math.min(samples.length, (w + 1) * per);
    for (let i = w * per; i < end; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / Math.max(1, end - w * per)) / 32768;
    db[w] = rms > 0 ? 20 * Math.log10(rms) : -120;
  }
  return { db, windowSeconds: windowMs / 1000 };
}

/** Decodes mono float samples at `sampleRate` (for tempo analysis). */
export async function decodeMono(file: string, sampleRate: number, o: RunOptions = {}): Promise<Float32Array> {
  const { stdout } = await ffmpeg(["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "-"], { ...o, binary: true });
  return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + Math.floor(stdout.length / 4) * 4));
}

/** The value below which `p` (0-1) of the values fall. */
export function percentile(values: ArrayLike<number>, p: number): number {
  const sorted = Array.from(values).sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
}

/**
 * Measures a finished file and, when its loudness is more than `tolerance` LU off or its true peak is over the
 * ceiling, re-encodes the sound only (picture copied): gain toward the target into a limiter under the ceiling. One
 * loudnorm pass, even a measured linear one, stops short when the peaks hit the ceiling: a Reels delivery came out at
 * -15.2 LUFS with a -0.7 dBTP peak and failed its own QC (2026-12-01). The ceiling wins over the target: a peaky mix
 * may end a little under it, never over the ceiling. Returns the final measurement.
 */
export async function settleLoudness(file: string, targetLufs: number, ceiling: number, o: RunOptions = {}, tolerance = 0.5): Promise<Loudness | undefined> {
  const ok = (x: Loudness) => Math.abs(x.integrated - targetLufs) <= tolerance && x.truePeak <= ceiling;
  let m = await measureLoudness(file, o);
  if (!m || ok(m)) return m;
  // Measured on that Reels film: re-encoding AAC round after round piled up inter-sample peaks, and a limiter run at
  // 4x the sample rate came back from AAC 2.7 dB OVER its own limit. So every round renders from the SAME first encode
  // with the total gain so far, through a plain 48 kHz sample-peak limiter that starts 1.5 dB under the ceiling and
  // drops 0.5 dB whenever AAC still pushes the true peak over.
  const source = file.replace(/(\.\w+)$/, ".unlevelled$1");
  renameSync(file, source);
  let gain = targetLufs - m.integrated;
  let headroom = 1.5;
  let best: { m: Loudness; gain: number; headroom: number } | undefined;
  try {
    for (let round = 0; round < 5; round++) {
      const limit = Math.min(1, Math.max(0.0625, 10 ** ((ceiling - headroom) / 20)));
      const af = `volume=${gain.toFixed(2)}dB,alimiter=limit=${limit.toFixed(3)}:level=false:attack=2:release=50`;
      await ffmpeg(["-i", source, "-map", "0", "-c:v", "copy", "-af", af, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", file], o);
      m = await measureLoudness(file, o);
      if (!m) break;
      if (m.truePeak <= ceiling && (!best || Math.abs(m.integrated - targetLufs) < Math.abs(best.m.integrated - targetLufs))) best = { m, gain, headroom };
      if (ok(m)) break;
      if (m.truePeak > ceiling) headroom += 0.5;
      else gain += targetLufs - m.integrated;
    }
    // The last round can be worse than an earlier one (or over the ceiling); end on the best round that kept to it.
    if (best && m && (m.truePeak > ceiling || Math.abs(m.integrated - targetLufs) > Math.abs(best.m.integrated - targetLufs))) {
      const limit = Math.min(1, Math.max(0.0625, 10 ** ((ceiling - best.headroom) / 20)));
      await ffmpeg(["-i", source, "-map", "0", "-c:v", "copy", "-af", `volume=${best.gain.toFixed(2)}dB,alimiter=limit=${limit.toFixed(3)}:level=false:attack=2:release=50`, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", file], o);
      m = await measureLoudness(file, o);
    }
  } finally {
    rmSync(source, { force: true });
  }
  return m;
}

/** Two-pass loudnorm: measures, then normalises linearly to the target, which lands within a few tenths of a LU. */
export async function loudnormFilter(file: string, targetLufs: number, truePeak: number, o: RunOptions = {}): Promise<string> {
  const { stderr } = await ffmpeg(["-nostats", "-i", file, "-vn", "-af", `loudnorm=I=${targetLufs}:TP=${truePeak}:LRA=11:print_format=json`, "-f", "null", "-"], o);
  const json = stderr.slice(stderr.lastIndexOf("{"), stderr.lastIndexOf("}") + 1);
  try {
    const m = JSON.parse(json) as Record<string, string>;
    if (!Number.isFinite(Number(m.input_i)) || Number(m.input_i) < -70) return "anull"; // silence: nothing to level
    return `loudnorm=I=${targetLufs}:TP=${truePeak}:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  } catch {
    return `loudnorm=I=${targetLufs}:TP=${truePeak}:LRA=11`;
  }
}

export const fmt = (s: number) => {
  if (!Number.isFinite(s)) return "the end";
  const m = Math.floor(s / 60);
  return `${m ? `${m}:` : ""}${(s - m * 60).toFixed(2).padStart(m ? 5 : 4, "0")} s`.replace(/^(\d+):(\d\d\.\d\d) s$/, "$1:$2");
};
