// Listing Video pricing: BUILD YOUR OWN, in the EXISTING credits system (lib/billing-store.js).
// $1 = 1 credit packs are unchanged (lib/billing-config.js).
//
// EVERY price lives in VIDEO_PRICES below. Change a number there and the server's charges, the
// itemized total on the page (it reads /api/video-studio `options`), the docs table in
// docs/AI_PROVIDERS.md and the tests' expectations that read it all follow. Nothing else hardcodes a price.
//
//   video       pick ONE: a short clip (4 to 15 s) or a full-length 30 / 45 / 60 s video, which is
//               2 to 4 Omni clips stitched into ONE file (lib/video-pack-job.js). Video only.
//   voiceover   AI narration. One free redo is included (the second try costs nothing).
//   staging     each virtually staged photo (the agent picks how many)
//   captions    one AI captions run
//   free        story cards, ZIP download, share page, template captions, script drafts
//
// Nothing is forced together. Each item is its own price, on any video or on its own with no video.
// Rules: charge only on success, refund on failure, owner exempt, nothing charged for add-ons while
// the providers are the free stubs (AI_PROVIDERS_LIVE off), because nothing real was made.
//   - add-ons are charged as each one is made (a failed one is refunded; one already delivered stays delivered);
//   - a video is charged when it starts and refunded if it fails (a failed full-length video refunds the video).
import { debit, refundDebit } from "./billing-store.js";
import { creditsToTenths, tenthsToCredits } from "./billing-config.js";
import { PACK_SECONDS } from "./video-pack-config.js";
import { PRICE_PER_SECOND_USD, RESOLUTION, videoVendorCostUsd } from "./video-config.js";

export const VIDEO_PRICES = {
  // credits per video, by length in seconds. 4-15 s: the short ladder (about a 10x markup on Omni's real cost).
  // 30 / 45 / 60 s: one stitched video; real cost about $2.12 / $3.17 / $4.24 (Omni 720p, plus the Sandbox runs).
  video: { 4: 3, 5: 3.5, 6: 4, 8: 5.5, 10: 7, 15: 10.5, 30: 22, 45: 32, 60: 42 },
  // PROPOSED preview prices (360p draft, same length), about a third of the
  // final like the vendor cost. Needs Miguel's approval before the
  // LISTING_VIDEO_PREVIEWS_ENABLED flag is turned on; nothing advertises or
  // charges these while the flag is off.
  preview: { 4: 1, 5: 1.5, 6: 1.5, 8: 2, 10: 2.5, 15: 3.5, 30: 7, 45: 10.5, 60: 14 },
  voiceover: 0.5, // includes one free redo
  staging: 0.5, // per staged photo
  captions: 0.5, // one AI captions run
};
export const FREE_VOICEOVER_REDOS = 1;
export const FREE_EXTRAS = ["story cards", "ZIP download", "share page", "template captions", "script drafts"];
// Pre-ticks the boxes; the price is just the sum of its parts (no discount, no markup).
export const PRESET_FULL_LISTING = { video: 30, voiceover: true, staged_photos: 5, captions: true };

export const SHORT_SECONDS = [4, 5, 6, 8, 10, 15];
export const LONG_SECONDS = PACK_SECONDS;

// Server-side price-vs-cost audit. $1 = 1 credit. Customer prices are never
// computed from this; it only checks that each offered length covers vendor cost.
export function priceVsCost(seconds) {
  const costUsd = videoVendorCostUsd(seconds);
  const priceCredits = videoCredits(seconds);
  const marginUsd = Math.round((priceCredits - costUsd) * 10000) / 10000;
  const markup = costUsd > 0 ? Math.round((priceCredits / costUsd) * 100) / 100 : null;
  const marginPct = priceCredits > 0 ? Math.round((marginUsd / priceCredits) * 1000) / 10 : null;
  return {
    seconds: Number(seconds),
    resolution: RESOLUTION,
    costPerSecondUsd: PRICE_PER_SECOND_USD,
    costUsd: Math.round(costUsd * 10000) / 10000,
    priceCredits,
    marginUsd,
    markup,
    marginPct,
  };
}

export function priceVsCostTable() {
  return [...SHORT_SECONDS, ...LONG_SECONDS].map(priceVsCost);
}

// What a kind of add-on costs per unit, by the names api/video-studio.js uses.
export const addonCredits = (kind) => ({ voiceover: VIDEO_PRICES.voiceover, staging: VIDEO_PRICES.staging, captions: VIDEO_PRICES.captions })[kind];

export function videoCredits(seconds) {
  const d = Number(seconds);
  if (Object.prototype.hasOwnProperty.call(VIDEO_PRICES.video, d)) return VIDEO_PRICES.video[d];
  return Math.max(0.5, Math.round(d * 0.7 * 2) / 2); // not offered; only a safety net
}

export function previewCredits(seconds) {
  const d = Number(seconds);
  if (Object.prototype.hasOwnProperty.call(VIDEO_PRICES.preview, d)) return VIDEO_PRICES.preview[d];
  return Math.max(0.5, Math.round(d * 0.7 / 3 * 2) / 2); // not offered; only a safety net
}

const round1 = (n) => Math.round(n * 10) / 10;
// The itemized total for a choice. choice: { video: seconds|0|null, voiceover: bool, staged_photos: n, captions: bool }.
// Only what is picked appears; the total is the exact sum of the lines.
export function quote(choice = {}) {
  const lines = [];
  const add = (id, units, each) => { if (units > 0) lines.push({ id, units, each, credits: round1(units * each) }); };
  if (Number(choice.video) > 0) add("video", 1, videoCredits(choice.video));
  if (choice.voiceover) add("voiceover", 1, VIDEO_PRICES.voiceover);
  add("staging", Math.max(0, Math.floor(Number(choice.staged_photos) || 0)), VIDEO_PRICES.staging);
  if (choice.captions) add("captions", 1, VIDEO_PRICES.captions);
  return { lines, total: round1(lines.reduce((s, l) => s + l.credits, 0)) };
}

// What the page shows (served by /api/video-studio `options`). Preview
// prices are included only while LISTING_VIDEO_PREVIEWS_ENABLED is on, so
// with the flag off the page is told exactly what it is told today. The flag
// is read here (not imported from lib/video-preview.js) to avoid a cycle.
export function pricingSummary(env = process.env) {
  const pick = (secs) => Object.fromEntries(secs.map((d) => [d, videoCredits(d)]));
  const previewsOn = /^(1|true)$/i.test(String((env && env.LISTING_VIDEO_PREVIEWS_ENABLED) || "").trim());
  const preset = { ...PRESET_FULL_LISTING, ...quote({ video: PRESET_FULL_LISTING.video, voiceover: PRESET_FULL_LISTING.voiceover, staged_photos: PRESET_FULL_LISTING.staged_photos, captions: PRESET_FULL_LISTING.captions }) };
  return {
    resolution: "720p",
    video: { short: pick(SHORT_SECONDS), long: pick(LONG_SECONDS) },
    ...(previewsOn ? { preview: { short: Object.fromEntries(SHORT_SECONDS.map((d) => [d, previewCredits(d)])), long: Object.fromEntries(LONG_SECONDS.map((d) => [d, previewCredits(d)])) } } : {}),
    voiceover: VIDEO_PRICES.voiceover, voiceover_free_redos: FREE_VOICEOVER_REDOS,
    staged_photo: VIDEO_PRICES.staging, captions: VIDEO_PRICES.captions,
    free: FREE_EXTRAS,
    preset,
  };
}

// ---- Credit hook for /api/video-studio -----------------------------------------
// Same contract as noopCredits in lib/video-studio-http.js:
//   charge({ account, kind, units, refId }) -> { ok, via?, error? }
//   refund({ account, kind, units, refId })
export function createStudioCredits({ live, getRedis, now = () => Date.now() }) {
  return {
    async charge({ account, kind, units = 1, refId }) {
      if (account === "owner" || !live) return { ok: true, via: "free" };
      const redis = getRedis();
      if (!redis) return { ok: false, error: "Billing storage is not connected yet. Nothing was charged." };
      const credits = addonCredits(kind);
      if (!credits) return { ok: false, error: "That item is not for sale." };
      const paid = await debit(redis, account, creditsToTenths(credits * units), kind, refId, now());
      if (!paid.ok) return { ok: false, error: `That costs ${round1(credits * units)} credits and your balance is ${tenthsToCredits(paid.balanceTenths || 0)}. Buy a credit pack to keep going.`, code: "insufficient_credits" };
      return { ok: true, via: "credits" };
    },
    async refund({ account, kind, units = 1, refId }) {
      if (account === "owner" || !live) return;
      const redis = getRedis();
      if (!redis) return;
      await refundDebit(redis, account, refId, now());
    },
  };
}

// ---- Video billing (api/video.js, lib/video-finish.js, lib/video-pack-job.js) -----------
// Debit first. Returns { account, tenths } (stored on the job so a failure can refund it), or null if the balance can't cover it.
export async function chargeVideo(redis, { account, duration, id, now }) {
  const tenths = creditsToTenths(videoCredits(duration));
  const paid = await debit(redis, account, tenths, "video", id, now);
  if (!paid.ok) return null;
  return { account, tenths };
}
// Idempotent: the video's debit is refunded once.
export async function refundVideo(redis, billing, id, now) {
  if (!billing) return;
  await refundDebit(redis, billing.account, id, now);
}
