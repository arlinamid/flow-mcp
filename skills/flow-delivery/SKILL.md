---
name: flow-delivery
description: Check a finished flow-mcp film before handing it over and make it right for each platform (TikTok, Reels, Shorts, YouTube, LinkedIn, X) - safe zones, size, length, loudness, black or frozen frames, silences, faststart - with ffprobe and ffmpeg. Use when a film or ad is done and about to be delivered, posted or sent, or when the user asks for platform versions or a quality check.
---

# Delivery and QC for flow-mcp films

Run this after `flow_assemble` (and `flow_captions`), before telling the user the film is done.
Figures and checks are in [references/PLATFORMS.md](references/PLATFORMS.md) and [references/QC.md](references/QC.md).

## 1. Know where it is going
Ask which platform(s) if the user has not said. Each has a frame, a length limit and **safe zones**: strips where the app's own buttons, captions and username cover the video. Keep every word and the product out of them.

## 2. What flow-mcp already does for you
`flow_assemble` writes H.264 (yuv420p), AAC 192k at 48 kHz, with `+faststart`, and `loudness: -14` lands within 0.3 LU of the target with true peak about -1.5 dBTP. `size: "1080x1920"` sets a vertical master. `flow_captions` keeps those settings. So most failures come from the picture and the words, not the encode.

## 3. Check (FAIL = fix before delivering; WARN = look and decide, and tell the user)
Run the commands in [references/QC.md](references/QC.md) on the final file:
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
- Captions in a covered strip: re-run `flow_captions` with the same agreed `text` and `position: 65` (Shorts, TikTok, or all three; Reels alone is clear at `bottom`), plus `size: 80` for the `clean` and `boxed` styles, whose lines otherwise reach under TikTok's and Shorts' side buttons.
- Loudness off: re-run `flow_assemble` with `loudness`.
- Black or frozen frames at a join: adjust `trims` on that clip.
- Another platform's frame: re-run `flow_assemble` with `size` and, for a centre crop, `crop` on each clip's trim.

## 5. Hand over
Give the user the file path(s), what was checked, any WARN you accepted and why, and the platform each file is for. Add the `.srt` from `flow_captions` for platforms that take a captions file (YouTube, LinkedIn). Remind them platforms expect an AI-content label: Google's invisible SynthID mark stays in the video even when the visible sparkle is removed.

---
Platform figures and the QC list are adapted from [claude-video-editing-skills](https://github.com/Viprasol-Tech/claude-video-editing-skills) by Viprasol Tech (MIT licence); see references/PLATFORMS.md.
