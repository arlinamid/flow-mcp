# Changelog

All notable changes to this fork of flow-mcp. The original project is
[GTAI-1/flow-mcp](https://github.com/GTAI-1/flow-mcp); this fork's line starts after its 0.3.0.

## 0.8.1 - 2026-12-02

### Fixed
- **On Windows the background Flow driver died with the app that started it.** Packaged apps (Claude Desktop, Codex)
  run inside a Windows job object, and Windows ends every process in it when the app closes, detached or not: closing
  Claude Desktop took the driver down, and a clip being made at that moment would have lost its download (failover
  then started a new driver). The driver is now started through WMI, so it sits outside any app's job and outlives
  the app; the app's environment reaches it in a file that it reads and deletes on start. `FLOW_MCP_OWNER_WMI=0` uses
  the plain detached start. The driver now writes `~/.flow-mcp/owner.log` itself, crashes included.

## 0.8.0 - 2026-12-02

Several apps, one Flow: Codex, Claude Desktop, Claude Code and the panel share one background Flow driver that
survives any of them closing, and flow-mcp updates itself without closing them.

### Added
- **Background Flow driver** (`dist/owner.js`, `src/daemon.ts`). The process that owns the Flow tab, the job queue
  and port 8787 no longer lives inside whichever app started first: the first app that needs Flow starts it in the
  background, and every app's flow-mcp is a client. It logs to `~/.flow-mcp/owner.log` and stops by itself 10 minutes
  after the last request (`FLOW_MCP_DAEMON_IDLE_MS`). `FLOW_MCP_DAEMON=0` keeps the old in-process behaviour.
- **Failover.** When the driver stops, a client starts a new one on its next call or from a light check every 15 s
  (`FLOW_MCP_OWNER_CHECK_MS`); only the process that binds the port drives Flow, so of several apps trying at once
  exactly one wins. Only a refused connection counts: a busy driver is never replaced. A call that broke mid-request
  is resent only if it just reads; anything else says to check Flow before running it again.
- **`flow_update`**: `check` (free) lists new commits on the branch's upstream and says whether the driver runs the
  build on disk; `apply` (approved by the user) fast-forwards, runs `npm install` when the dependencies changed,
  builds, and restarts the driver on the new build; `reload` only restarts the driver. The restart (`/api/handoff`)
  waits for an empty queue and no call in flight, and the old driver listens again if the new one never answers.
  Flow Studio has an **⬆ Update / ⬆ Reload** button that appears only when there is something to do.
- `/api/health` reports `built` (when the running code was built) and `kind` (daemon, app or studio).

### Changed
- `flow_wait` (and MCP tasks following queued jobs) report a job id the driver has no record of as `unknown`, with a
  note to check Flow's grid, instead of "finished" with no jobs - the answer that started the 2026-09 double spend.
- `npm run studio` opens the panel on the background driver when it can, instead of holding it in its own window.

## 0.7.0 - 2026-12-01

Editing like an editor, choosing the Flow project, packaging for npm, and a readiness pass: tests for the Flow driver, the studio tools and captions, and Windows run end to end.

### Added
- **`flow_clip_review`** (free, local): checks for jumps, freezes, smearing, fades and motion dying out, and measures the camera move. It returns a verdict (extend / trim and extend / regenerate), `keep_from`, `continue_from`, short stretches worth an edit, a contact sheet and a continuation frame. With whisper.cpp, it also checks speech and adjusts cuts around detected words. Each detector has a synthetic positive control in `test/review.test.mjs`.
- **`flow_extend`**: Flow's own Extend (3-10 s) from the clip's end or from a chosen frame. `start_at` and `from` cut the clip in Flow's timeline first, checked against Flow's clock. Flow's quote is read and `max_credits` is enforced. The result is downloaded from the clip's own tile, where Flow stacks it as a new version. Verified with a paid run (3 credits): an invisible join, and one 8.04 s file (5 s kept + 3 s new).
- **`flow_scene`**: builds a scene in Flow's timeline from project videos or local files, or edits an existing one. You give the final cut in play order (`keep: n` for the scene's own clips, `from`/`to` per clip). It adds, removes (clip menu > Delete), reorders (drag) and trims (handles, frame-accurate), then downloads one mp4. Free.
- **`flow_timeline`**: reads the clips, trim handles, selection, playhead and total duration from a video or scene timeline in Flow. Free.
- **Extend prompt rules** (`adviseExtend`, shown in the approval prompt): write only what happens next, keep the camera moving the same way, give one action with an end, say what is already true and name the sound that carries on. Never "cut to".
- **`flow_projects` / `flow_open_project`**: list the account's projects, then open one by id, address or title (optionally renaming it) and make it the project jobs go into. Each queued job keeps the project it was queued in. `flow_status` shows the open and the chosen project. `flow_new_project` chooses the new project too.
- **Library collections**: `flow_assets` also lists what is filed in collections (`collection` field; agent batches move their images there), and `flow_download` finds and downloads items inside them.
- `flow_status` flags Flow's agent-first composer (`composer_layout`), with a hint, before any job.
- `scripts/install-whisper.ps1` installs whisper.cpp on Windows and sets `FLOW_MCP_WHISPER` (and `FLOW_MCP_WHISPER_VAD`). It takes the newest build release that carries `whisper-bin-x64.zip` (the tagged v1.9.x releases carry no files), checks its SHA-256, and runs on Windows PowerShell 5.1.
- `install-ffmpeg.ps1 -Check` / `install-ffmpeg.sh --check`: install nothing, only report which ffmpeg flow-mcp would use and whether it has every filter it needs.
- **Tests** (from 51 to over 100, still no Flow and no credits): the Flow driver against a fake Flow page in headless Chrome (`test/fixtures/flow/`: new-tile detection, failed tiles and Retry, tile-menu downloads, file types by their bytes, multi-take ZIPs, the scene timeline); the studio tools on ffmpeg-made clips (QC, delivery, B-roll, music fit, autocut); captions (word alignment, names in lowercase, caption placement by pixels, whisper.cpp when present); Gemini text-to-speech against a local stand-in.
- `/api/health` reports the owner's version, pid and start time; `FLOW_MCP_GEMINI_BASE` points Gemini TTS at a stand-in for tests.
- `SECURITY.md`; README sections "Extending and cutting like an editor" and "Known limits"; new troubleshooting rows.

### Changed
- **Packaging.** A `files` whitelist keeps the built package to about 320 kB. Added a `prepack` build, `prepublishOnly` build and tests, and the `flow-mcp-login` and `flow-studio` commands. The SDK is pinned to `~2.4.0` because MCP Tasks wraps its internals.
- A client whose owner process (the flow-mcp that drives the Flow window) is older now says so in words, with the owner's version, and that the app that started it must be restarted; it used to answer a new tool with a bare "Not found.".
- **Kokoro is optional** (`optionalDependencies`). A failed onnxruntime install, or `npm install --omit=optional`, no longer stops flow-mcp; `flow_voices` reports `kokoro_installed`, and the panel and `flow_narrate` say how to add it.

### Fixed
- **`flow_deliver` failed its own QC on loudness**: one loudnorm pass stopped short when the peaks hit the ceiling (a Reels export at -15.2 LUFS with a -0.7 dBTP peak). Each export is now measured after encoding and its sound re-levelled against a limiter, from the same first encode each round, until it is within 0.5 LU of the target with the true peak under -1 dBTP (measured: -14.3 LUFS / -1.7 dBTP on a peaky music film and a speech clip).
- **A new video that reused an older clip's title was never found**: id-less videos are known by title, and Flow reuses titles, so the job would wait out its 12 minutes on a finished, paid clip. New tiles are now found by counting copies of a title (`newTileFlags`), also when counting failed tiles.
- **QC missed a freeze ending exactly at an assembled join** (joins are written to 3 decimals, ffmpeg reports the freeze to 6): joins now get 0.05 s of slack.
- Multi-take ZIP downloads left an empty `flow-takes-*` folder in the temp dir each time.
- Gemini narration on Windows: ffprobe was hard-coded (ignoring `FLOW_MCP_FFPROBE`) and the raw `.pcm` was deleted with `rm`, which Windows does not have.
- `install-ffmpeg.sh` reported filters as missing under `pipefail` (`echo | grep -q`); `install-whisper.ps1` could not find a Windows build and stopped on whisper-cli's stderr.

## 0.6.0 - 2026-11-30

Hardening release: a real test suite and CI on three operating systems, the Flow UI isolated behind one adapter, tool registration split by domain, and installation fixes. No tool changed its name, schema or behaviour.

### Added
- **A real test suite.** `npm test` builds and runs `test/` with Node's own runner, no new dependencies. It covers:
  - the prompt rules;
  - the panel thread;
  - the MCP surface;
  - MCP Tasks regression for both protocols: 2026-07-28, validated against ext-tasks' schemas, and 2025-11-25 through its session client, including cancel, restart persistence and orphaned tasks;
  - previs renders;
  - the Studio server's token, host and range handling.

  Nothing touches Flow.
- **CI** on Windows, macOS and Linux with Node 22 and 24 (`.github/workflows/ci.yml`), on `actions/checkout@v5` and `actions/setup-node@v5`.

### Changed
- **Flow UI adapter.** Every selector the driver uses lives in `src/flow-ui.ts`: role plus accessible name, element names, CSS classes and aria attributes, each with the note on why it is matched that way. `flow.ts` finds everything through it, so a Flow UI change is fixed in one place. `npm run check:ui` attaches to the running Flow Chrome and reports which selectors resolve on the current page; it only reads and never clicks.
- **Tool registration split by domain.** `src/index.ts` went from 853 lines to 87. The tools live in `src/tools/`: flow, cast, prompting, previs, sound, studio and panel, plus `shared.ts` for the reply, task and approval helpers. All 35 tool definitions and every resource are unchanged (checked against the tools/list output); only the listing order differs.

### Fixed
- **Install instructions:** README and GETTING-STARTED cloned the original repository; they now point at this fork. The README says it is a fork and credits the original.
- **Node requirement:** Node 22 or newer, stated the same way in `engines` and the docs. Node 20 reached end of life in April 2026.
- **Linux installs:** `npm install` failed on Linux x64. `onnxruntime-node`, Kokoro's runtime, tried to download a CUDA build that returns 404. A project `.npmrc` skips that download: flow-mcp only uses the CPU build. CI also sets `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.
- **package.json:** the description says what the server does now, and the repository, homepage and bugs fields point at the fork.

## 0.5.0 - 2026-11-30

The Studio panel catches up with the MCP and gets a line to the assistant: Claude can read your requests in the panel and answer with prompts you apply in one click. Lighting becomes part of every prompt. The server now has 35 tools.

### Added
- **Panel ↔ Claude.** The Studio panel and the assistant talk to each other:
  - **From the panel:** an **Ask Claude** button on every shot and frame, and a **Claude** box in the side column for suggestions and questions.
  - **New MCP tools:** `flow_panel_inbox` and `flow_panel_reply`. A reply can carry a proposal of scene prompts, which the panel applies with one click.
  - **Shared thread:** one file under `~/.flow-mcp/panel/` that every flow-mcp process shares, published as the resource `flow://panel/inbox` with update notifications.
  - **`scripts/panel-watch.mjs`:** `--hook` for a Claude Code hook (wired in `.claude/settings.json` on UserPromptSubmit and SessionStart), and `--watch` for a live watcher.
- **Panel: Previs tab.**
  - Storyboard builder: panel pictures; arrows and marks drawn by clicking on the picture; shot, camera, seconds, action and notes.
  - Blocking rehearsal: four presets and an editable scene.
  - Both have "Use in Shots".
- **Panel: Finish tab.** Grade, tighten a talking take, cutaways, fit music, check for a platform, and make platform versions. Results chain into the next step.
- **Panel: Shots.**
  - A video reference per shot (use, from, to).
  - A "several shots" switch.
  - **Check prompts · free**, with advice and the exact prompt on each card.
  - Rolling runs the check first and names the advice in the confirmation.
  - The credit estimate follows a video reference's length.

- **Lighting, everywhere a prompt is made:**
  - **Prompt check:** flags a clip with no light words. Omni otherwise picks a flat, generic light and takes stop matching.
  - **Storyboard panels:** take a `light` line, printed under the label and written into the prompt sentence. Pencil panels show no light.
  - **Blocking:** takes `light` (day, golden, dusk, night, overcast, studio, plus a direction), which lights the render. It also returns `light_text`: where the light falls against the camera at the start and the end (backlight toward the camera, side light from frame left, front light...).
  - **Panel:** a light field on each panel, a light switch for rehearsals, and both texts in "Use in Shots".
  - **Playbook and film skill:** light every clip in words, and keep it the same across a scene.

### Changed
- **Finishing tools in the panel.** The six tools' input schemas live in `core.ts`, so the panel's API serves them too. Also added: a `platforms` method (platform list and grade looks).
- **No HTTP request timeout.** The panel server no longer times out long requests (deliveries and rehearsals can take minutes).

## 0.4.0 - 2026-11-29

The fork's first release:
- moves the server to the MCP 2.0 generation (TypeScript SDK v2, protocol 2026-07-28, Tasks, Skills, approvals inside MCP);
- adds post-production and previs tools;
- builds what was learned on real Flow runs into the server.

The server now has 33 tools.

### MCP 2.0
- **SDK and protocol.** Built on `@modelcontextprotocol/server` v2 instead of the old `@modelcontextprotocol/sdk`. One tool list serves 2026-07-28 clients (`server/discover`, per-request `_meta`) and 2025-era clients. Every answer carries `structuredContent` alongside the JSON text. Slow calls send progress notifications.
- **Background tasks.** Long tools run as MCP Tasks (the 2026-07-28 Tasks extension, and 2025-11-25 tasks), with progress and cancellation. Records survive a restart, and a task whose process died reads `failed`, never "working" forever. Clients that ask for no task keep the old answer-within-45-s plus `flow_wait` route.
- **Approvals.** The user confirms credit spends and trashing through MCP elicitation, not the model. `flow_generate` (video), `flow_retry`, `flow_edit`, `flow_continue` and `flow_trash` ask first; declining does nothing. The approval text also shows the prompt-check advice.
- **Skills.** Workflow guides are served with the Skills extension (SEP-2640), and through `flow_skills` for apps without it: short film, UGC ad, captions, image batches, narration, delivery.

### Added
- **Post-production:**
  - `flow_qc`: platform checks, measurements and contact sheets.
  - `flow_deliver`: one export per platform, with optional captions and QC.
  - `flow_grade`: correction, match to a reference, looks at a strength.
  - `flow_autocut`: remove pauses and fillers, with a dry run.
  - `flow_broll`: cutaways at a keyword or a second.
  - `flow_music_fit`: cut or loop music to a film's length.
  - `flow_assemble` now writes a timeline for QC.
- **`flow_browser`.** Run the Flow Chrome as a visible window or headless. The choice is saved, and Chrome restarts only when the queue is idle. `npm run login` brings a headless Chrome back as a window.
- **`flow_prompt_check`.** A free pre-flight for `flow_generate` scenes: the exact prompt Flow will get, and advice on what usually goes wrong:
  - a spoken line too long or short for the clip (about 2.8 words a second after the first);
  - no sound described;
  - four or more moving people;
  - a device named to rule it out;
  - clear straws, flipped products, turns while tracking;
  - references with no job;
  - non-Latin on-screen text;
  - blocking prompts without camera or facing words.

  `flow_generate` returns the same advice.
- **Video ingredients.** `reference_videos` on a scene (Omni models, up to 3): a video trimmed with `from`/`to` and given one job:
  - `edit`: redo this part and keep the rest, with a price shown first, unlike `flow_edit`;
  - `motion`, `camera`, `blocking`, `likeness`, `style`.

  The trim handles were mapped live. The quote is read after attaching, because a video sets the clip's length. A local video used from a later second is cut out with ffmpeg first, so only the part is priced.
- **`flow_storyboard`.** A numbered storyboard sheet (shot labels, red action arrows, blue camera arrows, legend, notes) or one annotated still, plus the prompt sentence that tells the model how to read it. Free and local.
- **`flow_blocking`.** A rough 3D rehearsal rendered with three.js: a mannequin with a marked front and a run cycle, car and box stand-ins, and a keyframed camera with lens and hand-held wobble. Output is an mp4 plus a contact sheet and `camera_text`, the camera move in cinematographer's words. Free and local.
- **Prompt clauses.** Every video prompt now also asks for one continuous shot (`cuts: true` lifts it). A clip with quoted speech says that only those words are spoken. `flow_edit` adds "keep everything else exactly the same".
- **Ten new technique presets (49 in all).** Push-in, tilt reveal, over the shoulder, smartphone, webcam, film camera, and an `effect` group: transform on a trigger, sketch to footage, restyle the world not the subject, dive into a picture.
- **Playbook and film skill.**
  - Detail buys control: full setting, characters and light, and the camera in cinematographer's terms, with a vocabulary list.
  - Say what we hear.
  - Pace lines to the clip.
  - Give each reference one job.
  - Storyboard and blocking recipes, with their measured results.
- **`examples/`.** Two real runs, each with inputs, exact tool arguments, the clip and what was measured: a storyboard sheet filmed as four shots cut on the panel timings (12 credits), and a blocking rehearsal filmed as one take that follows the camera path (8 credits).
- **`scripts/install-ffmpeg.ps1` and `.sh`.**
- **`scripts/studio-tasks.mjs`.**

### Changed
- **Flow UI changes handled:**
  - every Agent switch layout (Agent / Flow Agent / Turn on/off);
  - a plain composer with no switch;
  - a clear refusal for the agent-first composer;
  - "Create character" now in the + menu.
- **Captions** take `platform` safe margins.
- **Documentation:** README has "Directing a shot before you spend". OVERVIEW and GETTING-STARTED describe the new tools and films.

### Fixed
- **Covered tiles.** Grid tiles hidden under the floating prompt box are scrolled clear before a click. Ctrl-selection works on Windows.
- **Agent-batch numbering.** A `flow_generate` queued behind an agent batch was saved over the batch's second image. Batches now reserve all their scene numbers.
- **Video uploads.**
  - An uploaded video is titled without its extension, and its finished tile holds a `<video>`. The upload waiter and the picker now match both.
  - The "Rights to use this video" question is never answered by flow-mcp. With the window visible, it waits for the user to answer it.
- **Ingredient chips** are removed before every job and after a failure ("Clear prompt" did not always do it).
- **Credit reporting.** A failed video job no longer reports credits it never spent.
- **Cancellation.** Cancelling a studio task stops it.
- **`flow_grade`** renders in a staging folder before moving the result into place.
- **Studio fixes:**
  - Captions on Windows: ffmpeg concat paths.
  - Full-range sources are converted to TV range.
  - Grade levels are anchored at the midpoint.
  - Beat onsets are corrected for window latency.

### Security
- The Studio page needs its token (`?token=` or an HttpOnly cookie); the token persists across restarts.
- A bad `Range` header returns 416 instead of crashing.
- Downloads no longer move unrelated files out of `~/Downloads`; only matching new media is copied.
- A project name can no longer climb out of the films folder.

### Notes
- **Requirements:** Node 20 or newer, ffmpeg (see `scripts/install-ffmpeg.*`), Google Chrome. New dependency: `three` 0.187.0 (pinned), used by `flow_blocking`.
- **For script authors:** scripts that talk to the server use `@modelcontextprotocol/client` v2.
- **Credits spent on the tests behind this release:** 12 + 8 + 8 credits on Omni 1.2 Flash at 360p, plus earlier verification runs. Everything else ran on free Nano Banana images.
