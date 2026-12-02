# flow-mcp

Drive **Google Flow** (flow.google.com) from Claude, Codex or any other MCP app, or from a local control
panel, using Flow's own credits (free with any Google account: 50 a day), not the pay-per-use video API.

It is a small program that runs on your own machine. It opens its own Chrome window, signs in
as you, and clicks Flow's real buttons. There is no browser extension, no hosted service and no
account to create.

```
Claude / Codex ──stdio──> flow-mcp ──Chrome DevTools Protocol──> Chrome (its own profile) ──> Flow
```

**MCP** = Model Context Protocol, the standard that lets Claude use outside tools.

This is a fork of [GTAI-1/flow-mcp](https://github.com/GTAI-1/flow-mcp). It moves the server to the MCP 2.0 generation (SDK v2, Tasks, Skills, approvals) and adds the studio, previs and panel tools; see [CHANGELOG.md](CHANGELOG.md).
New here? [GETTING-STARTED.md](GETTING-STARTED.md) takes you from nothing to your first video, step by step, and
[OVERVIEW.md](OVERVIEW.md) explains what it does in plain English, with no code names. [Examples](https://github.com/arlinamid/flow-mcp/tree/main/examples) show real
runs, with their exact tool calls, finished clips and what was measured. What changed in each release: [CHANGELOG.md](CHANGELOG.md).

---

## What you need

| | |
|---|---|
| **macOS or Windows 10/11** | Use the setup guide for your OS. A fresh Windows install was verified through the first generated image, and Windows captions were tested end to end. |
| **Node.js 22 or newer** (Node 20 reached end of life in April 2026) | `node --version` |
| **Google Chrome** | Any recent version |
| **A Google account** | Free. Flow gives every account 50 credits a day; a paid Google AI plan adds more and unlocks 1080p downloads. Developed on a Pro plan |
| **FFmpeg and ffprobe** *(for local media work)* | Used for assembly, narration, captions and finishing. The installers in `scripts/install-ffmpeg.ps1` (Windows) and `scripts/install-ffmpeg.sh` (macOS/Linux) check the build and configure the paths. |
| **A Google AI Studio key** *(optional, free)* | Only for the Google narration voices. See below |
| **whisper.cpp** *(optional, free)* | Runs locally for captions, transcription and speech-aware clip review. On macOS, use `brew install whisper-cpp`. On Windows, run `powershell -ExecutionPolicy Bypass -File scripts/install-whisper.ps1` from the checkout. The speech model downloads on first use. |

The computer must stay awake during a run. Flow uses visible Chrome by default. After signing in,
you can run the dedicated browser headlessly.

---

## Install

```bash
git clone https://github.com/arlinamid/flow-mcp.git
cd flow-mcp
npm install
npm run build
```

> **Mac: do not put this folder in `~/Desktop`, `~/Documents` or `~/Downloads`.** macOS protects those
> folders, and apps that launch the server from there can be refused permission to read its own
> files (`EPERM: operation not permitted`). `~/flow-mcp` or anywhere in your home folder is fine.
>
> **Windows: keep it out of folders OneDrive syncs** (often Desktop and Documents), where files can be held
> online-only. `C:\Users\<you>\flow-mcp` is fine.

Then sign in, once:

```bash
npm run login
```

That opens the dedicated Chrome window. Sign into Google by hand, open (or create) a Flow project,
and leave the window open. The program never types your password; it only uses the session you
created. That Chrome profile lives in `~/.flow-mcp/chrome-profile` and is separate from your
everyday browser.

**Window or headless.** Once you are signed in, the Flow Chrome can run without a window. Choose it
in Flow Studio (the **▣ Window / ◌ Headless** pill in the header) or ask your assistant
(`flow_browser` with `mode: "headless"`). The choice is saved in `~/.flow-mcp/settings.json`, and the
Chrome restarts in the new mode straight away, back on the project you had open, as long as no job is
queued or generating; otherwise it switches when the queue is empty (closing it mid-job would lose
work). A Flow Chrome that is already running is always used as it is. If Google asks you to sign in
again, run `npm run login`: it brings the window back, and you switch to headless again afterwards.
To pin one server to a mode, set `FLOW_MCP_HEADLESS=1` (or `0`) in its environment, e.g. in Codex
`env = { FLOW_MCP_HEADLESS = "1" }` under `[mcp_servers.flow]`; that overrides the saved choice.
Headless Chrome tells websites it is headless (flow-mcp does not hide it), so Google may ask you to
sign in or prove you are human more often than in a window.

---

## Connect it to Claude, Codex or Antigravity

**Claude Code**

```bash
claude mcp add --scope user flow -- node /absolute/path/to/flow-mcp/dist/index.js
```

`--scope user` makes it available in every folder; the default (`local`) only works in the folder you ran it from.

**Claude Desktop**: add to `claude_desktop_config.json` (Mac: `~/Library/Application Support/Claude/`, Windows:
`%APPDATA%\Claude\`). On Windows, write the path with doubled backslashes, like
`"C:\\Users\\you\\flow-mcp\\dist\\index.js"`:

```json
{ "mcpServers": { "flow": { "command": "node", "args": ["/absolute/path/to/flow-mcp/dist/index.js"] } } }
```

**Codex**: add to `~/.codex/config.toml` (on Windows, `%USERPROFILE%\.codex\config.toml`):

```toml
[mcp_servers.flow]
command = "node"
args = ["/absolute/path/to/flow-mcp/dist/index.js"]
```

Or run `codex mcp add flow -- node /absolute/path/to/flow-mcp/dist/index.js`. No timeout setting is needed:
Codex, like most MCP apps, gives up on a tool call after 60 seconds, so any call that runs longer than about
45 seconds (creating a character, a 1080p download) answers with a task id instead and keeps working, and
`flow_wait` collects the result.

**Antigravity** (Google's coding app): add a `flow` entry to `mcp_config.json`. On a Mac it lives in
`~/.gemini/antigravity/`; you can also open it from the agent panel's **…** menu → **Manage MCP Servers** →
**View raw config**. Keep any servers already listed and add this one beside them:

```json
{ "mcpServers": { "flow": { "command": "node", "args": ["/absolute/path/to/flow-mcp/dist/index.js"] } } }
```

**Other MCP apps** (Cursor, VS Code and others) take the same command and arguments in their own MCP
settings. ChatGPT in the browser or the ChatGPT app can't use it: its connectors only reach servers on
the internet, and this tool has to run on your own computer to drive your Chrome window.

The server has been used with Claude and Codex. Antigravity uses the same local setup. Running two
clients at once is safe:
the first one started drives Flow, and the others pass their requests to it.

Restart the app, then ask it: *"check my Flow session"*. You should get your plan and credit balance
back. Everything after that is plain English; you never type tool names.

---

## Your first film

Nothing below costs a credit until step 4, and the assistant asks before spending.

1. **Check the session.** *"Check my Flow session."* This confirms sign-in, plan and credits.
2. **Make a character.** *"Create a character called Pip, a small lamplighter in a flat cartoon style."*
   Flow draws the portrait. Free.
3. **Draw the key frames.** *"Draw three stills with Pip: a dark rooftop, him lighting a lamp, the
   whole hillside glowing. Match each one to the last."* Free: stills cost nothing, so get the look
   right here before spending.
4. **Shoot it.** *"Turn those into three 10-second shots, each starting where the last one ended,
   720p, no more than 15 credits each."* This spends credits. The price is read from Flow's own
   quote first and the scene is skipped if it is over your cap.
5. **Narrate it.** *"Record this line with a warm documentary voice."* Free, any length.
6. **Cut it.** *"Join the three shots under the narration, don't freeze the last frame."*
   The finished file lands in `~/flow-mcp-out/<project>/`.

---

## Directing a shot before you spend

Free tools that make the paid clip come out as planned:

- **Check the prompt.** `flow_prompt_check` shows the exact prompt Flow will get, including what flow-mcp adds:
  - no subtitles;
  - one continuous shot (`cuts: true` lifts it);
  - "only the quoted words are spoken";
  - the character lock.

  It also flags what will likely go wrong:
  - a line too long or too short for the clip (about 2.8 words a second after the first);
  - no sound described (Omni then adds generic music);
  - four or more moving people;
  - a device named to rule it out;
  - a reference image with no stated job.

  The same advice appears in the credit approval prompt.
- **Describe in full.** Detail buys control: describe the setting, the characters (in every clip) and the light, and say what must not change.
- **Light every clip in words.** Say the source, its direction against the camera (front, side from frame left or right, backlight), its quality and the time of day, and keep it the same across a scene. Sketches and grey rehearsals carry no light, so storyboard panels take a `light` line and `flow_blocking` returns `light_text`. Give the camera in cinematographer's terms: shot size, lens in mm, height and angle, and one move with its speed and end frame. The playbook in `flow_status` carries the full vocabulary.
- **Storyboard.** `flow_storyboard` turns stills into a numbered sheet. Free Nano Banana panels work well. Each panel gets its shot size and camera move, its length, red action arrows and blue camera arrows; the sheet gets a legend and notes. With one panel, it marks up a single still ("turns to camera"). Attach the PNG as a reference image, never as a first frame, and end the prompt with the sentence the tool returns. Measured: a 4-panel sheet came back as 4 shots cut exactly on the panel seconds. See [examples/storyboard-lantern](examples/storyboard-lantern/).
- **Blocking.** `flow_blocking` renders a rough 3D rehearsal with three.js: mannequin, car and box stand-ins on keyframed paths, and a keyframed camera with lens and hand-held wobble. It also returns `camera_text`, the move in words. Generate with the rehearsal as `reference_videos: [{ video, use: "blocking" }]`. In the prompt, put the full look, one sentence on which way each person faces the camera at the start and end, and `camera_text`. Measured: the clip followed the rehearsal second by second. See [examples/blocking-runner](examples/blocking-runner/).
- **Videos as ingredients.** `reference_videos` (Omni only, up to 3) attaches a video trimmed with `from` and `to`, with one job:
  - `edit`: redo this part, keep the rest;
  - `motion`, `camera`, `blocking`, `likeness` or `style`: copy that from it.

  Flow quotes the price before spending and counts the length to the trim end. A local video used from a later second is cut out first, so only the part is priced. Uploading a new video brings up Flow's "Rights to use this video" question; you answer it in the Flow window, and flow-mcp waits for you.

## Extending and cutting like an editor

Look at a clip before spending more on it, then carry it on or cut it in Flow's own timeline:

1. **Download and review.** `flow_download` the clip, then `flow_clip_review` it (free). It returns:
   - a verdict: extend from the end, trim and extend, or regenerate;
   - `keep_from`: where the good part starts (past a smeared opening, a fade-in, a stray syllable);
   - `continue_from`: the last good moment (before a jump, a freeze, smearing that does not recover, a black tail or a dead stop), adjusted away from mid-word cuts when speech analysis is available;
   - the camera move there, a contact sheet and the frame the next part would start from.
2. **Extend.** `flow_extend` with `start_at` / `from` from the review cuts the clip in Flow's timeline, then extends it by 3-10 s with Flow's own Extend. Write only what happens next: one action with an end, the camera moving the same way it already moves, what is already true at the cut ("the lantern is already lit"), and the sound that carries on. Re-describing the scene gets it redrawn; "cut to" breaks the join. The advice comes with the approval. Flow quotes the price first. Measured on a 360p clip: 3 s cost 3 credits, the join was invisible, and the file is the whole take (5 s kept + 3 s new = 8.04 s). Flow keeps the result as a new version on the same tile.
3. **Cut a scene.** `flow_scene` builds a scene in Flow's timeline from project videos or files from your computer, or edits an existing one. Describe the final cut in play order (`keep: n` for the scene's own clips, `from`/`to` for each). flow-mcp adds, removes, reorders and trims, each step checked against Flow's clock, and downloads one mp4. Free.

For music, narration, inserts, captions, grading or a loudness target, cut locally with `flow_assemble` instead.

## The control panel

The same features, without an AI assistant in the loop:

```bash
npm run studio     # opens the panel at its own link
```

or double-click **Flow Studio.command** (Mac) or **Flow Studio.cmd** (Windows).

Ten tabs, in the order you would use them:

- **Cast**: reusable characters. Create them, edit them in place, or build one from a picture.
- **Frames**: free stills, with *match previous frame* to keep a set on-model.
- **Previs**: plan a shot for free.
  - Storyboard: add panel pictures, then click on a picture to draw red action arrows, blue camera arrows and labelled marks. Each panel gets its shot, camera move, length and action.
  - Blocking rehearsal: start from a preset (a one-take with a runner, an orbit, a crane up, a car pass), edit the stand-ins and camera keys, and render it.

  Both have **Use in Shots**, which adds a shot carrying the sheet or the rehearsal and the words that tell Flow how to read it.
- **Shots**: paid clips, with:
  - first/last frames and chaining;
  - a **video reference** per shot: redo part of a video, or copy its motion, camera move or blocking, with from/to seconds;
  - a "several shots" switch for storyboards;
  - **Check prompts · free**, which shows the exact prompt and what to fix on each card;
  - a live credit estimate;
  - a card that continues a finished clip from its own last frame.

  Rolling runs the prompt check first and names any advice in the confirmation.
- **Voice**: free narration with Kokoro (the default: 28 voices, runs on your computer, no key) or Google's
  voices. Your saved narrations are listed
  here to play or delete, and there's a field for your Google AI Studio key (checked with Google, stored
  only on your computer; never paste it into a chat).
- **Restyle**: change a clip you already have.
- **Cut**: join any videos into one film, in the order you pick. Upload one, or choose from films you've
  already made. Add a narration (from your saved ones or an upload) and music, and turn the clips' own
  sound down so the narration sits on top.
- **Captions**: put the spoken words on screen, the way short-form videos do, on wide or vertical videos.
  Pick a video and the language spoken in it (about 100 languages, or Detect automatically), choose a
  style (Bold pop, Highlight, Word by word, Clean, Boxed), where it sits (bottom,
  middle, top, an exact height, or tap the preview), its size (a slider), its letters (normal, CAPS or lowercase) and
  highlight colour, and see it on a real frame of your video before anything is made. Fix any misheard
  word in the text box and it keeps its timing; press Enter to start a new caption. Saves `<name>-captions.mp4` plus an `.srt` for YouTube.
  Everything happens on your computer; nothing is uploaded.
- **Finish**: everything runs on your computer.
  - Grade: a look at a strength, auto-correction, or matching another clip's colour.
  - Tighten a talking take: dead air and filler words.
  - Cutaways (B-roll) on spoken words.
  - Fit music to the film.
  - Check a film for a platform: verdict, fixes, safe-zone sheet.
  - Make platform versions.

  Each result can become the video for the next step.
- **Library**: everything in your Flow project. Download it again for free (a scene comes down as one
  finished film, not loose clips), or move it to Flow's Trash.

**Talk to Claude from the panel.** The side column has a **Claude** box, and every shot and frame has an **Ask Claude** button that sends its prompt and settings.
- **Asking:** ask for a better prompt, suggest a change, or ask a question.
- **Answering:** Claude reads these with `flow_panel_inbox` and answers with `flow_panel_reply`. The answer appears in the box, often with proposed prompts and an **Apply** button that writes them into Shots or Frames. Applying spends nothing; you still press Roll.
- **How Claude notices:**
  - In Claude Code, a project hook (`.claude/settings.json`) runs `scripts/panel-watch.mjs --hook` on each message and at session start, so open panel requests reach Claude without you mentioning them.
  - `node scripts/panel-watch.mjs --watch` prints each new panel message as it arrives, for a live watcher.
  - Apps that subscribe to MCP resources are notified through `flow://panel/inbox`.

A progress monitor and a gallery of your saved work sit alongside. The gallery shows stills or clips
on the tabs that use them. On a wide screen, each side scrolls on its own. Two kinds of delete, clearly
labelled: **Move to the Mac's Trash / Recycle Bin** removes a file from your computer; **Move to
Flow's Trash** removes it from your Flow project only. Both can be undone.

The panel ships with the repo but is not started for you: run `npm run studio` when you want it.
Opening `studio/index.html` as a plain file does nothing; the page needs the server behind it, and
says so in red if you try.

### One Flow driver for every app

Codex, Claude Desktop, Claude Code and the panel can all use flow-mcp at the same time. One background process,
the **Flow driver** (`dist/owner.js`), owns the Flow Chrome tab, the job queue and the panel's server on port 8787.
The flow-mcp that each app starts is a client of it, so every app and the panel agree on what is running, and two
apps can never queue the same paid clip separately. The first app that needs Flow starts the driver. If it stops, the
next call (or a check every 15 s) starts a new one, and when several apps try at once only one wins. The driver stops
by itself 10 minutes after the last app has gone, and logs to `~/.flow-mcp/owner.log`. On Windows it is started
through WMI, so closing the app that happened to start it (packaged apps run in a Windows job) does not end it. The local API listens on
127.0.0.1 only and needs a token (`~/.flow-mcp/token`, kept across restarts).
`FLOW_MCP_DAEMON=0` goes back to the old behaviour, where the first app's own process drives Flow.

The panel page itself also needs the token: open it from **Flow Studio** (which opens the right link)
or from the `studio` link `flow_status` returns. The browser then remembers it in a cookie, and plain
`http://127.0.0.1:8787` works from then on. Without it the page explains how to get the link.

---

## Skills

flow-mcp also serves **workflow guides as MCP skills** (the `io.modelcontextprotocol/skills` extension,
SEP-2640): step-by-step instructions for a short film, a UGC product ad, captions, image batches and
narration, in [`skills/`](skills/). Apps that support MCP skills (Claude Code, Claude on the web,
VS Code Copilot and others) find them on their own; in other apps the assistant reads them with the
`flow_skills` tool. Add or edit a folder with a `SKILL.md` there and restart the server to publish it.

## Tools

| Tool | Purpose |
|---|---|
| `flow_status` | Session state (signed in, project open, plan, credits left), browser mode, queue, pacing, prompt playbook |
| `flow_projects` | List the Flow projects on the account (id, title, address) and which one flow-mcp works in |
| `flow_open_project` | Open a project by id, address or exact title (optionally renaming it) and make it the one every job goes into; queued jobs keep the project they were queued in |
| `flow_new_project` | Create an empty Flow project (optionally named), open it and work in it |
| `flow_browser` | Show or switch the Flow Chrome between a visible window and headless (saved; restarts only when the queue is idle) |
| `flow_update` | Check GitHub for a newer flow-mcp; `apply` pulls, installs, builds and restarts the Flow driver on it without closing any app (the user approves; waits for an empty queue). Also a button in the Studio header |
| `flow_skills` | Workflow guides for short films, UGC ads, captions, image batches, narration and delivery, for apps without MCP skills support |
| `flow_generate` | Queue scenes: prompt, image or video, model, aspect, duration, resolution, variants, first/last frame, reference images, reference videos (`reference_videos`: edit a trimmed part, or copy its motion, camera move or blocking), `cuts`, `max_credits` cap. Returns `advice` from the prompt check |
| `flow_wait` | Wait for jobs, or for the task id of a slow call; returns file paths and results. Answers within about 40 s, so call again until `finished` is true |
| `flow_cancel` | Cancel a job that has not started |
| `flow_retry` | Re-queue failed jobs with the same settings and file names (a failed tile is first retried inside Flow with its own free Retry button: `retries`, default 1) |
| `flow_assets` | List images, videos and scenes already in the Flow project (usable as `asset:<title>`), including what is filed in the Library's collections (`collection` says which; agent batches move their images there). `library: false` lists All media only |
| `flow_download` | Download existing project media without regenerating. Free, including the 1080p / 2K upscale. A scene comes down as one stitched film. `collection` brings a whole Flow collection down as one ZIP of originals |
| `flow_trash` | Move an image, video or scene in the Flow project to Flow's Trash, where it can be restored. Exact title only; refuses if two items share it; never deletes permanently |
| `flow_agent_images` | Fast image batch: hands up to 50 scenes to Flow's own Agent mode, rendered in parallel (20 images in ~204 s), 0 credits. The finished images are gathered into a Flow collection and come down as ONE ZIP of originals, checked against the batch and downloaded again if one is missing; if that step fails, the batch stops and says where the images are, and never downloads them one by one. If Agent mode cannot be used at all, the batch stops with the reason. Each image is matched back to its scene by its stored prompt, so file numbers are right in any finish order. Scenes the agent drops are re-asked of it (up to 2 rounds), then re-run one by one. `references` attaches characters, places and objects once in the agent's composer (like its + button), and `scene_references` says which scenes use which, so a whole story stays on-model; scenes made one by one keep their references |
| `flow_edit` | Video-to-video edit of a clip already in the project (relight, weather, remove objects). Flow shows no quote first; about 20 credits for a 4 s clip. One change per edit; flow-mcp adds "keep everything else the same". To redo only part of a clip with a price shown first, use `flow_generate` with `reference_videos` and `use: "edit"` |
| `flow_clip_review` | Free, local: checks for jumps, freezes, smearing, fades and motion dying out, and measures the camera move. Returns a verdict (extend / trim and extend / regenerate), `keep_from`, `continue_from`, short stretches worth an edit, a contact sheet and a continuation frame. With whisper.cpp, it also checks speech and adjusts cuts around detected words. |
| `flow_extend` | Carry a clip on with Flow's own Extend (3-10 s), from its end or from a frame you choose: `start_at` and `from` cut the clip in Flow's timeline first (from `flow_clip_review`). Flow quotes the price and `max_credits` is enforced (4 s on a 360p clip = 4 credits). The result is the whole take as one file; Flow keeps it as a new version on the same tile. Advice on the prompt comes with the approval |
| `flow_scene` | Stitch clips into a scene in Flow's own timeline: project videos by title or files from your computer, each trimmed, in play order, then download it as one mp4. Free |
| `flow_timeline` | Read a scene's (or a video's) timeline as data off Flow's time ruler: each clip's start, end and length, its handle positions, the selected clip, the playhead and the total. Free, read-only; use it before editing with `flow_scene` |
| `flow_presenter` | A talking presenter clip from a script (see the UGC ad skill) |
| `flow_continue` | Start a clip from the last frame of an existing one **with a character or your avatar still attached**. The composer allows a start frame or attached characters, never both, so this drives Flow's agent mode, which does both. No quote beforehand |
| `flow_character` | Create a reusable character from a description (Flow draws the portrait) or an image, with a personality and a stock voice; use it as `asset:<name>` |
| `flow_character_edit` | Restyle an existing character in place (free) and save the new portrait; name, personality and voice are kept, so every scene referencing it updates. Pass `look` with the updated description; with only a name it re-saves the current portrait |
| `flow_characters` | List the project's characters |
| `flow_prompt_check` | Free pre-flight for `flow_generate` scenes: the exact prompt Flow will get and advice (line too long for the clip, no sound described, crowds, references without a job, a blocking prompt without camera words...) |
| `flow_storyboard` | Free, local: a numbered storyboard sheet (shot labels, red action and blue camera arrows, legend, notes) or one annotated still, plus the prompt sentence that tells the model how to read it |
| `flow_panel_inbox` | Requests from the Studio panel (prompt help with the scene's prompt and settings, suggestions, questions), plus the latest exchange |
| `flow_panel_reply` | Answer in the Studio panel, or push a message unasked; a `proposal` of scene prompts gets an Apply button there |
| `flow_blocking` | Free, local: a rough 3D rehearsal of a shot (three.js stand-ins and a keyframed camera) as an mp4 with a contact sheet and `camera_text`, the camera move in words, for `reference_videos` with `use: "blocking"` |
| `flow_techniques` | 49 film-technique prompt presets (camera moves, product shots, transitions, effects, image commands); pass an id as a scene's `technique` |
| `flow_narrate` | Free narration audio, any length: `kokoro` (the default, a voice that runs on your computer, 28 voices and a `speed`), or `gemini` (Google AI Studio text-to-speech, with the same voices Flow has, plus a `style` note; falls back to Kokoro when the daily limit is used up) |
| `flow_voices` | Narrator voices available, whether Kokoro's model is downloaded yet, and whether a Google key is set up |
| `flow_captions` | Burn spoken-word captions into a video using local whisper.cpp, Chrome and FFmpeg. Set `platform` (for example `tiktok`) to wrap lines inside its safe margins and choose the caption height. A numeric `position` overrides that height. |
| `flow_transcribe` | Hear the words in any video or audio on your computer, with each word's start and end time (local whisper.cpp, free) |
| `flow_grade` | Correct a shot, match its colour to a reference, or apply a look at a chosen strength |
| `flow_autocut` | Remove pauses and filler words from a take. Use `dry_run: true` to review the cut list first |
| `flow_broll` | Place cutaways at a spoken keyword or a specified time while keeping the speaker's audio |
| `flow_music_fit` | Cut or loop music to a film's length, then use the output as the music track in assembly |
| `flow_deliver` | Export one file per requested platform from a master. Optionally burn approved captions after reframing. Each export includes QC results |
| `flow_qc` | Check an existing file for a platform and return measurements, a verdict and contact sheets for visual review |
| `flow_assemble` | Join clips into one MP4 (a project's clips, or any you list, in order) with optional music and voiceover, and separate volume for the clips' own sound. A voiceover can also be built line by line (`voice_lines`), each line cut from a take and placed at its own moment, for narration timed to on-screen titles (local FFmpeg, no credits) |

**Continuity between shots:** `chain_previous` (this clip starts on the last frame of the previous
one), `first_frame` + `last_frame` (animate between two stills you chose), `reference_images` (keep a
character or product consistent), `reference_videos` (a video to edit in part, or whose motion, camera move or
blocking to copy; it goes with reference images, never with frames). Flow's *composer* takes either frames or references, never both, so
when you need a start frame **and** a character locked together, use `flow_continue`, which goes through
Flow's agent mode and does both.

Generated scenes land in `~/flow-mcp-out/<project>/scene-NN.ext`. The six finishing tools work on local files and use no Flow credits. In clients that request MCP Tasks, a render returns a task ID. Check progress with `tasks/get` and stop an active grade with `tasks/cancel`. For apps using the inline fallback, follow a `still_working` response with `flow_wait`.

### Narration voices

`flow_narrate` uses **Kokoro** by default: a free voice that runs on your own computer, with no key, no daily
limit and no length cap. Pick any of its 28 English voices (American and British) and a speed. The first take
downloads its model once (326 MB, about a minute); after that a take records in a couple of seconds.

#### Google's voices (optional)

For Google's voices (the same ones Flow offers), get a free key from
[Google AI Studio](https://aistudio.google.com/apikey) and paste it into **Flow Studio → Voice → Google AI Studio
key → Save key**. It's checked with Google before it's saved, and stored only on your computer. Or set
`GEMINI_API_KEY`. Either way, never paste the key into a chat; it would end up in the conversation history.

---

## Behaviour and settings

- One generation at a time, with a random 25–70 second pause between them. The page carries an
  invisible reCAPTCHA; this drives the real interface at human pace and does nothing to evade it.
- Before each generation the server reads Flow's own credit quote and skips the scene if it exceeds
  `max_credits` (default 25).
- Any Google account language works. The server finds Flow's buttons by their English names, so its
  Chrome window always shows Flow in English (it adds `?hl=en` to the address). Your account's own
  language setting is never changed, and prompts can be written in any language.
- Environment variables: `GEMINI_API_KEY`, `FLOW_MCP_PORT` (8787), `FLOW_MCP_OUTPUT`,
  `FLOW_MCP_HOME`, `FLOW_MCP_CDP_PORT` (9333), `FLOW_MCP_CHROME`, `FLOW_MCP_HEADLESS` (1/0, overrides the saved
  browser mode), `FLOW_MCP_PAUSE_MIN_S`, `FLOW_MCP_PAUSE_MAX_S`, `FLOW_MCP_PATIENCE_MS` (how long a call waits before
  answering `still_working`, default 45000), `FLOW_MCP_FFMPEG` / `FLOW_MCP_FFPROBE` (which ffmpeg to use; the install
  scripts set them), `FLOW_MCP_WHISPER` / `FLOW_MCP_WHISPER_VAD` (whisper.cpp; `install-whisper.ps1` sets them), `FLOW_MCP_DAEMON` (0 =
  no background Flow driver), `FLOW_MCP_DAEMON_IDLE_MS` (how long the driver stays with no app, default 600000),
  `FLOW_MCP_OWNER_CHECK_MS` (how often an app checks the driver is there, default 15000; 0 = never).

## Testing

```bash
npm test                 # builds, then runs everything in test/
npm run test:only -- mcp # only the files whose name contains "mcp"
```

The suite covers:
- the prompt rules and advice;
- the panel thread;
- the MCP surface (tools, schemas, structured results, resources, skills);
- the **MCP Tasks** protocols: the 2026-07-28 extension, validated against ext-tasks' own schemas, and 2025-11-25, through its session client. This includes cancel, restart persistence and orphaned tasks;
- the previs renderers;
- the Studio server's token, host and range handling;
- the **Flow driver against a fake Flow page** (`test/fixtures/flow/`, a copy of Flow's tile DOM in a headless Chrome): which tile is new (uploads, busy tiles, the wrong kind, a reused title), failed tiles and Flow's Retry, downloads through the tile menu, file types by their bytes, multi-take ZIPs, and the scene timeline;
- the **studio tools** on ffmpeg-made clips: QC (a freeze at a join, a black tail, silence), platform delivery (size, faststart, loudness and true peak), B-roll, music fitting, autocut, colour grading and clip review;
- **captions**: lining corrected words up with the heard ones (split words, missed words, languages without spaces, names in lowercase captions) and the drawn captions landing where `position` says, checked by pixels;
- Gemini text-to-speech against a local stand-in (a quota answer falls back to Kokoro, a refused key does not).

Nothing touches Google Flow or spends credits. Tests that need ffmpeg or Google Chrome skip themselves when those are missing. To include the local speech test, set `FLOW_MCP_WHISPER` to whisper.cpp and `FLOW_MCP_WHISPER_MODEL` to an existing English model. CI runs the suite on Windows, macOS and Linux with Node 22 and 24. Flow itself is exercised by hand with `node scripts/e2e.mjs`, which spends credits unless the scenes are images.

## If something goes wrong

| Symptom | Cause |
|---|---|
| Mac: the server will not start, `EPERM: operation not permitted` | The folder is in a macOS-protected location. Move it out of `~/Desktop`, `~/Documents` or `~/Downloads` and update the path in your Claude config |
| *"Not signed in"* or *"no project open"* | Run `npm run login`, sign in, open a Flow project, leave the window open |
| A clip generated but no file arrived | The media is still in Flow. `flow_download` pulls it back for nothing. Never re-generate and pay twice |
| Everything times out | The Chrome window was closed, or the machine slept. Reopen it with `npm run login` |
| *"Flow shows its agent-first composer"* | Some accounts get a Flow layout with no generation-settings button. flow-mcp cannot drive it yet (see Known limits); nothing is spent |
| Jobs land in the wrong Flow project | Pick the project with `flow_projects` and `flow_open_project`; queued jobs keep the project they were queued in |
| Captions: *"Captions need whisper.cpp"* | Mac: `brew install whisper-cpp`. Windows: `powershell -ExecutionPolicy Bypass -File scripts/install-whisper.ps1` |
| *"The flow-mcp process that drives the Flow window ... is older than this one"* | The Flow driver was started before an update. Press **⬆ Reload** in Flow Studio, or ask for `flow_update` with `action: "reload"`; it restarts the driver on the new build once the queue is empty. A driver from before 0.8.0 cannot do that: quit and reopen the app that started it, or stop that process |
| A new tool from an update is missing in one app | The Flow driver updates without restarts, but each app's own list of tools only reloads when that app restarts. Quit and reopen it |
| Which ffmpeg is used, and is it new enough? | Windows: `powershell -ExecutionPolicy Bypass -File scripts/install-ffmpeg.ps1 -Check` (installs nothing; lists missing filters) |

### Known limits

- **Agent-first Flow layout.** Some accounts get a composer with no generation-settings button (upstream issues #24 and #18). `flow_status` says so, and generations refuse without spending. `flow_agent_images` may still work.
- **Nested Library collections.** `flow_assets` and `flow_download` look inside the collections listed in the left menu. Collections inside collections have not been seen on a test account yet.
- **Flow's UI changes.** Every selector is in `src/flow-ui.ts`, and `npm run check:ui` reports what still resolves on the live page.

### Experimental

These work in code and in tests, but have not yet been seen working end to end in real use:
- **Google AI Studio narration (`engine: "gemini"`)** with a real key. The fallback to Kokoro on a used-up daily limit is tested against a stand-in.
- **A generation that Flow itself fails during an unattended run.** Failed tiles and Flow's Retry are covered by the fake-Flow tests and were seen by hand, never live inside a long automated batch.
- **macOS and Linux first runs.** The test suite runs on both in CI, and earlier versions were built on a Mac, but the current release has only been run end to end on Windows.

---

## Updating

Ask your assistant to *"update Flow MCP"*: `flow_update` lists what is new on GitHub, and after you approve it, pulls
it, installs what changed, builds it and restarts the Flow driver on the new build once nothing is queued. Flow
Studio shows a **⬆ Update** button when a new version is waiting, and does the same. No app has to close. Quit and
reopen your apps later, when it suits you, to get any new tools in their lists.

`flow_update` pulls the branch your copy follows (normally `main`) and only fast-forwards: it refuses over
uncommitted changes. By hand, in the `flow-mcp` folder: `git pull`, `npm install`, `npm run build`, then
`flow_update` with `action: "reload"` (or restart your apps).

---

## Licence and risk

This automates Flow's web interface. It can break whenever Google changes that interface, and
automated use may be against Google's terms of service. Use it on your own account, at your own
risk.

**Approvals.** Anything that spends credits (video clips, edits, continuations, retried videos) or moves media to
Flow's Trash is put to you in an approval prompt by flow-mcp itself, in apps that support MCP approval prompts
(elicitation). Decline and nothing happens. In apps without them, the assistant has to ask you, and edits and
continuations are refused unless it says you agreed (`acknowledge_cost`). Free images never ask.

What it can reach, stated plainly:

- **The Flow Chrome window is remote-controllable while it is open.** It runs with
  `--remote-debugging-port=9333` on 127.0.0.1, which is how flow-mcp drives it. Any program running
  under your user account can use that port to control that window and the Google session signed in
  there. Use a dedicated Google account with two-step verification, close the Flow window when you
  are not using it, and check your Google devices list now and then.
- **Downloads.** Chrome is told to save Flow's files into `~/.flow-mcp/downloads`. When something
  resets that, Flow's files land in your own Downloads folder; flow-mcp then takes only a picture,
  video or ZIP that appeared after the download began, and **copies** it, so your own files there are
  never moved.
- **Everything else stays on this computer:** clips go to your films folder, the panel and its API
  listen on 127.0.0.1 only, and narration, captions and assembly run locally (Google's voices only if
  you add a key).
