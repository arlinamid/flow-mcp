// Captions (src/captions.ts): lining corrected text up with heard words, and the drawn captions landing where
// `position` says (headless Chrome + ffmpeg, checked by pixels). whisper.cpp is only used when FLOW_MCP_WHISPER points
// at it and a model is already on disk; nothing is downloaded. No Flow, no credits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DIST, FFMPEG, hasChrome, hasFfmpeg, scratch } from "./helpers.mjs";

const s = scratch("captions");
Object.assign(process.env, { FLOW_MCP_HOME: s.home, FLOW_MCP_OUTPUT: s.out, FLOW_MCP_PORT: s.port });
const cap = await import(DIST("captions.js"));
const ffmpeg = hasFfmpeg(), chrome = hasChrome();
const dir = join(s.base, "media");
mkdirSync(dir, { recursive: true });
const ff = (...args) => execFileSync(FFMPEG, ["-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
const w = (text, start, end) => ({ text, start, end });
const near = (a, b, tol = 0.001) => Math.abs(a - b) <= tol;
const times = (words) => words.map((x) => [x.text, Number(x.start.toFixed(3)), Number(x.end.toFixed(3))]);

// ---- namesIn: names keep their capitals in lowercase captions ----

test("namesIn: a capital mid-sentence marks a name everywhere; sentence starts and \"I\" do not", () => {
  const words = [w("Sol", 0, 0.3), w("said", 0.3, 0.6), w("the", 0.6, 0.7), w("same", 0.7, 0.9), w("word.", 0.9, 1.2),
    w("Every", 1.4, 1.7), w("morning", 1.7, 2.0), w("I", 2.0, 2.1), w("heard", 2.1, 2.4), w("Juno", 2.4, 2.8), w("too.", 2.8, 3.0)];
  const names = cap.namesIn(words);
  assert.ok(names.some((n) => /juno/i.test(n)), `Juno (mid-sentence) is a name: ${JSON.stringify(names)}`);
  assert.ok(!names.some((n) => /^(every|i)$/i.test(n)), `a sentence start and "I" are not names: ${JSON.stringify(names)}`);
  assert.ok(!names.some((n) => /^sol$/i.test(n)), "Sol only ever starts a sentence, so it needs to be passed in");
  assert.ok(cap.namesIn(words, ["Sol"]).some((n) => /^sol$/i.test(n)), "a name passed in is kept");
});

// ---- alignText ----

test("alignText: words that still match keep their timing; an unchanged text is the same words", () => {
  const heard = [w("Hello", 0.1, 0.5), w("there", 0.6, 1.0)];
  assert.deepEqual(times(cap.alignText(heard, "Hello there")), [["Hello", 0.1, 0.5], ["there", 0.6, 1]]);
  assert.deepEqual(cap.alignText(heard, "   \n  "), []);
});

test("alignText: a correction that splits a run-together word shares the heard word's time", () => {
  // whisper heard "your iced" as one word, "youriced".
  const heard = [w("I'll", 0, 0.3), w("take", 0.35, 0.6), w("youriced", 0.7, 1.5), w("latte.", 1.6, 2.0)];
  const out = cap.alignText(heard, "I'll take your iced latte.");
  assert.deepEqual(out.map((x) => x.text), ["I'll", "take", "your", "iced", "latte."]);
  assert.ok(near(out[2].start, 0.7) && near(out[2].end, 1.1), JSON.stringify(times(out)));
  assert.ok(near(out[3].start, 1.1) && near(out[3].end, 1.5), JSON.stringify(times(out)));
  assert.ok(near(out[4].start, 1.6), "the next word keeps its own time");
});

test("alignText: a misheard word takes its counterpart's time, not the whole gap", () => {
  const heard = [w("the", 0, 0.2), w("clock", 0.3, 0.6), w("struck", 0.7, 1.0), w("Pym", 5.6, 6.0), w("woke.", 6.1, 6.5)];
  const out = cap.alignText(heard, "the clock struck Pim woke.");
  assert.ok(near(out[3].start, 5.6) && near(out[3].end, 6.0), JSON.stringify(times(out)));
});

test("alignText: a word the listener missed goes just before the next word, not into the pause", () => {
  // "Go. That was the 949" heard as "Go. was the 949": "That" is swallowed right before "was", 0.3 s per word.
  const heard = [w("Go.", 0, 0.3), w("was", 2.0, 2.2), w("the", 2.2, 2.4), w("949", 2.5, 3.2)];
  const out = cap.alignText(heard, "Go. That was the 949");
  const that = out[1];
  assert.equal(that.text, "That");
  assert.ok(near(that.start, 1.7) && near(that.end, 2.0), JSON.stringify(times(out)));
  assert.ok(near(out[2].start, 2.0), "the following word keeps its time");
});

test("alignText: a speaker-change dash token is not a word to borrow time from", () => {
  // whisper prints "-" between speakers as a token of its own. "50" corrected to "fifty" must take "50"'s time.
  const heard = [w("Ok", 0, 0.3), w("-", 0.5, 0.5), w("50", 0.6, 1.0), w("bucks.", 1.0, 1.4)];
  const out = cap.alignText(heard, "Ok fifty bucks.");
  assert.deepEqual(out.map((x) => x.text), ["Ok", "fifty", "bucks."]);
  assert.ok(near(out[1].start, 0.6) && near(out[1].end, 1.0), JSON.stringify(times(out)));
  assert.ok(out.every((x) => x.end - x.start > 0.01), "no zero-length caption");
});

test("alignText: an unspaced language (ja) is split by its own word breaker and re-timed", () => {
  // Heard "人口" (population) where "人工" (artificial) was said; the corrected text has no spaces at all.
  const heard = [w("今日", 0, 0.4), w("は", 0.4, 0.5), w("人口", 0.5, 1.0), w("知能", 1.0, 1.5), w("です。", 1.5, 1.8)];
  const out = cap.alignText(heard, "今日は人工知能です。", "ja");
  assert.equal(out.map((x) => x.text).join(""), "今日は人工知能です。");
  assert.deepEqual(times(out), [["今日", 0, 0.4], ["は", 0.4, 0.5], ["人工", 0.5, 1], ["知能", 1, 1.5], ["です。", 1.5, 1.8]]);
});

test("alignText: a line break in the corrected text marks a new caption", () => {
  const heard = [w("one", 0, 0.3), w("two", 0.4, 0.7), w("three", 0.8, 1.1)];
  const out = cap.alignText(heard, "one two\nthree");
  assert.deepEqual(out.map((x) => Boolean(x.br)), [false, false, true]);
});

// ---- drawing: where the caption lands ----

// A flat grey 9:16 clip with a tone, so every pixel that is not grey is caption.
const GREY = 64;
let plain;
function greyClip() {
  if (plain) return plain;
  plain = join(dir, "grey.mp4");
  ff("-f", "lavfi", "-i", `color=c=0x404040:size=360x640:rate=24:duration=4`, "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=48000:duration=4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", plain);
  return plain;
}
// Ten words, 0.35 s apart from 0.5 s: always a caption on screen from about 0.4 s to 4 s.
const WORDS = "This is a test of where the caption sits".split(" ").map((t, i) => w(t, 0.5 + i * 0.35, 0.8 + i * 0.35));

/** Rows (as fractions of the height) holding caption pixels: grey values far from the flat background. */
function captionRows(file, seconds) {
  const args = seconds === undefined ? ["-i", file] : ["-ss", String(seconds), "-i", file];
  const raw = execFileSync(FFMPEG, ["-v", "error", ...args, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 64 * 1024 * 1024 });
  const W = 360, H = 640;
  assert.equal(raw.length, W * H, "frame is 360x640");
  const rows = [];
  for (let y = 0; y < H; y++) {
    let hits = 0;
    for (let x = 0; x < W; x++) if (Math.abs(raw[y * W + x] - GREY) > 90) hits++;
    if (hits >= 3) rows.push(y / H);
  }
  return rows;
}
const middle = (rows) => (rows[0] + rows.at(-1)) / 2;

const drawing = (!ffmpeg || !chrome) && "needs Chrome and ffmpeg";

test("previewCaptions: a numeric position puts the caption's middle that far down the frame", { skip: drawing, timeout: 120_000 }, async () => {
  const { image, at } = await cap.previewCaptions(greyClip(), { style: "clean", position: 75, size: "medium", words: WORDS, language: "en" });
  assert.ok(existsSync(image));
  assert.ok(at > 0 && at < 4);
  const rows = captionRows(image);
  assert.ok(rows.length > 8, `caption pixels in ${rows.length} rows`);
  assert.ok(Math.abs(middle(rows) - 0.75) < 0.05, `caption middle at ${middle(rows).toFixed(3)} of the height`);
});

test("previewCaptions: 'bottom' on a vertical frame keeps the caption's lower edge 21% above the bottom", { skip: drawing, timeout: 120_000 }, async () => {
  const { image } = await cap.previewCaptions(greyClip(), { style: "clean", position: "bottom", size: "medium", words: WORDS, language: "en" });
  const rows = captionRows(image);
  assert.ok(rows.length > 8);
  // The text shadow reaches a little past the box, hence the tolerance.
  assert.ok(Math.abs(rows.at(-1) - 0.79) < 0.03, `lowest caption row at ${rows.at(-1).toFixed(3)}`);
});

test("burnCaptions: the burned caption sits at its position, and a split-word correction reaches the .srt", { skip: drawing, timeout: 180_000 }, async () => {
  const heard = [w("Get", 0.5, 0.8), w("youriced", 0.9, 1.6), w("latte", 1.7, 2.1), w("here", 2.2, 2.6), w("today.", 2.7, 3.3)];
  const out = join(s.out, "burned.mp4");
  const r = await cap.burnCaptions(greyClip(), { style: "clean", position: 25, size: "medium", words: heard, text: "Get your iced latte here today.", language: "en" }, out);
  assert.equal(r.output, out);
  assert.ok(existsSync(out) && existsSync(r.srt));
  assert.equal(r.words, 6);
  assert.match(r.transcript, /your iced/);
  assert.match(readFileSync(r.srt, "utf8"), /your iced/);
  const rows = captionRows(out, 2.0);
  assert.ok(rows.length > 8, `caption pixels in ${rows.length} rows at 2.0 s`);
  assert.ok(Math.abs(middle(rows) - 0.25) < 0.05, `caption middle at ${middle(rows).toFixed(3)} of the height`);
  // Before the first word (less the 0.12 s lead) the frame is clean.
  assert.equal(captionRows(out, 0.1).length, 0);
  // The sound is carried over.
  const probe = execFileSync(process.env.FLOW_MCP_FFPROBE ?? "ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", out]).toString();
  assert.match(probe, /audio/);
});

// ---- transcribe ----

test("transcribe: a file with no sound is refused in words, before any speech model is needed", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const silent = join(dir, "no-sound.mp4");
  ff("-f", "lavfi", "-i", "color=c=gray:size=160x90:rate=24:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent);
  await assert.rejects(cap.transcribe(silent, "en"), /has no sound/);
  await assert.rejects(cap.transcribe(join(dir, "tone-only.mp4"), "nonsense language"), /No video at|isn't a language code/);
});

// whisper.cpp itself: only with FLOW_MCP_WHISPER set to an existing whisper-cli AND a speech model already on disk
// (FLOW_MCP_WHISPER_MODEL, or ~/.cache/whisper-models / ~/.cache/whisper.cpp), so the test never downloads 148 MB.
// The speech comes from the computer's own voice (Windows System.Speech, macOS say, Linux espeak).
const whisper = process.env.FLOW_MCP_WHISPER;
const cachedModel = ["whisper-models", "whisper.cpp"].some((d) => ["ggml-small.en.bin", "ggml-base.en.bin", "ggml-medium.en.bin"].some((m) => existsSync(join(homedir(), ".cache", d, m))));
const haveModel = Boolean(process.env.FLOW_MCP_WHISPER_MODEL && existsSync(process.env.FLOW_MCP_WHISPER_MODEL)) || cachedModel;
const hearing = !ffmpeg ? "ffmpeg not installed" : !(whisper && existsSync(whisper)) ? "FLOW_MCP_WHISPER not set to a whisper-cli" : !haveModel ? "no English speech model on disk" : false;

function speak(text, wav) {
  if (process.platform === "win32") {
    // The words go through a file, never the command line.
    writeFileSync(wav + ".txt", text);
    const q = (p) => p.replace(/'/g, "''");
    const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${q(wav)}'); $s.Speak([IO.File]::ReadAllText('${q(wav + ".txt")}')); $s.Dispose()`;
    execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  } else if (process.platform === "darwin") {
    execFileSync("say", ["-o", wav, "--data-format=LEI16@16000", text]);
  } else {
    execFileSync("espeak", ["-w", wav, text]);
  }
  return wav;
}

test("transcribe: whisper.cpp hears spoken words with rising times", { skip: hearing, timeout: 300_000 }, async (t) => {
  let wav;
  try {
    wav = speak("The weather is lovely today, and the coffee is hot.", join(dir, "speech.wav"));
  } catch (err) {
    t.skip(`no system voice: ${err.message}`);
    return;
  }
  const heard = await cap.transcribe(wav, "en");
  assert.equal(heard.language, "en");
  assert.match(heard.text, /weather/i);
  assert.match(heard.text, /coffee/i);
  assert.ok(heard.words.length >= 6);
  for (let i = 1; i < heard.words.length; i++) assert.ok(heard.words[i].start >= heard.words[i - 1].start - 0.01);
});
