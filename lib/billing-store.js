// CloseAssist billing ledger: per-account credit balances in Upstash Redis.
//
// Fails CLOSED like the video store: if Redis is not configured the API
// layer refuses billing actions, so no payment is ever taken without a
// ledger to credit. All amounts are integer tenths of a credit
// (see billing-config.js). Every mutation is idempotent by caller ref:
// a Stripe checkout session can only top up once, and a debit can only
// be refunded once — webhook replays and retries are safe.
//
// Redis env (same instance as Listing Video; either pair works):
//   KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN

import { creditsToTenths } from "./billing-config.js";

export const BILLING_NOT_CONFIGURED =
  "Billing storage not configured. The owner must connect Upstash Redis to this project before credits can be sold. Nothing was charged.";

const EVENT_TTL_SECONDS = 400 * 24 * 3600;
const TXN_CAP = 200;

export function billingStorageConfig(env = process.env) {
  const redisUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "";
  const redisToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "";
  const missing = [];
  if (!redisUrl) missing.push("KV_REST_API_URL (or UPSTASH_REDIS_REST_URL)");
  if (!redisToken) missing.push("KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_TOKEN)");
  return { ok: missing.length === 0, missing, redisUrl, redisToken };
}

// Minimal Upstash REST client (mirrors lib/video-store.js, plus list ops).
export function createBillingRedis({ url, token, fetchImpl = globalThis.fetch }) {
  const base = url.replace(/\/+$/, "");
  async function cmd(...args) {
    const res = await fetchImpl(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args.map((a) => (typeof a === "number" ? String(a) : a))),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error(`Billing storage error: ${j.error || res.status}`);
    return j.result;
  }
  return {
    get: (k) => cmd("GET", k),
    set: (k, v, exSeconds) => (exSeconds ? cmd("SET", k, v, "EX", exSeconds) : cmd("SET", k, v)),
    setNx: async (k, v, exSeconds) => (await cmd("SET", k, v, "NX", "EX", exSeconds)) === "OK",
    incrBy: async (k, n) => Number(await cmd("INCRBY", k, Math.trunc(n))),
    lpush: (k, v) => cmd("LPUSH", k, v),
    lrange: (k, start, stop) => cmd("LRANGE", k, start, stop),
    ltrim: (k, start, stop) => cmd("LTRIM", k, start, stop),
  };
}

const balanceKey = (account) => `billing:${account}:balance_tenths`;
const txnsKey = (account) => `billing:${account}:txns`;
const freeSheetKey = (account) => `billing:${account}:sheet_free_used`;
const eventKey = (ref) => `billing:events:${ref}`;
const debitKey = (ref) => `billing:debits:${ref}`;

export async function getBalanceTenths(redis, account) {
  const raw = await redis.get(balanceKey(account));
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

async function recordTxn(redis, account, txn) {
  await redis.lpush(txnsKey(account), JSON.stringify(txn));
  await redis.ltrim(txnsKey(account), 0, TXN_CAP - 1);
}

export async function listTxns(redis, account, limit = 20) {
  const rows = (await redis.lrange(txnsKey(account), 0, Math.max(0, limit - 1))) || [];
  return rows
    .map((r) => {
      try { return JSON.parse(r); } catch { return null; }
    })
    .filter(Boolean);
}

// Credit a purchased pack. Idempotent by ref (the Stripe checkout
// session id): a replayed webhook returns credited:false and the
// balance does not move.
export async function creditTopup(redis, account, pack, ref, now = Date.now()) {
  const first = await redis.setNx(eventKey(`topup:${ref}`), "1", EVENT_TTL_SECONDS);
  const tenths = creditsToTenths(pack.credits);
  if (!first) return { ok: true, credited: false, balanceTenths: await getBalanceTenths(redis, account) };
  const balance = await redis.incrBy(balanceKey(account), tenths);
  await recordTxn(redis, account, { ts: now, kind: "topup", tenths, ref, packId: pack.id, balanceAfter: balance });
  return { ok: true, credited: true, balanceTenths: balance };
}

// Draw the balance down for a render or sheet. Refuses when the
// balance cannot cover it; the balance never goes negative.
export async function debit(redis, account, tenths, kind, ref, now = Date.now()) {
  const amount = Math.trunc(Number(tenths));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "bad_amount" };
  const balance = await getBalanceTenths(redis, account);
  if (balance < amount) return { ok: false, reason: "insufficient", balanceTenths: balance };
  const after = await redis.incrBy(balanceKey(account), -amount);
  await redis.set(debitKey(ref), JSON.stringify({ account, tenths: amount, kind, refunded: false }), EVENT_TTL_SECONDS);
  await recordTxn(redis, account, { ts: now, kind, tenths: -amount, ref, balanceAfter: after });
  return { ok: true, balanceTenths: after };
}

// Restore a previous debit (e.g. the provider failed the render).
// Idempotent: a second refund for the same ref is a no-op.
export async function refundDebit(redis, account, ref, now = Date.now()) {
  const raw = await redis.get(debitKey(ref));
  if (!raw) return { ok: false, reason: "unknown_ref" };
  let rec;
  try { rec = JSON.parse(raw); } catch { return { ok: false, reason: "unknown_ref" }; }
  if (rec.account !== account) return { ok: false, reason: "unknown_ref" };
  if (rec.refunded) return { ok: true, refunded: false, balanceTenths: await getBalanceTenths(redis, account) };
  rec.refunded = true;
  await redis.set(debitKey(ref), JSON.stringify(rec), EVENT_TTL_SECONDS);
  const after = await redis.incrBy(balanceKey(account), rec.tenths);
  await recordTxn(redis, account, { ts: now, kind: "refund", tenths: rec.tenths, ref, balanceAfter: after });
  return { ok: true, refunded: true, balanceTenths: after };
}

// Character Studio free first sheet: claimable exactly once per account.
export async function claimFreeSheet(redis, account) {
  const first = await redis.setNx(freeSheetKey(account), "1", EVENT_TTL_SECONDS);
  return first === true;
}

export async function freeSheetUsed(redis, account) {
  return (await redis.get(freeSheetKey(account))) === "1";
}
