---
name: flow-delivery
description: Check a finished flow-mcp film before handing it over and make it right for each platform (TikTok, Reels, Shorts, YouTube, LinkedIn, X) - safe zones, size, length, loudness, black or frozen frames, silences, faststart - with ffprobe and ffmpeg. Use when a film or ad is done and about to be delivered, posted or sent, or when the user asks for platform versions or a quality check.
---

# Delivery and QC for flow-mcp films

Start with the assembled master. Keep an uncaptioned copy for exports that need different framing or caption placement.
Figures and checks are in [references/PLATFORMS.md](references/PLATFORMS.md) and [references/QC.md](references/QC.md).

## 1. Know where it is going
Ask which platform(s) if the user has not said. Each has a frame, a length limit and **safe zones**: strips where the app's own buttons, captions and username cover the video. Keep every word and the product out of them.

## 2. Make the requested versions
Call `flow_deliver` with the absolute master path as `video` and the requested `platforms`, such as `["reels", "shorts"]`. It reframes, levels audio and runs QC on each export. Use `fit: "blur"` to preserve the whole picture or `fit: "crop"` with `focus_x` to keep an off-centre subject visible. Use `trim_to_limit` only when the requested edit allows shortening the film.

For captioned versions, pass the approved `captions.text` and timed `captions.words` from the master transcript. The tool places and wraps the captions for each platform after reframing.

## 3. Check (FAIL = fix before delivering; WARN = look and decide, and tell the user)
Read each export's `qc` summary and issues. For an existing file, run `flow_qc` with `video` and `platform`. Use the contact sheets and the report's `review` list for visual checks. The individual commands in [references/QC.md](references/QC.md) can help investigate a finding.
- **Format**: frame size, frame rate, duration, audio present at 48 kHz, faststart.
- **Loudness**: integrated within 1 LU of the target (-14 LUFS for social and YouTube, -16 for podcasts), true peak at or below -1 dBTP.
- **Black frames** anywhere except an intended fade (WARN at the very end: a black tail after the last shot).
- **Frozen frames** at the joins between clips: a frame or two of freeze is the "hitch" viewers notice (flow_assemble trims each clip's sound to its picture to prevent it; re-check after hand edits).
- **Silences** over 2 s that are not intended.
- **Watermark**: if `remove_watermark` was used, look at the bottom-right corner at three or four moments.
- **Safe zones**: grab stills at the caption moments and check no word, face or product sits in a covered strip.
- **Words**: captions match the audio (names, numbers); no caption over a face.
- **Motion**: 8 frames a second through every move for morphs (see the flow-short-film skill).

## 4. Fix
- Captions over a face or label: return to the uncaptioned, platform-sized video. Use `flow_captions` with the agreed `text`, the same `platform` and a numeric `position` for the new height. Inspect the result with `flow_qc`.
- Loudness off: `flow_deliver` levels each export to the platform's target and keeps the true peak under -1 dBTP by itself (measured and corrected after encoding); for the master, re-run `flow_assemble` with `loudness`.
- Colour or exposure differs between clips: `flow_grade` the master (`auto_correct`, a `look`, or `match_to` a reference clip) before making the platform versions.
- Black or frozen frames at a join: adjust `trims` on that clip.
- Another platform's frame: export from the master with `flow_deliver` and that platform's ID.

## 5. Hand over
Give the user the file path(s), what was checked, any WARN you accepted and why, and the platform each file is for. Add the `.srt` from `flow_captions` for platforms that take a captions file (YouTube, LinkedIn). Remind them platforms expect an AI-content label: Google's invisible SynthID mark stays in the video even when the visible sparkle is removed.

---
Platform figures and the QC list are adapted from [claude-video-editing-skills](https://github.com/Viprasol-Tech/claude-video-editing-skills) by Viprasol Tech (MIT licence); see references/PLATFORMS.md.
