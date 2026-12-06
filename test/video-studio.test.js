// Listing Video add-ons: AI voiceover + "stage empty rooms".
// Every provider is a stub or a fake here; global fetch is replaced with a
// function that fails the test, so a real paid/network call can't sneak in.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createVideoStudioHandler } from "../api/video-studio.js";
import { createVideoHandler } from "../api/video.js";
import { normalizeListing } from "../lib/listing-facts.js";
import { SAMPLE_LISTING } from "../lib/launch-kit.js";
import { templateScript, checkScript, scriptBlocks, writeScript, wordCount } from "../lib/video-script.js";
import { VOICES, voiceById, wordBudget, voiceoverCapFrom, stagingCapFrom, captionsCapFrom, STAGED_LABEL } from "../lib/video-studio-config.js";
import { createStubProviders, createStudioProviders, silentWav } from "../lib/video-studio-providers.js";
import { imageSize, verifyStagedResult, signReceipt, verifyReceipt, sha256, stagingPrompt, STAGING_RULES } from "../lib/video-staging.js";
import { buildStudioPlan, assertLabeled, resolveStudio } from "../lib/video-export.js";
import { noopCredits, capKey } from "../lib/video-studio-http.js";
import { buildPrompt } from "../lib/video-prompt.js";
import { publicJob } from "../lib/video-http.js";
import { makeDeps, mockReq, mockRes, validBody, ownerToken, guestToken, JPEG, PNG, SECRET } from "./helpers.js";

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = () => { throw new Error("NETWORK CALL IN TEST"); }; });
after(() => { globalThis.fetch = realFetch; });

const L = () => normalizeListing(SAMPLE_LISTING);
const KV = { KV_REST_API_URL: "https://redis.example", KV_REST_API_TOKEN: "t" };

function pngOf(w, h) {
  const b = Buffer.alloc(64, 7);
  PNG.copy(b, 0, 0, 8);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
function jpegOf(w, h) {
  const b = Buffer.alloc(64, 1);
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 3]).copy(b, 0);
  return b;
}
const dataUrl = (buf, mime = "image/png") => `data:${mime};base64,${buf.toString("base64")}`;

function studioDeps({ env = {}, providers, credits, allowAgents = false, ...rest } = {}) {
  const made = makeDeps({ env: { ...KV, ...env }, ...rest });
  made.deps.allowAgents = allowAgents;
  made.deps.providers = providers || createStubProviders();
  made.deps.voiceoverCap = () => voiceoverCapFrom(made.deps.env);
  made.deps.stagingCap = () => stagingCapFrom(made.deps.env);
  made.deps.captionsCap = () => captionsCapFrom(made.deps.env);
  made.deps.credits = credits || noopCredits;
  return made;
}
async function call(deps, body, opts = {}) {
  const res = mockRes();
  await createVideoStudioHandler(deps)(mockReq({ body, ...opts }), res);
  return res;
}
const listingBody = () => ({ ...SAMPLE_LISTING });

describe("script writer", () => {
  test("template narration passes the fair-housing and facts checkers, EN and ES, every clip length", () => {
    const l = L();
    for (const lang of ["en", "es"]) for (const d of [4, 5, 6, 8, 10, 15]) {
      const s = templateScript(l, lang, d);
      assert.ok(s.length > 0);
      assert.ok(wordCount(s) <= Math.max(wordBudget(d, lang), wordCount(templateScript(l, lang, 4))), `${lang} ${d}s too long: ${s}`);
      assert.deepEqual(checkScript(s, l, { lang, durationSeconds: d }).filter((f) => f.severity === "block" || f.kind === "fair_housing"), [], `${lang} ${d}s: ${s}`);
    }
  });
  test("the narration only states what the agent entered; a short clip keeps the address, then facts", () => {
    const l = L();
    const short = templateScript(l, "en", 4);
    assert.match(short, /200 Example Lane/);
    assert.doesNotMatch(short, /sample/i);
    const long = templateScript(l, "en", 15);
    assert.match(long, /4 bedrooms/); assert.match(long, /\$389,000/); assert.match(long, /Hardwood floors/);
    assert.doesNotMatch(long, /pool|granite|view|renovat/i);
  });
  test("a listing with no features still gets a clean script", () => {
    const l = normalizeListing({ address: "5 Test St", city: "Testville", price: 200000, beds: 2 });
    const s = templateScript(l, "en", 8);
    assert.match(s, /2 bedrooms/);
    assert.deepEqual(checkScript(s, l).filter((f) => f.kind !== "length"), []);
  });
  test("checkScript flags fair-housing wording, invented facts, empty and too-long text", () => {
    const l = L();
    const ids = (t, d = 8) => checkScript(t, l, { durationSeconds: d }).map((f) => f.id);
    assert.ok(ids("A great home, perfect for families.").includes("familial"));
    assert.ok(ids("Enjoy the pool and granite counters.").includes("feature_not_in_listing"));
    assert.ok(ids("This 5 bedroom home has 3,000 sq ft.").includes("beds_mismatch"));
    assert.ok(ids("Prices up 37% this year.").includes("number_not_in_listing"));
    assert.ok(scriptBlocks(checkScript("", l)));
    assert.ok(ids(Array(80).fill("word").join(" "), 4).includes("too_long"));
    assert.equal(scriptBlocks(checkScript("200 Example Lane in Exampleton, IL. 4 bedrooms.", l)), false);
  });
  test("AI draft: accepted when clean, thrown out for fair-housing, invented facts, junk, errors, or length", async () => {
    const l = L();
    const gen = (script) => async () => JSON.stringify({ script });
    const good = await writeScript(l, { durationSeconds: 8, generate: gen("200 Example Lane in Exampleton. 4 bedrooms and 2.5 baths.") });
    assert.equal(good.source, "ai");
    for (const bad of ["Perfect for families with kids.", "Come see the new pool and the lake views.", "Priced 12% under market.", Array(60).fill("lovely").join(" ")]) {
      const r = await writeScript(l, { durationSeconds: 8, generate: gen(bad) });
      assert.equal(r.source, "template", bad);
      assert.equal(r.reason, "ai_rejected");
      assert.equal(scriptBlocks(r.flags), false);
    }
    assert.equal((await writeScript(l, { generate: async () => "not json" })).reason, "ai_bad_output");
    assert.equal((await writeScript(l, { generate: async () => { throw new Error("boom"); } })).reason, "ai_error");
    assert.equal((await writeScript(l, {})).reason, "ai_not_configured");
  });
});

describe("providers and config", () => {
  test("stubs make no network calls, return real audio, and leave the photo untouched", async () => {
    const p = createStubProviders();
    const a = await p.synthesize({ text: "Four bedrooms and two baths", language: "en-US" });
    assert.equal(a.stub, true);
    assert.equal(a.bytes.toString("ascii", 0, 4), "RIFF");
    assert.ok(a.durationSec >= 1);
    const img = { bytes: pngOf(10, 8), mime: "image/png" };
    assert.equal((await p.stage({ image: img })).bytes, img.bytes);
    const ai = JSON.parse(await p.generate({ system: "neutral Latin American Spanish. at most 20 words (it must be read in 8 seconds", user: "LISTING JSON:\n" + JSON.stringify({ listing: L() }) }));
    assert.match(ai.script, /recámaras/);
    assert.deepEqual(p.calls, { script: 1, tts: 1, stage: 1 });
  });
  test("AI_PROVIDERS_LIVE=1 builds the real adapters; with no keys they refuse (503) before sending anything; the old flag does nothing", async () => {
    const p = createStudioProviders({ AI_PROVIDERS_LIVE: "1" });
    assert.equal(p.stub, false);
    for (const f of [() => p.generate({}), () => p.synthesize({ voice: { providerVoice: "Kore" } }), () => p.stage({ image: { bytes: Buffer.alloc(4), mime: "image/png" } })]) {
      await assert.rejects(f, (e) => e.code === "provider_not_configured" && e.status === 503);
    }
    assert.equal(createStudioProviders({}).stub, true);
    assert.equal(createStudioProviders({ VIDEO_STUDIO_LIVE: "1" }).stub, true); // retired flag: stubs, never a paid call
  });
  test("silent WAV is a valid header", () => {
    const w = silentWav(2);
    assert.equal(w.readUInt32LE(40), 16000); assert.equal(w.length, 44 + 16000);
  });
  test("presets only: no clone / designed / custom voice ids exist", () => {
    assert.ok(VOICES.length >= 4);
    for (const v of VOICES) assert.match(v.providerVoice, /^[A-Z][a-z]+$/);
    for (const bad of ["voice_abc123", "voicekey_xyz", "custom", "../x"]) assert.equal(voiceById(bad), null);
  });
  test("daily cap env vars: default 10, numeric override, 0 allowed, junk falls back", () => {
    assert.equal(voiceoverCapFrom({}), 10); assert.equal(stagingCapFrom({}), 10);
    assert.equal(voiceoverCapFrom({ VIDEO_VOICEOVER_DAILY_CAP: "3" }), 3);
    assert.equal(stagingCapFrom({ VIDEO_STAGING_DAILY_CAP: "0" }), 0);
    assert.equal(stagingCapFrom({ VIDEO_STAGING_DAILY_CAP: "abc" }), 10);
    assert.equal(voiceoverCapFrom({ VIDEO_VOICEOVER_DAILY_CAP: "" }), 10);
  });
  test("image size from PNG and JPEG headers; staged result must keep the picture size", () => {
    assert.deepEqual(imageSize(pngOf(640, 480)), { w: 640, h: 480 });
    assert.deepEqual(imageSize(jpegOf(1600, 1067)), { w: 1600, h: 1067 });
    assert.equal(verifyStagedResult(pngOf(640, 480), pngOf(640, 480)).ok, true);
    assert.equal(verifyStagedResult(pngOf(640, 480), pngOf(640, 400)).code, "staged_size_changed");
    assert.equal(verifyStagedResult(pngOf(640, 480), Buffer.from("not an image at all")).code, "staged_not_image");
  });
  test("staging prompt carries every hard rule", () => {
    const p = stagingPrompt({ room: "living", style: "modern" });
    for (const w of ["movable furniture", "walls, floors", "windows", "view", "room's size", "defect"]) assert.match(p, new RegExp(w, "i"));
    assert.equal(STAGING_RULES.length, 5);
  });
});

describe("/api/video-studio: access, script, check", () => {
  test("no token 401, wrong client 403, guest 403 while agents are off, bad action 400", async () => {
    const { deps } = studioDeps();
    assert.equal((await call(deps, { action: "options" }, { token: null })).statusCode, 401);
    assert.equal((await call(deps, { action: "options" }, { client: null })).statusCode, 403);
    const g = await call(deps, { action: "options" }, { token: guestToken() });
    assert.equal(g.statusCode, 403); assert.equal(g.body.code, "owner_only");
    assert.equal((await call(deps, { action: "nope" })).body.code, "bad_action");
  });
  test("options: voices, EN/ES, rooms, rules, labels, credit prices; no dollar cost or provider detail", async () => {
    const { deps } = studioDeps();
    const r = await call(deps, { action: "options" });
    assert.equal(r.statusCode, 200);
    assert.ok(r.body.voices.length >= 4); assert.ok(r.body.languages.en && r.body.languages.es);
    assert.equal(r.body.labels.staged.en, "Virtually staged");
    assert.equal(r.body.caps.voiceover, null); // owner: uncapped
    assert.equal(r.body.stub, true);
    assert.doesNotMatch(JSON.stringify(r.body), /providerVoice|Zephyr|Kore|\$\d|cost_usd|usd/i); // credits are shown; dollar costs and vendor voice names never
  });
  test("sample is labeled; template script from typed listing facts; edited script check", async () => {
    const { deps } = studioDeps();
    const s = await call(deps, { action: "sample" });
    assert.match(s.body.label.en, /SAMPLE/);
    const r = await call(deps, { action: "script", listing: listingBody(), lang: "es", duration: 10 });
    assert.equal(r.body.source, "template");
    assert.match(r.body.script, /recámaras/);
    assert.deepEqual(r.body.flags.filter((f) => f.severity === "block"), []);
    const c = await call(deps, { action: "check", listing: listingBody(), script: "Perfect for families. Enjoy the pool.", duration: 8 });
    assert.ok(c.body.flags.some((f) => f.kind === "fair_housing"));
    assert.ok(c.body.flags.some((f) => f.id === "feature_not_in_listing"));
  });
  test("listing without address or price is a 400", async () => {
    const { deps } = studioDeps();
    assert.equal((await call(deps, { action: "script", listing: { price: 5 } })).statusCode, 400);
    assert.equal((await call(deps, { action: "script", listing: listingBody(), duration: 7 })).body.code, "bad_duration");
  });
  test("AI script: stub draft passes checks and is marked ai; a bad AI draft falls back to the template", async () => {
    const { deps, provider } = studioDeps();
    const ok = await call(deps, { action: "script", ai: true, listing: listingBody(), lang: "en", duration: 8 });
    assert.equal(ok.body.source, "ai");
    const bad = studioDeps({ providers: { ...createStubProviders(), generate: async () => JSON.stringify({ script: "A pool and lake views for young families." }) } });
    const r = await call(bad.deps, { action: "script", ai: true, listing: listingBody(), duration: 8 });
    assert.equal(r.body.source, "template"); assert.equal(r.body.reason, "ai_rejected");
    assert.equal(scriptBlocks(r.body.flags), false);
  });
});

describe("/api/video-studio: voiceover", () => {
  const vo = (over = {}) => ({ action: "voiceover", listing: listingBody(), lang: "en", duration: 8, voice: "warm", script: "200 Example Lane in Exampleton, IL. 4 bedrooms, 2.5 baths and 2,150 square feet.", ...over });
  test("happy path: checked script, preset voice, stub audio, signed receipt, no network", async () => {
    const { deps } = studioDeps();
    const r = await call(deps, vo());
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.audio.mime, "audio/wav"); assert.equal(r.body.audio.stub, true);
    assert.equal(Buffer.from(r.body.audio.base64, "base64").toString("ascii", 0, 4), "RIFF");
    assert.match(r.body.notice, /not connected/);
    const rec = verifyReceipt(SECRET, r.body.receipt);
    assert.equal(rec.t, "vo"); assert.equal(rec.voice, "warm"); assert.equal(rec.account, "owner");
    assert.equal(r.body.label.en, "AI-generated narration");
    assert.equal(deps.providers.calls.tts, 1);
  });
  test("Spanish voiceover passes es-US to the voice service", async () => {
    let seen;
    const p = { ...createStubProviders(), synthesize: async (a) => { seen = a; return createStubProviders().synthesize(a); } };
    const { deps } = studioDeps({ providers: p });
    const r = await call(deps, vo({ lang: "es", script: "200 Example Lane en Exampleton, IL. 4 recámaras y 2.5 baños." }));
    assert.equal(r.statusCode, 200);
    assert.equal(seen.language, "es-US"); assert.equal(seen.voice.providerVoice, "Sulafat");
  });
  test("script that breaks fair-housing / no-invented-facts is refused (422) before any provider call or charge", async () => {
    const charged = [];
    const { deps } = studioDeps({ credits: { charge: async (a) => { charged.push(a); return { ok: true }; }, refund: async () => {} } });
    for (const script of ["Perfect for young families near the church.", "Brand new pool and lake views, 5 bedrooms.", "", Array(90).fill("word").join(" ")]) {
      const r = await call(deps, vo({ script }));
      assert.equal(r.statusCode, 422, script); assert.equal(r.body.code, "script_flagged");
    }
    assert.equal(deps.providers.calls.tts, 0); assert.equal(charged.length, 0);
  });
  test("bad voice id (including cloned / custom ids) is a 400", async () => {
    const { deps } = studioDeps();
    for (const voice of ["voice_abc123", "voicekey_x", "Kore2"]) assert.equal((await call(deps, vo({ voice }))).body.code, "bad_voice");
    assert.equal(deps.providers.calls.tts, 0);
  });
  test("agent daily cap: allowed up to the cap, then 429; owner is never capped; cap 0 turns it off", async () => {
    const a = studioDeps({ env: { VIDEO_VOICEOVER_DAILY_CAP: "2" }, allowAgents: true });
    for (let i = 0; i < 2; i++) assert.equal((await call(a.deps, vo(), { token: guestToken() })).statusCode, 200);
    const over = await call(a.deps, vo(), { token: guestToken() });
    assert.equal(over.statusCode, 429); assert.equal(over.body.code, "daily_cap"); assert.equal(over.body.cap, 2);
    assert.equal(a.deps.providers.calls.tts, 2);
    for (let i = 0; i < 5; i++) assert.equal((await call(a.deps, vo(), { token: ownerToken() })).statusCode, 200);
    const off = studioDeps({ env: { VIDEO_VOICEOVER_DAILY_CAP: "0" }, allowAgents: true });
    assert.equal((await call(off.deps, vo(), { token: guestToken() })).statusCode, 429);
    assert.equal((await call(off.deps, vo(), { token: ownerToken() })).statusCode, 200);
    const o = await call(a.deps, { action: "options" }, { token: guestToken() });
    assert.deepEqual(o.body.caps.voiceover, { used: 2, cap: 2 });
  });
  test("default cap is 10 per agent per day", async () => {
    const a = studioDeps({ allowAgents: true });
    for (let i = 0; i < 10; i++) assert.equal((await call(a.deps, vo(), { token: guestToken() })).statusCode, 200);
    assert.equal((await call(a.deps, vo(), { token: guestToken() })).statusCode, 429);
  });
  test("agents need storage; without it nothing runs", async () => {
    const a = studioDeps({ allowAgents: true, storageOk: false });
    const r = await call(a.deps, vo(), { token: guestToken() });
    assert.equal(r.statusCode, 503); assert.equal(a.deps.providers.calls.tts, 0);
  });
  test("provider failure returns the allowance and the credits", async () => {
    const events = [];
    const p = { ...createStubProviders(), synthesize: async () => { throw new Error("tts down"); } };
    const a = studioDeps({ providers: p, allowAgents: true, env: { VIDEO_VOICEOVER_DAILY_CAP: "1" }, credits: { charge: async (x) => { events.push(["charge", x.kind, x.units]); return { ok: true }; }, refund: async (x) => { events.push(["refund", x.kind]); } } });
    const r = await call(a.deps, vo(), { token: guestToken() });
    assert.equal(r.statusCode, 502); assert.equal(r.body.refunded, true);
    assert.deepEqual(events, [["charge", "voiceover", 1], ["refund", "voiceover"]]);
    assert.equal(a.redis.kv.get([...a.redis.kv.keys()].find((k) => k.startsWith("vstudio:voiceover:"))), "0");
  });
  test("credit hook: refusal is a 402, nothing is sent, and the allowance is returned", async () => {
    const a = studioDeps({ allowAgents: true, credits: { charge: async () => ({ ok: false, error: "Out of credits." }), refund: async () => {} } });
    const r = await call(a.deps, vo(), { token: guestToken() });
    assert.equal(r.statusCode, 402); assert.equal(r.body.error, "Out of credits.");
    assert.equal(a.deps.providers.calls.tts, 0);
    assert.equal(a.redis.kv.get([...a.redis.kv.keys()].find((k) => k.startsWith("vstudio:voiceover:"))), "0");
  });
  test("live flag with no API keys: 503, allowance returned, no stub fallback", async () => {
    const a = studioDeps({ providers: createStudioProviders({ AI_PROVIDERS_LIVE: "1" }), allowAgents: true });
    const r = await call(a.deps, vo(), { token: guestToken() });
    assert.equal(r.statusCode, 503); assert.equal(r.body.code, "provider_not_configured");
  });
});

describe("/api/video-studio: stage empty rooms", () => {
  const st = (over = {}) => ({ action: "stage", photo: 1, image: { data: dataUrl(pngOf(640, 480)) }, room: "living", style: "neutral", acknowledged: true, ...over });
  test("happy path: staged copy, label, original hash, receipt, notice that the demo adds no furniture", async () => {
    const { deps } = studioDeps();
    const original = pngOf(640, 480);
    const r = await call(deps, st({ image: { data: dataUrl(original) } }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.label.en, "Virtually staged"); assert.equal(r.body.label.es, STAGED_LABEL.es);
    assert.match(r.body.label_long.en, /room itself is unchanged/);
    assert.equal(r.body.original_sha256, sha256(original)); assert.equal(r.body.originals_kept, true);
    assert.equal(r.body.staged.stub, true); assert.match(r.body.notice, /no furniture was added/);
    const rec = verifyReceipt(SECRET, r.body.receipt);
    assert.equal(rec.t, "stage"); assert.equal(rec.photo, 1); assert.equal(rec.original_sha256, sha256(original));
    assert.equal(deps.providers.calls.stage, 1);
  });
  test("the staging prompt sent to the provider carries the never-change rules", async () => {
    let seen;
    const p = { ...createStubProviders(), stage: async (a) => { seen = a; return { bytes: a.image.bytes, mime: a.image.mime, stub: true }; } };
    const { deps } = studioDeps({ providers: p });
    await call(deps, st({ room: "primary", style: "modern" }));
    assert.match(seen.prompt, /NEVER change/); assert.match(seen.prompt, /Primary bedroom/); assert.match(seen.prompt, /Modern/);
  });
  test("must acknowledge the staging terms; room, style, photo number, and image are validated", async () => {
    const { deps } = studioDeps();
    assert.equal((await call(deps, st({ acknowledged: false }))).body.code, "ack_staging");
    assert.equal((await call(deps, st({ room: "garage" }))).body.code, "bad_room");
    assert.equal((await call(deps, st({ style: "gothic" }))).body.code, "bad_style");
    assert.equal((await call(deps, st({ photo: 11 }))).body.code, "bad_photo_number");
    assert.equal((await call(deps, st({ image: { data: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" } }))).statusCode, 400);
    assert.equal(deps.providers.calls.stage, 0);
  });
  test("a result with a different picture size (or not an image) is discarded and refunded", async () => {
    for (const bytes of [pngOf(640, 400), Buffer.from("definitely not an image")]) {
      const p = { ...createStubProviders(), stage: async () => ({ bytes, mime: "image/png" }) };
      const refunds = [];
      const a = studioDeps({ providers: p, allowAgents: true, env: { VIDEO_STAGING_DAILY_CAP: "1" }, credits: { charge: async () => ({ ok: true }), refund: async (x) => refunds.push(x.kind) } });
      const r = await call(a.deps, st(), { token: guestToken() });
      assert.equal(r.statusCode, 502); assert.equal(r.body.refunded, true);
      assert.ok(["staged_size_changed", "staged_not_image"].includes(r.body.code));
      assert.deepEqual(refunds, ["staging"]);
      assert.equal(a.redis.kv.get([...a.redis.kv.keys()].find((k) => k.startsWith("vstudio:staging:"))), "0");
    }
  });
  test("agent daily staging cap (default 10, env override); owner uncapped", async () => {
    const a = studioDeps({ allowAgents: true, env: { VIDEO_STAGING_DAILY_CAP: "2" } });
    for (let i = 0; i < 2; i++) assert.equal((await call(a.deps, st(), { token: guestToken() })).statusCode, 200);
    const over = await call(a.deps, st(), { token: guestToken() });
    assert.equal(over.statusCode, 429); assert.equal(over.body.code, "daily_cap");
    for (let i = 0; i < 4; i++) assert.equal((await call(a.deps, st(), { token: ownerToken() })).statusCode, 200);
    const d = studioDeps({ allowAgents: true });
    for (let i = 0; i < 10; i++) assert.equal((await call(d.deps, st(), { token: guestToken() })).statusCode, 200);
    assert.equal((await call(d.deps, st(), { token: guestToken() })).statusCode, 429);
  });
  test("voiceover and staging caps are independent", async () => {
    const a = studioDeps({ allowAgents: true, env: { VIDEO_STAGING_DAILY_CAP: "1", VIDEO_VOICEOVER_DAILY_CAP: "1" } });
    assert.equal((await call(a.deps, st(), { token: guestToken() })).statusCode, 200);
    assert.equal((await call(a.deps, st(), { token: guestToken() })).statusCode, 429);
    const vo = await call(a.deps, { action: "voiceover", listing: listingBody(), duration: 8, voice: "warm", script: "200 Example Lane in Exampleton, IL." }, { token: guestToken() });
    assert.equal(vo.statusCode, 200);
  });
  test("cap keys roll over by America/Chicago day", () => {
    assert.notEqual(capKey("staging", "x", "2026-12-04"), capKey("staging", "x", "2026-12-05"));
  });
});

describe("export metadata, label, receipts", () => {
  const staged = [{ index: 2, original_sha256: "a".repeat(64), staged_sha256: "b".repeat(64), room: "living", style: "neutral" }];
  test("staged clip: label overlay covers the whole clip, metadata says virtually staged and originals are available", () => {
    const p = buildStudioPlan({ duration: 8, lang: "en", photos: staged });
    const o = p.finishing_plan.overlays[0];
    assert.equal(o.text, "Virtually staged"); assert.equal(o.start_sec, 0); assert.equal(o.end_sec, 8); assert.equal(o.required, true);
    const m = p.export_metadata;
    assert.equal(m.virtually_staged, true); assert.equal(m.virtual_staging.originals_available, true);
    assert.equal(m.virtual_staging.label.es, "Amueblado virtualmente");
    assert.equal(m.virtual_staging.staged_photos[0].photo, 2);
    assert.match(m.virtual_staging.scope, /Walls, floors, windows/);
    assert.equal(m.ai_generated_video, true);
    assert.equal(buildStudioPlan({ duration: 8, lang: "es", photos: staged }).finishing_plan.overlays[0].text, "Amueblado virtualmente");
  });
  test("assertLabeled rejects staged output with a missing, short, or optional label", () => {
    const base = () => buildStudioPlan({ duration: 8, photos: staged });
    const a = base(); a.finishing_plan.overlays = [];
    assert.throws(() => assertLabeled(a), (e) => e.code === "label_missing");
    const b = base(); b.finishing_plan.overlays[0].end_sec = 3;
    assert.throws(() => assertLabeled(b), (e) => e.code === "label_missing");
    const c = base(); c.finishing_plan.overlays[0].required = false;
    assert.throws(() => assertLabeled(c), (e) => e.code === "label_missing");
    const d = base(); d.export_metadata.virtual_staging.originals_available = false;
    assert.throws(() => assertLabeled(d), (e) => e.code === "metadata_missing");
  });
  test("a clip with no staged photos carries no staged label; voiceover is described as AI preset, not cloned", () => {
    const p = buildStudioPlan({ duration: 8, photos: [], voiceover: { voice: "warm", lang: "en", words: 12, duration_sec: 4.5, audio_sha256: "c".repeat(64) } });
    assert.equal(p.export_metadata.virtually_staged, false); assert.equal(p.finishing_plan.overlays.length, 0);
    assert.equal(p.export_metadata.ai_voiceover.cloned_voice, false); assert.equal(p.export_metadata.ai_voiceover.provider_voice_type, "preset");
    assert.equal(p.finishing_plan.audio_track.kind, "narration");
    const bad = buildStudioPlan({ duration: 8, photos: [] });
    bad.export_metadata.virtually_staged = true;
    assert.throws(() => assertLabeled(bad));
  });
  test("receipts: forged, other-account, expired, wrong-photo, and missing-ack are all refused", () => {
    const now = 1_796_400_000_000;
    const img = pngOf(100, 80), stagedHash = sha256(img);
    const rec = (over = {}) => signReceipt(SECRET, { t: "stage", account: "owner", photo: 1, original_sha256: "o", staged_sha256: stagedHash, room: "living", style: "neutral", iat: now, ...over });
    const run = (studio, account = "owner") => resolveStudio({ secret: SECRET, account, studio, images: [{ bytes: img }], duration: 8, ratio: "16:9", now });
    const ack = { virtual_staging: true };
    assert.ok(run({ staged: [{ photo: 1, receipt: rec() }], acknowledgements: ack }));
    assert.throws(() => run({ staged: [{ photo: 1, receipt: rec() + "0" }], acknowledgements: ack }), (e) => e.code === "bad_staging_receipt");
    assert.throws(() => run({ staged: [{ photo: 1, receipt: rec({ account: "someone" }) }], acknowledgements: ack }), (e) => e.code === "bad_staging_receipt");
    assert.throws(() => run({ staged: [{ photo: 1, receipt: rec({ iat: now - 25 * 3600 * 1000 }) }], acknowledgements: ack }), (e) => e.code === "bad_staging_receipt");
    assert.throws(() => run({ staged: [{ photo: 1, receipt: rec({ staged_sha256: "f".repeat(64) }) }], acknowledgements: ack }), (e) => e.code === "staged_mismatch");
    assert.throws(() => run({ staged: [{ photo: 2, receipt: rec() }], acknowledgements: ack }), (e) => e.code === "bad_staged_photo");
    assert.throws(() => run({ staged: [{ photo: 1, receipt: rec() }] }), (e) => e.code === "ack_staging");
    assert.equal(run({}), null);
  });
  test("narration longer than the clip is refused at export", () => {
    const now = 1_796_400_000_000;
    const vr = signReceipt(SECRET, { t: "vo", account: "owner", voice: "warm", lang: "en", words: 40, audio_sha256: "x", duration_sec: 12, iat: now });
    assert.throws(() => resolveStudio({ secret: SECRET, account: "owner", studio: { voiceover_receipt: vr }, duration: 8, ratio: "16:9", now }), (e) => e.code === "voiceover_too_long");
  });
});

describe("/api/video integration (stub provider, no paid render)", () => {
  async function stageAndStart({ tamper = false, ack = true, withVoice = false } = {}) {
    const { deps, provider } = studioDeps();
    const orig = jpegOf(800, 600);
    const s = await call(deps, { action: "stage", photo: 1, image: { data: dataUrl(orig, "image/jpeg") }, room: "living", style: "neutral", acknowledged: true });
    assert.equal(s.statusCode, 200);
    const studio = { lang: "en", staged: [{ photo: 1, receipt: s.body.receipt }], acknowledgements: ack ? { virtual_staging: true } : {} };
    if (withVoice) {
      const v = await call(deps, { action: "voiceover", listing: listingBody(), duration: 8, voice: "warm", script: "200 Example Lane in Exampleton, IL.", lang: "en" });
      studio.voiceover_receipt = v.body.receipt;
    }
    const images = [{ data: tamper ? JPEG.toString("base64") : Buffer.from(s.body.staged.base64, "base64").toString("base64") }];
    const res = mockRes();
    await createVideoHandler(deps)(mockReq({ body: validBody({ images, studio }) }), res);
    return { res, deps, provider };
  }
  test("a clip with a staged photo carries the label + metadata in the job and the prompt names the staged photo", async () => {
    const { res, provider, deps } = await stageAndStart({ withVoice: true });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.virtually_staged, true);
    assert.equal(res.body.finishing_plan.overlays[0].text, "Virtually staged");
    assert.equal(res.body.export_metadata.virtual_staging.originals_available, true);
    assert.equal(res.body.export_metadata.ai_voiceover.voice, "warm");
    assert.match(provider.calls.lastStart.prompt, /Photo 1 was virtually staged/);
    assert.match(provider.calls.lastStart.prompt, /no on-screen text|Do not add on-screen text/i);
    const job = JSON.parse(deps.makeRedis().kv.get(`lv:job:${res.body.job_id}`));
    assert.equal(job.studio.export_metadata.virtually_staged, true);
  });
  test("claiming a staged photo that isn't the staged picture is a 400 and nothing starts", async () => {
    const { res, provider } = await stageAndStart({ tamper: true });
    assert.equal(res.statusCode, 400); assert.equal(res.body.code, "staged_mismatch"); assert.equal(provider.calls.start, 0);
  });
  test("staged photos need the disclosure checkbox", async () => {
    const { res, provider } = await stageAndStart({ ack: false });
    assert.equal(res.statusCode, 400); assert.equal(res.body.code, "ack_staging"); assert.equal(provider.calls.start, 0);
  });
  test("ordinary clips are unchanged: no studio fields, same prompt", async () => {
    const { deps, provider } = studioDeps();
    const res = mockRes();
    await createVideoHandler(deps)(mockReq({ body: validBody() }), res);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.export_metadata, undefined); assert.equal(res.body.virtually_staged, undefined);
    assert.equal(provider.calls.lastStart.prompt, buildPrompt(validBody().prompt, 1));
    assert.equal(publicJob({ id: "x", status: "running", duration: 8, estimateCents: 56, createdAt: 1 }).export_metadata, undefined);
  });
});

describe("download hold for staged clips", () => {
  test("staged clip: preview allowed, download blocked and labeled=false until a composer stores composed_url", () => {
    const studio = buildStudioPlan({ duration: 8, photos: [{ index: 1, original_sha256: "a", staged_sha256: "b" }] });
    const job = { id: "x", status: "succeeded", videoUrl: "https://blob.example/raw.mp4", duration: 8, estimateCents: 56, createdAt: 1, studio };
    const v = publicJob(job);
    assert.equal(v.virtually_staged, true); assert.equal(v.labeled, false); assert.equal(v.download_blocked, "virtually_staged_label_pending");
    const done = publicJob({ ...job, studio: { ...studio, composed_url: "https://blob.example/labeled.mp4" } });
    assert.equal(done.labeled, true); assert.equal(done.video_url, "https://blob.example/labeled.mp4"); assert.equal(done.download_blocked, undefined);
  });
});
