// /api/org — brokerage branding.
//   POST { action:"get" }               -> { branding }  (any signed-in session)
//   POST { action:"set", branding }     -> { branding }  (owner only)
import { getBranding, setBranding, OrgError, DEFAULT_BRANDING } from "../lib/org-store.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps } from "../lib/present-http.js";

export const config = { maxDuration: 15 };

export function createOrgHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const account = await gate(req, res, deps, body.action === "set" ? "owner" : "any");
    if (!account) return;
    const cfg = deps.storageConfig();
    if (body.action === "get") {
      if (!cfg.ok) return res.status(200).json({ branding: { ...DEFAULT_BRANDING }, stored: false });
      return res.status(200).json({ branding: await getBranding(deps.makeRedis(cfg)), stored: true, canEdit: account === "owner" });
    }
    if (body.action === "set") {
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      try {
        return res.status(200).json({ branding: await setBranding(deps.makeRedis(cfg), body.branding || {}) });
      } catch (err) {
        if (err instanceof OrgError) return res.status(400).json({ error: err.message, code: err.code });
        throw err;
      }
    }
    return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
  };
}

export default async function handler(req, res) {
  try {
    return await createOrgHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("org fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}

