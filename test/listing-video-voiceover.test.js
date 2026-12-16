// ElevenLabs AI voiceover for Listing Video (flag LISTING_VIDEO_VOICEOVER_ENABLED).
// Mocks only: ElevenLabs is a fake fetch, global fetch fails the test, and no
// paid call (ElevenLabs, Gemini, Claude, Omni) can sneak in.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createVideoStudioHandler } from "../api/video-studio.js";
import { SAMPLE_LISTING } from "../lib/launch-kit.js";
import { createStubProviders } from "../lib/video-studio-providers.js";
import { voiceoverCapFrom, stagingCapFrom, captionsCapFrom, VOICEOVER_LABEL } from "../lib/video-studio-config.js";
import { noopCredits } from "../lib/video-studio-http.js";
import { verifyReceipt } from "../lib/video-staging.js";
import { resolveStudio } from "../lib/video-export.js";
import { planCompose } from "../lib/video-compose.js";
import { publicPreview } from "../lib/video-preview.js";
import {
  voiceoverEnabled, elevenLabsConfigured, ELEVENLABS_VOICES, ELEVENLABS_MODEL,
  createElevenLabsTts, mp3DurationSec, estimateDurationSec,
  loudnormFilter, narrationAudioFilter, NARRATION_LOUDNESS, CUSTOM_VOICE_ID_ENABLED,
} from "../lib/elevenlabs-tts.js";
import { makeDeps, mockReq, mockRes, guestToken, SECRET } from "./helpers.js";

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = () => { throw new Error("NETWORK CALL IN TEST"); }; });
after(() => { globalThis.fetch = realFetch; });

const KV = { KV_REST_API_URL: "https://redis.example", KV_REST_API_TOKEN: "t" };
const FLAG_ON = { LISTING_VIDEO_VOICEOVER_ENABLED: "1" };
const KEY = "test-elevenlabs-key-not-real";

// A minimal valid MPEG-1 Layer III stream: 128 kbps, 44.1 kHz frames of
// 417 bytes, each 1152 samples (~26.1 ms). 200 frames ≈ 5.2 s.
function fakeMp3(frames = 200) {
  const frame = Buffer.alloc(417, 0);
  frame.writeUInt32BE(0xfffb9000, 0); // sync, MPEG1, Layer III, 128k, 44.1k
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

function studioDeps({ env = {}, providers, credits, allowAgents = false, elevenLabsTts, fetchImpl, ...rest } = {}) {
  const made = makeDeps({ env: { ...KV, ...env }, ...rest });
  made.deps.allowAgents = allowAgents;
  made.deps.providers = providers || createStubProviders();
  made.deps.voiceoverCap = () => voiceoverCapFrom(made.deps.env);
  made.deps.stagingCap = () => stagingCapFrom(made.deps.env);
  made.deps.captionsCap = () => captionsCapFrom(made.deps.env);
  made.deps.credits = credits || noopCredits;
  if (elevenLabsTts) made.deps.elevenLabsTts = elevenLabsTts;
  if (fetchImpl) made.deps.fetchImpl = fetchImpl;
  const uploads = [];
  made.deps.makeBlob = () => ({
    putVideo: async (path) => `https://blob.example/${path}`,
    putAsset: async (path, bytes, mime) => { uploads.push({ path, bytes, mime }); return `https://blob.example/${path}`; },
  });
  made.uploads = uploads;
  return made;
}
async function call(deps, body, opts = {}) {
  const res = mockRes();
  await createVideoStudioHandler(deps)(mockReq({ body, ...opts }), res);
  return res;
}
const listingBody = () => ({ ...SAMPLE_LISTING });
const vo = (over = {}) => ({
  action: "voiceover", listing: listingBody(), lang: "en", duration: 8,
  voice: "el-warm", script: "200 Example Lane in Exampleton, IL. 4 bedrooms, 2.5 baths and 2,150 square feet.",
  ...over,
});
const liveProviders = (over = {}) => ({ ...createStubProviders(), stub: false, ...over });

describe("elevenlabs provider module", () => {
  test("flag reading: off unless exactly 1/true", () => {
    for (const v of [undefined, "", "0", "false", "yes", "on"]) {
      assert.equal(voiceoverEnabled({ LISTING_VIDEO_VOICEOVER_ENABLED: v }), false, String(v));
    }
    for (const v of ["1", "true", "TRUE", " 1 "]) {
      assert.equal(voiceoverEnabled({ LISTING_VIDEO_VOICEOVER_ENABLED: v }), true, v);
    }
    assert.equal(elevenLabsConfigured({}), false);
    assert.equal(elevenLabsConfigured({ ELEVENLABS_API_KEY: "  " }), false);
    assert.equal(elevenLabsConfigured({ ELEVENLABS_API_KEY: KEY }), true);
    assert.equal(CUSTOM_VOICE_ID_ENABLED, false);
    assert.equal(ELEVENLABS_VOICES.length, 4);
  });

  test("mocked call: right voice id, model, text; key only in header; MP3 duration measured", async () => {
    let seen;
    const tts = createElevenLabsTts({
      apiKey: KEY,
      fetchImpl: async (url, init) => {
        seen = { url, init };
        return { ok: true, status: 200, arrayBuffer: async () => fakeMp3(200) };
      },
    });
    const out = await tts.synthesize({ text: "Hola, bienvenidos a esta casa.", voice: { id: "el-clear" }, language: "es-US" });
    assert.match(seen.url, /\/v1\/text-to-speech\/pNInz6obpgDQGcFmaJgB\?output_format=mp3_44100_128$/);
    assert.equal(seen.init.headers["xi-api-key"], KEY);
    const body = JSON.parse(seen.init.body);
    assert.equal(body.model_id, ELEVENLABS_MODEL);
    assert.equal(body.text, "Hola, bienvenidos a esta casa.");
    // multilingual_v2 infers EN/ES from the text; language_code is not sent.
    assert.equal("language_code" in body, false);
    assert.equal(JSON.stringify(body).includes(KEY), false);
    assert.equal(out.mime, "audio/mpeg");
    assert.equal(out.provider, "elevenlabs");
    assert.equal(out.stub, false);
    assert.ok(Math.abs(out.durationSec - 5.2) < 0.2, `duration ${out.durationSec}`);
    assert.equal(out.durationEstimated, false);
  });

  test("unknown voice and missing key refuse before any fetch; errors never echo key or body", async () => {
    let fetches = 0;
    const fetchImpl = async () => { fetches++; return { ok: false, status: 500, body: { cancel: async () => {} } }; };
    const tts = createElevenLabsTts({ apiKey: KEY, fetchImpl });
    await assert.rejects(() => tts.synthesize({ text: "hi", voice: { id: "custom-voice-id-1234" } }),
      (e) => e.code === "bad_voice" && e.status === 400);
    assert.equal(fetches, 0);
    const noKey = createElevenLabsTts({ fetchImpl });
    await assert.rejects(() => noKey.synthesize({ text: "hi", voice: { id: "el-warm" } }),
      (e) => e.code === "voiceover_not_configured" && e.status === 503);
    assert.equal(fetches, 0);
    await assert.rejects(() => tts.synthesize({ text: "hi", voice: { id: "el-warm" } }),
      (e) => e.code === "provider_failed" && !e.message.includes(KEY));
    const unauthorized = createElevenLabsTts({
      apiKey: KEY,
      fetchImpl: async () => ({ ok: false, status: 401, body: { cancel: async () => {} } }),
    });
    await assert.rejects(() => unauthorized.synthesize({ text: "hi", voice: { id: "el-warm" } }),
      (e) => e.code === "voiceover_not_configured" && e.status === 503);
  });

  test("mp3 duration parser + word-count fallback estimate", () => {
    assert.ok(Math.abs(mp3DurationSec(fakeMp3(100)) - 2.6) < 0.2);
    assert.equal(mp3DurationSec(Buffer.from("not audio at all")), null);
    assert.equal(mp3DurationSec(null), null);
    assert.ok(estimateDurationSec("one two three four five six seven eight nine ten", "en-US") > 3);
  });

  test("leveling helper targets -16 LUFS / -1.5 dBTP with silence padding", () => {
    assert.equal(NARRATION_LOUDNESS.integratedLufs, -16);
    assert.equal(NARRATION_LOUDNESS.truePeakDbtp, -1.5);
    assert.match(loudnormFilter(), /loudnorm=I=-16:TP=-1\.5/);
    assert.match(narrationAudioFilter(), /aresample=48000,loudnorm=I=-16:TP=-1\.5:LRA=11,apad/);
    const info = { w: 1280, h: 720, hasAudio: true };
    const leveled = planCompose({ info, narration: true, narrationLeveling: true });
    assert.match(JSON.stringify(leveled.steps), /loudnorm=I=-16:TP=-1\.5/);
    const plain = planCompose({ info, narration: true });
    assert.doesNotMatch(JSON.stringify(plain.steps), /loudnorm/);
    assert.match(JSON.stringify(plain.steps), /aresample=48000,apad/);
    // Pack stitch path levels too.
    const clips = [{ w: 1280, h: 720, dur: 15 }, { w: 1280, h: 720, dur: 15 }];
    const pack = planCompose({ info, clips, narration: true, narrationLeveling: true });
    assert.match(JSON.stringify(pack.steps), /loudnorm=I=-16:TP=-1\.5/);
  });
});

describe("/api/video-studio: ElevenLabs voiceover", () => {
  test("flag off (unset/0/false): no ElevenLabs voices in options, EL voice id rejected, today unchanged", async () => {
    for (const env of [{}, { LISTING_VIDEO_VOICEOVER_ENABLED: "0" }, { LISTING_VIDEO_VOICEOVER_ENABLED: "false" }]) {
      const { deps } = studioDeps({ env });
      const o = await call(deps, { action: "options" });
      assert.equal(o.statusCode, 200);
      assert.equal("elevenlabs" in o.body, false);
      assert.equal(o.body.voices.some((v) => v.id.startsWith("el-")), false);
      assert.doesNotMatch(JSON.stringify(o.body), /ElevenLabs|21m00Tcm/);
      const r = await call(deps, vo());
      assert.equal(r.statusCode, 400);
      assert.equal(r.body.code, "bad_voice");
      assert.equal(deps.providers.calls.tts, 0);
      const ok = await call(deps, vo({ voice: "warm" }));
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.body.audio.stub, true);
    }
  });

  test("flag on: options lists ElevenLabs presets plus existing voices, no provider ids or key", async () => {
    const { deps } = studioDeps({ env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY } });
    const o = await call(deps, { action: "options" });
    assert.equal(o.body.elevenlabs.configured, true);
    assert.equal(o.body.elevenlabs.voices.length, 4);
    assert.ok(o.body.voices.some((v) => v.id === "el-warm" && /ElevenLabs/.test(v.label.en) && /ElevenLabs/.test(v.label.es)));
    assert.ok(o.body.voices.some((v) => v.id === "warm"));
    assert.doesNotMatch(JSON.stringify(o.body), /21m00Tcm|pNInz6ob|test-elevenlabs-key/);
    assert.equal(o.body.labels.voiceover.en, VOICEOVER_LABEL.en);
  });

  test("flag on, key missing, providers live: 503 not configured, nothing sent/charged, cap unused", async () => {
    const events = [];
    const a = studioDeps({
      env: { ...FLAG_ON }, providers: liveProviders(), allowAgents: true,
      credits: { charge: async (x) => { events.push(["charge", x.kind]); return { ok: true }; }, refund: async () => events.push(["refund"]) },
    });
    const r = await call(a.deps, vo(), { token: guestToken() });
    assert.equal(r.statusCode, 503);
    assert.equal(r.body.code, "voiceover_not_configured");
    assert.deepEqual(events, []);
    assert.equal([...a.redis.kv.keys()].filter((k) => k.startsWith("vstudio:voiceover:")).length, 0);
    const o = await call(a.deps, { action: "options" }, { token: guestToken() });
    assert.equal(o.body.elevenlabs.configured, false);
    assert.match(o.body.elevenlabs.not_configured_label.en, /not configured/);
    assert.match(o.body.elevenlabs.not_configured_label.es, /no está configurada/);
  });

  test("flag on but AI_PROVIDERS_LIVE off: free stub runs, no ElevenLabs call, nothing charged", async () => {
    let fetches = 0;
    const events = [];
    const { deps } = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY },
      fetchImpl: async () => { fetches++; throw new Error("should not fetch"); },
      credits: { charge: async (x) => { events.push(x.kind); return { ok: true }; }, refund: async () => {} },
    });
    const r = await call(deps, vo());
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.audio.stub, true);
    assert.equal(r.body.charged, false);
    assert.equal(fetches, 0);
    assert.equal(deps.providers.calls.tts, 1);
  });

  test("flag on + live + key: ElevenLabs narration, receipt carries MP3 address, composer input resolves", async () => {
    let seen;
    const a = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers: liveProviders(), allowAgents: true,
      fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true, status: 200, arrayBuffer: async () => fakeMp3(200) }; },
    });
    const r = await call(a.deps, vo({ lang: "es", script: "200 Example Lane en Exampleton, IL. 4 recámaras y 2.5 baños." }), { token: guestToken() });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.audio.mime, "audio/mpeg");
    assert.equal(r.body.provider, "elevenlabs");
    assert.equal(r.body.label.en, "AI-generated narration");
    assert.match(seen.url, /21m00Tcm4TlvDq8ikWAM/);
    assert.equal(seen.init.headers["xi-api-key"], KEY);
    assert.doesNotMatch(JSON.stringify(r.body), /test-elevenlabs-key/);
    assert.equal(a.uploads.length, 1);
    assert.match(a.uploads[0].path, /\.mp3$/);
    assert.equal(a.uploads[0].mime, "audio/mpeg");
    const rec = verifyReceipt(SECRET, r.body.receipt);
    assert.equal(rec.voice, "el-warm");
    assert.equal(rec.provider, "elevenlabs");
    assert.match(rec.audio_url, /\.mp3$/);
    // The finished video gets the narration through compose_inputs (single
    // clip and pack lengths alike).
    for (const duration of [8, 30]) {
      const resolved = resolveStudio({
        secret: SECRET, account: rec.account, duration, ratio: "16:9", now: a.deps.now(),
        studio: { voiceover_receipt: r.body.receipt },
      });
      assert.equal(resolved.compose_inputs.narration_url, rec.audio_url);
      assert.equal(resolved.export_metadata.ai_voiceover.voice, "el-warm");
      assert.equal(resolved.export_metadata.ai_voiceover.label.en, "AI-generated narration");
    }
  });

  test("unknown voice and custom voice id while off: 400 before any provider call or charge", async () => {
    const events = [];
    const a = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers: liveProviders(), allowAgents: true,
      fetchImpl: async () => { throw new Error("should not fetch"); },
      credits: { charge: async (x) => { events.push(x.kind); return { ok: true }; }, refund: async () => {} },
    });
    for (const over of [{ voice: "el-nope" }, { voice: "warm", custom_voice_id: "AbCdEfGh12345678" }, { custom_voice_id: "bad id!" }]) {
      const r = await call(a.deps, vo(over), { token: guestToken() });
      assert.equal(r.statusCode, 400, JSON.stringify(over));
      assert.equal(r.body.code, "bad_voice");
    }
    assert.deepEqual(events, []);
  });

  test("script drafting timed to clip and pack lengths, EN and ES; flagged script refused pre-call", async () => {
    const { deps } = studioDeps({ env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY } });
    for (const [lang, duration] of [["en", 8], ["es", 15], ["en", 30], ["es", 60]]) {
      const r = await call(deps, { action: "script", listing: listingBody(), lang, duration });
      assert.equal(r.statusCode, 200);
      assert.ok(r.body.words <= r.body.word_budget, `${lang} ${duration}s: ${r.body.words}/${r.body.word_budget}`);
      assert.ok(r.body.word_budget > 0);
    }
    const pack = await call(deps, { action: "script", listing: listingBody(), lang: "en", duration: 60 });
    const clip = await call(deps, { action: "script", listing: listingBody(), lang: "en", duration: 8 });
    assert.ok(pack.body.word_budget > clip.body.word_budget * 3);

    let fetches = 0;
    const events = [];
    const a = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers: liveProviders(), allowAgents: true,
      fetchImpl: async () => { fetches++; throw new Error("should not fetch"); },
      credits: { charge: async (x) => { events.push(x.kind); return { ok: true }; }, refund: async () => {} },
    });
    const bad = await call(a.deps, vo({ script: "Perfect for young families near the church, with a brand new pool." }), { token: guestToken() });
    assert.equal(bad.statusCode, 422);
    assert.equal(bad.body.code, "script_flagged");
    assert.equal(fetches, 0);
    assert.deepEqual(events, []);
  });

  test("credits: charged once, one free redo, refunded once on failure and on too-long; owner exempt", async () => {
    const events = [];
    const credits = {
      charge: async (x) => { events.push(["charge", x.kind, x.units]); return { ok: true }; },
      refund: async (x) => { events.push(["refund", x.kind, x.units]); },
    };
    const okFetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => fakeMp3(200) });
    const a = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers: liveProviders(), allowAgents: true,
      fetchImpl: okFetch, credits,
    });
    const first = await call(a.deps, vo(), { token: guestToken() });
    assert.equal(first.statusCode, 200, JSON.stringify(first.body));
    assert.equal(first.body.charged, true);
    assert.equal(first.body.free_redo.available, true);
    const redo = await call(a.deps, vo({ redo_of: first.body.free_redo.redo_of }), { token: guestToken() });
    assert.equal(redo.statusCode, 200, JSON.stringify(redo.body));
    assert.equal(redo.body.charged, false);
    assert.deepEqual(events, [["charge", "voiceover", 1]]);

    // Provider failure: refunded once.
    events.length = 0;
    const b = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers: liveProviders(), allowAgents: true,
      fetchImpl: async () => ({ ok: false, status: 500, body: { cancel: async () => {} } }), credits,
    });
    const failed = await call(b.deps, vo(), { token: guestToken() });
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.body.refunded, true);
    assert.deepEqual(events, [["charge", "voiceover", 1], ["refund", "voiceover", 1]]);

    // Narration longer than the video + 0.5 s: refused and refunded.
    events.length = 0;
    const c = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers: liveProviders(), allowAgents: true,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => fakeMp3(600) }), credits,
    });
    const long = await call(c.deps, vo(), { token: guestToken() });
    assert.equal(long.statusCode, 422);
    assert.equal(long.body.code, "voiceover_too_long");
    assert.deepEqual(events, [["charge", "voiceover", 1], ["refund", "voiceover", 1]]);

    // Owner: no charge recorded as charged.
    const d = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers: liveProviders(),
      fetchImpl: okFetch, credits: noopCredits,
    });
    const owner = await call(d.deps, vo());
    assert.equal(owner.statusCode, 200, JSON.stringify(owner.body));
    assert.equal(owner.body.charged, false);
  });

  test("existing Gemini voice still routes to the existing provider when the flag is on", async () => {
    let geminiCalls = 0, fetches = 0;
    const providers = liveProviders({
      synthesize: async () => { geminiCalls++; return { bytes: Buffer.from("wav"), mime: "audio/wav", durationSec: 4, provider: "gemini", stub: false }; },
    });
    const a = studioDeps({
      env: { ...FLAG_ON, ELEVENLABS_API_KEY: KEY }, providers, allowAgents: true,
      fetchImpl: async () => { fetches++; throw new Error("should not fetch"); },
    });
    const r = await call(a.deps, vo({ voice: "warm" }), { token: guestToken() });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(geminiCalls, 1);
    assert.equal(fetches, 0);
    assert.match(a.uploads[0].path, /\.wav$/);
  });
});

describe("previews with narration", () => {
  const jobWithNarration = (over = {}) => ({
    id: "job-0000-0001", account: "owner", kind: "preview", status: "succeeded",
    duration: 8, ratio: "16:9", previewUrl: "https://blob.example/preview.mp4",
    previewStitched: false, createdAt: 1, estimateCents: 18,
    studio: { compose_inputs: { narration_url: "https://blob.example/narration.mp3" } },
    ...over,
  });

  test("single-clip preview returns narration alongside only when the flag is on", () => {
    const on = publicPreview(jobWithNarration(), { env: FLAG_ON });
    assert.equal(on.narration_url, "https://blob.example/narration.mp3");
    assert.equal(on.narration_label.en, "AI-generated narration");
    assert.equal(on.download_blocked, "preview_not_deliverable");
    assert.equal(on.video_url, null);
    const off = publicPreview(jobWithNarration(), { env: {} });
    assert.equal("narration_url" in off, false);
    const noNarration = publicPreview(jobWithNarration({ studio: null }), { env: FLAG_ON });
    assert.equal("narration_url" in noNarration, false);
  });

  test("stitched preview carries narration inside the stitch; without flag it stays plain", async () => {
    const { advancePreviewJob } = await import("../lib/video-preview.js");
    const { MemoryRedis } = await import("./helpers.js");
    async function runStitch(env) {
      const redis = new MemoryRedis();
      const composeCalls = [];
      const deps = {
        env, now: () => 1_796_400_000_000,
        makeRedis: () => redis,
        makeBlob: () => ({ putVideo: async (p) => `https://blob.example/${p}`, putAsset: async (p) => `https://blob.example/${p}` }),
        makeProvider: () => ({ getJob: async () => ({ status: "running" }) }),
        fetchBytes: async (url) => Buffer.from(url.includes("narration") ? "mp3bytes" : "mp4bytes"),
        composer: { live: true, compose: async (inputs) => { composeCalls.push(inputs); return Buffer.from("stitched"); } },
      };
      const job = {
        id: "job-0000-0002", account: "owner", kind: "preview", status: "running",
        duration: 30, ratio: "16:9", createdAt: deps.now(), estimateCents: 100,
        studio: { compose_inputs: { narration_url: "https://blob.example/narration.mp3" } },
        pack: {
          seconds: 30, n: 2, chain: false, main: 29, direction: "push in", staged: [], compose_attempts: 0,
          clips: [0, 1].map((i) => ({ i, status: "succeeded", own: [i], photos: [], url: `https://blob.example/clip${i}.mp4` })),
        },
      };
      const out = await advancePreviewJob({ job, redis, deps, cfg: { ok: true } });
      assert.equal(out.status, "succeeded");
      assert.equal(out.previewStitched, true);
      return composeCalls[0];
    }
    const withNarration = await runStitch({ ...FLAG_ON });
    assert.equal(withNarration.narration.toString(), "mp3bytes");
    assert.equal(withNarration.label, null);
    assert.equal(withNarration.slate, null);
    const plain = await runStitch({});
    assert.equal(plain.narration, null);
  });
});
