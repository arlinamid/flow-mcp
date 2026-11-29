---
name: flow-short-film
description: Plan, generate and cut a short film or story video with Google Flow through flow-mcp, from pitch to finished MP4. Use when the user wants a film, a short, a story clip or several connected video clips made in Flow, or asks how to get consistent characters and invisible joins between clips.
---

# Short film with flow-mcp

## 1. Check, then pitch
1. Call `flow_status` first. If it returns a `hint`, tell the user and stop. Its `playbook` holds the current models and prices.
2. Pitch three ideas in different genres before generating anything. Each pitch: logline, opening image, three beats (each clip ends on a cliffhanger the next resolves), ending, one line on why it hooks. Let the user pick. See [references/STORY.md](references/STORY.md).

## 2. Cast and keyframes (free)
- Recurring people: `flow_character` with `describe` (a drawn character), then use `asset:<name>` in a scene's `reference_images`. A character made from an uploaded photo of a real-looking person can make stills but Flow may refuse every video with it.
- Make stills first with `flow_generate` scenes of `type: "image"` (0 credits) or `flow_agent_images` for many at once. Use them as `first_frame` / `last_frame` for controlled shots.
- Previs (free): `flow_storyboard` turns those stills into a numbered sheet with action and camera arrows, or marks up one still; `flow_blocking` renders a 3D rehearsal of the camera path and the movement. Both go in as references (see PROMPTS.md).

## 3. Write the clips
Follow [references/PROMPTS.md](references/PROMPTS.md). The essentials:
- One continuous shot per clip, one camera move, ONE action with a beginning and an end, the face in frame.
- Order: subject and action -> shot and camera -> location -> style -> light -> sound.
- Repeat the full character description in every clip; Flow has no memory between clips.
- Spoken lines go inside a second-by-second timeline at the moment they are said.
- Never name an object you do not want in the picture, even to rule it out.
- Describe setting, characters and light in full, and the camera in cinematographer's terms (shot size, lens, height, one move with speed and end frame).
- Say what we hear (or "no music"), quote only spoken words, and size each clip to its line (about 2.8 words a second after the first).
- To redo part of a clip, or copy a clip's motion or camera move, attach it as a `reference_videos` entry with `from`/`to` and a `use`.
- Run `flow_prompt_check` on the scenes and fix its advice before spending.

## 4. Generate (credits)
- Send all clips in ONE `flow_generate` call, so numbering and `chain_previous` work.
- Tell the user the credit total first. Omni 1.2 Flash at 720p: 3 credits a second up to 10 s, 6 a second after; 360p a third of that. The default `max_credits` is 25 per clip: raise it for a 10 s 720p clip (30) with the user's OK, or draft at 360p.
- In apps with approval prompts flow-mcp asks the user itself before spending; elsewhere ask first.
- Joins: `chain_previous: true` starts a clip on the previous clip's last frame. Across separate calls, pass the earlier `.mp4` as `first_frame` (and `first_frame_at` to start from a chosen second). Redo a middle clip with `first_frame` = clip before and `last_frame` = clip after.
- Call `flow_wait` until `finished` is true. A `still_working` reply with a `task_id` means it is still running: pass the id to `flow_wait`, never call the tool again.

## 5. Check every clip
Look at 8 frames a second through every move, not only the first and last frame: morphs happen mid-move. Listen to the first second of every take (stray syllables). Redo one clip rather than ship a broken one.

## 6. Cut
`flow_assemble` with `project` (clips in order), then as needed:
- `trims` per clip `{from, to, volume, fade_in, fade_out, soften_in, crop}`; `soften_in` hides the sharpness jump where a clip continues from a still.
- `music` + `music_volume`, `duck_music` under a voice, `music_curve` to shape it, `voiceover` from `flow_narrate`.
- `end_hold` to fade out, `end_card` for a closing line, `loudness: -14` for phones, `remove_watermark: true` (always look at the corner afterwards).

Captions: use the **flow-captions** skill. Narration: **flow-narration**. Before handing it over: **flow-delivery** (platform sizes, safe zones, loudness, black and frozen frames).
