// Previs for Flow, made locally and free, so a shot is directed before credits are spent:
//   - renderBlocking: a rough 3D rehearsal (grey stand-ins, a keyframed camera) rendered with three.js to an mp4. Fed
//     to Omni as a video ingredient (reference_videos use "blocking"), it pins the camera path, framing and timing far
//     better than words: the Higgsfield x Blender workflow (AI Border, 2026) does the same with Blender.
//   - renderStoryboard: numbered panels with shot labels, red action arrows, blue camera arrows, a legend and notes
//     (the ComfyUI storyboard workflow, 2026), or one still annotated with the same marks. Fed as a reference image.
// Both draw in a headless Chrome with a throwaway profile (never the Flow profile), like the captions.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { createRequire } from "node:module";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { chromeExecutable } from "./chrome.js";
import { FFMPEG_HINT } from "./platform.js";

const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";
const ORIGIN = "http://flow-mcp.previs";
const require = createRequire(import.meta.url);

export type Vec3 = [number, number, number];
export type Shape = "person" | "box" | "sphere" | "cylinder" | "cone" | "car" | "wall";
export interface ActorKey { t: number; at: Vec3; face?: number }
export interface Actor { name: string; shape: Shape; color?: string; size?: Vec3; keys: ActorKey[] }
export interface CameraKey { t: number; at: Vec3; look: Vec3; lens?: number }
export interface BlockingSpec {
  output: string;
  duration: number;
  aspect?: "16:9" | "9:16" | "1:1";
  actors: Actor[];
  camera: { keys: CameraKey[]; handheld?: number; ease?: "smooth" | "linear" };
  ground?: { color?: string; grid?: boolean };
  background?: string;
}

export type ArrowKind = "action" | "camera";
export interface Arrow { kind: ArrowKind; points: [number, number][]; label?: string }
export interface Mark { at: [number, number]; label: string }
export interface Panel { image?: string; shot?: string; camera?: string; action?: string; seconds?: number; arrows?: Arrow[]; marks?: Mark[] }
export interface StoryboardSpec {
  output: string;
  panels: Panel[];
  title?: string;
  notes?: string[];
  columns?: number;
  aspect?: "16:9" | "9:16" | "1:1";
  legend?: boolean;
}

/* ---------- browser ---------- */

let browser: Promise<Browser> | null = null;
let idle: NodeJS.Timeout | undefined;
function previsBrowser(): Promise<Browser> {
  clearTimeout(idle);
  // SwiftShader gives WebGL without a GPU, so the blocking renders the same on any machine.
  browser ??= chromium
    .launch({ executablePath: chromeExecutable(), headless: true, args: ["--hide-scrollbars", "--force-color-profile=srgb", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] })
    .catch((err) => {
      browser = null;
      throw err;
    });
  return browser;
}
function release(): void {
  clearTimeout(idle);
  idle = setTimeout(async () => {
    const b = await browser?.catch(() => null);
    browser = null;
    await b?.close().catch(() => {});
  }, 60_000);
  idle.unref?.();
}

const MIME: Record<string, string> = { ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".html": "text/html" };

// The page is served from a made-up origin: three.js from node_modules, local images only when named in the spec.
async function previsContext(width: number, height: number, html: string, files: Map<string, string>): Promise<BrowserContext> {
  const b = await previsBrowser();
  const ctx = await b.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const threeDir = dirname(require.resolve("three"));
  await ctx.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/page.html") return route.fulfill({ body: html, contentType: "text/html; charset=utf-8" });
    if (path.startsWith("/three/")) {
      const file = join(threeDir, basename(path));
      if (existsSync(file)) return route.fulfill({ body: readFileSync(file), contentType: "text/javascript" });
    }
    const local = files.get(path);
    if (local) return route.fulfill({ body: readFileSync(local), contentType: MIME[extname(local).toLowerCase()] ?? "application/octet-stream" });
    return route.fulfill({ status: 404, body: "" });
  });
  return ctx;
}

const SIZES = { "16:9": [1280, 720], "9:16": [720, 1280], "1:1": [960, 960] } as const;

function runFfmpeg(args: string[], input?: (stdin: NodeJS.WritableStream) => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, args, { stdio: [input ? "pipe" : "ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr?.on("data", (d) => (err = (err + d).slice(-2000)));
    p.on("error", (e: NodeJS.ErrnoException) => reject(new Error(e.code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : e.message)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${err.trim().split("\n").slice(-3).join(" ")}`))));
    if (input && p.stdin) input(p.stdin).then(() => p.stdin!.end(), (e) => { p.kill(); reject(e); });
  });
}

/* ---------- blocking ---------- */

function blockingPage(spec: BlockingSpec, width: number, height: number): string {
  const data = JSON.stringify({ ...spec, output: undefined });
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000;overflow:hidden}canvas{display:block}</style>
<script type="importmap">{"imports":{"three":"${ORIGIN}/three/three.module.js"}}</script></head><body>
<script type="module">
import * as THREE from "three";
const S = ${data};
const W = ${width}, H = ${height};
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(W, H);
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(S.background || "#b9c0c8");
scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 2.2));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(12, 20, 8); sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -40, right: 40, top: 40, bottom: -40, far: 120 });
scene.add(sun);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.MeshStandardMaterial({ color: (S.ground && S.ground.color) || "#8f8f8f", roughness: 1 }));
ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; scene.add(ground);
if (!S.ground || S.ground.grid !== false) { const g = new THREE.GridHelper(400, 200, 0x5d5d5d, 0x7a7a7a); g.position.y = 0.002; scene.add(g); }
const mat = (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.85 });
function build(a) {
  const g = new THREE.Group();
  const c = a.color || "#d8d8d8";
  const add = (geo, color, x, y, z) => { const m = new THREE.Mesh(geo, mat(color)); m.position.set(x, y, z); m.castShadow = true; m.receiveShadow = true; g.add(m); return m; };
  const [sx, sy, sz] = a.size || [];
  switch (a.shape) {
    case "person": {
      const h = sy || 1.75, k = h / 1.75;
      add(new THREE.CapsuleGeometry(0.09 * k, 0.72 * k, 4, 10), c, -0.13 * k, 0.45 * k, 0);
      add(new THREE.CapsuleGeometry(0.09 * k, 0.72 * k, 4, 10), c, 0.13 * k, 0.45 * k, 0);
      add(new THREE.CapsuleGeometry(0.06 * k, 0.6 * k, 4, 8), c, -0.32 * k, 1.12 * k, 0);
      add(new THREE.CapsuleGeometry(0.06 * k, 0.6 * k, 4, 8), c, 0.32 * k, 1.12 * k, 0);
      add(new THREE.CapsuleGeometry(0.22 * k, 0.45 * k, 4, 12), c, 0, 1.18 * k, 0);
      add(new THREE.SphereGeometry(0.13 * k, 16, 12), c, 0, 1.62 * k, 0);
      add(new THREE.BoxGeometry(0.06 * k, 0.05 * k, 0.08 * k), "#444444", 0, 1.62 * k, 0.14 * k); // nose: which way it faces
      break;
    }
    case "car": {
      const L = sz || 4.4, Wd = sx || 1.8, Ht = sy || 1.4;
      add(new THREE.BoxGeometry(Wd, Ht * 0.45, L), c, 0, Ht * 0.38, 0);
      add(new THREE.BoxGeometry(Wd * 0.9, Ht * 0.4, L * 0.5), c, 0, Ht * 0.8, -L * 0.05);
      for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        const w = add(new THREE.CylinderGeometry(Ht * 0.24, Ht * 0.24, 0.25, 18), "#222222", x * Wd * 0.5, Ht * 0.24, z * L * 0.32);
        w.rotation.z = Math.PI / 2;
      }
      break;
    }
    case "sphere": add(new THREE.SphereGeometry((sx || 1) / 2, 24, 16), c, 0, (sx || 1) / 2, 0); break;
    case "cylinder": add(new THREE.CylinderGeometry((sx || 1) / 2, (sx || 1) / 2, sy || 1, 24), c, 0, (sy || 1) / 2, 0); break;
    case "cone": add(new THREE.ConeGeometry((sx || 1) / 2, sy || 1, 24), c, 0, (sy || 1) / 2, 0); break;
    case "wall": add(new THREE.BoxGeometry(sx || 4, sy || 3, sz || 0.2), c, 0, (sy || 3) / 2, 0); break;
    default: add(new THREE.BoxGeometry(sx || 1, sy || 1, sz || 1), c, 0, (sy || 1) / 2, 0);
  }
  scene.add(g);
  return g;
}
const actors = S.actors.map((a) => ({ a, g: build(a), keys: [...a.keys].sort((p, q) => p.t - q.t) }));
const camKeys = [...S.camera.keys].sort((p, q) => p.t - q.t);
const camera = new THREE.PerspectiveCamera(40, W / H, 0.05, 1000);
const smooth = (u) => u * u * (3 - 2 * u);
// Catmull-Rom through the keys, timed linearly between them; "smooth" eases only into the first and out of the last key.
function sample(keys, t, pick, ease) {
  if (keys.length === 1) return pick(keys[0]).slice();
  const T0 = keys[0].t, T1 = keys[keys.length - 1].t;
  let tt = Math.min(T1, Math.max(T0, t));
  if (ease && T1 > T0) { const u = (tt - T0) / (T1 - T0); const e = u < 0.5 ? smooth(Math.min(1, u * 2 * 1.0)) * 0.5 : 0.5 + smooth((u - 0.5) * 2) * 0.5; tt = T0 + e * (T1 - T0); }
  let i = 0; while (i < keys.length - 2 && tt > keys[i + 1].t) i++;
  const k1 = keys[i], k2 = keys[i + 1];
  const u = k2.t > k1.t ? (tt - k1.t) / (k2.t - k1.t) : 0;
  const P0 = pick(keys[Math.max(0, i - 1)]), P1 = pick(k1), P2 = pick(k2), P3 = pick(keys[Math.min(keys.length - 1, i + 2)]);
  return P1.map((_, d) => 0.5 * (2 * P1[d] + (-P0[d] + P2[d]) * u + (2 * P0[d] - 5 * P1[d] + 4 * P2[d] - P3[d]) * u * u + (-P0[d] + 3 * P1[d] - 3 * P2[d] + P3[d]) * u * u * u));
}
const lensToFov = (mm) => (2 * Math.atan(24 / (2 * mm)) * 180) / Math.PI; // vertical FOV on a full-frame (36x24) sensor
window.renderAt = (t) => {
  for (const { g, keys } of actors) {
    const p = sample(keys, t, (k) => k.at, false);
    g.position.set(p[0], p[1], p[2]);
    if (keys.some((k) => k.face !== undefined)) {
      const f = sample(keys.map((k) => ({ ...k, face: k.face ?? 0 })), t, (k) => [k.face], false)[0];
      g.rotation.y = (f * Math.PI) / 180;
    } else if (keys.length > 1) {
      const q = sample(keys, t + 0.05, (k) => k.at, false);
      const dx = q[0] - p[0], dz = q[2] - p[2];
      if (Math.hypot(dx, dz) > 1e-4) g.rotation.y = Math.atan2(dx, dz);
    }
  }
  const ease = S.camera.ease !== "linear";
  const at = sample(camKeys, t, (k) => k.at, ease), look = sample(camKeys, t, (k) => k.look, ease);
  const lens = sample(camKeys.map((k) => ({ ...k, lens: k.lens ?? 35 })), t, (k) => [k.lens], ease)[0];
  const h = S.camera.handheld || 0;
  const n = (f, ph) => Math.sin(t * f + ph) * 0.6 + Math.sin(t * f * 2.3 + ph * 1.7) * 0.4;
  camera.position.set(at[0] + h * 0.04 * n(1.3, 1), at[1] + h * 0.03 * n(1.7, 2), at[2] + h * 0.04 * n(1.1, 3));
  camera.fov = lensToFov(lens); camera.updateProjectionMatrix();
  camera.lookAt(look[0] + h * 0.05 * n(0.9, 4), look[1] + h * 0.04 * n(1.2, 5), look[2]);
  renderer.render(scene, camera);
  return renderer.domElement.toDataURL("image/jpeg", 0.9);
};
window.ready = true;
</script></body></html>`;
}

export async function renderBlocking(spec: BlockingSpec): Promise<{ output: string; contact_sheet: string; duration: number; frames: number; size: string }> {
  const [width, height] = SIZES[spec.aspect ?? "16:9"];
  const fps = 24;
  const frames = Math.round(spec.duration * fps);
  mkdirSync(dirname(spec.output), { recursive: true });
  const ctx = await previsContext(width, height, blockingPage(spec, width, height), new Map());
  try {
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${ORIGIN}/page.html`);
    await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true, null, { timeout: 30_000 }).catch(() => {
      throw new Error(`The 3D preview did not start${errors.length ? `: ${errors[0]}` : ""}.`);
    });
    await runFfmpeg(
      ["-y", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", spec.output],
      async (stdin) => {
        for (let i = 0; i < frames; i++) {
          const url = (await page.evaluate((t) => (window as unknown as { renderAt: (t: number) => string }).renderAt(t), i / fps)) as string;
          const buf = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
          if (!stdin.write(buf)) await new Promise((r) => stdin.once("drain", r));
        }
      },
    );
  } finally {
    await ctx.close().catch(() => {});
    release();
  }
  const contact_sheet = spec.output.replace(/\.mp4$/i, "") + "-sheet.jpg";
  const every = Math.max(1 / fps, spec.duration / 8);
  await runFfmpeg(["-y", "-i", spec.output, "-vf", `fps=1/${every.toFixed(4)},scale=${width >= height ? 480 : 270}:-2,tile=4x2`, "-frames:v", "1", contact_sheet]);
  return { output: spec.output, contact_sheet, duration: frames / fps, frames, size: `${width}x${height}` };
}

/* ---------- storyboard ---------- */

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function storyboardPage(spec: StoryboardSpec, imageUrls: (string | undefined)[], single: boolean, width: number): string {
  const [pw, ph] = SIZES[spec.aspect ?? "16:9"];
  const ratio = ph / pw;
  const cols = single ? 1 : Math.max(1, Math.min(4, spec.columns ?? (spec.panels.length <= 4 ? 2 : spec.panels.length <= 6 ? 3 : 4)));
  const ink = { action: "#e0242c", camera: "#1f78ff" };
  const arrows = (p: Panel, w: number, h: number) =>
    (p.arrows ?? [])
      .map((a) => {
        const pts = a.points.map(([x, y]) => [x * w, y * h]);
        const d = pts.length > 2
          ? `M${pts[0][0]},${pts[0][1]} ` + pts.slice(1).map((q, i) => { const prev = pts[i]; const mx = (prev[0] + q[0]) / 2, my = (prev[1] + q[1]) / 2; return i === pts.length - 2 ? `Q${prev[0]},${prev[1]} ${q[0]},${q[1]}` : `Q${prev[0]},${prev[1]} ${mx},${my}`; }).join(" ")
          : `M${pts[0][0]},${pts[0][1]} L${pts[1][0]},${pts[1][1]}`;
        const last = pts[pts.length - 1];
        // Labels sit by the arrow head but stay inside the panel: right-aligned near the right edge, below near the top.
        const right = last[0] > w * 0.6;
        const ly = last[1] < h * 0.12 ? last[1] + 34 : last[1] - 10;
        const label = a.label ? `<text x="${right ? last[0] - 10 : last[0] + 10}" y="${ly}" text-anchor="${right ? "end" : "start"}" class="al" fill="${ink[a.kind]}">${esc(a.label)}</text>` : "";
        return `<path d="${d}" stroke="${ink[a.kind]}" stroke-width="${Math.max(4, w / 160)}" fill="none" stroke-linecap="round" marker-end="url(#h-${a.kind})"/>${label}`;
      })
      .join("") +
    (p.marks ?? []).map((m) => { const right = m.at[0] > 0.6; return `<circle cx="${m.at[0] * w}" cy="${m.at[1] * h}" r="${w / 70}" fill="none" stroke="${ink.action}" stroke-width="3"/><text x="${m.at[0] * w + (right ? -w / 55 : w / 55)}" y="${m.at[1] * h + 6}" text-anchor="${right ? "end" : "start"}" class="al" fill="${ink.action}">${esc(m.label)}</text>`; }).join("");
  const gap = single ? 0 : 18;
  const cellW = Math.floor((width - (single ? 0 : 48) - gap * (cols - 1)) / cols);
  const cellH = Math.round(cellW * ratio);
  const defs = `<defs>${(["action", "camera"] as const).map((k) => `<marker id="h-${k}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${ink[k]}"/></marker>`).join("")}</defs>`;
  const panelHtml = spec.panels
    .map((p, i) => {
      const img = imageUrls[i] ? `<img src="${imageUrls[i]}">` : `<div class="blank">${esc(p.action ?? "")}</div>`;
      const head = single ? "" : `<div class="head"><span class="no">${i + 1}</span><span class="shot">${esc([p.shot, p.camera].filter(Boolean).join(" · ").toUpperCase())}${p.seconds ? ` <em>${p.seconds}s</em>` : ""}</span></div>`;
      const foot = !single && p.action && imageUrls[i] ? `<div class="act">${esc(p.action)}</div>` : "";
      return `<div class="cell">${head}<div class="frame" style="width:${cellW}px;height:${cellH}px">${img}<svg width="${cellW}" height="${cellH}" viewBox="0 0 ${cellW} ${cellH}">${defs}${arrows(p, cellW, cellH)}</svg></div>${foot}</div>`;
    })
    .join("");
  const legend = spec.legend === false ? "" : `<div class="legend"><span><b style="background:${ink.action}"></b>ACTION / SUBJECT PATH</span><span><b style="background:${ink.camera}"></b>CAMERA / MOVEMENT</span></div>`;
  const notes = spec.notes?.length ? `<div class="notes"><div class="nt">NOTES</div>${spec.notes.map((n) => `<div>– ${esc(n)}</div>`).join("")}</div>` : "";
  const title = spec.title && !single ? `<div class="title">${esc(spec.title.toUpperCase())}</div>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}body{background:${single ? "transparent" : "#fbfaf7"};font-family:"Arial Narrow",Arial,sans-serif;color:#222;width:${width}px}
.sheet{padding:${single ? 0 : 24}px;display:flex;flex-direction:column;gap:14px}.title{font-size:30px;font-weight:700;letter-spacing:.06em}
.grid{display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:${gap}px}.cell{display:flex;flex-direction:column;gap:6px}
.head{display:flex;align-items:center;gap:10px;font-size:${Math.max(15, cellW / 26)}px;font-weight:700;letter-spacing:.04em}
.no{display:inline-flex;width:1.8em;height:1.8em;border:2px solid #222;border-radius:50%;align-items:center;justify-content:center}
.shot em{font-style:normal;font-weight:400;color:#666}
.frame{position:relative;border:${single ? 0 : 2}px solid #222;background:#fff;overflow:hidden}.frame img{width:100%;height:100%;object-fit:cover;display:block}
.frame svg{position:absolute;inset:0}.blank{width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:12%;text-align:center;font-size:${Math.max(16, cellW / 22)}px;color:#555}
.act{font-size:${Math.max(13, cellW / 32)}px;color:#444}.al{font:700 ${Math.max(16, cellW / 28)}px Arial,sans-serif;paint-order:stroke;stroke:#fff;stroke-width:4px}
.legend{display:flex;gap:28px;font-size:16px;font-weight:700;letter-spacing:.04em}.legend b{display:inline-block;width:38px;height:5px;margin-right:8px;vertical-align:middle}
.notes{border:2px solid #222;padding:10px 14px;font-size:16px;max-width:${Math.round(width * 0.7)}px}.nt{font-weight:700;margin-bottom:4px}
</style></head><body><div class="sheet">${title}<div class="grid">${panelHtml}</div>${single ? "" : legend}${single ? "" : notes}</div></body></html>`;
}

export async function renderStoryboard(spec: StoryboardSpec): Promise<{ output: string; panels: number; size: string; prompt_clause: string }> {
  const single = spec.panels.length === 1;
  const files = new Map<string, string>();
  const urls = spec.panels.map((p, i) => {
    if (!p.image) return undefined;
    if (!existsSync(p.image)) throw new Error(`Panel ${i + 1}: image not found: ${p.image}`);
    const path = `/img/${i}${extname(p.image).toLowerCase()}`;
    files.set(path, p.image);
    return `${ORIGIN}${path}`;
  });
  const [pw, ph] = SIZES[spec.aspect ?? "16:9"];
  const width = single ? (pw >= ph ? 1600 : 1080) : 2000;
  mkdirSync(dirname(spec.output), { recursive: true });
  const ctx = await previsContext(width, 800, storyboardPage(spec, urls, single, width), files);
  let size = "";
  try {
    const page = await ctx.newPage();
    await page.goto(`${ORIGIN}/page.html`);
    await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 20_000 }).catch(() => {
      throw new Error("A panel image could not be read (use JPEG, PNG or WEBP).");
    });
    const el = page.locator(".sheet");
    const box = await el.boundingBox();
    size = `${Math.round(box?.width ?? width)}x${Math.round(box?.height ?? 0)}`;
    await el.screenshot({ path: spec.output, type: "png", omitBackground: single });
  } finally {
    await ctx.close().catch(() => {});
    release();
  }
  const n = spec.panels.length;
  const timing = spec.panels.every((p) => p.seconds) ? ` (${spec.panels.map((p, i) => `panel ${i + 1} about ${p.seconds} s`).join(", ")})` : "";
  const prompt_clause = single
    ? "The attached image is a direction frame: the red arrows and circles show where the people and objects move and what happens there, the blue arrows show how the camera moves, and the labels say what to do. Follow them exactly, starting from the picture as it is, but the arrows, circles and labels are directions only and never appear in the video."
    : `Follow the attached storyboard sheet exactly, panel by panel in reading order (left to right, then top to bottom): ${n} shots${timing}, cutting from one panel to the next. Each panel's label gives the shot size and the camera move. Red arrows show where the people and objects move; blue arrows show how the camera moves. The figures in the panels are stand-ins for the characters and setting described in this prompt. The sheet itself - its frames, numbers, labels, arrows and notes - never appears in the video.`;
  return { output: spec.output, panels: n, size, prompt_clause };
}

/** Next free <stem>-NN.<ext> in a folder. */
export function nextName(dir: string, stem: string, ext: string): string {
  const used = existsSync(dir) ? readdirSync(dir).map((f) => Number(f.match(new RegExp(`^${stem}-(\\d+)`))?.[1] ?? 0)) : [];
  return join(dir, `${stem}-${String(Math.max(0, ...used) + 1).padStart(2, "0")}.${ext}`);
}
