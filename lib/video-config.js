// Listing Video (Phase A demo) — model catalog, prices, and limits.
// Ported from /workspace/ai-video-tool/catalog.py (Miguel's local prototype).
//
// Model: Google Gemini Omni 1.2 Flash (`gemini-omni-1.2-flash`), the Gemini API
// replacement for Veo 3.1 (Veo was shut down on the Gemini API Oct 22, 2026).
// Price: Google's published paid-tier estimate, 720p ≈ $0.07 per second of
// output. This is an ESTIMATE used for the spend cap, not a quote from Google.

import { DEFAULT_VIDEO_MODEL } from "./ai-models.js";

// Default model; VIDEO_MODEL overrides it (lib/ai-models.js videoModel()).
export const MODEL_ID = DEFAULT_VIDEO_MODEL;

// Phase A is locked to 720p (cheapest sensible quality for listing clips).
// 1080p is not offered. There is no 1080p vendor rate in this repo; do not invent one.
export const RESOLUTION = "720p";
export const PRICE_PER_SECOND_USD = 0.07; // 720p only. Spend-cap estimates must stay at or above this.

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

// Selling prices (credits) are NOT here: they all live in VIDEO_PRICES in lib/video-pricing.js.
// The real vendor costs below stay server-side for the spend guard.

// Real cost of the other paid steps, from the vendors' price pages read 2026-12-05.
// Server-side only (like PRICE_PER_SECOND_USD); the page shows credits, never these.
//   staging   Gemini Nano Banana 2.1 at 2K: $0.0504 per picture ($1.50/M in, $30/M image out)
//   voiceover Gemini 3.8 Flash TTS: 25 audio tokens per second. $9/M audio out through 2026-12-31 and
//             $18/M from 2027-01-01; the higher 2027 rate is used so the estimate stays safe.
//   script    Claude Sonnet 5.5 ($2/$10 per M): about 1.2k tokens in, 0.4k out
//   captions  Claude Haiku 5.5 ($0.10/$0.50 per M): about 1.5k in, 1.5k out
//   compose   Vercel Sandbox ffmpeg (2 vCPU, about 60s active): about $0.006
export const ADDON_COST_USD = {
  staging: 0.0504,
  voiceover_per_second: (25 * 18) / 1e6,
  script: (1200 * 2 + 400 * 10) / 1e6,
  captions: (1500 * 0.1 + 1500 * 0.5) / 1e6,
  compose: 0.006,
};

// Real vendor dollars for one offered video. Short clips (4–15 s) are one Omni
// render. 30 / 45 / 60 s videos are 2 / 3 / 4 Omni clips plus one Sandbox compose
// run per clip. Used by the spend guard and the price-vs-cost table; never shown
// as a customer price.
export function videoVendorCostUsd(seconds) {
  const d = Number(seconds);
  if (!(d > 0)) return 0;
  if (d <= 15) return PRICE_PER_SECOND_USD * d;
  const clips = d / 15;
  return clips * 15 * PRICE_PER_SECOND_USD + clips * ADDON_COST_USD.compose;
}
// Whole cents, rounded UP and never below 1, so the daily cap errs on the safe side.
export function addonEstimateCents(kind, { seconds = 15 } = {}) {
  const usd = kind === "voiceover" ? ADDON_COST_USD.voiceover_per_second * Math.max(1, Number(seconds) || 15) + 0.0003 : ADDON_COST_USD[kind];
  if (!(usd > 0)) throw new Error(`No cost estimate for ${kind}`);
  return Math.max(1, Math.ceil(usd * 100 - 1e-9));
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
