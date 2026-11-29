#!/usr/bin/env node
// Runs the test suite with Node's built-in runner, the same on Windows, macOS and Linux (no shell globbing).
// Usage: npm test                   all files in test/
//        npm test -- promptcraft    only files whose name contains "promptcraft"
// Needs a build first (npm test runs one). Tests that need ffmpeg or Chrome skip themselves when those are missing.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../test", import.meta.url));
const filter = process.argv.slice(2);
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".test.mjs") && (!filter.length || filter.some((x) => f.includes(x))))
  .map((f) => join(dir, f));
if (!files.length) {
  console.error("No test files match.");
  process.exit(1);
}
// --test-force-exit: the Studio server test leaves a listening socket; the runner must not wait on it.
const r = spawnSync(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
