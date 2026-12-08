// Listing alerts cron (flag IDX_ALERTS_ENABLED, off by default).
//   GET  /api/idx-alerts   Vercel Cron, Authorization: Bearer <CRON_SECRET>
//                          (same check as /api/mls-sync). Runs at :20 past
//                          each hour, after the hourly MRED sync, in its OWN
//                          function budget (it never shares the sync's 270s).
//   POST /api/idx-alerts { action: "status" | "run" }   owner only
// Reads only our local replica; no MLS Grid request and no AI call. Email goes
// through lib/email-send.js, which stays in dry-run (log only) unless a
// provider is configured.
import { alertsEnabled, runAlerts, STATE_KEY } from "../lib/idx-alerts.js";
import { createEmailSender, OUTBOX_KEY, emailMode } from "../lib/email-send.js";
import { expandSyncZips } from "../lib/mls-grid.js";
import { cronAuthorized } from "./mls-sync.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps } from "../lib/present-http.js";

export const config = { maxDuration: 60 };
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };

export function createIdxAlertsHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    const env = deps.env || process.env;
    const isCron = cronAuthorized(req, env);
    let body = {};
    if (!isCron) {
      if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
      body = readBody(req) || {};
      const account = await gate(req, res, deps, "owner");
      if (!account) return;
    }
    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);
    if (body.action === "status") {
      const outbox = ((await redis.lrange(OUTBOX_KEY, 0, 19)) || []).map(parse).filter(Boolean);
      return res.status(200).json({ enabled: alertsEnabled(env), email: emailMode(env), state: parse(await redis.get(STATE_KEY)), outbox });
    }
    if (!alertsEnabled(env)) return res.status(200).json({ skipped: "alerts_off" });
    // ZIP list only (same MLSGRID_SYNC_ZIPS the sync uses); the MLS Grid token is never touched here.
    const zips0 = String(env.MLSGRID_SYNC_ZIPS || "").split(",").map((z) => z.trim()).filter((z) => /^\d{5}$/.test(z));
    const prefixes = [...new Set(String(env.MLSGRID_SYNC_ZIP_PREFIXES || "").split(",").map((z) => z.trim()).filter((z) => /^\d{3}$/.test(z)))];
    const zips = await expandSyncZips(redis, zips0, prefixes);   // same area the public page serves
    const sender = deps.makeEmailSender ? deps.makeEmailSender(redis) : createEmailSender({ env, redis });
    const nowMs = deps.now ? deps.now() : Date.now();
    const out = await runAlerts({ redis, env, zips, nowMs, sender, ...(deps.agents ? { agents: deps.agents } : {}) });
    return res.status(200).json(out);
  };
}

export default async function handler(req, res) {
  try {
    return await createIdxAlertsHandler(defaultDeps(process.env))(req, res);
  } catch (err) {
    console.error("idx-alerts fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
