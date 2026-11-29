# Storyboard sheet → four-shot clip

Free Nano Banana panels go onto an annotated storyboard sheet. With that sheet as its only reference, Flow cuts one clip into four shots, exactly on the panels' timings.

| | |
|---|---|
| Model | Omni 1.2 Flash, 11 s, 360p, 16:9, `cuts: true` |
| Cost | **12 credits** (panels and sheet: 0) |
| Generation | 108 s |
| Result | 4 shots, cut at 3.0 / 5.0 / 8.0 s (the panel seconds 3/2/3/3). Each shot has its panel's framing and camera move, and nothing of the sheet appears in the picture. |

![The storyboard sheet](storyboard.jpg)

![The clip, two frames a second](clip-frames.jpg)

## Files

- [`storyboard.jpg`](storyboard.jpg): the sheet `flow_storyboard` made. The original is a PNG; this copy is smaller.
- [`nanobanana-sheet.jpg`](nanobanana-sheet.jpg): the quick alternative, a whole sheet drawn by Nano Banana 2.1 in one image.
- [`clip.mp4`](clip.mp4): the finished clip. [`clip-frames.jpg`](clip-frames.jpg) shows two frames a second.
- [`storyboard.json`](storyboard.json): the exact `flow_storyboard` arguments.

## Steps

**1. Panels (free, about 3 minutes for four).** Run `flow_agent_images` with four scenes in one style. Each scene says what happens, then ends with:

> Black and white pencil storyboard sketch on plain white paper, loose confident lines and light hatching, the person drawn as a simple faceless wooden-mannequin figure, clear readable composition, no text, no letters, no numbers, no arrows, no panel border.

The four panels:
1. The figure on a rooftop at dusk, holding a paper lantern.
2. Hands lighting the flame.
3. A low angle as she lets go.
4. An extreme wide high above the city.

**2. Sheet (free, 1.6 s).** Run `flow_storyboard` with [`storyboard.json`](storyboard.json). Each panel carries:
- its shot size and camera move ("LOW ANGLE · TILT UP");
- its length in seconds;
- a line of action;
- red action arrows, blue camera arrows, and circled marks.

The notes box holds the mood. The tool returns the PNG and a `prompt_clause`.

**3. Clip (12 credits).** Run `flow_generate` with one video scene:
- `reference_images`: the sheet.
- `cuts: true`, `duration: 11` (the panels' seconds added up), `resolution: "360p"`.
- The prompt: first the real look (a young woman in a mustard cardigan on a city rooftop at dusk, a white paper sky lantern, the sound), then the `prompt_clause` word for word:

> Follow the attached storyboard sheet exactly, panel by panel in reading order (left to right, then top to bottom): 4 shots (panel 1 about 3 s, panel 2 about 2 s, panel 3 about 3 s, panel 4 about 3 s), cutting from one panel to the next. Each panel's label gives the shot size and the camera move. Red arrows show where the people and objects move; blue arrows show how the camera moves. The figures in the panels are stand-ins for the characters and setting described in this prompt. The sheet itself - its frames, numbers, labels, arrows and notes - never appears in the video.

## What was learned

- **Panel timings hold.** The cuts landed on the panel seconds, and every shot took its panel's shot size and camera move.
- **State changes need words.** The panels show no state, so a change between them must be written in the prompt. The lantern already glowed in shot 1 because nothing said it stays dark until it is lit in shot 2.
- **One-image sheets work.** Nano Banana 2.1 can draw the whole sheet in one free image when the prompt spells out every panel's caption, content and arrows. The captions came out right, but one panel had an extra hand and another lost its high angle. It's fine as a draft; `flow_storyboard` is the exact route.
- **Reference, not first frame.** Attach a sheet or an annotated frame as a reference, never as `first_frame`, or its arrows end up in the video.
