// A fake Google Flow project page for test/flow-driver.test.mjs. It copies the parts of Flow's DOM that src/flow.ts
// reads, as src/flow-ui.ts names them and CLAUDE.md records them from live mapping sessions:
// - <flow-grid-tile-container aria-label="<title>"> tiles inside the scrolling .page-container, newest first;
// - image tiles: flow-image-tile > img[data-media-id]; video tiles at rest: flow-video-tile > img[alt="Generated video
//   thumbnail"] with a signed URL and no media id; "NN%" while rendering; a new video titled with the prompt and no
//   thumbnail for its first seconds;
// - fm-<job>-<label> upload tiles (their menu offers only Delete), flow-error-tile (Failed / Retry / Reuse prompt /
//   Delete), flow-collection-tile;
// - a floating flow-base-prompt-box that covers the bottom of the grid;
// - a hover toolbar (Favorite / Reuse prompt / More options) that shows only on a real (trusted) pointer move;
// - the tile menu in .cdk-overlay-container with a backdrop: Download -> 1K Original size / 2K Upscaled (images) or
//   270p Animated GIF / 720p Original size / 1080p Upscaled / 4K disabled (videos); labels carry icon ligatures;
// - an optional virtual grid (tiles mount and unmount as it scrolls; a remount is a NEW element).
// window.__flow lets a test change a tile (finish a render) and read what happened (__flow.log).
(() => {
  const COLS = 4, W = 220, H = 200, GAP = 16, PAD = 24, TOP_PAD = 16;
  // Room under the last row, so it can be lifted above the prompt box (Flow's own grid allows this too).
  const BOTTOM_PAD = 360;
  const log = [];
  let tiles = [];
  let virtual = false;
  const mounted = new Map();
  let grid, spacer, downloads = 0;

  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    e.append(...kids);
    return e;
  };

  // Material icon ligature + label: textContent "downloadDownload", accessible name "Download".
  const iconLabel = (icon, label) => [el("span", { class: "mat-icon", "aria-hidden": "true", text: icon }), el("span", { text: label })];

  function expand(list) {
    const out = [];
    for (const t of list) {
      if (!t.repeat) { out.push({ ...t }); continue; }
      for (let n = 1; n <= t.repeat; n++) {
        const sub = (v) => typeof v === "string" ? v.replaceAll("{n12}", String(n).padStart(12, "0")).replaceAll("{n}", String(n)) : v;
        const copy = {};
        for (const [k, v] of Object.entries(t)) if (k !== "repeat") copy[k] = sub(v);
        out.push(copy);
      }
    }
    return out;
  }

  // ---- overlay: menus ------------------------------------------------------------------------------------------------
  function overlay() {
    let c = document.querySelector(".cdk-overlay-container");
    if (!c) document.body.append((c = el("div", { class: "cdk-overlay-container" })));
    return c;
  }
  function closeMenus() {
    const c = document.querySelector(".cdk-overlay-container");
    if (c) c.replaceChildren();
  }
  function pane(x, y, items) {
    const menu = el("div", { role: "menu", class: "mat-mdc-menu-panel" });
    for (const item of items) {
      const b = el("button", { role: "menuitem", class: "mat-mdc-menu-item" }, ...iconLabel(item.icon, item.label));
      if (item.disabled) {
        b.setAttribute("aria-disabled", "true");
        b.disabled = true;
      }
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        item.run?.();
      });
      menu.append(b);
    }
    const p = el("div", { class: "cdk-overlay-pane" }, menu);
    p.style.left = `${Math.max(0, Math.min(x, innerWidth - 240))}px`;
    p.style.top = `${Math.max(0, Math.min(y, innerHeight - 260))}px`;
    overlay().append(p);
    return p;
  }
  function download(file, spec) {
    log.push({ event: "download", title: spec.title, file });
    const a = el("a", { href: `files/${file}?n=${++downloads}`, download: "" });
    document.body.append(a);
    a.click();
    a.remove();
    closeMenus();
  }
  function openMenu(spec, tile, how) {
    closeMenus();
    log.push({ event: "menu", title: spec.title, how });
    const backdrop = el("div", { class: "cdk-overlay-backdrop cdk-overlay-backdrop-showing settings-menu-backdrop" });
    backdrop.addEventListener("click", closeMenus);
    overlay().append(backdrop);
    const r = tile.getBoundingClientRect();
    const x = r.right - 40, y = r.top + 30;
    let items;
    if (spec.kind === "upload") items = [{ icon: "delete", label: "Delete" }];
    else {
      const sizes = spec.kind === "image"
        ? [
            { icon: "image", label: "1K Original size", run: () => download(spec.file, spec) },
            { icon: "hd", label: "2K Upscaled", disabled: !spec.upscaled, run: () => download(spec.upscaled, spec) },
            { icon: "lock", label: "4K", disabled: true },
          ]
        : [
            { icon: "gif", label: "270p Animated GIF", run: () => download("anim.gif", spec) },
            { icon: "movie", label: "720p Original size", run: () => download(spec.file, spec) },
            { icon: "hd", label: "1080p Upscaled", disabled: !spec.upscaled, run: () => download(spec.upscaled, spec) },
            { icon: "lock", label: "4K", disabled: true },
          ];
      const downloadItem = { icon: "download", label: "Download", run: () => pane(x + 200, y, sizes) };
      items = spec.kind === "image"
        ? [downloadItem, { icon: "animation", label: "Animate" }, { icon: "edit", label: "Rename" }, { icon: "delete", label: "Move to trash" }]
        : [downloadItem, { icon: "movie", label: "Add to scene" }, { icon: "add", label: "Add to prompt" }, { icon: "edit", label: "Rename" }, { icon: "delete", label: "Move to trash" }];
    }
    pane(x, y, items);
  }

  // ---- tiles ---------------------------------------------------------------------------------------------------------
  function retry(spec) {
    log.push({ event: "retry", title: spec.retryTitle });
    const i = tiles.indexOf(spec);
    tiles.splice(i, 1);
    // Flow's Retry removes the failed tile and starts a fresh render at the TOP of the grid.
    const fresh = { kind: "image", title: spec.retryTitle, progress: 0 };
    tiles.unshift(fresh);
    render(true);
    setTimeout(() => {
      Object.assign(fresh, { progress: undefined, id: "9f9f9f9f-0000-4000-8000-000000000001", file: "still.jpg" });
      render(true);
    }, 1200);
  }

  function makeTile(spec, i) {
    const t = el("flow-grid-tile-container", { "aria-label": spec.kind === "error" ? "" : spec.title });
    t.style.left = `${PAD + (i % COLS) * (W + GAP)}px`;
    t.style.top = `${TOP_PAD + Math.floor(i / COLS) * (H + GAP)}px`;
    const box = el("flow-tile-container");
    t.append(box);
    const progress = spec.progress != null ? el("div", { class: "progress", text: `${spec.progress}%` }) : null;
    if (spec.kind === "image" || spec.kind === "upload") {
      const inner = el("flow-image-tile");
      if (spec.id) inner.append(el("img", { "data-media-id": spec.id, src: `asb/thumb?k=img${i}`, alt: spec.title }));
      if (progress) inner.append(progress);
      box.append(inner);
    } else if (spec.kind === "video") {
      const inner = el("flow-video-tile");
      // Signed thumbnail URL with no uuid in it: a video at rest is known by its title only.
      if (spec.thumb) inner.append(el("img", { alt: "Generated video thumbnail", src: `asb/thumb?k=vid${i}&sig=AbCdEfGh` }));
      if (progress) inner.append(progress);
      box.append(inner);
    } else if (spec.kind === "error") {
      const buttons = [el("button", { text: "Delete" })];
      if (spec.retry) {
        buttons.unshift(el("button", { text: "Reuse prompt" }));
        buttons.unshift(el("button", { text: "Retry", onclick: () => retry(spec) }));
      }
      box.append(
        el(
          "flow-image-tile",
          {},
          el(
            "flow-error-tile",
            {},
            el("div", { class: "error-title", text: "Failed" }),
            el("div", { class: "error-message-text", text: spec.message }),
            el("div", { class: "disclaimer-message", text: "You have not been charged for this generation." }),
            el("div", { class: "error-actions" }, ...buttons),
          ),
        ),
      );
    } else if (spec.kind === "collection") {
      box.append(el("flow-collection-tile", {}, el("img", { src: `asb/thumb?k=col${i}`, alt: "" })));
    }
    if (spec.kind !== "error" && spec.kind !== "collection") {
      const more = el("button", { "aria-label": "More options", class: "icon", text: "more_vert" });
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        openMenu(spec, t, "more-options");
      });
      box.append(
        el(
          "div",
          { class: "hover-bar flow-tile-hover-footer" },
          el("button", { "aria-label": "Favorite", class: "icon", text: "favorite" }),
          el("button", { "aria-label": "Reuse prompt", class: "icon", text: "replay" }),
          more,
        ),
      );
      // Only a genuine pointer move reveals the toolbar: a script-dispatched event does not.
      t.addEventListener("mousemove", (e) => {
        if (!e.isTrusted || t.classList.contains("hovering")) return;
        t.classList.add("hovering");
        log.push({ event: "hover", title: spec.title });
      });
      t.addEventListener("mouseleave", () => t.classList.remove("hovering"));
      t.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        openMenu(spec, t, "contextmenu");
      });
    }
    return t;
  }

  function render(force = false) {
    spacer.style.height = `${TOP_PAD + Math.ceil(tiles.length / COLS) * (H + GAP) + BOTTOM_PAD}px`;
    let first = 0, last = tiles.length - 1;
    if (virtual) {
      const row = H + GAP;
      const top = grid.scrollTop - row, bottom = grid.scrollTop + grid.clientHeight + row;
      first = Math.max(0, Math.floor((top - TOP_PAD) / row) * COLS);
      last = Math.min(tiles.length - 1, (Math.floor((bottom - TOP_PAD) / row) + 1) * COLS - 1);
    }
    if (force) {
      for (const e of mounted.values()) e.remove();
      mounted.clear();
    }
    for (const [i, e] of mounted) if (i < first || i > last) { e.remove(); mounted.delete(i); }
    // Keep DOM order = grid order: the driver walks the grid top-down.
    for (let i = first; i <= last; i++) {
      if (mounted.has(i)) continue;
      const tile = makeTile(tiles[i], i);
      const next = [...mounted.keys()].filter((k) => k > i).sort((a, b) => a - b)[0];
      if (next !== undefined) spacer.insertBefore(tile, mounted.get(next));
      else spacer.append(tile);
      mounted.set(i, tile);
    }
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenus();
  });

  async function start() {
    grid = document.querySelector(".page-container");
    spacer = grid.querySelector(".grid-spacer");
    const name = new URLSearchParams(location.search).get("s") || "mixed";
    const all = await (await fetch("scenarios.json")).json();
    const scenario = all[name];
    tiles = expand(scenario.tiles);
    virtual = !!scenario.virtual;
    grid.addEventListener("scroll", () => render(false));
    render(true);
    window.__flow = {
      log,
      total: () => tiles.length,
      count: (kind) => tiles.filter((t) => t.kind === kind).length,
      // Change a tile as Flow would while it renders (a % appears, the thumbnail arrives...). First match by title.
      update(title, patch) {
        const spec = tiles.find((t) => t.title === title);
        if (!spec) throw new Error(`no tile "${title}"`);
        Object.assign(spec, patch);
        render(true);
      },
    };
    window.__flowReady = true;
  }
  start();
})();
