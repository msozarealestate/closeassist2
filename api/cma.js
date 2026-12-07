// POST /api/cma  { action, ... }
//   config     -> which comp sources are available (MRED connected? sample?)
//   sample     -> SAMPLE DATA – not real listings (subject + comps)
//   compute    -> run the CMA math on the comps the agent supplies
//   lookup     -> MRED subject lookup by MLS # (needs MLSGRID_TOKEN; member)
//   search     -> MRED comps from our local replica (needs token + sync; member)
//   narrative  -> AI pricing write-up from the computed numbers only (member)
// compute/sample/config: any signed-in session. AI + MLS: owner or active agent.
import { runCma, CmaError } from "../lib/cma.js";
import { writeNarrative, templateNarrative } from "../lib/cma-narrative.js";
import { SAMPLE_COMPS, SAMPLE_SUBJECT, SAMPLE_LABEL } from "../lib/mls-sample.js";
import { MLS_NOT_CONFIGURED, MlsError, searchComps, getSyncState, zipSynced } from "../lib/mls-grid.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps, chicagoDay } from "../lib/present-http.js";

export const config = { maxDuration: 60 };

const send = (res, err) => {
  const status = err.status || 500;
  return res.status(status).json({ error: status === 500 ? "Something went wrong." : err.message, code: err.code || "error" });
};

export function createCmaHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const action = String(body.action || "");
    const level = ["lookup", "search", "narrative"].includes(action) ? "member" : "any";
    const account = await gate(req, res, deps, level);
    if (!account) return;

    try {
      if (action === "config") {
        const m = deps.mlsConfig();
        let sync = null;
        const cfg = deps.storageConfig();
        if (m.ok && cfg.ok) sync = await getSyncState(deps.makeRedis(cfg)).catch(() => null);
        return res.status(200).json({
          mls: { connected: m.ok, system: "MRED (via MLS Grid)", zips: m.zips, zipPrefixes: m.zipPrefixes || [], synced: sync ? sync.count || 0 : 0, lastSync: sync ? sync.updatedAt : null },
          ai: deps.hasAiKey(),
          storage: cfg.ok,
          account: account === "owner" ? "owner" : account === "guest" ? "guest" : "agent",
        });
      }
      if (action === "sample") {
        return res.status(200).json({ label: SAMPLE_LABEL, subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS });
      }
      if (action === "compute") {
        const result = runCma({ subject: body.subject, comps: body.comps, adjustments: body.adjustments, minBandPct: body.minBandPct ?? 2 });
        return res.status(200).json({ result });
      }
      if (action === "lookup" || action === "search") {
        const m = deps.mlsConfig();
        if (!m.ok) return res.status(503).json({ error: MLS_NOT_CONFIGURED, code: "mls_not_configured" });
        const cfg = deps.storageConfig();
        if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
        const redis = deps.makeRedis(cfg);
        if (action === "lookup") {
          const id = String(body.listingId || "").trim();
          if (!/^[A-Za-z]{0,3}\d{5,12}$/.test(id)) return res.status(400).json({ error: "Enter an MLS number like 12345678.", code: "bad_listing_id" });
          const subject = await deps.makeMlsClient(m, redis).lookupListing(id);
          if (!subject) return res.status(404).json({ error: "No viewable MRED listing with that number.", code: "not_found" });
          return res.status(200).json({ subject });
        }
        const zips = (Array.isArray(body.zips) ? body.zips : [body.zip]).map((z) => String(z || "").trim()).filter((z) => /^\d{5}$/.test(z));
        if (!zips.length) return res.status(400).json({ error: "Enter a 5-digit ZIP.", code: "bad_zip" });
        const notSynced = zips.filter((z) => !zipSynced(z, m.zips, m.zipPrefixes || []));
        const comps = await searchComps(redis, {
          zips, beds: Number(body.beds) || null, sqftMin: Number(body.sqftMin) || null, sqftMax: Number(body.sqftMax) || null,
          soldWithinDays: Math.min(730, Math.max(30, Number(body.soldWithinDays) || 180)), limit: Math.min(40, Number(body.limit) || 25), now: deps.now,
        });
        return res.status(200).json({ comps, notSynced });
      }
      if (action === "narrative") {
        const lang = body.lang === "es" ? "es" : "en";
        const result = runCma({ subject: body.subject, comps: body.comps, adjustments: body.adjustments, minBandPct: body.minBandPct ?? 2 });
        if (!deps.hasAiKey()) {
          return res.status(200).json({ text: templateNarrative(result, lang), source: "template", reason: "ai_not_configured", disclaimer: result.disclaimer });
        }
        const cfg = deps.storageConfig();
        if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
        const redis = deps.makeRedis(cfg);
        if (account !== "owner") {
          const key = `cma:ai:${account}:${chicagoDay(deps.now())}`;
          const used = await redis.incrBy(key, 1);
          if (used === 1) await redis.expire(key, 2 * 86400);
          if (used > deps.narrativeCap()) {
            return res.status(200).json({ text: templateNarrative(result, lang), source: "template", reason: "daily_cap", disclaimer: result.disclaimer });
          }
        }
        const out = await writeNarrative(result, { lang, generate: deps.generate });
        return res.status(200).json({ ...out, disclaimer: result.disclaimer });
      }
      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof CmaError || err instanceof MlsError) return send(res, err);
      console.error("cma error", err && err.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createCmaHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("cma fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}

