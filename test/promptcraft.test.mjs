// Unit tests: the prompt flow-mcp sends to Flow, and the free pre-flight advice. Pure functions, no I/O.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DIST } from "./helpers.mjs";

const pc = await import(DIST("promptcraft.js"));
const has = (advice, re) => advice.some((a) => re.test(a));

test("speech pacing table: 2.8 words a second after the first", () => {
  assert.deepEqual([4, 6, 8, 10, 12, 15].map(pc.wordsFit), [8, 14, 19, 25, 30, 39]);
  assert.equal(pc.secondsFor(16), 7);
  assert.equal(pc.spokenWords('She says "We made it, finally." and smiles.'), 4);
});

test("video prompts get the no-text, one-shot and spoken-words clauses", () => {
  const p = pc.composePrompt({ prompt: 'He says "Hello there." Wind, low sun.', duration: 4 });
  assert.match(p, /^NO SUBTITLES/);
  assert.match(p, /ONE CONTINUOUS SHOT/);
  assert.match(p, /Only the quoted words are spoken/);
  assert.match(p, /never written\.$/);
  assert.doesNotMatch(pc.composePrompt({ prompt: "x", cuts: true }), /ONE CONTINUOUS SHOT/);
  assert.doesNotMatch(pc.composePrompt({ prompt: 'A sign reads "OPEN".', on_screen_text: true }), /NO SUBTITLES|Only the quoted/);
  assert.equal(pc.composePrompt({ type: "image", prompt: "A red fox in snow" }), "A red fox in snow.");
});

test("each video reference use becomes one explicit sentence", () => {
  const one = pc.composePrompt({ prompt: "Make it snow.", reference_videos: [{ video: "asset:x", use: "edit" }] });
  assert.match(one, /EDIT THE ATTACHED VIDEO: keep its people/);
  const two = pc.composePrompt({ prompt: "A dancer. Wind.", reference_videos: [{ video: "a.mp4", use: "motion" }, { video: "b.mp4", use: "camera" }] });
  assert.match(two, /people in the first attached video/);
  assert.match(two, /camera movement of the second attached video/);
  assert.match(pc.composePrompt({ prompt: "x", reference_videos: [{ video: "a.mp4", use: "blocking" }] }), /rough 3D rehearsal/);
});

test("a well-written scene gets no advice", () => {
  const advice = pc.adviseScene({ prompt: '0-1 s: he looks up. 1-4 s: he says "We made it, finally." Low warm sun from frame left, long shadows. Wind and gulls, no music.', duration: 4 });
  assert.deepEqual(advice, []);
});

test("advice catches what usually goes wrong", () => {
  assert.ok(has(pc.adviseScene({ prompt: 'She says "This is the only coffee I drink before nine, and honestly it changed my mornings." Kitchen hum, morning light.', duration: 4 }), /spoken words in a 4 s clip/));
  assert.ok(has(pc.adviseScene({ prompt: "A fox trots across snow at dawn, soft light.", duration: 5 }), /what we hear/));
  assert.ok(has(pc.adviseScene({ prompt: "A woman jogs along a promenade. Footsteps and gulls.", duration: 6 }), /how the shot is lit/));
  const many = pc.adviseScene({ prompt: "Five dancers spin, she is never holding the phone, a clear straw, he turns left. Music, neon light.", duration: 6 });
  for (const re of [/merged/, /Naming a device/, /clear straw/, /sliding sideways/]) assert.ok(has(many, re), String(re));
  const refs = pc.adviseScene({ prompt: "She walks in. Rain. Dim light.", reference_images: ["a.png", "b.png"], first_frame: "c.png" });
  assert.ok(has(refs, /OR first\/last frames/) && has(refs, /what each one is for/));
  assert.ok(has(pc.adviseScene({ prompt: 'A sign reads "営業中". Street noise, night.', on_screen_text: true }), /Latin alphabet/));
});

test("video reference advice: trim end pricing, frames, model, blocking words", () => {
  const asset = pc.adviseScene({ prompt: "Make it snow. Cold light.", reference_videos: [{ video: "asset:clip", from: 3, to: 7, use: "edit" }] });
  assert.ok(has(asset, /priced as 7 s, not 4.0 s/));
  assert.equal(pc.clipSeconds({ prompt: "x", reference_videos: [{ video: "asset:c", from: 3, to: 7 }] }), 7);
  assert.equal(pc.clipSeconds({ prompt: "x", reference_videos: [{ video: "C:/c.mp4", from: 3, to: 7 }] }), 4);
  const bad = pc.adviseScene({ prompt: "A cat jumps. Purring.", model: "Veo 3.1 - Lite", duration: 8, first_frame: "x.png", reference_videos: [{ video: "c.mp4" }] });
  for (const re of [/Ingredients mode/, /Only the Omni/, /duration is ignored/, /has no `use`/]) assert.ok(has(bad, re), String(re));
  const blk = pc.adviseScene({ prompt: "Mara jogs. Gulls.", reference_videos: [{ video: "a.mp4", use: "blocking" }] });
  for (const re of [/stand-in really is/, /camera_text/, /which way each person faces/, /light_text/]) assert.ok(has(blk, re), String(re));
});

test("storyboard files: missing clause, missing cuts, used as first frame", () => {
  assert.ok(has(pc.adviseScene({ prompt: "Nina sneaks to the fridge. Fridge hum, dim light.", reference_images: ["/x/storyboard-01.png"] }), /never mentions it/));
  assert.ok(has(pc.adviseScene({ prompt: "x. Rain. Night.", first_frame: "/x/direction.png" }), /arrows and labels in the video/));
});

test("edits: keep-the-rest clause once, compound edits flagged", () => {
  assert.match(pc.composeEditPrompt("remove the cup"), /Keep everything else exactly the same/);
  assert.equal(pc.composeEditPrompt("Remove the cup, keep everything else the same."), "Remove the cup, keep everything else the same.");
  assert.equal(pc.adviseEdit("change the sky to sunset and add a dog and remove the bench").length, 1);
});

test("extensions: carry-on clause, and advice on re-describing, cuts, camera, endings and state", () => {
  const p = pc.composeExtendPrompt("She slows to a walk and stops at the railing");
  assert.match(p, /continues the clip directly from its last frame/);
  assert.match(p, /ONE CONTINUOUS SHOT/);
  assert.match(p, /NO TEXT ON SCREEN/);
  const good = pc.adviseExtend("Her jacket is still zipped. She slows to a walk and stops at the railing; the camera keeps tracking backwards at her pace. Footsteps and gulls.", 4);
  assert.deepEqual(good, []);
  const bad = pc.adviseExtend("Cut to a close-up of her face in a wide stone promenade, photoreal, cinematic. She keeps running.", 4, { camera_at_continue: "The camera pans or tracks left" });
  for (const re of [/only what happens NEXT/, /same shot carrying on/, /SAME way it moves/, /ONE action with an end/, /Name the sound/, /already true/]) assert.ok(has(bad, re), String(re));
  assert.ok(has(pc.adviseExtend('Still smiling, she says "We made it, finally, after all those early mornings together." and stops. Camera holds. Gulls.', 3), /spoken words in 3 s/));
});
