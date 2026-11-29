import { execFile } from "node:child_process";
import { FFMPEG_HINT } from "./platform.js";
import { promisify } from "node:util";

const run = promisify(execFile);
const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";

// Saves the final frame of a clip so the next scene can start exactly where this one ended.
export async function extractLastFrame(video: string): Promise<string> {
  const out = video.replace(/\.\w+$/, "") + "-lastframe.jpg";
  try {
    await run(FFMPEG, ["-y", "-sseof", "-0.2", "-i", video, "-update", "1", "-q:v", "2", out]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err);
    throw new Error(`chain_previous needs ffmpeg to grab the previous clip's last frame: ${reason}`);
  }
  return out;
}

// Saves the first frame of a clip, so a new clip can be made to end exactly where that one begins (redoing a middle
// clip with both of its cuts kept invisible).
export async function extractFirstFrame(video: string): Promise<string> {
  const out = video.replace(/\.\w+$/, "") + "-firstframe.jpg";
  try {
    await run(FFMPEG, ["-y", "-i", video, "-frames:v", "1", "-q:v", "2", out]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err);
    throw new Error(`last_frame needs ffmpeg to grab that clip's first frame: ${reason}`);
  }
  return out;
}

// Saves the frame at a chosen second of a clip - where the speech ends, say - so the next clip can start from there
// instead of from dead time at the end. flow_assemble's `trims` then cuts the earlier clip at the same second.
export async function extractFrameAt(video: string, seconds: number): Promise<string> {
  const out = `${video.replace(/\.\w+$/, "")}-frame-${seconds.toFixed(2)}s.jpg`;
  try {
    await run(FFMPEG, ["-y", "-ss", seconds.toFixed(3), "-i", video, "-frames:v", "1", "-q:v", "2", out]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err);
    throw new Error(`first_frame_at needs ffmpeg to grab that frame: ${reason}`);
  }
  return out;
}

// Cuts the part of a clip that a video ingredient should use into its own file. Flow quotes a trimmed video
// ingredient by its trim END (3-7 s of a clip was priced as 7 s, 2026-11-29), so uploading only the part makes the
// price follow the part. Re-encoded, so the cut lands on the exact second rather than on a keyframe.
export async function cutVideoPart(video: string, from: number, to?: number): Promise<string> {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, basename } = await import("node:path");
  const out = join(mkdtempSync(join(tmpdir(), "flow-mcp-part-")), `${basename(video).replace(/\.\w+$/, "")}-${from.toFixed(2)}-${to === undefined ? "end" : to.toFixed(2)}.mp4`);
  const span = to === undefined ? [] : ["-t", (to - from).toFixed(3)];
  try {
    await run(FFMPEG, ["-y", "-ss", from.toFixed(3), "-i", video, ...span, "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err);
    throw new Error(`Cutting ${from}-${to ?? "end"} s out of "${basename(video)}" needs ffmpeg: ${reason}`);
  }
  return out;
}
