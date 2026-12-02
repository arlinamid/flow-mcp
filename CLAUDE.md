# flow-mcp

Local MCP server (stdio, TypeScript) that drives Google Flow in a dedicated Chrome profile over CDP
(`playwright-core`, `connectOverCDP` on port 9333). No extension. Goal: feature parity with
OmniFlow (lingoflow.pro/omniflow), using subscription credits instead of the API.

- `src/chrome.ts` launch/attach Chrome · `src/flow.ts` UI driver · `src/flow-ui.ts` every Flow selector (the adapter) · `src/queue.ts` paced job queue
- `src/core.ts` all tool logic + zod shapes (LocalCore) · `src/server.ts` localhost HTTP API + Studio page ·
  `src/remote.ts` RemoteCore (used when another process owns port 8787) · `src/index.ts` MCP server (buildServer, skills, installTasks) · `src/tools/<domain>.ts` tool registration (flow, cast, panel, prompting, sound, previs, studio; each `register(server, context)`, shared helpers in `tools/shared.ts`) · `src/studio.ts` standalone panel
- `studio/index.html` Studio UI (single file, vanilla JS, mobile-first) · `src/chain.ts`, `src/assemble.ts` ffmpeg ·
  `src/techniques.ts` presets · `src/playbook.ts` guidance returned by `flow_status`
- Test: `npm test` (test/, node:test, no Flow, no credits; CI on 3 OS x Node 22/24). Flow end to end: `node scripts/e2e.mjs <project> '<scenes json>'` (spends credits unless scenes are images)

## MCP protocol (SDK v2, 2026-11-29)

- Built on the v2 TypeScript SDK: `@modelcontextprotocol/server` (+ `@modelcontextprotocol/client` for scripts), not the
  old `@modelcontextprotocol/sdk`. `src/index.ts` has a `buildServer()` factory handed to `serveStdio`, which serves
  2026-07-28 clients (server/discover, per-request `_meta`, no initialize) AND 2025-era clients from the same tool list.
  Jobs and slow-call tasks are module-level, so they outlive a connection. Input schemas are `z.object(shapes.x)`.
- Every tool answer carries the JSON text AND `structuredContent` (lists as `{ items }`, errors as `{ error }` + isError).
  Server info has title/description/websiteUrl and `instructions`; version comes from package.json.
- Slow calls (`patient`) send `notifications/progress` every 10 s when the client passed a progressToken, so clients with
  resetTimeoutOnProgress keep waiting; the still_working/task_id + flow_wait route stays for clients that do not
  (the SDK's 2025-11 experimental Tasks API was removed in v2). Heartbeat not yet seen on a live slow call.
- Verified with the v2 client in modes legacy, auto (-> modern) and pin 2026-07-28: 22 tools, annotations, structured
  results, validation errors as isError. Test without Chrome: FLOW_MCP_PORT=8799 + scratch FLOW_MCP_HOME/FLOW_MCP_OUTPUT,
  call only tools that never touch Flow (flow_techniques, flow_voices, flow_wait).

## Skills over MCP (2026-11-29, the user's call)

- skills/<name>/SKILL.md (Agent Skills format: frontmatter name = folder name, description says when to use) are
  served through the SDK's Skills extension (SEP-2640, Final): index.ts `loadSkills(SKILLS_DIR)` once at startup,
  `skills?.attach(server)` in buildServer, which declares `resources` + `extensions["io.modelcontextprotocol/skills"]`
  ({directoryRead:true}) and serves skills/list, skills/get and skill:// resources (digest-checked). `flow_skills`
  serves the same files to apps without the extension (Claude Desktop, Cursor). Skills: flow-short-film (+
  references/PROMPTS.md, STORY.md), flow-ugc-ad, flow-captions, flow-image-batch, flow-narration. Edits on disk need a
  server restart (or catalog.reload()). A broken skill is skipped with a stderr warning, never fatal.
- Client support (modelcontextprotocol docs/extensions/client-matrix.mdx, 2026-11-29): Skills - Claude Code, Claude
  web, VS Code Copilot, MCPJam, Glean, OpenCode...; NOT Claude Desktop. Tasks - Claude Code, Claude web, MCPJam, Glean.
- flow-delivery (2026-11-29): platform specs, safe zones and a QC list adapted from Viprasol-Tech/claude-video-editing-skills
  (MIT, credited in the skill). Every QC.md command was run on a flow_assemble film, with positive controls (a 0.29 s
  freeze at a join, a 1.2 s black tail, a 2.5 s silence: all caught). ffmpeg 4.2's cropdetect skips the first frames,
  so a single-image diff must be measured from raw pixels. CAPTION PLACEMENT, measured on 1080x1920 with
  previewCaptions + a pixel diff: `bottom` = lower edge 21% above the bottom (clears Reels only), 65 = 33%, 62 = 36%;
  at medium, lines reach bold 80% / highlight 82% / reveal 60% / clean 90% / boxed 91% of the width; size 80 brings
  clean and boxed to 82/81%. TikTok and Shorts cover the right 14%.
- Keep the skills in step with the tools: when a tool's arguments or a hard-won lesson change, update the skill too.
- Verified with the SDK's SkillsClient on both eras: 5 skills listed, get by uri, SKILL.md + reference read with digest
  check, flow_skills list/read and its ../ refusal.

## Approvals and background work inside MCP (2026-11-29, the user's call)

- Spending credits and trashing are approved BY THE USER through MCP elicitation, not by the model: flow_generate (when
  any scene is a video; the prompt names the clip count and the sum of max_credits), flow_retry (failed video jobs
  only; jobView now carries `type`), flow_edit, flow_continue, flow_trash. index.ts `gated()` returns an
  input_required result (2026-07-28 MRTR) and reads the answer from ctx.mcpReq.inputResponses on the retry; the SDK's
  legacy shim turns it into a real elicitation/create for 2025-era clients. Decline -> `{ declined: true }`, nothing done.
- A client that declares no `elicitation` capability keeps the old rules: max_credits guards generate; edit/continue
  refuse unless acknowledge_cost: true (now optional in the shape; the Studio panel sends it and confirms itself).
- Verified with the v2 client, both eras: decline queues nothing; accept on a video capped at max_credits 0 queued it
  and Flow's quote (4) stopped it; no-prompt client + edit without the flag refused; trash decline/accept.
- BACKGROUND = MCP TASKS (built 2026-11-29, src/tasks.ts): both protocols from one store. 2026-07-28 Tasks extension
  (io.modelcontextprotocol/tasks, SEP-2663; spec in modelcontextprotocol/ext-tasks specification/2026-07-28/tasks.md):
  the client puts the extension in each request's _meta clientCapabilities; tools/call answers a CreateTaskResult
  (resultType "task"); tasks/get (resultType complete + DetailedTask, completed `result` gets resultType "complete"),
  tasks/update (empty ack: no flow-mcp task asks for input mid-run, approvals happen BEFORE the task via MRTR),
  tasks/cancel (empty ack, cooperative). 2025-11-25: capabilities.tasks + tools marked execution.taskSupport
  "optional"; a tools/call carrying `task` gets `{ task }`; tasks/get, tasks/result (waits), tasks/list, tasks/cancel.
  SDK 2.4 implements neither, but passes a task body through tools/call and lets the methods be registered (checked on
  the wire: the 2026 encoder drops `capabilities.tasks` and `execution`, the 2025 one keeps them). The 2025 `task`
  param is not given to tool callbacks: installTasks wraps server.server._requestHandlers' tools/call and carries it
  in AsyncLocalStorage (ext-tasks does the same on the client); without that map, 2025 tasks switch off with a
  warning. The SDK's 2025 encoder refuses a task body without explicit `content`, so taskCreatedResult adds a text.
- Never a task for a client that did not ask: no extension in the request's caps / no `task` param -> the old path
  (patient: answer within 45 s or still_working + flow_wait). Tasks/* from a non-declaring client -> -32021; unknown
  id -> -32602. Task tools (13): generate, retry, agent_images, edit, continue (these follow their queue jobs to the end
  via settleJobs: progress = "1 of 2 done; scene-02: 45%", cancel = core.cancel on jobs Flow has not started), download,
  character, character_edit, narrate, assemble, transcribe, captions, presenter (+ the studio tools).
- Records persist in <HOME>/tasks/<uuid>.json (atomic tmp+rename, pruned to 300, 24 h TTL), owner pid inside: a
  restarted process still answers a finished task, and a task whose process died reads `failed` with "flow-mcp stopped
  while ... check Flow before running it again" (never "working" for ever - the double-spend lesson).
- background() must let TaskCancelled through: reply() turns every throw into an isError result, which recorded a
  cancelled task as "completed" (caught by the test).
- Verified (scratchpad tasktest.mjs): 2026 flavour over raw JSON-RPC with every response checked against
  @modelcontextprotocol/ext-tasks V2 schemas (devDependency): discover/tools/list, assemble task, plain call without
  the extension, -32021/-32602, update/cancel acks, tool error -> completed+isError, a real free image generation as a
  task (40 s, file downloaded), cancel of two queued images -> cancelled, restart -> still answered, orphan -> failed.
  2025 flavour through ext-tasks' own createTaskSessionFromClient: kind "task", settles with the tool result,
  tasks/list. Not done: push notifications (notifications/tasks via subscriptions/listen, optional in the spec).

## Security fixes (2026-11-29, upstream issues #48 and #28)

- The Studio PAGE needs the token now (it was served to anyone who reached the port): `?token=` or the `flow_token`
  cookie (HttpOnly, SameSite=Strict, a year). Otherwise 401 with a page saying how to get the link. The token persists
  in ~/.flow-mcp/token across restarts (loadToken), so cookies and saved links survive. `studioUrl()` is the tokenised
  link: flow_status's `studio` field and what Flow Studio opens. The page drops `?token` from the address bar on load.
  When testing the panel, open studioUrl(), not the bare address.
- `parseRange` (server.ts): a bad Range (`bytes=500-100`, past the end, zero-length file) is a 416, not a crash; the
  read stream has an error listener and the catch-all destroys a response whose headers already went out.
- waitForDownloadedFile: ~/Downloads is a fallback only when nothing arrived in ~/.flow-mcp/downloads, and from there a
  file is taken only if it appeared after the download began AND its bytes are jpeg/png/webp/mp4/gif/zip; it is COPIED
  (from-downloads-*), never moved. Before, two unrelated PDFs were moved out of a user's Downloads as scene-NN.bin.
- projectDir strips leading dots and refuses an empty name, so `project: ".."` no longer resolves outside OUTPUT_ROOT.

## Flow UI variants + covered tiles (2026-11-29, Windows 11, Chrome 158, 929x917 Flow window)

- Google shows accounts different composers at once. agentToggle matches "Agent" / "Flow Agent" / "Turn on|off Flow
  Agent" (button or switch); agentIsOn reads aria-pressed, aria-checked, then the "Turn off/on" name, and returns null
  when there is no switch. It never waits: a missing locator used to sit out 30 s on every job (#3, #37, #43).
  closeAgentSidePanel closes `flow-agent-panel` -> Close first (the side panel hides the switch, #24 comment).
  No switch = plain mode, carry on (#43). No `Settings trigger` either = the agent-first composer (#24, #18):
  openSettings throws a clear "not supported yet, nothing spent" in ~10 s. Driving that layout is NOT built.
- This account (mapped live): `Flow Agent` aria-pressed switch + `Settings trigger` in flow-base-prompt-box; popover
  as in the 2026-11-21 map plus image Thinking level Low/Medium/High. Tiles now show Download / Trash batch / Reuse
  prompt on hover, and the collection tile has "Download batch" (not used yet).
- COVERED TILES: the prompt box floats over the bottom of the grid. In a short window a tile "scrolled into view" is
  still under it, and the press lands on div.ingredient-bar-container (the second Ctrl+click of a selection did, so
  agent batches failed "would not go into the collection" on Windows). clearPoint() scrolls .page-container until
  elementFromPoint at the press point is inside the tile; selectClick, dragSelectionTo and hoverTile use it.
  Ctrl held via keyboard.down + mouse down/up selects on Windows; mouse.click({ modifiers: ["Control"] }) OPENS the tile.
- Verified live, 0 credits, scratch project "Nov 29 - 06:18": single image (43 s), 2-image agent batch through a
  collection ZIP in scene order (122 s), switch hidden as a stand-in for #43 (done, 40 s), switch + settings hidden as
  a stand-in for #24 (clear refusal, 10 s). Stand-ins: hide.mjs-style Page.addScriptToEvaluateOnNewDocument CSS.
- flow_new_project's argument is `title`, not `name`: a test passed `name`, zod dropped it, and the project kept
  Flow's "Nov 29 - 06:18" title. Not a bug in the tool.

## Readiness pass (2026-12-01, docs/READINESS-AUDIT.md, no release: licence and npm name wait)

- WHISPER ON WINDOWS: install-whisper.ps1 now picks the newest release of ANY kind holding whisper-bin-x64.zip (tagged
  v1.9.x releases carry 0 assets; binaries sit on bNNNN build releases) and judges `--help` by exit code (PowerShell 5.1
  turned its stderr into a NativeCommandError). Installed b5907 (whisper 1.9.6) to %LOCALAPPDATA%\Programs\whisper.cpp.
  Captions verified end to end on Windows with a fresh FLOW_MCP_HOME: detect 60 MB + base.en 148 MB + VAD downloaded by
  themselves, "To be, or not to be." heard, burned, frame checked. On a Flow clip with ambience the first word sat 0.06 s
  from the onset, "or" 0.3 s early (quiet word in noise).
- KOKORO ON WINDOWS + GEMINI FALLBACK: first Kokoro take here (model 326 MB, ~2 min). FLOW_MCP_GEMINI_BASE points Gemini
  TTS at a stand-in; a 429 RESOURCE_EXHAUSTED made narrateHere record with Kokoro + fell_back_from (whisper heard the line
  word for word, -16.5 LUFS). test/gemini.test.mjs: 429 -> recognised, 403 -> not (the stand-in runs in the test process,
  so the child must be an ASYNC spawn: spawnSync blocked the loop and deadlocked). Gemini with a real key: still unverified.
- HEARTBEAT verified live: flow_character through a v2 client with a progressToken, 30 s timeout + resetTimeoutOnProgress:
  progress at 10/20/30/40 s, answer at 44.6 s.
- STALE OWNER: the 8787 owner was a 2026-11-30 00:41 process (Claude Desktop's); new tools answered a bare "Not found.".
  /api/health now returns version/pid/started, an unknown /api/<method> returns unknown_method + owner, and RemoteCore
  says the owner is older and which app to restart. Still never kill Claude Desktop's process.
- FLOW_DELIVER LOUDNESS: one measured linear loudnorm stops short at the TP ceiling (Reels: -15.2 LUFS, -0.7 dBTP, FAIL in
  its own QC). settleLoudness (studio/media.ts) measures the encoded file and re-renders the sound only, ALWAYS from the
  first encode with the total gain so far, through a plain 48 kHz alimiter 1.5 dB under the ceiling (lowered 0.5 dB when
  AAC still overshoots), and keeps the best round under the ceiling. Measured dead ends: re-encoding round after round
  piles up inter-sample peaks; alimiter at 192 kHz came back from AAC 2.7 dB OVER its limit; loudnorm dynamic mode missed
  by 1.8-2.4 LU on peaky music. Result -14.3 LUFS / -1.7 dBTP on a music film and a speech clip.
- NEW TESTS (other sessions wrote them; all pass, 100+ tests): test/fixtures/flow/ + flow-driver.test.mjs (a fake Flow
  page in headless Chrome, launchPersistentContext so downloads take the real CDP path, HOME/TEMP pointed at scratch),
  studio-tools.test.mjs, captions.test.mjs. Bugs they found, fixed: freshMedia never saw a new video that reused an older
  clip's title (newTileFlags counts copies, oldest matched first; newErrorTiles uses it too - retryNewErrorTiles still
  walks by set membership while scrolling); unpackTakes left its flow-takes-* folder; qc missed a freeze ending exactly at
  an assembled join (assemble writes 3 decimals) - 0.05 s slack. namesIn is exported and tested.
- CLEAN RUNS: Windows fresh clone (npm 11.19 / Node 24): npm ci 29 s, 502 MB; npm 11 skips install scripts by default
  (onnxruntime-node, sharp, protobufjs) and Kokoro STILL works on Windows; 100/101 tests pass (whisper skipped without the
  env); 41 tools; a free image made by the clone's own LocalCore (no port, so the stale owner is untouched), 45 s.
  WSL Ubuntu 24.04: Node 22, ffmpeg 6.1 present, no Chrome, sudo needs a password (the user installs Chrome there), npm ci
  2 min. install-ffmpeg.sh had a pipefail bug (`echo | grep -q` reported alimiter/atempo missing); both installers have a
  check-only mode now (-Check / --check). wsl.exe runs the command through a shell first, so `$?` in a `wsl -- bash -lc`
  string is expanded too early - test exit codes from a script file (and MSYS_NO_PATHCONV=1 for /mnt paths from Git Bash).
- The panel's Finish tools were run through its /api (grade, autocut, music_fit, qc, deliver; broll directly with a clip
  that has speech): all work. The buttons themselves were not clicked: the user was using the browser pane.

## Owner failover (2026-12-02, the user's call: "several clients")

- Codex, Claude Desktop and Claude Code each start dist/index.js; one process owns 8787 (Flow tab + queue), the rest are
  clients. Roles used to be fixed at startup, so when the owner stopped (here: a stray `node --eval startServer` process),
  every client failed until its app restarted. src/failover.ts wraps the core in a Proxy: a client whose call is REFUSED
  (OwnerUnreachable, sent=false) runs startServer again; whoever binds the port drives Flow, the rest forward to it.
  A background health check (FLOW_MCP_OWNER_CHECK_MS, default 15 s, 0 = off) does the same when nobody calls, so the
  panel comes back. Only ECONNREFUSED counts: a timeout = a busy owner, never a takeover (the 2026-09-20 double spend).
- A call that broke MID-REQUEST (sent=true) is resent only if read-only (status, wait, assets...); anything else answers
  "check Flow with flow_assets before running it again". LocalCore.wait reports job ids it never had as status "unknown"
  with that note, instead of "finished" with no jobs.
- test/failover.test.mjs: stray owner + clients, owner killed -> next call works on a new owner; two idle clients ->
  exactly one takes the port, both work. Clients started from older code still have no failover until their app restarts.
- BACKGROUND OWNER + flow_update (same day, the user's pick): the Flow driver now runs in its own detached process,
  dist/owner.js (src/daemon.ts connectOrStart: probe the port -> flow-mcp answers = client; free = spawn owner.js, wait
  for it; anything else = the old startServer rules). Every app's MCP process is a client. FLOW_MCP_DAEMON=0 = old
  behaviour (test/helpers scratch() sets it so tests leave no detached owners). The owner logs to <HOME>/owner.log,
  exits after FLOW_MCP_DAEMON_IDLE_MS (10 min) with no request at all (clients ping every 15 s), and on hand-over.
  /api/health now has `built` (dist/server.js mtime at start) and `kind` (daemon|app|studio).
- HAND-OVER (server.ts handOff, POST /api/handoff): refused while jobs are queued/running or a call is in flight;
  server.close() (do NOT await its callback: it waits for the hand-off request's own connection = deadlock) +
  closeIdleConnections, start owner.js from disk, wait for a new pid, re-listen if none came. An app process that owned
  the port becomes a client (onRelease); the daemon exits. On the owner itself (panel), it waits for the request to end.
- flow_update (src/update.ts, runs in the caller): check = git fetch of the branch's upstream, ahead/behind, commits,
  uncommitted, versions, owner stale (built < dist on disk); apply = gated approval (elicitation, else acknowledge:
  true), ff-only pull, `npm install` (NOT ci: ci wipes node_modules first) only when package*.json changed, npm run
  build, hand-over if the owner is stale; reload = hand-over only. A branch with no upstream (codex/headless-mode) has
  nothing to pull. Each app's own tool list and caller-side tools stay old until that app restarts; the answer says so.
  Studio: "⬆ Update"/"⬆ Reload" pill, checked on load and every 30 min. Owners from before this (no /api/handoff, e.g.
  the stray `node --eval` pid 106688 of 2026-12-01) get a clear refusal; they must be stopped by hand.
- WINDOWS JOB OBJECTS (found 2026-12-02 on the first Claude Desktop restart): Claude Desktop and Codex are MSIX apps
  and run in a job object; every child, `detached` or not, is in it (IsProcessInJob = True) and Windows ends the whole
  job when the app exits - the driver 153240 died with the force-closed Claude. daemon.ts spawnOutsideJob starts
  owner.js through PowerShell Invoke-CimMethod Win32_Process Create (parent WmiPrvSE.exe, in a job = False), command
  line passed via an env var; WMI gives the user's DEFAULT environment, so process.env goes over in
  <HOME>/owner-env-*.json (0600), which owner.ts reads, applies and deletes BEFORE its dynamic imports (HOME_DIR, PORT,
  ffmpeg paths are read at import time). No stdio there, so owner.ts appends to owner.log itself (+ uncaughtException).
  FLOW_MCP_OWNER_WMI=0 = plain detached spawn. A running pre-fix driver needs TWO reloads to get out (its own loaded
  daemon.js still spawns plainly). Live: 180164 (in job) -> 123404 -> 114584 (WmiPrvSE, not in a job). Test asserts
  the parent is WmiPrvSE.exe on Windows. 0.8.0's "survives any app closing" was untrue on Windows until this.
- Verified: test/update.test.mjs (owner started by the app process, reload to a new pid + old one exits, crash ->
  replaced, apply gate), failover daemon race (two clients -> one owner), 105/106 suite; live read-only check + reload
  refusal against the real 106688.

## Flow UI adapter (2026-11-30)

- `src/flow-ui.ts` holds EVERY way the driver finds Flow's UI: role + accessible-name locators as named functions
  (`ui.startGeneration(page)`, `ui.assetList(page)`, `ui.tileMoreOptions(tile)`), CSS/element names in `SEL` (passed into
  page.evaluate as arguments), attributes in `ATTR`, Flow's own labels (`NAV`, `RADIO`, `TAB`, savedFrameTitle) and
  TILE_ID_JS. `flow.ts` has no getByRole/getByText/locator/element names of its own (test/flow-ui.test.mjs enforces it,
  and that every exported locator has a CHECKS entry). When Flow changes, edit flow-ui.ts only.
- `npm run check:ui` (scripts/flow-ui-check.mjs): attaches to the running Flow Chrome on 9333 and reports which adapter
  selectors resolve on the page now open, grouped by the state they need (project page, grid tiles, settings popover
  open, edit view...). Read-only: counts and visibility only, never clicks/hovers/navigates, never starts or closes
  Chrome. Exit 1 when something expected on the current view is missing. Other states are listed as "not on screen":
  open them by hand in the Flow window and run it again.
- First live run (2026-11-30, Windows, headless Flow Chrome, nothing clicked): home page 1/1, project page with tiles
  25/25 in 1.5 s. Learned: `.cdk-overlay-container` only exists once an overlay has opened; a tile's More options /
  Reuse prompt buttons are in the DOM but hidden until a real pointer hover, so getByRole does not count them; the grid
  can start with a collection tile (no media id, no hover buttons). Tiles now also hold flow-tile-container,
  flow-*-hotbar, flow-hotbar-container, flow-tile-hover-footer, flow-tile-label-pills (not used by the driver).


- Never guess selectors. Map them from the live page (`ariaSnapshot`, DOM dump) before writing driver code.
- Anything that spends credits needs the user's OK first. Images (Nano Banana 2) cost 0 and exercise the same pipeline.
- Never enter Google credentials; the user signs in by hand via `npm run login`.
- No bot-detection evasion. The page has invisible reCAPTCHA; we only drive the real UI at human pace.
- MCP FIRST, ALWAYS. When a new Flow capability or workaround is learned, build it into the MCP before using it for
  the task at hand, and do not ask whether to - the user has made this standing. Hand-driving a path once and moving
  on is not acceptable: the next run must be able to do it through the tools. Map the selectors live, wire the
  feature in, rebuild, then carry on with the user's actual request.

## Flow UI map (verified 2026-09-19, flow.google.com, Pro plan)

- Flow lives at `flow.google.com/project/<uuid>`; signed-out redirects to `/about`.
- Composer: prompt box is `.ProseMirror`; Enter submits. Buttons by accessible name: `Agent` (toggle,
  must be off: agent mode is conversational and asks for confirmation), `Settings trigger`,
  `Start generation`, `Add ingredients to the prompt box`, `Clear prompt`; Frames mode adds `Start` / `End`.
- Settings popover (radios): Image|Video · Frames|Ingredients (video) · aspect (video 16:9, 9:16; image
  also 4:3, 1:1, 3:4) · `Select model family` menu · 360p|720p and 4s|6s|8s|10s (Omni only) · x1–x4 ·
  live quote as a link "<N> credits". The trigger click sometimes does not open it: retry.
- Models/cost x1: Omni 1.1 Flash 7 (4s) / 12 (8s) · Veo 3.1 Lite 10 · Fast 20 · Quality 100 · images 0.
- Upload: `Add media menu` → `Upload` fires a filechooser; asset name = file name, so we upload as
  `fm-<jobid>-<label>.ext`. Pickers (`Start`, `End`, ingredients) show listbox `Asset list`; clicking an
  option attaches it immediately.
- Grid: `flow-grid-tile-container` (aria-label = title), virtual scroll inside `.page-container`. The top
  bar gets `visibility:hidden` once scrolled, so scroll to top before every step. New tiles appear first.
- Tile identity: uuid in the media `src`. Image tiles: `flow-image-tile img[data-media-id]`. Video tiles at
  rest hold only `img[alt="Generated video thumbnail"]`; a `<video>` appears after hover. In-progress tiles show `NN%`.
- Download: right-click tile → `Download` → submenu. Image: `1K Original size`, `2K Upscaled`. Video:
  `270p Animated GIF`, `720p Original size`, `1080p Upscaled` (4K disabled on Pro). Playwright `download.saveAs` works over CDP.
- Other tile menu items not automated yet: `Animate` (image→video), `Add to scene`, `Add to prompt`, `Rename`.
  Left nav: All media, Images, Videos, Characters, Scenes, Uploads, Tools, Trash.
- Edit view: clicking a video tile opens `/project/<id>/edit/<uuid>`. It has the edit composer
  ("Describe how to edit this video…", Omni 1.1 Flash, `Start generation`) = basis for `flow_edit`;
  a scene timeline with `Add clip` (native stitching), `Save frame`, `Download media`, history strip of
  project assets, `Done editing scene`, and `Back button to go to previous page`. Not automated yet.

## Status

Verified unattended end to end: image (incl. x2 variants), text→video, first+last frame, reference_images (files and
`asset:` characters), chain_previous, download (original + free 1080p upscale), credit guard, pacing, credits readout,
flow_assets, flow_download, flow_techniques, flow_assemble (incl. looping music + voiceover mix, checked with
volumedetect), flow_character, flow_edit (20 credits for a 4 s clip, result verified visually), flow_agent_images
(20 scenes → 20 files in scene order, 204 s, 0 credits; and the re-ask + one-by-one recovery path), Studio panel,
MCP-as-client via RemoteCore.
Omni 1.1 Flash quotes: 360p 4/5/6/7 and 720p 7/10/12/15 credits for 4/6/8/10 s.
Not built: "improve prompt (AI)" in Studio (bundled Claude Code CLI exists at
~/Library/Application Support/Claude/claude-code/<ver>/claude.app/Contents/MacOS/claude but is not logged in).
The app's Browser pane shows `studio/index.html` as a static file after edits: that view is NOT connected (the page
now says so). The real panel is http://127.0.0.1:8787 served by `npm run studio` / `Flow Studio.command`.
The preview tool could not read the project while it lived in ~/Desktop; check the Studio UI with headless Chrome screenshots instead.

## More UI map (2026-09-19)

- Ingredients picker (`Add ingredients to the prompt box`): tabs All/Images/Videos/Voices/Characters/Avatars/Uploads,
  `Upload media`, listbox `Asset list` with options named "<name> Image|Video|Avatar"; clicking only previews
  (videos get Trim start/end sliders) and `Add to prompt` attaches. Frame pickers (`Start`/`End`) attach on click.
- Characters: left-nav `Characters` → with none yet opens `/character` (describe + Nano Banana 2, `Upload`,
  `Add from project` → dialog `Select media` → option → `Add media`). That creates `/character/<uuid>` with
  textbox `Character name`, `Select a voice`, `Character personality`, `Reroll`, `Portrait`, `Create body`, `Done editing`.
  Afterwards the composer shows the character as a chip.
- Scenes nav is just a filter; scenes are made via tile menu `Add to scene` / Add media → `New scene`. Assembly is done locally (flow_assemble) instead.
- Edit composer shows no credit quote before starting, so `max_credits` cannot be enforced for edits; cost must be measured with one paid run before building `flow_edit`.
- Edit run (paid, 2026-09-19): in `/edit/<uuid>` type into the last `.ProseMirror`, `Start generation`; progress shows as
  "NN% <prompt>" text in the view and vanishes when done (~80 s for 4 s); URL does not change; the result is a NEW video
  tile at the top of the grid with the same title as the source. No credit quote is shown anywhere beforehand.
- Voice picker: `Select a voice` → dialog with listbox options "<Name> <description>" → `Add to character`. Filling
  "Customize performance" switches the dialog to generating/saving a new voice (`Preview`, `Save new voice`), so the tool uses stock voices only.
- Characters view lists `New character`, the user's own "Me" avatar and characters. Characters are PER PROJECT, not
  account-wide (checked 2026-09-20 across all three projects). The account holds exactly two, both real: "Pip" and
  "Sticky". The old "zz-test-*" and "Mina the barista" test characters are gone.
- Generations must start from the project root + `All media`; other views/pages give a wrong "before" tile snapshot.
- Agent mode (2026-09-19): `Agent` toggle on → composer gets `Agent instructions` + `Settings` (Agent settings: confirm
  Always/Never, image default aspect + x1–x4 + model, video defaults, `Save`). With confirm=Never a multi-scene prompt
  renders all images in parallel; a `Stop` button and status "Thinking…" show while it works, tiles show "NN% <enriched
  prompt>". New tiles end up newest-first, i.e. reverse scene order. runAgentBatch always restores confirm=Always and Agent off.
- Retry: queue retries once automatically only when the error says Flow reported a failure (timeouts are not retried: they may
  have spent credits); `flow_retry` / the Studio Retry button re-queue manually. A REAL failed tile has never been observed,
  so the failure detection in waitForNewMedia (FAILURE_TEXT on tile text) and any agent-mode per-scene retry are unverified.
  Capture the DOM of a genuine failed tile before building more on it. Caps: 100 scenes exact, 50 agent.
- Agent batches (verified 2026-09-20, 5 scenes with scene 2 simulated missing via `FLOW_MCP_SIMULATE_MISSING=2` → all 5
  files correctly numbered, 114 s, 0 credits): tiles finish in ANY order and the agent rewords prompts, so runAgentBatch
  reads each new tile's stored prompt (hover → `Reuse prompt` → composer text), matches tiles to scenes by word overlap
  (matchScenes, ≥50 % of the scene's words), and re-runs unmatched scenes through runGeneration (2 attempts each).
  `Reuse prompt` on an agent-made tile opens the agent session panel (`Start new session`, `Close`) which hides the normal
  composer; closeAgentSession handles it. This retry does not depend on what a failed tile looks like.
- REAL failed tile observed 2026-09-20 (user's own image, busy servers): `flow-grid-tile-container` with EMPTY aria-label →
  `flow-image-tile` → `flow-error-tile` (`.error-title` "Failed", `.error-message-text` "Sorry, this image failed to
  generate.", `.disclaimer-message` "You have not been charged for this generation."), buttons `Retry`, `Reuse prompt`,
  `Delete`. No "%" text, so wait loops end normally. Pressing `Retry` removes the error tile and starts a fresh progress tile
  at the TOP of the grid (done in ~25 s); verified by hand on that tile. Old failed tiles stay in the grid forever, so
  newErrorTiles only counts error tiles above the first already-known tile (unit-checked with injected stand-ins).
  Both engines now press Flow's Retry (exact: `retries`, default 1; agent: up to 2 rounds) before giving up; agent scenes
  still missing afterwards are re-run one by one. NOT yet seen live: an automated run hitting a genuine failure end to end.
- Tile identity (fixed 2026-09-20): Flow now serves thumbnails from signed `https://flow.google.com/asb/...` URLs with NO
  uuid, so the old "uuid in src" extraction silently returned nothing for most tiles (listAssets: 5/42 ids). Use
  TILE_ID_JS: `data-media-id` (images) → uuid in src → the signed src URL itself (video tiles at rest have only a
  thumbnail `img[alt="Generated video thumbnail"]`). mediaTile handles both a uuid and a URL handle. Re-verified: 42/42.
- Two flow-mcp processes attached to the same Chrome (e.g. Studio running while a test drives the MCP) break downloads:
  Playwright's per-connection artifact dir is swept while the other process saves → `download.saveAs ... ENOENT`.
  downloadTile now falls back to copying from `download.path()`; still, stop the Studio server before running MCP tests.
- AGENT-MODE FAILURES (observed live 2026-09-20, 20-scene batch): 4 of 20 tiles failed. An agent-made `flow-error-tile`
  offers ONLY a `Delete` button - no `Retry`, no `Reuse prompt` (a manually generated failure does offer Retry). So Flow's
  native retry is unavailable for agent batches; recovery is: ask the AGENT again for just the missing scene numbers
  (parallel, what the user asked for), up to 2 extra rounds, then one-by-one runGeneration as a last resort.
- Agent batch lessons from that run: (1) the retry step must never throw - 16 good images were lost when it did;
  (2) `done.add(sceneIndex)` must only happen when a tile was really downloaded, otherwise missing scenes are silently
  skipped and the note lies ("20 of 20"); (3) freshness must be judged by media id, NOT by title - the agent reuses the
  same titles across runs, so a name-based `before` set hid 12 of 20 new tiles.
- Virtual grid trap (cost two failed flow_edit runs): after `scanGrid` finds a tile far down the list, DO NOT
  `scrollToTop` before clicking it - the tile is unmounted and every locator times out. Take the "before" snapshot
  first (new tiles always appear at the top), then scan and act on the tile where it is.
- Characters (2026-09-20): `flow_character` accepts `describe` (draws a free portrait into <output>/_cast first) or `image`;
  the editor's finish button is "Done editing" OR "Done" depending on panel state. Portraits must NOT be downloaded into
  os.tmpdir() - the artifact is swept mid-save (download.saveAs ENOENT). listCharacters reads `img[alt="Character thumbnail"]`
  containers (the template chooser shown when no characters exist is not a character) and strips Material icon ligature text
  ("accessibility_new", "person"). Studio has a Cast card that creates and lists them and drops one into scene 1's references.
- Character tiles are `<flow-character-tile>` elements (NOT buttons) whose innerText is "<name> accessibility_new";
  listCharacters/editCharacter both go through that selector. editCharacter types into the LAST `.ProseMirror`
  ("What do you want to change?"), waits for the `img[alt="Generated character image"]` src to change with no "%" on the
  page, then `Download image` -> `<output>/_cast/<name>.jpeg`. Free (Nano Banana). Verified live 2026-09-20 (added gloves).
- Studio v2 (2026-09-20) is a TAB workspace: cast/frames/shots/narrate/restyle/cut/library, each a `.panel`
  toggled by `#tabs button[data-tab]`; Monitor + Gallery stay in the right column. State is one object `S` per tab in
  localStorage key `flow-studio-v2`. All five previously MCP-only features are now in the UI: reference_previous
  ("match previous frame"), voice attachment (flow_narrate), character editing, flow_edit, hold-last-frame in assemble.
- Flow's voice "Play preview" plays a CANNED sample from gstatic (voices/samples/<Name>.wav) - it never speaks your text.
  Real speech only comes from generating a video with the voice attached as an ingredient; flow_narrate does that with a
  cheap 360p take and extracts the audio. Frames and Ingredients are mutually exclusive in the COMPOSER (see the agent
  route below), so a composer narration take cannot also lock first/last frames.
- Narration has two engines: `flow` (Flow voice, 4-7 credits, capped by take length) and `mac` (`say -v <voice>`,
  free, any length, cleaned up through ffmpeg loudnorm; the .aiff intermediate is removed). localVoices() filters
  `say -v ?` down to en_* and drops the novelty voices. Premium macOS voices appear automatically once the user
  installs them in System Settings - Claude must not install them (system settings are the user's to change).
- assemble's defaultClips now accepts scene-NN / clip-NN / edit-NN mp4s (never narration-*, never the output file);
  if none match it falls back to every other mp4 oldest-first. Studio shows assemble errors inline in #c_out, not just a toast.
- Narration engines are now gemini | flow | mac. `src/gemini.ts` calls `models/<tts>:generateContent` with
  responseModalities ["AUDIO"] and a prebuiltVoiceConfig; the reply is base64 raw s16le PCM whose sample rate is only in
  the mimeType (`audio/L16;rate=24000`), so ffmpeg wraps it with -f s16le -ar <rate>. Key comes from GEMINI_API_KEY or
  ~/.flow-mcp/gemini-key (the user writes it themselves; Claude never handles the key). Gemini and Flow share the voice
  family, so a Gemini take matches a Flow one. UNTESTED until a real key exists - the no-key path is verified.
- Narration through Flow was REMOVED (2026-09-20): it cost 4-7 credits, capped the line to the take length and could
  paraphrase. flow_narrate is now gemini | mac only, both free and unlimited in length. Flow's own VOICES list stays in
  core.ts solely for giving a CHARACTER a voice. Verified in the panel: both engines record, the style note shows for
  Google only, and the Google take used the same Charon voice a Flow take had cost 7 credits for.
- Downloads rewritten (2026-09-20, after three clips generated fine but never reached disk): Playwright's `download`
  event + `saveAs` is not dependable here - the bytes sit in a per-connection artifact directory that a second
  connection to the same Chrome sweeps. Chrome now writes into `~/.flow-mcp/downloads` itself
  (CDP `Browser.setDownloadBehavior`, `allowAndName`) and `waitForDownloadedFile` polls for a new non-`.crdownload`
  file whose size has stopped changing, then renames it onto the target. Two more traps in the same path:
  (1) Playwright's `hover()` does NOT open a tile's toolbar - Flow only reveals it for a real pointer move, so
  `hoverTile` drives `page.mouse.move` to the tile's box centre; (2) prefer the toolbar's `More options` button over a
  right-click, which can land on the `<video>` and raise Chrome's own context menu instead of Flow's. `downloadMedia`
  now settles (scrollToTop + 2.5 s) and re-resolves the tile by id before touching it, because a tile that has just
  finished rendering is still being re-mounted by the virtual grid and the old handle's toolbar never opens.
- Frames and Ingredients are mutually exclusive IN THE COMPOSER ONLY (verified 2026-09-20: picking the `Frames` radio
  removes the "Add ingredients to the prompt box" button from the page entirely and puts `Start`/`End` in its place).
  runGeneration therefore drops references when frames are set, and says so in the job note. This is NOT a limit of
  Flow - see the agent route below, which does both at once.
- The server lives at `~/flow-mcp` (2026-09-20); `~/Desktop/flow-mcp` is a symlink to it. Claude Desktop's shared MCP
  pool could not start it from `~/Desktop`: `EPERM` opening `dist/index.js`, repeatedly, even with Full Disk Access
  granted to Claude - while a node spawned from that same path in another lane read the file fine. Cause not fully
  explained; keeping the runtime out of `~/Desktop` is the remedy being tested. Both `claude_desktop_config.json` and
  `~/.claude.json` point at the new path.

- AGENT ROUTE - continue from a last frame AND keep a reference attached (user-demonstrated 2026-09-20, with
  screenshots). The composer cannot do both; agent mode can. The steps:
  1. Open the finished video (click its tile) -> the edit view. Scrub the playhead to the end and press `Save frame`
     (icon button top-right of the player). That writes an image asset titled "Saved frame from <video title>".
  2. Go back to All media. On THAT IMAGE's tile menu press `Animate` (an image-only menu item; a video's menu has
     `Add to scene` / `Add to prompt` instead). It drops the image into the composer as a chip.
  3. Agent mode MUST be on, otherwise the avatar cannot be added alongside it.
  4. Press `+` in the composer and add the avatar (or any character), giving TWO chips at once: the saved frame and
     the avatar. Then type the prompt and generate.
  Never tell the user Flow "cannot" do something because the composer refuses it - check the agent route first.
  Agent mode routinely offers combinations the composer gates, and the user has been right about this before.
  BUILT IN as `flow_continue` (runContinue in flow.ts), verified selector by selector on 2026-09-20:
  tile click -> /edit/<uuid> -> `Skip to next clip` parks the playhead (clock reads 00:10:00 / 00:10:00; there is NO
  <video> element in that view, so scrub through the control, not the DOM) -> `Save frame` writes an image titled
  "Saved frame from <video title>" -> `Back button to go to previous page` -> the saved frame is the newest tile at
  the top (titles repeat if you save twice, so take .first()) -> its menu has `Animate` (image-only; a video's menu
  has `Add to scene`/`Add to prompt` instead) -> Animate drops it in the composer AND turns Agent on by itself ->
  `Add ingredients to the prompt box` -> `Avatars` tab -> `Me` attaches on click, giving TWO chips.
  Agent mode shows no credit quote, so flow_continue takes acknowledge_cost like flow_edit.
  ATTACHING THE FRAME IS NOT ENOUGH (cost 15 credits to learn, 2026-09-20): agent mode treats both chips as
  ingredients and decides what to do with them, so a saved frame read as a style reference and the agent staged a
  fresh shot instead of continuing. runContinue now prefixes the user's prompt with an explicit instruction that the
  attached frame IS the first frame and the clip must begin exactly on it. Agent mode has to be TOLD, not just given.
  flow_download used to number clip-NN from 1 on every call and silently overwrote earlier files - it destroyed a
  finished shot. It now continues from the highest clip-NN already in the folder.
  DOUBLE-SPEND (2026-09-20, 30 credits): flow_wait timed out and the queue came back EMPTY, so the shot looked like it
  had never run - but the owner process had been replaced mid-job while Flow carried on generating and charging. An
  empty queue is NOT evidence that nothing ran; Flow's grid is the only honest record. flow_continue now checks
  listAssets for a fresh-looking continuation of the same source before starting, and refuses unless force: true.
  Whenever a paid job disappears from the queue, look at the grid before re-running anything.
  I2V vs R2V - THE REAL CONSTRAINT (2026-09-20, straight from Flow's agent): "The first frame animation tool (I2V)
  allows for an exact continuation of your image, but it doesn't support additional references like your avatar
  (likeness)." So a frame-exact continuation and a separate character reference are mutually exclusive AT THE MODEL,
  not just in the composer. Agent mode lets both chips be attached, then stops and asks which one to honour. Attaching
  a likeness in exact mode therefore buys nothing and stalls the run on a question. flow_continue now takes
  mode: exact (I2V, default - invisible join, likeness comes from the frame itself) or likeness (R2V - character
  locked, opening frame only approximate), names the tool in the prompt so the agent does not ask, and answers the
  question automatically if it asks anyway. Verified live: shot 2 opened on shot 1's exact last frame, same pose, same
  hand on the desk, invisible cut.
  MULTIPLE LOCALCORES (FIXED 2026-09-20): Claude Desktop spawns several MCP processes in the same second. Binding the
  port is atomic, so that part never raced - the bug was the fallback. A process that lost the bind did ONE 2 s health
  check and, on a timeout, returned role "none", which means "drive Chrome myself with my own queue". A timeout proves
  nothing when the owner is still booting or is busy inside a Playwright call, so several processes became local
  drivers: flow_status answered from a process that knew nothing about the running job (queue empty while Flow
  generated and charged), and a shot was paid for twice. startServer now retries the health check 8 times over ~12 s,
  treats a VALID answer from something that is not flow-mcp as "the port belongs to another program, local is safe",
  and on a never-confirmed holder defers as a client rather than overriding it - a client whose calls fail loudly
  beats a second process silently spending credits. Checked with 5 processes racing one port: 1 owner, 4 clients.
- Chrome's `Browser.setDownloadBehavior` with "allowAndName" writes every download under a bare uuid with NO extension,
  so `extname()` on it is always empty and everything was being saved as .mp4 - a still came down as clip-01.mp4.
  extensionOf() now sniffs the first 12 bytes (JPEG/PNG/WEBP/GIF/ftyp) and names the file after what it really is.
- Agent mode left ON breaks the NEXT job, which looks for the plain composer: `flow_character` died with
  "waiting for getByRole('button', { name: 'Agent' })" because runContinue's cleanup had toggled it while Flow's agent
  session panel still covered the composer, so the click hit nothing and the failure was swallowed by .catch(). The
  cleanup now closes the panel and returns to the grid FIRST, and setAgentMode verifies the toggle actually flipped.
- Prompting lesson (cost 15 credits): an extreme close-up of hands doing a continuous activity ("working a knot")
  gives the model nothing to finish, so it loops aimless fidgeting for the whole clip. A shot needs ONE specific
  action with a beginning and an end - a switch clicked off, a single clap of chalk, one decisive pull - and the
  person's face in frame with their hands, not hands alone.
- DOWNLOADS WERE GOING TO ~/Downloads ALL ALONG (root cause of hours lost, 2026-09-21). `Browser.setDownloadBehavior`
  was sent ONCE per process behind a `downloadsReady` flag, but the override is browser-wide and gets reset whenever
  another CDP client attaches - Claude Desktop starts several. Chrome then silently used its own Downloads folder
  while waitForDownloadedFile watched an empty directory and reported "no file arrived", so clip after clip looked
  like a failed download when the file was already on disk. Now: the behaviour is re-asserted before EVERY download,
  and both `~/.flow-mcp/downloads` and `~/Downloads` are watched.
- Flow reuses its auto-generated titles: two takes of one scene both came back "Woman climbing granite wall", so the
  newer clip could not be found by name and flow_assets looked unchanged. runGeneration now renames each finished
  tile to `<project>-<file_stem>` through the tile menu's `Rename` (renameTile, best effort - a failed rename must
  never lose the clip). The user asked for this; it removes a whole class of confusion.
- FALSE "FAILED" CLIPS (2026-10-09, 31 in one session, every clip that used first/last frames): the job grabbed its
  OWN UPLOAD instead of the clip. Frames and reference files are uploaded as `fm-<job>-<label>`; the upload tile
  appears at once ("image 0%") and only gets its media id when processing ends, which was after the "before"
  snapshot, so it looked new. Its menu offers only Delete, hence "tile menu has no Download item. It offered: Delete",
  while the real clip sat finished in the grid (flow_download by title always worked). Now: freshMedia() skips
  `fm-` tiles, tiles still showing "NN%", and tiles of the wrong kind (a video job only accepts flow-video-tile, an
  image job flow-image-tile; edit and continue jobs accept videos only, so "Save frame" stills are ignored too), and
  uploadAsset waits for its own tile by name until it carries data-media-id. Replayed against the live grid: the old
  logic picked fm-db88e712-end.png, the new one waits and then picks the clip. Then verified on a paid clip (4 credits,
  the user's OK): Omni 1.1 Flash 4 s 360p from an uploaded first frame -> job "done" in 63 s, the clip downloaded,
  opening on the frame, progress readout working ("14%").
- SECOND REFERENCE (2026-10-09, twice: a character, then an uploaded still): the click on "Add ingredients" produced
  no picker at all and the job died after 10 s. Not reproducible on demand (character + upload, even mid-processing,
  all opened fine), so attachAsset now retries the opener three times with Escape in between, and always switches
  the picker to its All tab (it reopens on the last tab used, e.g. Characters). Verified with a real free still:
  "asset:Juno" + an uploaded file -> both attached, the generated still (not the upload) downloaded.
  Also noted: getByRole("button", { name: "Ingredient" }) also counts a hidden button outside the composer.
- listAssets/downloadAsset now go to the project grid first: with a scene (or clip/character) view open, the scan
  found nothing and flow_assets reported "no scenes" while one was on screen.
- Gemini TTS: a LONG `style` note makes the model ramble - a 45-word line with a 25-word delivery note produced 674
  SECONDS of audio. The same line with no style note is 20.5 s, with a short note 32 s. Keep style notes to a few
  words, and sanity-check the returned duration against the expected one before using it.
- Flow's "1080p Upscaled" download renders on demand and may simply never deliver (waited 7+ minutes twice on one
  clip, nothing). Do not block a delivery on it: take the 720p original and upscale locally with
  `scale=1920:1080:flags=lanczos` if a 1080p master is needed.
- SCENES (mapped 2026-10-01, user-demonstrated): a scene is its own tile, `<flow-scene-tile>` with
  `flow-multi-clip-video-player` + `flow-clip-filmstrip`. scanGrid used to call anything without `flow-video-tile` an
  "image", so scenes showed as stills in the Library. Kind is now image | video | scene. A scene's TILE MENU
  (Favorite, Rename, Copy, Download, Move to trash) has a Download with no submenu that hands back a ZIP of the loose
  clips - not what anyone wants. The whole scene comes out of the SCENE VIEW: click the tile -> /project/<id>/scene/<uuid>
  -> button `Download scene` -> page shows "Exporting your scene..." -> ONE stitched mp4 (29 s scene: a few seconds,
  25.6 MB). Pressing Escape during the export cancelled it once, so downloadScene touches nothing until the file lands.
- ZIP downloads: a tile holding several takes (x2-x4) also downloads as a ZIP. extensionOf() fell back to ".mp4" for
  anything it did not recognise, so ZIPs were saved as clip-NN.mp4 and the Cut failed with "moov atom not found".
  ZIPs are now detected (PK\x03\x04) and unpacked into <stem>.mp4, <stem>-v2.mp4 ... (the ZIP kept as -takes.zip);
  unknown types get ".bin" instead of a misleading ".mp4". The download functions now return string[].
- Cut tab (2026-10-01): it could only take clips from a project folder, with no way to choose a video, so a user with
  one MP4 and a narration could not combine them. It now has "Video clips, in play order" (Upload a video, From my
  films -> api outputs), passed as `clips` to assemble; empty = the old folder behaviour. Added `clip_volume` (0-1):
  the clips' own sound played at full volume over the narration, only music had a level. Measured: 0.25 = -12.0 dB.
  assemble now explains an unreadable clip by name and a missing project folder in words, instead of ffprobe output.
- DELETE (mapped 2026-10-01 on throwaway images, never on user work): tile menu -> `Move to trash` removes the tile
  IMMEDIATELY - Flow asks no confirmation - and it lands in left-nav `Trash`, where the tile offers `Restore` and
  `Delete permanently`. trashAsset / flow_trash / the Library tab's "Move to trash" only ever MOVE to Trash (never
  Delete permanently), match the EXACT title, and refuse when two items share it. The panel confirms before calling.
- Panel housekeeping (2026-10-01): local files can be moved to the Mac's Trash (core.discard - refuses anything
  outside the films folder; Gallery viewer "Move to Trash" and "Move this whole folder to Trash"). outputs() now lists
  narrations as kind "audio": the Voice tab has its own "Your narrations" list (play + Move to Trash) and Cut's music
  and narration slots pick from it ("My narrations"). GALLERY_KINDS decides the side gallery per tab: Cast and Frames
  stills, Shots stills + clips (stills are its first/last frames), Restyle and Cut clips; hidden on Voice and Library,
  which have their own lists. Delete labels name WHERE: "Mac's Trash" (local files) vs "Flow's Trash" (Library - removes
  from the Flow project only; downloaded files stay). On wide screens the right column scrolls on its own
  (max-height + overflow-y:auto + overscroll-behavior:contain); before, its gallery was unreachable until the whole
  page reached the bottom. Verified with real wheel scrolls: each column scrolls only under the mouse. The page had no [hidden] rule, so `el.hidden` silently did nothing where CSS set display - added one.
- AI Studio key field (Voice tab): core.set_key -> saveGeminiKey writes ~/.flow-mcp/gemini-key (0600) only after the
  key passes a format check AND Google accepts it (models list, key in a header, no TTS quota), so a bad paste can
  never replace a working key. set_key is deliberately NOT an MCP tool - a key typed into the panel never reaches
  Claude. Tested only on the rejection path, so the user's real key was never overwritten.
- Key format (2026-10-13): new Google AI Studio keys start "AQ" instead of "AIza", and saveGeminiKey's prefix check
  (^AIza...) refused them in the panel. It now checks only the shape (20-512 key characters, no spaces, no template
  text) and leaves validity to Google's own models-list check. Both requests send the key in the x-goog-api-key header,
  which is format-agnostic. Privacy scans before a push must look for AQ-style keys as well as AIza ones.
- CROSS-PLATFORM (2026-10-02): every OS difference lives in src/platform.ts - COMPUTER/BIN wording, moveToBin (Mac:
  rename into ~/.Trash; Windows: PowerShell Microsoft.VisualBasic ...SendToRecycleBin; Linux: `gio trash`, else
  ~/.local/share/Trash/files), extractZip (`tar` is bsdtar on macOS and Windows 10+ and reads ZIPs; `unzip` fallback),
  openUrl (open / cmd start / xdg-open), FFMPEG_HINT (brew / winget Gyan.FFmpeg / apt). Computer voices: `say` on a
  Mac; on Windows System.Speech through PowerShell, with the line passed via a file, never the command line. Chrome
  is looked for in Program Files, Program Files (x86) and %LOCALAPPDATA% too. discard's containment check uses
  path.relative, not "/" string tests (those refused everything on Windows). The panel words itself from
  voices().place (data-place spans + PLACE; Mac wording is the default, so a Mac is unchanged). Windows launcher:
  Flow Studio.cmd (CRLF kept by .gitattributes). Mac re-verified after the change: unzip of a real Flow ZIP, bin move
  plus three refusals, Mac wording, 9 voices listed, speech produced. The Windows branches have NOT run on a real PC.
- NEVER kill Claude Desktop's own flow-mcp process to load new code (did it 2026-10-01): Claude logs "Server
  disconnected" and does NOT restart it, so the app's flow connector stays dead until the user restarts Claude, and
  reconnect_session_connector cannot help (user-config servers are the user's to reconnect). Code sessions and the
  panel survive. To reload the PANEL only, restart the process that owns 8787 only when it is a standalone
  `node dist/studio.js`; if Claude's process owns it, the new code waits for the user's next Claude restart.
- Tile menus carry Material icon ligatures in their labels now ("downloadDownload"), but the accessible name still
  computes as "Download", so getByRole(..., { exact: true }) keeps working. Verified, not assumed.
- CHARACTER EDITOR (mapped 2026-10-02, editing Pip's coat to red): (1) the portrait's toolbar (`Download image`,
  `Delete image`) is `div.top-actions.hidden` - opacity 0, pointer-events none - until a REAL pointer moves over the
  picture, so a plain click times out on `img.preview-image`; savePortrait moves the mouse there first and downloads
  through the watched folders (the old `waitForEvent("download")` path is gone). (2) The editor ALWAYS draws 16:9
  (1376x768), whatever the portrait's shape: "make his coat red" turned a tall single Pip into THREE Pips side by side.
  editCharacter now appends "Exactly one <name> in the picture: never add copies...". (3) In its prompt box Ctrl/Cmd+A
  then Delete does nothing; Backspace clears. (4) `Format` is NOT an aspect setting: it replaces the prompt with a stock
  "studio shot of a person" template. (5) `Show history` lists every version with the prompt that made it.
  editCharacter presses Done on a leftover editor before starting (leaving any other way could drop a finished edit),
  never throws away a finished edit over a failed download (it returns a note), and with no `change` only re-saves the
  portrait. The stored look (characters.json) is quoted word for word in every scene's CHARACTER LOCK, so
  flow_character_edit takes `look` (the full new description); without it the change is appended "and this wins".
- ONE-MINUTE TOOL LIMIT: the desktop app's Code tab gives up on an MCP call after 60 s ("Request timed out", measured
  60.6 s on a character edit that went on to finish), and Codex does by default - while flow_wait defaulted to 240 s.
  That is every "Request timed out" in these sessions, and part of the 30-credit double spend. index.ts `patient()` now
  answers within 45 s (FLOW_MCP_PATIENCE_MS): a slower call returns `still_working` + `task_id`, keeps running, and
  flow_wait (job_ids may hold task ids) collects it; flow_wait itself returns within 40 s; flow_status lists
  `slow_calls`. Verified: a 3 s limit on flow_characters -> task id at 3.0 s, collected by flow_wait 1 s later.
- TESTING NEW CODE WITHOUT TOUCHING CLAUDE'S PROCESS: start `dist/index.js` from an MCP client script with
  FLOW_MCP_PORT=8799 and FLOW_MCP_HOME=<scratch dir>. Never reuse the real home for that: a process that owns a port
  writes a fresh token to HOME/token, which locks every client of the real owner out (401). Symlink characters.json into
  the scratch home when looks must persist. Give the client a 60 s request timeout so the app's limit is reproduced.
- FLOW IN ENGLISH (2026-10-13): every driver step finds a button by its ENGLISH accessible name (~45 labels), so a
  Google account set to another language made the whole MCP fail. Measured on a spare tab: `?hl=es` turned every label
  Spanish ("Inicio", "Menú para añadir contenido multimedia") on an English account, the choice holds through in-app
  navigation (grid -> /edit/ -> back), a plain reload drops it, and a Spanish Accept-Language changes nothing (the
  account's language wins over the browser's). So `?hl=en` overrides the account: launchChrome and getFlowPage load
  `inEnglish(url)`, ensureProjectGrid compares paths (an address ending ?hl=en is already the grid) and reloads with
  hl=en, and getFlowPage calls ensureEnglish, which reloads a non-English Flow page (`<html lang>`) and throws a clear
  message if it stays foreign. Verified: the Flow tab put into Spanish, then a free still through a test MCP ->
  switched to English, generated and downloaded (0 credits, 39 s).

- COMPACT STUDIO (2026-10-13, the user found it "too big and bulky"): one density pass over the CSS, same look (stripe,
  display font, orange tally, button styles). Floors kept on purpose: body and input text >= 16 px (iOS zooms into
  smaller inputs; the global mobile-first rule), buttons and segments >= 38-46 px tall. Title on one line, 12 px
  stripe, inputs 17 px with 10 px padding, labels 13 px, cards 14 px padding, headings 30 px, Roll bar 56 px. Pages
  are 23-35% shorter on a phone. It also fixed a sideways scroll: at 390 px wide the old page was 427 px (checked with
  a headless shot); every tab now fits at 375 px. Re-check with full-page headless shots per tab at 390 and 1440 wide
  and an overflow scan (elements whose right edge passes the viewport, tabs row excluded).
- GALLERY VIEWER (2026-10-13): Close and Move to Trash sat UNDER the media, and a tall clip (74vh) plus a wrapped path
  pushed them off screen. They are now a bar on top, and every clip and still plays in one fixed black frame
  (min(96dvh - 150px, 720px) tall, 960 px wide max, object-fit contain), so the viewer is the same size whatever is
  open. Dialogs were also stuck in the top-left corner: the `*{margin:0}` reset kills <dialog>'s centring, so dialog
  has margin:auto again. Close carries autofocus; showModal otherwise focused the red Trash button.
- AGENT BATCHES + THE LEFT-HAND MENU (2026-10-13). An 11-image flow_agent_images run in another session failed at
  once with "Could not switch Agent mode on" and made nothing. Flow was NOT redesigned (I first claimed it was; the
  user corrected me): the left "Project navigation" (All media, Images, Videos, Characters, Scenes, Uploads, Tools,
  Trash, Collapse) is where it always was. What was found, live:
  1. ESCAPE SHUTS THE LEFT MENU. It is a Material drawer (mat-sidenav), and Escape closes it whenever the keyboard focus
     is inside it. Clicking "All media" left the focus there, so the next dismissOverlays Escape shut the menu for the
     rest of the session (the user's menu vanished; traced with DEBUG=pw:api plus a second connection watching the
     menu). "All media" was then hidden and every later click on it waited out Playwright's 30 s default: a 3-image
     agent batch took 6.4 min. leaveSideMenu() blurs the focus after each menu click and before every dismissOverlays
     Escape. A page load restores the drawer to the saved state (localStorage flow-sidenav-collapsed, shared by every
     project in that Chrome).
  2. Collapse turns the menu into a strip of icons with no labels; getByText found nothing visible. clickProjectNav()
     matches the button by its text, which holds icon name and label in both states; openProjectNav() reloads once if
     the menu still is not showing. showAllMedia() falls back to the top bar's Filter menu (`Filtering and sorting
     options`: tick boxes, `Clear all filters`, Sort by Newest/Oldest) only when the menu cannot be used.
  3. The top bar also has a gear `Settings` ("View settings": Grid/Batch layout, tile size, toggles), so an unscoped
     getByRole("button", { name: "Settings" }) matched it AND the agent's Settings: strict-mode error. Scoped to
     `flow-base-prompt-box`.
  4. Some menus ignore Escape (the agent panel's model menu did) and leave `cdk-overlay-backdrop settings-menu-backdrop`
     over the page, swallowing every click, the Agent chip's included. dismissOverlays clicks showing backdrops away
     (closes the menu, picks nothing); setAgentMode clears them and closes the agent settings panel (`flow-agent-panel`
     -> `Back`; Escape does not close it, and while open it hides the Agent chip) before each try, and its error quotes
     what intercepted the click. If agent mode still cannot be used, every scene goes the one-by-one route.
  Progress names each step; FLOW_MCP_DEBUG=1 prints timed steps on stderr. Image models are now Nano Banana Pro,
  Nano Banana 2 Lite and Nano Banana 2.1 (all 0 credits at x1); plain "Nano Banana 2" is gone. The user's call: images
  ALWAYS default to the newest; newestNanoBanana() picks the highest version number that is not Lite from Flow's own
  menu, for image jobs with no model, "Nano Banana" or "Nano Banana 2", and for the agent's image default.
  Verified live, 0 credits: three 3-image batches (all from the agent, right order; 90 s each once All media stopped
  waiting, against 6.4 min), a batch with a scene forced missing (asked again, then one by one, composer moved from
  2 Lite to 2.1), and with the menu open and collapsed: flow_characters 6.6 s, flow_assets 5.6 s (was 15.5), the menu
  still open afterwards. Afterwards Flow had agent mode off, confirm back on Always, no backdrop, panel closed.
- RENAMED VIDEO NOT FOUND (2026-10-15, reported by a user of the public repo): "locator.waitFor: Timeout 30000ms
  exceeded ... flow-grid-tile-container[aria-label="<the prompt>"]". A video tile at rest has no media id, so TILE_ID_JS
  hands back "title:<Flow's title>"; runGeneration then renamed the tile to <project>-<stem> and asked downloadMedia
  for the OLD title, which no longer existed. The clip was finished and renamed in Flow (credits spent, file not
  downloaded). Now the handle follows the rename, and a tile that cannot be found again says so in words and points at
  flow_download. Not re-run on a paid clip yet; images are unaffected (they carry data-media-id).
  SAME USER, AFTER UPDATING (2026-10-16): "could not be found again in the grid (looked for "<the prompt>")". Watched
  live on a paid 4 s Omni clip (4 credits, user's OK), logging the top tile every second: 9 s titled with the PROMPT,
  no thumbnail, NO "NN%" yet; 12 s Flow's own short title ("Paper boat drifting across pond") and "0%"; 34 s "100%";
  35 s img[alt="Generated video thumbnail"]; 36 s the % gone. The old rule (no "NN%" = finished) took the tile in
  those first seconds, so the rename failed and the prompt-title then vanished. (The user guessed "after 100%"; it is
  the start.) freshMedia now counts a video tile without its thumbnail (or a <video>) as busy, and waitForNewMedia
  takes title-tracked tiles only once the same titles show on two polls running. Same clip with the fix: done in
  48 s, renamed SettleTest-scene-01, 4.0 s file downloaded.
- RETRY ONLY THE FAILED IMAGES (2026-10-18, the user's request). A batch that ends "done" with some scenes still
  failed (after the agent was asked again and the one-by-one route) now records job.failed_scenes (scene numbers).
  flow_retry on such a job queues a NEW agent batch of just those scenes with agent_numbers, so they save as scene-07,
  scene-12 (numberOf() in agentRound and the one-by-one fallback); the list moves to the new job so it is never retried
  twice. The Monitor shows "Retry N failed image(s)" on that batch (before, Retry only showed on failed jobs, and would
  have re-run the whole batch). The note now starts with "still failed: ..." (the panel clamps notes to two lines).
  Test hooks: FLOW_MCP_SIMULATE_MISSING=n drops scene n from agent rounds, FLOW_MCP_SIMULATE_FAILED=n skips its
  one-by-one rerun; neither applies to a retry batch. Verified live, 0 credits: 3 scenes with 2 forced to fail ->
  done with scene-01/03 and "still failed: scene 2", the panel button pressed in a headless panel -> only scene-02
  made -> folder 01, 02, 03; the button gone afterwards.
- TRASH GUARD WAS BLIND TO DUPLICATES: scanGrid keeps one entry per title, so trashAsset's "two items share this name"
  check never fired and it trashed one of several same-titled tiles. countTitled() counts copies by media id (images)
  and by how many show at once (id-less videos). Verified: three "Red fox sitting in snow" -> refused.
- BULK DOWNLOAD PACE (2026-10-19, the user's call: "trim down to random 4-4.4"). A 20-image agent batch took 231 s,
  113 s of it downloads at ~5.6 s each, all in the steps around Flow's tile menu (More options -> Download -> 1K
  Original size): a grid re-scan before every tile, hoverTile's fixed 900 ms, waitForDownloadedFile polling once a
  second (two equal sizes = 2 s minimum), and a fixed 800 ms after. Now: no re-scan when the tile is already mounted,
  a 250 ms hover then a wait for the More options button itself (locator.isVisible({ timeout }) does NOT wait - it
  answers at once), 250 ms polling, and each download held to a random 4-4.4 s (downloadPace). Measured on 6 images:
  4.2, 4.1, 4.2, 4.0, 4.4, 4.4 s, all 1024x1024 originals in scene order. Other hoverTile callers keep 900 ms.
- CAPTIONS (built 2026-10-08, `src/captions.ts`, Studio tab "Captions", MCP `flow_captions`): Homebrew's ffmpeg 8.1
  has NO text filters at all (no ass, subtitles, drawtext - no libass/freetype), so captions are drawn by headless
  Chrome (playwright-core `chromium.launch` on the system Chrome with a throwaway profile, never the Flow profile) as
  transparent full-frame PNGs, one per distinct caption state, played as an ffconcat image track with exact durations
  and `overlay`-ed onto the video (libx264 veryfast crf 18, AAC copied). Words come from whisper.cpp (`whisper-cli`,
  brew `whisper-cpp`) with `-ojf`: build words from TOKENS (leading space = new word), because `-ml 1 -sow` segments
  run each word into the next and hide every pause. Measured against the waveform: plain token offsets land within
  ~50 ms of the real word onset; `-dtw` (needs `-nfa`, else t_dtw is -1) was ~150 ms LATE; large-v3-turbo placed a
  word 0.6 s early and drops punctuation - so small.en > base.en > ... > turbo. 20 s of speech: 1 s to transcribe,
  ~0.3 s per preview, ~8 s to burn. Transcripts cache in ~/.flow-mcp/captions; the media route only serves
  OUTPUT_ROOT, uploads and that folder (previews 404'd until it was allowed). Edited text is re-timed by LCS against
  the heard words; a line break forces a new caption. Captions break at commas and sentence ends; `text-wrap:balance`
  stops a lone word on line two.
- TESTING THE PANEL without touching the real one or Flow: a script that sets FLOW_MCP_PORT=8799, FLOW_MCP_HOME and
  FLOW_MCP_OUTPUT to scratch dirs BEFORE dynamically importing dist/core.js + dist/server.js, overrides
  core.status/characters/assets (status -> getFlowState -> getBrowser LAUNCHES the Flow Chrome when CDP is down), then
  startServer(core); open studioUrl() (http://127.0.0.1:8799/?token=...) in the Browser pane. Kill the node pid itself afterwards - pkill on
  the background shell left it listening.
- Caption placement: `position` is bottom|middle|top or a number 0-100 (how far down the frame the caption's middle
  sits); the panel has an exact-height slider and tap-the-preview. Bold pop scales the spoken word by 1.06 - at 1.08
  with no word margin it swallowed the space beside it ("EVERYTHINGAFTER"), so words carry a .07em margin.
  First Ascent's finished film survived the Trash only because it was published in an artifact (film.mp4); it is back
  at ~/flow-mcp-out/Ascent/ascent-1080.mp4.
- Caption letters (2026-10-09): `letters` as_said | capitals | lowercase, per style in the panel (Bold pop defaults
  to capitals, the rest to as_said). It is a CSS text-transform on the drawn captions only; the .srt keeps the words as
  heard. capitals and lowercase drop trailing commas and full stops (? and ! stay), the short-form convention; capitals
  in a non-bold font take 1.2x the line width, lowercase in Arial Black 0.85x. Panel labels are "Normal / CAPS /
  lower" because "CAPITALS" and "lowercase" were cut off at 375 px wide.
- Speech model (2026-10-09, the user's call): it downloads BY ITSELF the first time words are needed - picking a video
  in the Captions tab, or the first flow_captions call - not from a button. ggml-base.en.bin, 148 MB, from
  huggingface ggerganov/whisper.cpp (FLOW_MCP_MODEL_URL for a mirror), into ~/.flow-mcp/models, via a .part file.
  It uses CURL, not fetch: Node's built-in fetch (undici) crashed the whole process with "assert(!this.paused)" when
  the server closed the connection mid-download, and that process is the panel or Claude's connector. caption_setup
  is "ready" once whisper-cli exists; the panel shows "Getting the speech model (148 MB, one time only)" while it
  downloads. Tested with a local stand-in server (HOME pointed at an empty folder): first use, two callers at once
  (one download), a second download in the same panel process, and an unreachable server (clear error, no leftovers).
  The real huggingface download has not been run from this code.
- Caption timing (2026-10-11, "words light up a bit late"): measured on the First Ascent narration against each word's
  real onset in the sound (words after a pause): whisper's token start was 0.00 s for about half and 0.13-0.18 s LATE
  for the rest (one outlier 0.53). AV sync tolerance is asymmetric (ITU-R BT.1359: a picture lagging its sound shows from
  ~45 ms, one leading it goes unnoticed to ~125 ms), so every caption state now starts LEAD = 0.12 s early (`lead`
  option, -0.5..0.5, MCP only). The .srt shifts with it (first cue 0.22 -> 0.10). Size is now a percentage too
  (`size` small|medium|large or 40-250; the panel has a 50-180 % slider; old saved presets map to 80/100/120).
- VOICEOVER IN THE USER'S OWN VOICE (2026-10-12): Flow's Voices tab holds only the 15 stock voices (the same as
  Google AI Studio's); the user's own voice comes with the "Me" avatar, and the only way to make it speak is a paid
  video take with reference_images ["asset:Me"] and the line in the prompt ("He says these exact words and nothing
  else: ..."), keeping just the sound (Omni 1.1 Flash 360p: 4/5/6/7 credits for 4/6/8/10 s). Flow cannot time speech
  to on-screen titles, so timing is local: flow_transcribe gives each word's start/end, and flow_assemble's
  voice_lines places each line (file, from, to, at, max_seconds -> atempo up to 1.25x, per-line loudnorm) at its own
  moment. The voice track is written as PCM WAV: AAC .m4a from delayed+mixed lines was unreadable ("Cannot calculate
  dts entry length"), and whisper-cli exits 0 and writes no JSON on unreadable audio, so transcribe now checks for it.
  Cut lines at the gap between words (midpoint), not word end + padding: padding pulled the next word's start in.
- CAPTION LANGUAGES (2026-10-13): the auto-downloaded model was English-only (base.en) and "auto" picked it, so a
  Spanish video got English-sounding nonsense with no error ("(speaking in foreign language)" at best). Now three
  models, each fetched on first need (FLOW_MCP_MODEL_BASE = mirror folder): base.en 148 MB for English (best timing;
  English fetches it even when a multilingual model exists, falling back to that one only if the download fails),
  large-v3-turbo-q5_0 574 MB for every other language, and base-q5_1 60 MB that only DETECTS the language for "auto"
  (whisper-cli -dl; the line "auto-detected language: xx" is on stderr and -np hides it). Measured on Mac `say` lines:
  turbo heard every Spanish/German word where small-q5_1 (190 MB) misheard "ni un solo" -> "guión solo"; word starts
  of both were within ~0.05 s of the waveform for most words; base-q5_1 detected 8/8 languages in 0.2 s. Detection
  runs once per video ("auto" has its own cache entry). UNSPACED languages (ja, zh, yue, th...) get words from
  Intl.Segmenter over a per-character timeline built from the tokens (tokens there are word pieces: 人/工/知/能), are
  joined with no space, hold 3x the words per caption and count as full-width; edited text is segmented the same way
  so alignText still matches. <html lang> is set so capitals follow the language (Turkish BİRLİKTE), RTL scripts get
  dir=rtl (checked with Arabic text: order and highlight right). The panel has a "Spoken language" select (37 languages
  + Detect automatically), defaulting to the browser's language when listed, else English; changing it re-listens and
  drops corrections. The panel read transcribe's `words` (now an array since flow_transcribe) as the word count; it
  now asks words:false and shows word_count.
- NAMES IN LOWERCASE CAPTIONS (2026-10-18, the user's rule: "always capitalize names even if lower case selected").
  namesIn(): a word written with a capital where no sentence starts (the speech model and corrections capitalise
  names), every other occurrence of it, plus `names` passed in (for a name that only ever starts sentences, "Juno");
  "I" is not a name. The page marks those words `.w.name{text-transform:none}`. Checked on Sol Tomorrow, boxed
  lowercase: "Sol said the same word every morning", "he just went". TRAP: the page script lives inside a TS template
  literal, so a regex there needs `\\p{L}` in the source - with `\p{L}` the page got `p{L}`, matched nothing, and
  the name stayed lowercase without any error.
- CAPTIONS WORKFLOW (the user's rule, 2026-10-18): transcribe first, show the words with likely mishearings fixed,
  get the user's OK, THEN make the video once. The playbook and the flow_captions description say so too.

- KOKORO (2026-10-29, the user's call: the default narration voice). `engine: "kokoro"` is now flow_narrate's default
  (then gemini, mac). It runs through kokoro-js (npm, so `npm install` is the whole setup on Mac and PC, no Python) in
  its OWN process, dist/kokoro-worker.js, so the 326 MB model and Hugging Face's fetch-based download never live in the
  panel or Claude's connector. The model downloads itself on first use into ~/.flow-mcp/models/kokoro (measured 17 s
  to 93 s); a take after that is ~2 s, 36 s of speech in 8 s. Takes run one at a time. Kokoro reads at most 510 phoneme
  tokens per pass and silently drops the rest, so the worker splits sentences into <=300-character chunks; each pass
  also opens with ~0.45 s of silence (joins measured 1.1 s), so every chunk is trimmed to its speech and joined with a
  0.4 s pause. A 538-character line checked with whisper: every word present, pauses 0.26-0.67 s. 28 English voices,
  graded on the model card (af_heart A, af_bella A-; the user's pick am_michael C+, the default), `speed` 0.5-2 (panel
  slider 0.70-1.30). When Google's daily limit answers 429/quota, a gemini take is recorded with Kokoro and the result
  carries `fell_back_from` + a note - that fallback is NOT tested against a real exhausted key yet. Voice tab: Kokoro |
  Google AI Studio, each engine keeps its own voice pick (S.narrate.kokoroVoice / geminiVoice).
- COMPUTER VOICES REMOVED (2026-10-29, the user's call): the `mac` engine (`say` on a Mac, System.Speech on Windows),
  localVoices and speakLocally are gone; narration is kokoro | gemini only. A panel that saved engine "mac" switches
  to Kokoro. Kokoro was kept local at first; the user cleared it for GitHub on 2026-11-07.
- NARRATION RUNS IN THE CALLER (2026-10-29): voices/narrate are module functions (voicesHere, narrateHere) used by
  LocalCore AND RemoteCore, because they never touch Chrome. Claude Desktop's own flow-mcp often owns 8787 with code a
  release behind (the user cannot always restart), and a client forwarding narrate to it got the old engine list.
  Verified: a fresh client process recorded a Kokoro line while the stale owner (pid unchanged) kept 8787. The panel
  page itself is read from disk on every request, so after a build the PANEL is new while its API is the owner's: the
  Voice tab stays broken until the owner restarts. story_pitches (playbook) is served by the caller's index.ts too.
- FIRST FRAME FROM A CLIP (2026-10-29): flow_generate's `first_frame` may be a finished .mp4; the queue swaps in its
  last frame (extractLastFrame), i.e. chain_previous across separate calls, so each clip can be reviewed before the
  next is paid for. Made for The Last Slice (3 x 10 s Omni 1.1 Flash 720p = 45 credits, every join invisible).
- CAPTIONS FROM THE CLEAN NARRATION (2026-10-29, captions came out "off" on The Last Slice): transcribing the MIXED
  film (narration + the clips' crashes at 30%) made whisper squeeze the first five words after each pause onto one
  instant (10.18 s, zero length) and drop all punctuation, so the panel's captions ran up to 1.5 s early. flow_assemble
  keeps the narration as <film>-voice.wav on the film's timeline (it can be shorter than the film); transcribe now
  hears that instead. Even the clean track squeezed words after long silences ("Why risk it all for one" at 20.24 s),
  so its spoken stretches (silencedetect -40 dB, >= 0.6 s) are each heard separately and shifted back. Measured against
  the known narration times: Tonight 10.41 (true 10.42), Why 20.42 (20.42), waiting 27.03 (27.0), punctuation back.
  Cache key carries the voice track + "spans". Transcribe/captions now also run in the CALLER like narration.
- CAPTIONS ON DIALOGUE (2026-10-30, First Lesson: two people talking in a car, no narration track): heard whole, the
  engine noise made whisper put "See?" 0.5 s and "You were braver" 0.9 s early. Every non-clean track is now cut into
  speech stretches by whisper.cpp's own detector, `whisper-vad-speech-segments` (ships with brew whisper-cpp; model
  ggml-silero-v5.1.2.bin, 0.9 MB, fetched on first use from huggingface ggml-org/whisper-vad), each heard on its own,
  and no word may start before its stretch's detected onset (whisper liked to start the first word at the window's
  edge, 0.3 s early). whisper-cli's own --vad is NOT usable for this: its token times are on the squeezed timeline and
  its segments run on through seconds of noise. The detector's list comes out once (stdout or stderr) in centiseconds.
  A first stretch within 2 s of the start is opened to 0:00 with no floor ("Dad!" over the stall noise was missed).
  Measured against the loudness (-40 -> -20 dB jumps): See? 15.39, Don't 18.27, You 23.78, all exact; The Last Slice
  (clean track, silencedetect path) unchanged. Cache tag "spans-v5".
- LAST FRAME FROM A CLIP (2026-10-30): flow_generate's `last_frame` may be a finished .mp4; the queue swaps in its
  FIRST frame (extractFirstFrame in chain.ts). With first_frame = the clip before and last_frame = the clip after, a
  middle clip is redone with both cuts invisible (Midnight clip 2: Flow had dissolved from the gears to the clock face;
  the redo is one move down, and its last frame matched clip 3's first exactly).
- CORRECTED WORDS TAKE THE MISHEARD WORD'S TIME (2026-10-30, Midnight): alignText spread an unmatched corrected word
  over the whole gap between its matched neighbours, so "Pim" (heard "Pym") started right after the previous line,
  4.6 s early. Now the heard words in the same gap are used: equal counts map one to one ("Pym"->"Pim", "12"->"twelve"),
  otherwise the corrected words share the heard words' stretch. Checked: "Pim found the" 10.30 s (line placed at 10.5).
- ALIGNMENT, TWO MORE CASES (2026-10-30, Last Train dialogue): (1) a word the listener missed entirely ("That" in
  "That was the 949") sat at the start of the pause before it (2 s early); now it goes just before the next word, 0.3 s
  per word. (2) whisper prints a speaker-change dash as its own token; pairing "fifty" with "-" made a zero-length
  caption. Only tokens with letters or digits count when corrected words borrow heard times.
- OPENING STRETCH (2026-10-30, Last Train: footsteps for 1.3 s before the first line): opening the first stretch to
  0:00 with no floor bunched Theo's whole line at 0:00. It now starts 0.2 s before the first loud spike (18 dB over the
  quietest fifth of the track, or the detector's onset if earlier), which is also its floor. Checked: Last Train
  "You" 1.26 / "fifteen" 1.98 (speech 1.3-3.0), First Lesson "Dad!" 0.53 (spike 0.55). Cache tag "spans-v7".
- NEW PROJECT, TRIMS, END CARD (2026-10-30, for a UGC ad shot from scratch): `flow_new_project` (createProject in
  flow.ts) - Flow's home page has one button "New project" (getByRole button /new project/i, mapped live), which opens
  /project/<uuid>; the project's name is the textbox "Editable text" on the project page, filled + Enter. Not yet run
  live (its first run was meant to be on camera). flow_assemble got `trims` (one {from,to}|null per clip, applied as
  input -ss/-t, clamped to the clip) and `end_card` {text, seconds}: renderEndCard (captions.ts, the captions' headless
  Chrome) draws big centred words (12% of the frame's short side, 8.5% past 40 characters) over the last kept frame,
  blurred 28 px at 42% brightness, saved as <name>-endcard.mp4 with silent audio and joined like a clip. Tested on
  Last Train: trims [{from:1}, null, {to:8}] + a 2.5 s card -> 29.55 s, 4.7 s to make.
- SETTINGS POPOVER CLOSED BY THE MODEL MENU'S ESCAPE (2026-10-30, first image in a brand-new project): the project
  already sat on the newest Nano Banana, so pickModel closed its menu with Escape - which also closed the settings
  popover, and the next pickRadio failed with 'Flow has no "x2" option'. pickRadio now reopens the popover
  (openSettings) before giving up. Until the owner process reloads, naming the model ("Nano Banana 2.1") avoids it.
- FIRST FRAME AT A CHOSEN SECOND (2026-10-30, KOVA bottle ad: clip 1's speech ended at 6.5 s, then 3 s of nodding):
  flow_generate's `first_frame_at` (seconds) with a clip as first_frame starts the next clip from that frame instead of
  the last (extractFrameAt in chain.ts); flow_assemble's `trims` cuts the earlier clip at the same second, so the join
  stays invisible with no editor. The user's line for the video: "Flow MCP cuts it for you." Also: size clips to their
  words (Omni 4/6/8/10 s) instead of always 10 s.
- PRODUCT FLIPS MORPH (2026-10-30, KOVA clip 2, 10 credits): "turn the bottle upside down, shake, turn it upright" came back
  with the lid jumping to the other end of the bottle around 4.3 s, while the first and last frames looked perfect, so a
  start/end check missed it. A symmetric object turned end over end loses its ends. The playbook now says: keep a
  product's orientation fixed, and check every 1/8 s of motion before showing a clip.
- B-ROLL INSERTS + OUTFIT (2026-10-30, matcha UGC ad, the structure the user took from ChatGPT: talk / product shot /
  talk). flow_assemble `inserts` [{clip, over, at, seconds, from, volume}] lays a cutaway's picture over part of a clip
  while that clip's own sound keeps playing: the line "Strawberry, milk, and matcha..." from clip 3 plays over the drink
  close-up and the picture cuts back to her on "Would you try it", in sync. voice_lines was wrong for this: it levels
  each line to -16 LUFS while Flow takes sit near -24, an 8 dB jump. flow_generate `outfit` (per scene) keeps the
  character lock on face/hair/build but takes the clothes from the scene; without it the lock's saved look (Skye's
  denim shirt) fights a costume (cream sweatshirt). Both need the owner process restarted; this ad was cut by running
  dist/assemble.js directly. Talking clips: R2V with ["asset:Skye", the car still] (her saved voice Aoede in both);
  product shot: I2V from a free still. 3 clips, 40 credits, every clip right first time.
- MATCHA AD V2 + LOUDNESS (2026-10-30): flow_assemble `loudness` (LUFS, -30..-9) runs loudnorm on the finished mix;
  Flow takes sit near -24 LUFS, quiet on a phone, so ads go out at -14. "Too static, like a robot" was fixed with a
  hand-held selfie take (her arm runs out of frame, gentle sway) and one simple action with the product already in
  hand (one sip through a straw), plus a hand-held arc on the B-roll instead of a locked-off cup. Both passed the 1/8 s
  check first time (22 credits). Flow's "Add AI credits" banner (low balance) also ends in "credits": the quote is now
  read from a link named "<N> credits" only. A take can open on a stray half-word (heard as "suffix"): listen to the
  first second of every take and trim it.
- SIP CLIPS + REPEATED LINES (2026-10-30, matcha v3, 12 credits): with a CLEAR straw the model never moved liquid up it
  ("when she drinks nothing going up on the straw"); the redo used an opaque pink paper straw, in the free still first
  and then in the prompt, and passed the 1/8 s check. The take then said "Would you try?" and then the whole line
  ("Would you try it, or stick to coffee?"). Cut the repeat with no new code: list the clip TWICE in flow_assemble's
  `clips` with two `trims` that skip the first attempt, cutting in the quiet gaps (token times + 50 ms RMS). Same pose on
  both sides, so the jump is barely visible. Transcribe EVERY take with token times before showing it.
  The first v3 cut was wrong at the clip 2 -> 3 join (the user heard it): scene-10 opens on a stray syllable
  (0.05-0.35 s, heard as "This.") and I cut at 0.3, leaving its tail on the cut; and that take's room noise sat 8 dB
  above clip 2's, so the background jumped. trims entries now take `volume` (0-2), `fade_in`, `fade_out`, and every
  trimmed edge gets a 15 ms fade so a cut never clicks. Fixed with from 0.45, volume 0.4 on the sip stretch: the level
  is -38 on both sides of the cut. Check 50 ms RMS ACROSS every join, not just the words.
  Then an "s" was still audible (the user again): plain RMS hid it under the room noise. Above 4 kHz
  (highpass=f=4000 twice, 20 ms RMS) it stood out: -31 dB at 0.40-0.56 s of the take against -89 around it, plus a
  40 ms tick at 3.46. Cut points moved to 0.6 / 3.44 / 4.44; every join now reads -82 dB or lower in that band. Check
  the HISS BAND across every join too, not only loudness and words.
- CHARACTER FROM A PICTURE KEPT A STALE LOOK (2026-10-30, protein soda ad): characters.json is keyed by name and only
  `describe` wrote it, so a new "Maya" made from the user's photo would have been locked to an OLD Maya description
  (ponytail, mustard sweater) in every scene. flow_character now takes `look` (the picture in words) with `image`, and
  without it drops any older description under that name (forgetCharacter). Needs the owner restart; until then the
  look was written with dist/flow.js rememberCharacter directly.
- "PROMINENT PEOPLE" REFUSAL (2026-10-30, protein soda clip 1): a character made from the USER'S UPLOADED PHOTO made
  free stills fine, but every VIDEO with it failed: the tile said "This prompt might violate our policies about
  generating prominent people" (refunded, 61 credits kept). The queue only reported a generic "failed" and pressed
  Flow's Retry, which cannot help. waitForNewMedia now reads `.error-message-text` (errorReason; checked on the live
  tile), never retries a policy refusal, and says in Flow's words what happened plus what to do: draw the character
  from a description instead. Never try to get the same face past the filter.
- NO SUBTITLES BY DEFAULT (2026-10-30, the user's rule: "it should be default for you to tell flow never to generate
  subtitles"). Omni burned garbled captions ("thyel", "voch", "roil") into 0.8-4.9 s of a 15-credit talking clip, though
  the prompt said "No text, captions or subtitles" near its end. core.generate now opens AND closes every video prompt
  with a no-subtitles/no-text clause; `on_screen_text: true` on a scene turns it off (a sign, a title card). Checked by
  building prompts with a stubbed queue. Captions are made afterwards with flow_captions, where the words are checked.
- PHONE IN THE SHOT + CROP (2026-10-30, protein soda clip 3, 12 credits, only 9 left so no redo): the prompt said "the
  phone is propped upright ... she is never holding the phone", and Omni drew a second iPhone on a stand in the
  bottom-left corner for the whole clip. Naming an object, even to rule it out, can put it in the picture: describe the
  camera ("a fixed camera at her eye level, about 70 cm away") and never mention the phone. flow_assemble `trims`
  entries now take `crop` {x, y, w, h?} (fractions; h defaults to w so the shape holds): {x:0, y:0, w:0.78} punched in
  1.28x and dropped the corner; checked at 2 frames a second along the bottom edge, nothing left. The punch-in sits
  right after the can cutaway, where an editor would put one anyway. Ad: protein-soda-ad.mp4, 16.4 s, -13.1 LUFS.
- REFRAMING SOMEONE ELSE'S EXPORT (2026-10-30): the user cut the ad in another Google tool and got a 1920x1080 file with
  the vertical picture in the middle (x 656-1263), white bars both sides, a soft subtitle track, and Gemini's sparkle
  mark in the picture's bottom-right corner. flow_assemble now sizes a cropped clip by what it KEEPS (it used to size the
  film by the landscape canvas), crop fractions go down to 0.1, and `size` ("1080x1920") sets the master. One clip with
  crop {x:0.3638, y:0, w:0.2724, h:0.8602} -> 1080x1920, bars and mark gone (corner checked once a second), subtitle
  track dropped, -13.9 LUFS. Voice check by median pitch (numpy autocorrelation): Flow's Callirrhoe takes ~215 Hz, that
  tool's takes ~230 Hz on both talking clips, so its voice is consistent within itself but not Flow's.
- CAPTION CORRECTIONS SPLITTING A WORD WERE IGNORED (2026-10-30, matcha ad): whisper heard "your iced" as "youriced"; the
  corrected text was compared with the transcript with every space removed, so "your iced" == "youriced" and the
  correction was dropped as "no change". timedWords now compares word by word (space-free only for unspaced languages).
  Also, burnCaptions/previewCaptions called directly with no `size`/`position` drew tiny serif captions (no font size
  on the page): they now default to medium/bottom themselves. Both need the owner restart; the matcha captions were
  made by running dist/captions.js directly. Two looks for the two ads, the user's call: soda = bold, lime #B8E62E;
  matcha = highlight, strawberry #F2557E.
- HITCH AT EVERY JOIN (2026-10-31, the user saw it at 47-48 s of Three Tiers): AI clips carry 0.03-0.05 s more sound
  than picture, and the concat filter pads the shorter picture with repeated frames, so each cut froze for a frame or
  two (found at 37.79/38.00/48.04 s by frame differences < 0.2). assemble's probe now takes the VIDEO stream's duration
  and trims every clip's sound to it (atrim=end). Checked: the same three clips -> no frozen frames, cuts exactly at
  37.75 and 47.75, picture and sound both 57.75 s. When joining by hand, trim the audio to the picture the same way.
- SHARPNESS SNAP AT A CONTINUATION (2026-10-31, "a skip frame" at 47.75 s of Three Tiers): a clip animated from the
  previous clip's exact last frame matched it in position, zoom and colour, but Omni clips soften over their 10 s
  while the continuation is drawn from a crisp still: detail jumped 190 -> 330 (Laplacian variance) in one frame.
  flow_assemble `trims[i].soften_in` (seconds) measures both sides, picks the gblur sigma that matches the earlier
  clip's end (0.6 here) and fades that blur out over the given time: the curve now runs 1895 -> 1779 -> 1701, no step.
  Tried and REJECTED: dissolving from the frozen last frame (stalls the motion for two frames: a hitch of its own) and
  a 3-frame crossfade of the moving tails (ghosted both faces into double images). The remaining tiny jump is the
  model redrawing the frame; only a new clip can remove it.
- LOUDNESS LANDS ON TARGET (2026-10-31): flow_assemble's single loudnorm pass is held back by its -1.5 dBTP ceiling
  (Three Tiers: asked -14, got -14.9; the ads earlier came out -13.1/-13.9). It now measures the finished film and, when
  more than 0.3 LU off, corrects with plain gain + alimiter (limit 0.84) on a video-copy remux; the result carries
  `loudness`. Three Tiers: -14.1 LUFS, true peak -1.4 dBTP.
- CONTINUATION CAMERA (2026-10-31, Three Tiers clip 6, five takes): a clip animated from the previous clip's last frame
  must keep the camera moving the SAME WAY. Clip 5 ended drifting slowly backwards; takes that pushed in (or pulled
  back to make room for a dismount) read as a "skip" at the join even with matching frames. Measure the drift on both
  sides (best-fit scale of the top band between frames 12 apart: s>1 = moving back) and name it in the prompt ("keeps
  drifting very slowly backwards, exactly as it already is; never moves toward them"). A whisper slice that cuts a
  line's first word in half invents words ("Told" -> "Totally"): it is not a false start.
- WATERMARK (2026-10-31, the user asked): Google's video models (Vids, Flow) put a four-point sparkle, 71 px at
  1080p, in the bottom-right corner (centre ~1740,900). flow_assemble `remove_watermark: true` finds it without being
  told where: frames sampled across every clip at film size (1.5 per second), each pixel's 5th-percentile value, points
  45+ brighter than their 31x31 neighbourhood, the densest 100 px window = the mark (a white wall shared by clips also
  passes, so never take the bbox of all hits). Its centre is see-through and barely stands out, so the mask is a filled
  astroid around that box (P5 PGM), painted out with `removelogo` on the joined picture. Three Tiers: box 1704-1775 x
  864-935, corner shows plain cobbles at 5 moments. With 32 samples only the bottom half registered: keep the sample
  count up. The invisible SynthID mark stays; platforms still expect an AI-content label.
- WATERMARK ON VERTICAL FILMS (2026-11-01, Glow UGC): watermarkMask scaled its search window by height / 1080, so a 1080x1920
  film got a 178 px window, spurious bright points widened the box to 125x93, and a corner of the sparkle stayed visible
  while the tool reported "painted out". Scale is now by the short side: box 864-935 x 1704-1776, the same 71 px mark.
  Always look at the corner after painting; the returned message only says a mask was made. Faint smudges remain where
  the mark crossed sharp edges.
- MUSIC UNDER A VOICE + THICK WATERMARK (2026-11-01, The Last Delivery): flow_assemble `duck_music` pulls the music down with sidechaincompress while the voice
  speaks, and `music_curve` [{at, volume}] shapes it over the film (straight lines, volume expression with eval=frame). A long Extend chain redraws
  Google's sparkle each hop, so by clip 8 it had a black outline and a fatter diamond that the star mask missed while the tool still said "painted out"
  (outline visible at 72 and 88 s). `watermark_margin` (10 here) grows the mask and makes it a diamond: no outline, a soft smudge remains on hard texture.
  `end_hold` {seconds, fade} holds the last frame and fades the picture to black (music_curve fades the sound with it). Checked on The Last Delivery: 103.75 s, -14.4 LUFS.
  The speech check hears "deliveries stopped" as "delivery stopped" on both Tyra and Kokoro: it is the listener, not the voice. Pass the real words as `text` to burnCaptions.

- COLLECTIONS = ONE DOWNLOAD FOR A WHOLE BATCH (mapped live 2026-11-07, the user's idea). Left menu "Library" ->
  `Create collection` adds an entry to list "Collections" with textbox "Rename item" (fill + Enter). Cmd+click (Ctrl
  on a PC, not checked) selects grid tiles (an inner `.selected`; no checkbox, the hover bar is only Favorite / Reuse
  prompt / More options); dragging one selected tile WITH the key held drops the whole selection on a collection entry
  (without the key only the dragged tile goes). Adding MOVES the images out of All media; the collection shows in the
  grid as `<flow-collection-tile>` (TILE_ID_JS and scanGrid now skip it: its thumbnail changes as items are added, so it
  passed for a new image). Collection view `/project/<id>/collection/<uuid>`: the top bar's `More options` (NOT
  "More options for the project", which holds Delete) -> `Download collection` -> one ZIP built in the page (blob: URL)
  of the 1K originals, each `<title, spaces as _>_<first 8 chars of the media id>.jpg`. Flow can leave out an image that
  has only just arrived (1 of 2 missing once, both there a moment later), so collectAndDownload checks the ZIP against
  the list and downloads again, up to 3 times. Agent batches with original quality now go: match tiles -> collection
  `<folder>-<job id>` -> one ZIP. A collection failure stops the batch (CollectionError) and never re-downloads one by
  one or re-generates; flow_download `collection` fetches a whole collection. And when Agent mode fails outright, the
  batch now stops with the reason instead of making every image one by one (the user: "I always see you creating one by
  one"). 3 images: 17 s end to end, most of it page loads.
- STYLE REFERENCES CONTAMINATE CUT-OUTS (2026-11-07, Gran Colombia set): a 17-image agent batch with ONE style
  reference (a ball in a hat on a map) asked for balls alone on pure green, faceless and bare-headed; 10 of 13 came
  back on the reference's map, 6 wore its hat, some had faces, and "the hat on its own" was a ball wearing it. The agent
  copies a reference's background and props whatever the words say. Green-screen cut-outs go WITHOUT a reference.
- AGENT BATCH MATCHING + COLLECTION CHECK (2026-11-07): (1) 8 scenes sharing one long style paragraph matched 1 of 7
  pictures: the shared words drowned each scene's own. matchScenes now drops words that 60%+ of the scenes share and
  matches on the rest at a 0.3 threshold (unit-checked: 4/4 right). (2) After the drag, the collection page did not
  list the just-moved images until reloaded, so the tool thought the move failed and then tried to re-select images no
  longer in the grid ("None of the 1 image(s) could be selected"). It now reloads the collection before counting.
- FLOW UPDATE (mapped live 2026-11-21, nothing spent). (1) The agent switch is now `Flow Agent` (a `.switch` button with
  aria-pressed; was `Agent`), its prompt box reads "Describe your goal", and its settings button is `Agent settings`
  (was `Settings`). agentToggle() matches /^(Flow )?Agent$/. (2) The agent settings panel (`flow-agent-panel`) keeps the
  Confirm radios (Always/Never) but has NO Save button any more: every change saves as it is made. Image defaults sit
  one level deeper behind the button "Image defaults <model>, <aspect>, <n> output" (radiogroup "Model" with radios
  "🍌 Nano Banana 2.1" etc., aspect radios, x1-x4, Thinking level), with its own Back; closeAgentSettings presses Back
  up to three times. There is also "Video defaults" and a project "Memory". (3) New video model **Omni 1.2 Flash**,
  Flow's default, with a `Length` slider (input type=range 0..12 = 3..15 s; the popover shows "Length N Sec") instead
  of the 4s/6s/8s/10s radios. pickDuration moves it by keys from Home and checks the "N Sec" text. Quotes, 720p:
  3 credits a second to 10 s, then 6 (4=12, 8=24, 10=30, 11=36, 15=60); 360p: 1 a second to 10 s, then 2 (12=14,
  15=20). Omni 1.1 Flash still has the radios (10 s 720p = 15). The model menu marks Omni 1.1 Flash, Veo 3.1 - Fast
  and Veo 3.1 - Quality "Leaving Dec 5" (pickModel matches by includes, so the suffix is harmless). (4) Image mode has
  a new "Thinking level" (Low/Medium/High) for Nano Banana 2.1; not driven. (5) Unchanged: `.ProseMirror` prompt box
  ("What do you want to create?"), Clear prompt, Settings trigger, Start/End (+ "Swap first and last frames"), the
  ingredients picker and its tabs (Uploads included), Add media menu (Upload, New collection, Create character, New
  scene), tile menu and the Download submenu (1K/2K; 4K disabled). The left menu of a project with no videos or
  uploads shows no Videos/Uploads entries, plus a new `Create tool`. Checked with a test MCP: lengths quoted 21
  (Omni 1.2 7 s 720p), 14 (12 s 360p) and 10 (Omni 1.1 6 s) with max_credits 0, and a free image made end to end; then a 5-image agent batch (5 of 5 from the agent, in order, agent off and confirm back on Always afterwards, 0 credits) and one paid Omni 1.2 Flash clip, 3 s at 360p for 3 credits (the user's OK): 360x640, 3.0 s with sound, clean at 8 frames a second.

## Browser mode: window or headless (2026-11-29, the user's call: "let it be a selectable option")

- chrome.ts: preferredMode() = FLOW_MCP_HEADLESS (1/0/true/false) > <HOME>/settings.json {"browser"} > visible.
  It only decides how Chrome STARTS: getBrowser connects to whatever Flow Chrome is running (the first headless build
  threw "already running in visible mode" and failed every job until the window was closed by hand). runningMode()
  reads HeadlessChrome from /json/version. restartFlowChrome(mode) remembers the open Flow page (project URL from
  /json/list), sends CDP Browser.close, waits for the port and the profile lock, relaunches on that URL.
- core.browser({mode}) (MCP flow_browser, Studio /api/browser, header pill): saves the choice; restarts Chrome only when
  no job is queued or running, else says it switches when the queue is empty. An env-forced mode refuses a conflicting
  choice with the reason. flow_status carries browser {preferred, source, running}. npm run login restarts a headless
  Chrome as a window (refuses if the owner server's queue is busy) and reminds that the saved mode is headless.
- Verified live on the signed-in profile (scratchpad browsertest.mjs): visible -> headless kept sign-in AND the
  project; a free image generated + downloaded headless; a switch asked mid-job was deferred, the job finished, the
  status showed the pending switch; back to visible with the project; env override refused; npm run login brought the
  window back on the project. Headless says so in its user agent and we never hide it (no evasion).

## Studio tools (2026-11-29, in progress)

- src/studio/: media.ts (cancellable ffmpeg with progress, probe + faststart atom check, loudnorm-JSON loudness - ffmpeg 4.2
  has no ebur128 framelog -, detectors, RMS envelope), platforms.ts (one platform table), qc.ts (flow_qc), deliver.ts
  (flow_deliver), grade.ts (flow_grade), autocut.ts (flow_autocut), broll.ts (flow_broll), musicfit.ts (flow_music_fit).
  All six are MCP tools and task tools. flow_assemble now writes <film>.timeline.json (joins) for flow_qc.
- Verified directly (scratchpad qctest/delivertest/gradetest/studiotest): all pass. Fixes found on the way: captions
  were broken on Windows (ffmpeg concat list needs forward slashes, entries relative); captions now take `safe`
  margins (flow_captions `platform`), measured clear of TikTok's right 14%/bottom 25%; full-range (yuvj420p) sources
  are converted to tv range; grade anchors levels at the midpoint; beat onsets corrected for the 81 ms window latency.
- NOT done yet: MCP-level task tests of the studio tools, skills/README update for them, scripts/install-ffmpeg.* not run.

## Omni prompting from published guides + flow_prompt_check (2026-11-29, the user sent three guides)

- Sources: Google DeepMind's Gemini Omni prompt guide (via novoads/agent-skills shared/skills/gemini-omni-flash/prompting/
  guide.md), Morphic's Gemini Omni Flash 1.1 how-to, flaqai/awesome-gemini-omni-flash prompts/advanced-editing-camera.md.
  Third-party, NOT yet measured in Flow; where a Flow measurement disagrees, the measurement wins.
- src/promptcraft.ts now owns prompt assembly (composePrompt, moved out of core.generate). New clauses on VIDEO prompts:
  "ONE CONTINUOUS SHOT" (Omni builds a multi-shot mini-story by default; scene `cuts: true` turns it off) and, when the
  prompt quotes speech, "only the quoted words are spoken, each line once, nothing before or after" (stray syllables and
  repeated lines seen on matcha v3). flow_edit prompts get "Change only that. Keep everything else exactly the same..."
  unless they already say so (composeEditPrompt) and an `advice` note on compound edits.
- adviseScene (free lint): spoken words vs clip length at 2.8 words/s after the first second (4 s=8, 6=14, 8=19, 10=25,
  12=30, 15=39; novoads' measurement), no sound named (Omni adds generic music), 4+ moving people, a device named to rule
  it out, clear straw, product flipped, turn while tracking, references skipped by frames / with no stated job, a cut in a
  one-shot clip, non-Latin on-screen text. Served as flow_prompt_check (read-only, runs in the caller like narrate),
  returned as `advice` by flow_generate, and the first notes are in the credit approval prompt.
- 10 new techniques (49): push-in, tilt-reveal, over-shoulder, smartphone, webcam, film-camera; new category `effect`:
  trigger-transform, sketch-to-footage, selective-style, dive-into-picture. Studio's technique menu has an Effects group.
- Verified (scratchpad promptcheck.mjs): module checks, MCP list/call (31 tools), techniques by category, skill text
  served, LocalCore.generate with a stubbed queue (same prompt, advice returned). The new clauses have NOT been tried on a
  paid clip yet: watch the first Omni clips for any change in behaviour.

## Videos as ingredients + detail rule (2026-11-29, the user's call: detailed prompts, videos to imitate or edit)

- MAPPED LIVE (scratch project "Nov 29 - 06:18", nothing generated): Video + Ingredients composer -> `Add ingredients to
  the prompt box` -> picker (combobox "Select project" = other projects' assets too, tabs All/Images/Videos/Voices/
  Characters/Uploads, "Search assets", listbox "Asset list"). Videos tab: the selected video previews with clock texts
  "mm:ss:ff" (24 fps; [trim start, trim end]), Play, Unmute, div[role=slider] "Trim start"/"Trim end" (aria-valuenow in
  seconds, but it lags and mixes up while dragging: trust the clocks), `Add to prompt`. The PREVIEWED option has class
  `asset-item-active` (aria-selected stays "false"); the tab previews its first video and a search its only match, and
  clicking an already-previewed option ATTACHES it at once, untrimmed. Arrow keys do not move the handles (they moved
  the picker's tabs): drag with the mouse, check the clocks. Search is unreliable ("No assets found." for a title found a
  minute before) and keeps its text between openings. An attached asset disappears from the picker's list.
- With a video chip attached: the Length slider goes, "Length based on ingredient · Ns" appears, only Omni models are
  offered, and the quote follows. FLOW COUNTS TO THE TRIM END, NOT THE SPAN: 3.00-7.00 -> 7 s (21 credits), 1.04-4.54 ->
  4 s, 3.96-6.00 -> 6 s, 0.08-3.97 -> 3 s. Whether the finished clip also runs to the trim end is NOT known (no paid run).
  So a LOCAL video with from >= 0.5 is cut with ffmpeg (chain.ts cutVideoPart, re-encoded) before upload and attached
  untrimmed; an asset: video is trimmed in the picker and priced to its end (advice says so).
- Chips: `Clear prompt` did not reliably remove them; hovering a chip shows a "cancel" icon and a click removes it
  (removeIngredientChips, now run at the start of every runGeneration and on any failure after attaching).
- Uploading a VIDEO opens dialog "Rights to use this video" (Cancel / I agree / I agree, do not show again). That is the
  user's statement to make: answerRightsDialog cancels and throws a message telling them to answer it once by hand.
  Never click I agree for them. Consequently an uploaded video tile was never seen; waitForUpload's video branch
  (flow-video-tile img, no "NN%") is unverified.
- Built: scene `reference_videos` [{video, from, to, use: edit|motion|camera|likeness|style}] (max 3, Omni, never with
  frames; core.generate refuses bad combos before queueing). composePrompt adds one explicit sentence per `use`.
  runGeneration skips pickDuration with videos, attaches them, re-reads the quote (quoteNow) and only then checks
  max_credits. adviseScene covers frames/Veo/duration/no-use/trim-end pricing/likeness span. flow_edit's description
  points to `use: "edit"` for redoing PART of a clip with a quote first.
- Verified: live attach/trim/quote/remove (2.00-6.00 exact, 3.6 s), driver functions from dist; scratchpad videoref.mjs
  (prompt clauses, advice, validation, real ffmpeg cut 2-5 s = 3.0 s, MCP schema). NOT verified: a paid generation with a
  video ingredient (what Omni does with edit vs motion), a video upload past the rights dialog.
- Detail rule (replaces "intent, not instructions"): describe setting, characters (every clip) and light in full, the
  camera in cinematographer's terms (shot size, lens mm, height/angle, ONE move with direction, speed and end frame), and
  what must not change; leave out only physics and everyday knowledge. Camera vocabulary list in playbook + PROMPTS.md.

## Previs: storyboards and 3D blocking (2026-11-29, the user sent two samples)

- Samples studied with yt-dlp (frames + YouTube auto captions; no whisper on this PC): a ComfyUI reel (8-panel pencil
  storyboard with mannequins, each panel "N SHOT · MOVE", red arrows = action/ball path, blue = camera, legend, notes box,
  one 11 s Seedance clip following it panel by panel) and AI Border's "I Directed AI Video Inside Blender" (Higgsfield
  Blender plugin: grey primitives + camera path rendered as a cheap mp4 "motion blueprint", uploaded as the video
  reference with subject/place/style images and the look in words; text-only versions left the camera path unfinished;
  the rehearsal is reusable for other looks; it ends on one still with hand-drawn notes, "turn to camera").
- src/previs.ts, both in a headless system Chrome with a throwaway profile, served from a made-up origin
  (http://flow-mcp.previs: three.js from node_modules via ctx.route, local images only when named):
  renderBlocking - three.js 0.187.0 (npm, pinned) with SwiftShader WebGL; shapes person (mannequin with arms, a nose
  shows facing), car, box, sphere, cylinder, cone, wall; Catmull-Rom paths through timed keys, faces its direction of
  travel unless `face` is given; camera keys {at, look, lens mm (full-frame vertical FOV)}, `handheld` wobble, `ease`;
  frames rendered one by one (toDataURL jpeg) and piped into ffmpeg at 24 fps; plus an 8-frame contact sheet.
  Measured: 6 s 1280x720 in 18 s, 4 s 720x1280 in 15 s. renderStoryboard - HTML/SVG sheet (numbered panels, labels,
  seconds, red/blue arrows with curves through 3+ points, circled marks, legend, notes) or ONE panel = a direction
  frame drawn on the still; returns prompt_clause. Labels near an edge flip inside; the page needs <meta charset> (the
  "·" came out "Â·" without it).
- MCP: flow_blocking (task tool), flow_storyboard; reference_videos use "blocking" (clause: copy camera path, framing,
  lens, speed, positions and timing; stand-ins become what the prompt describes; never show grey blocks or a grid);
  advice for a short prompt with blocking, a storyboard/direction PNG attached without its clause, a sheet without
  cuts: true, an annotated frame used as first_frame (its arrows would be in the video). Run in the caller like narrate.
- A blocking mp4 is a LOCAL video, so uploading it meets Flow's rights dialog until the user answers it once.
- Verified: scratchpad previs_mcp.mjs through MCP (33 tools). NOT verified: how closely Omni follows a blocking video or a
  storyboard sheet in Flow (needs a paid clip).
- Tried with free Nano Banana 2.1 (LanternBoard, scratch project, 0 credits): flow_agent_images made 4 pencil-mannequin
  panels in order (169 s, collection ZIP), flow_storyboard laid them out with labels/arrows/notes (1.6 s). Nano Banana
  2.1 alone also drew a whole 4-panel sheet in one image (60 s) with every caption spelled right, red/blue arrows and a
  legend - but an extra hand in panel 2 and panel 4's top-down angle lost. Both routes are in the playbook.
- BUG FOUND AND FIXED on that run: flow_generate numbered its image after the queued jobs' stems, counting a queued
  4-image agent batch as ONE scene, so the sheet was saved as scene-02.jpeg over the batch's second image.
  lastSceneNumber() now counts every scene of an agent batch (generate and nextStem). Unit-checked with a stub queue.
- PAID STORYBOARD TEST (the user's OK, 12 credits): LanternBoard storyboard-01.png (4 annotated Nano Banana panels,
  seconds 3/2/3/3) as the ONLY reference image, cuts: true, Omni 1.2 Flash 11 s 360p, photoreal woman described in the
  prompt + prompt_clause. Done in 108 s, 12 credits (Flow's quote = the cap). Cuts at 3.0 / 4.96 / 8.0 s - exactly the
  panel seconds; every shot had its panel's size and move (wide push-in, close-up lighter, low angle tilt-up release,
  extreme wide over the city); no arrows, labels or frames in the picture; release clean at 8 fps. Flaw: the lantern
  already glowed in shot 1 - state between panels has to be written in the prompt. Image references (the PNG) upload
  without the video rights dialog. Clip: scratchpad nb/out/LanternBoard/scene-05.mp4; Flow tile LanternBoard-scene-05.
- PAID BLOCKING TEST (the user's OK, 8 credits): drawn character Mara (flow_character, free) + the 8 s runner rehearsal as
  reference_videos use "blocking", Omni 1.2 Flash 360p. The character and the video were attached TOGETHER (Flow allows
  image + video ingredients) and the quote followed the video's length (8 s = 8 credits). Result: one continuous shot,
  the setting right (promenade, benches, iron lamps, railing, misty river), Mara on-model, the camera path's SHAPE kept
  (high start, descent, low track beside her) - but front and back MIRRORED: she ran toward the camera where the
  mannequin ran away, and away where it ended facing the camera. Fixes: mannequins have an orange face plate + chest
  band; flow_blocking returns camera_text (describeCamera: each key's shot size from distance x lens, angle, height,
  side relative to the subject's heading, cranes/arcs/push/pull/track between keys, which way the subject faces the
  camera) to paste into the prompt (the user's point: the prompt did not say how the camera moves); advice flags a
  blocking prompt with no camera words or no facing words.
- VIDEO UPLOADS, mapped live: Flow titles an uploaded video WITHOUT its extension ("fm-7e2affff-vref1") and a finished
  uploaded video tile holds a <video> (no img, no media id). waitForUpload and uploadAsset now use that; the old
  selectors never matched. The rights dialog: flow-mcp still never presses I agree; with the window visible it waits
  up to 2 min (FLOW_MCP_RIGHTS_WAIT_MS) for the user to answer it there, headless it cancels. "Create character" moved
  to the top bar's + menu (the Characters view lost its New character tile); createCharacter goes that way first.
- A failed video job no longer reports the pre-attach quote as its credits ("12 credits" with nothing spent).
- Python-written TS regexes twice ended up with a literal backspace (chr 8) instead of \b; grep src for chr(8) after
  scripted edits.
- RERUN (the user's OK, 8 credits): blocking-02 (orange-front mannequin named "Mara") uploaded through the MCP - the user
  answered the rights dialog in the window, the fixed waiter saw the extension-less video tile, the picker found
  "fm-fc77cade-vref1" - plus asset:Mara, prompt = the look + "At first Mara runs away from the camera...; by the end ...
  toward it" + camera_text. The clip followed the rehearsal at every second (overhead from behind -> crane down -> swing
  to her right side in profile -> front three-quarter, face to camera), no cuts, 162 s. Recipe confirmed: rehearsal +
  camera_text + facing sentence + full look. Clips: scratchpad nb/out/RunnerBlocking/scene-01 (mirrored), scene-02 (right).
- describeCamera: a capitalised actor name is used as a name ("Mara"), others get "the" ("the runner").

## Studio panel: new tools + Claude in the panel (2026-11-29/30, the user's call)

- core.ts now holds the input shapes of qc, deliver, grade, autocut, broll, music_fit (moved from index.ts; the MCP
  tools use shapes.x) and caller-side methods for them (qcHere...), plus `platforms` (ids, labels, sizes, grade looks),
  so the panel's generic /api/<method> serves them. server.ts sets requestTimeout = 0 for long renders.
- PANEL <-> ASSISTANT (src/panel.ts): one JSON thread in <HOME>/panel/messages.json (atomic writes, last 200), shared by
  every process. Panel: panel_post (help|suggestion|ask + context: tab, scene, prompt, settings, references,
  video reference, advice), panel_messages (poll every 4 s), panel_mark (applied|dismissed). Assistant: MCP tools
  flow_panel_inbox and flow_panel_reply (reply_to + text + optional proposal {tab shots|frames, mode
  update|append|replace, scenes [{index, prompt, technique}]}). Resource flow://panel/inbox; index.ts watches PANEL_DIR
  and sends resources/updated to every live server (best effort).
- scripts/panel-watch.mjs: --hook prints open requests (nothing when none, always exit 0) - wired as a project hook in
  .claude/settings.json on SessionStart and UserPromptSubmit with "$CLAUDE_PROJECT_DIR"; --watch prints one line per new
  panel message (for Monitor or a terminal). Pipe-tested; the hook fires from the next message/session.
- Panel UI: Previs tab (storyboard builder with click-to-draw arrows and marks; blocking presets runner/orbit/crane/
  carpass + editable JSON; both "Use in Shots"), Finish tab (grade, autocut dry/cut, B-roll rows, music fit, QC for the
  first ticked platform, deliver), Shots: per-shot video reference (slot sources Upload / From Flow videos / My films;
  use, from, to via data-vk), "several shots" (cuts), Check prompts (prompt_check; advice + exact prompt on the card),
  Roll runs the check and names advice in its confirm; sceneLength() follows the trim end (or the span for a local cut).
  Claude box in the side column (thread, Apply/Dismiss on proposals, Ask Claude per scene).
- Bugs found while testing in the browser pane: pollAsk(true) cancelled the 4 s poll loop (fixed: one-off refreshes
  leave it alone); redrawing the thread every poll made buttons stale and closed opened prompts (fixed: redraw only when
  ids/statuses change); QC checks use `id` + `message`. Two arrow clicks sent in one batch: the second was lost to the
  re-render - real clicks are fine. Navigating to the same URL with only a new #hash does NOT reload the page (stale JS);
  use location.reload().
- Verified in the browser pane against an isolated server (port 8799, scratch HOME/OUTPUT, Flow calls stubbed):
  storyboard from a My stills picture with two drawn arrows -> Make storyboard -> Use in Shots; Check prompts; Ask
  Claude -> hook output -> flow_panel_inbox/flow_panel_reply over MCP (35 tools, resource listed) -> Apply rewrote shot 2
  and kept its reference; blocking preset rendered with camera_text -> Use in Shots (video reference "blocking"); Finish
  QC on a real clip (verdict, fixes, safe-zone sheet); no sideways overflow at phone width. Not tried from the panel:
  grade, autocut, B-roll, music fit, deliver (their tools are tested on their own), and a real Roll.

## Lighting in every prompt (2026-11-30, the user's point: light was missing from the storyboard and elsewhere)

- promptcraft LIGHT words; adviseScene flags a video with none (with blocking it points at light_text). The old "good
  scene" test had no light and is now (correctly) flagged; it got a light line.
- Storyboard: Panel.light -> "LIGHT: ..." under the label (.lt, amber) and in prompt_clause ("panel 1: ...; panel 2:
  ..." / single: "The light: ..."). The single-panel clause had to become a template literal (it printed ${lightLine}).
- Blocking: spec.light {preset day|golden|dusk|night|overcast|studio, from [x,y,z] toward the light, notes}; LIGHTS
  table drives sun colour/strength, hemisphere and sky in the render; describeLight() -> light_text: preset words, sun
  height (long/short shadows), and the light against the camera at the first and last key (dot of the camera's ground
  direction with the light's: backlight / three-quarter back / side from frame left|right / three-quarter front / front),
  "turning gradually as the camera moves" when they differ. Runner preset = golden from [4,3,-30]: backlight at the
  start, front light at the end (render checked: long shadows toward the camera, silhouette, then lit front).
- Panel: Light input per storyboard panel; pb_light segmented switch rewrites spec.light.preset; light_text shown and
  appended in Use in Shots. Presets: runner golden, orbit studio, crane dusk, carpass night.

## Projects, Extend, scenes, clip review (2026-11-30, mapped live, the user's call)

- PROJECTS: home page = one `<flow-project-card>` per project (a.project-thumbnail-container[href=/project/<uuid>],
  .project-title-text). flow_projects / flow_open_project (id, address or exact title; ambiguous titles refused) pin the
  project in <HOME>/settings.json "project"; queue.add stamps job.project, the runner calls setJobProject, and flow.ts
  workState() navigates there before any work (getFlowState itself never navigates: flow_status must not move the page
  under a job). flow_new_project pins too. flow_status: project {id,title} + pinned_project.
- EXTEND (edit view): timeline + `Add clip` -> menu "Add clip" / "Extend". Extend: block after the clip, prompt box
  "What happens next?", chip `Exit extend mode`, Settings trigger "4s" -> slider "Extend Length" 3-10 s + live quote
  (360p: 1 credit/s). The clip's right/left trim handles (div.right-/left-trim-handle) cut it first; the clock
  "Total duration: mm:ss:ff" (24 fps) verifies every drag (about 101 px/s fully zoomed in). RESULT IS NOT A NEW TILE:
  Flow stacks it on the clip's own tile ("stacks" badge, history step "Extend", button "Redo Extend"), and the tile's
  Download gives the whole edited take. Paid run (3 credits, the user's OK): start_at 1, from 6, +3 s -> 8.04 s file,
  join invisible. A refused quote leaves extend mode and restores the trims (checked twice at max_credits 0).
- ADD CLIP: the same menu's "Add clip" -> dialog "Select media" (Select project = other projects too; tabs Videos /
  Uploads; Upload media; Search assets; Asset list; Trim start/end; `Add media`). Adding to a single video turns it
  into a SCENE ("Creating scene...", /scene/<uuid>, "Untitled Scene <date>"). The dialog's trim AND a trim made in the
  edit view before the scene existed are DROPPED (0-3 came out 8 s, 2-5 came out 0-5): trims are set on the scene
  timeline afterwards. Scene timeline: each clip `.cdk-drag.clip` (is-first/is-last/selected), drag the body to
  reorder (20-step move, works; thumbnails are data: URIs redrawn after a move, so verify by clip widths), right-click
  menu Copy / Paste / Save to Project / Download / Delete, scroller div.timeline-area, Zoom in/out (101 / 12.6 px/s).
  TRIM HANDLES ONLY ANSWER ON THE SELECTED CLIP: click its body first. Untrim = drag both handles past the ends.
- flow_scene is declarative: the final cut in play order (asset | file | keep:n, from/to); runScene adds, deletes
  (high index first), reorders (verified by widths), trims (untrim, then cut, clock-checked), renames, downloads.
- flow_clip_review (src/studio/review.ts): 8 fps grey 160 px frames. cut = diff > max(28, 5x median); freeze = 3+
  frames < 0.35 in a moving clip; smear = sharpness < 60% of the previous second's median for 3+ frames (a plain
  threshold called a lens change "soft"); opening fade/smear -> keep_from; stray first word -> keep_from; camera =
  best shift+zoom (bilinear) over 0.25/0.5/1 s, with `explained` < 0.25 -> "mostly people moving" (both example clips
  say that: an arc is not shift+zoom). media.ts percentile() takes a FRACTION (0.5): passing 50 returned the max.
- Library: flow_assets lists collection items too (left menu list "Collections" -> each opened, scanned in place);
  flow_download falls back to collections. The ingredients picker already lists collection items (asset: works).
- whisper-cli is NOT installed on this PC (captions/transcribe untested on Windows); scripts/install-whisper.ps1
  written, not run (downloading software needs the user's OK).
- TIMELINE AS DATA (the user's idea): readTimeline() maps the timeline off the time ruler (scale from the second
  marks, zero = first clip's left edge) into JSON {pixels_per_second, total, playhead, clips[{clip,start,end,length,
  selected,handles}]}; flow_timeline returns it (read-only). Every scene step is checked against it.
- HIDDEN HANDLES: every clip has trim handles; unselected ones are opacity 0 but still take the pointer, neighbours'
  handles overlap and cover short clips. Mouse presses that only checked the scene's total clock cut the WRONG clip
  (clip 1 to 0.1 s, twice) while the total looked right. pressPoint() now checks elementFromPoint belongs to the target.
- PROGRAMMED RULER (the user's call, replaces handle-dragging for cuts): one click on the ruler's numbered row at
  x = firstClip.x + t * pps puts the playhead at t (Current time clock: exact, at most 1 frame off, corrected); the
  scissors then read "Split clip" (enabled) -> split -> delete the piece outside via the clip menu. Handles are only
  dragged OUTWARD (to open a clip fully), which cannot shorten another clip.
- KEYBOARD: arrow keys in a scene/edit view switch to the previous/next MEDIA in the top rail (the URL changes);
  they do not trim or move the playhead. There is no window.ng (production build).
- SLOW SAVES: every timeline edit (split, delete, drag, move, add) is saved by a POST to /data/batchexecute that can
  still be pending after 6 s. Edits made before the previous save finished were LOST: the timeline showed the cut, a
  reload did not (clip 1 back to 3.79 s). waitForSaves() tracks those POSTs per page and waits for 800 ms of quiet
  after every edit; runScene reloads the scene at the end, compares the saved timeline with the expected lengths and
  runs one more trim pass on a mismatch. Escape in a scene/edit view LEAVES the editor: never use it there.
