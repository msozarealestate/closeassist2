// Cheap 360p listing-video previews (LISTING_VIDEO_PREVIEWS_ENABLED).
// Fakes only: fake Omni provider, fake composer, in-memory Redis + Blob.
// NO network, NO paid calls, no paid render.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { createVideoHandler } from "../api/video.js";
import { createVideoJobHandler } from "../api/video-job.js";
import { createVideoPreviewHandler } from "../api/video-preview.js";
import { createKitBundleHandler } from "../api/kit-bundle.js";
import { validateVideoRequest } from "../lib/video-validate.js";
import { pricingSummary, VIDEO_PRICES, previewCredits, videoCredits } from "../lib/video-pricing.js";
import {
  previewsEnabled, previewEstimateCents, previewQuote, publicPreview,
} from "../lib/video-preview.js";
import { creditTopup, getBalanceTenths } from "../lib/billing-store.js";
import { packById } from "../lib/billing-config.js";
import { loadJob, saveJob } from "../lib/video-store.js";
import { chicagoDay } from "../lib/video-guard.js";
import { splitPhotos } from "../lib/video-pack-config.js";
import { normalizeListing } from "../lib/listing-facts.js";
import { SAMPLE_LISTING, templateKit } from "../lib/launch-kit.js";
import { makeDeps, mockReq, mockRes, validBody, guestToken, ownerToken, JPEG, SECRET } from "./helpers.js";
import { presentDeps, call } from "./present-helpers.js";

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = () => { throw new Error("NETWORK CALL IN TEST"); }; });
after(() => { globalThis.fetch = realFetch; });

const NOW = 1_796_400_000_000;
const KV = {
  KV_REST_API_URL: "https://redis.example", KV_REST_API_TOKEN: "t",
  AI_PROVIDERS_LIVE: "1", GEMINI_API_KEY: "g", VIDEO_DAILY_SPEND_CAP_USD: "50",
  LISTING_VIDEO_PREVIEWS_ENABLED: "1",
};
const jpegN = (n) => Buffer.concat([JPEG, Buffer.from([n, n + 1, n + 2])]);
const photos = (n) => Array.from({ length: n }, (_, i) => ({ data: jpegN(i + 1).toString("base64") }));
const bal = (redis) => getBalanceTenths(redis, "guest");
const spent = async (redis) => Number((await redis.get(`lv:spend:${chicagoDay(NOW)}`)) || 0);

function world({ env = {}, getImpl, startImpl, composeImpl, composerLive = true } = {}) {
  const made = makeDeps({ env: { ...KV, ...env } });
  made.deps.allowAgents = true;
  const store = new Map(), calls = { start: [], compose: [], lastFrame: [] };
  let sn = 0;
  made.deps.makeProvider = () => ({
    startJob: async (p) => { calls.start.push(p); const r = startImpl && startImpl(p, calls.start.length); return r || { id: `interactions/clip${++sn}`, status: "running" }; },
    getJob: async (id) => (getImpl ? getImpl(id) : { id, status: "succeeded", videoBytes: Buffer.from("MP4:" + id) }),
    download: async () => Buffer.from("dl"),
  });
  const put = async (p, b) => { const u = `https://blob.example/${p}`; store.set(u, b); made.uploads.push({ path: p, bytes: b }); return u; };
  made.deps.makeBlob = () => ({ putVideo: put, putAsset: put });
  made.deps.fetchBytes = async (u) => { if (!store.has(u)) throw new Error("404 " + u); return store.get(u); };
  made.deps.composer = {
    live: composerLive,
    compose: async (inp) => { calls.compose.push(inp); return composeImpl ? composeImpl(inp, calls.compose.length) : Buffer.alloc(4096, 9); },
    lastFrame: async (inp) => { calls.lastFrame.push(inp); return Buffer.alloc(500, 5); },
  };
  return { ...made, store, calls };
}
const preview = async (w, body, token = guestToken()) => {
  const res = mockRes();
  await createVideoPreviewHandler(w.deps)(mockReq({ body: { action: "preview", ...body }, token }), res);
  return res;
};
const previewAction = async (w, body, token = guestToken()) => {
  const res = mockRes();
  await createVideoPreviewHandler(w.deps)(mockReq({ body, token }), res);
  return res;
};
const poll = async (w, id, token = guestToken()) => {
  const res = mockRes();
  await createVideoJobHandler(w.deps)(mockReq({ method: "GET", query: { id }, token }), res);
  return res;
};
async function pollUntil(w, id, token = guestToken(), max = 20) {
  let last;
  for (let i = 0; i < max; i++) {
    last = await poll(w, id, token);
    assert.equal(last.statusCode, 200, JSON.stringify(last.body));
    if (last.body.status !== "running") return last.body;
  }
  throw new Error("still running: " + JSON.stringify(last.body));
}
const fund = (w) => creditTopup(w.redis, "guest", packById("p150"), "seed", NOW);

describe("flag off: nothing changes", () => {
  test("endpoint answers 404 unset / 0 / false, provider never called", async () => {
    for (const v of [undefined, "0", "false", "yes", "on"]) {
      const env = { LISTING_VIDEO_PREVIEWS_ENABLED: v };
      const w = world({ env });
      const r = await preview(w, validBody());
      assert.equal(r.statusCode, 404, String(v));
      assert.equal(w.calls.start.length, 0);
      assert.equal(previewsEnabled({ LISTING_VIDEO_PREVIEWS_ENABLED: v }), false);
    }
    assert.equal(previewsEnabled({ LISTING_VIDEO_PREVIEWS_ENABLED: "1" }), true);
    assert.equal(previewsEnabled({ LISTING_VIDEO_PREVIEWS_ENABLED: " true " }), true);
  });
  test("options pricing has no preview prices while off, and does while on", () => {
    assert.equal(pricingSummary({}).preview, undefined);
    assert.equal(pricingSummary({ LISTING_VIDEO_PREVIEWS_ENABLED: "0" }).preview, undefined);
    const on = pricingSummary({ LISTING_VIDEO_PREVIEWS_ENABLED: "1" });
    assert.deepEqual(on.preview, {
      short: { 4: 1, 5: 1.5, 6: 1.5, 8: 2, 10: 2.5, 15: 3.5 },
      long: { 30: 7, 45: 10.5, 60: 14 },
    });
    // Existing prices untouched.
    assert.deepEqual(VIDEO_PRICES.video, { 4: 3, 5: 3.5, 6: 4, 8: 5.5, 10: 7, 15: 10.5, 30: 22, 45: 32, 60: 42 });
  });
  test("proposed preview prices are about a third of the final at every length", () => {
    for (const d of [4, 5, 6, 8, 10, 15, 30, 45, 60]) {
      const q = previewQuote(d);
      assert.ok(q.preview_credits < q.final_credits, String(d));
      assert.ok(q.preview_credits / q.final_credits > 0.25 && q.preview_credits / q.final_credits < 0.45, `${d}: ${q.preview_credits}/${q.final_credits}`);
      assert.equal(q.total_if_approved, Math.round((q.preview_credits + q.final_credits) * 10) / 10);
    }
    assert.equal(previewCredits(15), 3.5); assert.equal(previewCredits(8), 2);
  });
});

describe("preview start (360p, same request)", () => {
  test("sends 360p with the same photos, direction, length, shape and motions; honest prefix kept", async () => {
    const w = world(); await fund(w);
    const body = validBody({ duration: 15, aspect_ratio: "9:16", images: photos(3), motions: ["push_in", "auto", "pan"] });
    delete body.resolution;
    const r = await preview(w, body);
    assert.equal(r.statusCode, 202, JSON.stringify(r.body));
    assert.equal(r.body.kind, "preview"); assert.equal(r.body.resolution, "360p");
    assert.equal(r.body.video_url, null); assert.equal(r.body.download_blocked, "preview_not_deliverable");
    assert.equal(r.body.credits, 3.5); assert.equal(r.body.final_credits, 10.5);
    const s = w.calls.start[0];
    assert.equal(s.resolution, "360p"); assert.equal(s.duration, 15); assert.equal(s.ratio, "9:16");
    assert.deepEqual(s.images.map((i) => i.bytes.toString()), [jpegN(1).toString(), jpegN(2).toString(), jpegN(3).toString()]);
    assert.match(s.prompt, /HONEST LISTING RULES/);
    assert.match(s.prompt, /Slow push-in across the kitchen island/);
    // Inputs stored server-side for render_final.
    const job = await loadJob(w.redis, r.body.job_id);
    assert.equal(job.kind, "preview"); assert.equal(job.videoUrl, undefined);
    assert.equal(job.preview_inputs.photos.length, 3);
    assert.equal(job.preview_inputs.prompt, body.prompt);
    assert.deepEqual(job.preview_inputs.motions, ["push_in", "auto", "pan"]);
    const done = await pollUntil(w, r.body.job_id);
    assert.equal(done.status, "succeeded");
    assert.match(done.preview_url, /-preview\.mp4$/);
    assert.equal(done.video_url, null);
  });
  test("a normal final still sends 720p, and validation still rejects a client-sent non-720p", async () => {
    const w = world(); await fund(w);
    const res = mockRes();
    await createVideoHandler(w.deps)(mockReq({ body: validBody({ duration: 8 }), token: guestToken() }), res);
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(w.calls.start[0].resolution, "720p");
    assert.throws(() => validateVideoRequest(validBody({ resolution: "360p" })), /720p only/);
    const bad = await preview(w, validBody({ resolution: "360p" }));
    assert.equal(bad.statusCode, 400); assert.equal(bad.body.code, "bad_resolution");
  });
  test("previews without the required acknowledgements are rejected, same as finals", async () => {
    const w = world(); await fund(w);
    for (const [ack, code] of [
      [{ ai_disclosure: true }, "ack_property"],
      [{ no_property_changes: true }, "ack_disclosure"],
      [{}, "ack_property"],
    ]) {
      const r = await preview(w, validBody({ acknowledgements: ack }));
      assert.equal(r.statusCode, 400); assert.equal(r.body.code, code);
    }
    const people = await preview(w, validBody({ has_people: true }));
    assert.equal(people.statusCode, 400); assert.equal(people.body.code, "ack_consent");
    assert.equal(w.calls.start.length, 0);
  });
});

describe("spend guard and credits", () => {
  test("360p estimate rounds up to whole cents", () => {
    assert.equal(previewEstimateCents(8), 19);   // 8 x $0.023 = $0.184 -> 19c
    assert.equal(previewEstimateCents(15), 35);  // $0.345 -> 35c
    assert.equal(previewEstimateCents(4), 10);   // $0.092 -> 10c
    assert.equal(previewEstimateCents(30), 72);  // 2 shots x (35c + 1c stitch)
    assert.equal(previewEstimateCents(60), 144);
  });
  test("reserved at the 360p rate, charged once, both released/refunded on failure", async () => {
    const w = world({ getImpl: (id) => ({ id, status: "failed", error: "nope" }) });
    await fund(w); const before = await bal(w.redis);
    const r = await preview(w, validBody({ duration: 8 }));
    assert.equal(r.statusCode, 202);
    assert.equal(await spent(w.redis), 19);
    assert.equal(before - (await bal(w.redis)), 20); // 2 credits
    const done = await pollUntil(w, r.body.job_id);
    assert.equal(done.status, "failed");
    assert.equal(await spent(w.redis), 0);
    assert.equal(await bal(w.redis), before); // refunded once
    assert.match(done.error, /preview credits were refunded/);
    // Polling again does not refund twice.
    await poll(w, r.body.job_id);
    assert.equal(await bal(w.redis), before);
  });
  test("a preview that would pass the daily cap is refused and not charged", async () => {
    const w = world({ env: { VIDEO_DAILY_SPEND_CAP_USD: "0.10" } });
    await fund(w); const before = await bal(w.redis);
    const r = await preview(w, validBody({ duration: 15 }));
    assert.equal(r.statusCode, 402); assert.equal(r.body.code, "daily_cap");
    assert.equal(await bal(w.redis), before);
    assert.equal(w.calls.start.length, 0);
  });
  test("owner is exempt and stubs charge nothing", async () => {
    const w = world();
    const own = await preview(w, validBody({ duration: 8 }), ownerToken());
    assert.equal(own.statusCode, 202); assert.equal(own.body.credits_charged, 0);
    const stub = world({ env: { AI_PROVIDERS_LIVE: "0" } });
    await fund(stub); const before = await bal(stub.redis);
    const r = await preview(stub, validBody({ duration: 8 }));
    assert.equal(r.statusCode, 202); assert.equal(r.body.credits_charged, 0);
    assert.equal(await bal(stub.redis), before);
  });
  test("not enough credits: 402, nothing rendered or reserved", async () => {
    const w = world();
    const r = await preview(w, validBody({ duration: 15 }));
    assert.equal(r.statusCode, 402); assert.equal(r.body.code, "insufficient_credits");
    assert.equal(w.calls.start.length, 0); assert.equal(await spent(w.redis), 0);
  });
});

describe("render_final", () => {
  async function approvedPreview(w, over = {}) {
    const body = validBody({ duration: 8, images: photos(2), ...over });
    delete body.resolution;
    const r = await preview(w, body);
    assert.equal(r.statusCode, 202, JSON.stringify(r.body));
    const done = await pollUntil(w, r.body.job_id);
    assert.equal(done.status, "succeeded");
    return { id: r.body.job_id, body };
  }
  test("uses the stored inputs at 720p, charges the final once, second call is the same job", async () => {
    const w = world(); await fund(w); const before = await bal(w.redis);
    const { id } = await approvedPreview(w);
    assert.equal(before - (await bal(w.redis)), 20); // preview 2cr
    const startsBefore = w.calls.start.length;
    // Browser sends different photos/prompt: ignored, stored inputs win.
    const fin = await previewAction(w, {
      action: "render_final", preview_job_id: id,
      prompt: "TOTALLY DIFFERENT", images: photos(1),
    });
    assert.equal(fin.statusCode, 202, JSON.stringify(fin.body));
    assert.equal(fin.body.resolution, "720p"); assert.equal(fin.body.credits, 5.5);
    assert.equal(fin.body.preview_job_id, id);
    assert.equal(fin.body.total_credits, 7.5); // 2 preview + 5.5 final
    const s = w.calls.start[startsBefore];
    assert.equal(s.resolution, "720p"); assert.equal(s.duration, 8);
    assert.deepEqual(s.images.map((i) => i.bytes.toString()), [jpegN(1).toString(), jpegN(2).toString()]);
    assert.match(s.prompt, /Slow push-in across the kitchen island/);
    assert.doesNotMatch(s.prompt, /TOTALLY DIFFERENT/);
    assert.equal(before - (await bal(w.redis)), 75);
    const again = await previewAction(w, { action: "render_final", preview_job_id: id });
    assert.equal(again.statusCode, 202);
    assert.equal(again.body.job_id, fin.body.job_id);
    assert.equal(w.calls.start.length, startsBefore + 1); // no second render
    assert.equal(before - (await bal(w.redis)), 75);      // no second charge
    const done = await pollUntil(w, fin.body.job_id);
    assert.equal(done.status, "succeeded"); assert.match(done.video_url, /\.mp4$/);
  });
  test("refuses another account's preview, an unknown preview, and unfinished/failed previews", async () => {
    const w = world(); await fund(w);
    const { id } = await approvedPreview(w);
    assert.equal((await previewAction(w, { action: "render_final", preview_job_id: id }, ownerToken())).statusCode, 404);
    assert.equal((await previewAction(w, { action: "render_final", preview_job_id: "job-0000-9999" })).statusCode, 404);
    const running = world({ getImpl: (x) => ({ id: x, status: "running" }) });
    await fund(running);
    const r = await preview(running, validBody({ duration: 8 }));
    const early = await previewAction(running, { action: "render_final", preview_job_id: r.body.job_id });
    assert.equal(early.statusCode, 409); assert.equal(early.body.code, "preview_not_ready");
    const failing = world({ getImpl: (x) => ({ id: x, status: "failed", error: "no" }) });
    await fund(failing);
    const f = await preview(failing, validBody({ duration: 8 }));
    await pollUntil(failing, f.body.job_id);
    assert.equal((await previewAction(failing, { action: "render_final", preview_job_id: f.body.job_id })).statusCode, 409);
  });
  test("re-checks the stored acknowledgements", async () => {
    const w = world(); await fund(w);
    const { id } = await approvedPreview(w);
    const job = await loadJob(w.redis, id);
    job.preview_inputs.acknowledgements.ai_disclosure = false;
    await saveJob(w.redis, job, 3600);
    const r = await previewAction(w, { action: "render_final", preview_job_id: id });
    assert.equal(r.statusCode, 400); assert.equal(r.body.code, "ack_missing");
  });
});

describe("full-length previews (30/45/60)", () => {
  test("30s: same photo split and chain as the final, every shot 360p, plain stitch", async () => {
    const w = world(); await fund(w);
    const body = validBody({ duration: 30, images: photos(4) });
    delete body.resolution;
    const r = await preview(w, body);
    assert.equal(r.statusCode, 202, JSON.stringify(r.body));
    assert.equal(r.body.credits, 7); assert.equal(r.body.final_credits, 22);
    assert.deepEqual(r.body.progress, { shots_total: 2, shots_done: 0, stage: "shots", main_seconds: 29.6 });
    assert.equal(await spent(w.redis), 72);
    const done = await pollUntil(w, r.body.job_id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.stitched, true);
    assert.match(done.preview_url, /-preview\.mp4$/);
    assert.equal(done.video_url, null);
    assert.equal(w.calls.start.length, 2);
    assert.ok(w.calls.start.every((s) => s.resolution === "360p" && s.duration === 15));
    // Same split as splitPhotos(4, 2): shot 1 = photos 1-2, shot 2 = frame + photos 3-4.
    assert.deepEqual(splitPhotos(4, 2), [[0, 1], [2, 3]]);
    assert.deepEqual(w.calls.start[0].images.map((i) => i.bytes.toString()), [jpegN(1).toString(), jpegN(2).toString()]);
    assert.equal(w.calls.lastFrame.length, 1); // chain continuity
    assert.equal(w.calls.start[1].images.length, 3);
    assert.equal(w.calls.start[1].images[0].bytes.length, 500); // carried frame first
    assert.deepEqual(w.calls.start[1].images.slice(1).map((i) => i.bytes.toString()), [jpegN(3).toString(), jpegN(4).toString()]);
    assert.match(w.calls.start[1].prompt, /HONEST LISTING RULES/);
    // Plain stitch: no narration, label or slate on a draft.
    assert.equal(w.calls.compose.length, 1);
    assert.equal(w.calls.compose[0].narration, null);
    assert.equal(w.calls.compose[0].label, null);
    assert.equal(w.calls.compose[0].slate, null);
    // And the final from it renders every shot fresh at 720p.
    const fin = await previewAction(w, { action: "render_final", preview_job_id: r.body.job_id });
    assert.equal(fin.statusCode, 202, JSON.stringify(fin.body));
    assert.equal(fin.body.credits, 22); assert.equal(fin.body.total_credits, 29);
    const doneFinal = await pollUntil(w, fin.body.job_id);
    assert.equal(doneFinal.status, "succeeded");
    assert.match(doneFinal.video_url, /-final\.mp4$/);
    assert.ok(w.calls.start.slice(2).every((s) => s.resolution === "720p"));
  });
  test("without stitching, the preview shots are shown in order and it says so", async () => {
    const w = world({ composerLive: false }); await fund(w);
    const body = validBody({ duration: 30, images: photos(2) });
    delete body.resolution;
    const r = await preview(w, body);
    assert.equal(r.statusCode, 202, JSON.stringify(r.body));
    const done = await pollUntil(w, r.body.job_id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.stitched, false);
    assert.equal(done.preview_url, null);
    assert.equal(done.preview_shots.length, 2);
    assert.match(done.preview_shots[0], /preview-clip1\.mp4$/);
    assert.match(done.preview_shots[1], /preview-clip2\.mp4$/);
    const job = await loadJob(w.redis, r.body.job_id);
    assert.match(job.previewNote, /shown in order/);
  });
});

describe("previews are never deliverables", () => {
  test("kit publish with a preview job id falls back to no video + originals", async () => {
    const { deps, redis } = presentDeps({});
    deps.blobConfig = () => ({ ok: true, missing: [], redisUrl: "x", redisToken: "x", blobToken: "x" });
    deps.makeBlob = () => ({ putAsset: async (p) => `https://store123.public.blob.vercel-storage.com/${p}` });
    let n = 0; deps.newId = () => `id${String(++n).padStart(14, "0")}`;
    const handler = createKitBundleHandler(deps);
    // Even a preview record that somehow carries a videoUrl must not publish.
    await saveJob(redis, {
      id: "preview-job-1", account: "owner", kind: "preview", status: "succeeded",
      previewUrl: "https://blob.example/preview.mp4", videoUrl: "https://blob.example/preview.mp4",
      duration: 8, ratio: "16:9", resolution: "360p", createdAt: NOW,
    }, 3600);
    const BLOB = (x) => `https://store123.public.blob.vercel-storage.com/kit-originals/owner/photo${x}-abc.jpg`;
    const res = await call(handler, {
      body: {
        action: "publish", listing: SAMPLE_LISTING, lang: "en",
        kit: templateKit(normalizeListing(SAMPLE_LISTING), "en"),
        originals: [BLOB(1), BLOB(2)], days: 30, job_id: "preview-job-1",
      },
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.video_url, "");
    assert.ok(res.body.token);
  });
  test("publicPreview never exposes a download or a video_url", () => {
    const v = publicPreview({
      id: "job-0000-0001", status: "succeeded", duration: 15, ratio: "16:9",
      previewUrl: "https://blob.example/p.mp4", videoUrl: "https://blob.example/p.mp4",
      estimateCents: 35, createdAt: NOW, billing: { account: "guest", tenths: 35 },
    });
    assert.equal(v.video_url, null);
    assert.equal(v.download_blocked, "preview_not_deliverable");
    assert.equal(v.total_credits, 3.5);
  });
  test("the page only shows preview controls when the server advertises preview prices", () => {
    const html = fs.readFileSync(new URL("../public/video.html", import.meta.url), "utf8");
    assert.match(html, /id="goPreview"[^>]*class="[^"]*hidden/);
    assert.match(html, /PRICES\.preview/);
    assert.match(html, /Preview, 360p draft/);
    assert.match(html, /Vista previa, borrador 360p/);
    assert.match(html, /Render final \(720p\)/);
    // No preview price is hardcoded in the page script.
    const script = html.slice(html.indexOf("<script>"));
    for (const s of ["3.5 credits", "preview: {", "360p draft — 2"]) assert.ok(!script.includes(s), s);
    assert.ok(!html.includes("SECRET"));
  });
});
