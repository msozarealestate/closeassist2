// Full-length listing packs: 30 / 45 / 60 seconds as ONE stitched video.
// Fakes only: a fake Omni provider, a fake composer / Sandbox, in-memory Redis and Blob. NO network, NO paid calls.
// One test runs real ffmpeg locally (skipped if ffmpeg is missing) to check the crossfades.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { createVideoHandler } from "../api/video.js";
import { createVideoJobHandler } from "../api/video-job.js";
import { createVideoStudioHandler } from "../api/video-studio.js";
import { createStudioProviders } from "../lib/video-studio-providers.js";
import { createStudioCredits, buyPack, packStatus, PACK_TIERS } from "../lib/video-pricing.js";
import { creditTopup, getBalanceTenths } from "../lib/billing-store.js";
import { packById } from "../lib/billing-config.js";
import { estimateCents } from "../lib/video-config.js";
import { signReceipt, sha256 } from "../lib/video-staging.js";
import { setBranding, normalizeBranding } from "../lib/video-branding.js";
import { publicJob } from "../lib/video-http.js";
import { loadJob } from "../lib/video-store.js";
import { chicagoDay } from "../lib/video-guard.js";
import { voiceoverCapFrom, stagingCapFrom, captionsCapFrom } from "../lib/video-studio-config.js";
import { templateScript, checkScript, scriptBlocks } from "../lib/video-script.js";
import { normalizeListing } from "../lib/listing-facts.js";
import { SAMPLE_LISTING } from "../lib/launch-kit.js";
import { planCompose, composeInSandbox, lastFrameInSandbox, createComposer, planLastFrame, ComposeError, fontBytes, parseProbe } from "../lib/video-compose.js";
import { MAX_COMPOSE_ATTEMPTS } from "../lib/video-finish.js";
import { PACK_SECONDS, CLIP_SECONDS, XFADE_SECONDS, PACK_EXPIRE_MS, clipCount, mainSeconds, narrationTarget, splitPhotos, shotPrompt, chainFramesOn } from "../lib/video-pack-config.js";
import { makeDeps, mockReq, mockRes, validBody, guestToken, ownerToken, JPEG, SECRET, wavOf } from "./helpers.js";

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = () => { throw new Error("NETWORK CALL IN TEST"); }; });
after(() => { globalThis.fetch = realFetch; });

const KV = { KV_REST_API_URL: "https://redis.example", KV_REST_API_TOKEN: "t", AI_PROVIDERS_LIVE: "1", GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a", VIDEO_DAILY_SPEND_CAP_USD: "50" };
const NOW = 1_796_400_000_000;
const jpegN = (n) => Buffer.concat([JPEG, Buffer.from([n, n + 1, n + 2])]); // distinct photos
const photos = (n) => Array.from({ length: n }, (_, i) => ({ data: jpegN(i + 1).toString("base64") }));
const bal = (redis) => getBalanceTenths(redis, "guest");
const spent = async (redis) => Number((await redis.get(`lv:spend:${chicagoDay(NOW)}`)) || 0);
const PER_CLIP = estimateCents(15) + 1; // an Omni clip plus one small Sandbox run

// A fake world. Every blob upload is kept so later fetches find it; every provider/composer call is recorded.
function world({ env = {}, getImpl, startImpl, composeImpl, lastFrameImpl, live = true } = {}) {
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
  store.set("https://blob.example/n.wav", Buffer.from("NARRATION"));
  made.deps.composer = { live, compose: async (inp) => { calls.compose.push(inp); return composeImpl ? composeImpl(inp, calls.compose.length) : Buffer.alloc(4096, 9); }, lastFrame: async (inp) => { calls.lastFrame.push(inp); return lastFrameImpl ? lastFrameImpl(inp, calls.lastFrame.length) : Buffer.alloc(500, 5); } };
  made.deps.providers = createStudioProviders(made.deps.env, { fetchImpl: async () => { throw new Error("no vendor call expected"); } });
  made.deps.voiceoverCap = () => voiceoverCapFrom(made.deps.env); made.deps.stagingCap = () => stagingCapFrom(made.deps.env); made.deps.captionsCap = () => captionsCapFrom(made.deps.env);
  made.deps.credits = createStudioCredits({ live: true, getRedis: () => made.redis, now: () => made.deps._now });
  return { ...made, store, calls };
}
async function fundAndBuy(w, tierId = "pack30") {
  await creditTopup(w.redis, "guest", packById("p150"), "seed", NOW);
  const before = await bal(w.redis);
  const pack = await buyPack(w.redis, { account: "guest", tierId, newId: () => `pack-0000-${tierId}`, now: NOW });
  return { pack, before, after: await bal(w.redis) };
}
async function start(w, body, token = guestToken()) { const res = mockRes(); await createVideoHandler(w.deps)(mockReq({ body, token }), res); return res; }
async function poll(w, id, token = guestToken()) { const res = mockRes(); await createVideoJobHandler(w.deps)(mockReq({ method: "GET", query: { id }, token }), res); return res; }
async function pollUntil(w, id, done = (b) => b.status !== "running", max = 20) {
  let last;
  for (let i = 0; i < max; i++) { last = await poll(w, id); assert.equal(last.statusCode, 200, JSON.stringify(last.body)); if (done(last.body)) return last.body; }
  throw new Error("still running: " + JSON.stringify(last.body));
}
const packBody = (seconds, over = {}) => validBody({ duration: seconds, images: photos(4), pack_id: `pack-0000-pack${seconds}`, ...over });
const tail = (url) => url.split("/").pop();

describe("pack lengths, narration target and photo split (pure)", () => {
  test("2 / 3 / 4 clips of 15 seconds; crossfades shorten the video; narration targets what fits", () => {
    assert.deepEqual(PACK_SECONDS.map(clipCount), [2, 3, 4]);
    assert.deepEqual(PACK_SECONDS.map(mainSeconds), [29.6, 44.2, 58.8]);
    assert.deepEqual(PACK_SECONDS.map(narrationTarget), [29, 43, 58]);
    for (const s of PACK_SECONDS) assert.ok(narrationTarget(s) + 0.5 <= mainSeconds(s)); // a checked narration is never cut off
    assert.ok(XFADE_SECONDS >= 0.3 && XFADE_SECONDS <= 0.5); assert.equal(CLIP_SECONDS, 15);
    assert.equal(chainFramesOn({}), true); assert.equal(chainFramesOn({ PACK_CHAIN_FRAMES: "0" }), false);
  });
  test("photos are split in order across the shots; with the chain off an empty shot reuses a photo", () => {
    assert.deepEqual(splitPhotos(5, 3), [[0, 1], [2, 3], [4]]);
    assert.deepEqual(splitPhotos(2, 4), [[0], [], [1], []]);
    assert.deepEqual(splitPhotos(1, 3, false), [[0], [0], [0]]);
  });
  test("a later shot opens from the previous shot's last frame; staged numbers shift with it", () => {
    const first = shotPrompt({ direction: "Walk in", index: 0, total: 3, own: [0, 1], hasFrame: false });
    assert.match(first, /shot 1 of 3 of ONE continuous listing video/); assert.doesNotMatch(first, /final frame of the previous shot/);
    const second = shotPrompt({ direction: "Walk in", index: 1, total: 3, own: [2], hasFrame: true, staged: [3], frameStaged: true });
    assert.match(second, /Photo 1 is the final frame of the previous shot/); assert.match(second, /listing photo 3/);
    assert.match(second, /Photo 1, Photo 2 were virtually staged/); // the carried frame and the staged listing photo (now Photo 2)
    assert.match(second, /HONEST LISTING RULES/); assert.match(second, /no speech, no voiceover/);
  });
});

describe("starting a pack video", () => {
  test("30s pack: one job, shot 1 starts with its own photos, the pack's video is taken, nothing is released yet", async () => {
    const w = world(); const { pack, before, after } = await fundAndBuy(w);
    assert.equal(before - after, 250);
    const r = await start(w, packBody(30));
    assert.equal(r.statusCode, 202, JSON.stringify(r.body));
    assert.equal(r.body.status, "running"); assert.equal(r.body.pack_video, true); assert.equal(r.body.video_url, null); assert.equal(r.body.credits, null);
    assert.deepEqual(r.body.progress, { shots_total: 2, shots_done: 0, stage: "shots", main_seconds: 29.6 });
    assert.equal(w.calls.start.length, 1);
    const s = w.calls.start[0];
    assert.equal(s.duration, 15); assert.equal(s.resolution, "720p"); assert.equal(s.images.length, 2);
    assert.deepEqual(s.images.map((i) => i.bytes.toString()), [jpegN(1).toString(), jpegN(2).toString()]);
    assert.match(s.prompt, /shot 1 of 2 of ONE continuous/);
    assert.equal((await packStatus(w.redis, "guest", pack.id, NOW)).remaining.video_seconds, 0);
    assert.equal(await bal(w.redis), after); // no new charge: the pack was paid for at purchase
    assert.equal(await spent(w.redis), 2 * PER_CLIP);
    assert.ok(w.uploads.some((u) => /-s2-p3\.jpg$/.test(u.path)) && w.uploads.some((u) => /-s2-p4\.jpg$/.test(u.path))); // shot 2's photos wait in Blob
    assert.equal(w.calls.compose.length, 0);
  });
  test("pack required, right length, not expired, one video per pack", async () => {
    const w = world(); const { pack } = await fundAndBuy(w);
    assert.equal((await start(w, validBody({ duration: 30, images: photos(2) }))).body.code, "pack_required");
    assert.equal((await start(w, packBody(45))).body.code, "pack_not_found");
    await creditTopup(w.redis, "guest", packById("p150"), "seed2", NOW);
    await buyPack(w.redis, { account: "guest", tierId: "pack45", newId: () => "pack-0000-pack45", now: NOW });
    const wrong = await start(w, packBody(30, { pack_id: "pack-0000-pack45" }));
    assert.equal(wrong.statusCode, 400); assert.equal(wrong.body.code, "pack_length"); assert.match(wrong.body.error, /45-second/);
    assert.equal((await start(w, packBody(30))).statusCode, 202);
    const again = await start(w, packBody(30));
    assert.equal(again.statusCode, 402); assert.equal(again.body.code, "pack_exhausted"); assert.match(again.body.error, /already made/);
    const old = world(); w.deps._now = NOW; old.deps._now = NOW + 31 * 86400_000; // expired: another world sharing nothing, so rebuild
    await creditTopup(old.redis, "guest", packById("p150"), "s", NOW); await buyPack(old.redis, { account: "guest", tierId: "pack30", newId: () => "pack-0000-pack30", now: NOW });
    assert.equal((await start(old, packBody(30))).body.code, "pack_expired");
    assert.equal(pack.id, "pack-0000-pack30");
  });
  test("a short render can't use a pack; the 4-15 second ladder still works as before", async () => {
    const w = world(); await fundAndBuy(w);
    const r = await start(w, validBody({ duration: 15, pack_id: "pack-0000-pack30" }));
    assert.equal(r.statusCode, 400); assert.equal(r.body.code, "pack_length");
    const ladder = await start(w, validBody({ duration: 8 }));
    assert.equal(ladder.statusCode, 202); assert.equal(ladder.body.pack_video, undefined);
  });
  test("owner needs no pack and is never charged; the finishing step must be switched on; too many photos are refused", async () => {
    const w = world(); await fundAndBuy(w);
    const o = await start(w, packBody(30, { pack_id: undefined }), ownerToken());
    assert.equal(o.statusCode, 202, JSON.stringify(o.body)); assert.equal(o.body.pack_video, true);
    assert.equal((await loadJob(w.redis, o.body.job_id)).billing, undefined);
    const off = world({ live: false }); await fundAndBuy(off);
    const r = await start(off, packBody(30));
    assert.equal(r.statusCode, 503); assert.equal(r.body.code, "compose_not_live");
    assert.equal((await packStatus(off.redis, "guest", "pack-0000-pack30", NOW)).remaining.video_seconds, 30); assert.equal(off.calls.start.length, 0);
    const many = await start(w, packBody(60, { images: photos(11), pack_id: undefined }), ownerToken());
    assert.equal(many.statusCode, 400); assert.equal(many.body.code, "too_many_images");
  });
  test("the daily cap must fit the WHOLE pack: otherwise nothing starts and the pack is untouched", async () => {
    const w = world({ env: { VIDEO_DAILY_SPEND_CAP_USD: "2" } }); await fundAndBuy(w, "pack60");
    const r = await start(w, packBody(60));
    assert.equal(r.statusCode, 402); assert.equal(r.body.code, "daily_cap");
    assert.equal(w.calls.start.length, 0); assert.equal(await spent(w.redis), 0);
    assert.equal((await packStatus(w.redis, "guest", "pack-0000-pack60", NOW)).remaining.video_seconds, 60);
  });
  test("a refused first shot starts nothing: the pack and the budget are untouched", async () => {
    const w = world({ startImpl: () => { throw new Error("refused"); } }); await fundAndBuy(w);
    const r = await start(w, packBody(30));
    assert.equal(r.statusCode, 502); assert.equal(r.body.refunded, true);
    assert.equal((await packStatus(w.redis, "guest", "pack-0000-pack30", NOW)).remaining.video_seconds, 30);
    assert.equal(await spent(w.redis), 0);
  });
});

describe("rendering the shots and stitching ONE video", () => {
  test("30s: shot 1 finishes, its last frame opens shot 2, then ONE stitch makes the only video address", async () => {
    const w = world(); const { after } = await fundAndBuy(w);
    const id = (await start(w, packBody(30))).body.job_id;
    const p1 = await poll(w, id);
    assert.equal(p1.body.status, "running"); assert.equal(p1.body.video_url, null);
    assert.deepEqual(p1.body.progress, { shots_total: 2, shots_done: 1, stage: "shots", main_seconds: 29.6 });
    assert.equal(w.calls.lastFrame.length, 1); assert.equal(w.calls.lastFrame[0].video.toString(), "MP4:interactions/clip1");
    assert.equal(w.calls.start.length, 2);
    const s2 = w.calls.start[1];
    assert.equal(s2.images.length, 3); // the carried frame + its 2 photos
    assert.equal(s2.images[0].mime_type, "image/jpeg"); assert.equal(s2.images[0].bytes.length, 500);
    assert.deepEqual(s2.images.slice(1).map((i) => i.bytes.toString()), [jpegN(3).toString(), jpegN(4).toString()]);
    assert.match(s2.prompt, /shot 2 of 2/); assert.match(s2.prompt, /Photo 1 is the final frame of the previous shot/);
    assert.equal(w.calls.compose.length, 0); // nothing is stitched until every shot is done

    const done = await poll(w, id);
    assert.equal(done.body.status, "succeeded", JSON.stringify(done.body));
    assert.equal(w.calls.compose.length, 1);
    const inp = w.calls.compose[0];
    assert.deepEqual(inp.clips.map((c) => c.toString()), ["MP4:interactions/clip1", "MP4:interactions/clip2"]); // in order
    assert.equal(inp.narration, null); assert.equal(inp.label, null); assert.equal(inp.slate, null);
    assert.equal(done.body.video_url, "https://blob.example/listing-video/" + id + "-final.mp4");
    assert.doesNotMatch(JSON.stringify(done.body), /clip\d|-frame|-s2-p/); // no single shot, frame or photo address ever reaches the page
    assert.equal(done.body.pack_video, true); assert.equal(done.body.refunded, false);
    assert.equal(await bal(w.redis), after); // the pack stays charged: the final file exists
    assert.equal((await packStatus(w.redis, "guest", "pack-0000-pack30", NOW)).void, false);
    // polling again changes nothing
    const again = await poll(w, id); assert.equal(again.body.video_url, done.body.video_url); assert.equal(w.calls.compose.length, 1);
  });
  test("60s with a staged photo, narration and end slate: 4 shots, 3 frames, ONE stitch with the label on the whole video and the slate once", async () => {
    const w = world(); await fundAndBuy(w, "pack60");
    await setBranding(w.redis, "guest", normalizeBranding({ name: "Miguel Soza", brokerage: "Example Realty", phone: "(555) 010-0000" }));
    const imgs = photos(6);
    const stagedHash = sha256(Buffer.from(imgs[4].data, "base64"));
    const rec = signReceipt(SECRET, { t: "stage", account: "guest", photo: 5, original_sha256: "o".repeat(64), staged_sha256: stagedHash, room: "living", style: "neutral", iat: NOW });
    const vo = signReceipt(SECRET, { t: "vo", account: "guest", voice: "warm", lang: "en", words: 120, audio_sha256: "x", duration_sec: 57.5, audio_url: "https://blob.example/n.wav", iat: NOW });
    const body = packBody(60, { images: imgs, pack_id: "pack-0000-pack60", studio: { lang: "en", staged: [{ photo: 5, receipt: rec }], acknowledgements: { virtual_staging: true }, voiceover_receipt: vo, end_slate: true } });
    const r = await start(w, body);
    assert.equal(r.statusCode, 202, JSON.stringify(r.body));
    assert.equal(r.body.virtually_staged, true); assert.equal(r.body.download_blocked, "virtually_staged_label_pending"); assert.equal(r.body.video_url, null);
    const id = r.body.job_id;
    for (let i = 0; i < 3; i++) { const b = await poll(w, id); assert.equal(b.body.status, "running"); assert.equal(b.body.video_url, null); assert.equal(b.body.download_blocked, "virtually_staged_label_pending"); }
    assert.equal(w.calls.start.length, 4); assert.equal(w.calls.lastFrame.length, 3);
    // the staged photo (5th) is in shot 4's group together with the carried frame: both are described as staged furniture
    const last = w.calls.start[3];
    assert.match(last.prompt, /Photo 1 was virtually staged/); // shot 3 held the staged photo; shot 4 opens from its last frame, so that frame counts as staged
    const done = await poll(w, id);
    assert.equal(done.body.status, "succeeded", JSON.stringify(done.body));
    assert.equal(done.body.labeled, true); assert.equal(done.body.download_blocked, undefined); assert.equal(done.body.composed, true);
    assert.equal(w.calls.compose.length, 1);
    const inp = w.calls.compose[0];
    assert.equal(inp.clips.length, 4);
    assert.equal(inp.label, "Virtually staged"); // stricter option: the whole stitched video, not one segment
    assert.equal(inp.narration.toString(), "NARRATION"); // ONE narration for the whole video
    assert.equal(inp.slate.branding.name, "Miguel Soza"); // ONE end slate
    assert.deepEqual(done.body.finishing_plan.composer.steps, ["stitch", "narration", "label", "end_slate"]);
    assert.equal(done.body.video_url, done.body.finishing_plan && (await loadJob(w.redis, id)).studio.composed_url);
  });
  test("a narration longer than the stitched video is refused up front; nothing is taken", async () => {
    const w = world(); await fundAndBuy(w);
    const vo = signReceipt(SECRET, { t: "vo", account: "guest", voice: "warm", lang: "en", words: 120, audio_sha256: "x", duration_sec: 31, audio_url: "https://blob.example/n.wav", iat: NOW });
    const r = await start(w, packBody(30, { studio: { lang: "en", voiceover_receipt: vo } }));
    assert.equal(r.statusCode, 400); assert.equal(r.body.code, "voiceover_too_long");
    assert.equal((await packStatus(w.redis, "guest", "pack-0000-pack30", NOW)).remaining.video_seconds, 30); assert.equal(w.calls.start.length, 0);
  });
  test("PACK_CHAIN_FRAMES=0: every shot renders from its own photos (no frame grabs), all started right away", async () => {
    const w = world({ env: { PACK_CHAIN_FRAMES: "0" } }); await fundAndBuy(w, "pack45");
    const id = (await start(w, packBody(45, { images: photos(3) }))).body.job_id;
    await poll(w, id);
    assert.equal(w.calls.start.length, 3); assert.equal(w.calls.lastFrame.length, 0);
    assert.deepEqual(w.calls.start.map((s) => s.images.length), [1, 1, 1]);
    const done = await pollUntil(w, id);
    assert.equal(done.status, "succeeded"); assert.equal(w.calls.compose[0].clips.length, 3);
  });
  test("a last frame that can't be read twice is skipped: the next shot continues from the prompt alone", async () => {
    const w = world({ lastFrameImpl: () => { throw new ComposeError("no frame"); } }); await fundAndBuy(w);
    const id = (await start(w, packBody(30))).body.job_id;
    const done = await pollUntil(w, id);
    assert.equal(done.status, "succeeded");
    assert.equal(w.calls.lastFrame.length, 2); // two tries, then skipped
    assert.equal(w.calls.start[1].images.length, 2); assert.doesNotMatch(w.calls.start[1].prompt, /final frame of the previous shot/);
  });
  test("slow shots simply keep the job running; a transient status error is retried", async () => {
    let n = 0;
    const w = world({ getImpl: (id) => { n++; if (n === 1) throw new Error("blip"); if (n === 2) return { id, status: "running" }; return { id, status: "succeeded", videoBytes: Buffer.from("MP4:" + id) }; } });
    await fundAndBuy(w);
    const id = (await start(w, packBody(30))).body.job_id;
    assert.equal((await poll(w, id)).body.status, "running"); assert.equal((await poll(w, id)).body.status, "running");
    assert.equal((await pollUntil(w, id)).status, "succeeded");
  });
});

describe("failure: the whole pack is refunded and nothing partial is ever released", () => {
  test("a shot fails -> job failed, pack refunded and voided, unused spend released, no stitch, no video address", async () => {
    let n = 0;
    const w = world({ getImpl: (id) => (++n === 1 ? { id, status: "succeeded", videoBytes: Buffer.from("MP4:" + id) } : { id, status: "failed", error: "content policy" }) });
    const { before } = await fundAndBuy(w);
    const id = (await start(w, packBody(30))).body.job_id;
    const b = await pollUntil(w, id);
    assert.equal(b.status, "failed"); assert.equal(b.refunded, true); assert.equal(b.video_url, null);
    assert.match(b.error, /Shot 2 of 2 failed/); assert.match(b.error, /Your pack was refunded/);
    assert.equal(await bal(w.redis), before); // all 25 credits are back
    const ps = await packStatus(w.redis, "guest", "pack-0000-pack30", NOW); assert.equal(ps.void, true);
    assert.equal(w.calls.compose.length, 0);
    assert.equal(await spent(w.redis), PER_CLIP); // shot 1 was rendered (kept); shot 2 never produced a clip (released)
    assert.doesNotMatch(JSON.stringify(b), /clip\d/);
    // a refund happens once; a voided pack can't be used again
    await poll(w, id); assert.equal(await bal(w.redis), before);
    assert.equal((await start(w, packBody(30))).body.code, "pack_refunded");
    const t = mockRes(); await createVideoStudioHandler(w.deps)(mockReq({ body: { action: "captions", ai: true, agent: {}, listing: { ...SAMPLE_LISTING }, lang: "en", pack_id: "pack-0000-pack30" }, token: guestToken() }), t);
    assert.ok(t.statusCode >= 400 && t.statusCode < 500, JSON.stringify(t.body));
  });
  test("the stitch fails: the same 3 tries as before, then the whole pack is refunded; the unlabeled shots never get an address", async () => {
    const w = world({ composeImpl: () => { throw new ComposeError("ffmpeg exploded"); } });
    const { before } = await fundAndBuy(w);
    const id = (await start(w, packBody(30))).body.job_id;
    const seen = [];
    let b;
    for (let i = 0; i < 12 && !(b && b.status === "failed"); i++) { b = (await poll(w, id)).body; seen.push(b); assert.equal(b.video_url, null); }
    assert.equal(b.status, "failed"); assert.equal(w.calls.compose.length, MAX_COMPOSE_ATTEMPTS);
    assert.match(b.error, /Joining the shots failed: ffmpeg exploded/); assert.match(b.error, /refunded/);
    assert.equal(await bal(w.redis), before); assert.equal((await packStatus(w.redis, "guest", "pack-0000-pack30", NOW)).void, true);
    assert.ok(seen.some((x) => x.status === "running" && x.progress.stage === "finishing")); // it retried while "finishing"
    assert.ok(!w.uploads.some((u) => /-final\.mp4$/.test(u.path)));
    assert.equal(await spent(w.redis), 2 * PER_CLIP); // both shots were rendered: that spend stays
  });
  test("one failed stitch then a good one: the video is released once, nothing refunded", async () => {
    const w = world({ composeImpl: (i, n) => { if (n === 1) throw new ComposeError("blip"); return Buffer.alloc(4096, 3); } });
    const { after } = await fundAndBuy(w);
    const id = (await start(w, packBody(30))).body.job_id;
    const b = await pollUntil(w, id);
    assert.equal(b.status, "succeeded"); assert.equal(w.calls.compose.length, 2); assert.equal(await bal(w.redis), after);
  });
  test("a staged pack job never gets a download while the label is pending, even after failures", async () => {
    const w = world({ composeImpl: () => { throw new ComposeError("down"); } }); await fundAndBuy(w);
    const imgs = photos(2);
    const rec = signReceipt(SECRET, { t: "stage", account: "guest", photo: 1, original_sha256: "o".repeat(64), staged_sha256: sha256(Buffer.from(imgs[0].data, "base64")), room: "living", style: "neutral", iat: NOW });
    const id = (await start(w, packBody(30, { images: imgs, studio: { lang: "en", staged: [{ photo: 1, receipt: rec }], acknowledgements: { virtual_staging: true } } }))).body.job_id;
    for (let i = 0; i < 8; i++) { const b = (await poll(w, id)).body; assert.equal(b.video_url, null); assert.notEqual(b.status, "succeeded"); }
  });
  test("a pack video that runs out of time is refunded; a shot still running stays reserved (it may be billed)", async () => {
    const w = world({ getImpl: (id) => ({ id, status: "running" }) });
    const { before } = await fundAndBuy(w);
    const id = (await start(w, packBody(30))).body.job_id;
    await poll(w, id);
    w.deps._now = NOW + PACK_EXPIRE_MS + 1000;
    const b = (await poll(w, id)).body;
    assert.equal(b.status, "expired"); assert.equal(b.refunded, true); assert.match(b.error, /Your pack was refunded/);
    assert.equal(await bal(w.redis), before);
    assert.equal(await spent(w.redis), PER_CLIP); // shot 1 may have been billed; shot 2 never started
  });
  test("the owner's failed pack video refunds spend only (there is no pack to refund)", async () => {
    const w = world({ getImpl: (id) => ({ id, status: "failed", error: "nope" }) });
    const id = (await start(w, packBody(30, { pack_id: undefined }), ownerToken())).body.job_id;
    const b = (await poll(w, id, ownerToken())).body;
    assert.equal(b.status, "failed"); assert.equal(b.refunded, true); assert.doesNotMatch(b.error, /pack was refunded/);
    assert.equal(await spent(w.redis), 0);
  });
});

describe("voiceover for a pack targets the pack length", () => {
  const L = () => normalizeListing(SAMPLE_LISTING);
  async function studioCall(w, body) { const res = mockRes(); await createVideoStudioHandler(w.deps)(mockReq({ body, token: guestToken() }), res); return res; }
  test("script word budget and length check use the whole video (30 / 45 / 60), not a 15-second clip", async () => {
    const w = world();
    for (const sec of PACK_SECONDS) {
      const r = await studioCall(w, { action: "script", ai: false, listing: { ...SAMPLE_LISTING }, lang: "en", duration: sec });
      assert.equal(r.statusCode, 200); assert.ok(r.body.word_budget > 15 * 2 && r.body.word_budget <= narrationTarget(sec) * 2.6, `${sec}: ${r.body.word_budget}`);
    }
    const long = "The home has a bright kitchen. ".repeat(9); // 54 words: too long for 15s (budget 31), fine for a 30s pack (budget 60)
    const c15 = await studioCall(w, { action: "check", listing: { ...SAMPLE_LISTING }, script: long, lang: "en", duration: 15 });
    const c30 = await studioCall(w, { action: "check", listing: { ...SAMPLE_LISTING }, script: long, lang: "en", duration: 30 });
    assert.ok(c15.body.flags.some((f) => f.id === "too_long")); assert.ok(!c30.body.flags.some((f) => f.id === "too_long"));
    assert.ok(!scriptBlocks(checkScript(templateScript(L(), "en", narrationTarget(60)), L(), { durationSeconds: narrationTarget(60) })));
  });
  test("the plan for a pack video puts the label on the stitched video's full length", async () => {
    const w = world();
    const rec = signReceipt(SECRET, { t: "stage", account: "guest", photo: 1, original_sha256: "o".repeat(64), staged_sha256: "s".repeat(64), room: "living", style: "neutral", iat: NOW });
    const r = await studioCall(w, { action: "plan", duration: 45, studio: { lang: "en", staged: [{ photo: 1, receipt: rec }], acknowledgements: { virtual_staging: true } } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body)); assert.equal(r.body.finishing_plan.duration, 44.2);
    const o = r.body.finishing_plan.overlays[0]; assert.equal(o.id, "virtually_staged"); assert.equal(o.start_sec, 0); assert.equal(o.end_sec, 44.2);
  });
  test("a real narration that overruns the pack's room is refused and refunded; one that fits is kept", async () => {
    const mk = (sec) => { const t = world(); t.deps.providers = createStudioProviders(t.deps.env, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ steps: [{ type: "model_output", content: [{ type: "audio", data: wavOf(sec).toString("base64") }] }] }), text: async () => "" }) }); return t; };
    const body = (pack) => ({ action: "voiceover", listing: { ...SAMPLE_LISTING }, lang: "en", duration: 30, voice: "warm", script: templateScript(L(), "en", 29), pack_id: pack });
    const over = mk(31); const { pack } = await fundAndBuy(over);
    const r = await studioCall(over, body(pack.id));
    assert.equal(r.statusCode, 422); assert.equal(r.body.code, "voiceover_too_long");
    assert.equal((await packStatus(over.redis, "guest", pack.id, NOW)).remaining.voiceover, 2);
    const ok = mk(27); const p2 = (await fundAndBuy(ok)).pack;
    const r2 = await studioCall(ok, body(p2.id));
    assert.equal(r2.statusCode, 200, JSON.stringify(r2.body)); assert.equal(r2.body.audio.duration_sec, 27);
    assert.equal((await packStatus(ok.redis, "guest", p2.id, NOW)).remaining.voiceover, 1);
  });
});

describe("the finishing step: stitch plan", () => {
  const clips = (n, dur = 15, w = 1280, h = 720) => Array.from({ length: n }, () => ({ w, h, dur, hasAudio: false }));
  const flat = (p) => p.steps[0].args.join(" ");
  test("crossfades chain with the right offsets; every clip is normalized; one narration; label on the whole video", () => {
    const p = planCompose({ dir: "/d", info: clips(1)[0], clips: clips(3), narration: true, label: "Virtually staged" });
    const g = p.steps[0].args[p.steps[0].args.indexOf("-filter_complex") + 1];
    assert.equal((g.match(/xfade=/g) || []).length, 2);
    assert.match(g, /\[s0\]\[s1\]xfade=transition=fade:duration=0\.4:offset=14\.6\[x1\]/);
    assert.match(g, /\[x1\]\[s2\]xfade=transition=fade:duration=0\.4:offset=29\.2\[x2\]/);
    assert.equal((g.match(/scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720/g) || []).length, 3);
    assert.equal((g.match(/fps=30/g) || []).length, 3); assert.equal((g.match(/format=yuv420p/g) || []).length, 3);
    assert.equal((g.match(/drawtext=/g) || []).length, 1); assert.match(g, /\[x2\]drawtext=/); // after the last crossfade: every frame of the whole video
    assert.doesNotMatch(g, /enable=/);
    assert.match(g, /\[3:a\]aresample=48000,apad\[a\]/); assert.equal(p.mainSeconds, 44.2);
    assert.deepEqual(p.textFiles.map((t) => t.name), ["label.txt"]);
    const a = flat(p); assert.match(a, /-i \/d\/in0\.mp4 -i \/d\/in1\.mp4 -i \/d\/in2\.mp4 -i \/d\/narration\.wav/); assert.match(a, /-map \[v\] -map \[a\] -shortest/);
    assert.match(a, /libx264/); assert.match(a, /-r 30/); assert.match(a, /-c:a aac/);
  });
  test("no narration: silence under the video; the end slate is added once after the stitch", () => {
    const p = planCompose({ dir: "/d", info: clips(1)[0], clips: clips(2), slate: { branding: { name: "Miguel Soza" }, headshot: false, logo: false } });
    assert.match(flat(p), /anullsrc/); assert.match(flat(p), /-map 2:a/);
    assert.deepEqual(p.steps.map((s) => s.what), ["stitch", "slate", "concat"]);
    assert.equal(p.steps[0].args.at(-1), "/d/main.mp4"); assert.match(p.steps[2].args.join(" "), /concat=n=2:v=1:a=1/); assert.equal(p.output, "/d/final.mp4");
    assert.equal(p.steps.filter((s) => s.what === "slate").length, 1);
  });
  test("odd-sized clips are fitted to the first clip's size; a clip too short to fade is refused", () => {
    const p = planCompose({ dir: "/d", info: { w: 1280, h: 720 }, clips: [{ w: 1280, h: 720, dur: 15 }, { w: 1024, h: 768, dur: 14.9 }] });
    assert.match(flat(p), /scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:\(ow-iw\)\/2:\(oh-ih\)\/2/);
    assert.throws(() => planCompose({ dir: "/d", info: { w: 1280, h: 720 }, clips: [{ w: 1280, h: 720, dur: 15 }, { w: 1280, h: 720, dur: 0.5 }] }), ComposeError);
    // a single clip is still the old single path
    assert.equal(planCompose({ dir: "/d", info: { w: 1280, h: 720, hasAudio: false } }).steps[0].what, "main");
  });
  function fakeSandbox({ failStep = null } = {}) {
    const log = { commands: [], files: [], stopped: 0, created: 0 };
    const Sandbox = { create: async () => { log.created++; return {
      runCommand: async (c) => {
        log.commands.push(c); const args = c.args || [];
        const out = (stdout, exitCode = 0) => ({ exitCode, stdout: async () => stdout, stderr: async () => (exitCode ? "boom" : "") });
        if (c.cmd === "bash") return out("yes\n");
        if (c.cmd === "ffprobe") return out("video,1280,720\n15.040000\n");
        if (failStep && args.join(" ").includes(failStep)) return out("", 1);
        return out("");
      },
      writeFiles: async (f) => { log.files.push(...f.map((x) => x.path)); },
      readFileToBuffer: async () => Buffer.alloc(5000, 2),
      stop: async () => { log.stopped++; },
    }; } };
    return { Sandbox, log };
  }
  test("sandbox: ONE throwaway sandbox gets all the clips, probes each, runs the stitch and always stops", async () => {
    const { Sandbox, log } = fakeSandbox();
    const out = await composeInSandbox({ Sandbox, clips: [Buffer.from("a"), Buffer.from("b"), Buffer.from("c")], narration: Buffer.from("n"), label: "Virtually staged", slate: { branding: { name: "M" }, headshot: null, logo: null } });
    assert.equal(out.length, 5000); assert.equal(log.created, 1); assert.equal(log.stopped, 1);
    for (const f of ["in0.mp4", "in1.mp4", "in2.mp4", "narration.wav", "DejaVuSans-Bold.ttf", "label.txt"]) assert.ok(log.files.includes("/vercel/sandbox/" + f), f);
    assert.equal(log.commands.filter((c) => c.cmd === "ffprobe").length, 3);
    assert.deepEqual(log.commands.filter((c) => c.cmd === "ffmpeg").length, 3); // stitch, slate, concat
    const bad = fakeSandbox({ failStep: "xfade" });
    await assert.rejects(() => composeInSandbox({ Sandbox: bad.Sandbox, clips: [Buffer.from("a"), Buffer.from("b")] }), (e) => e instanceof ComposeError && /stitch step failed/.test(e.message));
    assert.equal(bad.log.stopped, 1);
    await assert.rejects(() => composeInSandbox({ Sandbox, clips: [Buffer.from("a"), Buffer.alloc(0)] }), /no clip/);
  });
  test("sandbox: reading a last frame uses its own throwaway sandbox and returns the picture", async () => {
    const { Sandbox, log } = fakeSandbox();
    const jpg = await lastFrameInSandbox({ Sandbox, video: Buffer.from("v") });
    assert.equal(jpg.length, 5000); assert.equal(log.stopped, 1);
    const step = planLastFrame({ dir: "/d" }); assert.deepEqual(step.args.slice(0, 7), ["-y", "-hide_banner", "-loglevel", "error", "-sseof", "-0.4", "-i"]);
    const composer = createComposer({ AI_PROVIDERS_LIVE: "1" }, { loadSandbox: async () => ({ Sandbox }) });
    assert.equal((await composer.lastFrame({ video: Buffer.from("v") })).length, 5000);
    await assert.rejects(() => createComposer({}).lastFrame({}), (e) => e.code === "compose_off");
  });
  test("ffprobe output carries the clip length", () => {
    assert.deepEqual(parseProbe("video,1280,720\n15.040000\n"), { w: 1280, h: 720, hasAudio: false, dur: 15.04 });
  });

  const haveFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); execFileSync("ffprobe", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  test("REAL ffmpeg (local, free, skipped if missing): 3 clips of different sizes crossfade into ONE video with one audio track, label and slate", { skip: !haveFfmpeg }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pack-"));
    try {
      const run = (cmd, args) => execFileSync(cmd, args, { stdio: "pipe" });
      const colors = ["0x2255aa", "0xaa5522", "0x229955"], sizes = ["1280x720", "1280x720", "1024x768"], rates = [24, 30, 25];
      colors.forEach((c, i) => run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${c}:s=${sizes[i]}:r=${rates[i]}:d=5`, "-c:v", "libx264", "-pix_fmt", "yuv420p", `${dir}/in${i}.mp4`]));
      run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=500:d=12", "-ar", "24000", "-ac", "1", `${dir}/narration.wav`]);
      fs.writeFileSync(`${dir}/DejaVuSans-Bold.ttf`, fontBytes());
      const infos = [0, 1, 2].map((i) => parseProbe(run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "csv=p=0", `${dir}/in${i}.mp4`]).toString()));
      assert.ok(infos.every((i) => i.dur > 4.9));
      const plan = planCompose({ dir, info: infos[0], clips: infos, narration: true, slate: { branding: { name: "Jane Agent", brokerage: "Example Realty" }, headshot: false, logo: false } });
      for (const t of plan.textFiles) fs.writeFileSync(`${dir}/${t.name}`, t.text);
      for (const s of plan.steps) run(s.cmd, s.args);
      const out = run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate:format=duration", "-of", "csv=p=0", plan.output]).toString();
      assert.match(out, /h264,video,1280,720,30\/1/); assert.match(out, /aac,audio/);
      const total = Number(out.trim().split("\n").at(-1)); // the format line
      assert.ok(Math.abs(total - (plan.mainSeconds + 3)) < 0.15, `length ${total} vs ${plan.mainSeconds + 3}`);
      // the middle of the first crossfade is a blend: its red channel sits between the two shots' red channels
      const red = (t) => run("ffmpeg", ["-v", "error", "-ss", String(t), "-i", plan.output, "-frames:v", "1", "-vf", "crop=100:100:600:300,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])[0];
      const a = red(2), mid = red(infos[0].dur - XFADE_SECONDS / 2), b = red(infos[0].dur + 1);
      assert.ok(Math.abs(a - 0x22) < 6 && Math.abs(b - 0xaa) < 6, `${a} ${b}`); assert.ok(mid > a + 15 && mid < b - 15, `blend ${a} < ${mid} < ${b}`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("REAL ffmpeg (local): the last-frame step returns a JPEG of the clip's size", { skip: !haveFfmpeg }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "frame-"));
    try {
      const run = (cmd, args) => execFileSync(cmd, args, { stdio: "pipe" });
      run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=1280x720:d=3:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", `${dir}/in.mp4`]);
      const step = planLastFrame({ dir }); run(step.cmd, step.args);
      assert.equal(run("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", step.output]).toString().trim(), "1280,720");
      assert.deepEqual([...fs.readFileSync(step.output).subarray(0, 3)], [0xff, 0xd8, 0xff]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
