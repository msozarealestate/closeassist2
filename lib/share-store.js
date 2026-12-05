// Read-only share links for presentations. The presentation JSON is stored
// in Redis with a TTL; the link carries a signed, expiring token
// "<id>.<expSeconds>.<hmac>" (HMAC-SHA256 over a domain-separated key
// derived from APP_SECRET), so a link can't be forged, extended, or guessed.
import crypto from "node:crypto";

export const DEFAULT_SHARE_DAYS = 30;
export const MAX_SHARE_DAYS = 90;
export const MAX_SHARE_BYTES = 400 * 1024;

const shareKey = (id) => `pres:share:${id}`;
const listKey = (account) => `pres:shares:${account}`;

function hmac(secret, msg) {
  const k = crypto.createHmac("sha256", String(secret)).update("closeassist-share-v1").digest();
  return crypto.createHmac("sha256", k).update(msg).digest("base64url");
}

export function signShareToken(secret, id, expSeconds) {
  const msg = `${id}.${expSeconds}`;
  return `${msg}.${hmac(secret, msg)}`;
}

// -> { ok:true, id, exp } | { ok:false, reason }
export function verifyShareToken(secret, token, nowMs = Date.now()) {
  if (!secret || typeof token !== "string") return { ok: false, reason: "bad_token" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "bad_token" };
  const [id, expStr, sig] = parts;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id) || !/^\d{9,11}$/.test(expStr)) return { ok: false, reason: "bad_token" };
  const expected = hmac(secret, `${id}.${expStr}`);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "bad_signature" };
  const exp = Number(expStr);
  if (nowMs / 1000 > exp) return { ok: false, reason: "expired" };
  return { ok: true, id, exp };
}

export async function createShare(redis, { secret, account, presentation, days = DEFAULT_SHARE_DAYS, nowMs = Date.now(), newId }) {
  const d = Math.min(MAX_SHARE_DAYS, Math.max(1, Math.floor(Number(days) || DEFAULT_SHARE_DAYS)));
  const id = newId ? newId() : crypto.randomBytes(16).toString("base64url");
  const exp = Math.floor(nowMs / 1000) + d * 86400;
  const record = { id, account, createdAt: nowMs, exp, presentation };
  await redis.set(shareKey(id), JSON.stringify(record), d * 86400);
  await redis.lpush(listKey(account), JSON.stringify({ id, exp, title: String(presentation.title || "").slice(0, 120), kind: presentation.kind }));
  await redis.ltrim(listKey(account), 0, 99);
  return { id, exp, token: signShareToken(secret, id, exp) };
}

export async function readShare(redis, id) {
  const raw = await redis.get(shareKey(id));
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
}

export async function revokeShare(redis, { id, account }) {
  const rec = await readShare(redis, id);
  if (!rec) return { ok: false, reason: "not_found" };
  if (rec.account !== account && account !== "owner") return { ok: false, reason: "not_yours" };
  await redis.del(shareKey(id));
  return { ok: true };
}

export async function listShares(redis, account) {
  const rows = await redis.lrange(listKey(account), 0, 49);
  return rows.map((r) => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean);
}

