// Small Upstash Redis REST client for CMA / Presentations / MLS replica.
// Same instance and env as accounts/billing/video (either pair works):
//   KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN

export const PRESENT_NOT_CONFIGURED =
  "Storage not configured. The owner must connect Upstash Redis to this project before share links, AI write-ups, and MLS sync can run.";

export function presentStorageConfig(env = process.env) {
  const redisUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "";
  const redisToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "";
  const missing = [];
  if (!redisUrl) missing.push("KV_REST_API_URL (or UPSTASH_REDIS_REST_URL)");
  if (!redisToken) missing.push("KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_TOKEN)");
  return { ok: missing.length === 0, missing, redisUrl, redisToken };
}

export function createPresentRedis({ url, token, fetchImpl = globalThis.fetch }) {
  const base = url.replace(/\/+$/, "");
  async function cmd(...args) {
    const res = await fetchImpl(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args.map((a) => (typeof a === "number" ? String(a) : a))),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error(`Storage error: ${j.error || res.status}`);
    return j.result;
  }
  return {
    get: (k) => cmd("GET", k),
    mget: async (keys) => (keys.length ? cmd("MGET", ...keys) : []),
    set: (k, v, exSeconds) => (exSeconds ? cmd("SET", k, v, "EX", exSeconds) : cmd("SET", k, v)),
    // pairs: [[key, value], ...] in one round trip (no TTL).
    mset: async (pairs) => (pairs.length ? cmd("MSET", ...pairs.flat()) : "OK"),
    del: (k) => cmd("DEL", k),
    incrBy: async (k, n) => Number(await cmd("INCRBY", k, Math.trunc(n))),
    expire: (k, s) => cmd("EXPIRE", k, s),
    sadd: (k, ...ms) => cmd("SADD", k, ...ms),
    srem: (k, ...ms) => cmd("SREM", k, ...ms),
    smembers: async (k) => (await cmd("SMEMBERS", k)) || [],
    lpush: (k, v) => cmd("LPUSH", k, v),
    lrange: async (k, a, b) => (await cmd("LRANGE", k, a, b)) || [],
    ltrim: (k, a, b) => cmd("LTRIM", k, a, b),
  };
}

