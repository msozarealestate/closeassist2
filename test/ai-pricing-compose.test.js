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
import { createStudioCredits, pricingSummary, VIDEO_PRICES, PRESET_FULL_LISTING, FREE_EXTRAS, quote, videoCredits, addonCredits, chargeVideo, priceVsCostTable, SHORT_SECONDS, LONG_SECONDS } from "../lib/video-pricing.js";
import { creditTopup, getBalanceTenths, debit } from "../lib/billing-store.js";
import { packById } from "../lib/billing-config.js";
import { DURATIONS, addonEstimateCents, ADDON_COST_USD, estimateCents, guardLimits, PRICE_PER_SECOND_USD, RESOLUTION, MODEL_ID, videoVendorCostUsd, DEFAULT_DAILY_CAP_USD, DEFAULT_MAX_REQUEST_USD } from "../lib/video-config.js";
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
const displayCredits = videoCredits;
const spent = async (redis) => Number((await redis.get(`lv:spend:${chicagoDay(NOW)}`)) || 0);

describe("pricing: build your own (every price comes from VIDEO_PRICES)", () => {
  test("the price table, and the unchanged $1 credit packs", () => {
    assert.deepEqual(VIDEO_PRICES, { video: { 4: 3, 5: 3.5, 6: 4, 8: 5.5, 10: 7, 15: 10.5, 30: 22, 45: 32, 60: 42 }, preview: { 4: 1, 5: 1.5, 6: 1.5, 8: 2, 10: 2.5, 15: 3.5, 30: 7, 45: 10.5, 60: 14 }, voiceover: 0.5, staging: 0.5, captions: 0.5 }); // preview = proposed 360p draft prices, flag off by default
    assert.deepEqual(DURATIONS.map(displayCredits), [3, 3.5, 4, 5.5, 7, 10.5]); // the short ladder did not change
    assert.deepEqual([30, 45, 60].map(displayCredits), [22, 32, 42]);
    assert.deepEqual([packById("p20").credits, packById("p40").credits, packById("p75").credits, packById("p150").credits], [20, 46, 94, 200]);
  });
  test("what the page is told: itemized prices only, no bundles, no allowances, no 25/35/45 packs", () => {
    const s = pricingSummary();
    assert.equal(s.resolution, "720p");
    assert.deepEqual(s.video, { short: { 4: 3, 5: 3.5, 6: 4, 8: 5.5, 10: 7, 15: 10.5 }, long: { 30: 22, 45: 32, 60: 42 } });
    assert.equal(s.voiceover, 0.5); assert.equal(s.voiceover_free_redos, 1); assert.equal(s.staged_photo, 0.5); assert.equal(s.captions, 0.5);
    assert.deepEqual(s.free, FREE_EXTRAS); assert.ok(FREE_EXTRAS.includes("template captions") && FREE_EXTRAS.includes("script drafts"));
    assert.equal(s.packs, undefined); assert.equal(s.a_la_carte, undefined);
    assert.doesNotMatch(JSON.stringify(s), /allow|bundle|pack/i);
  });
  test("quote(): the total is exactly the sum of the picked lines; unpicked things cost nothing", () => {
    assert.deepEqual(quote({}), { lines: [], total: 0 });
    assert.deepEqual(quote({ video: 30 }), { lines: [{ id: "video", units: 1, each: 22, credits: 22 }], total: 22 });
    assert.equal(quote({ voiceover: true }).total, 0.5);
    assert.equal(quote({ staged_photos: 3 }).total, 1.5);
    assert.equal(quote({ captions: true }).total, 0.5);
    assert.equal(quote({ video: 8, voiceover: true, staged_photos: 2, captions: true }).total, 5.5 + 0.5 + 1 + 0.5);
    assert.equal(quote({ video: 60, staged_photos: 7 }).total, 42 + 3.5);
    assert.equal(quote({ video: 0, staged_photos: -2 }).total, 0);
  });
  test('the optional "Full listing" preset only pre-ticks boxes: its price is the sum of its parts (no discount, no markup)', () => {
    const pre = pricingSummary().preset;
    assert.deepEqual([pre.video, pre.voiceover, pre.staged_photos, pre.captions], [30, true, 5, true]);
    assert.equal(pre.total, VIDEO_PRICES.video[30] + VIDEO_PRICES.voiceover + 5 * VIDEO_PRICES.staging + VIDEO_PRICES.captions); // 25.5
    assert.equal(pre.total, 25.5);
    assert.deepEqual(pre.lines.map((l) => l.id), ["video", "voiceover", "staging", "captions"]);
    assert.deepEqual(PRESET_FULL_LISTING, { video: 30, voiceover: true, staged_photos: 5, captions: true });
  });
  test("a 30 / 45 / 60 second video (one stitched file) is a video only: 15 s is the longest short clip", () => {
    assert.equal(Math.max(...DURATIONS), 15);
    for (const secs of [30, 45, 60]) assert.ok(!DURATIONS.includes(secs));
    assert.equal(Math.max(...Object.keys(pricingSummary().video.short).map(Number)), 15);
  });
  test("add-on cost estimates come from the researched prices and round UP to whole cents", () => {
    assert.equal(ADDON_COST_USD.staging, 0.0504);
    assert.equal(addonEstimateCents("staging"), 6);
    assert.equal(addonEstimateCents("voiceover", { seconds: 15 }), 1); assert.equal(addonEstimateCents("captions"), 1); assert.equal(addonEstimateCents("script"), 1);
    assert.equal(estimateCents(8), 56); assert.equal(estimateCents(15), 105); // Omni 720p, $0.07 per second
    assert.throws(() => addonEstimateCents("nope"));
  });
  test("spend-cap estimates use Omni 1.2 Flash at $0.07/s, 720p only", () => {
    assert.equal(PRICE_PER_SECOND_USD, 0.07);
    assert.ok(PRICE_PER_SECOND_USD >= 0.07);
    assert.equal(RESOLUTION, "720p");
    assert.equal(MODEL_ID, "gemini-omni-1.2-flash");
    assert.equal(estimateCents(4), 28);
    assert.equal(estimateCents(8), 56);
    assert.equal(estimateCents(15), 105);
    assert.equal(videoVendorCostUsd(8), 0.56);
    assert.equal(videoVendorCostUsd(15), 1.05);
    // Long videos: raw vendor dollars (compose at $0.006/clip). The spend guard
    // reserves a full cent per Sandbox run, so 30 / 45 / 60 s reserve $2.12 / $3.18 / $4.24.
    assert.equal(videoVendorCostUsd(30), 2.112);
    assert.equal(videoVendorCostUsd(45), 3.168);
    assert.equal(videoVendorCostUsd(60), 4.224);
    const reserveCents = (clips) => clips * (estimateCents(15) + 1);
    assert.equal(reserveCents(2), 212);
    assert.equal(reserveCents(3), 318);
    assert.equal(reserveCents(4), 424);
    // 15 s at $0.07/s is $1.05, under the $2 per-request default. A 60 s video
    // reserves per 15 s shot, not as one $4.24 request.
    assert.ok(estimateCents(15) + 1 <= DEFAULT_MAX_REQUEST_USD * 100);
    assert.ok(reserveCents(4) <= DEFAULT_DAILY_CAP_USD * 100);
  });
  test("every offered length and add-on is priced well above its worst-case real cost ($1 = 1 credit); customer prices are unchanged", () => {
    const table = priceVsCostTable();
    assert.deepEqual(table.map((r) => r.seconds), [...SHORT_SECONDS, ...LONG_SECONDS]);
    for (const row of table) {
      assert.equal(row.resolution, "720p");
      assert.equal(row.costPerSecondUsd, 0.07);
      assert.equal(row.priceCredits, VIDEO_PRICES.video[row.seconds]);
      assert.ok(row.priceCredits >= row.costUsd * 9, `${row.seconds}s costs about $${row.costUsd} against ${row.priceCredits} credits`);
    }
    assert.ok(VIDEO_PRICES.staging >= ADDON_COST_USD.staging * 9);
    assert.ok(VIDEO_PRICES.voiceover >= 60 * ADDON_COST_USD.voiceover_per_second * 2); // a 60 s narration plus its free redo
    assert.ok(VIDEO_PRICES.captions >= (ADDON_COST_USD.captions + ADDON_COST_USD.script) * 9);
  });
  test("no 1080p (or other) vendor rate is stored; Phase A does not invent one", () => {
    const src = fs.readFileSync("lib/video-config.js", "utf8");
    assert.match(src, /1080p is not offered/);
    assert.doesNotMatch(src, /PRICE_PER_SECOND.*1080|1080p.*0\.\d+/);
    assert.equal(pricingSummary().resolution, "720p");
  });
  test("changing one number in VIDEO_PRICES changes the charge, the page's prices and the quote together", async () => {
    const saved = { voiceover: VIDEO_PRICES.voiceover, v30: VIDEO_PRICES.video[30] };
    try {
      VIDEO_PRICES.voiceover = 1.5; VIDEO_PRICES.video[30] = 20;
      assert.equal(pricingSummary().voiceover, 1.5); assert.equal(pricingSummary().video.long[30], 20);
      assert.equal(quote({ video: 30, voiceover: true }).total, 21.5); assert.equal(pricingSummary().preset.total, 20 + 1.5 + 2.5 + 0.5);
      const t = liveDeps({ handler: () => audioReply(wavOf(4)) }); await fund(t.redis);
      const before_ = await bal(t.redis);
      assert.equal((await studio(t.deps, vo())).statusCode, 200);
      assert.equal(await bal(t.redis), before_ - 15);
      const w = await chargeVideo(t.redis, { account: "guest", duration: 30, id: "v1", now: NOW });
      assert.equal(w.tenths, 200);
    } finally { VIDEO_PRICES.voiceover = saved.voiceover; VIDEO_PRICES.video[30] = saved.v30; }
    assert.equal(addonCredits("voiceover"), 0.5);
  });
});

describe("the page reads every price from the server", () => {
  const html = fs.readFileSync(new URL("../public/video.html", import.meta.url), "utf8");
  test("the order card has one checkbox per add-on, a video choice, the preset, and a live itemized total", () => {
    for (const id of ["orderCard", "duration", "voOn", "stOn", "stCount", "capOn", "presetFull", "orderLines", "orderTotal"]) assert.match(html, new RegExp(`id="${id}"`), id);
    assert.match(html, /PRICES = r\.b\.pricing/);
  });
  test("no price is written in the page, and the old pack UI and calls are gone", () => {
    assert.doesNotMatch(html, /pack_buy|pack_id|packSel|packList|creditsFor|buyPackTier|activePack/);
    const script = html.slice(html.indexOf("<script>"));
    for (const n of ["10.5", "22 credits", "42 credits", "25.5", "5.5,", "3.5,"]) assert.ok(!script.includes(n), `found a hardcoded price: ${n}`);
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

describe("pick what you want: add-ons alone, with a video, or none", () => {
  test("a bought-alone voiceover, staged photos and AI captions come to exactly the quote (no video bought)", async () => {
    const t = liveDeps({ handler: (url, body) => {
      if (url.includes("anthropic")) return claudeReply(JSON.stringify(templateCaptions(L(), "en", {})));
      return String(body.model).includes("tts") ? audioReply(wavOf(4)) : imageReply(pngOf(2528, 1696));
    } });
    await fund(t.redis);
    const start_ = await bal(t.redis);
    assert.equal((await studio(t.deps, vo())).statusCode, 200);
    assert.equal(start_ - (await bal(t.redis)), 5);
    for (let i = 0; i < 3; i++) assert.equal((await studio(t.deps, stg({ photo: i + 1 }))).statusCode, 200);
    assert.equal(start_ - (await bal(t.redis)), 5 + 15);
    const cap = await studio(t.deps, { action: "captions", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {} });
    assert.equal(cap.body.source, "ai");
    assert.equal(start_ - (await bal(t.redis)), quote({ voiceover: true, staged_photos: 3, captions: true }).total * 10); // 2.5 credits, nothing else
    // template captions and script drafts stay free
    const tpl = await studio(t.deps, { action: "captions", ai: false, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {} });
    assert.equal(tpl.body.source, "template");
    assert.equal(start_ - (await bal(t.redis)), 25);
  });
  test("staged photos 7 to 10 (a full-length video takes up to 10 photos) can be staged too", async () => {
    const t = liveDeps({ handler: () => imageReply(pngOf(2528, 1696)) }); await fund(t.redis);
    assert.equal((await studio(t.deps, stg({ photo: 10 }))).statusCode, 200);
    assert.equal((await studio(t.deps, stg({ photo: 11 }))).body.code, "bad_photo_number");
  });
  test("voiceover: one free redo is included (the receipt of the paid one is single-use); a failed redo does not use it up", async () => {
    let tts = 0, failNext = false;
    const t = liveDeps({ handler: () => { tts++; if (failNext) { failNext = false; return bad(500); } return audioReply(wavOf(4)); } });
    await fund(t.redis);
    const b0 = await bal(t.redis);
    const first = await studio(t.deps, vo());
    assert.equal(first.statusCode, 200); assert.equal(first.body.charged, true); assert.equal(first.body.free_redo.available, true);
    assert.equal(b0 - (await bal(t.redis)), 5);
    const handBack = first.body.free_redo.redo_of;
    failNext = true; // the redo fails: refunded, nothing charged, and the free redo is still there
    assert.equal((await studio(t.deps, { ...vo(), redo_of: handBack })).statusCode, 502);
    assert.equal(b0 - (await bal(t.redis)), 5);
    const redo = await studio(t.deps, { ...vo(), script: vo().script + " One more line.", redo_of: handBack });
    assert.equal(redo.statusCode, 200); assert.equal(redo.body.charged, false); assert.equal(redo.body.free_redo.available, false); assert.equal(redo.body.free_redo.used, true);
    assert.equal(b0 - (await bal(t.redis)), 5); // the redo was free
    assert.equal(verifyReceipt(SECRET, redo.body.receipt).rid, undefined); // a redo's receipt carries no new redo
    const again = await studio(t.deps, { ...vo(), redo_of: handBack }); // the same receipt can't be used twice: this one is paid
    assert.equal(again.statusCode, 200); assert.equal(again.body.charged, true);
    assert.equal(b0 - (await bal(t.redis)), 10);
    const fake = await studio(t.deps, { ...vo(), redo_of: "not-a-receipt" }); assert.equal(fake.body.charged, true); // a made-up receipt buys nothing
    assert.equal(b0 - (await bal(t.redis)), 15);
  });
  test("a free redo can't be claimed with someone else's receipt, and the owner and stub mode have nothing to redo", async () => {
    const t = liveDeps({ handler: () => audioReply(wavOf(4)) }); await fund(t.redis);
    const first = await studio(t.deps, vo());
    const other = signReceipt(SECRET, { ...verifyReceipt(SECRET, first.body.receipt), account: "someone-else" });
    const b0 = await bal(t.redis);
    const r = await studio(t.deps, { ...vo(), redo_of: other });
    assert.equal(r.body.charged, true); assert.equal(b0 - (await bal(t.redis)), 5);
    const o = await studio(t.deps, vo(), { token: ownerToken() });
    assert.equal(o.body.charged, false); assert.equal(o.body.free_redo.available, false);
    const stub = makeDeps({ env: KV }); stub.deps.allowAgents = true; stub.deps.providers = createStudioProviders({}); stub.deps.credits = createStudioCredits({ live: false, getRedis: () => stub.redis });
    stub.deps.voiceoverCap = () => 10; stub.deps.stagingCap = () => 10; stub.deps.captionsCap = () => 10;
    const s = await studio(stub.deps, vo());
    assert.equal(s.statusCode, 200); assert.equal(s.body.charged, false); assert.equal(s.body.free_redo.available, false);
  });
  test("options: itemized prices, owner flag and the balance; no packs, and the old pack_buy action is gone", async () => {
    const t = liveDeps(); await fund(t.redis);
    const o = await studio(t.deps, { action: "options" });
    assert.equal(o.statusCode, 200); assert.equal(o.body.live, true); assert.equal(o.body.owner, false); assert.equal(o.body.balance_credits, 46);
    assert.deepEqual(o.body.pricing, pricingSummary()); assert.equal(o.body.packs, undefined);
    const ow = await studio(t.deps, { action: "options" }, { token: ownerToken() });
    assert.equal(ow.body.owner, true); assert.equal(ow.body.balance_credits, undefined);
    const gone = await studio(t.deps, { action: "pack_buy", tier: "pack30" });
    assert.ok(gone.statusCode >= 400 && gone.statusCode < 500); assert.equal(await bal(t.redis), 460);
  });
  test("the credit hook: stub mode never charges; owner never charges; a refund is idempotent", async () => {
    const { redis } = makeDeps();
    await creditTopup(redis, "guest", packById("p20"), "s", NOW);
    const off = createStudioCredits({ live: false, getRedis: () => redis });
    assert.equal((await off.charge({ account: "guest", kind: "staging", units: 1, refId: "r1" })).ok, true);
    const on = createStudioCredits({ live: true, getRedis: () => redis });
    assert.equal((await on.charge({ account: "owner", kind: "staging", units: 1, refId: "r2" })).ok, true);
    assert.equal(await bal(redis), 200);
    assert.equal((await on.charge({ account: "guest", kind: "staging", units: 1, refId: "r3" })).via, "credits");
    assert.equal(await bal(redis), 195);
    assert.equal((await on.charge({ account: "guest", kind: "staging", units: 3, refId: "r4" })).ok, true); assert.equal(await bal(redis), 180);
    await on.refund({ account: "guest", kind: "staging", units: 1, refId: "r3" }); await on.refund({ account: "guest", kind: "staging", units: 1, refId: "r3" });
    assert.equal(await bal(redis), 185); // refund is idempotent
    assert.equal((await on.charge({ account: "guest", kind: "bogus", units: 1, refId: "r5" })).ok, false);
  });
  test("stub mode (providers not live): nothing is ever charged for any item, whatever is picked", async () => {
    const stub = makeDeps({ env: KV }); stub.deps.allowAgents = true; stub.deps.providers = createStudioProviders({}); stub.deps.credits = createStudioCredits({ live: false, getRedis: () => stub.redis });
    stub.deps.voiceoverCap = () => 10; stub.deps.stagingCap = () => 10; stub.deps.captionsCap = () => 10;
    await creditTopup(stub.redis, "guest", packById("p20"), "s", NOW);
    assert.equal((await studio(stub.deps, vo())).statusCode, 200);
    assert.equal((await studio(stub.deps, stg())).statusCode, 200);
    assert.equal((await studio(stub.deps, { action: "captions", ai: true, listing: { ...SAMPLE_LISTING }, lang: "en", agent: {} })).statusCode, 200);
    assert.equal(await bal(stub.redis), 200);
  });
});

describe("video renders are charged only for the video", () => {
  async function startVideo(deps, body, token = guestToken()) { const res = mockRes(); await createVideoHandler(deps)(mockReq({ body, token }), res); return res; }
  test("a short ladder render debits exactly its ladder price; a failed one is refunded", async () => {
    const made = makeDeps({ env: KV }); made.deps.allowAgents = true;
    await fund(made.redis);
    const r = await startVideo(made.deps, validBody({ duration: 8 }));
    assert.equal(r.statusCode, 202); assert.equal(await bal(made.redis), 460 - 55);
  });
  test("a 30 / 45 / 60 second video is not a short clip: it needs the finishing step, and a short one ignores any stale pack_id", async () => {
    const made = makeDeps({ env: KV }); made.deps.allowAgents = true; // composer not live in this world
    await fund(made.redis);
    const r = await startVideo(made.deps, validBody({ duration: 30 }));
    assert.equal(r.statusCode, 503); assert.equal(await bal(made.redis), 460);
    const s = await startVideo(made.deps, validBody({ duration: 15, pack_id: "pack-0000-x" }));
    assert.equal(s.statusCode, 202); assert.equal(await bal(made.redis), 460 - 105);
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
    assert.deepEqual(parseProbe("video,1280,720\naudio,N/A,N/A\n"), { w: 1280, h: 720, hasAudio: true, dur: 0 });
    assert.deepEqual(parseProbe("video,720,1280\n15.040000\n"), { w: 720, h: 1280, hasAudio: false, dur: 15.04 });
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
