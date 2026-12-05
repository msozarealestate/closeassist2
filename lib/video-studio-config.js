// Listing Video add-ons: AI voiceover + "stage empty rooms".
// Constants shared by the script writer, the providers, the label, and the API.
// Nothing in this file talks to a paid service.

// ---- Voiceover ----------------------------------------------------------
// Preset voices only. Gemini 4 Live exposes 2,000+ preset voices; the list
// below is a small curated starter set drawn from Google's long-standing
// prebuilt voices so the picker stays simple. `providerVoice` is the exact,
// case-sensitive prebuilt voice name Google expects in
// speech_config.voice_config.prebuilt_voice_config.voice_name.
// NOT used: custom voice replication (Tier 3) and designed voices. Agents never
// upload or clone a voice here, so no voice-consent flow is needed.
export const VOICES = [
  { id: "bright",   providerVoice: "Zephyr", label: { en: "Bright",      es: "Clara" } },
  { id: "firm",     providerVoice: "Kore",   label: { en: "Firm",        es: "Firme" } },
  { id: "informed", providerVoice: "Charon", label: { en: "Informative", es: "Informativa" } },
  { id: "breezy",   providerVoice: "Aoede",  label: { en: "Breezy",      es: "Ligera" } },
  { id: "friendly", providerVoice: "Achird", label: { en: "Friendly",    es: "Amigable" } },
  { id: "warm",     providerVoice: "Sulafat", label: { en: "Warm",       es: "Cálida" } },
];
export const DEFAULT_VOICE = "warm";
export const voiceById = (id) => VOICES.find((v) => v.id === id) || null;

// EN and ES for now. `bcp47` goes to the provider as language_code.
export const LANGUAGES = {
  en: { bcp47: "en-US", label: { en: "English", es: "Inglés" }, wordsPerSecond: 2.3 },
  es: { bcp47: "es-US", label: { en: "Spanish", es: "Español" }, wordsPerSecond: 2.1 },
};
export const langOf = (v) => (v === "es" ? "es" : "en");

// Narration has to fit the clip. A little under the speaking rate so there is
// a beat of silence at the end.
export function wordBudget(durationSeconds, lang = "en") {
  const wps = (LANGUAGES[langOf(lang)] || LANGUAGES.en).wordsPerSecond;
  return Math.max(6, Math.floor(Number(durationSeconds) * wps * 0.9));
}
export const MAX_SCRIPT_CHARS = 1200;

// ---- Staging ------------------------------------------------------------
export const ROOM_TYPES = {
  living:  { en: "Living room",  es: "Sala" },
  dining:  { en: "Dining room",  es: "Comedor" },
  kitchen: { en: "Kitchen (table, stools, small decor only)", es: "Cocina (solo mesa, bancos y decoración)" },
  primary: { en: "Primary bedroom", es: "Recámara principal" },
  bedroom: { en: "Bedroom", es: "Recámara" },
  office:  { en: "Home office", es: "Oficina en casa" },
  patio:   { en: "Patio / deck (outdoor furniture only)", es: "Patio / terraza (solo muebles de exterior)" },
};
export const STYLES = {
  neutral: { en: "Neutral", es: "Neutro" },
  modern: { en: "Modern", es: "Moderno" },
  traditional: { en: "Traditional", es: "Tradicional" },
};
export const DEFAULT_STYLE = "neutral";

// The visible label. Burned into the video by the composer and into every
// staged still the page shows or exports, and repeated in the export metadata.
export const STAGED_LABEL = { en: "Virtually staged", es: "Amueblado virtualmente" };
export const STAGED_LABEL_LONG = {
  en: "Virtually staged. Furniture and decor are digitally added; the room itself is unchanged.",
  es: "Amueblado virtualmente. Los muebles y la decoración se agregaron digitalmente; el espacio no cambió.",
};
export const VOICEOVER_LABEL = { en: "AI-generated narration", es: "Narración generada con IA" };

// ---- Caps ---------------------------------------------------------------
// Same pattern as CMA_NARRATIVE_DAILY_CAP / LAUNCH_KIT_DAILY_CAP: per agent,
// per America/Chicago day, owner uncapped, default 10, 0 allowed (turns the
// feature off for agents).
export const DEFAULT_VOICEOVER_DAILY_CAP = 10;
export const DEFAULT_STAGING_DAILY_CAP = 10;

function capFrom(env, name, dflt) {
  const raw = env && env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}
export const voiceoverCapFrom = (env = process.env) => capFrom(env, "VIDEO_VOICEOVER_DAILY_CAP", DEFAULT_VOICEOVER_DAILY_CAP);
export const stagingCapFrom = (env = process.env) => capFrom(env, "VIDEO_STAGING_DAILY_CAP", DEFAULT_STAGING_DAILY_CAP);

export const MAX_STAGED_PHOTOS = 6;

// ---- Part 2 ----------------------------------------------------------------
// Camera moves, per photo. The text goes into the Gemini Omni prompt; it only
// ever describes camera motion, never changes to the space.
export const MOTIONS = {
  auto:    { label: { en: "Auto", es: "Automático" }, prompt: "choose the smoothest camera move for this photo" },
  push_in: { label: { en: "Push-in", es: "Acercamiento" }, prompt: "slow, steady push-in: the camera moves forward toward the far side of the space shown" },
  pan:     { label: { en: "Pan", es: "Paneo" }, prompt: "slow horizontal pan from left to right across the space shown" },
  orbit:   { label: { en: "Orbit", es: "Órbita" }, prompt: "gentle, small orbit around the focal point of the room, at most about 15 degrees, never revealing space that is not in the photo" },
};
export const DEFAULT_MOTION = "auto";
export const isMotion = (v) => Object.prototype.hasOwnProperty.call(MOTIONS, v);

// Honest photo fixes: whole-picture tone and level only.
export const FIX_LIMITS = { brightness: [-30, 30], exposure: [-1, 1], straighten: [-5, 5] };
export const FIX_POLICY = "Tone and level only: brightness, exposure, straighten, and (off by default) a color boost to the sky that is already in the photo. Nothing is added, removed, replaced, or retouched, and the original is kept.";

export const DEFAULT_CAPTIONS_DAILY_CAP = 20;
export const captionsCapFrom = (env = process.env) => capFrom(env, "VIDEO_CAPTIONS_DAILY_CAP", DEFAULT_CAPTIONS_DAILY_CAP);
