// Provider interfaces for the Listing Video add-ons (voiceover + staging).
//
// EVERY paid call in this feature goes through one of these four small
// interfaces, and the default for all of them is a STUB that costs nothing and
// makes no network request. Tests and demos only ever see stubs.
//
//   ScriptWriter  generate({ system, user })                       -> string (JSON text: {"script": "..."})
//   TtsProvider   synthesize({ text, voice, language })            -> { bytes, mime, durationSec, provider, stub }
//   Stager        stage({ image:{bytes,mime}, prompt, room, style }) -> { bytes, mime, provider, stub }
//   FloorPlanWalk walk({ image:{bytes,mime} })                     -> { bytes, mime, provider }   ("coming soon": always refuses today)
//   (the final mux/burn-in is described by lib/video-export.js's finishing plan)
//
// The real adapters live in lib/ai-providers.js (Gemini TTS, Gemini image edit,
// Claude). They are used ONLY when AI_PROVIDERS_LIVE=1; the default is the stubs.
import { LANGUAGES } from "./video-studio-config.js";
import { templateScript, wordCount } from "./video-script.js";
import { templateCaptions } from "./video-captions.js";
import { createGeminiTts, createGeminiStager, createClaudeWriter } from "./ai-providers.js";
import { voiceoverModel, stagingModel, stagingImageSize } from "./ai-models.js";

export class ComingSoonError extends Error {
  constructor() { super("Floor-plan walkthrough is coming soon. Nothing was uploaded, sent, or charged."); this.code = "coming_soon"; this.status = 501; }
}

export class ProviderNotWiredError extends Error {
  constructor(name) {
    super(`${name} is not connected yet. Nothing was sent or charged.`);
    this.code = "provider_not_wired";
    this.status = 503;
  }
}

// 8 kHz, 8-bit, mono PCM WAV of silence. A real, playable file so the page can
// demo the flow; it contains no speech.
export function silentWav(seconds) {
  const rate = 8000, n = Math.max(1, Math.round(rate * seconds));
  const buf = Buffer.alloc(44 + n, 0x80);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate, 28); buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34);
  buf.write("data", 36); buf.writeUInt32LE(n, 40);
  return buf;
}

export function createStubProviders() {
  const calls = { script: 0, tts: 0, stage: 0 };
  return {
    stub: true,
    calls,
    // Returns a deterministic "AI" script built from the listing JSON in the prompt,
    // so the checker path is exercised end to end.
    async generate(prompts) {
      const { system = "", user = "" } = prompts || {};
      calls.script++;
      let listing = {}, lang = "en", seconds = 8;
      try { listing = JSON.parse(String(user).replace(/^LISTING JSON:\n/, "")).listing || {}; } catch { /* ignore */ }
      const m = /at most (\d+) words \(it must be read in (\d+) seconds/.exec(system);
      if (m) seconds = Number(m[2]);
      if (/neutral Latin American Spanish/.test(system)) lang = "es";
      if (/social media captions/.test(system)) return JSON.stringify(templateCaptions(listing, lang));
      return JSON.stringify({ script: templateScript(listing, lang, seconds) });
    },
    async synthesize({ text, language }) {
      calls.tts++;
      const wps = (Object.values(LANGUAGES).find((l) => l.bcp47 === language) || LANGUAGES.en).wordsPerSecond;
      const durationSec = Math.max(1, Math.round((wordCount(text) / wps) * 10) / 10);
      return { bytes: silentWav(durationSec), mime: "audio/wav", durationSec, provider: "stub", stub: true };
    },
    // The stub "stages" by returning the photo unchanged (no furniture is drawn),
    // which is what lets tests and demos run the full labeled flow for free.
    async walk() { throw new ComingSoonError(); },
    async stage({ image }) {
      calls.stage++;
      return { bytes: image.bytes, mime: image.mime, provider: "stub", stub: true };
    },
  };
}

// AI_PROVIDERS_LIVE=1 builds the REAL adapters (lib/ai-providers.js). Anything else
// (unset, "0", "false") keeps the free stubs, so production never makes a paid call
// until the owner sets the flag and the API keys. With the flag on but a key missing,
// the affected provider answers 503 "not configured" before anything is sent.
export function providersLive(env = process.env) {
  return /^(1|true)$/i.test(String(env.AI_PROVIDERS_LIVE || "").trim());
}

export function createStudioProviders(env = process.env, { fetchImpl } = {}) {
  if (!providersLive(env)) return createStubProviders();
  const f = fetchImpl ? { fetchImpl } : {};
  const tts = createGeminiTts({ apiKey: env.GEMINI_API_KEY, model: voiceoverModel(env), ...f });
  const stager = createGeminiStager({ apiKey: env.GEMINI_API_KEY, model: stagingModel(env), imageSize: stagingImageSize(env), ...f });
  const writer = createClaudeWriter({ apiKey: env.ANTHROPIC_API_KEY, env, ...f });
  return {
    stub: false,
    generate: (p) => writer.generate(p),
    synthesize: (p) => tts.synthesize(p),
    stage: (p) => stager.stage(p),
    walk: async () => { throw new ComingSoonError(); },
  };
}
