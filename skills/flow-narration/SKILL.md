---
name: flow-narration
description: Record a voiceover or narration for a film with flow-mcp (Kokoro on this computer, or Google AI Studio voices) and lay it over the cut with music ducked under it. Use when the user wants narration, a voiceover, a narrator voice, or spoken lines added to a video.
---

# Narration with flow-mcp (free)

## Record
- `flow_voices` lists the voices: Kokoro's 28 English voices (local, no key, no limit; the model downloads once, about 326 MB) and Google AI Studio's (the same voice family Flow uses; needs the user's own key in the Studio panel's Voice tab, daily limit).
- `flow_narrate` with `project`, `text` (the whole narration in one take), `engine` (`kokoro`, the default, or `gemini`), `voice`, `speed` (Kokoro, 0.5-2).
- Gemini `style` notes must stay a few words ("warm, unhurried"): a long note makes the model ramble (25 words of style once produced 674 s of audio for a 45-word line). Check the returned duration against what you expect.
- If Google's daily limit is used up, the take is recorded with Kokoro and the result says so.

## Lay it over the film
`flow_assemble` with:
- `voiceover`: the narration file, over the whole film; or `voice_lines` to place single lines at their own moments (`file, from, to, at, max_seconds`; cut lines at the gap between words, using `flow_transcribe`'s word times).
- `music` with `duck_music` (pulls the music down while the voice speaks) and `music_curve` `[{at, volume}]` to shape it; `clip_volume` for the clips' own sound under the voice.
- `end_hold` to hold the last frame and fade out with the music, `loudness: -14` for phones.

flow_assemble keeps the narration as `<film>-voice.wav` on the film's timeline; `flow_transcribe` and `flow_captions` use it automatically for well-timed captions (see the **flow-captions** skill).

## A character's own voice
Speech in a character's voice (or the user's "Me" avatar) only comes from a paid video take with the character attached and the line in the prompt; keep only the sound. Ask the user first: it costs credits.
