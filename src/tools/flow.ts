// Flow itself: status and browser mode, generation and the queue, project media, edits, continuations, trash.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { shapes } from "../core.js";
import { PLAYBOOK } from "../playbook.js";
import { adviseExtend, adviseScene } from "../promptcraft.js";
import { activeTasks } from "../tasks.js";
import { background, followJobs, gated, patient, reply, tasks, waitFor, type ToolContext } from "./shared.js";

export function register(server: McpServer, { core, studio, track }: ToolContext): void {
  server.registerTool(
    "flow_status",
    {
      title: "Flow status",
      description:
        "Check the Flow Chrome session (signed in, project open, plan, credits left) and the generation queue. Call this first; it says what the user must fix before generating, and returns the prompt playbook.",
      inputSchema: z.object(shapes.status),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => {
      const running = activeTasks();
      return reply(core.status(args), {
        studio,
        playbook: PLAYBOOK,
        ...(tasks.size ? { slow_calls: [...tasks.values()].map(({ result, ...t }) => t) } : {}),
        ...(running.length ? { background_tasks: running } : {}),
      });
    },
  );

  server.registerTool(
    "flow_browser",
    {
      title: "Flow browser mode: visible or headless",
      description:
        "Show or change how the dedicated Flow Chrome runs: visible (a window you can watch; needed to sign in to Google) or headless (no window). The choice is saved. A running Chrome is restarted in the new mode only while no job is queued or generating; otherwise it switches when you call again with the queue empty. FLOW_MCP_HEADLESS in the server's environment overrides the saved choice. Headless Chrome is visible as such to Google, which may ask to sign in again: then run npm run login, sign in, and switch back.",
      inputSchema: z.object(shapes.browser),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_browser", core.browser(args), ctx)),
  );

  server.registerTool(
    "flow_update",
    {
      title: "Update flow-mcp",
      description:
        "Check for a newer flow-mcp on GitHub and install it without closing any app. action 'check' (default, free, changes nothing) lists the new commits and says whether the Flow driver runs the build on disk. 'apply' pulls (fast-forward only; refused over uncommitted changes), runs npm install when the dependencies changed, builds, and restarts the Flow driver on the new build: the user approves that first, because it downloads and runs new code. 'reload' only restarts the Flow driver on what is built here. The restart waits for an empty queue: it never stops a job. Afterwards each app's own tool list and the tools that run in it (captions, narration, previs, checks) still need that app restarted.",
      inputSchema: z.object(shapes.update),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      if (args.action !== "apply") return background(server, ctx, "flow_update", 2000, () => core.update(args));
      const info = (await core.update({ action: "check" }).catch(() => undefined)) as { upstream?: string; behind?: number; commits?: string[] } | undefined;
      const what = info?.behind
        ? `pull ${info.behind} new commit(s) from ${info.upstream} (${info.commits?.slice(0, 5).join("; ")}${(info.commits?.length ?? 0) > 5 ? "; ..." : ""}), install and build them`
        : "build what is here";
      return gated(
        server,
        ctx,
        `Update flow-mcp: ${what}, then restart the Flow driver on the new build once the queue is empty. This downloads and runs new code from GitHub. Go ahead?`,
        "Not updated. Nothing was changed.",
        () => background(server, ctx, "flow_update", 3000, () => core.update(args)),
        { acknowledged: args.acknowledge, ask: "Updating pulls and runs new code.", flag: "acknowledge" },
      );
    },
  );

  track(
    server.registerTool(
      "flow_generate",
      {
        title: "Queue Flow generations",
        description:
          "Queue one clip or image per scene in the open Flow project. Runs one at a time with human-like pauses and spends the user's Google AI credits (per video, at 720p: Omni 1.2 Flash 3 a second up to 10 s and 6 a second after, so 30 for 10 s and 60 for 15 s; at 360p a third of that; Veo 3.1 Lite 10; images 0). Each scene is checked against max_credits using Flow's own quote before anything is spent. Returns job ids immediately; use flow_wait for results.",
        inputSchema: z.object(shapes.generate),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => {
        const videos = args.scenes.filter((scene) => scene.type !== "image");
        if (!videos.length) return background(server, ctx, "flow_generate", 3000, followJobs(core, () => core.generate(args)));
        const ceiling = videos.reduce((sum, scene) => sum + scene.max_credits, 0);
        // The user deciding on the spend sees the same pre-flight advice the model would get from flow_prompt_check.
        const flagged = args.scenes.map((scene, i) => ({ n: i + 1, a: adviseScene(scene) })).filter((x) => x.a.length);
        const advice = flagged.length
          ? ` Before you agree: ${flagged.slice(0, 3).map((x) => `scene ${x.n}: ${x.a[0]}`).join(" ")}${flagged.length > 3 ? ` (+${flagged.length - 3} more scenes with advice)` : ""}`
          : "";
        return gated(
          server,
          ctx,
          `Spend Google AI credits in Flow? ${videos.length} video clip(s) for "${args.project}", at most ${ceiling} credits in all. ` +
            `Each clip is checked against Flow's own quote first and skipped if it costs more than its cap.` +
            (videos.length < args.scenes.length ? ` The ${args.scenes.length - videos.length} image(s) are free.` : "") +
            advice,
          "No scenes were queued and nothing was spent.",
          () => background(server, ctx, "flow_generate", 5000, followJobs(core, () => core.generate(args))),
        );
      },
    ),
  );

  server.registerTool(
    "flow_wait",
    {
      title: "Wait for Flow jobs",
      description:
        "Wait for queued jobs (default: all), or for the task_id of a call that answered still_working, then return their status, results and file paths. Comes back within about 40 s even when they are still running: call again until finished is true.",
      inputSchema: z.object(shapes.wait),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => reply(waitFor(core, args)),
  );

  server.registerTool(
    "flow_cancel",
    {
      title: "Cancel a queued Flow job",
      description: "Cancel a job that has not started yet. A running generation cannot be cancelled.",
      inputSchema: z.object(shapes.cancel),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) => reply(core.cancel(args)),
  );

  track(
    server.registerTool(
      "flow_retry",
      {
        title: "Retry failed Flow jobs",
        description: "Put failed jobs back in the queue with the same settings and file names (default: all failed jobs). Scenes already retry once on their own when Flow reports a failure. An image batch that finished with some images still failed (its job lists failed_scenes) is not run again whole: only those images are made again, saved under their own scene numbers.",
        inputSchema: z.object(shapes.retry),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async (args, ctx) => {
        // Only videos cost anything to redo; a batch of images (or no failed jobs at all) needs no approval.
        const queued = (await core.wait({ job_ids: args.job_ids, timeout_seconds: 5 }).catch(() => ({ jobs: [] }))) as { jobs?: { status: string; type?: string }[] };
        const videos = (queued.jobs ?? []).filter((job) => job.status === "failed" && job.type === "video").length;
        if (!videos) return background(server, ctx, "flow_retry", 3000, followJobs(core, () => core.retry(args)));
        return gated(
          server,
          ctx,
          `Retry ${videos} failed video job(s) in Flow? Each may spend credits again, up to its own cap (max_credits).`,
          "Nothing was re-queued.",
          () => background(server, ctx, "flow_retry", 5000, followJobs(core, () => core.retry(args))),
        );
      },
    ),
  );

  server.registerTool(
    "flow_assets",
    {
      title: "List project media",
      description: "List the images and videos in the open Flow project (title and kind). Titles can be used as 'asset:<title>' in flow_generate or with flow_download.",
      inputSchema: z.object(shapes.assets),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_assets", core.assets(args), ctx)),
  );

  track(
    server.registerTool(
      "flow_download",
      {
        title: "Download existing project media",
        description:
          "Download media that already exists in the Flow project, without regenerating it (no credits, including 1080p/2K upscales). Matches by the start of the title. `collection` fetches a whole Flow collection as ONE ZIP (originals, each under its own title): agent image batches put their images in a collection named <folder>-<job id> and download it that way.",
        inputSchema: z.object(shapes.download),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_download", 2000, () => core.download(args)),
    ),
  );

  track(
    server.registerTool(
      "flow_agent_images",
      {
        title: "Fast image batch via Flow's agent",
        description:
          "Hand up to 50 image scenes to Flow's own Agent mode, which renders them all in parallel (minutes for a whole batch instead of one paced job per scene) and enriches each prompt itself. Images only, 0 credits. Pass `references` (characters, places, objects, each with a short name) to attach them once in the agent's composer, the way its + button does, and `scene_references` to say which scenes use which, so a whole story stays on-model. Scenes the agent drops are asked for again, then made one by one with their references. The finished images are moved into one Flow collection (<folder>-<job id>) and downloaded as ONE ZIP of originals, not one by one; if that download stops, the job fails without making anything again and flow_download with `collection` fetches them. Less exact than flow_generate: the agent picks the wording, no techniques, and each image is matched back to its scene by its stored prompt. Returns a job id; use flow_wait.",
        inputSchema: z.object(shapes.agent),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_agent_images", 5000, followJobs(core, () => core.agent(args))),
    ),
  );

  track(
    server.registerTool(
      "flow_edit",
      {
        title: "Edit an existing video",
        description:
          "Video-to-video edit of a clip already in the Flow project (relight, change weather/background, remove or restyle objects) using Flow's edit view. To redo only PART of a clip with a price shown first, use flow_generate with reference_videos [{ video: 'asset:<title>', from, to, use: 'edit' }] instead. Ask for ONE change per edit and describe only that change: flow-mcp adds 'keep everything else exactly the same' itself, and a long prompt that re-describes the scene gets the scene redrawn. After about four edits stacked on one clip, faces and details drift: go back to an earlier version. Queued like a generation; use flow_wait for the file. Spends credits without a prior quote (about 20 for a 4 s clip): flow-mcp asks the user in an approval prompt where the app supports one; otherwise ask the user and pass acknowledge_cost: true.",
        inputSchema: z.object(shapes.edit),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) =>
        gated(
          server,
          ctx,
          `Edit the video "${args.asset}" in Flow ("${args.prompt}")? Flow shows no price for edits beforehand; a 4 s clip cost about 20 credits when measured.`,
          "Nothing was queued and nothing was spent.",
          () => background(server, ctx, "flow_edit", 5000, followJobs(core, () => core.edit(args))),
          { acknowledged: args.acknowledge_cost, ask: "flow_edit spends credits without a quote." },
        ),
    ),
  );

  track(
    server.registerTool(
      "flow_continue",
      {
        title: "Continue a clip, keeping a character attached",
        description:
          "Start a new clip from the last frame of one already in the project, for a continuous take across a cut. It saves the source clip's real final frame, animates it through Flow's agent mode, and downloads the result. mode 'exact' (default) gives an invisible join - the clip opens on the actual last frame - but attached characters are ignored, so the likeness must come from that frame; mode 'likeness' keeps a character or your avatar locked at the cost of an only-approximate opening frame. Flow cannot do both at once. Agent mode shows no credit quote beforehand: flow-mcp asks the user in an approval prompt where the app supports one; otherwise ask the user and pass acknowledge_cost: true. Queued like a generation; use flow_wait for the file.",
        inputSchema: z.object(shapes.continue_shot),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) =>
        gated(
          server,
          ctx,
          `Make a new clip continuing "${args.from_asset}" in Flow? Agent mode shows no price beforehand; expect roughly what a video of that length costs.`,
          "Nothing was generated and nothing was spent.",
          () => background(server, ctx, "flow_continue", 5000, followJobs(core, () => core.continue_shot(args))),
          { acknowledged: args.acknowledge_cost, ask: "flow_continue spends credits without a quote." },
        ),
    ),
  );

  track(
    server.registerTool(
      "flow_extend",
      {
        title: "Extend a clip from a chosen frame",
        description:
          "Carry a clip already in the Flow project on with Flow's own Extend (edit view: timeline + -> Extend), 3-10 s more, starting exactly where the clip ends - or, with `from`, where an editor would cut it: run flow_clip_review on the downloaded clip first, and pass its continue_from so the new part starts from the last good frame (before a morph, a jump, a freeze or a dead stop, and never inside a word). The clip is cut in Flow's timeline, then extended. Write the prompt as what happens next in the same shot, and keep the camera moving the way flow_clip_review says it moves there. Flow quotes the price first and max_credits is enforced (4 s on a 360p clip = 4 credits). The user approves the spend in an approval prompt where the app supports one. Queued like a generation; use flow_wait for the file.",
        inputSchema: z.object(shapes.extend),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) =>
        gated(
          server,
          ctx,
          `Extend the video "${args.asset}" in Flow by ${args.seconds} s${args.start_at !== undefined || args.from !== undefined ? `, keeping ${args.start_at ?? 0}-${args.from ?? "end"} s of it` : ""}? Up to ${args.max_credits} credits (Flow's quote is checked before anything starts).${((n) => (n.length ? ` Before you approve: ${n.slice(0, 2).join(" ")}` : ""))(adviseExtend(args.prompt, args.seconds))}`,
          "Nothing was queued and nothing was spent.",
          () => background(server, ctx, "flow_extend", 5000, followJobs(core, () => core.extend(args))),
        ),
    ),
  );

  track(
    server.registerTool(
      "flow_scene",
      {
        title: "Build or edit a Flow scene",
        description:
          "Cut a scene in Flow's own timeline and download it as one mp4. Describe the final cut: `clips` in play order, each a project video (asset), a video on this computer (file, uploaded first; Flow asks the user once about the rights) or - when editing an existing scene (`scene`) - one of its own clips (keep: n). flow-mcp adds the new clips, removes the ones left out, drags them into order and sets each clip's from/to on the timeline, checked against Flow's clock. Free: nothing is generated. Use flow_clip_review for the trims (keep_from, continue_from), flow_extend to lengthen a clip. For music, narration, inserts, captions or a mix, flow_assemble cuts locally instead. Queued like a generation; use flow_wait for the file.",
        inputSchema: z.object(shapes.scene),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (args, ctx) => background(server, ctx, "flow_scene", 5000, followJobs(core, () => core.scene(args))),
    ),
  );

  server.registerTool(
    "flow_timeline",
    {
      title: "Read a scene's timeline",
      description:
        "Open a scene (or a video's edit view) in Flow and return its timeline as data, read off the time ruler: each clip's number, start, end and length in seconds, where its trim handles sit, which one is selected, the playhead and the total. Free, read-only. Use it before flow_scene to see the clips as they are now (keep: n refers to these numbers).",
      inputSchema: z.object(shapes.timeline),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_timeline", core.timeline(args), ctx)),
  );

  server.registerTool(
    "flow_projects",
    {
      title: "List Flow projects",
      description: "List the Google Flow projects on this account (id, title, address), and which one flow-mcp works in. Free. Pick one with flow_open_project.",
      inputSchema: z.object(shapes.projects),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (_args, ctx) => reply(patient("flow_projects", core.projects(), ctx)),
  );

  server.registerTool(
    "flow_open_project",
    {
      title: "Open a Flow project and work in it",
      description:
        "Open a Google Flow project by id, address or exact title (from flow_projects), optionally rename it, and make it the project every following job goes into - queued jobs keep the project they were queued in, even if the Flow window is moved elsewhere. Free.",
      inputSchema: z.object(shapes.open_project),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_open_project", core.open_project(args), ctx)),
  );

  server.registerTool(
    "flow_trash",
    {
      title: "Move an item to Flow's Trash",
      description:
        "Move one image, video or scene in the open Flow project to Flow's Trash, by its exact title from flow_assets. Recoverable: Flow keeps it in Trash with a Restore button. Never deletes permanently. Flow asks no confirmation of its own: flow-mcp asks the user in an approval prompt where the app supports one; otherwise confirm with the user before calling. Refuses if two items share the title.",
      inputSchema: z.object(shapes.trash),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args, ctx) =>
      gated(
        server,
        ctx,
        `Move "${args.name}" to Flow's Trash? It disappears from the project at once; Flow keeps it in Trash, where it can be restored.`,
        "Nothing was moved.",
        () => reply(patient("flow_trash", core.trash(args), ctx)),
      ),
  );

  server.registerTool(
    "flow_new_project",
    {
      title: "Start a new Flow project",
      description: "Create a new, empty Google Flow project and open it in the Flow window, optionally with a name - for starting a film or ad from scratch. Free. Characters belong to a project, so make them again in the new one.",
      inputSchema: z.object(shapes.new_project),
      annotations: { openWorldHint: true },
    },
    (args, ctx) => reply(patient("flow_new_project", core.new_project(args), ctx)),
  );
}
