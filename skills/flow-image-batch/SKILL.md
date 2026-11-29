---
name: flow-image-batch
description: Make many images at once in Google Flow through flow-mcp - storyboards, keyframes, product stills, character sheets - for free, in scene order, with consistent characters. Use when the user wants several images, a storyboard, a set of stills, or images to use as video keyframes.
---

# Image batches with flow-mcp (0 credits)

## Pick the route
- **Up to 50 images, fast:** `flow_agent_images` with `project` and `scenes` (one description per image, in order). Flow's agent renders them in parallel, and the batch comes down as ONE ZIP through a Flow collection named `<folder>-<job id>`. The agent rewords prompts, so it is less exact.
- **A few images, exact wording or techniques:** `flow_generate` with scenes of `type: "image"` (paced, one at a time, each prompt used as written).

## Keep a story on-model
- `references`: characters, places and objects, each with a short name, attached once to the agent's composer (absolute image path or `asset:<title>`).
- `scene_references`: which scenes use which references.
- Do NOT use a style reference for cut-outs on plain green: the agent copies the reference's background and props whatever the words say. Cut-outs go without references.
- Repeat the full description of a recurring character in every scene anyway.

## Run it
1. `flow_status` first.
2. Call the tool; it returns a job id. `flow_wait` until `finished` is true.
3. If the note says `still failed: scene ...`, call `flow_retry` with the job id: only those images are made again, under their own scene numbers.
4. If the collection download stops, the job fails without regenerating: `flow_download` with `collection` fetches the images as one ZIP.

## Use the results
Stills make free first and last frames for video (`first_frame` / `last_frame` in `flow_generate`): plan shots as stills, get the user's OK, then spend credits on motion.
