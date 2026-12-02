import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CACHE_DIR as CAPTIONS_DIR } from "./captions.js";
import { HOME_DIR } from "./chrome.js";
import { OUTPUT_ROOT, shapes, type Core } from "./core.js";

export const PORT = Number(process.env.FLOW_MCP_PORT ?? 8787);
export const TOKEN_FILE = join(HOME_DIR, "token");
const UPLOAD_DIR = join(HOME_DIR, "uploads");
const STUDIO_HTML = fileURLToPath(new URL("../studio/index.html", import.meta.url));
const MAX_UPLOAD = 200 * 1024 * 1024;
// Told to clients in /api/health, so one whose owner is older can say so instead of "Not found." (seen 2026-12-01: an
// owner started before flow_projects existed answered every new tool with a bare 404).
const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const STARTED = new Date().toISOString();
// When the code this process runs was built: dist/server.js as it was when the process started. flow_update compares
// it with the file on disk now, so an owner left running from an older build can be told apart from a current one.
const THIS_FILE = fileURLToPath(import.meta.url);
export const BUILT = statSync(THIS_FILE).mtime.toISOString();
export const builtOnDisk = (): string | undefined => (existsSync(THIS_FILE) ? statSync(THIS_FILE).mtime.toISOString() : undefined);

// What kind of process owns the port: the background owner (dist/owner.js), an app's own MCP process, or the
// standalone Studio. Only the background owner may simply exit when it hands over.
export type OwnerKind = "daemon" | "app" | "studio";
export type Health = { name?: string; version?: string; pid?: number; started?: string; built?: string; kind?: OwnerKind };

// The port this process serves, while it owns it. Calls in progress and the last request of any kind decide whether
// the owner may hand over (never in the middle of a call) and when an idle background owner may stop.
const owned: { server?: ReturnType<typeof createServer>; kind: OwnerKind; core?: Core; inflight: number; lastRequest: number } = {
  kind: "app",
  inflight: 0,
  lastRequest: Date.now(),
};
const releaseHooks: Array<() => void> = [];
/** Called once this process has handed the port to a newer one (a background owner exits; an app's process becomes a client). */
export const onRelease = (fn: () => void) => void releaseHooks.push(fn);
export const ownsPort = () => Boolean(owned.server?.listening);
export const lastRequestAt = () => owned.lastRequest;
const queueIdle = () => (owned.core as { isIdle?: () => boolean } | undefined)?.isIdle?.() ?? true;
/** No job queued or generating and no call in progress (the handing-over request itself is not counted). */
export const ownerIdle = () => queueIdle() && owned.inflight === 0;

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".gif": "image/gif",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
};

const json = (res: ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        fail(new Error("Body too large."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

const inside = (file: string, dir: string) => resolve(file).startsWith(resolve(dir) + sep);

// One byte range from a Range header (RFC 9110 14.1.2): "a-b", "a-" or the suffix "-n". null = unsatisfiable (416);
// undefined = no usable single range, so the whole file is sent (a server may ignore a Range it does not support).
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const m = header?.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return undefined;
  if (!m[1]) {
    const suffix = Number(m[2]);
    return suffix > 0 && size > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start < size && start <= end ? { start, end } : null;
}

function sendMedia(req: IncomingMessage, res: ServerResponse, file: string) {
  if (!(inside(file, OUTPUT_ROOT) || inside(file, UPLOAD_DIR) || inside(file, CAPTIONS_DIR)) || !existsSync(file)) return json(res, 404, { error: "Not found." });
  const { size } = statSync(file);
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  // A bad Range used to reach createReadStream with a negative length and kill the process, MCP server included (#48).
  const range = parseRange(req.headers.range, size);
  if (range === null) return void res.writeHead(416, { "content-range": `bytes */${size}` }).end();
  const stream = range ? createReadStream(file, range) : createReadStream(file);
  stream.on("error", () => res.destroy());
  if (range) res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": range.end - range.start + 1 });
  else res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
  stream.pipe(res);
}

// The token outlives a restart, so a panel opened once (the cookie) or a saved link keeps working. Anything that can
// read ~/.flow-mcp/token could already drive the API; what the token stops is other web pages and local HTTP clients.
function loadToken(): string {
  const saved = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : "";
  return /^[0-9a-f]{48}$/.test(saved) ? saved : randomBytes(24).toString("hex");
}

// The link that opens the panel: the token in the address once, after which the page keeps it in a cookie.
export function studioUrl(): string {
  const token = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : "";
  return `http://127.0.0.1:${PORT}/${token ? `?token=${token}` : ""}`;
}

const cookieToken = (req: IncomingMessage) => req.headers.cookie?.match(/(?:^|;\s*)flow_token=([0-9a-f]+)/)?.[1];

const LOCKED_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Flow Studio</title><body style="font:17px/1.5 system-ui,sans-serif;max-width:34em;margin:12vh auto;padding:0 16px">
<h1 style="font-size:24px">Flow Studio needs its link</h1>
<p>This panel only opens from its own link, so other web pages cannot reach it. To get the link:</p>
<ul><li>double-click <b>Flow Studio</b> in the flow-mcp folder, which opens it for you, or</li>
<li>ask your assistant to run <code>flow_status</code>: its <code>studio</code> field is the link.</li></ul>
<p>After that this browser remembers it, and plain <code>127.0.0.1:${PORT}</code> works again.</p></body>`;

export type ServerRole = "owner" | "client" | "none";

// Serves the Studio panel and a JSON API on localhost. Returns "client" when another flow-mcp process already
// owns the port (that process owns the Flow tab and the queue), "none" when the port is taken by something else.
export async function startServer(core: Core, opts: { kind?: OwnerKind } = {}): Promise<ServerRole> {
  mkdirSync(UPLOAD_DIR, { recursive: true });
  const token = loadToken();
  const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

  const server = createServer(async (req, res) => {
    try {
      // The Host check blocks DNS-rebinding; the token blocks other local pages from driving the queue.
      if (!allowedHosts.has(req.headers.host ?? "")) return json(res, 403, { error: "Bad host." });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      owned.lastRequest = Date.now();
      if (req.method === "GET" && url.pathname === "/api/health") return json(res, 200, { name: "flow-mcp", version: VERSION, pid: process.pid, started: STARTED, built: BUILT, kind: owned.kind } satisfies Health);
      if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
      if (req.method === "GET" && url.pathname === "/") {
        // The page carries the token, so it only goes to someone who already has it (#48: it was served to anyone
        // who could reach the port).
        if (url.searchParams.get("token") !== token && cookieToken(req) !== token) {
          res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          return res.end(LOCKED_PAGE);
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "set-cookie": `flow_token=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
        });
        return res.end(readFileSync(STUDIO_HTML, "utf8").replace("__FLOW_TOKEN__", token));
      }

      const given = req.headers["x-flow-token"] ?? url.searchParams.get("token");
      if (given !== token) return json(res, 401, { error: "Missing or wrong token." });

      if (req.method === "GET" && url.pathname === "/media") return sendMedia(req, res, url.searchParams.get("path") ?? "");

      // Hand the port to a fresh owner started from the code on disk now (flow_update). Refused while a job is queued or
      // generating or another call is in progress: stopping mid-job could lose a clip that is already paid for.
      if (req.method === "POST" && url.pathname === "/api/handoff") {
        const to = await handOff();
        json(res, 200, { from: { pid: process.pid, built: BUILT }, to });
        return void res.on("finish", released);
      }

      if (req.method === "POST" && url.pathname === "/api/upload") {
        const name = basename(url.searchParams.get("name") ?? "upload").replace(/[^\w.-]+/g, "_");
        const path = join(UPLOAD_DIR, `${randomBytes(4).toString("hex")}-${name}`);
        writeFileSync(path, await readBody(req, MAX_UPLOAD));
        return json(res, 200, { path });
      }

      const method = url.pathname.match(/^\/api\/(\w+)$/)?.[1] as keyof Core | undefined;
      if (req.method === "POST" && method && typeof core[method] === "function") {
        owned.inflight++;
        try {
          const raw = (await readBody(req, 1024 * 1024)).toString() || "{}";
          const shape = (shapes as Record<string, z.ZodRawShape>)[method];
          const args = shape ? z.object(shape).parse(JSON.parse(raw)) : undefined;
          return json(res, 200, await (core[method] as (a: unknown) => Promise<unknown>)(args));
        } finally {
          owned.inflight--;
          owned.lastRequest = Date.now();
        }
      }
      // An /api/<method> this process does not have: the caller is newer than this owner. Say so in words.
      if (method) return json(res, 404, { error: "Not found.", unknown_method: method, owner: { version: VERSION, pid: process.pid, started: STARTED } });
      json(res, 404, { error: "Not found." });
    } catch (err) {
      if (res.headersSent) return void res.destroy();
      const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : err instanceof Error ? err.message : String(err);
      json(res, 400, { error: message });
    }
  });

  // A delivery or a blocking render can take minutes; Node's default 5-minute request timeout would cut the panel off
  // mid-render while the work carries on.
  server.requestTimeout = 0;
  const listening = await new Promise<boolean>((ok) => {
    server.once("error", () => ok(false));
    server.listen(PORT, "127.0.0.1", () => ok(true));
  });
  if (listening) {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
    Object.assign(owned, { server, kind: opts.kind ?? "app", core, lastRequest: Date.now() });
    return "owner";
  }
  // The port is taken. Who has it matters enormously: becoming a second LOCAL core means two processes drive the same
  // Flow tab with separate queues, which is how a shot got generated and charged twice while flow_status reported an
  // empty queue (2026-09-20). Claude Desktop starts several of these at once and the owner is often still booting, or
  // busy inside a Playwright call, so one 2 s health check timing out proves nothing.
  for (let attempt = 0; attempt < 8; attempt++) {
    const other = (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
      (r) => r.json(),
      () => null,
    )) as { name?: string } | null;
    if (other?.name === "flow-mcp") return "client";
    // A valid answer from something that is NOT us means the port belongs to an unrelated program, and driving Flow
    // locally is safe.
    if (other) return "none";
    await new Promise((r) => setTimeout(r, 1500));
  }
  // Never confirmed, but something holds the port and it is most likely a busy sibling. Defer to it: a client whose
  // calls fail loudly is far better than a second process silently spending the user's credits.
  return "client";
}

// ---- Handing the port over -------------------------------------------------------------------------------------------
// The successor is a background owner (dist/owner.js) started from whatever is built on disk now, so new code takes over
// the Flow tab without any app restarting. This process stops listening first (the port must be free for the successor
// to bind it), waits for the successor to answer, and listens again if it never does: the port is never left empty.
let handing: Promise<Health> | undefined;

export function handOff(): Promise<Health> {
  return (handing ??= (async () => {
    const server = owned.server;
    if (!server?.listening) throw new Error("This process does not own the flow-mcp port, so it has nothing to hand over.");
    if (!queueIdle()) throw new Error("Jobs are queued or generating in Flow. The Flow driver restarts on the new code once the queue is empty: call again then.");
    if (owned.inflight > 0) throw new Error(`${owned.inflight} call(s) are still running on the Flow driver (a download, a character, a wait...). Try again in a moment.`);
    const { startOwner } = await import("./daemon.js");
    // close() frees the port at once; its callback waits for every open connection, the hand-over request included, so
    // waiting for it would deadlock. Idle keep-alive connections are dropped so they cannot reach the old owner.
    server.close();
    server.closeIdleConnections();
    const next = await startOwner({ notPid: process.pid });
    if (next) return next;
    // Nobody took over: serve again. Another process may have bound the port in between, which is fine too.
    await new Promise<void>((ok) => {
      server.once("error", () => ok());
      server.listen(PORT, "127.0.0.1", () => ok());
    });
    throw new Error(`A new Flow driver did not start (see ${join(HOME_DIR, "owner.log")}); this process (pid ${process.pid}) keeps driving Flow.`);
  })().finally(() => (handing = undefined)));
}

function released(): void {
  owned.server = undefined;
  for (const fn of releaseHooks) fn();
}

/** Hand over from inside this process (flow_update run on the owner itself, e.g. from the panel), then let go. */
export async function handOffHere(): Promise<Health> {
  const to = await handOff();
  released();
  return to;
}
