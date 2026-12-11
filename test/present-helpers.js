// Fakes for the CMA / Presentations tests. No network, no paid calls.
import { sign } from "../lib/auth.js";
import { MemoryRedis, SECRET, mockReq, mockRes } from "./helpers.js";

export { SECRET, mockReq, mockRes };

// MemoryRedis + the set/mget ops the MLS replica uses.
export class PresentRedis extends MemoryRedis {
  constructor() { super(); this.sets = new Map(); this.ttl = new Map(); }
  async set(k, v, ex) { this.kv.set(k, String(v)); if (ex) this.ttl.set(k, ex); return "OK"; }
  async mset(pairs) { for (const [k, v] of pairs) this.kv.set(k, String(v)); return "OK"; }
  async mget(keys) { return keys.map((k) => (this.kv.has(k) ? this.kv.get(k) : null)); }
  _s(k) { if (!this.sets.has(k)) this.sets.set(k, new Set()); return this.sets.get(k); }
  async sadd(k, ...ms) { let n = 0; for (const m of ms) { if (!this._s(k).has(m)) n++; this._s(k).add(m); } return n; }
  async srem(k, ...ms) { let n = 0; for (const m of ms) if (this._s(k).delete(m)) n++; return n; }
  async smembers(k) { return [...this._s(k)]; }
  async del(k) { this.kv.delete(k); if (this._lists) this._lists.delete(k); this.sets.delete(k); return 1; }
}

export const tokenFor = (account) => sign(SECRET, undefined, account);

export async function addAgent(redis, id, status = "active") {
  await redis.set(`accounts:rec:${id}`, JSON.stringify({ id, email: `${id}@example.com`, name: "Agent", status }));
}

export function presentDeps({ redis = new PresentRedis(), storageOk = true, mls = { ok: false, token: "", zips: [] }, aiKey = true, generate, mlsClient, cap = 20, now = 1_796_400_000_000, env = {} } = {}) {
  const calls = { generate: 0 };
  const deps = {
    env: { APP_SECRET: SECRET, ...env },
    storageConfig: () => (storageOk ? { ok: true, missing: [], redisUrl: "x", redisToken: "x" } : { ok: false, missing: ["KV_REST_API_URL"] }),
    makeRedis: () => redis,
    mlsConfig: () => mls,
    makeMlsClient: () => mlsClient,
    hasAiKey: () => aiKey,
    generate: async (p) => { calls.generate++; calls.last = p; return generate ? generate(p) : "The comps support pricing near the midpoint."; },
    narrativeCap: () => cap,
    now: () => now,
  };
  return { deps, redis, calls };
}

export async function call(handler, reqOpts) {
  const res = mockRes();
  await handler(mockReq(reqOpts), res);
  return res;
}

