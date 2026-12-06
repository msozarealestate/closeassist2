// Deps + helpers for /api/video-studio (voiceover and staging add-ons).
// Reuses the Listing Video plumbing (auth, storage config, Redis) and adds the
// stub-by-default providers, the per-agent daily caps, and the credit hook.
import { defaultDeps as videoDeps, gateVideo } from "./video-http.js";
import { chicagoDay } from "./video-guard.js";
import { createStudioProviders, providersLive } from "./video-studio-providers.js";
import { createStudioCredits } from "./video-pricing.js";
import { storageConfig, createUpstashRedis } from "./video-store.js";
import { voiceoverCapFrom, stagingCapFrom, captionsCapFrom } from "./video-studio-config.js";

export { gateVideo };

// ---- Credit hook ----------------------------------------------------------
// This is where Stripe credit charging plugs in later. The API calls
//   await deps.credits.charge({ account, kind, units, refId })  -> { ok, error? }
//   await deps.credits.refund({ account, kind, units, refId })
// around every PAID step (kind: "voiceover" | "staging"). The default does
// nothing, so no credits are charged today. Prices (credits per voiceover /
// per staged photo) are not decided yet and deliberately not defined here.
// When wired, back it with lib/billing-store.js debit()/refundDebit(), the way
// api/video.js does for renders.
export const noopCredits = {
  async charge() { return { ok: true }; },
  async refund() {},
};

export function defaultStudioDeps(env = process.env) {
  return {
    ...videoDeps(env),
    providers: createStudioProviders(env),
    voiceoverCap: () => voiceoverCapFrom(env),
    stagingCap: () => stagingCapFrom(env),
    captionsCap: () => captionsCapFrom(env),
    // Credits: packs, a la carte prices, refunds (lib/video-pricing.js). Charges only when the real providers are on.
    credits: createStudioCredits({
      live: providersLive(env),
      getRedis: () => { const cfg = storageConfig(env); return cfg.ok ? createUpstashRedis({ url: cfg.redisUrl, token: cfg.redisToken }) : null; },
    }),
  };
}

// ---- Per-agent daily caps (Redis; the owner never reaches this) -----------
export const capKey = (kind, account, day) => `vstudio:${kind}:${account}:${day}`;

// -> { ok, used, cap }. Atomically reserves n units for today (America/Chicago).
export async function takeCap(redis, { kind, account, cap, n = 1, now }) {
  const key = capKey(kind, account, chicagoDay(now));
  const used = await redis.incrBy(key, n);
  if (used === n) await redis.expire(key, 2 * 86400);
  if (used > cap) { await redis.incrBy(key, -n); return { ok: false, used: used - n, cap }; }
  return { ok: true, used, cap };
}
export async function giveBackCap(redis, { kind, account, n = 1, now }) {
  const key = capKey(kind, account, chicagoDay(now));
  const left = await redis.incrBy(key, -n);
  if (left < 0) await redis.incrBy(key, -left);
}
export async function capUsed(redis, { kind, account, now }) {
  return Number((await redis.get(capKey(kind, account, chicagoDay(now)))) || 0);
}
