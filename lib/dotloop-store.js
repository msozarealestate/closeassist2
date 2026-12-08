// Per-agent Dotloop connection records in Upstash Redis.
// The value is the sealed blob from lib/dotloop.js (AES-256-GCM). Redis
// never sees the access token, refresh token, client id, or client secret
// in the clear. Same Redis env pair as the rest of CloseAssist:
//   KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN

import { open, seal } from "./dotloop.js";

export function connectionKey(account) {
  return "dl:conn:" + account;
}

// One live OAuth flow per state nonce. The start step records the nonce;
// the callback consumes it, so a state can finish exactly once and only
// for a flow this server actually started.
export function stateNonceKey(nonce) {
  return "dl:state:" + nonce;
}

export function redisConfig(env = {}) {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "";
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "";
  return { ok: !!(url && token), url, token };
}

export function createDotloopRedis({ url, token, fetchImpl = globalThis.fetch }) {
  const base = String(url).replace(/\/+$/, "");
  async function cmd(...args) {
    const res = await fetchImpl(base, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(args.map((a) => (typeof a === "number" ? String(a) : a))),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) {
      const err = new Error("Dotloop storage is not available.");
      err.code = "storage";
      throw err;
    }
    return j.result;
  }
  return {
    get: (k) => cmd("GET", k),
    set: (k, v) => cmd("SET", k, v),
    setEx: (k, v, sec) => cmd("SET", k, v, "EX", String(sec)),
    getdel: (k) => cmd("GETDEL", k),
    del: (k) => cmd("DEL", k),
  };
}

export async function saveConnection(redis, secret, account, record) {
  await redis.set(connectionKey(account), seal(secret, account, record));
}

export async function loadConnection(redis, secret, account) {
  const raw = await redis.get(connectionKey(account));
  if (raw == null || raw === "") return null;
  return open(secret, account, raw);
}

export async function deleteConnection(redis, account) {
  await redis.del(connectionKey(account));
}

export async function saveStateNonce(redis, nonce, account, ttlSec) {
  if (!redis || !nonce) return;
  const key = stateNonceKey(nonce);
  if (typeof redis.setEx === "function") await redis.setEx(key, account, ttlSec);
  else await redis.set(key, account);
}

// Returns the account the nonce was issued to, or null. Consuming is
// destructive: GETDEL where the client supports it, else read + delete.
export async function consumeStateNonce(redis, nonce) {
  if (!redis || !nonce) return null;
  const key = stateNonceKey(nonce);
  if (typeof redis.getdel === "function") return redis.getdel(key);
  const value = await redis.get(key);
  if (value != null) await redis.del(key);
  return value;
}
