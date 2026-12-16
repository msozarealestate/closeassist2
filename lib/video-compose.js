// The composer: the step that turns finished Omni render(s) into the ONE file the agent
// can share. In a Vercel Sandbox it runs ffmpeg to
//   0. (full-length packs) join the 2-4 clips in order with short crossfades, normalized to one
//      size, frame rate and codec,
//   1. lay ONE continuous narration track under the whole video (replacing the model's own sound),
//   2. burn the "Virtually staged" label into EVERY frame when any photo was staged (whole video),
//   3. add the 3-second branded end slate, once, at the end.
// Held staged downloads are released only after this file exists (lib/video-http.js publicJob).
//
// Off by default: with AI_PROVIDERS_LIVE unset the composer is "not live", nothing runs, and a
// staged job keeps its download held. Tests use planCompose() (pure) and a fake Sandbox.
import fs from "fs";
import { providersLive } from "./video-studio-providers.js";
import { XFADE_SECONDS } from "./video-pack-config.js";
import { voiceoverEnabled, narrationAudioFilter } from "./elevenlabs-tts.js";

export const SLATE_SECONDS = 3;
export const FPS = 30;
const DIR = "/vercel/sandbox";
const FONT_FILE = "DejaVuSans-Bold.ttf";
let fontCache = null;
export function fontBytes() {
  if (!fontCache) fontCache = fs.readFileSync(new URL("./assets/DejaVuSans-Bold.ttf", import.meta.url));
  return fontCache;
}

export class ComposeError extends Error {
  constructor(message, code = "compose_failed") { super(message); this.code = code; }
}

// ---- pure planning ---------------------------------------------------------------
const hex = (c, dflt) => (/^#[0-9a-fA-F]{6}$/.test(String(c || "")) ? String(c).toLowerCase() : dflt);
export function readableOn(color) {
  const n = parseInt(color.slice(1), 16), r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6 ? "0x111111" : "0xffffff";
}
const ff = (c) => "0x" + c.slice(1);
const ENC_V = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(FPS)];
const ENC_A = ["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"];

// Text lines of the slate, from the branding the plan carries (no images here).
export function slateLines(b) {
  const lines = [];
  if (b.name) lines.push({ text: b.name, big: true });
  if (b.brokerage) lines.push({ text: b.brokerage });
  if (b.phone) lines.push({ text: b.phone });
  if (b.email) lines.push({ text: b.email });
  if (b.website) lines.push({ text: String(b.website).replace(/^https?:\/\//i, "") });
  return lines;
}

// info: { hasAudio, w, h }.  inputs: { narration: bool, label: string|null, slate: {branding, headshot: bool, logo: bool}|null }
// clips: optional [{ w, h, dur }] (2 or more) for a full-length pack: they are joined in order with crossfades
// (the clips' own sound is dropped; the narration, or silence, is the video's sound).
// Returns { files: [{ path, text|name }], steps: [{ cmd, args }], output, mainSeconds } where every path is absolute under `dir`.
export function planCompose({ dir = DIR, info, clips = null, narration = false, label = null, slate = null, crossfade = XFADE_SECONDS, narrationLeveling = false }) {
  // With LISTING_VIDEO_VOICEOVER_ENABLED on, narration is leveled to about
  // -16 LUFS / -1.5 dBTP and padded with silence (never sped up, never
  // cutting the video). Flag off: the exact filter chain as before.
  // The narration file keeps its .wav name; ffmpeg sniffs the content, so
  // an ElevenLabs MP3 is handled the same way as today's WAV.
  const narrationFilter = narrationLeveling ? narrationAudioFilter() : "aresample=48000,apad";
  const stitch = Array.isArray(clips) && clips.length > 1;
  const { w: W, h: H } = stitch ? clips[0] : info;
  if (!(W > 0 && H > 0)) throw new ComposeError("Could not read the clip's size.");
  const s = Math.min(W, H);
  const p = (name) => `${dir}/${name}`;
  const textFiles = [];
  const steps = [];

  let labelDraw = "";
  if (label) {
    textFiles.push({ name: "label.txt", text: label });
    const fs_ = Math.round(s / 24), pad = Math.round(s / 40);
    labelDraw = `drawtext=fontfile=${p(FONT_FILE)}:textfile=${p("label.txt")}:fontsize=${fs_}:fontcolor=white@0.95:box=1:boxcolor=black@0.6:boxborderw=${pad}:x=${pad * 2}:y=h-th-${pad * 2}`;
  }
  const mainOut = p(slate ? "main.mp4" : "final.mp4");
  let mainSeconds = null;
  if (stitch) {
    // 1) join the shots: same size, frame rate, pixel format and timebase, then a crossfade between each pair.
    const N = clips.length, X = crossfade;
    for (const c of clips) if (!(c.dur > X * 2 + 0.5)) throw new ComposeError("A clip is too short to join.");
    const norm = (i) => `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS},format=yuv420p,settb=AVTB[s${i}]`;
    let g = clips.map((_, i) => norm(i)).join(";");
    let len = clips[0].dur, cur = "s0";
    for (let i = 1; i < N; i++) {
      g += `;[${cur}][s${i}]xfade=transition=fade:duration=${X}:offset=${(Math.round((len - X) * 1000) / 1000)}[x${i}]`;
      cur = `x${i}`; len = len + clips[i].dur - X;
    }
    g += `;[${cur}]${labelDraw || "null"}[v]`;
    mainSeconds = Math.round(len * 1000) / 1000;
    const args = ["-y", "-hide_banner", "-loglevel", "error"];
    clips.forEach((_, i) => args.push("-i", p(`in${i}.mp4`)));
    if (narration) {
      args.push("-i", p("narration.wav"), "-filter_complex", `${g};[${N}:a]${narrationFilter}[a]`);
    } else {
      args.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-filter_complex", g);
    }
    args.push("-map", "[v]", "-map", narration ? "[a]" : `${N}:a`, "-shortest", ...ENC_V, ...ENC_A, "-movflags", "+faststart", mainOut);
    steps.push({ cmd: "ffmpeg", args, what: "stitch" });
  } else {
    // 1) main segment: narration/label
    let vf = `setsar=1,fps=${FPS}`;
    if (labelDraw) vf += "," + labelDraw;
    const main = ["-y", "-hide_banner", "-loglevel", "error", "-i", p("in.mp4")];
    if (narration) {
      main.push("-i", p("narration.wav"), "-filter_complex", `[0:v]${vf}[v];[1:a]${narrationFilter}[a]`, "-map", "[v]", "-map", "[a]", "-shortest");
    } else if (info.hasAudio) {
      main.push("-vf", vf, "-af", "aresample=48000");
    } else {
      main.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-vf", vf, "-map", "0:v", "-map", "1:a", "-shortest");
    }
    main.push(...ENC_V, ...ENC_A, "-movflags", "+faststart", mainOut);
    steps.push({ cmd: "ffmpeg", args: main, what: "main" });
  }

  // 2) end slate + 3) concat
  if (slate) {
    const b = slate.branding || {};
    const bg = hex(b.colors && b.colors.primary, "#1f3a5f"), accent = hex(b.colors && b.colors.accent, "#e0703c");
    const fg = readableOn(bg);
    const lines = slateLines(b);
    const ins = ["-f", "lavfi", "-i", `color=c=${ff(bg)}:s=${W}x${H}:r=${FPS}:d=${SLATE_SECONDS}`, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
    let next = 2;
    const headIdx = slate.headshot ? next++ : -1, logoIdx = slate.logo ? next++ : -1;
    if (headIdx >= 0) ins.push("-i", p("headshot.img"));
    if (logoIdx >= 0) ins.push("-i", p("logo.img"));
    const hs = slate.headshot ? Math.round(s * 0.3) : 0;
    let y = slate.headshot ? Math.round(H * 0.08) + hs + Math.round(s * 0.05) : Math.round(H * 0.5 - (lines.length * s * 0.085) / 2);
    const chain = [`[0:v]drawbox=x=0:y=${H - Math.round(s * 0.025)}:w=${W}:h=${Math.round(s * 0.025)}:color=${ff(accent)}:t=fill`];
    lines.forEach((l, i) => {
      const name = `slate${i}.txt`;
      textFiles.push({ name, text: l.text });
      const size = Math.round(s * (l.big ? 0.075 : 0.045));
      chain.push(`drawtext=fontfile=${p(FONT_FILE)}:textfile=${p(name)}:fontsize=${size}:fontcolor=${fg}:x=(w-text_w)/2:y=${y}`);
      y += Math.round(s * (l.big ? 0.1 : 0.075));
    });
    let graph = chain.join(",") + "[t0]";
    let cur = "t0";
    if (headIdx >= 0) { graph += `;[${headIdx}:v]scale=-2:${hs}[hs];[${cur}][hs]overlay=x=(W-w)/2:y=${Math.round(H * 0.08)}[t1]`; cur = "t1"; }
    if (logoIdx >= 0) { graph += `;[${logoIdx}:v]scale=-2:${Math.round(s * 0.09)}[lg];[${cur}][lg]overlay=x=${Math.round(s * 0.05)}:y=${Math.round(s * 0.05)}[t2]`; cur = "t2"; }
    graph += `;[${cur}]setsar=1,format=yuv420p[v]`;
    steps.push({ cmd: "ffmpeg", what: "slate", args: ["-y", "-hide_banner", "-loglevel", "error", ...ins, "-filter_complex", graph, "-map", "[v]", "-map", "1:a", "-t", String(SLATE_SECONDS), ...ENC_V, ...ENC_A, p("slate.mp4")] });
    steps.push({ cmd: "ffmpeg", what: "concat", args: ["-y", "-hide_banner", "-loglevel", "error", "-i", p("main.mp4"), "-i", p("slate.mp4"), "-filter_complex", "[0:v][0:a][1:v][1:a]concat=n=2:v=1:a=1[v][a]", "-map", "[v]", "-map", "[a]", ...ENC_V, ...ENC_A, "-movflags", "+faststart", p("final.mp4")] });
  }
  return { textFiles, steps, output: p("final.mp4"), mainSeconds };
}

// ffprobe csv of `stream=codec_type,width,height` plus `format=duration`.
export function parseProbe(out) {
  let w = 0, h = 0, hasAudio = false, dur = 0;
  for (const line of String(out || "").split("\n")) {
    const f = line.trim().split(",");
    if (f[0] === "video" && !w) { w = Number(f[1]) || 0; h = Number(f[2]) || 0; }
    else if (f[0] === "audio") hasAudio = true;
    else if (f.length === 1 && /^\d+(\.\d+)?$/.test(f[0])) dur = Number(f[0]);
  }
  return { w, h, hasAudio, dur };
}

// The last picture of a clip, used as the first image of the next shot so the shots flow.
export function planLastFrame({ dir = DIR } = {}) {
  return { cmd: "ffmpeg", what: "last-frame", output: `${dir}/last.jpg`, args: ["-y", "-hide_banner", "-loglevel", "error", "-sseof", "-0.4", "-i", `${dir}/in.mp4`, "-update", "1", "-frames:v", "1", "-q:v", "2", `${dir}/last.jpg`] };
}

// ---- Sandbox runner ----------------------------------------------------------------
async function run(sandbox, cmd, args, what, extra = {}) {
  const r = await sandbox.runCommand({ cmd, args, ...extra });
  if (r.exitCode !== 0) {
    const err = String((await r.stderr().catch(() => "")) || "").trim().slice(-300);
    throw new ComposeError(`${what} failed (exit ${r.exitCode})${err ? ": " + err : ""}`);
  }
  return r;
}

const dataUrlBytes = (u) => { const m = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(u || "")); return m ? Buffer.from(m[1], "base64") : null; };

const PROBE_ARGS = (file) => ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "csv=p=0", file];

async function openSandbox({ Sandbox, snapshotId }) {
  const sandbox = await Sandbox.create({
    persistent: false, resources: { vcpus: 2 }, timeout: 4 * 60_000,
    ...(snapshotId ? { source: { type: "snapshot", snapshotId } } : {}),
  });
  try {
    const have = await sandbox.runCommand({ cmd: "bash", args: ["-c", "command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null && echo yes || echo no"] });
    if (!String(await have.stdout()).includes("yes")) {
      await run(sandbox, "bash", ["-c", "apt-get update -qq && apt-get install -y -qq ffmpeg"], "Installing ffmpeg", { sudo: true });
    }
  } catch (err) { await sandbox.stop().catch(() => {}); throw err; }
  return sandbox;
}

// inputs: { video: Buffer | clips: [Buffer] (2+, a full-length pack), narration: Buffer|null, label: string|null,
//           slate: { branding (from the plan), headshot, logo (data URLs from the saved profile; used only if they match the plan's hashes) } | null }
export async function composeInSandbox({ Sandbox, env = {}, video, clips = null, narration = null, label = null, slate = null, snapshotId = "" }) {
  const many = Array.isArray(clips) && clips.length > 1;
  if (many ? clips.some((c) => !c || !c.length) : (!video || !video.length)) throw new ComposeError("There is no clip to finish.");
  const sandbox = await openSandbox({ Sandbox, snapshotId });
  try {
    const files = [{ path: `${DIR}/${FONT_FILE}`, content: fontBytes() }];
    if (many) clips.forEach((c, i) => files.push({ path: `${DIR}/in${i}.mp4`, content: Buffer.from(c) }));
    else files.push({ path: `${DIR}/in.mp4`, content: Buffer.from(video) });
    if (narration) files.push({ path: `${DIR}/narration.wav`, content: Buffer.from(narration) });
    const hs = slate && dataUrlBytes(slate.headshot), lg = slate && dataUrlBytes(slate.logo);
    if (hs) files.push({ path: `${DIR}/headshot.img`, content: hs });
    if (lg) files.push({ path: `${DIR}/logo.img`, content: lg });
    await sandbox.writeFiles(files);
    const common = { narration: !!narration, narrationLeveling: voiceoverEnabled(env), label, slate: slate ? { branding: slate.branding, headshot: !!hs, logo: !!lg } : null };
    let plan;
    if (many) {
      const infos = [];
      for (let i = 0; i < clips.length; i++) {
        const probe = await run(sandbox, "ffprobe", PROBE_ARGS(`${DIR}/in${i}.mp4`), `Reading clip ${i + 1}`);
        infos.push(parseProbe(await probe.stdout()));
      }
      plan = planCompose({ info: infos[0], clips: infos, ...common });
    } else {
      const probe = await run(sandbox, "ffprobe", PROBE_ARGS(`${DIR}/in.mp4`), "Reading the clip");
      plan = planCompose({ info: parseProbe(await probe.stdout()), ...common });
    }
    await sandbox.writeFiles(plan.textFiles.map((t) => ({ path: `${DIR}/${t.name}`, content: Buffer.from(String(t.text), "utf8") })));
    for (const step of plan.steps) await run(sandbox, step.cmd, step.args, `The ${step.what} step`);
    const out = await sandbox.readFileToBuffer({ path: plan.output });
    if (!out || out.length < 1000) throw new ComposeError("The finished file came back empty.");
    return out;
  } finally {
    await sandbox.stop().catch(() => {});
  }
}

// The last frame of a clip as a JPEG (continuity for the next shot).
export async function lastFrameInSandbox({ Sandbox, video, snapshotId = "" }) {
  if (!video || !video.length) throw new ComposeError("There is no clip to read.");
  const sandbox = await openSandbox({ Sandbox, snapshotId });
  try {
    await sandbox.writeFiles([{ path: `${DIR}/in.mp4`, content: Buffer.from(video) }]);
    const step = planLastFrame();
    await run(sandbox, step.cmd, step.args, "Reading the last frame");
    const out = await sandbox.readFileToBuffer({ path: step.output });
    if (!out || out.length < 100) throw new ComposeError("The last frame came back empty.");
    return out;
  } finally {
    await sandbox.stop().catch(() => {});
  }
}

// The composer object api routes use. Not live (the default) => nothing runs.
export function createComposer(env = process.env, { loadSandbox } = {}) {
  const off = async () => { throw new ComposeError("The finishing step is not switched on.", "compose_off"); };
  if (!providersLive(env)) return { live: false, compose: off, lastFrame: off };
  const snapshotId = String(env.COMPOSE_SNAPSHOT_ID || "").trim();
  const sandbox = async () => (loadSandbox ? await loadSandbox() : await import("@vercel/sandbox")).Sandbox;
  return {
    live: true,
    async compose(inputs) { return composeInSandbox({ Sandbox: await sandbox(), env, snapshotId, ...inputs }); },
    async lastFrame(inputs) { return lastFrameInSandbox({ Sandbox: await sandbox(), snapshotId, ...inputs }); },
  };
}
