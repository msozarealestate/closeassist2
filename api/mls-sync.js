// POST /api/mls-sync — owner-only, manual "pull the next batch" for the
// local MRED replica (MLS Grid is replication-only). Each call makes at most
// a few throttled requests and saves where it stopped.
// Vercel Cron also hits this path once a day (see vercel.json "crons") with
// a GET carrying Authorization: Bearer <redacted> — that path skips the app
// session gate and pulls more pages per run, so the initial import finishes
// in days instead of months of manual clicks.
import { MLS_NOT_CONFIGURED, MlsError, syncRun, getSyncState } from "../lib/mls-grid.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps } from "../lib/present-http.js";

export const config = { maxDuration: 300 };

// Pages per scheduled run (manual owner runs keep the mls-grid default of 3).
export const CRON_PAGES = 12;

export function cronAuthorized(req, env) {
  const secret = env && env.CRON_SECRET;
  if (!secret) return false;
  const auth = req.headers && req.headers.authorization;
  return typeof auth === "string" && auth === ("Bearer " + secret);
}

export function createMlsSyncHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    const isCron = cronAuthorized(req, deps.env || process.env);
    let body = {};
    if (!isCron) {
      if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
      body = readBody(req) || {};
      const account = await gate(req, res, deps, "owner");
      if (!account) return;
    }
    const m = deps.mlsConfig();
    if (!m.ok) return res.status(503).json({ error: MLS_NOT_CONFIGURED, code: "mls_not_configured" });
    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);
    try {
      if (body.action === "status") return res.status(200).json({ state: await getSyncState(redis), zips: m.zips });
      const out = await syncRun({ client: deps.makeMlsClient(m, redis), redis, zips: m.zips, now: deps.now, ...(isCron ? { pages: CRON_PAGES } : {}) });
      return res.status(200).json({ fetched: out.fetched, kept: out.kept, removed: out.removed, phase: out.state.phase, more: !!out.state.next, total: out.state.count });
    } catch (err) {
      if (err instanceof MlsError) return res.status(err.status).json({ error: err.message, code: err.code });
      throw err;
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createMlsSyncHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("mls-sync fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}

