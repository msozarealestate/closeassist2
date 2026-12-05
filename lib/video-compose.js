// The composer: the step that turns a finished Omni render into the file the agent
// can share. In a Vercel Sandbox it runs ffmpeg to
//   1. lay the AI narration under the clip (replacing the model's own sound),
//   2. burn the "Virtually staged" label into EVERY frame when any photo was staged,
//   3. add the 3-second branded end slate.
// Held staged downloads are released only after this file exists (lib/video-http.js publicJob).
//
// Off by default: with AI_PROVIDERS_LIVE unset the composer is "not live", nothing runs, and a
// staged job keeps its download held. Tests use planCompose() (pure) and a fake Sandbox.
import fs from "fs";
import { providersLive } from "./video-studio-providers.js";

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
// Returns { files: [{ path, text|name }], steps: [{ cmd, args }], output } where every path is absolute under `dir`.
export function planCompose({ dir = DIR, info, narration = false, label = null, slate = null }) {
  const { w: W, h: H } = info;
  if (!(W > 0 && H > 0)) throw new ComposeError("Could not read the clip's size.");
  const s = Math.min(W, H);
  const p = (name) => `${dir}/${name}`;
  const textFiles = [];
  const steps = [];

  // 1) main segment: narration/label
  let vf = `setsar=1,fps=${FPS}`;
  if (label) {
    textFiles.push({ name: "label.txt", text: label });
    const fs_ = Math.round(s / 24), pad = Math.round(s / 40);
    vf += `,drawtext=fontfile=${p(FONT_FILE)}:textfile=${p("label.txt")}:fontsize=${fs_}:fontcolor=white@0.95:box=1:boxcolor=black@0.6:boxborderw=${pad}:x=${pad * 2}:y=h-th-${pad * 2}`;
  }
  const main = ["-y", "-hide_banner", "-loglevel", "error", "-i", p("in.mp4")];
  if (narration) {
    main.push("-i", p("narration.wav"), "-filter_complex", `[0:v]${vf}[v];[1:a]aresample=48000,apad[a]`, "-map", "[v]", "-map", "[a]", "-shortest");
  } else if (info.hasAudio) {
    main.push("-vf", vf, "-af", "aresample=48000");
  } else {
    main.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-vf", vf, "-map", "0:v", "-map", "1:a", "-shortest");
  }
  main.push(...ENC_V, ...ENC_A, "-movflags", "+faststart", p(slate ? "main.mp4" : "final.mp4"));
  steps.push({ cmd: "ffmpeg", args: main, what: "main" });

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
  return { textFiles, steps, output: p("final.mp4") };
}

export function parseProbe(out) {
  let w = 0, h = 0, hasAudio = false;
  for (const line of String(out || "").split("\n")) {
    const [kind, a, b] = line.trim().split(",");
    if (kind === "video" && !w) { w = Number(a) || 0; h = Number(b) || 0; }
    if (kind === "audio") hasAudio = true;
  }
  return { w, h, hasAudio };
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

// inputs: { video: Buffer, narration: Buffer|null, label: string|null, branding: end-slate branding from the plan | null,
//           brandImages: { headshot, logo } (data URLs from the saved profile; used only if they match the plan's hashes) }
export async function composeInSandbox({ Sandbox, env = {}, video, narration = null, label = null, slate = null, snapshotId = "" }) {
  if (!video || !video.length) throw new ComposeError("There is no clip to finish.");
  const sandbox = await Sandbox.create({
    persistent: false, resources: { vcpus: 2 }, timeout: 4 * 60_000,
    ...(snapshotId ? { source: { type: "snapshot", snapshotId } } : {}),
  });
  try {
    const have = await sandbox.runCommand({ cmd: "bash", args: ["-c", "command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null && echo yes || echo no"] });
    if (!String(await have.stdout()).includes("yes")) {
      await run(sandbox, "bash", ["-c", "apt-get update -qq && apt-get install -y -qq ffmpeg"], "Installing ffmpeg", { sudo: true });
    }
    const files = [{ path: `${DIR}/in.mp4`, content: Buffer.from(video) }, { path: `${DIR}/${FONT_FILE}`, content: fontBytes() }];
    if (narration) files.push({ path: `${DIR}/narration.wav`, content: Buffer.from(narration) });
    const hs = slate && dataUrlBytes(slate.headshot), lg = slate && dataUrlBytes(slate.logo);
    if (hs) files.push({ path: `${DIR}/headshot.img`, content: hs });
    if (lg) files.push({ path: `${DIR}/logo.img`, content: lg });
    await sandbox.writeFiles(files);
    const probe = await run(sandbox, "ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "csv=p=0", `${DIR}/in.mp4`], "Reading the clip");
    const info = parseProbe(await probe.stdout());
    const plan = planCompose({ info, narration: !!narration, label, slate: slate ? { branding: slate.branding, headshot: !!hs, logo: !!lg } : null });
    await sandbox.writeFiles(plan.textFiles.map((t) => ({ path: `${DIR}/${t.name}`, content: Buffer.from(String(t.text), "utf8") })));
    for (const step of plan.steps) await run(sandbox, step.cmd, step.args, `The ${step.what} step`);
    const out = await sandbox.readFileToBuffer({ path: plan.output });
    if (!out || out.length < 1000) throw new ComposeError("The finished file came back empty.");
    return out;
  } finally {
    await sandbox.stop().catch(() => {});
  }
}

// The composer object api routes use. Not live (the default) => nothing runs.
export function createComposer(env = process.env, { loadSandbox } = {}) {
  if (!providersLive(env)) return { live: false, async compose() { throw new ComposeError("The finishing step is not switched on.", "compose_off"); } };
  return {
    live: true,
    async compose(inputs) {
      const { Sandbox } = loadSandbox ? await loadSandbox() : await import("@vercel/sandbox");
      return composeInSandbox({ Sandbox, env, snapshotId: String(env.COMPOSE_SNAPSHOT_ID || "").trim(), ...inputs });
    },
  };
}

