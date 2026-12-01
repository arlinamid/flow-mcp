// What flow-mcp adds to a scene's prompt before Flow sees it, and a free check of a scene before credits are spent.
// Kept apart from core.ts so the exact text sent to Flow can be shown (flow_prompt_check) without touching Chrome.
//
// Sources for the rules that are not our own measurements (2026-11-29): Google DeepMind's Gemini Omni prompt guide as
// quoted in novoads/agent-skills shared/skills/gemini-omni-flash/prompting/guide.md, Morphic's "Gemini Omni Flash 1.1"
// how-to, and flaqai/awesome-gemini-omni-flash prompts/advanced-editing-camera.md. Where they disagree with something
// measured in Flow, the measurement wins (see CLAUDE.md).

import { characterLook } from "./flow.js";
import { techniqueById } from "./techniques.js";

export interface SceneText {
  prompt: string;
  type?: "video" | "image";
  model?: string;
  duration?: number;
  technique?: string;
  on_screen_text?: boolean;
  cuts?: boolean;
  outfit?: string;
  reference_images?: string[];
  reference_previous?: boolean;
  first_frame?: string;
  last_frame?: string;
  chain_previous?: boolean;
  reference_videos?: { video: string; from?: number; to?: number; use?: "edit" | "motion" | "camera" | "blocking" | "likeness" | "style" }[];
}

const ORDINAL = ["first", "second", "third"];
// Omni reads a video ingredient as whatever it guesses unless told; each `use` becomes one explicit sentence. The
// guides agree: one job per reference, named, and say what NOT to take from it.
function videoRoles(videos: NonNullable<SceneText["reference_videos"]>): string {
  const name = (i: number) => (videos.length === 1 ? "the attached video" : `the ${ORDINAL[i]} attached video`);
  return videos
    .map((v, i) => {
      const n = name(i);
      switch (v.use) {
        case "edit":
          return ` EDIT ${n.toUpperCase()}: keep its people, faces, clothes, movements, timing, camera move, framing, setting, light and sound exactly as they are; change only what this prompt asks for.`;
        case "motion":
          return ` Copy the body movement, poses and timing of the people in ${n} exactly, performed by this scene's own characters in this scene's own setting; take nothing else from it.`;
        case "camera":
          return ` Copy the camera movement of ${n} exactly - its path, direction, speed, framing changes and timing - while filming this scene's own subject and setting; take nothing else from it.`;
        case "blocking":
          return ` ${n.charAt(0).toUpperCase() + n.slice(1)} is a rough 3D rehearsal of this shot: copy its camera path, framing, lens and speed and the positions, paths and timing of every moving shape exactly. The plain shapes are stand-ins for the people and things this prompt describes; render them, the setting and the light as described here, and never show grey blocks, mannequins or a grid.`;
        case "likeness":
          return ` The person or object in ${n} is the reference for appearance only: same face, build, clothes and details; stage everything else as this prompt describes.`;
        case "style":
          return ` Take only the visual style of ${n} (colour, texture, rendering, light mood), not its content, people or motion.`;
        default:
          return "";
      }
    })
    .join("");
}

/** The trimmed span of each video, when it can be known without opening the file. */
export function videoSpan(v: { from?: number; to?: number }): number | undefined {
  return v.to !== undefined ? v.to - (v.from ?? 0) : undefined;
}

/** The length Flow quotes for a trimmed video: whole seconds up to the trim END, not the span. Measured 2026-11-29:
 * 3.00-7.00 s quoted 7 s, 1.04-4.54 s quoted 4 s, 3.96-6.00 s quoted 6 s, 0.08-3.97 s quoted 3 s. */
export const quotedSeconds = (v: { to?: number }) => (v.to !== undefined ? Math.floor(v.to + 0.05) : undefined);

/** Speech a clip can hold: about 2.8 words a second after the first second (Omni, measured by novoads on 2026-11-08). */
export const WORDS_PER_SECOND = 2.8;
export const wordsFit = (seconds: number) => Math.floor(Math.max(0, seconds - 1) * WORDS_PER_SECOND);
export const secondsFor = (words: number) => Math.max(3, Math.ceil(1 + words / WORDS_PER_SECOND));

const QUOTED = /"([^"]{2,})"|“([^”]{2,})”/g;
/** The words inside double quotes: what the clip will say (or, with on_screen_text, show). */
export function quotedLines(prompt: string): string[] {
  return [...prompt.matchAll(QUOTED)].map((m) => (m[1] ?? m[2]).trim()).filter(Boolean);
}
// A number is said as words: "1990" is about four, "12" one or two. Close enough for pacing.
const spokenCount = (line: string) =>
  line
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w))
    .reduce((n, w) => n + (/^\d{3,}$/.test(w.replace(/\D/g, "")) ? Math.ceil(w.replace(/\D/g, "").length / 1.5) : 1), 0);
export const spokenWords = (prompt: string) => quotedLines(prompt).reduce((n, l) => n + spokenCount(l), 0);

/** How long the clip will run, when it can be known before Flow quotes it. */
export function clipSeconds(scene: SceneText): number | undefined {
  // A video ingredient sets the length (Flow shows "Length based on ingredient"), counted to the trim end.
  const ends = (scene.reference_videos ?? []).map((v) => (!v.video.startsWith("asset:") && (v.from ?? 0) >= 0.5 ? (v.to !== undefined ? Math.floor(v.to - (v.from ?? 0) + 0.05) : undefined) : quotedSeconds(v)));
  if (ends.length) return ends.every((x) => x !== undefined) ? Math.max(3, ...(ends as number[])) : undefined;
  if (scene.duration) return scene.duration;
  if (/veo/i.test(scene.model ?? "")) return 8;
  return undefined;
}

/** The exact prompt flow_generate sends to Flow for this scene. */
export function composePrompt(scene: SceneText): string {
  const video = scene.type !== "image";
  const phrase = scene.technique ? (techniqueById(scene.technique)?.phrase ?? "") : "";
  const outfit = scene.outfit;
  // A referenced character must come out identical, not merely similar, so the scene says so explicitly. The
  // wording stays medium-neutral: the same lock has to serve a flat cartoon character and a photoreal avatar.
  const cast = (scene.reference_images ?? [])
    .filter((r) => r.startsWith("asset:"))
    .map((r) => r.slice(6).trim())
    .filter((n) => characterLook(n) !== undefined || /^[\w .'-]{1,60}$/.test(n));
  // With an outfit the lock still pins face, hair and build, but the clothes come from the scene: otherwise the
  // saved look (Skye's denim shirt) fights a costume the prompt asks for.
  const lock = cast.length
    ? ` CHARACTER LOCK — ${cast.join(" and ")} must match the reference image exactly, as if copying it: same head shape and size, same face, same eyes, same hair, same skin, same build and proportions,${outfit ? "" : " same clothing items in the same colours,"} same hands, and the same rendering style and level of realism as the reference. Never redesign, ${outfit ? "" : "restyle, "}re-proportion, re-age or re-colour them${outfit ? "" : ", and never swap an item for a similar one"}.${cast
        .map((n) => (characterLook(n) ? ` ${n} is exactly: ${characterLook(n)}.` : ""))
        .join("")}${outfit ? ` WARDROBE IN THIS SCENE: ${outfit.trim().replace(/\.$/, "")}. This replaces any clothing in the reference image or the description above, and stays identical for the whole scene.` : ""}`
    : "";
  // Omni burns its own subtitles into talking clips now and then, garbled ("thyel", "voch"), even when the prompt
  // says "no captions" near the end (protein soda clip 1, 15 credits). Every video therefore opens AND closes on it,
  // unless the scene really wants words in the picture. Captions are added afterwards by flow_captions.
  const noText = video && !scene.on_screen_text;
  const textFirst = noText ? "NO SUBTITLES, NO CAPTIONS, NO TEXT OF ANY KIND ON SCREEN. " : "";
  const textLast = noText
    ? " NO TEXT ON SCREEN: never add subtitles, captions, titles, speech transcripts, words or letters anywhere in the picture, at any moment; any speech is heard only, never written."
    : "";
  // Omni builds a little multi-shot story by default when nothing says otherwise (Google's guide and Morphic both say
  // so; our own jump cuts mid-clip agree). Every flow-mcp clip is planned as one shot, so it says so, unless the scene
  // asks for cuts.
  const oneShot = video && !scene.cuts ? " ONE CONTINUOUS SHOT: no cuts, no scene changes, no new camera setups from the first frame to the last." : "";
  // Takes have opened on a stray syllable ("This.") and said a line twice (matcha v3). Google's own talking-clip
  // prompts close with "nothing else is spoken", so a clip with quoted speech does too.
  const speech =
    video && !scene.on_screen_text && quotedLines(scene.prompt).length
      ? " Only the quoted words are spoken, each line once, in order: nothing is said before the first line or after the last."
      : "";
  const roles = video ? videoRoles(scene.reference_videos ?? []) : "";
  const inherit = scene.reference_previous
    ? " Match the previous image exactly for the subject's appearance, colour palette, lighting and rendering style; this is the same scene a moment later."
    : "";
  return `${textFirst}${scene.prompt.trim().replace(/\.?$/, ".")}${phrase ? ` ${phrase}` : ""}${roles}${lock}${inherit}${oneShot}${speech}${textLast}`;
}

const SOUND = /\b(sound|sounds|audio|music|musical|song|beat|silence|silent|quiet|ambien(?:ce|t)|room tone|noise|hum|says?|said|speaks?|saying|whispers?|shouts?|voice|voiceover|narrat|dialogue|foley|footsteps|wind|rain|birds?|traffic|crowd noise|hear|heard)\b/i;
// Words that say how a shot is lit. Without any, Omni picks a flat, generic light, and takes of one scene stop matching.
const LIGHT = /\b(light|lights|lit|lighting|backlit|backlight|sun|sunlight|sunny|sunset|sunrise|dusk|dawn|twilight|golden hour|blue hour|night|moon|moonlight|lamp|lamps|lantern|neon|candle|candlelight|torch|headlights|shadow|shadows|silhouette|rim light|key light|overcast|cloudy|daylight|window light|fluorescent|glow|glowing|bright|dark|dim|haze|fog|mist|low-key|high-key|chiaroscuro)\b/i;
const NUMBER: Record<string, number> = { four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, dozen: 12 };
const PEOPLE = /\b(\d{1,2}|four|five|six|seven|eight|nine|ten|twelve|a dozen)\s+(?:[a-z-]+\s+)?(people|persons|men|women|kids|children|friends|dancers|players|characters|soldiers|students|guests|runners|workers)\b/gi;

/** Advice for one scene, before anything is spent. Each line names the problem and what to do. */
export function adviseScene(scene: SceneText): string[] {
  const out: string[] = [];
  const p = scene.prompt;
  const video = scene.type !== "image";
  if (!video) return out;
  const words = spokenWords(p);
  const seconds = clipSeconds(scene);
  if (!scene.on_screen_text && words && seconds) {
    const fits = wordsFit(seconds);
    if (words > fits) {
      out.push(`About ${words} spoken words in a ${seconds} s clip, which holds about ${fits} (2.8 a second after the first): the line gets rushed or cut off mid-word. Use duration ${secondsFor(words)} or split the line at a sentence end into two clips.`);
    } else if (seconds >= 6 && words < fits * 0.45) {
      out.push(`Only ${words} spoken words in ${seconds} s: a short line is spoken slowly or padded with extra words. ${secondsFor(words)} s fits it.`);
    }
  } else if (!scene.on_screen_text && words && !seconds) {
    out.push(`About ${words} spoken words but no duration: set duration ${secondsFor(words)} (or more) so the line fits.`);
  }
  const vids = scene.reference_videos ?? [];
  const editing = vids.some((v) => v.use === "edit");
  if (vids.length) {
    if (scene.first_frame || scene.last_frame || scene.chain_previous) out.push("A video reference needs Flow's Ingredients mode, which first/last frames switch off: the job will refuse. Drop the frames or the video.");
    if (/veo|nano/i.test(scene.model ?? "")) out.push(`Only the Omni models take a video ingredient; "${scene.model}" does not. Leave model unset or pick Omni 1.2 Flash.`);
    if (scene.duration) out.push("duration is ignored with a video reference: the trimmed part of the video sets the clip's length. Use from/to instead.");
    for (const [i, v] of vids.entries()) {
      const span = videoSpan(v);
      if (v.to !== undefined && v.from !== undefined && v.to <= v.from) out.push(`Video ${i + 1}: to (${v.to}) must come after from (${v.from}).`);
      const billed = quotedSeconds(v);
      const local = !v.video.startsWith("asset:");
      if (!local && billed !== undefined && span !== undefined && billed - span >= 1.5) {
        out.push(`Video ${i + 1}: Flow quotes by the trim END, so ${v.from}-${v.to} s of a project video is priced as ${billed} s, not ${span.toFixed(1)} s. Pass the video as a local file instead (flow_download it first): flow-mcp then cuts the part out before uploading and only the part is priced.`);
      }
      if (billed !== undefined && billed > 10) out.push(`Video ${i + 1} ends at ${v.to} s: past 10 s every second costs double, and the longest clip is 15 s.`);
      if (!v.use && !/\bvideo\b/i.test(p)) out.push(`Video ${i + 1} has no \`use\` and the prompt never says what it is for (edit it, or copy its motion, camera, likeness or style). Omni then guesses.`);
      if (v.use === "likeness" && span !== undefined && span > 3) out.push(`Video ${i + 1} is a likeness reference: a short span (3 s or less) of the person clearly in view works best.`);
    }
    if (editing && p.split(/\s+/).length > 70) out.push("An edit prompt that re-describes the whole scene gets it redrawn. Say only what changes; flow-mcp already tells it to keep everything else.");
  }
  if (vids.some((v) => v.use === "blocking") && p.split(/\s+/).length < 25) {
    out.push("A blocking rehearsal pins where things move, not what they look like. Say what each stand-in really is and describe the setting, characters, light and materials in full.");
  }
  if (vids.some((v) => v.use === "blocking") && !/\b(crane|cranes|track|tracks|tracking|arc|arcs|orbit|push|pushes|pull|pulls|dolly|pan|pans|tilt|tilts|overhead|lens)\b/i.test(p)) {
    out.push("The prompt never describes the camera move. Paste flow_blocking's camera_text into it: the rehearsal video alone leaves the move to the model's reading.");
  }
  if (vids.some((v) => v.use === "blocking") && !/\b(toward|towards|away from|facing|faces|her back|his back|their back|from behind|ahead of)\b/i.test(p)) {
    out.push("Say which way each person faces the camera at the start and at the end (e.g. 'she runs away from the camera at first; at the end the camera is ahead of her'). Without it, a measured run came back mirrored front to back.");
  }
  const BOARD = /(?:storyboard|direction)[-\w]*\.png$/i;
  const boards = (scene.reference_images ?? []).filter((r) => BOARD.test(r));
  if (boards.length) {
    if (!/storyboard|direction frame|arrows/i.test(p)) out.push("A storyboard or direction frame is attached but the prompt never mentions it: end the prompt with the prompt_clause flow_storyboard returned.");
    if (!scene.cuts && /storyboard sheet/i.test(p)) out.push("A storyboard sheet means several shots: set cuts: true, or the one-continuous-shot clause fights the panels.");
  }
  if (scene.first_frame && BOARD.test(scene.first_frame)) out.push("An annotated frame used as first_frame puts its arrows and labels in the video. Pass it in reference_images instead.");
  if (!editing && !LIGHT.test(p)) {
    out.push(vids.some((v) => v.use === "blocking")
      ? "Nothing says how the shot is lit. Paste flow_blocking's light_text (where the light falls against the camera at the start and the end) and name the source and quality."
      : "Nothing says how the shot is lit: Omni then picks a flat, generic light and takes stop matching. Name the source, its direction against the camera, its quality and the time of day ('low warm sun from frame left, long soft shadows'; 'a single desk lamp, the room dark around it').");
  }
  if (!editing && !SOUND.test(p)) {
    out.push("Nothing says what we hear. Omni fills silence with generic background music: name the sound (ambience, effects, music) or write 'no music, only natural sound'.");
  }
  if (scene.on_screen_text) {
    const lines = quotedLines(p);
    if (!lines.length) out.push("on_screen_text is on but no exact words are in quotes: Omni invents the text. Put the words to show in double quotes.");
    if (lines.some((l) => /[^\p{Script=Latin}\p{N}\p{P}\p{S}\s]/u.test(l))) out.push("On-screen text outside the Latin alphabet comes back as convincing nonsense glyphs. Add that text afterwards instead.");
  }
  let crowd = 0;
  for (const m of p.matchAll(PEOPLE)) crowd = Math.max(crowd, Number(m[1]) || NUMBER[m[1].toLowerCase().replace(/^a /, "")] || 0);
  if (crowd >= 4 || /\bcrowd\b(?! noise)/i.test(p)) {
    out.push("Four or more people who each move get merged or drift. Keep it to three people that matter; anyone else is a still background.");
  }
  if (/\b(?:never|no|without|not|isn't|is not)\s+(?:a |the |any |holding (?:a |the )?|showing (?:a |the )?)?(?:phone|smartphone|camera|tripod|microphone|mic|selfie stick|ring light)\b/i.test(p)) {
    out.push("Naming a device to rule it out puts one in the picture (a second iPhone appeared on a stand). Describe the camera instead: 'a fixed camera at her eye level, about 70 cm away'.");
  }
  if (/\b(?:clear|transparent|plastic) straw\b/i.test(p)) out.push("Liquid never visibly rises in a clear straw. Use an opaque paper straw, or have them drink from the rim.");
  if (/\bupside[- ]down\b|\bend over end\b|\bflips? (?:it|the (?:bottle|can|phone|jar|tube|box))\b/i.test(p)) {
    out.push("A product turned over loses which end is which: the cap jumps to the other end mid-turn. Keep its orientation fixed ('the lid stays at the top in every frame').");
  }
  if (/\b(?:turns?|takes?|swerves?)\s+(?:a\s+)?(?:the\s+)?(?:left|right|corner)\b|\bturns? into (?:a|the) (?:side )?(?:street|alley|road|lane)\b/i.test(p)) {
    out.push("A turn while the camera travels with the subject reads as them sliding sideways. Keep them going straight and change the place around them, named from the first second.");
  }
  const refs = scene.reference_images?.length ?? 0;
  if (refs && (scene.first_frame || scene.last_frame || scene.chain_previous)) {
    out.push("Flow's composer takes reference images OR first/last frames, not both: the references will be skipped. Use flow_continue (agent mode) to have both.");
  }
  if (refs >= 2 && !/\breference|\bimage ?\d|\bfirst image|\bsecond image|\bfrom the (?:photo|picture|still)/i.test(p)) {
    out.push("Several reference images and the prompt never says what each one is for. Give each one job ('the first image is the presenter, the second only sets the kitchen'), or the model copies backgrounds and props from all of them.");
  }
  if (/\b(?:then|next|after that)\b.*\b(?:cut to|we see|another shot)\b|\bcut to\b/i.test(p) && !scene.cuts) {
    out.push("The prompt describes a cut, but the clip is asked to be one continuous shot. Set cuts: true, or make it two scenes.");
  }
  if (scene.technique && !techniqueById(scene.technique)) out.push(`Unknown technique "${scene.technique}" (flow_techniques lists them).`);
  return out;
}

/** What flow_edit adds: Omni re-renders whatever an edit prompt describes, so it is told to leave the rest alone. */
export function composeEditPrompt(change: string): string {
  const c = change.trim().replace(/\.?$/, ".");
  if (/\bkeep everything else\b|\beverything else (?:stays|the same|unchanged)\b/i.test(c)) return c;
  return `${c} Change only that. Keep everything else exactly the same: the people, their faces, clothes and movements, the setting, the camera and its movement, the timing and the sound.`;
}

const CHANGE_VERB = /\b(change|add|remove|replace|make|turn|swap|delete|move|recolou?r|put)\b/gi;
export function adviseEdit(change: string): string[] {
  const out: string[] = [];
  if ((change.match(CHANGE_VERB) ?? []).length >= 2) {
    out.push("This asks for more than one change. Edits keep the scene steady when each asks for one thing: split it into separate flow_edit calls, one after another.");
  }
  if (change.split(/\s+/).length > 60) {
    out.push("A long edit prompt re-describes the scene, and whatever is described may be redrawn. Say only what changes.");
  }
  return out;
}

// flow_extend: the new part carries on the clip, so it must not cut, restyle or re-stage. Same no-text rule as every
// video prompt (Omni burned garbled captions into a talking clip once).
export function composeExtendPrompt(next: string): string {
  const n = next.trim().replace(/\.?$/, ".");
  return (
    `${n} This continues the clip directly from its last frame: same people, faces, clothes, setting, light, colour and ` +
    `style, the camera keeps moving the way it already moves, ONE CONTINUOUS SHOT with no cut. ` +
    `NO TEXT ON SCREEN: never add subtitles, captions, titles or words anywhere in the picture.`
  );
}

// Free check of a flow_extend prompt. The rules come from what went wrong on continuations (CLAUDE.md): a prompt that
// re-describes the scene gets the scene redrawn; a camera that changes direction at the join reads as a skip
// (Three Tiers, five takes); state that is already true has to be written down (the lantern glowed a panel early);
// a continuous activity with no end loops aimlessly; an extension asked to "cut to" something stops being one shot.
const CAMERA_WORDS = /\b(camera|dolly|track(?:s|ing)?|pan(?:s|ning)?|tilt(?:s|ing)?|crane[sd]?|push(?:es)? in|pull(?:s)? (?:back|out)|zoom|orbit|arc(?:s)?|handheld|hand-held|static|locked[- ]off|follows?|leads?|drifts?|steadicam|gimbal)\b/i;
const CUT_WORDS = /\b(cut to|cuts to|new shot|next shot|another angle|close-?up of|scene changes?|meanwhile|later,|then we see|smash cut|jump cut)\b/i;
const SETTING_WORDS = /\b(a (?:wide|narrow|stone|wooden|busy|quiet|small|large) [a-z]+ (?:street|room|promenade|beach|kitchen|forest|city|road)|in a [a-z]+ (?:room|kitchen|studio|street|park)|photoreal|cinematic|shot on|35 ?mm film|lens)\b/i;
const ACTION_END = /\b(until|then|and stops|comes to a stop|finally|ends? (?:on|with)|lands?|sits? down|stands? up|turns? to (?:the )?camera|reaches|picks up|puts down|opens|closes|smiles|looks up|walks? (?:out|away|off))\b/i;

export function adviseExtend(next: string, seconds: number, review?: { camera_at_continue?: string; words?: unknown }): string[] {
  const out: string[] = [];
  const p = next.trim();
  const n = p.split(/\s+/).filter(Boolean).length;
  if (n > 70 || SETTING_WORDS.test(p))
    out.push("Write only what happens NEXT. Re-describing the setting, the look or the people asks the model to draw the scene again, and the new part drifts from the clip: the clip itself carries all of that.");
  if (CUT_WORDS.test(p)) out.push("An extension is the same shot carrying on. \"Cut to\", a new angle or \"later\" breaks the join: generate a new clip for a new shot (flow_generate, first_frame = this clip).");
  if (!CAMERA_WORDS.test(p))
    out.push(`Say how the camera keeps moving, the SAME way it moves at the cut${review?.camera_at_continue && !/still|mostly people/.test(review.camera_at_continue) ? ` (flow_clip_review: "${review.camera_at_continue}")` : ""}, e.g. "the camera keeps tracking backwards at her pace". A camera that changes direction at the join reads as a skip.`);
  if (!ACTION_END.test(p)) out.push("Give the new part ONE action with an end (\"slows to a walk and stops at the railing\"), not an open activity (\"keeps running\"): with nothing to finish, the model loops or fidgets.");
  if (!SOUND.test(p)) out.push("Name the sound that carries on (footsteps, room tone, the same music) - otherwise Omni may bring in different sound at the join.");
  const words = spokenWords(p);
  const fit = wordsFit(seconds);
  if (words > fit) out.push(`${words} spoken words in ${seconds} s: about ${fit} fit. Shorten the line or extend by ${secondsFor(words)} s.`);
  if (words && !/\b(has just said|just said|already said|after (?:saying|she says|he says))\b/i.test(p))
    out.push("If someone was speaking at the cut, say what they have just said and that the new line follows it, so the line is not started over or repeated.");
  if (!/\b(already|still|by now|is (?:lit|open|closed|on|off|empty|full))\b/i.test(p))
    out.push("State what is already true at the cut frame (\"the lantern is already lit\", \"her jacket is still zipped\") so nothing resets in the new part.");
  return out;
}
