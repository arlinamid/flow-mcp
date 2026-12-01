// Gemini TTS against a local stand-in: no key of the user's, no Google, no quota. The Kokoro fallback itself needs the
// 326 MB Kokoro model, so it is checked live (CLAUDE.md); here we check what decides it: a quota answer from Google
// must surface as an error the fallback recognises, and anything else must not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { DIST, scratch } from "./helpers.mjs";

const FALLBACK_TEST = /\b429\b|quota|RESOURCE_EXHAUSTED|rate limit/i; // the same test narrateHere applies

async function standIn(status, body) {
  const hits = [];
  const srv = createServer((req, res) => {
    hits.push(`${req.method} ${req.url} key=${req.headers["x-goog-api-key"] ? "header" : "none"}`);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { hits, url: `http://127.0.0.1:${srv.address().port}/v1beta`, close: () => srv.close() };
}

// The module reads FLOW_MCP_GEMINI_BASE once, at import, so each case runs in its own child process. It must be an
// async spawn: spawnSync would block this process's event loop, and the stand-in living here could never answer.
import { spawn } from "node:child_process";
function speak(base, extraEnv = {}) {
  const s = scratch("gemini");
  const script = `
    const { speakWithGemini } = await import(${JSON.stringify(DIST("gemini.js"))});
    try { await speakWithGemini("Hello there.", "Charon", ${JSON.stringify(join(s.out, "x.m4a"))}); console.log("OK"); }
    catch (e) { console.log("ERR " + e.message); }`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...s.env, FLOW_MCP_GEMINI_BASE: base, GEMINI_API_KEY: "test-key-not-real-0123456789", ...extraEnv },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", () => resolve(out.trim()));
  });
}

test("a quota answer (429 RESOURCE_EXHAUSTED) becomes an error the Kokoro fallback recognises", async () => {
  const g = await standIn(429, { error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } });
  try {
    const out = await speak(g.url);
    assert.match(out, /^ERR /);
    assert.match(out, FALLBACK_TEST);
    assert.equal(g.hits.length, 1);
    assert.match(g.hits[0], /^POST \/v1beta\/models\/.+:generateContent key=header$/, "the key goes in a header, never the URL");
  } finally {
    g.close();
  }
});

test("a refused key (403) is NOT taken for a quota problem, so no silent fallback", async () => {
  const g = await standIn(403, { error: { code: 403, message: "API key not valid. Please pass a valid API key.", status: "PERMISSION_DENIED" } });
  try {
    const out = await speak(g.url);
    assert.match(out, /^ERR /);
    assert.doesNotMatch(out, FALLBACK_TEST);
  } finally {
    g.close();
  }
});
