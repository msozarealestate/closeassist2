// Storage for Listing Video: Upstash Redis (job records + spend ledger) and
// Vercel Blob (finished MP4s). Fails CLOSED: if either is not configured the
// API refuses to start a render, so nothing is ever billed without a ledger.
//
// Redis env (either pair works; Vercel's Upstash Marketplace integration sets KV_*):
//   KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
// Blob env: BLOB_READ_WRITE_TOKEN (set automatically when a Blob store is connected).

export const STORAGE_NOT_CONFIGURED =
  "Video storage not configured. The owner must connect Upstash Redis and Vercel Blob to this project before renders can run. Nothing was sent or charged.";

export function storageConfig(env = process.env) {
  const redisUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "";
  const redisToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "";
  const blobToken = env.BLOB_READ_WRITE_TOKEN || "";
  const missing = [];
  if (!redisUrl) missing.push("KV_REST_API_URL (or UPSTASH_REDIS_REST_URL)");
  if (!redisToken) missing.push("KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_TOKEN)");
  if (!blobToken) missing.push("BLOB_READ_WRITE_TOKEN");
  return { ok: missing.length === 0, missing, redisUrl, redisToken, blobToken };
}

// Minimal Upstash REST client: POST the command array to the base URL.
export function createUpstashRedis({ url, token, fetchImpl = globalThis.fetch }) {
  const base = url.replace(/\/+$/, "");
  async function cmd(...args) {
    const res = await fetchImpl(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args.map((a) => (typeof a === "number" ? String(a) : a))),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error(`Video storage error: ${j.error || res.status}`);
    return j.result;
  }
  return {
    get: (k) => cmd("GET", k),
    set: (k, v, exSeconds) => (exSeconds ? cmd("SET", k, v, "EX", exSeconds) : cmd("SET", k, v)),
    setNx: async (k, v, exSeconds) => (await cmd("SET", k, v, "NX", "EX", exSeconds)) === "OK",
    del: (k) => cmd("DEL", k),
    incrBy: async (k, n) => Number(await cmd("INCRBY", k, Math.trunc(n))),
    expire: (k, s) => cmd("EXPIRE", k, s),
    lpush: (k, v) => cmd("LPUSH", k, v),
    lrange: (k, start, stop) => cmd("LRANGE", k, start, stop),
    ltrim: (k, start, stop) => cmd("LTRIM", k, start, stop),
    zadd: (k, score, member) => cmd("ZADD", k, score, member),
    zrem: (k, member) => cmd("ZREM", k, member),
    zcard: async (k) => Number(await cmd("ZCARD", k)),
    zremRangeByScore: (k, min, max) => cmd("ZREMRANGEBYSCORE", k, min, max),
    zminScore: async (k) => {
      const r = await cmd("ZRANGE", k, 0, 0, "WITHSCORES");
      return Array.isArray(r) && r.length >= 2 ? Number(r[1]) : null;
    },
  };
}

export function createBlobStore({ token }) {
  return {
    async putVideo(pathname, bytes) {
      const { put } = await import("@vercel/blob");
      // Public-but-unguessable URL (random suffix). Phase A is owner-only;
      // switch to private Blob access before any public launch.
      const r = await put(pathname, bytes, {
        access: "public", contentType: "video/mp4", token, addRandomSuffix: true,
      });
      return r.url;
    },
    // Narration audio and similar small files the composer needs. Same public-but-unguessable URL rule.
    async putAsset(pathname, bytes, contentType) {
      const { put } = await import("@vercel/blob");
      const r = await put(pathname, bytes, { access: "public", contentType, token, addRandomSuffix: true });
      return r.url;
    },
  };
}

// Job records
const jobKey = (id) => `lv:job:${id}`;
export async function saveJob(redis, job, ttl) { await redis.set(jobKey(job.id), JSON.stringify(job), ttl); return job; }
export async function loadJob(redis, id) {
  const raw = await redis.get(jobKey(id));
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
}
