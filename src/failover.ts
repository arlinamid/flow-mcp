import type { Core, LocalCore } from "./core.js";
import { errorCode, OwnerUnreachable, RemoteCore } from "./remote.js";
import { connectOrStart } from "./daemon.js";
import { onRelease, PORT, type ServerRole } from "./server.js";

// Several apps start flow-mcp at once (Claude Desktop, Codex, Claude Code...). One process owns port 8787, the Flow tab
// and the job queue; every other process is a client that forwards its calls there. The roles used to be fixed at
// startup, so when the owner stopped, every client failed ("fetch failed") until its app was restarted, while the port
// sat free. Now a client takes the port over: on a call that finds nobody listening, and from a light background check
// so the Studio panel comes back even when no tool is being called.
//
// The double-spend rule still holds (2026-09-20: two LOCAL drivers, one shot paid twice). A client only starts a driver
// (normally the background owner, src/daemon.ts) when the port is FREE, and only the process that BINDS it drives Flow, and the port is free only once the old owner is gone; a busy or slow owner still holds
// it. Binding is atomic, so of several clients trying at once exactly one wins and the others forward to it.

// Safe to send again after the owner died mid-call: they only read. Anything else may already have queued work.
const READ_ONLY = new Set(["status", "wait", "assets", "techniques", "projects", "characters", "outputs", "timeline"]);

const CHECK_MS = Number(process.env.FLOW_MCP_OWNER_CHECK_MS ?? 15_000);

export function failoverCore(local: LocalCore, initial: ServerRole): Core {
  const remote = new RemoteCore();
  let role = initial;
  let pending: Promise<ServerRole> | undefined;

  // A background owner started from the code on disk now (src/daemon.ts), or this process itself when none can start.
  const takeOver = (): Promise<ServerRole> =>
    (pending ??= connectOrStart(local)
      .then((next) => {
        if (next === "owner") console.error(`flow-mcp: the process that drove Flow stopped; this process (pid ${process.pid}) drives Flow now.`);
        role = next;
        return next;
      })
      .finally(() => (pending = undefined)));

  // This process owned the port and handed it to a newer build (flow_update): from now on it forwards like any client.
  onRelease(() => (role = "client"));

  if (CHECK_MS > 0) {
    // Only a refused connection counts: a timeout means the owner is busy, never that it is gone.
    const timer = setInterval(() => {
      if (role !== "client" || pending) return;
      fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
        (r) => void r.body?.cancel(),
        (err: unknown) => {
          if (errorCode(err) === "ECONNREFUSED") void takeOver().catch(() => undefined);
        },
      );
    }, CHECK_MS + Math.floor(Math.random() * 1000));
    timer.unref();
  }

  const forward = (name: string) => async (...args: unknown[]) => {
    const fn = (remote as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name];
    try {
      return await fn.apply(remote, args);
    } catch (err) {
      if (!(err instanceof OwnerUnreachable)) throw err;
      const now = await takeOver();
      if (!err.sent || READ_ONLY.has(name)) {
        const target = (now === "client" ? remote : local) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
        return target[name].apply(target, args);
      }
      throw new Error(
        `The flow-mcp process that drove Flow stopped during this call; ${now === "client" ? "another flow-mcp process" : "this one"} drives Flow now. ` +
          `It may have started the work, and spent credits, before it stopped: check Flow with flow_assets (and flow_status) before running it again.`,
      );
    }
  };

  return new Proxy({} as Core, {
    get(_target, prop) {
      if (role !== "client") {
        const v = (local as unknown as Record<string | symbol, unknown>)[prop];
        return typeof v === "function" ? v.bind(local) : v;
      }
      const v = (remote as unknown as Record<string | symbol, unknown>)[prop];
      return typeof v === "function" && typeof prop === "string" ? forward(prop) : v;
    },
  });
}
