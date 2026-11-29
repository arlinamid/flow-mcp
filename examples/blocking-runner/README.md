# Blocking rehearsal → one-take clip

A free 3D rehearsal sets the camera path. Flow then renders the real shot, with a drawn character, in one continuous take.

| | |
|---|---|
| Model | Omni 1.2 Flash, 8 s, 360p, 16:9 |
| Cost | **8 credits** (Flow's quote, read after the video was attached) |
| Generation | 162 s |
| Result | follows the rehearsal second by second, one continuous shot, no cuts |

![Rehearsal, first try, rerun](compare.jpg)

*Rows, one frame a second: the rehearsal; the first try (front and back mirrored); the rerun with `camera_text` and a facing sentence.*

## Files

- [`rehearsal.mp4`](rehearsal.mp4): the `flow_blocking` render. [`rehearsal-frames.jpg`](rehearsal-frames.jpg) is its contact sheet.
- [`mara.jpg`](mara.jpg): the character portrait, drawn by Nano Banana 2.1 for 0 credits.
- [`clip.mp4`](clip.mp4): the finished clip.
- [`blocking.json`](blocking.json), [`generate.json`](generate.json): the exact tool arguments.

## Steps

**1. Character (free).**

```json
flow_character {
  "name": "Mara",
  "aspect_ratio": "3:4",
  "describe": "Photoreal full-body portrait of a fictional runner: a woman in her late twenties, athletic build, light brown skin, dark brown hair in a high ponytail, a coral-red running jacket, black running tights, white running shoes, standing relaxed on a plain light grey background, soft even light."
}
```

Draw the character from a description. Flow can refuse every video made from an uploaded photo of a real-looking person ("prominent people").

**2. Rehearsal (free, local, about 27 s).** Call `flow_blocking` with [`blocking.json`](blocking.json):

- A mannequin named Mara runs 24 m straight down a promenade. Benches, lamp posts, a railing and the river are boxes and cylinders.
- The camera has four keys. It starts overhead at 15 m behind her on a 24 mm lens and cranes down behind her. It then swings to her right side, in profile, and ends front three-quarter on a 50 mm lens.
- Look at the returned contact sheet before using it. The orange plate marks the mannequin's front.

`flow_blocking` also returns `camera_text`, the move in cinematographer's words, computed from the keys:

> CAMERA, one continuous move over 8 s. At 0 s: extreme wide shot, overhead, looking almost straight down, 15.0 m up, directly behind Mara, on a 24 mm lens; Mara is moving away from the camera. 0-3 s: it cranes down 14 m, pushes in closer, keeping pace with Mara … ending full shot … directly behind Mara, on a 35 mm lens. 3-5.5 s: it arcs about 70 degrees around Mara … on Mara's right side, in profile. 5.5-8 s: it arcs about 75 degrees around Mara … front three-quarter on Mara's right, on a 50 mm lens; Mara is coming toward the camera.

**3. Clip (8 credits).** Call `flow_generate` with [`generate.json`](generate.json):

- `reference_images`: `["asset:Mara"]`.
- `reference_videos`: the rehearsal with `use: "blocking"`.
- Prompt, in this order:
  1. The full look: who, where, light, sound.
  2. What each stand-in really is.
  3. One sentence on which way Mara faces the camera at the start and at the end.
  4. `camera_text`.

Run `flow_prompt_check` on the same scene first. It flags a blocking prompt that is missing the camera words or the facing sentence.

## What was learned

- **First try: mirrored.** The prompt had the look but neither the camera words nor the facing sentence, and the mannequin's front was only a small dark nose. The clip kept the camera path's shape, the setting and the character, but mirrored front and back. She ran toward the camera where the mannequin ran away.
- **Rerun: matched.** It used the same scene with three changes:
  - the orange front on the mannequin;
  - `camera_text` in the prompt;
  - the facing sentence.

  It matched the rehearsal at every second.
- **The recipe:** rehearsal video + `camera_text` + facing sentence + the full look.
- **Length and price:** a video ingredient sets the clip's length ("Length based on ingredient"). The price is counted to the trim end, here 8 s = 8 credits at 360p.
- **Combining ingredients:** a character image and a video can be attached together.
- **Uploading:** an uploaded video meets Flow's "Rights to use this video" question. You answer it yourself in the Flow window, and flow-mcp waits up to 2 minutes for you. A video already in the project can be passed as `asset:<title>` instead.
