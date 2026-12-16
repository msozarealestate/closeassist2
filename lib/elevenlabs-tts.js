// ElevenLabs text-to-speech for the Listing Video AI voiceover add-on.
//
// Behind LISTING_VIDEO_VOICEOVER_ENABLED (off by default; Miguel decides when
// to turn it on and when to add ELEVENLABS_API_KEY). When the flag is on AND
// AI_PROVIDERS_LIVE=1 AND the key is set, an agent who picks one of the
// ElevenLabs preset voices gets ElevenLabs narration; every other path
// (flag off, providers stubbed, existing Gemini voices) behaves exactly as
// before. Script drafting/checking, receipts, caps, credits, the free redo
// and the too-long refusal all stay in api/video-studio.js, unchanged.
//
// Model: eleven_multilingual_v2 — ElevenLabs' docs (checked Dec 16, 2026)
// call Multilingual v2 their most life-like model and best for voiceovers,
// supporting English and Spanish among 29 languages. The language is
// inferred from the script text: `language_code` is NOT supported on
// multilingual_v2 (sending it errors), so it is deliberately not sent.
// Endpoint: POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}
// with the xi-api-key header and ?output_format=mp3_44100_128.
// Sources: https://elevenlabs.docs.buildwithfern.com/docs/help-center/other/what-languages-do-you-support
// and ElevenLabs' Create speech API reference (endpoint, header, model_id,
// output_format), via https://biegao.ai/en/elevenlabs-api-how-to-call-speech-key-tts-request/
//
// Voices: classic ElevenLabs premade voices (ids cross-checked Dec 2026
// against published premade lists; the live source of truth is the
// account's /v2/voices list). Presets only — no voice cloning, no uploaded
// voices. A custom voice id field exists behind CUSTOM_VOICE_ID_ENABLED
// (off) for a future saved voice; while off it is rejected before any call.
import { LANGUAGES, langOf } from "./video-studio-config.js";
import { wordCount } from "./video-script.js";

export const FLAG = "LISTING_VIDEO_VOICEOVER_ENABLED";
// Off unless exactly "1" or "true" (same reading as LISTING_VIDEO_PREVIEWS_ENABLED).
export const voiceoverEnabled = (env = process.env) =>
  /^(1|true)$/i.test(String((env && env[FLAG]) || "").trim());

export const ELEVENLABS_MODEL = "eleven_multilingual_v2";
export const ELEVENLABS_OUTPUT_FORMAT = "mp3_44100_128";
const API_BASE = "https://api.elevenlabs.io/v1/text-to-speech";

// Curated presets. `id` is CloseAssist's stable id (what the page sends);
// `providerVoice` is the ElevenLabs premade voice id (server-side only,
// never sent to the browser). Labels say ElevenLabs so agents can tell
// these apart from the existing voices in the same picker.
export const ELEVENLABS_VOICES = [
  { id: "el-warm", providerVoice: "21m00Tcm4TlvDq8ikWAM", name: "Rachel",
    label: { en: "Warm (ElevenLabs)", es: "Cálida (ElevenLabs)" } },
  { id: "el-clear", providerVoice: "pNInz6obpgDQGcFmaJgB", name: "Adam",
    label: { en: "Clear (ElevenLabs)", es: "Clara (ElevenLabs)" } },
  { id: "el-friendly", providerVoice: "EXAVITQu4vr4xnSDxMaL", name: "Bella",
    label: { en: "Friendly (ElevenLabs)", es: "Amigable (ElevenLabs)" } },
  { id: "el-calm", providerVoice: "ErXwobaYiN019PkySvjV", name: "Antoni",
    label: { en: "Calm (ElevenLabs)", es: "Tranquila (ElevenLabs)" } },
];
export const elevenLabsVoiceById = (id) => ELEVENLABS_VOICES.find((v) => v.id === id) || null;
export const isElevenLabsVoiceId = (id) => !!elevenLabsVoiceById(id);

// A future saved/custom voice, off for now. Format check only; while the
// constant is off a custom id is rejected before any provider call.
export const CUSTOM_VOICE_ID_ENABLED = false;
export const isValidCustomVoiceId = (v) => /^[A-Za-z0-9]{16,64}$/.test(String(v || ""));

export const elevenLabsConfigured = (env = process.env) =>
  !!(env && String(env.ELEVENLABS_API_KEY || "").trim());

export const NOT_CONFIGURED_LABEL = {
  en: "ElevenLabs voiceover is not configured",
  es: "La voz en off de ElevenLabs no está configurada",
};

// What options may advertise when the flag is on. No provider voice ids,
// no key material — just CloseAssist ids, labels, and whether it can run.
export function elevenLabsOptions(env = process.env) {
  return {
    enabled: true,
    configured: elevenLabsConfigured(env),
    voices: ELEVENLABS_VOICES.map((v) => ({ id: v.id, label: v.label, provider: "elevenlabs" })),
    custom_voice_id_enabled: CUSTOM_VOICE_ID_ENABLED,
    not_configured_label: NOT_CONFIGURED_LABEL,
  };
}

export class VoiceoverNotConfiguredError extends Error {
  constructor() {
    super("ElevenLabs voiceover is not configured. Nothing was sent or charged.");
    this.code = "voiceover_not_configured";
    this.status = 503;
  }
}
export class ElevenLabsError extends Error {
  constructor(message, code = "provider_failed", status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// ---- narration leveling ----------------------------------------------------
// Every narration is normalized to about -16 LUFS integrated, true peak no
// higher than -1.5 dBTP, so voices sit at an even level under the video.
// The composer applies this ffmpeg filter to the narration input (see
// lib/video-compose.js); apad pads with silence so a short narration never
// cuts the video and the voice is never sped up.
export const NARRATION_LOUDNESS = { integratedLufs: -16, truePeakDbtp: -1.5, loudnessRange: 11 };
export const loudnormFilter = () =>
  `loudnorm=I=${NARRATION_LOUDNESS.integratedLufs}:TP=${NARRATION_LOUDNESS.truePeakDbtp}:LRA=${NARRATION_LOUDNESS.loudnessRange}`;
export const narrationAudioFilter = () => `aresample=48000,${loudnormFilter()},apad`;

// ---- duration ---------------------------------------------------------------
// Word-count estimate at the same speaking rates the script budget uses.
export function estimateDurationSec(text, language) {
  const lang = langOf(String(language || "en").slice(0, 2));
  const wps = LANGUAGES[lang].wordsPerSecond;
  return Math.max(1, Math.round((wordCount(text) / wps) * 10) / 10);
}

// MP3 duration without ffprobe: walk the MPEG audio frames and sum each
// frame's samples / sample rate. Handles ID3v2 tags and MPEG-1/2/2.5
// Layer III (what ElevenLabs returns). Returns null when nothing parses,
// and the caller falls back to the word-count estimate.
const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
export function mp3DurationSec(bytes) {
  if (!bytes || bytes.length < 4) return null;
  let i = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10) {
    // ID3v2: 4 syncsafe size bytes after the 10-byte header.
    const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    i = 10 + size;
  }
  let seconds = 0, frames = 0;
  while (i + 4 <= bytes.length) {
    const h = bytes.readUInt32BE(i);
    const sync = (h >>> 21) & 0x7ff, version = (h >>> 19) & 3, layer = (h >>> 17) & 3;
    if (sync !== 0x7ff || version === 1 || layer !== 1) { i++; continue; } // resync
    const bitrateIdx = (h >>> 12) & 15, rateIdx = (h >>> 10) & 3, padding = (h >>> 9) & 1;
    if (!bitrateIdx || bitrateIdx === 15 || rateIdx === 3) { i++; continue; }
    const kbps = (version === 3 ? BITRATES_V1_L3 : BITRATES_V2_L3)[bitrateIdx];
    const rate = SAMPLE_RATES[version][rateIdx];
    if (!kbps || !rate) { i++; continue; }
    const samples = version === 3 ? 1152 : 576;
    const frameLen = Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / rate) + padding;
    if (frameLen < 4) { i++; continue; }
    seconds += samples / rate;
    frames++;
    i += frameLen;
  }
  return frames ? Math.round(seconds * 10) / 10 : null;
}

// ---- provider -----------------------------------------------------------------
// Same shape as the existing TTS interface:
//   synthesize({ text, voice, language }) -> { bytes, mime, durationSec, provider, stub }
// `voice` is a preset ({ id } or the id string). The API key travels only
// in the xi-api-key header; it is never logged, returned, or echoed, and
// provider error bodies are never read into messages.
export function createElevenLabsTts({ apiKey, fetchImpl, timeoutMs = 60_000 } = {}) {
  const key = String(apiKey || "").trim();
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  return {
    provider: "elevenlabs",
    configured: !!key,
    async synthesize({ text, voice, language } = {}) {
      const preset = elevenLabsVoiceById(typeof voice === "string" ? voice : voice && voice.id);
      if (!preset) {
        const err = new ElevenLabsError("Pick one of the preset voices.", "bad_voice", 400);
        throw err;
      }
      if (!key) throw new VoiceoverNotConfiguredError();
      const script = String(text || "");
      const url = API_BASE + "/" + preset.providerVoice + "?output_format=" + ELEVENLABS_OUTPUT_FORMAT;
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      let res;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: {
            "xi-api-key": key,
            "content-type": "application/json",
            accept: "audio/mpeg",
          },
          // No language_code: multilingual_v2 infers EN/ES from the text
          // and rejects/ignores an explicit code (see header note).
          body: JSON.stringify({ text: script, model_id: ELEVENLABS_MODEL }),
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (err) {
        if (err && (err.name === "AbortError" || err.code === "ABORT_ERR")) {
          throw new ElevenLabsError("The voice service took too long. Nothing was charged.", "provider_timeout", 504);
        }
        throw new ElevenLabsError("The voice service could not be reached. Nothing was charged.", "provider_failed", 502);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!res || !res.ok) {
        const status = res ? res.status : 0;
        if (res && res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
        if (status === 401 || status === 403) throw new VoiceoverNotConfiguredError();
        if (status === 429) throw new ElevenLabsError("The voice service is busy right now. Try again in a minute.", "provider_rate_limited", 429);
        throw new ElevenLabsError("The voice service did not finish the narration.", "provider_failed", 502);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (!bytes.length) throw new ElevenLabsError("The voice service returned no audio.", "provider_failed", 502);
      const measured = mp3DurationSec(bytes);
      return {
        bytes,
        mime: "audio/mpeg",
        durationSec: measured != null ? measured : estimateDurationSec(script, language),
        durationEstimated: measured == null,
        provider: "elevenlabs",
        stub: false,
      };
    },
  };
}
