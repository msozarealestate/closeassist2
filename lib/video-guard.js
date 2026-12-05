// Spend guard for Listing Video, persisted in Redis so it survives cold starts
// and is shared by every Vercel instance. Ported from ai-video-tool/guard.py.
//
// * Daily cap: estimated cents reserved per America/Chicago day (lv:spend:YYYY-MM-DD).
// * Per-request max: one clip's estimate may not exceed it.
// * Hourly limit: sliding 60-minute window of started renders (lv:hour:<account>).
// A reservation is released (refunded) when the provider refuses or fails a job.
import { GUARD_TZ } from "./video-config.js";

export class GuardError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function chicagoDay(now = Date.now(), tz = GUARD_TZ) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(now));
}

const spendKey = (day) => `lv:spend:${day}`;
const hourKey = (account) => `lv:hour:${account}`;

export function createGuard(redis, { tz = GUARD_TZ } = {}) {
  return {
    async spentToday(now = Date.now()) {
      return Number((await redis.get(spendKey(chicagoDay(now, tz)))) || 0);
    },

    async reserve({ account, member, estimateCents, dailyCapCents, maxRequestCents, perHour, now = Date.now() }) {
      if (estimateCents > maxRequestCents) {
        throw new GuardError("request_too_expensive",
          "That clip is over the per-clip limit. Pick a shorter length.", 400);
      }
      const hk = hourKey(account);
      await redis.zremRangeByScore(hk, 0, now - 3600_000);
      const used = await redis.zcard(hk);
      if (used >= perHour) {
        const oldest = await redis.zminScore(hk);
        const waitMin = oldest ? Math.max(1, Math.floor((oldest + 3600_000 - now) / 60000) + 1) : 60;
        throw new GuardError("rate_limited",
          `Hourly limit reached (${perHour} clips per hour). Try again in about ${waitMin} minute(s).`, 429);
      }
      const day = chicagoDay(now, tz);
      const sk = spendKey(day);
      const total = await redis.incrBy(sk, estimateCents); // atomic in Redis
      await redis.expire(sk, 3 * 24 * 3600);
      if (total > dailyCapCents) {
        await redis.incrBy(sk, -estimateCents);
        const spent = total - estimateCents;
        throw new GuardError("daily_cap",
          "Daily video limit reached. Nothing was sent. The limit resets at midnight Central.", 402);
      }
      await redis.zadd(hk, now, member);
      await redis.expire(hk, 2 * 3600);
      return { day, member, estimateCents, account };
    },

    // Daily-cap-only reservation for the small add-on calls (staging, voiceover, captions):
    // they count toward the same daily dollars but not the hourly "clips" limit.
    async reserveSpend({ estimateCents, dailyCapCents, now = Date.now() }) {
      const day = chicagoDay(now, tz);
      const sk = spendKey(day);
      const total = await redis.incrBy(sk, estimateCents);
      await redis.expire(sk, 3 * 24 * 3600);
      if (total > dailyCapCents) {
        await redis.incrBy(sk, -estimateCents);
        throw new GuardError("daily_cap", "Daily AI spend limit reached. Nothing was sent. The limit resets at midnight Central.", 402);
      }
      return { day, estimateCents };
    },
    async releaseSpend({ day, estimateCents }) {
      const sk = spendKey(day);
      const left = await redis.incrBy(sk, -estimateCents);
      if (left < 0) await redis.incrBy(sk, -left);
    },

    async release({ day, member, estimateCents, account }) {
      const sk = spendKey(day);
      const left = await redis.incrBy(sk, -estimateCents);
      if (left < 0) await redis.incrBy(sk, -left); // never below zero
      await redis.zrem(hourKey(account), member);
    },
  };
}
