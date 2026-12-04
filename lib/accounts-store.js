// CloseAssist agent accounts: sign-up records in Upstash Redis.
// Approval-gated (see accounts-spec.md): sign-up creates a PENDING
// account; only the owner can approve, disable, enable, or reset a
// password. Passwords are scrypt-hashed with a per-user salt — plain
// text passwords are never stored, logged, or returned.
//
// Redis env (same instance as billing/video; either pair works):
//   KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN

import crypto from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(crypto.scrypt);
const ALL_CAP = 500;
const ATTEMPT_WINDOW_SECONDS = 3600;
export const MAX_LOGIN_ATTEMPTS = 10;

export const ACCOUNTS_NOT_CONFIGURED =
  "Accounts storage not configured. The owner must connect Upstash Redis to this project before sign-ups can run.";

export function accountsStorageConfig(env = process.env) {
  const redisUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "";
  const redisToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "";
  const missing = [];
  if (!redisUrl) missing.push("KV_REST_API_URL (or UPSTASH_REDIS_REST_URL)");
  if (!redisToken) missing.push("KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_TOKEN)");
  return { ok: missing.length === 0, missing, redisUrl, redisToken };
}

// Minimal Upstash REST client (mirrors lib/billing-store.js, plus expire/del).
export function createAccountsRedis({ url, token, fetchImpl = globalThis.fetch }) {
  const base = url.replace(/\/+$/, "");
  async function cmd(...args) {
    const res = await fetchImpl(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args.map((a) => (typeof a === "number" ? String(a) : a))),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error(`Accounts storage error: ${j.error || res.status}`);
    return j.result;
  }
  return {
    get: (k) => cmd("GET", k),
    set: (k, v, exSeconds) => (exSeconds ? cmd("SET", k, v, "EX", exSeconds) : cmd("SET", k, v)),
    setNx: async (k, v, exSeconds) => (await cmd("SET", k, v, "NX", ...(exSeconds ? ["EX", exSeconds] : []))) === "OK",
    del: (k) => cmd("DEL", k),
    incrBy: async (k, n) => Number(await cmd("INCRBY", k, Math.trunc(n))),
    expire: (k, s) => cmd("EXPIRE", k, s),
    lpush: (k, v) => cmd("LPUSH", k, v),
    lrange: (k, start, stop) => cmd("LRANGE", k, start, stop),
    ltrim: (k, start, stop) => cmd("LTRIM", k, start, stop),
  };
}

export function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizeEmail(email));
}

const emailKey = (email) => `accounts:email:${normalizeEmail(email)}`;
const recKey = (id) => `accounts:rec:${id}`;
const attemptsKey = (email) => `accounts:attempts:${normalizeEmail(email)}`;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(String(password), salt, 64);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || "").split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  const actual = await scrypt(String(password), salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

async function saveRecord(redis, rec) {
  await redis.set(recKey(rec.id), JSON.stringify(rec));
  return rec;
}

export async function getRecordById(redis, id) {
  const raw = await redis.get(recKey(id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function getRecordByEmail(redis, email) {
  const id = await redis.get(emailKey(email));
  if (!id) return null;
  return getRecordById(redis, id);
}

// One account per email, claimed atomically. Returns
// {ok:true, account} or {ok:false, reason:"email_taken"}.
export async function createAccount(redis, { name, email, password }, now = Date.now()) {
  const id = `u_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const claimed = await redis.setNx(emailKey(email), id);
  if (!claimed) return { ok: false, reason: "email_taken" };
  const rec = {
    id,
    email: normalizeEmail(email),
    name: String(name || "").trim().slice(0, 80),
    pass: await hashPassword(password),
    status: "pending",
    createdAt: now,
    decidedAt: null,
  };
  await saveRecord(redis, rec);
  await redis.lpush("accounts:all", id);
  await redis.ltrim("accounts:all", 0, ALL_CAP - 1);
  return { ok: true, account: rec };
}

export async function setStatus(redis, id, status, now = Date.now()) {
  const rec = await getRecordById(redis, id);
  if (!rec) return null;
  rec.status = status;
  rec.decidedAt = now;
  return saveRecord(redis, rec);
}

export async function setPassword(redis, id, password) {
  const rec = await getRecordById(redis, id);
  if (!rec) return null;
  rec.pass = await hashPassword(password);
  return saveRecord(redis, rec);
}

// Roster for the owner: pending first, then newest. Dedupes the
// rolling id list and drops ids whose records are gone.
export async function listAccounts(redis, limit = 200) {
  const ids = (await redis.lrange("accounts:all", 0, limit - 1)) || [];
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const rec = await getRecordById(redis, id);
    if (rec) out.push(rec);
  }
  const rank = { pending: 0, active: 1, disabled: 2 };
  return out.sort((a, b) => (rank[a.status] - rank[b.status]) || (b.createdAt - a.createdAt));
}

export function publicAccount(rec) {
  if (!rec) return null;
  return { id: rec.id, email: rec.email, name: rec.name, status: rec.status, createdAt: rec.createdAt, decidedAt: rec.decidedAt };
}

// Status check for the money paths: only "active" u_ accounts may
// spend. Owner/guest are not account records and pass through.
export async function accountStatus(redis, account) {
  if (!account || !String(account).startsWith("u_")) return "n/a";
  const rec = await getRecordById(redis, account);
  return rec ? rec.status : "missing";
}

// Login throttling: count failures per email inside a rolling hour.
export async function loginAttempts(redis, email) {
  return Number(await redis.get(attemptsKey(email))) || 0;
}

export async function noteLoginFailure(redis, email) {
  const n = await redis.incrBy(attemptsKey(email), 1);
  if (n === 1) await redis.expire(attemptsKey(email), ATTEMPT_WINDOW_SECONDS);
  return n;
}

export async function clearLoginFailures(redis, email) {
  await redis.del(attemptsKey(email));
}
