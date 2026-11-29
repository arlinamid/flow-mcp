// Local features that never touch Flow: the previs renderers (headless Chrome + ffmpeg), the camera and light words, a
// finishing tool, and the Studio server's security behaviour.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DIST, hasChrome, hasFfmpeg, makeClip, scratch } from "./helpers.mjs";

const s = scratch("local");
Object.assign(process.env, { FLOW_MCP_HOME: s.home, FLOW_MCP_OUTPUT: s.out, FLOW_MCP_PORT: s.port });
const pv = await import(DIST("previs.js"));
const ffmpeg = hasFfmpeg(), chrome = hasChrome();

const runner = {
  duration: 4,
  actors: [{ name: "Mara", shape: "person", keys: [{ t: 0, at: [0, 0, 0] }, { t: 4, at: [0, 0, -12] }] }],
  camera: { keys: [{ t: 0, at: [0.5, 15, 3], look: [0, 0, -1], lens: 24 }, { t: 2, at: [0.3, 1.3, -2], look: [0, 1.2, -9], lens: 35 }, { t: 4, at: [2.6, 1.5, -16.5], look: [0, 1.3, -12], lens: 50 }] },
  light: { preset: "golden", from: [4, 3, -30] },
};

test("camera_text describes the move from the keyframes", () => {
  const t = pv.describeCamera({ ...runner, output: "" });
  assert.match(t, /^CAMERA, one continuous move over 4 s/);
  assert.match(t, /overhead/);
  assert.match(t, /cranes down/);
  assert.match(t, /directly behind Mara/);
  assert.match(t, /front three-quarter on Mara's right/);
});

test("light_text says where the light falls against the camera", () => {
  const t = pv.describeLight({ ...runner, output: "" });
  assert.match(t, /golden hour/);
  assert.match(t, /At the start it is a backlight/);
  assert.match(t, /by the end it is a (three-quarter )?front light/);
  const side = pv.describeLight({ ...runner, output: "", light: { preset: "day", from: [30, 20, 0] }, camera: { keys: [{ t: 0, at: [0, 1.6, 5], look: [0, 1.4, 0] }] } });
  assert.match(side, /stays a side light from frame right/);
});

test("blocking rehearsal renders an mp4, a contact sheet and both texts", { skip: (!chrome || !ffmpeg) && "needs Chrome and ffmpeg" }, async () => {
  const r = await pv.renderBlocking({ ...runner, output: join(s.out, "Previs", "blocking-01.mp4") });
  assert.equal(r.frames, 96);
  assert.ok(existsSync(r.output) && statSync(r.output).size > 20000);
  assert.ok(existsSync(r.contact_sheet));
  assert.match(r.camera_text, /^CAMERA/);
  assert.match(r.light_text, /^LIGHT/);
});

test("storyboard sheet and direction frame, with light lines in the clause", { skip: (!chrome || !ffmpeg) && "needs Chrome and ffmpeg" }, async () => {
  const still = join(s.base, "still.png");
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.env.FLOW_MCP_FFMPEG ?? "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360", "-frames:v", "1", still]);
  const sheet = await pv.renderStoryboard({
    output: join(s.out, "Previs", "storyboard-01.png"),
    panels: [
      { image: still, shot: "wide", camera: "push in", seconds: 3, light: "night, one cold window", arrows: [{ kind: "action", points: [[0.2, 0.8], [0.6, 0.7]] }] },
      { shot: "close up", camera: "static", seconds: 2, action: "the floor creaks", light: "warm lamp from frame right" },
    ],
    notes: ["quiet"],
  });
  assert.ok(existsSync(sheet.output));
  assert.match(sheet.prompt_clause, /panel by panel/);
  assert.match(sheet.prompt_clause, /panel 1: night, one cold window; panel 2: warm lamp from frame right/);
  const frame = await pv.renderStoryboard({ output: join(s.out, "Previs", "direction.png"), panels: [{ image: still, light: "low warm sun from frame left", marks: [{ at: [0.5, 0.5], label: "here" }] }] });
  assert.match(frame.prompt_clause, /direction frame/);
  assert.match(frame.prompt_clause, /The light: low warm sun from frame left\.$/);
});

test("flow_grade measures, renders and reports", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const { grade } = await import(DIST("studio/grade.js"));
  const clip = makeClip(join(s.base, "grade-me.mp4"));
  const r = await grade({ video: clip, look: "warm", strength: 0.5 });
  assert.ok(existsSync(r.output));
  assert.ok(r.before.frames > 0 && r.after.frames > 0);
  assert.ok(r.applied.some((a) => /look: Warm/.test(a)));
});

// ---- the Studio server: token gate, host check, ranges, the panel API ----
let base, token;
before(async () => {
  const { LocalCore } = await import(DIST("core.js"));
  const { startServer, studioUrl, TOKEN_FILE } = await import(DIST("server.js"));
  const core = new LocalCore();
  core.status = async () => ({ flow: { signedIn: true, inProject: true }, jobs: [] });
  const role = await startServer(core);
  assert.equal(role, "owner");
  const url = new URL(studioUrl());
  base = `${url.protocol}//${url.host}`;
  token = url.searchParams.get("token");
  assert.equal(readFileSync(TOKEN_FILE, "utf8").trim(), token);
});

test("the page and the API need the token; a foreign Host is refused", async () => {
  assert.equal((await fetch(base + "/")).status, 401);
  assert.equal((await fetch(`${base}/?token=${token}`)).status, 200);
  assert.equal((await fetch(base + "/api/status", { method: "POST", body: "{}" })).status, 401);
  const ok = await fetch(base + "/api/status", { method: "POST", headers: { "x-flow-token": token, "content-type": "application/json" }, body: "{}" });
  assert.equal(ok.status, 200);
  const { request } = await import("node:http");
  const status = await new Promise((done) => {
    const req = request(base + "/api/health", { headers: { host: "evil.example:80" } }, (res) => done(res.statusCode));
    req.end();
  });
  assert.equal(status, 403);
});

test("media ranges: a valid range is 206, a bad one 416", async () => {
  const file = join(s.out, "range.bin");
  writeFileSync(file, Buffer.alloc(1000, 7));
  const media = `${base}/media?token=${token}&path=${encodeURIComponent(file)}`;
  const good = await fetch(media, { headers: { range: "bytes=0-99" } });
  assert.equal(good.status, 206);
  assert.equal((await good.arrayBuffer()).byteLength, 100);
  assert.equal((await fetch(media, { headers: { range: "bytes=500-100" } })).status, 416);
  assert.equal((await fetch(media, { headers: { range: "bytes=5000-" } })).status, 416);
});

test("the panel API: post, read, mark", async () => {
  const api = (m, body) => fetch(`${base}/api/${m}`, { method: "POST", headers: { "x-flow-token": token, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const posted = await api("panel_post", { kind: "suggestion", text: "Warmer light in shot 3", context: { tab: "shots" } });
  assert.equal(posted.status, "open");
  const reply = await api("panel_reply", { reply_to: posted.id, text: "Done", proposal: { tab: "shots", mode: "append", scenes: [{ prompt: "A new shot, low warm light." }] } });
  const msgs = await api("panel_messages", {});
  assert.ok(msgs.messages.some((m) => m.id === reply.id));
  assert.equal((await api("panel_mark", { id: reply.id, status: "dismissed" })).status, "dismissed");
});
