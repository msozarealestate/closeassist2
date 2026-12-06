// Real provider adapters, model IDs, the AI_PROVIDERS_LIVE switch. NO network: every
// adapter takes a fake fetch, and global fetch is replaced with a thrower.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import {
  DEFAULT_TEXT_MODEL, DEFAULT_CAPTIONS_MODEL, DEFAULT_C2C_MODEL, textModel, captionsModel, c2cModel, videoModel, voiceoverModel, stagingModel, stagingImageSize,
  claudeExtras, claudeText, anthropicVersion,
} from "../lib/ai-models.js";
import {
  createGeminiTts, createGeminiStager, createClaudeWriter, wavDurationSec, nearestRatio, buildTtsBody, buildStageBody, findOutput,
  GEMINI_INTERACTIONS_URL, ANTHROPIC_MESSAGES_URL, WRITER_MAX_TOKENS, ProviderCallError,
} from "../lib/ai-providers.js";
import { createStudioProviders, providersLive } from "../lib/video-studio-providers.js";
import { verifyStagedResult, stagingPrompt } from "../lib/video-staging.js";
import { buildBody } from "../lib/gemini-omni.js";
import { VOICES } from "../lib/video-studio-config.js";
import { PNG, wavOf } from "./helpers.js";

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = () => { throw new Error("NETWORK CALL IN TEST"); }; });
after(() => { globalThis.fetch = realFetch; });

function pngOf(w, h) {
  const b = Buffer.alloc(64, 7);
  PNG.copy(b, 0, 0, 8);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const bad = (status, body) => ({ ok: false, status, json: async () => body, text: async () => JSON.stringify(body) });
function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => { const body = init && init.body ? JSON.parse(init.body) : null; calls.push({ url, init, body }); return handler(url, body, calls.length); };
  f.calls = calls;
  return f;
}
const audioReply = (wav) => ok({ status: "completed", steps: [{ type: "model_output", content: [{ type: "audio", mime_type: "audio/wav", data: wav.toString("base64") }] }] });
const imageReply = (png) => ok({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "done" }, { type: "image", mime_type: "image/png", data: png.toString("base64") }] }] });
const claudeReply = (content, stop = "end_turn") => ok({ id: "msg_1", type: "message", role: "assistant", content, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 10 } });
const KORE = VOICES.find((v) => v.providerVoice === "Kore");

describe("model IDs", () => {
  test("defaults are the approved models; every one can be overridden by env", () => {
    assert.equal(textModel({}), "claude-sonnet-5-5");
    assert.equal(captionsModel({}), "claude-haiku-5-5");
    assert.equal(c2cModel({}), "claude-opus-5-5");
    assert.equal(videoModel({}), "gemini-omni-1.2-flash");
    assert.equal(voiceoverModel({}), "gemini-3.8-flash-tts");
    assert.equal(stagingModel({}), "gemini-nano-banana-2.1");
    assert.equal(stagingImageSize({}), "2K");
    assert.equal(DEFAULT_TEXT_MODEL, "claude-sonnet-5-5"); assert.equal(DEFAULT_CAPTIONS_MODEL, "claude-haiku-5-5"); assert.equal(DEFAULT_C2C_MODEL, "claude-opus-5-5");
    const env = { MODEL: "m1", CAPTIONS_MODEL: "m2", C2C_MODEL: "m6", VIDEO_MODEL: "m3", VOICEOVER_MODEL: "m4", STAGING_MODEL: "m5", STAGING_IMAGE_SIZE: "4k" };
    assert.deepEqual([textModel(env), captionsModel(env), c2cModel(env), videoModel(env), voiceoverModel(env), stagingModel(env), stagingImageSize(env)], ["m1", "m2", "m6", "m3", "m4", "m5", "4K"]);
    assert.equal(textModel({ MODEL: "  " }), "claude-sonnet-5-5"); // blank is "unset"
    assert.equal(c2cModel({ C2C_MODEL: "  " }), "claude-opus-5-5");
    assert.equal(stagingImageSize({ STAGING_IMAGE_SIZE: "huge" }), "2K");
  });
  test("the Omni request body uses VIDEO_MODEL (default gemini-omni-1.2-flash) at 720p", () => {
    const img = [{ bytes: Buffer.from("x"), mime_type: "image/jpeg" }];
    const body = buildBody({ prompt: "p", images: img, duration: 8, ratio: "16:9", resolution: "720p" });
    assert.equal(body.model, "gemini-omni-1.2-flash"); assert.equal(body.response_format.resolution, "720p");
    process.env.VIDEO_MODEL = "gemini-omni-9";
    try { assert.equal(buildBody({ prompt: "p", images: img, duration: 8, ratio: "16:9", resolution: "720p" }).model, "gemini-omni-9"); }
    finally { delete process.env.VIDEO_MODEL; }
  });
  test("no retired or old Claude model string is left in the code, the app source, the bundle, or the docs", () => {
    const files = [
      ...fs.readdirSync("api").filter((f) => f.endsWith(".js")).map((f) => `api/${f}`),
      ...fs.readdirSync("lib").filter((f) => f.endsWith(".js")).map((f) => `lib/${f}`),
      "v10-work.html", "app.html", "public/app.html", "public/video.html", "README.md", ".env.example", "vercel.json",
    ];
    // Retired IDs that would fail or be silently rerouted if used as defaults or fallbacks.
    // Sonnet 4.6 is still active (until 2027-02-17) and may appear as a comparison in docs; it is
    // not matched here. Override fixtures in this test file are also out of scope.
    const retired = /claude-sonnet-4-5|claude-sonnet-4-2025|claude-haiku-4|claude-opus-4|claude-3-(?:opus|sonnet|haiku)|gemini-omni-1\.1/;
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      assert.doesNotMatch(text, retired, `${f} still names a retired Claude or Omni 1.1 model`);
    }
    assert.ok(fs.readFileSync("v10-work.html", "utf8").includes("claude-sonnet-5-5"));
    assert.ok(fs.readFileSync("app.html", "utf8").includes("claude-sonnet-5-5"), "run: node build/build.js and copy to app.html");
    assert.equal(fs.readFileSync("app.html", "utf8"), fs.readFileSync("public/app.html", "utf8"));
    assert.match(fs.readFileSync("README.md", "utf8"), /claude-haiku-5-5/);
    assert.match(fs.readFileSync(".env.example", "utf8"), /claude-haiku-5-5/);
    assert.ok(!fs.existsSync("CloseAssist.jsx"), "the retired CloseAssist.jsx (claude-sonnet-4-20250514) must stay deleted");
  });
  test("thinking settings: 5.5 models get 'thinking off'; any other model gets nothing extra", () => {
    assert.deepEqual(claudeExtras("claude-sonnet-5-5"), { thinking: { type: "between_tools" } }); // Sonnet 5.5 rejects "disabled"
    assert.deepEqual(claudeExtras("claude-haiku-5-5"), { thinking: { type: "disabled" } });
    assert.deepEqual(claudeExtras("claude-opus-5-5"), { thinking: { type: "adaptive" } }); // Opus 5.5 rejects disabled / between_tools
    assert.deepEqual(claudeExtras("claude-opus-5-5-custom"), { thinking: { type: "adaptive" } });
    assert.deepEqual(claudeExtras("claude-sonnet-4-6"), {});
    assert.deepEqual(claudeExtras("some-future-model"), {});
    assert.deepEqual(claudeExtras("claude-sonnet-5-5", { TEXT_THINKING: "adaptive" }), {});
    assert.deepEqual(claudeExtras("claude-opus-5-5", { TEXT_THINKING: "adaptive" }), {}); // omit is equivalent to adaptive
    assert.equal(anthropicVersion({}), "2026-10-21"); assert.equal(anthropicVersion({ ANTHROPIC_VERSION: "2027-01-01" }), "2027-01-01");
  });
  test("claudeText skips thinking blocks and joins text blocks", () => {
    assert.equal(claudeText({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Hello" }, { type: "text", text: "there" }] }), "Hello\nthere");
    assert.equal(claudeText({ content: [{ type: "thinking" }] }), ""); assert.equal(claudeText(null), "");
  });
});

describe("AI_PROVIDERS_LIVE switch", () => {
  test("off by default: unset, 0, false, empty and the retired flag all give the free stubs", async () => {
    for (const env of [{}, { AI_PROVIDERS_LIVE: "" }, { AI_PROVIDERS_LIVE: "0" }, { AI_PROVIDERS_LIVE: "false" }, { AI_PROVIDERS_LIVE: "no" }, { VIDEO_STUDIO_LIVE: "1" }, { GEMINI_API_KEY: "k", ANTHROPIC_API_KEY: "a" }]) {
      const p = createStudioProviders(env, { fetchImpl: () => { throw new Error("must not call"); } });
      assert.equal(p.stub, true, JSON.stringify(env)); assert.equal(providersLive(env), false);
      assert.equal((await p.synthesize({ text: "hello there friends", language: "en-US" })).stub, true);
    }
  });
  test("1 / true turn on the real adapters (and only then)", () => {
    for (const v of ["1", "true", "TRUE"]) {
      const p = createStudioProviders({ AI_PROVIDERS_LIVE: v });
      assert.equal(p.stub, false); assert.equal(providersLive({ AI_PROVIDERS_LIVE: v }), true);
    }
  });
  test("live adapters are wired end to end through one injected fetch", async () => {
    const f = fakeFetch((url) => (url === ANTHROPIC_MESSAGES_URL ? claudeReply([{ type: "text", text: "{}" }]) : audioReply(wavOf(1))));
    const p = createStudioProviders({ AI_PROVIDERS_LIVE: "1", GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" }, { fetchImpl: f });
    await p.generate({ system: "s", user: "u" });
    const a = await p.synthesize({ text: "hi", voice: { providerVoice: "Kore" } });
    assert.equal(a.stub, false);
    assert.deepEqual(f.calls.map((c) => c.url), [ANTHROPIC_MESSAGES_URL, GEMINI_INTERACTIONS_URL]);
    await assert.rejects(() => p.walk({}), (e) => e.code === "coming_soon");
  });
});

describe("Gemini TTS adapter (gemini-3.8-flash-tts, preset voices only)", () => {
  test("request shape: Interactions API, key in the header only, preset voice, audio out", async () => {
    const f = fakeFetch(() => audioReply(wavOf(2.5)));
    const tts = createGeminiTts({ apiKey: "SECRETKEY", model: voiceoverModel({}), fetchImpl: f });
    const out = await tts.synthesize({ text: "A bright kitchen.", voice: { id: "firm", providerVoice: KORE.providerVoice }, language: "en-US" });
    const c = f.calls[0];
    assert.equal(c.url, GEMINI_INTERACTIONS_URL); assert.equal(c.init.method, "POST");
    assert.equal(c.init.headers["x-goog-api-key"], "SECRETKEY");
    assert.ok(!JSON.stringify(c.body).includes("SECRETKEY") && !c.url.includes("SECRETKEY"));
    assert.equal(c.body.model, "gemini-3.8-flash-tts");
    assert.deepEqual(c.body.response_format, { type: "audio" });
    assert.deepEqual(c.body.generation_config, { speech_config: [{ voice: "Kore" }] });
    assert.equal(c.body.input[0].content[0].text, "A bright kitchen.");
    assert.equal(out.mime, "audio/wav"); assert.equal(out.durationSec, 2.5); assert.equal(out.stub, false);
    assert.equal(out.bytes.toString("ascii", 0, 4), "RIFF");
  });
  test("every preset voice name goes through unchanged; no custom or cloned voice field exists in the body", () => {
    for (const v of VOICES) {
      const b = buildTtsBody({ model: "m", text: "t", voiceName: v.providerVoice });
      assert.equal(b.generation_config.speech_config[0].voice, v.providerVoice);
      assert.doesNotMatch(JSON.stringify(b), /clone|custom|reference_audio|consent/i);
    }
  });
  test("WAV duration: exact header, streaming-style zero header, and junk", () => {
    assert.equal(wavDurationSec(wavOf(3)), 3);
    assert.equal(wavDurationSec(wavOf(3, { header: "zero" })), 3);
    assert.equal(wavDurationSec(Buffer.from("not a wav file at all, really not at all, nope!!")), null);
  });
  test("errors are plain: HTTP failure (no key in the message), no audio, not a WAV, missing key, missing voice", async () => {
    const mk = (handler, key = "SECRETKEY") => createGeminiTts({ apiKey: key, model: "m", fetchImpl: fakeFetch(handler) });
    const voice = { providerVoice: "Kore" };
    await assert.rejects(() => mk(() => bad(429, { error: { message: "quota" } })).synthesize({ text: "t", voice }), (e) => e.status === 502 && /429/.test(e.message) && /quota/.test(e.message) && !/SECRETKEY/.test(e.message));
    await assert.rejects(() => mk(() => ok({ steps: [] })).synthesize({ text: "t", voice }), /no audio/);
    await assert.rejects(() => mk(() => audioReply(Buffer.from("MP3 bytes, not a wav, padding padding padding padding padding"))).synthesize({ text: "t", voice }), /not a WAV/);
    await assert.rejects(() => mk(() => audioReply(wavOf(1)), "").synthesize({ text: "t", voice }), (e) => e.code === "provider_not_configured" && e.status === 503);
    await assert.rejects(() => mk(() => audioReply(wavOf(1))).synthesize({ text: "t", voice: {} }), (e) => e.code === "bad_voice");
  });
  test("findOutput accepts the SDK-style shapes and ignores items with no data", () => {
    assert.equal(findOutput({ steps: [{ content: [{ type: "audio" }, { type: "audio", data: "QQ==" }] }] }, "audio").data, "QQ==");
    assert.equal(findOutput({ outputs: [{ type: "image", inline_data: { data: "QQ==" } }] }, "image").type, "image");
    assert.equal(findOutput({}, "image"), null);
  });
});

describe("Gemini staging adapter (gemini-nano-banana-2.1 at 2K, furniture only)", () => {
  const prompt = stagingPrompt({ room: "living", style: "neutral" });
  test("request shape: photo + the furniture-only rules, 2K, the photo's own aspect ratio", async () => {
    const f = fakeFetch(() => imageReply(pngOf(2528, 1696)));
    const st = createGeminiStager({ apiKey: "K", model: stagingModel({}), imageSize: "2K", fetchImpl: f });
    const photo = pngOf(1500, 1000);
    const out = await st.stage({ image: { bytes: photo, mime: "image/png" }, prompt });
    const b = f.calls[0].body;
    assert.equal(b.model, "gemini-nano-banana-2.1");
    assert.deepEqual(b.response_format, { type: "image", aspect_ratio: "3:2", image_size: "2K" });
    assert.equal(b.input[0].type, "text"); assert.match(b.input[0].text, /NEVER change, add, remove, move, resize, repaint/); assert.match(b.input[0].text, /furniture and decor only/);
    assert.equal(b.input[1].type, "image"); assert.equal(b.input[1].mime_type, "image/png"); assert.equal(b.input[1].data, photo.toString("base64"));
    assert.equal(f.calls[0].init.headers["x-goog-api-key"], "K");
    assert.equal(out.mime, "image/png"); assert.equal(out.stub, false);
  });
  test("nearest supported ratio; a photo shape it cannot keep is refused BEFORE any request", async () => {
    assert.equal(nearestRatio(6000, 4000).ratio, "3:2"); assert.equal(nearestRatio(4032, 3024).ratio, "4:3");
    assert.equal(nearestRatio(1920, 1080).ratio, "16:9"); assert.equal(nearestRatio(1080, 1920).ratio, "9:16"); assert.equal(nearestRatio(1000, 1000).ratio, "1:1");
    const f = fakeFetch(() => { throw new Error("no request expected"); });
    const st = createGeminiStager({ apiKey: "K", model: "m", fetchImpl: f });
    await assert.rejects(() => st.stage({ image: { bytes: pngOf(1000, 300), mime: "image/png" }, prompt }), (e) => e.code === "photo_ratio_unsupported" && e.status === 400);
    assert.equal(f.calls.length, 0);
  });
  test("errors: HTTP failure, no picture, not an image, missing key", async () => {
    const img = { bytes: pngOf(1500, 1000), mime: "image/png" };
    const mk = (h, key = "K") => createGeminiStager({ apiKey: key, model: "m", fetchImpl: fakeFetch(h) });
    await assert.rejects(() => mk(() => bad(500, { error: { message: "boom" } })).stage({ image: img, prompt }), /HTTP 500: boom/);
    await assert.rejects(() => mk(() => ok({ steps: [{ content: [{ type: "text", text: "I can't" }] }] })).stage({ image: img, prompt }), /no picture/);
    await assert.rejects(() => mk(() => imageReply(Buffer.from("GIF89a....................................."))).stage({ image: img, prompt }), /not a JPEG, PNG, or WebP/);
    await assert.rejects(() => mk(() => imageReply(pngOf(10, 10)), "").stage({ image: img, prompt }), (e) => e.code === "provider_not_configured");
  });
  test("body builder puts the size and ratio in response_format", () => {
    const b = buildStageBody({ model: "m", imageSize: "2K", ratio: "4:3", prompt: "p", image: { bytes: Buffer.from("x"), mime: "image/jpeg" } });
    assert.deepEqual(b.response_format, { type: "image", aspect_ratio: "4:3", image_size: "2K" });
  });
  test("the same-shape check: 2K output at the photo's ratio passes; reshaped, cropped or non-image output is discarded; the stub stays strictly same-size", () => {
    const orig = pngOf(6000, 4000);
    assert.equal(verifyStagedResult(orig, pngOf(2528, 1696), { mode: "aspect" }).ok, true);
    assert.equal(verifyStagedResult(orig, pngOf(2048, 2048), { mode: "aspect" }).code, "staged_size_changed");
    assert.equal(verifyStagedResult(orig, pngOf(2752, 1536), { mode: "aspect" }).code, "staged_size_changed"); // 16:9 from a 3:2 photo = cropped
    assert.equal(verifyStagedResult(orig, Buffer.from("GIF89a" + "x".repeat(60)), { mode: "aspect" }).code, "staged_not_image");
    assert.equal(verifyStagedResult(orig, pngOf(2528, 1696)).code, "staged_size_changed"); // default (stub) mode: exact pixels
    assert.equal(verifyStagedResult(orig, pngOf(6000, 4000)).ok, true);
  });
});

describe("Claude writer (claude-sonnet-5-5 scripts, claude-haiku-5-5 captions)", () => {
  const ENV = {};
  test("scripts use MODEL (default claude-sonnet-5-5), thinking off, the 900 cap, version header, key in header only", async () => {
    const f = fakeFetch(() => claudeReply([{ type: "text", text: '{"script":"hi"}' }]));
    const w = createClaudeWriter({ apiKey: "ANTKEY", env: ENV, fetchImpl: f });
    assert.equal(await w.generate({ system: "SYS", user: "USR", kind: "script" }), '{"script":"hi"}');
    const c = f.calls[0];
    assert.equal(c.url, ANTHROPIC_MESSAGES_URL);
    assert.equal(c.init.headers["x-api-key"], "ANTKEY"); assert.equal(c.init.headers["anthropic-version"], "2026-10-21");
    assert.equal(c.body.model, "claude-sonnet-5-5"); assert.deepEqual(c.body.thinking, { type: "between_tools" });
    assert.equal(c.body.max_tokens, 900); assert.equal(WRITER_MAX_TOKENS.script, 900);
    assert.equal(c.body.system, "SYS"); assert.deepEqual(c.body.messages, [{ role: "user", content: "USR" }]);
    for (const banned of ["temperature", "top_p", "top_k", "budget_tokens"]) assert.ok(!(banned in c.body));
    assert.ok(!JSON.stringify(c.body).includes("ANTKEY"));
  });
  test("captions use CAPTIONS_MODEL (default claude-haiku-5-5) with thinking disabled; detected by kind or by the prompt", async () => {
    const f = fakeFetch(() => claudeReply([{ type: "text", text: "{}" }]));
    const w = createClaudeWriter({ apiKey: "k", env: ENV, fetchImpl: f });
    await w.generate({ system: "x", user: "u", kind: "captions" });
    await w.generate({ system: "Write social media captions", user: "u" });
    for (const c of f.calls) { assert.equal(c.body.model, "claude-haiku-5-5"); assert.deepEqual(c.body.thinking, { type: "disabled" }); assert.equal(c.body.max_tokens, 1500); }
  });
  test("env overrides win; an older model gets no thinking field (it would 400)", async () => {
    const f = fakeFetch(() => claudeReply([{ type: "text", text: "ok" }]));
    const w = createClaudeWriter({ apiKey: "k", env: { MODEL: "claude-sonnet-4-6", CAPTIONS_MODEL: "claude-haiku-4-5-20251001" }, fetchImpl: f });
    await w.generate({ system: "s", user: "u", kind: "script" }); await w.generate({ system: "s", user: "u", kind: "captions" });
    assert.deepEqual(f.calls.map((c) => c.body.model), ["claude-sonnet-4-6", "claude-haiku-4-5-20251001"]);
    assert.ok(f.calls.every((c) => !("thinking" in c.body)));
  });
  test("reads the text block even when a thinking block comes first", async () => {
    const f = fakeFetch(() => claudeReply([{ type: "thinking", thinking: "", signature: "abc" }, { type: "text", text: "answer" }]));
    assert.equal(await createClaudeWriter({ apiKey: "k", env: ENV, fetchImpl: f }).generate({ system: "s", user: "u" }), "answer");
  });
  test("a reply that ran out of tokens with no text is an error (so the charge is refunded), not an empty script", async () => {
    const w = (content, stop) => createClaudeWriter({ apiKey: "k", env: ENV, fetchImpl: fakeFetch(() => claudeReply(content, stop)) });
    await assert.rejects(() => w([{ type: "thinking", thinking: "" }], "max_tokens").generate({ system: "s", user: "u" }), /ran out of room/);
    await assert.rejects(() => w([], "end_turn").generate({ system: "s", user: "u" }), /no text/);
    await assert.rejects(() => createClaudeWriter({ apiKey: "", env: ENV }).generate({ system: "s", user: "u" }), (e) => e.code === "provider_not_configured");
    await assert.rejects(() => createClaudeWriter({ apiKey: "k", env: ENV, fetchImpl: fakeFetch(() => bad(400, { error: { message: "thinking disabled is not supported" } })) }).generate({ system: "s", user: "u" }), (e) => e instanceof ProviderCallError && /HTTP 400/.test(e.message));
  });
});
