# Platform specs and safe zones

Safe zone = the strips the platform's own interface covers (buttons, captions, username, progress bar).
Keep text, faces and products out of them. Figures marked * come from third parties or change often:
say so to the user when a limit matters.

| platform | frame | max length | loudness | keep clear of |
|---|---|---|---|---|
| TikTok | 1080x1920 | 10 min (60 min upload) | -14 LUFS / -1 dBTP | top 6%, bottom 25%, right 14% |
| Instagram Reels | 1080x1920 | 3 min recommended (20 min*) | -14 / -1 | top 12%, bottom 18%, right 6% |
| YouTube Shorts | 1080x1920 | 3 min | -14 / -1 | top 13%, bottom 22%, right 14% |
| YouTube | 1920x1080 | 12 h | -14 / -1 | 5% border (title-safe) |
| LinkedIn | 1080x1350 (4:5) or 1920x1080 | 10 min* | -14 / -1 | 5% border |
| Facebook feed | 1080x1350 | 240 min | -14 / -1 | 5% border |
| X | 1280x720 or 1080x1920 | 140 s on the free tier | -14 / -1 | 5% border |
| Snapchat | 1080x1920 | 60 s* | -14 / -1 | top 10%, bottom 20% |
| Pinterest | 1080x1920 | 60 s* | -14 / -1 | top 10%, bottom 25%, right 10% |
| Podcast video | 1920x1080 | - | -16 / -1 | 5% border |

## Captions on vertical video (flow_captions `position`)
`position` is how far down the frame the middle of the caption sits (0 = top, 100 = bottom). The
`bottom` preset puts the caption's lower edge 21% above the bottom of a vertical frame.

Measured on a 1080x1920 frame with flow-mcp's own caption renderer (2026-11-29):

| `position` | caption's lower edge, above the bottom | clears |
|---|---|---|
| `bottom` | 21% | Reels (18%) only; 1 point inside Shorts (22%), 4 inside TikTok (25%) |
| `65` | 33% | Reels, Shorts, TikTok |
| `62` | 36% | all three, but closer to faces |

So: Reels alone `bottom`; Shorts, TikTok, or one file for all three `65`.

Width: captions are centred, and TikTok and Shorts cover the right 14% (anything past 86% of the width).
At `size: "medium"` the lines reach: `bold` 80%, `highlight` 82%, `reveal` 60% (all clear), but `clean`
90% and `boxed` 91% (covered). Use `size: 80` for `clean` and `boxed` there (82% and 81%).

## Timing rules for short-form (from editors' practice)
- The hook lands in the first 1-3 s: open on the most striking picture or line, never a slow build.
- Something changes every 1.5-3 s in a reel (a cut, a caption, a move); 4-8 s in long-form.
- The call to action ("Link in bio", the offer) takes the last 2-2.5 s, inside the safe zone.
- A caption or overlay appears 0.05-0.1 s before its word and stays at least 0.6 s; no more than two on screen at once.

---
Adapted from `references/delivery.md` and `references/qc-checklist.md` in
[claude-video-editing-skills](https://github.com/Viprasol-Tech/claude-video-editing-skills),
Copyright (c) Viprasol Tech, MIT licence. The caption positions and widths are flow-mcp's own, measured with
its caption renderer.
