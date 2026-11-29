---
name: flow-captions
description: Put spoken-word captions on a video with flow-mcp (local whisper.cpp, free, about 100 languages) the right way - transcribe, fix mishearings with the user, then burn once. Use when the user wants subtitles, captions or on-screen words on a film, ad or any video file.
---

# Captions with flow-mcp

The video is made once, with words the user has approved. Never burn first and fix later.

1. **Transcribe.** `flow_transcribe` with `video` and `language` (`en`, `es`, `tr`, `ja`...; pass it whenever known). The first English call downloads a 148 MB speech model once; other languages a 574 MB one.
   - If the film has a narration made by `flow_assemble`, it hears the clean `<film>-voice.wav` beside it automatically, which times far better than the mixed film.
2. **Show the words.** Give the user the transcript with likely mishearings flagged and fixes proposed: names especially, words run together ("youriced" -> "your iced"), numbers.
3. **Wait for the OK.** Let the user confirm or correct.
4. **Burn once.** `flow_captions` with `video`, `language`, and the agreed words as `text` (matching words keep their timing; a line break forces a new caption). Options:
   - `style`: `bold` (big capitals, the spoken word lights up, short-form), `highlight`, `reveal`, `clean` (subtitles), `boxed`.
   - `position`: `bottom` | `middle` | `top` or 0-100 (how far down the frame the caption's middle sits). `size`: `small` | `medium` | `large` or 40-250 (%).
   - For a video already framed for its destination, pass `platform` (for example `reels`, `shorts` or `tiktok`). It sets the caption height and wraps lines inside the side margins. A numeric `position` overrides the height.
   - For several destinations, pass the uncaptioned master to `flow_deliver` with `platforms` and `captions: { style, text, words }`. Use the agreed text and the word timings from transcription. Each version gets captions after reframing.
   - `color` for the highlight, `letters`: `as_said` | `capitals` | `lowercase`.
   - `names`: names that only ever start sentences, so they keep their capital in lowercase captions.
5. It saves `<name>-captions.mp4` plus an `.srt`. Check a few frames: placement, nothing cut off at the sides of a vertical video.

Notes
- Captions start 0.12 s before each word on purpose: a caption that lags its sound is noticed sooner than one that leads.
- Right-to-left and unspaced languages (Arabic, Hebrew, Japanese, Chinese, Thai) are handled; pass `language`.
