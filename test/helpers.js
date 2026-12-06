// Test fakes: in-memory Redis, fake Blob, fake Gemini provider, req/res.
import { sign } from "../lib/auth.js";

export const SECRET = "test-secret-not-real";

export class MemoryRedis {
  constructor() { this.kv = new Map(); this.z = new Map(); }
  async get(k) { return this.kv.has(k) ? this.kv.get(k) : null; }
  async set(k, v) { this.kv.set(k, String(v)); return "OK"; }
  async setNx(k, v) { if (this.kv.has(k)) return false; this.kv.set(k, String(v)); return true; }
  async del(k) { this.kv.delete(k); return 1; }
  async incrBy(k, n) { const v = Number(this.kv.get(k) || 0) + n; this.kv.set(k, String(v)); return v; }
  async expire() { return 1; }
  _l(k) { if (!this._lists) this._lists = new Map(); if (!this._lists.has(k)) this._lists.set(k, []); return this._lists.get(k); }
  async lpush(k, v) { const a = this._l(k); a.unshift(v); return a.length; }
  async lrange(k, start, stop) { return this._l(k).slice(start, stop + 1); }
  async ltrim(k, start, stop) { const a = this._l(k); this._lists.set(k, a.slice(start, stop + 1)); return "OK"; }
  _z(k) { if (!this.z.has(k)) this.z.set(k, new Map()); return this.z.get(k); }
  async zadd(k, score, m) { this._z(k).set(m, score); return 1; }
  async zrem(k, m) { return this._z(k).delete(m) ? 1 : 0; }
  async zcard(k) { return this._z(k).size; }
  async zremRangeByScore(k, min, max) { for (const [m, s] of this._z(k)) if (s >= min && s <= max) this._z(k).delete(m); return 1; }
  async zminScore(k) { const s = [...this._z(k).values()]; return s.length ? Math.min(...s) : null; }
}

export function fakeProvider({ start, get } = {}) {
  const calls = { start: 0, get: 0, download: 0, lastStart: null };
  return {
    calls,
    startJob: async (p) => { calls.start++; calls.lastStart = p; return start ? start(p) : { id: "interactions/abc123", status: "running" }; },
    getJob: async (id) => { calls.get++; return get ? get(id) : { id, status: "running" }; },
    download: async () => { calls.download++; return Buffer.from("mp4bytes"); },
  };
}

export function makeDeps({ env = {}, redis = new MemoryRedis(), provider = fakeProvider(), storageOk = true, now = 1_796_400_000_000, providerKey = true } = {}) {
  const uploads = [];
  let n = 0;
  const deps = {
    env: { APP_SECRET: SECRET, ...env },
    storageConfig: () => storageOk
      ? { ok: true, missing: [], redisUrl: "x", redisToken: "x", blobToken: "x" }
      : { ok: false, missing: ["KV_REST_API_URL (or UPSTASH_REDIS_REST_URL)", "BLOB_READ_WRITE_TOKEN"] },
    makeRedis: () => redis,
    makeBlob: () => ({ putVideo: async (path, bytes) => { uploads.push({ path, bytes }); return `https://blob.example/${path}`; } }),
    makeProvider: () => provider,
    hasProviderKey: () => providerKey,
    now: () => deps._now,
    newId: () => `job-0000-${String(++n).padStart(4, "0")}`,
    _now: now,
  };
  return { deps, redis, provider, uploads };
}

export const ownerToken = () => sign(SECRET, undefined, "owner");
export const guestToken = () => sign(SECRET, undefined, "guest");

// Smallest valid headers for each format (content after the magic is irrelevant to the sniff).
export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 1)]);
export const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(60, 1)]);
export const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(60, 1)]);

export function validBody(over = {}) {
  return {
    prompt: "Slow push-in across the kitchen island toward the window.",
    duration: 8, aspect_ratio: "16:9", resolution: "720p",
    images: [{ data: JPEG.toString("base64") }],
    has_people: false,
    acknowledgements: { no_property_changes: true, ai_disclosure: true },
    ...over,
  };
}

export function mockReq({ method = "POST", token = ownerToken(), client = "closeassist-web", body, query, headers: extraHeaders } = {}) {
  const headers = { host: "closeassist.app" };
  if (client) headers["x-app-client"] = client;
  if (token) headers["x-app-token"] = token;
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return { method, headers, body, query: query || {} };
}

export function mockRes() {
  const res = { statusCode: 200, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.end = () => res;
  return res;
}

// 24 kHz mono 16-bit WAV, like the TTS reply.
export function wavOf(seconds, { rate = 24000, header = "exact" } = {}) {
  const n = Math.round(rate * seconds) * 2;
  const b = Buffer.alloc(44 + n);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVE", 8); b.write("fmt ", 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36);
  b.writeUInt32LE(header === "zero" ? 0 : n, 40);
  return b;
}
