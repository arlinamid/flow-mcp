// flow_deliver: one finished film in, one correct file per platform out - reframed, encoded, levelled, optionally
// captioned at that platform's safe position, size-capped where the platform has a limit, and checked with flow_qc.

import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { burnCaptions, type CaptionOptions, type CaptionStyle, type Word } from "../captions.js";
import { AbortError, ffmpeg, loudnormFilter, probeMedia, settleLoudness } from "./media.js";
import { captionPlacement, platform, type Platform } from "./platforms.js";
import { qc, type QcReport } from "./qc.js";

export type Fit = "auto" | "crop" | "pad" | "blur";

export interface DeliverCaptions {
  style?: CaptionStyle;
  text?: string;
  words?: Word[];
  language?: string;
  color?: string;
  letters?: CaptionOptions["letters"];
  names?: string[];
  /** Overrides the platform's measured size. */
  size?: CaptionOptions["size"];
}

export interface DeliverOptions {
  video: string;
  platforms: string[];
  fit?: Fit;
  /** 0-1: which part of the picture to keep when cropping (0 = left/top, 0.5 = centre). */
  focus_x?: number;
  focus_y?: number;
  captions?: DeliverCaptions;
  /** Cut a film that runs past a platform's limit (with a half-second fade) instead of only reporting it. */
  trim_to_limit?: boolean;
  output_dir?: string;
  signal?: AbortSignal;
  onStep?: (message: string) => void;
}

export interface Delivered {
  platform: string;
  label: string;
  file: string;
  srt?: string;
  width: number;
  height: number;
  duration: number;
  size_mb: number;
  fit: Exclude<Fit, "auto">;
  trimmed: boolean;
  captions?: { position: CaptionOptions["position"]; size: CaptionOptions["size"]; style: CaptionStyle; safe: CaptionOptions["safe"] };
  qc: Pick<QcReport, "verdict" | "summary" | "safe_zone_sheet" | "review"> & { issues: QcReport["checks"] };
}

function reframe(fit: Exclude<Fit, "auto">, p: Platform, fx: number, fy: number): string {
  const W = p.width;
  const H = p.height;
  const cover = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}:(iw-${W})*${fx.toFixed(3)}:(ih-${H})*${fy.toFixed(3)}`;
  const contain = `scale=${W}:${H}:force_original_aspect_ratio=decrease`;
  if (fit === "crop") return `[0:v]${cover},setsar=1[v0]`;
  if (fit === "pad") return `[0:v]${contain},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[v0]`;
  // blur: the picture whole and sharp in the middle, a blurred, darkened copy of itself filling the frame behind it.
  return `[0:v]split=2[bgsrc][fgsrc];[bgsrc]${cover},gblur=sigma=28,eq=brightness=-0.07:saturation=0.9[bg];[fgsrc]${contain}[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v0]`;
}

export async function deliver(o: DeliverOptions): Promise<{ outputs: Delivered[]; notes: string[] }> {
  if (!o.platforms.length) throw new Error("Name at least one platform.");
  const step = o.onStep ?? (() => {});
  const platforms = [...new Set(o.platforms)].map(platform);
  const info = await probeMedia(o.video, o.signal);
  if (!info.video) throw new Error(`"${basename(o.video)}" has no picture to deliver.`);
  const dir = o.output_dir ?? dirname(o.video);
  mkdirSync(dir, { recursive: true });
  const stem = basename(o.video).replace(/\.\w+$/, "").replace(/[^\w.-]+/g, "_");
  const srcAspect = info.video.width / info.video.height;
  const fps = Math.min(60, info.video.fps || 30);
  const notes: string[] = [];
  const outputs: Delivered[] = [];

  for (const [index, p] of platforms.entries()) {
    if (o.signal?.aborted) throw new AbortError();
    const label = `${p.label} (${index + 1} of ${platforms.length})`;
    const targetAspect = p.width / p.height;
    const fit: Exclude<Fit, "auto"> =
      o.fit && o.fit !== "auto" ? o.fit : Math.abs(srcAspect - targetAspect) / targetAspect < 0.15 ? "crop" : "blur";
    const over = info.duration > p.maxSeconds;
    const trimmed = over && Boolean(o.trim_to_limit);
    if (over && !trimmed) notes.push(`${p.label}: the film is ${info.duration.toFixed(1)} s, over the ${p.maxSeconds} s limit. Pass trim_to_limit: true to cut it, or shorten the edit.`);
    const duration = trimmed ? p.maxSeconds : info.duration;

    // Bitrate: quality-led (CRF) with a ceiling, or an exact budget where the platform caps the file size.
    const audioKbps = p.maxBytes && p.maxBytes < 100e6 ? 128 : 192;
    let videoKbps = p.videoKbps;
    let sized = false;
    if (p.maxBytes) {
      const budget = Math.floor((p.maxBytes * 8 * 0.92) / duration / 1000) - audioKbps;
      if (budget < videoKbps) {
        videoKbps = Math.max(200, budget);
        sized = true;
        if (budget < 400) notes.push(`${p.label}: fitting ${duration.toFixed(0)} s into ${(p.maxBytes / 1e6).toFixed(0)} MB leaves only ${budget} kb/s for the picture, so it will look soft. A shorter cut looks better.`);
      }
    }

    step(`${label}: levelling the sound`);
    const level = info.audio ? await loudnormFilter(o.video, p.lufs, p.truePeak, { signal: o.signal }) : undefined;
    const fadeV = trimmed ? `,fade=t=out:st=${(duration - 0.5).toFixed(3)}:d=0.5` : "";
    const fadeA = trimmed ? `,afade=t=out:st=${(duration - 0.5).toFixed(3)}:d=0.5` : "";
    const graph = `${reframe(fit, p, o.focus_x ?? 0.5, o.focus_y ?? 0.5)};[v0]fps=${fps.toFixed(3)},scale=out_range=tv,format=yuv420p${fadeV}[v]` + (level ? `;[0:a]${level},aresample=48000,aformat=channel_layouts=stereo${fadeA}[a]` : "");
    const captioned = Boolean(o.captions);
    const final = join(dir, `${stem}-${p.id}.mp4`);
    const target = captioned ? join(dir, `${stem}-${p.id}-plain.mp4`) : final;
    const common = [
      "-i", o.video, "-filter_complex", graph, "-map", "[v]", ...(level ? ["-map", "[a]"] : []),
      ...(trimmed ? ["-t", duration.toFixed(3)] : []),
      "-c:v", "libx264", "-profile:v", "high", "-preset", "medium", "-pix_fmt", "yuv420p",
      "-g", String(Math.round(fps * 2)), "-keyint_min", String(Math.round(fps)), "-sc_threshold", "0",
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    ];
    const audio = level ? ["-c:a", "aac", "-b:a", `${audioKbps}k`, "-ar", "48000"] : ["-an"];
    const onProgress = (f: number) => step(`${label}: encoding ${Math.round(f * 100)}%`);
    if (sized) {
      // Two passes put a size-capped file where it has to be.
      const log = join(dir, `.${stem}-${p.id}-2pass`);
      step(`${label}: encoding (pass 1 of 2, sized for ${(p.maxBytes! / 1e6).toFixed(0)} MB)`);
      await ffmpeg([...common, "-b:v", `${videoKbps}k`, "-pass", "1", "-passlogfile", log, "-an", "-f", "mp4", process.platform === "win32" ? "NUL" : "/dev/null"], { signal: o.signal, duration, onProgress });
      step(`${label}: encoding (pass 2 of 2)`);
      await ffmpeg([...common, "-b:v", `${videoKbps}k`, "-maxrate", `${Math.round(videoKbps * 1.3)}k`, "-bufsize", `${videoKbps * 2}k`, "-pass", "2", "-passlogfile", log, ...audio, "-movflags", "+faststart", target], { signal: o.signal, duration, onProgress });
      for (const suffix of ["-0.log", "-0.log.mbtree"]) rmSync(log + suffix, { force: true });
    } else {
      step(`${label}: encoding`);
      await ffmpeg([...common, "-crf", "18", "-maxrate", `${videoKbps}k`, "-bufsize", `${videoKbps * 2}k`, ...audio, "-movflags", "+faststart", target], { signal: o.signal, duration, onProgress });
    }

    if (level && level !== "anull") {
      step(`${label}: checking the level`);
      await settleLoudness(target, p.lufs, p.truePeak, { signal: o.signal });
    }

    let srt: string | undefined;
    let captionInfo: Delivered["captions"];
    if (o.captions) {
      const style = o.captions.style ?? "bold";
      const size = o.captions.size ?? "medium";
      const place = captionPlacement(p);
      step(`${label}: burning captions at position ${p.captionPosition}`);
      const burned = await burnCaptions(
        target,
        { style, ...place, size, text: o.captions.text, words: o.captions.words, language: o.captions.language ?? "auto", color: o.captions.color, letters: o.captions.letters, names: o.captions.names } as CaptionOptions,
        final,
      );
      srt = burned.srt;
      rmSync(target, { force: true });
      captionInfo = { position: p.captionPosition, size, style, safe: place.safe };
    } else if (target !== final && existsSync(target)) {
      renameSync(target, final);
    }

    step(`${label}: checking it`);
    const report = await qc({ video: final, platform: p.id, signal: o.signal, onStep: (m) => step(`${label}: ${m}`) });
    const out = await probeMedia(final, o.signal);
    outputs.push({
      platform: p.id,
      label: p.label,
      file: final,
      ...(srt ? { srt } : {}),
      width: out.video?.width ?? p.width,
      height: out.video?.height ?? p.height,
      duration: Number(out.duration.toFixed(3)),
      size_mb: Number((out.size / 1e6).toFixed(2)),
      fit,
      trimmed,
      ...(captionInfo ? { captions: captionInfo } : {}),
      qc: { verdict: report.verdict, summary: report.summary, issues: report.checks.filter((c) => c.status !== "PASS"), safe_zone_sheet: report.safe_zone_sheet, review: report.review },
    });
    if (p.thirdParty?.length) notes.push(`${p.label}: ${p.thirdParty.join(", ")} come from third parties and change; check the app if a limit matters.`);
  }
  return { outputs, notes };
}

