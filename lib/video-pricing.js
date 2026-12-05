// Listing Video pricing in the EXISTING credits system (lib/billing-store.js).
// $1 = 1 credit packs are unchanged (lib/billing-config.js). Decided 2026-12-05.
//
//   Full listing pack (720p), everything in one price:
//     30s clip budget  25 credits     45s  35 credits     60s  45 credits
//     includes: the video, AI voiceover, up to 5 staged photos, captions, story cards.
//   A la carte:
//     video  the existing ladder (lib/video-config.js DISPLAY_CREDITS)
//     AI voiceover 0.5 credit    staged photo 0.5 credit each    AI captions 0.5 credit
//     story cards, ZIP, share page: free
//
// Rules: charge only on success, refund on failure (debit first, refund if the provider
// fails, exactly like api/video.js). The owner is exempt. Nothing is charged while the
// providers are the free stubs (AI_PROVIDERS_LIVE off), because nothing real was made.
//
// A pack's video allowance is SECONDS: one render is at most 15s today (Omni's limit, no
// stitching yet), so a 30/45/60s pack is delivered as up to 2/3/4 clips of up to 15s each,
// with one narration per clip. Allowances are counters in Redis; a failed step puts its unit back.
import { debit, refundDebit, getBalanceTenths } from "./billing-store.js";
import { creditsToTenths, tenthsToCredits } from "./billing-config.js";
import { displayCredits, DURATIONS } from "./video-config.js";

export const PACK_TIERS = [
  { id: "pack30", seconds: 30, credits: 25, clips: 2 },
  { id: "pack45", seconds: 45, credits: 35, clips: 3 },
  { id: "pack60", seconds: 60, credits: 45, clips: 4 },
];
export const PACK_STAGED_PHOTOS = 5;
export const PACK_CAPTIONS = 1;
export const PACK_TTL_SECONDS = 30 * 24 * 3600;
export const ADDON_CREDITS = { voiceover: 0.5, staging: 0.5, captions: 0.5 };
export const FREE_EXTRAS = ["story cards", "ZIP download", "share page"];

export const tierById = (id) => PACK_TIERS.find((t) => t.id === id) || null;
export const allowanceFor = (tier) => ({ video_seconds: tier.seconds, voiceover: tier.clips, staging: PACK_STAGED_PHOTOS, captions: PACK_CAPTIONS });
// Which pack counter each billable step uses.
export const PACK_KIND = { video: "video_seconds", voiceover: "voiceover", staging: "staging", captions: "captions" };

// What the page shows. A la carte total for the same things, so the saving is honest.
export function pricingSummary() {
  const clipLadder = Object.fromEntries(DURATIONS.map((d) => [d, displayCredits(d)]));
  return {
    resolution: "720p",
    packs: PACK_TIERS.map((t) => ({
      id: t.id, seconds: t.seconds, credits: t.credits, clips: t.clips,
      includes: { video_seconds: t.seconds, voiceovers: t.clips, staged_photos: PACK_STAGED_PHOTOS, captions: PACK_CAPTIONS, free: FREE_EXTRAS },
      delivered_as: `Up to ${t.clips} clips of up to 15 seconds (one render is 15 seconds at most today).`,
    })),
    a_la_carte: { video: clipLadder, voiceover: ADDON_CREDITS.voiceover, staged_photo: ADDON_CREDITS.staging, captions: ADDON_CREDITS.captions, free: FREE_EXTRAS },
    pack_days: PACK_TTL_SECONDS / 86400,
  };
}

// ---- Pack records ------------------------------------------------------------
const packKey = (id) => `vpack:${id}`;
const usedKey = (id, kind) => `vpack:${id}:used:${kind}`;
const idsKey = (account) => `vpack:ids:${account}`;

export class PackError extends Error {
  constructor(message, code = "pack_error", status = 400) { super(message); this.code = code; this.status = status; }
}

async function loadPack(redis, id) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(id || ""))) return null;
  const raw = await redis.get(packKey(id));
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
}

export async function packStatus(redis, account, id, now = Date.now()) {
  const p = await loadPack(redis, id);
  if (!p || p.account !== account) return null;
  const used = {};
  for (const k of Object.keys(p.allow)) used[k] = Math.max(0, Number((await redis.get(usedKey(id, k))) || 0));
  const remaining = Object.fromEntries(Object.keys(p.allow).map((k) => [k, Math.max(0, p.allow[k] - used[k])]));
  return { id: p.id, tier: p.tier, seconds: p.seconds, credits: p.credits, created: p.created, expires: p.exp, expired: now > p.exp, allow: p.allow, used, remaining };
}

export async function listPacks(redis, account, now = Date.now()) {
  const ids = (await redis.lrange(idsKey(account), 0, 19)) || [];
  const out = [];
  for (const id of ids) { const s = await packStatus(redis, account, id, now); if (s) out.push(s); }
  return out;
}

// Buy a pack with credits. Debit first; if the record can't be saved, refund.
export async function buyPack(redis, { account, tierId, newId, now = Date.now() }) {
  const tier = tierById(tierId);
  if (!tier) throw new PackError("Pick the 30, 45 or 60 second pack.", "bad_pack");
  const id = newId();
  const tenths = creditsToTenths(tier.credits);
  const paid = await debit(redis, account, tenths, "pack", id, now);
  if (!paid.ok) {
    const balance = await getBalanceTenths(redis, account);
    throw new PackError(`The ${tier.seconds}-second pack costs ${tier.credits} credits and your balance is ${tenthsToCredits(balance)}. Buy a credit pack to keep going.`, "insufficient_credits", 402);
  }
  const rec = { id, account, tier: tier.id, seconds: tier.seconds, credits: tier.credits, allow: allowanceFor(tier), created: now, exp: now + PACK_TTL_SECONDS * 1000 };
  try {
    await redis.set(packKey(id), JSON.stringify(rec), PACK_TTL_SECONDS + 86400);
    await redis.lpush(idsKey(account), id);
    await redis.ltrim(idsKey(account), 0, 19);
  } catch (err) {
    await refundDebit(redis, account, id, now).catch(() => {});
    throw new PackError("The pack could not be saved. Your credits were returned.", "storage_error", 503);
  }
  return packStatus(redis, account, id, now);
}

// Take n units of one allowance. Atomic enough: increment, then roll back if it went over.
export async function takeAllowance(redis, { account, packId, kind, n = 1, now = Date.now() }) {
  const p = await loadPack(redis, packId);
  if (!p || p.account !== account) throw new PackError("That pack was not found.", "pack_not_found", 404);
  if (now > p.exp) throw new PackError("That pack has expired.", "pack_expired", 410);
  const cap = p.allow[kind];
  if (!Number.isFinite(cap)) throw new PackError("That pack has no such item.", "bad_pack_item");
  const used = await redis.incrBy(usedKey(packId, kind), n);
  if (used > cap) {
    await redis.incrBy(usedKey(packId, kind), -n);
    throw new PackError(`This pack has no ${kind.replace("_", " ")} left (${cap} included).`, "pack_exhausted", 402);
  }
  return { remaining: cap - used };
}
export async function returnAllowance(redis, { packId, kind, n = 1 }) {
  const left = await redis.incrBy(usedKey(packId, kind), -n);
  if (left < 0) await redis.incrBy(usedKey(packId, kind), -left);
}

// ---- Credit hook for /api/video-studio -----------------------------------------
// Same contract as noopCredits in lib/video-studio-http.js:
//   charge({ account, kind, units, refId, packId? }) -> { ok, via?, error? }
//   refund({ account, kind, units, refId, packId? })
export function createStudioCredits({ live, getRedis, now = () => Date.now() }) {
  return {
    async charge({ account, kind, units = 1, refId, packId }) {
      if (account === "owner" || !live) return { ok: true, via: "free" };
      const redis = getRedis();
      if (!redis) return { ok: false, error: "Billing storage is not connected yet. Nothing was charged." };
      if (packId) {
        try { await takeAllowance(redis, { account, packId, kind: PACK_KIND[kind], n: units, now: now() }); return { ok: true, via: "pack" }; }
        catch (err) { if (err instanceof PackError) return { ok: false, error: err.message, code: err.code }; throw err; }
      }
      const credits = ADDON_CREDITS[kind];
      if (!credits) return { ok: false, error: "That item is not for sale." };
      const paid = await debit(redis, account, creditsToTenths(credits * units), kind, refId, now());
      if (!paid.ok) return { ok: false, error: `That costs ${credits * units} credits and your balance is ${tenthsToCredits(paid.balanceTenths || 0)}. Buy a credit pack to keep going.`, code: "insufficient_credits" };
      return { ok: true, via: "credits" };
    },
    async refund({ account, kind, units = 1, refId, packId }) {
      if (account === "owner" || !live) return;
      const redis = getRedis();
      if (!redis) return;
      if (packId) { await returnAllowance(redis, { packId, kind: PACK_KIND[kind], n: units }); return; }
      await refundDebit(redis, account, refId, now());
    },
  };
}

// ---- Listing video render billing (api/video.js + lib/video-finish.js) ------------
// Returns { ok } or throws PackError. billing is stored on the job so a later failure can refund it.
export async function chargeVideo(redis, { account, duration, id, packId, now }) {
  if (packId) {
    await takeAllowance(redis, { account, packId, kind: "video_seconds", n: duration, now });
    return { account, tenths: 0, pack: { id: packId, seconds: duration } };
  }
  const tenths = creditsToTenths(displayCredits(duration));
  const paid = await debit(redis, account, tenths, "video", id, now);
  if (!paid.ok) return null;
  return { account, tenths };
}
export async function refundVideo(redis, billing, id, now) {
  if (!billing) return;
  if (billing.pack) { await returnAllowance(redis, { packId: billing.pack.id, kind: "video_seconds", n: billing.pack.seconds }); return; }
  await refundDebit(redis, billing.account, id, now);
}
