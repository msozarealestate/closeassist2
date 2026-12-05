// LIVE provider adapters for the Listing Video add-ons. They sit behind the same
// small interfaces as the free stubs in lib/video-studio-providers.js and are
// ONLY built when AI_PROVIDERS_LIVE=1 (see createStudioProviders). Every network
// call goes through an injectable `fetchImpl`, so tests use fakes and never reach
// a paid API.
//
//   Voiceover  Gemini TTS (model VOICEOVER_MODEL, default gemini-3.8-flash-tts), PRESET voices only
//   Staging    Gemini image edit (STAGING_MODEL, default gemini-nano-banana-2.1) at 2K, furniture-only prompt
//   Writing    Claude (MODEL for scripts, CAPTIONS_MODEL for captions)
//
// The Gemini request shapes follow the Interactions API docs read on 2026-12-05.
// The raw REST RESPONSE shape for audio/image output is not spelled out there, so
// the parsers accept the shapes the SDK documents (steps[].content[] items with a
// base64 `data`) and fail with a clear message instead of guessing. First live
// call = a smoke test; see docs/AI_PROVIDERS.md.
import { videoModel, voiceoverModel, stagingModel, stagingImageSize, captionsModel, textModel, claudeExtras, anthropicVersion, claudeText } from "./ai-models.js";
import { imageSize } from "./video-staging.js";
import { sniffImageType } from "./video-validate.js";

export const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

export class ProviderConfigError extends Error {
  constructor(message) { super(message); this.code = "provider_not_configured"; this.status = 503; }
}
export class ProviderCallError extends Error {
  constructor(message, code = "provider_failed", status = 502) { super(message); this.code = code; this.status = status; }
}

async function httpError(where, res) {
  let detail = "";
  try { const j = await res.json(); detail = (j && j.error && (j.error.message || j.error)) || JSON.stringify(j); }
  catch { try { detail = await res.text(); } catch { detail = ""; } }
  detail = String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 300);
  // Keys are only ever sent in headers; vendors do not echo them, and we never log headers.
  return new ProviderCallError(`${where} returned HTTP ${res.status}${detail ? ": " + detail : ""}`);
}

// First item of `type` (with base64 data) in an Interactions response.
export function findOutput(data, type) {
  const scan = (items) => { for (const it of items || []) if (it && it.type === type && (it.data || (it.inline_data && it.inline_data.data))) return it; return null; };
  for (const step of (data && data.steps) || []) { const hit = scan(step && step.content); if (hit) return hit; }
  return scan(data && data.outputs) || scan(data && data.content) || null;
}
const dataOf = (item) => item.data || (item.inline_data && item.inline_data.data) || "";

// ---- WAV helpers ----------------------------------------------------------
// Duration of a PCM WAV (the TTS reply is 24 kHz mono 16-bit). Streaming-style headers
// can carry a 0 or max data size, so fall back to "everything after the 44-byte header".
export function wavDurationSec(buf) {
  if (!buf || buf.length < 45 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  let rate = 0, channels = 0, bits = 0, dataLen = null, dataStart = 44;
  let i = 12;
  while (i + 8 <= buf.length) {
    const id = buf.toString("ascii", i, i + 4), size = buf.readUInt32LE(i + 4);
    if (id === "fmt ") { channels = buf.readUInt16LE(i + 10); rate = buf.readUInt32LE(i + 12); bits = buf.readUInt16LE(i + 22); }
    if (id === "data") { dataStart = i + 8; dataLen = size; break; }
    i += 8 + size + (size % 2);
  }
  if (!rate || !channels || !bits) return null;
  const avail = buf.length - dataStart;
  if (dataLen === null || dataLen === 0 || dataLen > avail) dataLen = avail;
  return Math.round((dataLen / (rate * channels * (bits / 8))) * 10) / 10;
}

// ---- Voiceover: Gemini TTS ------------------------------------------------
export const NARRATION_STYLE = "Read this as a warm, clear real estate listing narration at a steady, natural pace.";

export function buildTtsBody({ model, text, voiceName }) {
  return {
    model,
    input: [{ type: "user_input", content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style: NARRATION_STYLE }] }] }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice: voiceName }] },
  };
}

export function createGeminiTts({ apiKey, model, fetchImpl = globalThis.fetch } = {}) {
  return {
    async synthesize({ text, voice }) {
      if (!apiKey) throw new ProviderConfigError("GEMINI_API_KEY is not set on the server.");
      const voiceName = voice && voice.providerVoice; // preset voices only (lib/video-studio-config.js VOICES)
      if (!voiceName) throw new ProviderCallError("Pick one of the preset voices.", "bad_voice", 400);
      const res = await fetchImpl(GEMINI_INTERACTIONS_URL, {
        method: "POST", headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(buildTtsBody({ model, text, voiceName })), signal: AbortSignal.timeout(100000),
      });
      if (!res.ok) throw await httpError("The voice service", res);
      const item = findOutput(await res.json(), "audio");
      if (!item) throw new ProviderCallError("The voice service returned no audio.");
      const bytes = Buffer.from(dataOf(item), "base64");
      const durationSec = wavDurationSec(bytes);
      if (!bytes.length || durationSec === null) throw new ProviderCallError("The voice service returned audio that is not a WAV file.");
      return { bytes, mime: "audio/wav", durationSec, provider: "gemini-tts", stub: false };
    },
  };
}

// ---- Staging: Gemini image edit ------------------------------------------
// The model returns fixed pixel sizes per aspect ratio (3:2 at 2K is 2528x1696), so a
// staged picture can never be the original's exact pixel size. We send the photo's
// closest supported ratio, refuse photos that fit none of them (nothing gets
// cropped or padded), and /api/video-studio checks the result keeps that ratio.
export const SUPPORTED_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
export const RATIO_TOLERANCE = 0.02;
const ratioValue = (r) => { const [a, b] = r.split(":").map(Number); return a / b; };

export function nearestRatio(w, h) {
  const v = w / h;
  let best = null, off = Infinity;
  for (const r of SUPPORTED_RATIOS) { const d = Math.abs(Math.log(v / ratioValue(r))); if (d < off) { off = d; best = r; } }
  return { ratio: best, off: Math.exp(off) - 1 };
}

export function buildStageBody({ model, imageSize: size, ratio, prompt, image }) {
  return {
    model,
    input: [
      { type: "text", text: `${prompt}\n\nEdit this photo: add furniture and decor only. Return the full photo, same framing.` },
      { type: "image", data: Buffer.from(image.bytes).toString("base64"), mime_type: image.mime },
    ],
    response_format: { type: "image", aspect_ratio: ratio, image_size: size },
  };
}

export function createGeminiStager({ apiKey, model, imageSize: size = "2K", fetchImpl = globalThis.fetch } = {}) {
  return {
    async stage({ image, prompt }) {
      if (!apiKey) throw new ProviderConfigError("GEMINI_API_KEY is not set on the server.");
      const dims = imageSize(image.bytes);
      if (!dims) throw new ProviderCallError("Could not read that photo's size.", "bad_photo", 400);
      const { ratio, off } = nearestRatio(dims.w, dims.h);
      if (off > RATIO_TOLERANCE) {
        throw new ProviderCallError(`That photo is ${dims.w}×${dims.h}, a shape the staging service can't keep exactly (it would have to crop or pad the room). Use the original camera shape (for example 3:2, 4:3 or 16:9).`, "photo_ratio_unsupported", 400);
      }
      const res = await fetchImpl(GEMINI_INTERACTIONS_URL, {
        method: "POST", headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(buildStageBody({ model, imageSize: size, ratio, prompt, image })), signal: AbortSignal.timeout(55000),
      });
      if (!res.ok) throw await httpError("The staging service", res);
      const item = findOutput(await res.json(), "image");
      if (!item) throw new ProviderCallError("The staging service returned no picture.");
      const bytes = Buffer.from(dataOf(item), "base64");
      if (!sniffImageType(bytes)) throw new ProviderCallError("The staging service returned something that is not a JPEG, PNG, or WebP picture.");
      return { bytes, mime: sniffImageType(bytes), provider: "gemini-image", stub: false };
    },
  };
}

// ---- Writing: Claude ------------------------------------------------------
// Short drafts only. Caps are kept small on purpose; thinking is turned off for the
// models that think by default (lib/ai-models.js claudeExtras) so the cap is spent on
// the answer. If a draft still stops at the cap with no text, it is an error (refund path).
export const WRITER_MAX_TOKENS = { script: 900, captions: 1500 };

export function createClaudeWriter({ apiKey, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  return {
    async generate({ system, user, kind } = {}) {
      if (!apiKey) throw new ProviderConfigError("ANTHROPIC_API_KEY is not set on the server.");
      const isCaptions = kind === "captions" || /social media captions/.test(String(system || ""));
      const model = isCaptions ? captionsModel(env) : textModel(env);
      const res = await fetchImpl(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": anthropicVersion(env), "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: WRITER_MAX_TOKENS[isCaptions ? "captions" : "script"], ...claudeExtras(model, env), system: system || undefined, messages: [{ role: "user", content: user }] }),
        signal: AbortSignal.timeout(50000),
      });
      if (!res.ok) throw await httpError("The writer", res);
      const msg = await res.json();
      const text = claudeText(msg);
      if (!text) {
        throw new ProviderCallError(msg && msg.stop_reason === "max_tokens" ? "The writer ran out of room before it wrote anything." : "The writer returned no text.");
      }
      return text;
    },
  };
}

export { videoModel, voiceoverModel, stagingModel, stagingImageSize };
