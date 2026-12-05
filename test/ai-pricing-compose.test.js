// Credits (25/35/45 packs + a la carte), the spend guard estimates, the live-provider path
// through /api/video-studio, and the finishing step (composer). NO network, NO paid calls:
// fake fetch for the vendors, a fake Sandbox for ffmpeg. One test runs real ffmpeg locally if it exists.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { createVideoStudioHandler } from "../api/video-studio.js";
import { createVideoHandler } from "../api/video.js";
import { createVideoJobHandler } from "../api/video-job.js";
import { createStudioProviders } from "../lib/video-studio-providers.js";
import { createStudioCredits, createStudioCredits as _c, pricingSummary, PACK_TIERS, ADDON_CREDITS, packStatus, listPacks, takeAllowance, buyPack, PackError } from "../lib/video-pricing.js";
import { creditTopup, getBalanceTenths, debit } from "../lib/billing-store.js";
import { packById } from "../lib/billing-config.js";
import { displayCredits, DURATIONS, addonEstimateCents, ADDON_COST_USD, estimateCents, guardLimits } from "../lib/video-config.js";
import { createGuard, chicagoDay } from "../lib/video-guard.js";
import { voiceoverCapFrom, stagingCapFrom, captionsCapFrom } from "../lib/video-studio-config.js";
import { signReceipt, verifyReceipt, sha256 } from "../lib/video-staging.js";
import { templateCaptions } from "../lib/video-captions.js";
import { templateScript } from "../lib/video-script.js";
import { normalizeListing } from "../lib/listing-facts.js";
import { SAMPLE_LISTING } from "../lib/launch-kit.js";
import { resolveStudio } from "../lib/video-export.js";
import { setBranding, normalizeBranding } from "../lib/video-branding.js";
import { publicJob } from "../lib/video-http.js";
import { saveJob, loadJob } from "../lib/video-store.js";
import { finishJob, composeIfNeeded, needsCompose, MAX_COMPOSE_ATTEMPTS } from "../lib/video-finish.js";
import { createComposer, composeInSandbox, planCompose, parseProbe, readableOn, slateLines, ComposeError, fontBytes } from "../lib/video-compose.js";
import { makeDeps, mockReq, mockRes, validBody, ownerToken, guestToken, fakeProvider, PNG, JPEG, SECRET, wavOf } from "./helpers.js";

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = () => { throw new Error("NETWORK CALL IN TEST"); }; });
after(() => { globalThis.fetch = realFetch; });

const KV = { KV_REST_API_URL: "https://redis.example", KV_REST_API_TOKEN: "t" };
const NOW = 1_796_400_000_000;
const L = () => normalizeListing(SAMPLE_LISTING);
function pngOf(w, h) { const b = Buffer.alloc(64, 7); PNG.copy(b, 0, 0, 8); b.writeUInt32BE(13, 8); b.write("IHDR", 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; }
const dataUrl = (buf, mime = "image/png") => `data:${mime};base64,${buf.toString("base64")}`;
const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
const bad = (status, body = {}) => ({ ok: false, status, json: async () => body, text: async () => "" });
const audioReply = (w) => ok({ steps: [{ type: "model_output", content: [{ type: "audio", data: w.toString("base64") }] }] });
const imageReply = (p) => ok({ steps: [{ type: "model_output", content: [{ type: "image", data: p.toString("base64") }] }] });
const claudeReply = (t) => ok({ content: [{ type: "text", text: t }], stop_reason: "end_turn" });

// A fake world for the vendors: handler(url, body, n) -> response. Records every request.
function vendors(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => { const body = JSON.parse(init.body); calls.push({ url, body }); return handler(url, body, calls.length); };
  return { fetchImpl, calls };
}
const LIVE_ENV = { AI_PROVIDERS_LIVE: "1", GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" };

function liveDeps({ handler, env = {}, allowAgents = true, composer } = {}) {
  const made = makeDeps({ env: { ...KV, ...LIVE_ENV, ...env } });
  const v = vendors(handler || (() => { throw new Error("no vendor call expected"); }));
  made.deps.allowAgents = allowAgents;
  made.deps.providers = createStudioProviders(made.deps.env, { fetchImpl: v.fetchImpl });
  made.deps.voiceoverCap = () => voiceoverCapFrom(made.deps.env);
  made.deps.stagingCap = () => stagingCapFrom(made.deps.env);
  made.deps.captionsCap = () => captionsCapFrom(made.deps.env);
  made.deps.credits = createStudioCredits({ live: true, getRedis: () => made.redis, now: () => made.deps._now });
  const assets = [];
  made.deps.makeBlob = () => ({
    putVideo: async (p, b) => { made.uploads.push({ path: p, bytes: b }); return `https://blob.example/${p}`; },
    putAsset: async (p, b, type) => { assets.push({ path: p, bytes: b, type }); return `https://blob.example/${p}`; },
  });
  if (composer) made.deps.composer = composer;
  return { ...made, vendors: v, assets };
}
async function studio(deps, body, opts = {}) {
  const res = mockRes();
  await createVideoStudioHandler(deps)(mockReq({ body, token: guestToken(), ...opts }), res);
  return res;
}
const fund = (redis, packId = "p40") => creditTopup(redis, "guest", packById(packId), "seed-" + packId, NOW);
const vo = (over = {}) => ({ action: "voiceover", listing: { ...SAMPLE_LISTING }, lang: "en", duration: 8, voice: "warm", script: templateScript(L(), "en", 8), ...over });
const stg = (over = {}) => ({ action: "stage", photo: 1, image: { data: dataUrl(pngOf(1500, 1000)) }, room: "living", style: "neutral", acknowledged: true, ...over });
const bal = (redis) => getBalanceTenths(redis, "guest");
const spent = async (redis) => Number((await redis.get(`lv:spend:${chicagoDay(NOW)}`)) || 0);

describe("pricing: the 25/35/45 packs and the a la carte prices", () => {
  test("pack prices, what they include, and the unchanged $1 credit packs", () => {
    assert.deepEqual(PACK_TIERS.map((t) => [t.seconds, t.credits]), [[30, 25], [45, 35], [60, 45]]);
    const s = pricingSummary();
    assert.equal(s.resolution, "720p");
    for (const p of s.packs) { assert.equal(p.includes.staged_photos, 5); assert.equal(p.includes.captions, 1); assert.deepEqual(p.includes.free, ["story cards", "ZIP download", "share page"]); }
    assert.deepEqual(s.a_la_carte, { video: { 4: 3, 5: 3.5, 6: 4, 8: 5.5, 10: 7, 15: 10.5 }, voiceover: 0.5, staged_photo: 0.5, captions: 0.5, free: ["story cards", "ZIP download", "share page"] });
    assert.deepEqual(ADDON_CREDITS, { voiceover: 0.5, staging: 0.5, captions: 0.5 });
    assert.deepEqual(DURATIONS.map(displayCredits), [3, 3.5, 4, 5.5, 7, 10.5]); // the video ladder did not change
    assert.deepEqual([packById("p20").credits, packById("p40").credits, packById("p75").credits, packById("p150").credits], [20, 46, 94, 200]);
  });
  test("a pack never costs more than buying the same pieces a la carte (the saving is small: 0, 1 and 2 credits)", () => {
    // N clips of 15s + N voiceovers + 5 staged photos + captions
    const carte = (clips) => clips * displayCredits(15) + clips * 0.5 + 5 * 0.5 + 0.5;
    assert.deepEqual([2, 3, 4].map(carte), [25, 36, 47]);
    PACK_TIERS.forEach((t, i) => assert.ok(t.credits <= carte(t.clips), `pack ${t.seconds}s`));
  });
  test("add-on cost estimates come from the researched prices and round UP to whole cents", () => {
    assert.equal(ADDON_COST_USD.staging, 0.0504);
    assert.equal(addonEstimateCents("staging"), 6);
    assert.equal(addonEstimateCents("voiceover", { seconds: 15 }), 1); assert.equal(addonEstimateCents("captions"), 1); assert.equal(addonEstimateCents("script"), 1);
    assert.equal(estimateCents(8), 56); assert.equal(estimateCents(15), 105); // Omni 720p, $0.07 per second
    assert.throws(() => addonEstimateCents("nope"));
  });
  test("worst-case AI cost of a full package stays well under the pack price", () => {
    const usd = 2 * 15 * 0.07 + 5 * ADDON_COST_USD.staging + 2 * 15 * ADDON_COST_USD.voiceover_per_second + ADDON_COST_USD.captions + ADDON_COST_USD.script + 2 * ADDON_COST_USD.compose;
    assert.ok(usd < 3, `${usd}`); // 25 credits = $25
  });
});

describe("spend guard: add-on reservations", () => {
  test("reserveSpend counts toward the daily cap, releases, and refuses past the cap", async () => {
    const { redis } = makeDeps();
    const g = createGuard(redis);
    const a = await g.reserveSpend({ estimateCents: 6, dailyCapCents: 10, now: NOW });
    assert.equal(await spent(redis), 6);
    await assert.rejects(() => g.reserveSpend({ estimateCents: 6, dailyCapCents: 10, now: NOW }), (e) => e.code === "daily_cap" && e.status === 402);
    assert.equal(await spent(redis), 6);
    await g.releaseSpend(a); assert.equal(await spent(redis), 0);
    await g.releaseSpend(a); assert.equal(await spent(redis), 0); // never below zero
  });
});

describe("live voiceover through /api/video-studio", () => {
  test("charges 0.5 credit, reserves the estimate, keeps the narration for the composer, signs its address into the receipt", async () => {
    const t = liveDeps({ handler: () => audioReply(wavOf(4)) }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, vo());
    assert.equal(r.statusCode, 200); assert.equal(r.body.audio.stub, false); assert.equal(r.body.audio.duration_sec, 4);
    assert.equal(await bal(t.redis), before_ - 5);
    assert.equal(await spent(t.redis), 1);
    assert.equal(t.assets.length, 1); assert.match(t.assets[0].path, /^listing-video\/narration\/.+\.wav$/); assert.equal(t.assets[0].type, "audio/wav");
    const rc = verifyReceipt(SECRET, r.body.receipt);
    assert.equal(rc.audio_url, `https://blob.example/${t.assets[0].path}`); assert.equal(rc.audio_sha256, sha256(t.assets[0].bytes));
    assert.equal(t.vendors.calls[0].body.model, "gemini-3.8-flash-tts");
  });
  test("provider failure: credits, allowance and spend are all returned, nothing is kept", async () => {
    const t = liveDeps({ handler: () => bad(500, { error: { message: "down" } }) }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, vo());
    assert.equal(r.statusCode, 502); assert.equal(r.body.refunded, true);
    assert.equal(await bal(t.redis), before_); assert.equal(await spent(t.redis), 0); assert.equal(t.assets.length, 0);
    assert.equal(t.redis.kv.get([...t.redis.kv.keys()].find((k) => k.startsWith("vstudio:voiceover:"))), "0");
  });
  test("narration longer than the clip is refused and refunded", async () => {
    const t = liveDeps({ handler: () => audioReply(wavOf(12)) }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, vo({ duration: 8 }));
    assert.equal(r.statusCode, 422); assert.equal(r.body.code, "voiceover_too_long"); assert.equal(r.body.refunded, true);
    assert.equal(await bal(t.redis), before_); assert.equal(t.assets.length, 0);
  });
  test("no credits: 402 and the vendor is never called", async () => {
    const t = liveDeps({ handler: () => audioReply(wavOf(2)) });
    const r = await studio(t.deps, vo());
    assert.equal(r.statusCode, 402); assert.equal(r.body.code, "insufficient_credits"); assert.equal(t.vendors.calls.length, 0);
    assert.equal(await spent(t.redis), 0);
  });
  test("the daily dollar cap stops it before anything is charged or sent", async () => {
    const t = liveDeps({ handler: () => audioReply(wavOf(2)), env: { VIDEO_DAILY_SPEND_CAP_USD: "0" } }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, vo());
    assert.equal(r.statusCode, 402); assert.equal(r.body.code, "daily_cap");
    assert.equal(await bal(t.redis), before_); assert.equal(t.vendors.calls.length, 0);
  });
  test("owner: nothing is charged, but the estimate still counts toward the daily dollars", async () => {
    const t = liveDeps({ handler: () => audioReply(wavOf(3)) });
    const r = await studio(t.deps, vo(), { token: ownerToken() });
    assert.equal(r.statusCode, 200); assert.equal(await spent(t.redis), 1);
  });
});

describe("live staging through /api/video-studio", () => {
  test("charges 0.5 credit per photo; the 2K result at the photo's shape is accepted and receipted", async () => {
    const t = liveDeps({ handler: () => imageReply(pngOf(2528, 1696)) }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, stg());
    assert.equal(r.statusCode, 200); assert.equal(r.body.staged.stub, false);
    assert.equal(await bal(t.redis), before_ - 5); assert.equal(await spent(t.redis), 6);
    assert.equal(t.vendors.calls[0].body.model, "gemini-nano-banana-2.1"); assert.equal(t.vendors.calls[0].body.response_format.image_size, "2K");
  });
  test("a reshaped result is discarded and everything is refunded", async () => {
    const t = liveDeps({ handler: () => imageReply(pngOf(2048, 2048)) }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, stg());
    assert.equal(r.statusCode, 502); assert.equal(r.body.code, "staged_size_changed"); assert.equal(r.body.refunded, true);
    assert.equal(await bal(t.redis), before_); assert.equal(await spent(t.redis), 0);
  });
  test("a photo shape the model can't keep is refused with the credit returned (no vendor call)", async () => {
    const t = liveDeps({ handler: () => imageReply(pngOf(2528, 1696)) }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, stg({ image: { data: dataUrl(pngOf(1000, 300)) } }));
    assert.equal(r.statusCode, 400); assert.equal(r.body.code, "photo_ratio_unsupported"); assert.equal(r.body.refunded, true);
    assert.equal(await bal(t.redis), before_); assert.equal(t.vendors.calls.length, 0);
  });
});

describe("AI captions and script drafts", () => {
  const goodCaptions = () => JSON.stringify(templateCaptions(L(), "en", {}));
  test("captions: charged 0.5 only when an AI caption survives the checks; uses the captions model", async () => {
    const t = liveDeps({ handler: () => claudeReply(goodCaptions()) }); await fund(t.redis);
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, { action: "captions", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {} });
    assert.equal(r.statusCode, 200); assert.equal(r.body.source, "ai");
    assert.equal(await bal(t.redis), before_ - 5);
    assert.equal(t.vendors.calls[0].body.model, "claude-haiku-5-5");
  });
  test("captions: if the AI failed or was rejected the credit and the budget come back", async () => {
    for (const handler of [() => bad(500), () => claudeReply("not json at all")]) {
      const t = liveDeps({ handler }); await fund(t.redis);
      const before_ = await bal(t.redis);
      const r = await studio(t.deps, { action: "captions", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {} });
      assert.equal(r.statusCode, 200); assert.equal(r.body.source, "template"); assert.equal(r.body.refunded, true);
      assert.equal(await bal(t.redis), before_); assert.equal(await spent(t.redis), 0);
    }
  });
  test("captions: template captions stay free, and no credits means 402 for the AI version only", async () => {
    const t = liveDeps({ handler: () => claudeReply(goodCaptions()) });
    const free = await studio(t.deps, { action: "captions", ai: false, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {} });
    assert.equal(free.statusCode, 200); assert.equal(t.vendors.calls.length, 0);
    const paid = await studio(t.deps, { action: "captions", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {} });
    assert.equal(paid.statusCode, 402); assert.equal(t.vendors.calls.length, 0);
  });
  test("script drafts use the writing model, are free of credits, and give the budget back when the draft is not used", async () => {
    const good = JSON.stringify({ script: "Welcome to this home with a bright kitchen and a big island." });
    const t = liveDeps({ handler: () => claudeReply(good) });
    const r = await studio(t.deps, { action: "script", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", duration: 8 });
    assert.equal(r.statusCode, 200); assert.equal(t.vendors.calls[0].body.model, "claude-sonnet-5-5");
    assert.equal(await bal(t.redis), 0);
    const t2 = liveDeps({ handler: () => bad(500) });
    const r2 = await studio(t2.deps, { action: "script", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", duration: 8 });
    assert.equal(r2.body.source, "template"); assert.equal(await spent(t2.redis), 0);
  });
});

describe("full listing packs", () => {
  test("buying: debits exactly 25 / 35 / 45 credits and saves the allowance", async () => {
    const t = liveDeps(); await fund(t.redis, "p150");
    let left = await bal(t.redis);
    for (const [tier, cost, secs] of [["pack30", 25, 30], ["pack45", 35, 45], ["pack60", 45, 60]]) {
      const r = await studio(t.deps, { action: "pack_buy", tier });
      assert.equal(r.statusCode, 200, JSON.stringify(r.body));
      left -= cost * 10; assert.equal(await bal(t.redis), left);
      assert.deepEqual(r.body.pack.allow, { video_seconds: secs, voiceover: secs / 15, staging: 5, captions: 1 });
    }
    const opts = await studio(t.deps, { action: "options" });
    assert.equal(opts.body.packs.length, 3); assert.equal(opts.body.live, true);
  });
  test("not enough credits: 402, nothing charged, no pack; bad tier 400; owner and stub mode refuse", async () => {
    const t = liveDeps(); await fund(t.redis, "p20");
    const before_ = await bal(t.redis);
    const r = await studio(t.deps, { action: "pack_buy", tier: "pack30" });
    assert.equal(r.statusCode, 402); assert.equal(r.body.code, "insufficient_credits"); assert.equal(await bal(t.redis), before_);
    assert.equal((await studio(t.deps, { action: "pack_buy", tier: "pack99" })).body.code, "bad_pack");
    assert.equal((await studio(t.deps, { action: "pack_buy", tier: "pack30" }, { token: ownerToken() })).body.code, "owner_exempt");
    const stub = makeDeps({ env: KV }); stub.deps.allowAgents = true; stub.deps.providers = createStudioProviders({}); stub.deps.credits = createStudioCredits({ live: false, getRedis: () => stub.redis });
    stub.deps.voiceoverCap = () => 10; stub.deps.stagingCap = () => 10; stub.deps.captionsCap = () => 10;
    const s = await studio(stub.deps, { action: "pack_buy", tier: "pack30" });
    assert.equal(s.statusCode, 409); assert.equal(s.body.code, "not_live");
  });
  test("pack use: staging, voiceover and captions come out of the allowance, not the balance; a failure puts the unit back", async () => {
    let n = 0;
    const t = liveDeps({ handler: (url) => {
      if (url.includes("anthropic")) return claudeReply(JSON.stringify(templateCaptions(L(), "en", {})));
      if (url.includes("interactions")) { n++; return n === 1 ? bad(500) : imageReply(pngOf(2528, 1696)); }
    } });
    await fund(t.redis);
    const pack = (await studio(t.deps, { action: "pack_buy", tier: "pack30" })).body.pack;
    const after_buy = await bal(t.redis);
    const first = await studio(t.deps, stg({ pack_id: pack.id })); // vendor fails -> unit returned
    assert.equal(first.statusCode, 502);
    assert.equal((await packStatus(t.redis, "guest", pack.id, NOW)).remaining.staging, 5);
    for (let i = 0; i < 5; i++) assert.equal((await studio(t.deps, stg({ pack_id: pack.id, photo: 1 }))).statusCode, 200);
    assert.equal((await packStatus(t.redis, "guest", pack.id, NOW)).remaining.staging, 0);
    const sixth = await studio(t.deps, stg({ pack_id: pack.id }));
    assert.equal(sixth.statusCode, 402); assert.equal(sixth.body.code, "pack_exhausted");
    const cap = await studio(t.deps, { action: "captions", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {}, pack_id: pack.id });
    assert.equal(cap.body.source, "ai");
    assert.equal(await bal(t.redis), after_buy); // everything above was free of credits
  });
  test("someone else's pack, an expired pack and a made-up pack are refused", async () => {
    const { redis } = makeDeps();
    await creditTopup(redis, "guest", packById("p40"), "s1", NOW);
    let n = 0;
    const pack = await buyPack(redis, { account: "guest", tierId: "pack30", newId: () => `pack-0000-000${++n}`, now: NOW });
    await assert.rejects(() => takeAllowance(redis, { account: "someone-else", packId: pack.id, kind: "staging", now: NOW }), (e) => e.code === "pack_not_found");
    await assert.rejects(() => takeAllowance(redis, { account: "guest", packId: pack.id, kind: "staging", now: NOW + 31 * 86400_000 }), (e) => e.code === "pack_expired");
    await assert.rejects(() => takeAllowance(redis, { account: "guest", packId: "pack-0000-9999", kind: "staging", now: NOW }), (e) => e.code === "pack_not_found");
    await assert.rejects(() => takeAllowance(redis, { account: "guest", packId: pack.id, kind: "bogus", now: NOW }), PackError);
    assert.equal((await listPacks(redis, "guest", NOW)).length, 1);
  });
  test("the credit hook: stub mode never charges; owner never charges", async () => {
    const { redis } = makeDeps();
    await creditTopup(redis, "guest", packById("p20"), "s", NOW);
    const off = createStudioCredits({ live: false, getRedis: () => redis });
    assert.equal((await off.charge({ account: "guest", kind: "staging", units: 1, refId: "r1" })).ok, true);
    const on = createStudioCredits({ live: true, getRedis: () => redis });
    assert.equal((await on.charge({ account: "owner", kind: "staging", units: 1, refId: "r2" })).ok, true);
    assert.equal(await bal(redis), 200);
    assert.equal((await on.charge({ account: "guest", kind: "staging", units: 1, refId: "r3" })).via, "credits");
    assert.equal(await bal(redis), 195);
    await on.refund({ account: "guest", kind: "staging", units: 1, refId: "r3" }); await on.refund({ account: "guest", kind: "staging", units: 1, refId: "r3" });
    assert.equal(await bal(redis), 200); // refund is idempotent
  });
});

describe("video renders paid from a pack", () => {
  async function startVideo(deps, body, token = guestToken()) { const res = mockRes(); await createVideoHandler(deps)(mockReq({ body, token }), res); return res; }
  async function pollJob(deps, id, token = guestToken()) { const res = mockRes(); await createVideoJobHandler(deps)(mockReq({ method: "GET", query: { id }, token }), res); return res; }
  test("a render takes its seconds from the pack (no credit debit); the pack runs out; a failed render gives the seconds back", async () => {
    const provider = fakeProvider({ get: () => ({ status: "failed", error: "nope" }) });
    const made = makeDeps({ env: KV, provider }); made.deps.allowAgents = true;
    await fund(made.redis);
    let n = 0;
    const pack = await buyPack(made.redis, { account: "guest", tierId: "pack30", newId: () => `pack-0000-000${++n}`, now: NOW });
    const after_buy = await bal(made.redis);
    const a = await startVideo(made.deps, validBody({ duration: 15, pack_id: pack.id }));
    assert.equal(a.statusCode, 202);
    assert.equal((await packStatus(made.redis, "guest", pack.id, NOW)).remaining.video_seconds, 15);
    assert.equal(await bal(made.redis), after_buy);
    const b = await startVideo(made.deps, validBody({ duration: 15, pack_id: pack.id }));
    assert.equal(b.statusCode, 202);
    const c = await startVideo(made.deps, validBody({ duration: 4, pack_id: pack.id }));
    assert.equal(c.statusCode, 402); assert.equal(c.body.code, "pack_exhausted");
    // the provider reports failure on the next poll: both clips' seconds go back
    const p = await pollJob(made.deps, a.body.job_id);
    assert.equal(p.body.status, "failed"); assert.equal(p.body.refunded, true);
    assert.equal((await packStatus(made.redis, "guest", pack.id, NOW)).remaining.video_seconds, 15);
    assert.equal(await bal(made.redis), after_buy);
  });
  test("a failed START returns the seconds right away", async () => {
    const provider = fakeProvider({ start: () => { throw new Error("refused"); } });
    const made = makeDeps({ env: KV, provider }); made.deps.allowAgents = true;
    await fund(made.redis);
    const pack = await buyPack(made.redis, { account: "guest", tierId: "pack30", newId: () => "pack-0000-0001", now: NOW });
    const r = await startVideo(made.deps, validBody({ duration: 10, pack_id: pack.id }));
    assert.equal(r.statusCode, 502); assert.equal(r.body.refunded, true);
    assert.equal((await packStatus(made.redis, "guest", pack.id, NOW)).remaining.video_seconds, 30);
  });
  test("without a pack the ladder debit and refund work exactly as before", async () => {
    const made = makeDeps({ env: KV }); made.deps.allowAgents = true;
    await fund(made.redis);
    const r = await startVideo(made.deps, validBody({ duration: 8 }));
    assert.equal(r.statusCode, 202); assert.equal(await bal(made.redis), 460 - 55);
  });
});

// ---- the finishing step ---------------------------------------------------------------
const STAGED_JOB = (over = {}) => ({
  id: "job-0000-0001", account: "owner", status: "succeeded", videoUrl: "https://blob.example/raw.mp4", duration: 8, ratio: "16:9",
  studio: {
    export_metadata: { virtually_staged: true, ai_voiceover: null },
    finishing_plan: { duration: 8, overlays: [{ id: "virtually_staged", text: "Virtually staged", required: true }], end_slate: null, composer: { status: "not_composed" } },
    ...over,
  },
  createdAt: NOW, updatedAt: NOW, reservation: null,
});
function composeWorld({ composeImpl, extra = {} } = {}) {
  const made = makeDeps({ env: KV });
  const composed = [];
  made.deps.composer = { live: true, compose: async (inp) => { composed.push(inp); return composeImpl ? composeImpl(inp) : Buffer.alloc(2048, 1); } };
  const files = { "https://blob.example/raw.mp4": Buffer.from("RAWVIDEO"), "https://blob.example/n.wav": Buffer.from("NARRATION") };
  made.deps.fetchBytes = async (u) => { if (!files[u]) throw new Error("404 " + u); return files[u]; };
  Object.assign(made.deps, extra);
  return { ...made, composed, cfg: { ok: true } };
}

describe("finishing step: narration + label + end slate", () => {
  test("a staged video stays HELD until the labeled file exists, then is released", async () => {
    const w = composeWorld();
    const job = STAGED_JOB();
    assert.equal(publicJob(job).download_blocked, "virtually_staged_label_pending");
    assert.equal(needsCompose(job), true);
    await composeIfNeeded({ job, redis: w.redis, deps: w.deps, cfg: w.cfg });
    assert.equal(w.composed.length, 1); assert.equal(w.composed[0].label, "Virtually staged");
    assert.equal(w.composed[0].video.toString(), "RAWVIDEO");
    assert.equal(job.studio.composed_url, "https://blob.example/listing-video/job-0000-0001-final.mp4");
    const view = publicJob(job);
    assert.equal(view.download_blocked, undefined); assert.equal(view.labeled, true); assert.equal(view.composed, true);
    assert.equal(view.video_url, job.studio.composed_url);
    assert.equal(job.studio.finishing_plan.composer.status, "composed");
    assert.deepEqual(job.studio.finishing_plan.composer.steps, ["label"]);
    assert.equal(needsCompose(job), false);
    assert.ok(!("compose_inputs" in view) && !JSON.stringify(view).includes("n.wav"));
  });
  test("a failed finish keeps the staged file held, records why, and stops after 3 tries", async () => {
    const w = composeWorld({ composeImpl: () => { throw new ComposeError("ffmpeg exploded"); } });
    const job = STAGED_JOB();
    for (let i = 0; i < 5; i++) await composeIfNeeded({ job, redis: w.redis, deps: w.deps, cfg: w.cfg });
    assert.equal(w.composed.length, MAX_COMPOSE_ATTEMPTS);
    assert.equal(job.studio.composed_url, undefined);
    const view = publicJob(job);
    assert.equal(view.download_blocked, "virtually_staged_label_pending"); assert.equal(view.labeled, false); assert.match(view.compose_error, /ffmpeg exploded/);
  });
  test("when the composer is not switched on nothing runs and the staged file stays held", async () => {
    const w = composeWorld(); w.deps.composer = createComposer({});
    assert.equal(w.deps.composer.live, false);
    const job = STAGED_JOB();
    await composeIfNeeded({ job, redis: w.redis, deps: w.deps, cfg: w.cfg });
    assert.equal(job.studio.compose_attempts, undefined); assert.equal(publicJob(job).download_blocked, "virtually_staged_label_pending");
    await assert.rejects(() => w.deps.composer.compose({}), (e) => e.code === "compose_off");
    delete w.deps.composer; // tests and old deps with no composer at all
    await composeIfNeeded({ job, redis: w.redis, deps: w.deps, cfg: w.cfg });
  });
  test("narration is fetched from the signed receipt address; the end slate gets the saved pictures only if they match the plan", async () => {
    const w = composeWorld();
    const branding = normalizeBranding({ name: "Miguel Soza", brokerage: "Example Realty", phone: "(555) 010-0000", headshot: dataUrl(pngOf(10, 10)), logo: dataUrl(pngOf(20, 8)) });
    await setBranding(w.redis, "owner", branding);
    const slateBranding = { name: branding.name, brokerage: branding.brokerage, phone: branding.phone, colors: branding.colors, headshot_sha256: sha256(Buffer.from(branding.headshot)), logo_sha256: "0".repeat(64) };
    const job = STAGED_JOB({ compose_inputs: { narration_url: "https://blob.example/n.wav" } });
    job.studio.finishing_plan.end_slate = { position: "after_video", duration_sec: 3, branding: slateBranding };
    await composeIfNeeded({ job, redis: w.redis, deps: w.deps, cfg: w.cfg });
    const inp = w.composed[0];
    assert.equal(inp.narration.toString(), "NARRATION");
    assert.equal(inp.slate.branding.name, "Miguel Soza");
    assert.equal(inp.slate.headshot, branding.headshot); // hash matches
    assert.equal(inp.slate.logo, null); // hash does not match: dropped, not guessed
    assert.deepEqual(job.studio.finishing_plan.composer.steps, ["narration", "label", "end_slate"]);
  });
  test("a clip with only narration or only a slate (nothing staged) is also finished; one with nothing to do is not", async () => {
    const w = composeWorld();
    const plain = { id: "j", status: "succeeded", videoUrl: "https://blob.example/raw.mp4", studio: { export_metadata: { virtually_staged: false, ai_voiceover: { voice: "warm" } }, finishing_plan: { overlays: [], end_slate: null } } };
    assert.equal(needsCompose(plain), false); // demo (stub) narration has no stored audio: nothing to lay down
    plain.studio.compose_inputs = { narration_url: "https://blob.example/n.wav" };
    assert.equal(needsCompose(plain), true);
    await composeIfNeeded({ job: plain, redis: w.redis, deps: w.deps, cfg: w.cfg });
    assert.equal(w.composed[0].label, null);
    const v = publicJob({ ...plain, createdAt: NOW, duration: 8, ratio: "16:9", resolution: "720p", estimateCents: 56 });
    assert.equal(v.composed, true); assert.equal(v.download_blocked, undefined);
    assert.equal(needsCompose({ id: "x", studio: null }), false); assert.equal(needsCompose({ id: "x" }), false);
  });
  test("finishJob runs the finishing step when the render succeeds; a failure there never fails the render or its charge", async () => {
    const w = composeWorld();
    w.deps.makeBlob = () => ({ putVideo: async (p, b) => `https://blob.example/${p}` });
    w.deps.fetchBytes = async () => Buffer.from("RAW");
    const guard = createGuard(w.redis);
    const job = STAGED_JOB(); job.status = "running"; delete job.videoUrl;
    const done = await finishJob({ job, result: { status: "succeeded", videoBytes: Buffer.from("mp4") }, redis: w.redis, guard, deps: w.deps, cfg: w.cfg });
    assert.equal(done.status, "succeeded"); assert.match(done.studio.composed_url, /-final\.mp4$/);
    const w2 = composeWorld({ composeImpl: () => { throw new Error("sandbox down"); } });
    w2.deps.makeBlob = w.deps.makeBlob; w2.deps.fetchBytes = async () => Buffer.from("RAW");
    const job2 = STAGED_JOB(); job2.status = "running"; delete job2.videoUrl;
    const done2 = await finishJob({ job: job2, result: { status: "succeeded", videoBytes: Buffer.from("mp4") }, redis: w2.redis, guard: createGuard(w2.redis), deps: w2.deps, cfg: w2.cfg });
    assert.equal(done2.status, "succeeded"); assert.equal(done2.studio.composed_url, undefined); assert.match(done2.studio.compose_error, /sandbox down/);
    assert.equal(publicJob(done2).download_blocked, "virtually_staged_label_pending");
  });
  test("polling a finished-but-unfinished job retries the finishing step (and respects the attempt cap)", async () => {
    const w = composeWorld();
    w.deps.makeBlob = () => ({ putVideo: async (p) => `https://blob.example/${p}` });
    const job = STAGED_JOB(); await saveJob(w.redis, job, 1000);
    const poll = async () => { const res = mockRes(); await createVideoJobHandler(w.deps)(mockReq({ method: "GET", query: { id: job.id } }), res); return res; };
    const r = await poll();
    assert.equal(r.statusCode, 200); assert.equal(r.body.labeled, true); assert.match(r.body.video_url, /-final\.mp4$/); assert.equal(r.body.download_blocked, undefined);
    assert.equal(w.composed.length, 1);
    await poll(); assert.equal(w.composed.length, 1); // already composed: no second run
    assert.equal((await loadJob(w.redis, job.id)).studio.composed_url.endsWith("-final.mp4"), true);
  });
  test("resolveStudio carries the narration address server-side only", () => {
    const rc = signReceipt(SECRET, { t: "vo", account: "owner", script_sha256: "a", voice: "warm", lang: "en", words: 10, audio_sha256: "b", duration_sec: 4, audio_url: "https://blob.example/n.wav", iat: NOW });
    const plan = resolveStudio({ secret: SECRET, account: "owner", studio: { lang: "en", voiceover_receipt: rc }, duration: 8, ratio: "16:9", now: NOW });
    assert.deepEqual(plan.compose_inputs, { narration_url: "https://blob.example/n.wav" });
    assert.ok(!JSON.stringify(plan.export_metadata).includes("n.wav") && !JSON.stringify(plan.finishing_plan).includes("n.wav"));
    const rc2 = signReceipt(SECRET, { t: "vo", account: "owner", script_sha256: "a", voice: "warm", lang: "en", words: 10, audio_sha256: "b", duration_sec: 4, audio_url: "http://insecure.example/n.wav", iat: NOW });
    assert.equal(resolveStudio({ secret: SECRET, account: "owner", studio: { lang: "en", voiceover_receipt: rc2 }, duration: 8, ratio: "16:9", now: NOW }).compose_inputs, undefined);
  });
});

describe("composer: ffmpeg plan and Vercel Sandbox runner", () => {
  const BRAND = { name: "Miguel Soza", brokerage: "Example Realty", phone: "(555) 010-0000", email: "m@example.com", website: "https://example.com/m", colors: { primary: "#1f3a5f", accent: "#e0703c" } };
  const info = { w: 1280, h: 720, hasAudio: true };
  test("staged: the label is drawn on every frame (no enable= window), bottom-left, from a text file", () => {
    const p = planCompose({ dir: "/d", info, label: "Virtually staged" });
    const main = p.steps[0].args.join(" ");
    assert.match(main, /drawtext=fontfile=\/d\/DejaVuSans-Bold\.ttf:textfile=\/d\/label\.txt/);
    assert.doesNotMatch(main, /enable=|between\(/);
    assert.match(main, /x=\d+:y=h-th-\d+/);
    assert.deepEqual(p.textFiles, [{ name: "label.txt", text: "Virtually staged" }]);
    assert.equal(p.steps.length, 1); assert.equal(p.output, "/d/final.mp4");
  });
  test("not staged: no label at all", () => {
    const p = planCompose({ dir: "/d", info, label: null });
    assert.doesNotMatch(p.steps[0].args.join(" "), /drawtext/); assert.deepEqual(p.textFiles, []);
  });
  test("narration replaces the clip's own sound, padded, and the clip length wins (-shortest)", () => {
    const a = planCompose({ dir: "/d", info, narration: true, label: "x" }).steps[0].args;
    assert.ok(a.includes("/d/narration.wav")); assert.match(a.join(" "), /\[1:a\]aresample=48000,apad\[a\]/); assert.ok(a.includes("-shortest"));
    assert.ok(a.includes("libx264") && a.includes("aac") && a.includes("yuv420p"));
    const b = planCompose({ dir: "/d", info, narration: false }).steps[0].args;
    assert.ok(!b.includes("/d/narration.wav")); assert.ok(b.includes("-af"));
    const c = planCompose({ dir: "/d", info: { ...info, hasAudio: false }, narration: false }).steps[0].args.join(" ");
    assert.match(c, /anullsrc/);
  });
  test("end slate: 3 seconds, branded text from files, then concatenated after the main clip", () => {
    const p = planCompose({ dir: "/d", info, label: "Virtually staged", slate: { branding: BRAND, headshot: true, logo: true } });
    assert.deepEqual(p.steps.map((s) => s.what), ["main", "slate", "concat"]);
    const slate = p.steps[1].args.join(" ");
    assert.match(slate, /d=3/); assert.match(slate, /-t 3/); assert.match(slate, /overlay/); assert.ok(slate.includes("/d/headshot.img") && slate.includes("/d/logo.img"));
    assert.match(slate, /color=c=0x1f3a5f:s=1280x720/);
    assert.deepEqual(p.textFiles.map((t) => t.text), ["Virtually staged", "Miguel Soza", "Example Realty", "(555) 010-0000", "m@example.com", "example.com/m"]);
    assert.match(p.steps[2].args.join(" "), /concat=n=2:v=1:a=1/);
    assert.equal(p.steps[0].args.at(-1), "/d/main.mp4"); assert.equal(p.output, "/d/final.mp4");
  });
  test("user text never reaches the ffmpeg command line (only file paths do); light backgrounds get dark text", () => {
    const evil = { ...BRAND, name: "x':drawtext=text=pwned,movie=/etc/passwd" };
    const args = planCompose({ dir: "/d", info, slate: { branding: evil } }).steps.flatMap((s) => s.args).join(" ");
    assert.ok(!args.includes("pwned") && !args.includes("/etc/passwd"));
    assert.equal(readableOn("#ffffff"), "0x111111"); assert.equal(readableOn("#1f3a5f"), "0xffffff");
    assert.deepEqual(slateLines({ name: "A" }), [{ text: "A", big: true }]);
    assert.throws(() => planCompose({ dir: "/d", info: { w: 0, h: 0 } }), ComposeError);
  });
  test("ffprobe output parsing", () => {
    assert.deepEqual(parseProbe("video,1280,720\naudio,N/A,N/A\n"), { w: 1280, h: 720, hasAudio: true });
    assert.deepEqual(parseProbe("video,720,1280\n"), { w: 720, h: 1280, hasAudio: false });
  });
  function fakeSandbox({ hasFfmpeg = true, failStep = null } = {}) {
    const log = { commands: [], files: [], stopped: 0, createOpts: null };
    const Sandbox = { create: async (o) => { log.createOpts = o; return {
      runCommand: async (c) => {
        log.commands.push(c);
        const args = c.args || [];
        const out = (stdout, exitCode = 0) => ({ exitCode, stdout: async () => stdout, stderr: async () => (exitCode ? "boom: details" : "") });
        if (c.cmd === "bash" && args[1] && args[1].includes("command -v ffmpeg")) return out(hasFfmpeg ? "yes\n" : "no\n");
        if (c.cmd === "ffprobe") return out("video,1280,720\naudio,N/A,N/A\n");
        if (c.cmd === "ffmpeg" && failStep && args.join(" ").includes(failStep)) return out("", 1);
        return out("");
      },
      writeFiles: async (f) => { log.files.push(...f.map((x) => x.path)); },
      readFileToBuffer: async () => Buffer.alloc(5000, 2),
      stop: async () => { log.stopped++; },
    }; } };
    return { Sandbox, log };
  }
  test("runner: creates a throwaway sandbox, installs ffmpeg only when missing, runs the steps, ALWAYS stops it", async () => {
    const { Sandbox, log } = fakeSandbox({ hasFfmpeg: false });
    const out = await composeInSandbox({ Sandbox, video: Buffer.from("v"), narration: Buffer.from("n"), label: "Virtually staged", slate: { branding: BRAND, headshot: null, logo: null } });
    assert.equal(out.length, 5000); assert.equal(log.stopped, 1);
    assert.equal(log.createOpts.persistent, false); assert.equal(log.createOpts.resources.vcpus, 2); assert.equal(log.createOpts.source, undefined);
    const install = log.commands.find((c) => c.cmd === "bash" && c.args[1].includes("apt-get install"));
    assert.equal(install.sudo, true);
    assert.deepEqual(log.commands.filter((c) => c.cmd === "ffmpeg").length, 3);
    assert.ok(log.files.includes("/vercel/sandbox/in.mp4") && log.files.includes("/vercel/sandbox/narration.wav") && log.files.includes("/vercel/sandbox/DejaVuSans-Bold.ttf") && log.files.includes("/vercel/sandbox/label.txt"));
    const w2 = fakeSandbox({ hasFfmpeg: true });
    await composeInSandbox({ Sandbox: w2.Sandbox, video: Buffer.from("v"), snapshotId: "snap_123" });
    assert.ok(!w2.log.commands.some((c) => c.sudo)); assert.deepEqual(w2.log.createOpts.source, { type: "snapshot", snapshotId: "snap_123" });
  });
  test("runner: a failing ffmpeg step throws a plain error and the sandbox is still stopped", async () => {
    const { Sandbox, log } = fakeSandbox({ failStep: "concat" });
    await assert.rejects(() => composeInSandbox({ Sandbox, video: Buffer.from("v"), slate: { branding: BRAND } }), (e) => e instanceof ComposeError && /concat step failed/.test(e.message) && /boom/.test(e.message));
    assert.equal(log.stopped, 1);
    const empty = fakeSandbox();
    await assert.rejects(() => composeInSandbox({ Sandbox: empty.Sandbox, video: Buffer.alloc(0) }), /no clip/);
  });
  test("createComposer: live only with the flag, loads the sandbox lazily, passes the snapshot id", async () => {
    assert.equal(createComposer({}).live, false); assert.equal(createComposer({ AI_PROVIDERS_LIVE: "0" }).live, false);
    const { Sandbox, log } = fakeSandbox();
    const c = createComposer({ AI_PROVIDERS_LIVE: "1", COMPOSE_SNAPSHOT_ID: "snap_9" }, { loadSandbox: async () => ({ Sandbox }) });
    assert.equal(c.live, true);
    await c.compose({ video: Buffer.from("v"), label: "Virtually staged" });
    assert.deepEqual(log.createOpts.source, { type: "snapshot", snapshotId: "snap_9" });
  });
  test("the bundled label font is real", () => { assert.ok(fontBytes().length > 100_000); });

  const haveFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); execFileSync("ffprobe", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  test("REAL ffmpeg (local, free, skipped if ffmpeg is missing): narration + label + slate give a 16:9 clip 3 seconds longer, with sound", { skip: !haveFfmpeg }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-"));
    try {
      const run = (cmd, args) => execFileSync(cmd, args, { stdio: "pipe" });
      run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=1280x720:d=3:r=24", "-f", "lavfi", "-i", "sine=f=300:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", `${dir}/in.mp4`]);
      run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=500:d=2", "-ar", "24000", "-ac", "1", `${dir}/narration.wav`]);
      fs.writeFileSync(`${dir}/DejaVuSans-Bold.ttf`, fontBytes());
      const probe = parseProbe(run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "csv=p=0", `${dir}/in.mp4`]).toString());
      const plan = planCompose({ dir, info: probe, narration: true, label: "Virtually staged", slate: { branding: BRAND } });
      for (const t of plan.textFiles) fs.writeFileSync(`${dir}/${t.name}`, t.text);
      for (const s of plan.steps) run(s.cmd, s.args);
      const out = run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height,duration", "-of", "csv=p=0", plan.output]).toString();
      assert.match(out, /video,1280,720,6\.\d+/); assert.match(out, /audio,6\.\d+/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
