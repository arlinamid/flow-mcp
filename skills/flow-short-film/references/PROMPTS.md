# Writing clips that Flow renders well

Rules that name a cost were measured in Flow, at that price. Previs (storyboards, blocking) follows the ComfyUI storyboard workflow and the Higgsfield x Blender workflow (AI Border, 2026), adapted to Flow. The rest come from published Omni guides (see Sources at the end).

Check every paid batch with `flow_prompt_check` first: free, never touches Flow, shows the exact prompt Flow will get (with the clauses flow-mcp adds) and flags the problems below.

## What flow-mcp adds to every video prompt
- No subtitles, captions or on-screen text, at the start and the end (`on_screen_text: true` turns it off for a real sign or title).
- One continuous shot, no cuts (`cuts: true` turns it off). Omni otherwise builds a little multi-shot story.
- With quoted speech: only the quoted words are spoken, once, in order, nothing before or after.
- With `asset:` characters: the character lock (and `outfit`, if given).

## Detail buys control
The closer the result must stay to a reference or a plan, the more fully it is described:
- **Setting:** place, time of day, weather, materials, what stands in the background.
- **Characters:** face, hair, build, clothes with colours, in every clip (Flow has no memory between clips).
- **Camera, in cinematographer's terms:** shot size, lens in mm, camera height and angle, ONE move with its direction, speed and end frame. "A slow 20 cm push-in at seated eye level on a 50 mm lens, ending on a medium close-up", not "the camera moves closer".
- **Light:** the source, its direction against the camera (front, side from frame left or right, backlight toward the camera), its quality (hard, soft, haze) and the time of day ("low warm sun from frame left, soft long shadows"). Keep it the same across clips of one scene. Sketches and grey rehearsals carry no light: give storyboard panels a `light` line and paste `flow_blocking`'s `light_text`.
- **What must not change**, named ("the lid stays at the top in every frame").

Leave out only what the model knows by itself: physics, how a violin is held, what a kitchen contains.

Camera words Omni follows literally:
- Shot sizes: extreme close-up, close-up, medium close-up, medium, cowboy, full, wide, extreme wide.
- Angles: eye level, low angle, high angle, overhead / top-down, Dutch tilt, over the shoulder, POV.
- Moves: static / locked off, pan, tilt, push in / pull back (dolly), truck left/right, pedestal or crane up/down, arc / orbit, zoom, punch in, dolly zoom, rack focus, handheld, gimbal glide, one continuous shot / oner.
- Lenses: 24 mm wide, 35 mm, 50 mm natural, 85 mm portrait, 135 mm compressed, shallow depth of field.
- Texture: natural smartphone zoom, film camera, webcam style (presets in `flow_techniques`).

## Previs before credits
Two free local tools direct a shot before anything is spent:
- **`flow_storyboard`**: stills (free Nano Banana images or sketches) become a numbered sheet. Each panel carries its shot size and camera move ("EXTREME LOW ANGLE · PUSH IN"), red arrows for where people and objects go, blue arrows for the camera, a legend and notes ("attacker is quick, defenders react late"). Panels come from free Nano Banana 2.1 stills in one style ("black and white pencil storyboard sketch, faceless wooden-mannequin figure, no text, no arrows, no border"). For a quick draft, Nano Banana 2.1 can also draw the WHOLE sheet in one free image when the prompt spells out every panel's caption, content and arrows plus a red ACTION / blue CAMERA legend. It gets the captions right but less exact than `flow_storyboard` (one test had an extra hand and a lost camera angle), so look before using it. Measured in Flow: a 4-panel sheet (panel seconds 3/2/3/3, `cuts: true`, Omni 1.2 Flash, 11 s, 360p, 12 credits) came back as exactly those 4 shots, cut on the panel seconds, each with its panel's framing and camera move, and nothing of the sheet in the picture. State changes between panels must be written out ("the lantern stays dark until she lights it in shot 2"): without that it glowed in shot 1. With ONE panel it is a direction frame: the same marks drawn on a single still ("turns to camera", "hair moves"). Attach the PNG as a reference image, never as `first_frame` (the arrows would end up in the video). End the prompt with the `prompt_clause` it returns, describe the real characters and setting, and give a sheet `cuts: true` and a duration that fits all its panels.
- **`flow_blocking`**: a rough 3D rehearsal rendered to an mp4: mannequins, car and box stand-ins moving along keyframed paths, and a keyframed camera (position, look point, lens in mm, optional hand-held wobble). Check its contact sheet, then pass it as `reference_videos: [{ video, use: "blocking" }]`. Write a prompt that says what each stand-in is and describes the whole look, plus images of the subject, place or style as references when you have them. Text alone often leaves the camera path unfinished; a rehearsal fixes the path, the distance to the subject and the end frame. The same rehearsal can be reused for other characters, places or styles. Measured: a rehearsal plus a drawn character (Omni 1.2 Flash, 8 s, 360p, 8 credits) kept the camera path's shape and the setting, but mirrored front and back. Say in words which way each person faces the camera at the start and at the end. The mannequin's orange face plate marks its front. With both fixes (the orange front, and `camera_text` from `flow_blocking` pasted into the prompt with one facing sentence) the rerun followed the rehearsal second by second, in one continuous shot. Always send all three together: the rehearsal video, `camera_text`, and the facing sentence.

## Videos as ingredients (`reference_videos`, Omni only)
A video can go in as an ingredient, trimmed to the part that matters (`from`, `to` in seconds), with ONE job:
- `edit`: change this part of the video and keep everything else (the people, timing, camera, sound). Unlike `flow_edit`, Flow shows a price first, and only the trimmed part is redone.
- `motion`: copy how the people in it move, performed by this scene's characters.
- `camera`: copy its camera move onto this scene.
- `blocking`: a `flow_blocking` rehearsal; copy its camera path, framing, positions and timing, render the real look.
- `likeness`: the person or object to keep (a short span, 3 s or less, works best).
- `style`: only its look.

Flow sets the clip's length from the video and quotes it counted up to the trim END, not the span: 3-7 s of a clip was priced as 7 s (720p: 3 credits a second up to 10 s). For a late part, pass a LOCAL file (flow_download it first): flow-mcp cuts the part out with ffmpeg before uploading, so only the part is priced. Whether the finished clip also runs to the trim end has not been checked on a paid run yet. Up to 3 videos, never with first/last frames. A video already in the project goes in as `asset:<title>`; uploading a new one needs the user to have answered Flow's "Rights to use this video" prompt once themselves.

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
