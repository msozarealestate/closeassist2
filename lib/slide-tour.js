// Quick Slide Tour: a ~$0.01 Ken Burns photo-to-video render. No AI video model:
// inside a Vercel Sandbox, Python + Pillow renders subpixel-smooth float frames
// (affine transform, bilinear — bicubic measured ~2.5x slower per frame and risks the 120 s function limit on a 12-photo tour; bilinear at cover-fit scale stays smooth) piped into ffmpeg/libx264. Raw 1x ffmpeg zoompan is
// deliberately NOT used — its integer pixel stepping jitters visibly.
//
// Same shape as lib/video-compose.js: a pure planner (planSlideTour), a Sandbox
// runner, and a create* factory that is OFF unless the owner switches it on
// (SLIDE_TOUR_SANDBOX_LIVE=1, or AI_PROVIDERS_LIVE=1). Tests use the planner and
// a fake Sandbox; nothing here launches a real Sandbox in tests.
import fs from "fs";
import { providersLive } from "./video-studio-providers.js";
import { slateLines, readableOn } from "./video-compose.js";

export const SLIDE_FPS = 30;
export const SLIDE_MIN_PHOTOS = 3;
export const SLIDE_MAX_PHOTOS = 12;
export const SLIDE_DEFAULT_SECONDS_PER_PHOTO = 2.8;
export const SLIDE_CROSSFADE_SECONDS = 0.35;
export const SLIDE_SLATE_SECONDS = 3;
export const SLIDE_ESTIMATED_COST_USD = 0.01;
export const SLIDE_SIZES = { "16:9": { width: 1920, height: 1080 }, "9:16": { width: 1080, height: 1920 } };

const DIR = "/vercel/sandbox";
const FONT_FILE = "DejaVuSans-Bold.ttf";
let fontCache = null;
function fontBytes() {
  if (!fontCache) fontCache = fs.readFileSync(new URL("./assets/DejaVuSans-Bold.ttf", import.meta.url));
  return fontCache;
}

export class SlideTourError extends Error {
  constructor(message, code = "slide_tour_failed", status = 400) {
    super(message); this.code = code; this.status = status;
  }
}

export function slideTourLive(env = process.env) {
  return /^(1|true)$/i.test(String(env.SLIDE_TOUR_SANDBOX_LIVE || "").trim()) || providersLive(env);
}

// Alternating moves, cosine ease-in-out applied per frame in the renderer.
// zoom: scale over the cover-fit size; cx/cy: crop center as a fraction of the photo.
const MOVES = [
  { motion: "push-in", zoomFrom: 1.08, zoomTo: 1.18, cxFrom: 0.5, cxTo: 0.5, cyFrom: 0.5, cyTo: 0.5 },
  { motion: "pan-lr", zoomFrom: 1.15, zoomTo: 1.15, cxFrom: 0.46, cxTo: 0.54, cyFrom: 0.5, cyTo: 0.5 },
  { motion: "pull-out", zoomFrom: 1.18, zoomTo: 1.08, cxFrom: 0.5, cxTo: 0.5, cyFrom: 0.5, cyTo: 0.5 },
  { motion: "pan-rl", zoomFrom: 1.15, zoomTo: 1.15, cxFrom: 0.54, cxTo: 0.46, cyFrom: 0.5, cyTo: 0.5 },
];

const hex = (c, dflt) => (/^#[0-9a-fA-F]{6}$/.test(String(c || "")) ? String(c).toLowerCase() : dflt);
const round3 = (n) => Math.round(n * 1000) / 1000;

// Pure planner. photos: array of descriptors (only the count/order matters here;
// the bytes travel separately to the runner). Returns validated shot specs,
// total duration, the files to write into the Sandbox, and the render command.
export function planSlideTour({
  photos, aspectRatio = "16:9", secondsPerPhoto = SLIDE_DEFAULT_SECONDS_PER_PHOTO,
  crossfadeSeconds = SLIDE_CROSSFADE_SECONDS, includeSlate = false, branding = null, dir = DIR,
} = {}) {
  const list = Array.isArray(photos) ? photos : [];
  if (list.length < SLIDE_MIN_PHOTOS || list.length > SLIDE_MAX_PHOTOS) {
    throw new SlideTourError(`Use ${SLIDE_MIN_PHOTOS} to ${SLIDE_MAX_PHOTOS} photos for a slide tour.`, "bad_photo_count");
  }
  const size = SLIDE_SIZES[aspectRatio];
  if (!size) throw new SlideTourError("Aspect ratio must be 16:9 or 9:16.", "bad_ratio");
  const spp = Number(secondsPerPhoto);
  if (!Number.isFinite(spp) || spp < 1.5 || spp > 5) {
    throw new SlideTourError("Seconds per photo must be between 1.5 and 5.", "bad_seconds_per_photo");
  }
  const xfade = Number(crossfadeSeconds);
  if (!Number.isFinite(xfade) || xfade < 0 || xfade >= spp) {
    throw new SlideTourError("The crossfade must be shorter than the time per photo.", "bad_crossfade");
  }
  const slate = !!includeSlate;
  const b = branding || {};
  const shots = list.map((_, i) => {
    const m = MOVES[i % MOVES.length];
    return {
      index: i, file: `photo${i}.img`, motion: m.motion,
      start: round3(i * (spp - xfade)), seconds: spp,
      zoomFrom: m.zoomFrom, zoomTo: m.zoomTo,
      cxFrom: m.cxFrom, cxTo: m.cxTo, cyFrom: m.cyFrom, cyTo: m.cyTo,
      ease: "cosine",
    };
  });
  const photosSeconds = round3(list.length * spp - (list.length - 1) * xfade);
  const durationSeconds = round3(photosSeconds + (slate ? SLIDE_SLATE_SECONDS : 0));
  const plan = {
    width: size.width, height: size.height, fps: SLIDE_FPS, aspectRatio,
    photoCount: list.length, secondsPerPhoto: spp, crossfadeSeconds: xfade,
    fadeInSeconds: 0.3, fadeOutSeconds: 0.4,
    includeSlate: slate, slateSeconds: slate ? SLIDE_SLATE_SECONDS : 0,
    photosSeconds, durationSeconds,
    totalFrames: Math.round(durationSeconds * SLIDE_FPS),
    estimatedCostUsd: SLIDE_ESTIMATED_COST_USD,
    shots,
    slateSpec: slate ? {
      lines: slateLines(b),
      background: hex(b.colors && b.colors.primary, "#1f3a5f"),
      accent: hex(b.colors && b.colors.accent, "#e0703c"),
      foreground: readableOn(hex(b.colors && b.colors.primary, "#1f3a5f")) === "0x111111" ? "#111111" : "#ffffff",
      headshot: !!b.headshot, logo: !!b.logo,
    } : null,
    output: `${dir}/final.mp4`,
    // The one Sandbox command. The Python renderer pipes raw frames to ffmpeg
    // (-an: silent by design; libx264 veryfast, crf 19, faststart).
    steps: [{ cmd: "python3", args: [`${dir}/render.py`], what: "slide-tour render" }],
  };
  return plan;
}

// The Python renderer, written into the Sandbox next to plan.json. Float affine
// sampling per frame = subpixel-smooth motion (no zoompan stepping). Photos are
// cover-cropped to fill the frame (zero black bars); the crop center is clamped
// per photo so a pan never runs off the edge.
export function slideTourRenderScript() {
  return String.raw`import json, math, os, subprocess, sys
from PIL import Image, ImageDraw, ImageFont

DIR = os.path.dirname(os.path.abspath(__file__))
plan = json.load(open(os.path.join(DIR, "plan.json")))
W, H, FPS = plan["width"], plan["height"], plan["fps"]
XF = plan["crossfadeSeconds"]

photos = []
for shot in plan["shots"]:
    im = Image.open(os.path.join(DIR, shot["file"])).convert("RGB")
    photos.append(im)

def ease(u):
    return 0.5 - 0.5 * math.cos(math.pi * min(1.0, max(0.0, u)))

def frame_of(shot, t):
    # t: seconds into this shot. Float affine inverse map: output -> source.
    im = photos[shot["index"]]
    iw, ih = im.size
    u = ease(t / shot["seconds"])
    zoom = shot["zoomFrom"] + (shot["zoomTo"] - shot["zoomFrom"]) * u
    cx = shot["cxFrom"] + (shot["cxTo"] - shot["cxFrom"]) * u
    cy = shot["cyFrom"] + (shot["cyTo"] - shot["cyFrom"]) * u
    cover = max(W / iw, H / ih) * zoom
    half_w = (W / 2.0) / cover / iw
    half_h = (H / 2.0) / cover / ih
    cx = min(max(cx, half_w), 1.0 - half_w) if half_w < 0.5 else 0.5
    cy = min(max(cy, half_h), 1.0 - half_h) if half_h < 0.5 else 0.5
    a = 1.0 / cover
    return im.transform((W, H), Image.AFFINE,
                        (a, 0.0, cx * iw - (W / 2.0) * a,
                         0.0, a, cy * ih - (H / 2.0) * a),
                        resample=Image.BILINEAR)

def hexrgb(c):
    return tuple(int(c[i:i + 2], 16) for i in (1, 3, 5))

def slate_frame():
    spec = plan["slateSpec"] or {}
    bg = hexrgb(spec.get("background", "#1f3a5f"))
    fg = hexrgb(spec.get("foreground", "#ffffff"))
    accent = hexrgb(spec.get("accent", "#e0703c"))
    im = Image.new("RGB", (W, H), bg)
    d = ImageDraw.Draw(im)
    s = min(W, H)
    bar = max(4, round(s * 0.025))
    d.rectangle([0, H - bar, W, H], fill=accent)
    font_path = os.path.join(DIR, "DejaVuSans-Bold.ttf")
    def font(px):
        return ImageFont.truetype(font_path, px)
    y = round(H * 0.08)
    for name, frac in (("headshot.img", 0.3), ("logo.img", 0.12)):
        p = os.path.join(DIR, name)
        if os.path.exists(p):
            try:
                pic = Image.open(p).convert("RGB")
                th = round(s * frac)
                tw = max(1, round(pic.width * th / pic.height))
                if tw > W * 0.8:
                    tw = round(W * 0.8); th = max(1, round(pic.height * tw / pic.width))
                pic = pic.resize((tw, th), Image.LANCZOS)
                im.paste(pic, ((W - tw) // 2, y))
                y += th + round(s * 0.05)
            except Exception:
                pass
    lines = spec.get("lines", [])
    if y <= round(H * 0.08):
        total = sum(round(s * (0.1 if l.get("big") else 0.075)) for l in lines)
        y = max(round(H * 0.08), (H - total) // 2)
    for l in lines:
        px = round(s * (0.075 if l.get("big") else 0.045))
        f = font(px)
        tw = d.textlength(l["text"], font=f)
        while tw > W * 0.9 and px > 12:
            px = round(px * 0.9); f = font(px); tw = d.textlength(l["text"], font=f)
        d.text(((W - tw) / 2, y), l["text"], font=f, fill=fg)
        y += round(s * (0.1 if l.get("big") else 0.075))
    return im

slate = slate_frame() if plan["includeSlate"] else None
black = Image.new("RGB", (W, H), (0, 0, 0))
total = plan["totalFrames"]
photos_seconds = plan["photosSeconds"]

ff = subprocess.Popen(
    ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
     "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "%dx%d" % (W, H), "-r", str(FPS),
     "-i", "-", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "19",
     "-pix_fmt", "yuv420p", "-movflags", "+faststart", os.path.join(DIR, "final.mp4")],
    stdin=subprocess.PIPE)

for n in range(total):
    t = n / FPS
    if slate is not None and t >= photos_seconds:
        frame = slate
    else:
        active = [sh for sh in plan["shots"] if sh["start"] <= t < sh["start"] + sh["seconds"]]
        if not active:
            active = [plan["shots"][-1]]
            frame = frame_of(active[0], active[0]["seconds"])
        elif len(active) == 1 or XF == 0:
            sh = active[-1]
            frame = frame_of(sh, t - sh["start"])
        else:
            prev, cur = active[-2], active[-1]
            u = (t - cur["start"]) / XF
            alpha = u * u * (3.0 - 2.0 * u)  # smoothstep cross-dissolve
            frame = Image.blend(frame_of(prev, t - prev["start"]),
                                frame_of(cur, t - cur["start"]), alpha)
    fade = 1.0
    if t < plan["fadeInSeconds"]:
        fade = t / plan["fadeInSeconds"]
    remain = plan["durationSeconds"] - t
    if remain < plan["fadeOutSeconds"]:
        fade = min(fade, max(0.0, remain / plan["fadeOutSeconds"]))
    if fade < 1.0:
        frame = Image.blend(black, frame, fade)
    ff.stdin.write(frame.tobytes())

ff.stdin.close()
rc = ff.wait()
if rc != 0:
    sys.exit(rc)
print("frames", total)
`;
}

// ---- Sandbox runner (same pattern as lib/video-compose.js) -------------------
async function run(sandbox, cmd, args, what, extra = {}) {
  const r = await sandbox.runCommand({ cmd, args, ...extra });
  if (r.exitCode !== 0) {
    const err = String((await r.stderr().catch(() => "")) || "").trim().slice(-300);
    throw new SlideTourError(`${what} failed (exit ${r.exitCode})${err ? ": " + err : ""}`, "render_failed", 502);
  }
  return r;
}

const dataUrlBytes = (u) => {
  const m = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(u || ""));
  return m ? Buffer.from(m[1], "base64") : null;
};

async function openSandbox({ Sandbox, snapshotId }) {
  const sandbox = await Sandbox.create({
    persistent: false, resources: { vcpus: 2 }, timeout: 4 * 60_000,
    ...(snapshotId ? { source: { type: "snapshot", snapshotId } } : {}),
  });
  try {
    const have = await sandbox.runCommand({
      cmd: "bash",
      args: ["-c", "command -v ffmpeg >/dev/null && python3 -c 'import PIL' >/dev/null 2>&1 && echo yes || echo no"],
    });
    if (!String(await have.stdout()).includes("yes")) {
      await run(sandbox, "bash",
        ["-c", "apt-get update -qq && apt-get install -y -qq ffmpeg python3-pil"],
        "Installing ffmpeg and Pillow", { sudo: true });
    }
  } catch (err) { await sandbox.stop().catch(() => {}); throw err; }
  return sandbox;
}

// photoBytes: [Buffer] in the agent's order, matching plan.shots.
// branding: publicBranding() output (headshot/logo data URLs ride along for the slate).
export async function renderSlideTourInSandbox({ Sandbox, plan, photoBytes, branding = null, snapshotId = "" }) {
  if (!Array.isArray(photoBytes) || photoBytes.length !== plan.photoCount || photoBytes.some((b) => !b || !b.length)) {
    throw new SlideTourError("The photos did not arrive complete.", "bad_photos");
  }
  const sandbox = await openSandbox({ Sandbox, snapshotId });
  try {
    const files = [
      { path: `${DIR}/${FONT_FILE}`, content: fontBytes() },
      { path: `${DIR}/plan.json`, content: Buffer.from(JSON.stringify(plan), "utf8") },
      { path: `${DIR}/render.py`, content: Buffer.from(slideTourRenderScript(), "utf8") },
    ];
    photoBytes.forEach((b, i) => files.push({ path: `${DIR}/photo${i}.img`, content: Buffer.from(b) }));
    if (plan.includeSlate && branding) {
      const hs = dataUrlBytes(branding.headshot), lg = dataUrlBytes(branding.logo);
      if (hs) files.push({ path: `${DIR}/headshot.img`, content: hs });
      if (lg) files.push({ path: `${DIR}/logo.img`, content: lg });
    }
    await sandbox.writeFiles(files);
    for (const step of plan.steps) await run(sandbox, step.cmd, step.args, `The ${step.what} step`);
    const out = await sandbox.readFileToBuffer({ path: plan.output });
    if (!out || out.length < 1000) throw new SlideTourError("The finished file came back empty.", "render_failed", 502);
    return out;
  } finally {
    await sandbox.stop().catch(() => {});
  }
}

// The renderer object api routes use. Not live (the default) => nothing runs.
export function createSlideTourRenderer(env = process.env, { loadSandbox } = {}) {
  if (!slideTourLive(env)) {
    return {
      live: false,
      async render() {
        throw new SlideTourError(
          "Quick Slide Tour is not switched on yet. The owner must set SLIDE_TOUR_SANDBOX_LIVE=1. Nothing was rendered or charged.",
          "slide_tour_off", 503);
      },
    };
  }
  const snapshotId = String(env.COMPOSE_SNAPSHOT_ID || "").trim();
  const sandbox = async () => (loadSandbox ? await loadSandbox() : await import("@vercel/sandbox")).Sandbox;
  return {
    live: true,
    async render(inputs) { return renderSlideTourInSandbox({ Sandbox: await sandbox(), snapshotId, ...inputs }); },
  };
}
