# Writing clips that Flow renders well

Each rule below cost real credits to learn.

## Shape of a clip
- One continuous shot, one camera move, named explicitly (static locked-off, slow push-in, orbit, crane up, handheld).
- ONE specific action with a beginning and an end (a switch clicked off, one leap, one decisive pull), with the person's face in frame. A continuous activity ("working a knot", "wandering") loops aimless fidgeting for the whole clip.
- Size the clip to its words and action (Omni 1.2 Flash: any length 3-15 s; past 10 s every second costs double).
- For vertical video set `aspect_ratio: "9:16"` on every scene.

## Dialogue and timing
- Put every spoken line inside a second-by-second timeline, with its order against the actions: `0.0-1.2 s: she says "Watch this." with her hands still; 1.2-2.5 s: only after saying it, she taps the lamp`. A separate dialogue block lets the model pick the order.
- A line that refers to something ("Downhill!", "Look at the sea") needs a picture instruction at the same second that makes it visible, written from the camera's side.
- flow-mcp tells Flow never to burn in subtitles. Set `on_screen_text: true` only for a real sign or title in the picture.

## Things video models break
- Products turned end over end or upside down: the cap jumps to the other end. Keep orientation fixed ("the lid stays at the top in every frame").
- Liquid going up a clear straw never shows: use an opaque straw or drink from the rim.
- Many small moving pieces (confetti, sparks, debris), crowds, things thrown or caught, props passing between hands, vehicles turning, text.
- A turn while the camera travels with the subject reads as sliding sideways. Keep them going straight and change the place around them, named from the clip's first second with no time ("the lane levels out into a small morning market"). A new place given a time mid-clip comes back as a hard cut.
- Naming an unwanted object, even to exclude it, puts it in the picture. Describe the camera instead ("a fixed camera at her eye level, about 70 cm away").

## Continuity between clips
- A clip continued from the previous last frame must keep the camera moving the same way (if clip 1 ends drifting back, say "keeps drifting very slowly backwards, exactly as it already is").
- Decide how clips join before writing them: a continuous take (the person moves into each new position on screen) or a deliberate jump cut. Tell the user which.
- `flow_continue` continues a clip already in Flow: `mode: "exact"` opens on the real last frame (invisible join, attached characters ignored); `mode: "likeness"` keeps a character locked with an approximate opening frame. Flow cannot do both.
- `outfit` on a scene keeps a character's face and build but takes the clothes from the scene.
