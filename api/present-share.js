// /api/present-share
//   POST { action:"create", presentation, days }  -> { token, url, exp }   (owner / active agent)
//   POST { action:"revoke", id }                   -> { ok }               (creator or owner)
//   POST { action:"list" }                         -> { shares }           (owner / active agent)
//   GET  ?t=<token>                                -> { presentation }     (public, read-only)
import { createShare, readShare, revokeShare, listShares, verifyShareToken, MAX_SHARE_BYTES } from "../lib/share-store.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps } from "../lib/present-http.js";

export const config = { maxDuration: 15 };

const KINDS = ["seller", "buyer", "tour"];

export function createShareHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    const env = deps.env || process.env;
    const cfg = deps.storageConfig();

    if (req.method === "GET") {
      const token = String((req.query && req.query.t) || "");
      const v = verifyShareToken(env.APP_SECRET, token, deps.now());
      if (!v.ok) return res.status(v.reason === "expired" ? 410 : 404).json({ error: v.reason === "expired" ? "This link has expired." : "This link isn't valid.", code: v.reason });
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      const rec = await readShare(deps.makeRedis(cfg), v.id);
      if (!rec) return res.status(404).json({ error: "This link was turned off or has expired.", code: "not_found" });
      res.setHeader("X-Robots-Tag", "noindex");
      return res.status(200).json({ presentation: rec.presentation, exp: rec.exp });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });

    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const account = await gate(req, res, deps, "member");
    if (!account) return;
    if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);

    if (body.action === "create") {
      const p = body.presentation;
      if (!p || typeof p !== "object" || !KINDS.includes(p.kind)) return res.status(400).json({ error: "Missing presentation.", code: "bad_presentation" });
      const size = Buffer.byteLength(JSON.stringify(p));
      if (size > MAX_SHARE_BYTES) return res.status(413).json({ error: "Presentation is too large to share (try a smaller logo).", code: "too_large" });
      const out = await createShare(redis, { secret: env.APP_SECRET, account, presentation: p, days: body.days, nowMs: deps.now(), newId: deps.newId });
      return res.status(200).json({ token: out.token, id: out.id, exp: out.exp, path: `/present.html?view=${encodeURIComponent(out.token)}` });
    }
    if (body.action === "revoke") {
      const r = await revokeShare(redis, { id: String(body.id || ""), account });
      if (!r.ok) return res.status(r.reason === "not_found" ? 404 : 403).json({ error: r.reason === "not_found" ? "Link not found." : "That link isn't yours.", code: r.reason });
      return res.status(200).json({ ok: true });
    }
    if (body.action === "list") {
      return res.status(200).json({ shares: await listShares(redis, account) });
    }
    return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
  };
}

export default async function handler(req, res) {
  try {
    return await createShareHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("present-share fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}

