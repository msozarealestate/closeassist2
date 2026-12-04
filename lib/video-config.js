// Listing Video (Phase A demo) — model catalog, prices, and limits.
// Ported from /workspace/ai-video-tool/catalog.py (Miguel's local prototype).
//
// Model: Google Gemini Omni 1.2 Flash (`gemini-omni-1.2-flash`), the Gemini API
// replacement for Veo 3.1 (Veo was shut down on the Gemini API Oct 22, 2026).
// Price: Google's published paid-tier estimate, 720p ≈ $0.07 per second of
// output. This is an ESTIMATE used for the spend cap, not a quote from Google.

export const MODEL_ID = "gemini-omni-1.2-flash";

// Phase A is locked to 720p (cheapest sensible quality for listing clips).
export const RESOLUTION = "720p";
export const PRICE_PER_SECOND_USD = 0.07; // 720p

// Same short list as the Flask app so cost stays predictable (official range 3–15s).
export const DURATIONS = [4, 5, 6, 8, 10, 15];
export const DEFAULT_DURATION = 8;

export const RATIOS = ["16:9", "9:16"];
export const DEFAULT_RATIO = "16:9";

// Same image rules as the Flask app (app.py / catalog.py).
export const MAX_IMAGES = 6; // official Omni limit per request
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per photo
export const MAX_PROMPT_CHARS = 8000;
export const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp"];

// Spend-guard defaults (override with env vars, see .env.example).
export const DEFAULT_DAILY_CAP_USD = 5;
export const DEFAULT_MAX_REQUEST_USD = 2;
export const DEFAULT_PER_HOUR = 10;
export const GUARD_TZ = "America/Chicago";

// A render still "running" after this long is marked expired (not refunded,
// because Google may already have billed it).
export const JOB_EXPIRE_MS = 30 * 60 * 1000;
export const JOB_TTL_SECONDS = 30 * 24 * 3600;

export function estimateCents(durationSeconds) {
  return Math.round(PRICE_PER_SECOND_USD * Number(durationSeconds) * 100);
}

// Customer-facing display price, in credits. The page and the API expose ONLY
// this — never the real Google cost above, which stays server-side for the
// spend guard. The ladder is the owner's SELLING price: a uniform ~10x markup
// over the real cost, rounded to the nearest half credit (decided 2026-12-04,
// the same 10x rule as Character Studio sheets). For scale: a 10s render
// costs ~$0.70 -> 7 credits; a 15s ~$1.05 -> 10.5 credits.
export const DISPLAY_CREDITS = { 4: 3, 5: 3.5, 6: 4, 8: 5.5, 10: 7, 15: 10.5 };

export function displayCredits(durationSeconds) {
  const d = Number(durationSeconds);
  if (Object.prototype.hasOwnProperty.call(DISPLAY_CREDITS, d)) return DISPLAY_CREDITS[d];
  return Math.max(0.5, Math.round(d * 0.7 * 2) / 2);
}

export function envNumber(env, name, fallback) {
  const raw = env && env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function guardLimits(env = process.env) {
  return {
    dailyCapCents: Math.round(envNumber(env, "VIDEO_DAILY_SPEND_CAP_USD", DEFAULT_DAILY_CAP_USD) * 100),
    maxRequestCents: Math.round(envNumber(env, "VIDEO_MAX_REQUEST_USD", DEFAULT_MAX_REQUEST_USD) * 100),
    perHour: Math.floor(envNumber(env, "VIDEO_GENERATIONS_PER_HOUR", DEFAULT_PER_HOUR)),
  };
}
