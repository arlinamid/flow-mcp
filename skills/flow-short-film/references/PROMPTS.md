# Writing clips that Flow renders well

Rules that name a cost were measured in Flow, at that price. The rest come from published Omni guides (see Sources at the end).

Check every paid batch with `flow_prompt_check` first: free, never touches Flow, shows the exact prompt Flow will get (with the clauses flow-mcp adds) and flags the problems below.

## What flow-mcp adds to every video prompt
- No subtitles, captions or on-screen text, at the start and the end (`on_screen_text: true` turns it off for a real sign or title).
- One continuous shot, no cuts (`cuts: true` turns it off). Omni otherwise builds a little multi-shot story.
- With quoted speech: only the quoted words are spoken, once, in order, nothing before or after.
- With `asset:` characters: the character lock (and `outfit`, if given).

## Intent over instructions
Omni reasons, the way Nano Banana does for stills. Spend words on how the shot looks and feels (framing, light, style, mood) and on its one action. Don't explain physics, history or how a thing works: it knows. Camera words it follows literally: one continuous shot / oner, static / locked off, push in, punch in, dolly zoom, over the shoulder, natural smartphone zoom, film camera, webcam style (several are `flow_techniques` presets).

## Shape of a clip
- One continuous shot, one camera move, named explicitly (static locked-off, slow push-in, orbit, crane up, handheld).
- ONE specific action with a beginning and an end (a switch clicked off, one leap, one decisive pull), with the person's face in frame. A continuous activity ("working a knot", "wandering") loops aimless fidgeting for the whole clip.
- Size the clip to its words and action (Omni 1.2 Flash: any length 3-15 s; past 10 s every second costs double).
- For vertical video set `aspect_ratio: "9:16"` on every scene.

## Dialogue and timing
- Put every spoken line inside a second-by-second timeline, with its order against the actions: `0.0-1.2 s: she says "Watch this." with her hands still; 1.2-2.5 s: only after saying it, she taps the lamp`. A separate dialogue block lets the model pick the order.
- A line that refers to something ("Downhill!", "Look at the sea") needs a picture instruction at the same second that makes it visible, written from the camera's side.
- Size the clip to the line: about 2.8 words a second after the first second (8 words in 4 s, 14 in 6, 19 in 8, 25 in 10, 30 in 12, 39 in 15). Split a longer line at a sentence end; a short line in a long clip comes out slow or padded.
- Quote only spoken words: any other quoted text can be drawn on screen.
- Second-by-second blocks are budgets, not exact edit points. Tie a moment that must land to an event ("when she sets the cup down, the lights come on").
- Say what we hear: ambience, effects, music, or "no music, only natural sound". Left unsaid, Omni adds generic music.
- Words in the picture (`on_screen_text: true`): spell them exactly, in quotes, Latin script only.

## Things video models break
- Products turned end over end or upside down: the cap jumps to the other end. Keep orientation fixed ("the lid stays at the top in every frame").
- Liquid going up a clear straw never shows: use an opaque straw or drink from the rim.
- Many small moving pieces (confetti, sparks, debris), crowds, things thrown or caught, props passing between hands, vehicles turning, text.
- Four or more people who each move merge or drift: keep it to three.
- A turn while the camera travels with the subject reads as sliding sideways. Keep them going straight and change the place around them, named from the clip's first second with no time ("the lane levels out into a small morning market"). A new place given a time mid-clip comes back as a hard cut.
- Naming an unwanted object, even to exclude it, puts it in the picture. Describe the camera instead ("a fixed camera at her eye level, about 70 cm away").

## Continuity between clips
- A clip continued from the previous last frame must keep the camera moving the same way (if clip 1 ends drifting back, say "keeps drifting very slowly backwards, exactly as it already is").
- Decide how clips join before writing them: a continuous take (the person moves into each new position on screen) or a deliberate jump cut. Tell the user which.
- `flow_continue` continues a clip already in Flow: `mode: "exact"` opens on the real last frame (invisible join, attached characters ignored); `mode: "likeness"` keeps a character locked with an approximate opening frame. Flow cannot do both.
- `outfit` on a scene keeps a character's face and build but takes the clothes from the scene.
- Each reference image gets one job, said in the prompt ("the first image is the presenter; the second only sets the kitchen"). Otherwise backgrounds and props leak from all of them.

## Edits (`flow_edit`)
- One change per edit, described alone ("remove the cup"). flow-mcp adds "keep everything else exactly the same". A prompt that re-describes the scene gets it redrawn.
- For a precise edit, name what must not move: "the hand position, string path and shadows stay exactly as they are".
- After about four edits stacked on one clip, faces and details drift: go back to an earlier version.

## Sources
The rules that say what they cost were measured in Flow. The rest (intent over instructions, sound, one shot by default, speech pacing, triggers, references, three people, on-screen text, edits) come from Google DeepMind's Gemini Omni prompt guide (as quoted in novoads/agent-skills), Morphic's Gemini Omni Flash 1.1 guide, and flaqai/awesome-gemini-omni-flash. Not all of them have been checked in Flow yet: where Flow disagrees, Flow wins and this file gets fixed.
