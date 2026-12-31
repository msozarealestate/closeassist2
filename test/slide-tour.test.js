// Quick Slide Tour: pure planner, fake Sandbox + fake Blob handler tests.
// Zero network calls, zero paid renders. One optional local render (free)
// runs only when python3+Pillow and ffmpeg exist on this machine.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  planSlideTour, slideTourRenderScript, renderSlideTourInSandbox,
  createSlideTourRenderer, slideTourLive, SlideTourError,
} from "../lib/slide-tour.js";
import { createSlideTourHandler, isAllowedPhotoUrl } from "../api/slide-tour.js";
import { setBranding, normalizeBranding } from "../lib/video-branding.js";
import { makeDeps, mockReq, mockRes, ownerToken, guestToken, JPEG, PNG, GIF } from "./helpers.js";

const photos = (n) => Array.from({ length: n }, () => ({}));
const dataPhotos = (n, buf = JPEG) => Array.from({ length: n }, () => ({ data: "data:image/jpeg;base64," + buf.toString("base64") }));

describe("slide-tour planner", () => {
  test("16:9 default: 6 photos at 2.8s with 0.35s crossfades is ~15s, 1080p30, alternating moves", () => {
    const p = planSlideTour({ photos: photos(6) });
    assert.equal(p.width, 1920); assert.equal(p.height, 1080); assert.equal(p.fps, 30);
    assert.equal(p.durationSeconds, 15.05); // 6*2.8 - 5*0.35
    assert.equal(p.totalFrames, 452); // round(15.05*30) = 452 (451.5 rounds up)
    assert.deepEqual(p.shots.map((s) => s.motion),
      ["push-in", "pan-lr", "pull-out", "pan-rl", "push-in", "pan-lr"]);
    assert.ok(p.shots.every((s) => s.ease === "cosine"));
    assert.equal(p.shots[1].start, 2.45);
    assert.equal(p.estimatedCostUsd, 0.01);
    assert.equal(p.includeSlate, false); assert.equal(p.slateSpec, null);
  });
  test("9:16 is 1080x1920; 12 photos is ~30s; slate adds exactly 3s", () => {
    const p = planSlideTour({ photos: photos(12), aspectRatio: "9:16" });
    assert.equal(p.width, 1080); assert.equal(p.height, 1920);
    assert.equal(p.durationSeconds, 29.75); // 12*2.8 - 11*0.35
    const s = planSlideTour({
      photos: photos(3), includeSlate: true,
      branding: { name: "Miguel Soza", brokerage: "Keller Williams ONEChicago", phone: "(773) 954-4604", colors: { primary: "#123456", accent: "#abcdef" } },
    });
    assert.equal(s.durationSeconds, 3 * 2.8 - 2 * 0.35 + 3);
    assert.equal(s.slateSpec.background, "#123456");
    assert.deepEqual(s.slateSpec.lines.map((l) => l.text), ["Miguel Soza", "Keller Williams ONEChicago", "(773) 954-4604"]);
  });
  test("bad counts, ratio, and timing are rejected", () => {
    for (const n of [0, 2, 13]) {
      assert.throws(() => planSlideTour({ photos: photos(n) }),
        (e) => e instanceof SlideTourError && e.code === "bad_photo_count");
    }
    assert.throws(() => planSlideTour({ photos: photos(3), aspectRatio: "1:1" }), /16:9 or 9:16/);
    assert.throws(() => planSlideTour({ photos: photos(3), secondsPerPhoto: 0.5 }), /between 1.5 and 5/);
    assert.throws(() => planSlideTour({ photos: photos(3), secondsPerPhoto: 2, crossfadeSeconds: 2 }), /crossfade/);
  });
  test("renderer script: subpixel affine + silent libx264, never zoompan", () => {
    const src = slideTourRenderScript();
    assert.ok(src.includes("Image.AFFINE") && src.includes("Image.BILINEAR"));
    assert.ok(src.includes('"-an"') && src.includes('"libx264"') && src.includes('"19"'));
    assert.ok(!src.includes("zoompan"));
  });
  test("live guard: off by default, on with either switch", () => {
    assert.equal(slideTourLive({}), false);
    assert.equal(slideTourLive({ SLIDE_TOUR_SANDBOX_LIVE: "1" }), true);
    assert.equal(slideTourLive({ AI_PROVIDERS_LIVE: "1" }), true);
    assert.equal(createSlideTourRenderer({}).live, false);
  });
});

function fakeSandbox({ hasTools = true, failRender = false } = {}) {
  const log = { commands: [], files: [], stopped: 0, createOpts: null };
  const Sandbox = { create: async (o) => { log.createOpts = o; return {
    runCommand: async (c) => {
      log.commands.push(c);
      const out = (stdout, exitCode = 0) => ({ exitCode, stdout: async () => stdout, stderr: async () => (exitCode ? "boom" : "") });
      if (c.cmd === "bash" && (c.args || []).join(" ").includes("command -v ffmpeg")) return out(hasTools ? "yes\n" : "no\n");
      if (c.cmd === "python3" && failRender) return out("", 1);
      return out("");
    },
    writeFiles: async (f) => { log.files.push(...f.map((x) => x.path)); },
    readFileToBuffer: async () => Buffer.alloc(5000, 3),
    stop: async () => { log.stopped++; },
  }; } };
  return { Sandbox, log };
}

describe("slide-tour sandbox runner (fake)", () => {
  test("writes photos/plan/script/font, installs tools only when missing, always stops", async () => {
    const plan = planSlideTour({ photos: photos(3), includeSlate: true, branding: { name: "A" } });
    const { Sandbox, log } = fakeSandbox({ hasTools: false });
    const out = await renderSlideTourInSandbox({
      Sandbox, plan, photoBytes: [JPEG, JPEG, JPEG],
      branding: { headshot: "data:image/png;base64," + PNG.toString("base64"), logo: "" },
    });
    assert.equal(out.length, 5000); assert.equal(log.stopped, 1);
    assert.equal(log.createOpts.persistent, false);
    assert.ok(log.commands.some((c) => c.sudo && c.args.join(" ").includes("python3-pil")));
    for (const f of ["photo0.img", "photo2.img", "plan.json", "render.py", "DejaVuSans-Bold.ttf", "headshot.img"]) {
      assert.ok(log.files.includes("/vercel/sandbox/" + f), f);
    }
    assert.deepEqual(log.commands.filter((c) => c.cmd === "python3").length, 1);
  });
  test("a failing render throws and the sandbox still stops; incomplete photos never launch", async () => {
    const plan = planSlideTour({ photos: photos(3) });
    const { Sandbox, log } = fakeSandbox({ failRender: true });
    await assert.rejects(
      () => renderSlideTourInSandbox({ Sandbox, plan, photoBytes: [JPEG, JPEG, JPEG] }),
      (e) => e instanceof SlideTourError && e.code === "render_failed");
    assert.equal(log.stopped, 1);
    await assert.rejects(
      () => renderSlideTourInSandbox({ Sandbox, plan, photoBytes: [JPEG] }), /did not arrive complete/);
  });
});

function slideDeps(over = {}) {
  const { deps, redis, uploads } = makeDeps(over);
  deps.allowAgents = true;
  deps.fetchBytes = async () => JPEG;
  deps.renderer = {
    live: true,
    render: async ({ plan }) => { deps._plan = plan; return Buffer.alloc(6000, 4); },
  };
  deps.makeBlob = () => ({
    putAsset: async (p, bytes, type) => { uploads.push({ path: p, bytes, type }); return "https://store.public.blob.vercel-storage.com/" + p; },
  });
  return { deps, redis, uploads };
}
const call = async (deps, body, token = ownerToken()) => {
  const res = mockRes();
  await createSlideTourHandler(deps)(mockReq({ token, body }), res);
  return res;
};

describe("POST /api/slide-tour", () => {
  test("member success: returns Blob URL + plan facts, stores one MP4", async () => {
    const { deps, uploads } = slideDeps();
    const res = await call(deps, { photos: dataPhotos(6), aspectRatio: "16:9" });
    assert.equal(res.statusCode, 200);
    assert.match(res.body.url, /^https:\/\/store\.public\.blob\.vercel-storage\.com\/slide-tours\/owner\//);
    assert.equal(res.body.durationSeconds, 15.05);
    assert.deepEqual([res.body.width, res.body.height, res.body.fps, res.body.photoCount], [1920, 1080, 30, 6]);
    assert.equal(res.body.estimatedCostUsd, 0.01);
    assert.equal(uploads.length, 1); assert.equal(uploads[0].type, "video/mp4");
  });
  test("guest and bad-client/no-token callers are rejected before any render", async () => {
    const { deps } = slideDeps();
    let rendered = 0; deps.renderer.render = async () => { rendered++; return Buffer.alloc(6000); };
    const guest = await call(deps, { photos: dataPhotos(3) }, guestToken());
    assert.equal(guest.statusCode, 403); assert.equal(guest.body.code, "member_only");
    const noToken = mockRes();
    await createSlideTourHandler(deps)(mockReq({ token: null, body: { photos: dataPhotos(3) } }), noToken);
    assert.equal(noToken.statusCode, 401);
    assert.equal(rendered, 0);
  });
  test("503 fail-closed when storage is not configured or the switch is off", async () => {
    const a = slideDeps({ storageOk: false });
    const resA = await call(a.deps, { photos: dataPhotos(3) });
    assert.equal(resA.statusCode, 503); assert.equal(resA.body.code, "storage_not_configured");
    const b = slideDeps();
    b.deps.renderer = createSlideTourRenderer({});
    const resB = await call(b.deps, { photos: dataPhotos(3) });
    assert.equal(resB.statusCode, 503); assert.equal(resB.body.code, "slide_tour_off");
  });
  test("bad photo count, MIME, and non-Blob URLs are rejected (no SSRF)", async () => {
    const { deps } = slideDeps();
    assert.equal((await call(deps, { photos: dataPhotos(2) })).body.code, "bad_photo_count");
    assert.equal((await call(deps, { photos: dataPhotos(13) })).body.code, "bad_photo_count");
    const gif = await call(deps, { photos: [...dataPhotos(2), { data: "data:image/gif;base64," + GIF.toString("base64") }] });
    assert.equal(gif.statusCode, 400); assert.equal(gif.body.code, "bad_image_type");
    const evil = await call(deps, { photos: [...dataPhotos(2), { url: "https://169.254.169.254/latest/meta-data" }] });
    assert.equal(evil.statusCode, 400); assert.equal(evil.body.code, "bad_photo_url");
    assert.equal(isAllowedPhotoUrl("https://abc.public.blob.vercel-storage.com/x.jpg"), true);
    assert.equal(isAllowedPhotoUrl("http://abc.public.blob.vercel-storage.com/x.jpg"), false);
    assert.equal(isAllowedPhotoUrl("https://abc.public.blob.vercel-storage.com.evil.com/x.jpg"), false);
    const okUrl = await call(deps, { photos: [...dataPhotos(2), { url: "https://abc.public.blob.vercel-storage.com/x.jpg" }] });
    assert.equal(okUrl.statusCode, 200);
  });
  test("end slate needs a saved brand, then rides the plan", async () => {
    const { deps, redis } = slideDeps();
    const noBrand = await call(deps, { photos: dataPhotos(3), includeSlate: true });
    assert.equal(noBrand.statusCode, 400); assert.equal(noBrand.body.code, "slate_needs_brand");
    await setBranding(redis, "owner", normalizeBranding({ name: "Miguel Soza", brokerage: "Keller Williams ONEChicago" }));
    const res = await call(deps, { photos: dataPhotos(3), aspectRatio: "9:16", includeSlate: true });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.durationSeconds, 3 * 2.8 - 2 * 0.35 + 3);
    assert.equal(deps._plan.slateSpec.lines[0].text, "Miguel Soza");
  });
});

const haveLocalRender = (() => {
  try {
    execFileSync("python3", ["-c", "import PIL"], { stdio: "ignore" });
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch { return false; }
})();

test("REAL local render (free, skipped without Pillow/ffmpeg): silent 1080p30 MP4, exact duration",
  { skip: !haveLocalRender }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slide-tour-"));
    try {
      // Three real photos, mixed orientations, drawn locally.
      execFileSync("python3", ["-c", `
from PIL import Image, ImageDraw
specs = [((1600, 1200), (180, 60, 40)), ((1200, 1600), (40, 90, 180)), ((1920, 1080), (50, 160, 90))]
for i, (size, color) in enumerate(specs):
    im = Image.new("RGB", size, color)
    d = ImageDraw.Draw(im)
    d.rectangle([size[0]//4, size[1]//4, 3*size[0]//4, 3*size[1]//4], fill=(240, 240, 230))
    im.save("${dir}/photo%d.img" % i, "JPEG", quality=88)
`]);
      const plan = planSlideTour({ photos: photos(3), secondsPerPhoto: 1.5, dir });
      fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
      fs.writeFileSync(path.join(dir, "render.py"), slideTourRenderScript());
      fs.copyFileSync(new URL("../lib/assets/DejaVuSans-Bold.ttf", import.meta.url), path.join(dir, "DejaVuSans-Bold.ttf"));
      execFileSync("python3", [path.join(dir, "render.py")], { stdio: "pipe", timeout: 120_000 });
      const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries",
        "stream=codec_type,width,height,r_frame_rate:format=duration", "-of", "csv=p=0",
        path.join(dir, "final.mp4")], { encoding: "utf8" });
      assert.match(probe, /video,1920,1080,30\/1/);
      assert.ok(!probe.includes("audio"), "silent: no audio stream");
      const dur = Number(probe.trim().split("\n").pop());
      assert.ok(Math.abs(dur - plan.durationSeconds) < 0.1, `duration ${dur} vs plan ${plan.durationSeconds}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
