// Google Flow UI adapter: EVERY way flow.ts finds something on Flow's page lives here - roles and accessible names,
// CSS and element names, attributes, the labels of Flow's own buttons, tabs and radios. When Google changes Flow's UI
// (it does, often, and account by account), this is the one file to update; `node scripts/flow-ui-check.mjs` then
// says in seconds which of these still resolve on the live page (read-only: it never clicks or generates).
//
// Rules: never guess a selector - map it from the live page (ariaSnapshot, a DOM dump) first. Every exported locator
// function has an entry in CHECKS at the bottom (test/flow-ui.test.mjs enforces it), so the check script covers it.
// The dated notes come from the live mapping sessions recorded in CLAUDE.md ("Flow UI map" and later sections).
import type { Locator, Page } from "playwright-core";

type Scope = Page | Locator;

const quote = (text: string) => text.replace(/"/g, '\\"');
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- CSS / element names --------------------------------------------------------------------------------------------
// Plain strings, because code running inside the page (page.evaluate) needs them too: pass SEL in as an argument.
export const SEL = {
  // One grid tile; its aria-label is the item's title. The grid is virtualised: tiles mount and unmount as it scrolls.
  tile: "flow-grid-tile-container",
  // Inner tile types: what a tile holds. A scene (several clips on one timeline) is its own type (mapped 2026-10-01).
  imageTile: "flow-image-tile",
  videoTile: "flow-video-tile",
  sceneTile: "flow-scene-tile",
  // A collection sits in the grid as a tile of its own (2026-11-07); it is not media.
  collectionTile: "flow-collection-tile",
  // A failed generation: "Failed ... You have not been charged", with Retry / Reuse prompt / Delete (agent tiles: Delete only).
  errorTile: "flow-error-tile",
  errorMessage: ".error-message-text",
  // A finished video tile at rest holds only its thumbnail; a <video> appears after a hover (or on an uploaded video).
  videoReady: 'img[alt="Generated video thumbnail"], video',
  // Character tiles are <flow-character-tile> elements, NOT buttons; innerText "<name> accessibility_new".
  characterTile: "flow-character-tile",
  // The scrolling grid. The top bar gets visibility:hidden once it is scrolled, so steps start from the top.
  grid: ".page-container",
  // The left-hand menu is a Material drawer: Escape shuts it whenever the keyboard focus is inside it (2026-10-13).
  sideMenu: "mat-sidenav",
  // The ordinary composer (prompt box, chips, Settings trigger, the agent's Settings button).
  promptBoxHost: "flow-base-prompt-box",
  // The prompt box itself (Enter submits). The edit and character views add a second one: theirs is the LAST.
  promptBox: ".ProseMirror",
  // Ingredient chips in the composer; hovering one shows a cancel icon, a click removes it (2026-11-29).
  chip: "flow-base-prompt-box button.chip-container",
  // The agent's side/settings panel (Close, Back, Confirm radios, Image defaults).
  agentPanel: "flow-agent-panel",
  // Where Angular CDK puts menus, popovers and pickers. Created on the first overlay, so absent on a fresh page load.
  overlay: ".cdk-overlay-container",
  // The invisible backdrop of an open menu; some menus ignore Escape and leave it swallowing every click.
  backdrop: ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing",
  // The generation settings popover is the overlay pane holding the live credit quote.
  settingsPopover: ".cdk-overlay-pane:has(.credit-cost-label)",
  // The top bar's own "More options" (a collection view's Download collection lives there).
  topBarMenu: "flow-more-options-menu",
  // A tile picked with Cmd/Ctrl+click carries an inner .selected (no checkbox).
  selected: ".selected",
  // Any menu item, for reading what a menu offered.
  menuItem: '[role="menuitem"]',
  // Home page (mapped 2026-11-30): one <flow-project-card> per project; its link holds /project/<uuid>, the title is
  // a span beside "Edit project title" / "Delete project".
  projectCard: "flow-project-card",
  projectLink: "a.project-thumbnail-container",
  projectTitleText: ".project-title-text",
  // Edit view (mapped 2026-11-30): the player's controls read "Current time: mm:ss:ff" / "Total duration: mm:ss:ff"
  // (24 fps); the scene timeline holds each clip with a left and right trim handle (dragging the right one cuts the
  // clip's end; the clock follows) and its second marks as span.time-label "00", "01"...
  playback: "flow-playback-control",
  timeline: "flow-scene-timeline",
  trimLeft: "flow-scene-timeline div.left-trim-handle",
  trimRight: "flow-scene-timeline div.right-trim-handle",
  timeLabel: "flow-scene-timeline span.time-label",
  // One per clip on a scene's timeline (its thumbnails); clicking one selects it and puts the + after it.
  sceneClip: "flow-scene-timeline flow-thumbnail-strip",
  // The clip itself: a CDK drag item (drag to reorder), right-click for its menu. Classes: clip, is-first/is-last, selected.
  sceneClipBox: "flow-scene-timeline .cdk-drag.clip",
  // Inside one clip: its own handles; and the timeline's playhead line.
  clipLeftHandle: ".left-trim-handle",
  clipRightHandle: ".right-trim-handle",
  playhead: "flow-scene-timeline .playhead",
  // The timeline's scroller (scrollLeft moves it).
  timelineArea: "flow-scene-timeline div.timeline-area",
} as const;

// Attributes read off Flow's elements.
export const ATTR = {
  // A tile's title; also a toggle's name when it says what a click does ("Turn off Flow Agent").
  title: "aria-label",
  // The agent switch's state (button: aria-pressed, switch: aria-checked).
  pressed: "aria-pressed",
  checked: "aria-checked",
  // The picker's active tab.
  selected: "aria-selected",
  // A trim handle's maximum = the video's length in seconds.
  valueMax: "aria-valuemax",
} as const;

// The previewed option in the ingredients picker carries this class (aria-selected stays "false"), mapped 2026-11-29.
export const PREVIEWED_CLASS = /\basset-item-active\b/;

// Every finished tile carries its media id in data-media-id; some thumbnails also have it in the URL, but Flow
// serves signed /asb/ links with no uuid, so the attribute comes first and the URL is only a fallback.
// Video tiles at rest expose neither, and their signed thumbnail URL is re-signed over time - using it as a handle
// made old tiles look new. Titles are stable, so an id-less tile is identified by its title instead.
// A string, because it runs inside the page: eval it there.
export const TILE_ID_JS = `(tile) => {
  if (tile.querySelector("${SEL.collectionTile}")) return undefined;
  const media = tile.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
  const id = media && (media.getAttribute("data-media-id") || media.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0]);
  if (id) return id;
  const title = tile.getAttribute("${ATTR.title}");
  return title ? "title:" + title : undefined;
}`;

// ---- Labels passed to the helpers below -----------------------------------------------------------------------------
// Left-hand "Project navigation" items: All media, Images, Videos, Characters, Scenes, Uploads, Tools, Trash
// (a project with no videos or uploads shows no Videos/Uploads entries).
export const NAV = { allMedia: "All media", characters: "Characters" } as const;

// Settings popover radios: Image|Video · Frames|Ingredients (video) · aspect (video 16:9, 9:16; image also 4:3, 1:1,
// 3:4) · 360p|720p · 4s|6s|8s|10s (Omni 1.1 Flash; Omni 1.2 has a Length slider) · x1-x4.
export const RADIO = {
  image: "Image",
  video: "Video",
  frames: "Frames",
  ingredients: "Ingredients",
  variants: (n: number) => `x${n}`,
  seconds: (s: number) => `${s}s`,
  resolution: (r: string) => new RegExp(`^${r}`),
} as const;

// Ingredients picker tabs: All/Images/Videos/Voices/Characters/Avatars/Uploads (+ combobox "Select project").
// Voices, characters and avatars live behind their own tabs, so a name not under All is looked for in these.
export const TAB = { all: "All", videos: "Videos", uploads: "Uploads", fallbacks: ["Voices", "Characters", "Avatars", "Uploads"] } as const;

// "Save frame" in the edit view writes an image titled after the clip.
export const savedFrameTitle = (videoTitle: string) => `Saved frame from ${videoTitle}`;

// Omni 1.2 Flash's Length slider reads "Length 3 Sec" .. "Length 15 Sec" in the popover (2026-11-21).
export const LENGTH_SECONDS = /Length\s*(\d+)\s*Sec/i;

// Material icon ligatures Flow renders as text inside character tiles ("accessibility_new", "person").
export const ICON_LIGATURES = /\b(accessibility_new|person|movie|image|videocam|mic)\b/g;

// ---- Shared page reads ----------------------------------------------------------------------------------------------
// The grid back to its top, where new tiles appear (the caller pauses afterwards).
export const scrollGridToTop = (page: Page) =>
  page.evaluate((grid) => document.querySelectorAll(grid).forEach((e) => (e.scrollTop = 0)), SEL.grid);

// One step down the virtual grid (80% of its height); false at the bottom.
export const scrollGridDown = (page: Page) =>
  page.evaluate((grid) => {
    const el = document.querySelector(grid);
    if (!el) return false;
    const before = el.scrollTop;
    el.scrollTop = before + el.clientHeight * 0.8;
    return el.scrollTop > before;
  }, SEL.grid);

export const scrollGridBy = (page: Page, dy: number) =>
  page.evaluate(
    ([grid, dy]) => {
      const el = document.querySelector(grid);
      if (el) el.scrollTop += dy;
    },
    [SEL.grid, dy] as const,
  );

// Takes the keyboard focus out of the left-hand menu (see SEL.sideMenu).
export const blurSideMenu = (page: Page) =>
  page.evaluate((menu) => {
    const focused = document.activeElement as HTMLElement | null;
    if (focused?.closest(menu)) focused.blur();
  }, SEL.sideMenu);

// Flow says WHY on a failed tile (".error-message-text"): a busy server, or a policy refusal. Rejects when no error tile.
export const readErrorMessage = (page: Page) =>
  page
    .locator(`${SEL.tile} ${SEL.errorTile}`)
    .first()
    .evaluate(
      (el, msg) => ((el.querySelector(msg) as HTMLElement | null)?.innerText || (el as HTMLElement).innerText).replace(/\s+/g, " ").trim(),
      SEL.errorMessage,
    );

// ---- Account panel --------------------------------------------------------------------------------------------------
// The account panel holds the plan, the balance and "Sign out": never touch anything else in it.
export const accountDetails = (page: Page) => page.getByRole("button", { name: "Account details" });
// The account panel does not close on Escape; it has its own close button.
export const closeAccountPanel = (page: Page) => page.getByRole("button", { name: "Close account panel" });
// The balance, only inside the account panel.
export const creditsLink = (page: Page) => page.getByRole("link", { name: /Google Flow credits/ });

// ---- Overlays -------------------------------------------------------------------------------------------------------
export const overlayBackdrops = (page: Page) => page.locator(SEL.backdrop);
export const overlayContainer = (page: Page) => page.locator(SEL.overlay);

// ---- Agent mode -----------------------------------------------------------------------------------------------------
// Flow's agent switch comes in several shapes at once, account by account (Google rolls UI changes out gradually):
// - a button "Agent" (until 2026-11), then "Flow Agent" (mapped here 2026-11-21), state in aria-pressed;
// - a button or switch named for what a click does, "Turn on Flow Agent" / "Turn off Flow Agent" (#37, PR #38);
// - NO switch at all, with the ordinary composer (Settings trigger, Start generation) showing (#43): plain mode.
// The lookup never waits - a locator that matches nothing used to sit out Playwright's 30 s default on every job.
export const agentToggle = (page: Page) =>
  page
    .getByRole("button", { name: /^((Flow )?Agent|Turn (on|off) Flow Agent)$/ })
    .or(page.getByRole("switch", { name: /^((Flow )?Agent|Turn (on|off) Flow Agent)$/ }))
    .first();

export const agentPanel = (page: Page) => page.locator(SEL.agentPanel);
// With the agent in its side panel ("Use side panel") the bottom bar and its switch are gone until it is closed (#24).
export const agentPanelClose = (page: Page) => agentPanel(page).getByRole("button", { name: "Close", exact: true });
// The agent settings panel replaces the composer; Back leaves it (twice from "Image defaults", 2026-11-21).
export const agentPanelBack = (page: Page) => agentPanel(page).getByRole("button", { name: "Back", exact: true });
// Since 2026-11-21 the agent's image model is a radio group "Model" in "Image defaults" (radios "🍌 Nano Banana 2.1").
export const agentModelRadios = (page: Page) => agentPanel(page).getByRole("radiogroup", { name: "Model" }).getByRole("radio");
// Scoped to the prompt box: the top bar has its own gear "Settings" ("View settings", 2026-10-13), and an unscoped
// lookup matched both. Renamed "Settings" -> "Agent settings" on 2026-11-21; either name works.
export const agentSettingsButton = (page: Page) => page.locator(SEL.promptBoxHost).getByRole("button", { name: /^(Agent s|S)ettings$/ });
export const agentSettingsHeading = (page: Page) => page.getByRole("heading", { name: "Agent settings" });
// Confirm: Always / Never ("Never" lets the agent generate without asking).
export const agentConfirmRadio = (page: Page, confirm: "Always" | "Never") => agentPanel(page).getByRole("radio", { name: new RegExp(`^${confirm}`) });
// "Image defaults <model>, <aspect>, <n> output": aspect, outputs and model, one level deeper (2026-11-21).
export const agentImageDefaults = (page: Page) => agentPanel(page).getByRole("button", { name: /^Image defaults/ });
export const imageDefaultsHeading = (page: Page) => page.getByRole("heading", { name: "Image defaults" });
// An aspect or output-count radio inside the agent panel ("16:9", "x1").
export const agentPanelRadio = (page: Page, name: string) => agentPanel(page).getByRole("radio", { name, exact: true }).first();
// The old agent settings panel had a Save button; the new one saves as you go.
export const saveButton = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
// "Reuse prompt" on an agent-made tile opens the agent's session panel (Start new session, Close), hiding the composer.
export const startNewSession = (page: Page) => page.getByRole("button", { name: "Start new session" });
export const closeButton = (page: Page) => page.getByRole("button", { name: "Close", exact: true });
// The agent shows a Stop button while it works.
export const stopButton = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });

// ---- Composer and settings popover ----------------------------------------------------------------------------------
// Opens the settings popover; the trigger click sometimes does not open it, so callers retry. Its text = the summary.
export const settingsTrigger = (page: Page) => page.getByRole("button", { name: "Settings trigger" });
// The popover is open when its Image radio shows.
export const settingsProbe = (page: Page) => page.getByRole("radio", { name: RADIO.image, exact: true });
export const radio = (page: Page, name: string | RegExp) => page.getByRole("radio", { name, exact: typeof name === "string" }).first();
// "Select model family" opens a menu of menuitems (Omni 1.2 Flash, Veo 3.1 ..., Nano Banana Pro / 2 Lite / 2.1).
export const modelMenuButton = (page: Page) => page.getByRole("button", { name: "Select model family" });
export const menuItems = (page: Page) => page.getByRole("menuitem");
// Omni 1.2 Flash: <input type=range> 0..12 = 3..15 s (2026-11-21).
export const lengthSlider = (page: Page) => page.getByRole("slider", { name: "Length" });
export const settingsPopover = (page: Page) => page.locator(SEL.settingsPopover);
// The live quote is a link "<N> credits". Low balances add an "Add AI credits" banner link that /credits?$/ also matched.
export const creditQuote = (page: Page) => page.getByRole("link", { name: /^\d[\d,]*\s+credits?$/ }).first();
// With a video ingredient the Length slider goes and "Length based on ingredient · Ns" appears (2026-11-29).
export const ingredientLength = (page: Page) => page.getByText(/Length based on ingredient/).first();
export const promptBox = (page: Page) => page.locator(SEL.promptBox);
export const clearPrompt = (page: Page) => page.getByRole("button", { name: "Clear prompt" });
export const startGeneration = (page: Page) => page.getByRole("button", { name: "Start generation" });
// Frames mode replaces "Add ingredients" with Start / End (+ "Swap first and last frames"); they attach on click.
export const startFrame = (page: Page) => page.getByRole("button", { name: "Start", exact: true });
export const endFrame = (page: Page) => page.getByRole("button", { name: "End", exact: true });
export const addIngredients = (page: Page) => page.getByRole("button", { name: "Add ingredients to the prompt box" });
export const ingredientChips = (page: Page) => page.locator(SEL.chip);
// Attached references as buttons named "Ingredient". Note: this also counts a hidden button outside the composer.
export const ingredientButtons = (page: Page) => page.getByRole("button", { name: "Ingredient" });

// ---- Uploads --------------------------------------------------------------------------------------------------------
// `Add media menu` -> Upload / New collection / Create character / New scene. Upload fires a filechooser.
export const addMediaMenu = (page: Page) => page.getByRole("button", { name: "Add media menu" });
export const uploadMenuItem = (page: Page) => page.getByRole("menuitem", { name: "Upload", exact: true });
// Images get a data-media-id once processed and keep their file name as the title. An uploaded VIDEO (mapped
// 2026-11-29) is titled WITHOUT its extension and, once processed, holds a <video> and no media id; "NN%" while busy.
export const uploadTile = (page: Page, title: string, video: boolean) =>
  video
    ? page.locator(`${SEL.tile}[${ATTR.title}="${quote(title)}"]:has(${SEL.videoTile}):is(:has(video), :has(img))`).filter({ hasNotText: /\d+%/ })
    : page.locator(`${SEL.tile}[${ATTR.title}="${quote(title)}"]:has([data-media-id])`);
// Uploading a video opens "Rights to use this video" (Cancel / I agree / I agree, do not show again). flow-mcp only
// ever presses Cancel: saying the user holds the rights is the user's statement to make.
export const rightsDialog = (page: Page) => page.getByRole("dialog", { name: "Rights to use this video" });
export const cancelButton = (scope: Scope) => scope.getByRole("button", { name: "Cancel", exact: true });

// ---- Media pickers --------------------------------------------------------------------------------------------------
// Pickers (Start, End, ingredients, Add from project, voices) show listbox "Asset list".
export const assetList = (page: Page) => page.getByRole("listbox", { name: "Asset list" });
export const pickerTab = (page: Page, name: string, exact = true) => page.getByRole("tab", { name, exact });
// Options read "<name>", "<name> Image|Video|Avatar" or "<voice> <description>", so match on the leading name.
export const optionByName = (list: Locator, name: string) => list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();
export const options = (list: Locator) => list.getByRole("option");
// The ingredients picker only previews on click; "Add to prompt" attaches.
export const addToPrompt = (page: Page) => page.getByRole("button", { name: "Add to prompt", exact: true });
// Its search is unreliable ("No assets found." for a title found a minute before) and keeps its text between openings.
export const searchAssets = (page: Page) => page.getByRole("textbox", { name: "Search assets" });
// Trim handles: div[role=slider] "Trim start" / "Trim end", aria-valuenow in seconds but lagging while dragging.
export const trimStart = (page: Page) => overlayContainer(page).getByRole("slider", { name: "Trim start" });
export const trimEnd = (page: Page) => overlayContainer(page).getByRole("slider", { name: "Trim end" });
// The selected video's trim as clock readings "mm:ss:ff" (24 fps): start, end. What Flow uses; trust these.
export const trimClocks = (page: Page) => overlayContainer(page).getByText(/^\d\d:\d\d:\d\d$/);

// ---- Grid tiles -----------------------------------------------------------------------------------------------------
// The first tile in the grid: waited for after a page load.
export const anyTile = (page: Page) => page.locator(SEL.tile).first();
export const tileByTitle = (page: Page, title: string) => page.locator(`${SEL.tile}[${ATTR.title}="${quote(title)}"]`).first();
// An empty "Untitled Scene" placeholder holds no media, so :has([src]) keeps it out.
export const tileByTitleWithMedia = (page: Page, title: string) => page.locator(`${SEL.tile}[${ATTR.title}="${quote(title)}"]:has([src])`).first();
// By a TILE_ID_JS handle: "title:<title>" or a media id / signed URL.
export const mediaTile = (page: Page, id: string) =>
  page
    .locator(
      id.startsWith("title:")
        ? `${SEL.tile}[${ATTR.title}="${quote(id.slice(6))}"]`
        : `${SEL.tile}:has([data-media-id="${id}"]), ${SEL.tile}:has([src*="${id}"])`,
    )
    .first();
export const firstErrorTile = (page: Page) => page.locator(`${SEL.tile}:has(${SEL.errorTile})`).first();
// Tiles show Download / Trash batch / Reuse prompt / More options on a REAL pointer move (Playwright's hover() is not enough).
// Until then the buttons are in the DOM but hidden, so getByRole does not count them (checked live 2026-11-30).
export const tileRetry = (tile: Locator) => tile.getByRole("button", { name: "Retry" });
export const tileMoreOptions = (tile: Locator) => tile.getByRole("button", { name: "More options" });
export const tileReusePrompt = (tile: Locator) => tile.getByRole("button", { name: "Reuse prompt" });
export const selectedMark = (tile: Locator) => tile.locator(SEL.selected);
export const selectedTiles = (page: Page) => page.locator(`${SEL.tile}:has(${SEL.selected})`);

// ---- Tile menu (More options) ---------------------------------------------------------------------------------------
// Image: Download (-> 1K Original size / 2K Upscaled), Animate, Rename, Move to trash ...; video: Download (-> 270p
// Animated GIF / 720p Original size / 1080p Upscaled; 4K disabled on Pro), Add to scene, Add to prompt, Rename ...
// Labels carry icon ligatures ("downloadDownload") but the accessible name still computes as "Download".
export const renameMenuItem = (page: Page) => page.getByRole("menuitem", { name: "Rename", exact: true });
export const downloadMenuItem = (page: Page) => page.getByRole("menuitem", { name: "Download", exact: true });
export const originalSizeItem = (page: Page) => page.getByRole("menuitem", { name: /original/i }).first();
export const upscaledItem = (page: Page) => page.locator(`${SEL.menuItem}:not([aria-disabled="true"]):not([disabled])`).filter({ hasText: /upscaled/i }).first();
export const anyMenuItem = (page: Page) => page.locator(SEL.menuItem);
// Moves to Flow's Trash at once, no confirmation (Trash then offers Restore / Delete permanently; never used).
export const moveToTrashItem = (page: Page) => page.getByRole("menuitem", { name: "Move to trash", exact: true });
// Image-only: drops the image into the composer as a chip AND turns Agent on by itself.
export const animateItem = (page: Page) => page.getByRole("menuitem", { name: "Animate", exact: true });

// ---- Collections (mapped live 2026-11-07) ---------------------------------------------------------------------------
// Left menu "Library" -> `Create collection` adds an entry to list "Collections" with a textbox "Rename item".
export const collectionEntry = (page: Page, name: string) => page.getByRole("list", { name: "Collections" }).getByRole("button", { name, exact: true });
export const toggleLibrary = (page: Page) => page.getByRole("button", { name: "Toggle library" });
export const createCollection = (page: Page) => page.getByRole("button", { name: "Create collection" });
export const renameItemBox = (page: Page) => page.getByRole("textbox", { name: "Rename item" }).first();
// The top bar's button lives in <flow-more-options-menu>; every tile also carries a hidden "More options", and
// .first() picked one of those once the collection held 20.
export const topBarMoreOptions = (page: Page) => page.locator(SEL.topBarMenu).getByRole("button", { name: "More options", exact: true }).first();
export const downloadCollectionItem = (page: Page) => page.getByRole("menuitem", { name: "Download collection" });

// ---- Left-hand menu and top bar -------------------------------------------------------------------------------------
// Each item's text holds its icon name and its label whether or not the label shows (Collapse turns the menu into a
// strip of icons), so it is matched by the label at the end of its text.
export const projectNavItem = (page: Page, item: string) =>
  page
    .getByRole("navigation", { name: "Project navigation" })
    .locator("button, a")
    .filter({ hasText: new RegExp(`${item}\\s*$`) })
    .first();
// Top bar Filter menu: tick boxes, `Clear all filters`, Sort by Newest/Oldest.
export const filterButton = (page: Page) => page.getByRole("button", { name: "Filtering and sorting options" });
export const checkedFilters = (page: Page) => overlayContainer(page).locator("input[type=checkbox]:checked");
export const clearAllFilters = (page: Page) => page.getByRole("button", { name: "Clear all filters" });
export const sortNewest = (page: Page) => overlayContainer(page).locator("label", { hasText: /^\s*Newest\s*$/ }).locator("input[type=radio]");
// Main content (progress text "NN% <prompt>" in the edit and character views) and the whole page text.
export const mainArea = (page: Page) => page.locator("main").first();
export const pageBody = (page: Page) => page.locator("body");
export const backButton = (page: Page) => page.getByRole("button", { name: "Back button to go to previous page" });

// ---- Characters -----------------------------------------------------------------------------------------------------
export const characterCard = (page: Page, name: string) => page.locator(SEL.characterTile).filter({ hasText: name }).first();
// The editor's finish button is "Done editing" OR "Done" depending on panel state.
export const doneEditing = (page: Page) => page.getByRole("button", { name: /^Done( editing)?$/ }).first();
// The portrait; its toolbar (Download image, Delete image) is opacity 0 until a real pointer moves over it.
export const characterImage = (page: Page) => page.getByRole("img", { name: "Generated character image" }).first();
export const downloadImage = (page: Page) => page.getByRole("button", { name: "Download image", exact: true });
// "Create character" moved to the top bar's + menu (2026-11-29); the Characters view lost its New character tile.
export const createCharacterItem = (page: Page) => page.getByRole("menuitem", { name: "Create character", exact: true });
export const newCharacter = (page: Page) => page.getByRole("button", { name: "New character" });
// /character: describe + Nano Banana, `Upload`, `Add from project` -> dialog `Select media` -> option -> `Add media`.
export const addFromProject = (page: Page) => page.getByRole("button", { name: "Add from project", exact: true });
export const addMediaButton = (page: Page) => page.getByRole("button", { name: "Add media", exact: true });
export const uploadButton = (page: Page) => page.getByRole("button", { name: "Upload", exact: true });
// /character/<uuid>: textbox `Character name`, `Select a voice`, `Character personality`, `Done editing`.
export const characterName = (page: Page) => page.getByRole("textbox", { name: "Character name" });
export const characterPersonality = (page: Page) => page.getByRole("textbox", { name: "Character personality" });
// Voice picker: dialog with listbox options "<Name> <description>" -> `Add to character`. "Customize performance"
// would switch it to generating a new voice, so stock voices only.
export const selectVoice = (page: Page) => page.getByRole("button", { name: "Select a voice" });
export const dialogClose = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Close" });
export const addToCharacter = (page: Page) => page.getByRole("button", { name: "Add to character", exact: true });

// ---- Edit and scene views -------------------------------------------------------------------------------------------
// Edit view /project/<id>/edit/<uuid>: no <video> element there, so the playhead is moved through this control.
export const skipToNextClip = (page: Page) => page.getByRole("button", { name: "Skip to next clip" });
// Writes an image asset titled savedFrameTitle(<video title>).
export const saveFrame = (page: Page) => page.getByRole("button", { name: "Save frame" });
// Scene view /project/<id>/scene/<uuid>: "Exporting your scene..." then ONE stitched mp4. Press nothing meanwhile.
export const downloadScene = (page: Page) => page.getByRole("button", { name: "Download scene", exact: true });

// Extend (mapped 2026-11-30 in the edit view): the timeline's `Add clip` opens a menu "Add clip" / "Extend". Extend puts
// an "Extend" block after the clip, turns the prompt box into "What happens next?", adds an `Exit extend mode` chip,
// and the Settings trigger (reading e.g. "4s") opens a popover with slider "Extend Length" (3-10 s) and the live
// credit quote (4 s on a 360p clip = 4 credits).
export const addClip = (page: Page) => page.getByRole("button", { name: "Add clip", exact: true });
export const extendItem = (page: Page) => page.getByRole("menuitem", { name: "Extend", exact: true });
export const extendPrompt = (page: Page) => page.getByRole("textbox", { name: "What happens next?" });
export const exitExtend = (page: Page) => page.getByRole("button", { name: "Exit extend mode" });
export const extendLength = (page: Page) => page.getByRole("slider", { name: "Extend Length" });
// The popover's text, "Extend Length 4 Sec".
export const EXTEND_SECONDS = /Extend Length\s*(\d+)\s*Sec/i;

// The visible Extend panel updates both the duration label and the price after the native range input changes.
export async function setExtendLength(page: Page, seconds: number): Promise<number> {
  const slider = extendLength(page);
  await slider.evaluate((el, requested) => {
    if (!(el instanceof HTMLInputElement) || el.type !== "range" || el.disabled) throw new Error("Flow's Extend length control is unavailable.");
    if (!Number.isInteger(requested) || !el.min || !el.max || requested < Number(el.min) || requested > Number(el.max)) {
      throw new Error(`Flow's Extend slider cannot select ${requested} seconds.`);
    }
    el.valueAsNumber = requested;
    if (el.valueAsNumber !== requested) throw new Error("Flow's slider cannot represent that length.");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, seconds);
  const panel = settingsPopover(page).filter({ has: slider });
  for (let attempt = 0; attempt < 12; attempt++) {
    await page.waitForTimeout(attempt === 0 ? 600 : 200);
    const text = await panel.innerText({ timeout: 2000 });
    const shown = EXTEND_SECONDS.exec(text)?.[1];
    const cost = /Generating will use\s+([\d,]+)\s+credits?\b/i.exec(text)?.[1];
    if (Number(shown) === seconds && cost && /^\d+(?:,\d{3})*$/.test(cost)) {
      const quote = Number(cost.replaceAll(",", ""));
      if (Number.isSafeInteger(quote)) return quote;
    }
  }
  throw new Error(`Could not verify Flow's ${seconds}-second Extend setting and credit quote. Nothing was generated.`);
}
// The clocks' text, "Total duration: 00:08:00" (mm:ss:ff, 24 fps).
export const TOTAL_DURATION = /Total duration:\s*(\d+):(\d+):(\d+)/;
export const CURRENT_TIME = /Current time:\s*(\d+):(\d+):(\d+)/;
// Flow saves every timeline edit with a POST to its batchexecute endpoint, slowly (still pending after 6 s, mapped
// 2026-11-30); edits made before the last save finished were lost.
export const SAVE_REQUEST = /\/data\/batchexecute/;
// The timeline's scissors: "Split clip" while the playhead is inside a clip ("Move the playhead away from the clip
// edge" and disabled on an edge).
export const splitClip = (page: Page) => page.getByRole("button", { name: "Split clip", exact: true });
// The edit view's title (the clip's name), a level-1 heading in the top bar.
export const editTitle = (page: Page) => page.getByRole("heading", { level: 1 }).first();

// Add clip (mapped 2026-11-30): the same + menu's "Add clip" opens dialog "Select media" - combobox "Select project"
// (other projects too), tabs Videos / Uploads, `Upload media`, "Search assets", listbox "Asset list", the previewed
// clip's Trim start / Trim end sliders with mm:ss:ff clocks, and `Add media`. Adding a clip to a single video turns it
// into a SCENE: "Creating scene..." over the player, then /project/<id>/scene/<uuid> titled "Untitled Scene <date>",
// whose `Download scene` gives one stitched mp4 (8.04 s + 5.77 s = 13.82 s, checked). Free: nothing is generated.
export const addClipItem = (page: Page) => page.getByRole("menuitem", { name: "Add clip", exact: true });
export const selectMediaDialog = (page: Page) => page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Select media" }) });
export const creatingScene = (page: Page) => page.getByText(/^Creating scene/);
// Inside the Select media dialog.
export const mediaTab = (dialog: Locator, name: string) => dialog.getByRole("tab", { name, exact: true });
export const mediaOption = (dialog: Locator, name: string) => dialog.getByRole("option", { name, exact: true }).first();
export const mediaSearch = (dialog: Locator) => dialog.getByRole("textbox", { name: "Search assets" });
export const mediaAdd = (dialog: Locator) => dialog.getByRole("button", { name: "Add media", exact: true });
// Edit and scene views: the player's clocks, the timeline, its clips, handles and scroller.
export const playback = (page: Page) => page.locator(SEL.playback).first();
export const sceneClips = (page: Page) => page.locator(SEL.sceneClipBox);
export const clipHandle = (clip: Locator, side: "left" | "right") => clip.locator(side === "left" ? SEL.clipLeftHandle : SEL.clipRightHandle).first();
export const trimHandles = (page: Page, side: "left" | "right") => page.locator(side === "left" ? SEL.trimLeft : SEL.trimRight);
export const timelineArea = (page: Page) => page.locator(SEL.timelineArea).first();
export const projectCards = (page: Page) => page.locator(SEL.projectCard);
export const zoomIn = (page: Page) => page.getByRole("button", { name: "Zoom in", exact: true });
export const zoomOut = (page: Page) => page.getByRole("button", { name: "Zoom out", exact: true });
// A clip's right-click menu: Copy / Paste / Save to Project / Download / Delete.
export const clipMenuDelete = (page: Page) => overlayContainer(page).getByRole("menuitem", { name: "Delete", exact: true });

// Library (left menu): list "Collections" of buttons named after each collection; `Toggle library` folds it.
export const collectionEntries = (page: Page) => page.getByRole("list", { name: "Collections" }).getByRole("button");

// ---- Home page ------------------------------------------------------------------------------------------------------
// flow.google.com: one button "New project", which opens /project/<uuid>.
export const newProject = (page: Page) => page.getByRole("button", { name: /new project/i }).first();
// On the project page the name is a text box "Editable text" (Flow's default name, e.g. "Oct 29 - 22:17").
export const projectTitle = (page: Page) => page.getByRole("textbox", { name: "Editable text" }).first();

// ---- Checks for scripts/flow-ui-check.mjs ---------------------------------------------------------------------------
// One entry per exported locator, with the state Flow must be in for it to show. `locate` may read the page to find a
// sample (a tile title, a media id), and must only ever READ: no click, hover, key press or navigation.
export type Where =
  | "project page"
  | "grid tiles"
  | "settings popover open"
  | "media picker open"
  | "video picker (trim)"
  | "tile menu open"
  | "tile download submenu"
  | "agent mode on"
  | "agent settings panel"
  | "agent session panel"
  | "account panel open"
  | "add media menu open"
  | "filter menu open"
  | "collections"
  | "collection view"
  | "characters view"
  | "character editor"
  | "voice picker"
  | "edit view"
  | "scene view"
  | "rights dialog"
  | "home page"
  | "after a failure"
  | "frames mode"
  | "ingredients attached"
  | "prompt has text"
  | "agent working"
  | "scene in grid"
  | "tile hovered"
  | "uploads in grid"
  | "extend mode"
  | "add clip menu open"
  | "select media dialog"
  | "clip menu open";

export interface Check {
  name: string;
  where: Where;
  locate: (page: Page) => Locator | Promise<Locator>;
}

// A sample to aim the parameterised locators at: the first image or video tile (a collection tile has no media id and
// no hover buttons). Short timeouts: getAttribute and innerText wait for their element, and a check must answer in
// seconds even when there is nothing to find.
const MEDIA_TILE = `${SEL.tile}:has(${SEL.imageTile}), ${SEL.tile}:has(${SEL.videoTile})`;
const firstTile = (page: Page) => page.locator(MEDIA_TILE).first();
const sampleTitle = async (page: Page) => (await firstTile(page).getAttribute(ATTR.title, { timeout: 1000 }).catch(() => null)) ?? "";
// One of our own image uploads (named fm-<job>-<label>.<ext>).
export const UPLOAD_TILE = `${SEL.tile}[${ATTR.title}^="fm-"]:has(${SEL.imageTile})`;
const sampleUpload = async (page: Page) => (await page.locator(UPLOAD_TILE).first().getAttribute(ATTR.title, { timeout: 1000 }).catch(() => null)) ?? "";
const sampleId = async (page: Page) =>
  (await page.evaluate(([tile, js]) => {
    const t = document.querySelector(tile);
    return t ? ((0, eval)(js) as (t: Element) => string | undefined)(t) : undefined;
  }, [MEDIA_TILE, TILE_ID_JS] as const).catch(() => undefined)) ?? "title:";
const sampleCollection = async (page: Page) =>
  (await page.getByRole("list", { name: "Collections" }).getByRole("button").first().innerText({ timeout: 1000 }).catch(() => "")).trim();
const sampleCharacter = async (page: Page) =>
  ((await page.locator(SEL.characterTile).first().innerText({ timeout: 1000 }).catch(() => "")).replace(ICON_LIGATURES, "").trim() || "Me");

export const CHECKS: Check[] = [
  { name: "accountDetails", where: "project page", locate: accountDetails },
  { name: "closeAccountPanel", where: "account panel open", locate: closeAccountPanel },
  { name: "creditsLink", where: "account panel open", locate: creditsLink },
  { name: "overlayBackdrops", where: "settings popover open", locate: overlayBackdrops },
  { name: "overlayContainer", where: "settings popover open", locate: overlayContainer },
  { name: "agentToggle", where: "project page", locate: agentToggle },
  { name: "agentPanel", where: "agent settings panel", locate: agentPanel },
  { name: "agentPanelClose", where: "agent session panel", locate: agentPanelClose },
  { name: "agentPanelBack", where: "agent settings panel", locate: agentPanelBack },
  { name: "agentModelRadios", where: "agent settings panel", locate: agentModelRadios },
  { name: "agentSettingsButton", where: "agent mode on", locate: agentSettingsButton },
  { name: "agentSettingsHeading", where: "agent settings panel", locate: agentSettingsHeading },
  { name: "agentConfirmRadio", where: "agent settings panel", locate: (p) => agentConfirmRadio(p, "Always") },
  { name: "agentImageDefaults", where: "agent settings panel", locate: agentImageDefaults },
  { name: "imageDefaultsHeading", where: "agent settings panel", locate: imageDefaultsHeading },
  { name: "agentPanelRadio", where: "agent settings panel", locate: (p) => agentPanelRadio(p, RADIO.variants(1)) },
  { name: "saveButton", where: "agent settings panel", locate: saveButton },
  { name: "startNewSession", where: "agent session panel", locate: startNewSession },
  { name: "closeButton", where: "agent session panel", locate: closeButton },
  { name: "stopButton", where: "agent working", locate: stopButton },
  { name: "settingsTrigger", where: "project page", locate: settingsTrigger },
  { name: "settingsProbe", where: "settings popover open", locate: settingsProbe },
  { name: "radio", where: "settings popover open", locate: (p) => radio(p, RADIO.video) },
  { name: "modelMenuButton", where: "settings popover open", locate: modelMenuButton },
  { name: "menuItems", where: "tile menu open", locate: menuItems },
  { name: "lengthSlider", where: "settings popover open", locate: lengthSlider },
  { name: "settingsPopover", where: "settings popover open", locate: settingsPopover },
  { name: "creditQuote", where: "settings popover open", locate: creditQuote },
  { name: "ingredientLength", where: "settings popover open", locate: ingredientLength },
  { name: "promptBox", where: "project page", locate: promptBox },
  { name: "clearPrompt", where: "prompt has text", locate: clearPrompt },
  { name: "startGeneration", where: "project page", locate: startGeneration },
  { name: "startFrame", where: "frames mode", locate: startFrame },
  { name: "endFrame", where: "frames mode", locate: endFrame },
  { name: "addIngredients", where: "project page", locate: addIngredients },
  { name: "ingredientChips", where: "ingredients attached", locate: ingredientChips },
  { name: "ingredientButtons", where: "ingredients attached", locate: ingredientButtons },
  { name: "addMediaMenu", where: "project page", locate: addMediaMenu },
  { name: "uploadMenuItem", where: "add media menu open", locate: uploadMenuItem },
  { name: "uploadTile", where: "uploads in grid", locate: async (p) => uploadTile(p, await sampleUpload(p), false) },
  { name: "rightsDialog", where: "rights dialog", locate: rightsDialog },
  { name: "cancelButton", where: "rights dialog", locate: (p) => cancelButton(rightsDialog(p)) },
  { name: "assetList", where: "media picker open", locate: assetList },
  { name: "pickerTab", where: "media picker open", locate: (p) => pickerTab(p, TAB.all) },
  { name: "optionByName", where: "media picker open", locate: (p) => optionByName(assetList(p), "") },
  { name: "options", where: "media picker open", locate: (p) => options(assetList(p)) },
  { name: "addToPrompt", where: "media picker open", locate: addToPrompt },
  { name: "searchAssets", where: "media picker open", locate: searchAssets },
  { name: "trimStart", where: "video picker (trim)", locate: trimStart },
  { name: "trimEnd", where: "video picker (trim)", locate: trimEnd },
  { name: "trimClocks", where: "video picker (trim)", locate: trimClocks },
  { name: "anyTile", where: "grid tiles", locate: anyTile },
  { name: "tileByTitle", where: "grid tiles", locate: async (p) => tileByTitle(p, await sampleTitle(p)) },
  { name: "tileByTitleWithMedia", where: "grid tiles", locate: async (p) => tileByTitleWithMedia(p, await sampleTitle(p)) },
  { name: "mediaTile", where: "grid tiles", locate: async (p) => mediaTile(p, await sampleId(p)) },
  { name: "firstErrorTile", where: "after a failure", locate: firstErrorTile },
  { name: "tileRetry", where: "after a failure", locate: (p) => tileRetry(firstErrorTile(p)) },
  { name: "tileMoreOptions", where: "tile hovered", locate: (p) => tileMoreOptions(firstTile(p)) },
  { name: "tileReusePrompt", where: "tile hovered", locate: (p) => tileReusePrompt(firstTile(p)) },
  { name: "selectedMark", where: "collections", locate: (p) => selectedMark(firstTile(p)) },
  { name: "selectedTiles", where: "collections", locate: selectedTiles },
  { name: "renameMenuItem", where: "tile menu open", locate: renameMenuItem },
  { name: "downloadMenuItem", where: "tile menu open", locate: downloadMenuItem },
  { name: "originalSizeItem", where: "tile download submenu", locate: originalSizeItem },
  { name: "upscaledItem", where: "tile download submenu", locate: upscaledItem },
  { name: "anyMenuItem", where: "tile menu open", locate: anyMenuItem },
  { name: "moveToTrashItem", where: "tile menu open", locate: moveToTrashItem },
  { name: "animateItem", where: "tile menu open", locate: animateItem },
  { name: "collectionEntry", where: "collections", locate: async (p) => collectionEntry(p, await sampleCollection(p)) },
  { name: "toggleLibrary", where: "collections", locate: toggleLibrary },
  { name: "createCollection", where: "collections", locate: createCollection },
  { name: "renameItemBox", where: "collections", locate: renameItemBox },
  { name: "topBarMoreOptions", where: "collection view", locate: topBarMoreOptions },
  { name: "downloadCollectionItem", where: "collection view", locate: downloadCollectionItem },
  { name: "projectNavItem", where: "project page", locate: (p) => projectNavItem(p, NAV.allMedia) },
  { name: "filterButton", where: "project page", locate: filterButton },
  { name: "checkedFilters", where: "filter menu open", locate: checkedFilters },
  { name: "clearAllFilters", where: "filter menu open", locate: clearAllFilters },
  { name: "sortNewest", where: "filter menu open", locate: sortNewest },
  { name: "mainArea", where: "project page", locate: mainArea },
  { name: "backButton", where: "edit view", locate: backButton },
  { name: "characterCard", where: "characters view", locate: async (p) => characterCard(p, await sampleCharacter(p)) },
  { name: "doneEditing", where: "character editor", locate: doneEditing },
  { name: "characterImage", where: "character editor", locate: characterImage },
  { name: "downloadImage", where: "character editor", locate: downloadImage },
  { name: "createCharacterItem", where: "add media menu open", locate: createCharacterItem },
  { name: "newCharacter", where: "characters view", locate: newCharacter },
  { name: "addFromProject", where: "character editor", locate: addFromProject },
  { name: "addMediaButton", where: "character editor", locate: addMediaButton },
  { name: "uploadButton", where: "character editor", locate: uploadButton },
  { name: "characterName", where: "character editor", locate: characterName },
  { name: "characterPersonality", where: "character editor", locate: characterPersonality },
  { name: "selectVoice", where: "character editor", locate: selectVoice },
  { name: "dialogClose", where: "voice picker", locate: dialogClose },
  { name: "addToCharacter", where: "voice picker", locate: addToCharacter },
  { name: "skipToNextClip", where: "edit view", locate: skipToNextClip },
  { name: "saveFrame", where: "edit view", locate: saveFrame },
  { name: "downloadScene", where: "scene view", locate: downloadScene },
  { name: "addClip", where: "edit view", locate: addClip },
  { name: "extendItem", where: "add clip menu open", locate: extendItem },
  { name: "extendPrompt", where: "extend mode", locate: extendPrompt },
  { name: "exitExtend", where: "extend mode", locate: exitExtend },
  { name: "extendLength", where: "extend mode", locate: extendLength },
  { name: "editTitle", where: "edit view", locate: editTitle },
  { name: "collectionEntries", where: "collections", locate: collectionEntries },
  { name: "addClipItem", where: "add clip menu open", locate: addClipItem },
  { name: "selectMediaDialog", where: "select media dialog", locate: selectMediaDialog },
  { name: "creatingScene", where: "scene view", locate: creatingScene },
  { name: "zoomIn", where: "edit view", locate: zoomIn },
  { name: "splitClip", where: "edit view", locate: splitClip },
  { name: "mediaTab", where: "select media dialog", locate: (p) => mediaTab(selectMediaDialog(p), TAB.videos) },
  { name: "mediaOption", where: "select media dialog", locate: async (p) => mediaOption(selectMediaDialog(p), await sampleTitle(p)) },
  { name: "mediaSearch", where: "select media dialog", locate: (p) => mediaSearch(selectMediaDialog(p)) },
  { name: "mediaAdd", where: "select media dialog", locate: (p) => mediaAdd(selectMediaDialog(p)) },
  { name: "playback", where: "edit view", locate: playback },
  { name: "sceneClips", where: "edit view", locate: sceneClips },
  { name: "trimHandles", where: "edit view", locate: (p) => trimHandles(p, "right") },
  { name: "clipHandle", where: "edit view", locate: (p) => clipHandle(sceneClips(p).first(), "right") },
  { name: "timelineArea", where: "edit view", locate: timelineArea },
  { name: "projectCards", where: "home page", locate: projectCards },
  { name: "pageBody", where: "project page", locate: pageBody },
  { name: "zoomOut", where: "edit view", locate: zoomOut },
  { name: "clipMenuDelete", where: "clip menu open", locate: clipMenuDelete },
  { name: "newProject", where: "home page", locate: newProject },
  { name: "projectTitle", where: "project page", locate: projectTitle },
];

// The CSS names above, checked on their own (count on the page). Tile-level ones need a project grid with media.
export const CSS_CHECKS: { name: keyof typeof SEL; where: Where }[] = [
  { name: "tile", where: "grid tiles" },
  { name: "imageTile", where: "grid tiles" },
  { name: "videoTile", where: "grid tiles" },
  { name: "sceneTile", where: "scene in grid" },
  { name: "collectionTile", where: "collections" },
  { name: "errorTile", where: "after a failure" },
  { name: "errorMessage", where: "after a failure" },
  { name: "videoReady", where: "grid tiles" },
  { name: "characterTile", where: "characters view" },
  { name: "grid", where: "project page" },
  { name: "sideMenu", where: "project page" },
  { name: "promptBoxHost", where: "project page" },
  { name: "promptBox", where: "project page" },
  { name: "chip", where: "ingredients attached" },
  { name: "agentPanel", where: "agent settings panel" },
  { name: "overlay", where: "settings popover open" },
  { name: "backdrop", where: "settings popover open" },
  { name: "settingsPopover", where: "settings popover open" },
  { name: "topBarMenu", where: "collection view" },
  { name: "selected", where: "collections" },
  { name: "menuItem", where: "tile menu open" },
  { name: "playback", where: "edit view" },
  { name: "timeline", where: "edit view" },
  { name: "trimLeft", where: "edit view" },
  { name: "trimRight", where: "edit view" },
  { name: "timeLabel", where: "edit view" },
  { name: "sceneClip", where: "edit view" },
  { name: "sceneClipBox", where: "edit view" },
  { name: "timelineArea", where: "edit view" },
  { name: "clipLeftHandle", where: "edit view" },
  { name: "clipRightHandle", where: "edit view" },
  { name: "playhead", where: "edit view" },
  { name: "projectCard", where: "home page" },
  { name: "projectLink", where: "home page" },
  { name: "projectTitleText", where: "home page" },
];
