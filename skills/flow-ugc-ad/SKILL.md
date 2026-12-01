---
name: flow-ugc-ad
description: Make a vertical UGC-style product ad (a person talking to camera about a product, with a product cutaway) in Google Flow through flow-mcp, cut, levelled for phones and captioned. Use when the user wants a TikTok, Reels or Shorts ad, a testimonial-style video or a talking-head product video.
---

# UGC product ad with flow-mcp

Structure that works: **talk -> product shot -> talk**, 9:16, 12-20 s. The hook (the most striking line or picture) lands in the first 1-3 s, something changes every 1.5-3 s, and the call to action takes the last 2-2.5 s. Keep words, faces and the product out of the app's covered strips (TikTok: bottom 25%, right 14%; Reels: bottom 18%; Shorts: bottom 22%).

## Prepare (free)
1. `flow_status`, then `flow_new_project` with the ad's name so every clip and character lands in one fresh project. Then `flow_character` with `describe` for the presenter (drawn, not from a real photo: Flow may refuse video of a photo-based face as a "prominent person"). Give them a stock voice for consistent speech.
2. Make the setting and product stills as free images (`flow_generate`, `type: "image"`). Put the product in the still exactly as it should appear (an opaque straw, the label facing camera).

## Clips (credits; flow-mcp asks for approval where the app supports it)
- **Talking clips:** reference-to-video with `reference_images: ["asset:<presenter>", "<setting still>"]`. A phone propped on a stand, the same position and framing in every talking clip. Liveliness comes from the body (lean, weight shift, head tilt, shrug), not camera sway. The person only talks and holds the product still near the lens: hands are where video models break.
- Write the line inside a second-by-second timeline. Size each clip to its words (Omni 1.2 Flash: 3 credits a second at 720p up to 10 s).
- `outfit` on a scene sets the clothes for that clip while keeping the face.
- **Product shot:** first-frame animation from the product still, hands-free, one simple move (a hand-held arc beats a locked-off cup). Never flip a product end over end.
- Describe the camera, never the phone ("a fixed camera at her eye level, about 70 cm away"): naming the phone, even to exclude it, puts one in the frame.

## Check before showing
- 8 frames a second through every move (straws, lids, labels morph mid-move).
- Transcribe every take with `flow_transcribe`: takes can open on a stray half-word or repeat a line.

## Cut
`flow_assemble` with:
- `clips` in order; `trims` to cut stray syllables and repeats (cut in the quiet gaps; list a clip twice with two trims to drop a repeated line). Every trimmed edge gets a short fade; set `volume` on a trim to match room noise across a join.
- `inserts` to lay the product shot over part of a talking clip while its sound keeps playing.
- `crop` on a trim to punch in or lose an unwanted corner; `size: "1080x1920"` for the master.
- `loudness: -14` (Flow takes sit near -24 LUFS, quiet on a phone), `remove_watermark: true` (look at the corner afterwards), `end_card` for "Link in bio".
- Music under the voice: `flow_music_fit` cuts the track to the ad's length on bar lines; pass it as `music` with `duck_music`. Talking clips from different takes that differ in colour: `flow_grade` with `match_to` one of them.

For a talking take with dead air or filler words, preview the proposed cuts with `flow_autocut` and `dry_run: true`. After cutting, use timings from the edited take for keyword-based product inserts with `flow_broll`. For an insert at a known second, pass `at` on the cutaway.

Confirm the caption text using the **flow-captions** skill. Export the uncaptioned master with `flow_deliver`, the requested `platforms`, and the approved words in `captions`. Review each export's QC report and safe-zone sheet, especially the product label and call to action.
