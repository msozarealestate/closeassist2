// CloseAssist -> Dotloop connector.
// Actions (body.action), all POST:
//   "status"      -> whether THIS signed-in agent is connected, plus a
//                    display name. No Dotloop call, no tokens.
//   "disconnect"  -> best-effort revoke at Dotloop, then delete the
//                    encrypted record. Still works when the feature is
//                    off, so a stored connection can be removed. The
//                    revoke is the only Dotloop call on that path, and
//                    only if an access token is already stored. Refresh
//                    stays off while the feature is off.
//   "options"     -> individual profiles and loop templates for the
//                    signed-in agent's own account.
//   "templates"   -> loop templates for one of those individual profiles.
//   "create_loop" -> open a loop from the offer on screen (Loop-It),
//                    then fill price / earnest / closing when we have them,
//                    and patch the client's phone onto the participant.
//                    The Zapier webhook in the app is a separate path.
//
// Off unless DOTLOOP_ENABLED is on AND DOTLOOP_CLIENT_ID and
// DOTLOOP_CLIENT_SECRET are set. In that case connect, templates, and
// create answer { configured:false } and do not call Dotloop. Status
// and disconnect still read or delete the stored record.
//
// Tokens are sealed with APP_SECRET and stored per CloseAssist account.
// They are never included in a response.

import { accountOf } from "../lib/auth.js";
import { dotloopReady } from "../lib/dotloop.js";
import { createDotloopFlow } from "../lib/dotloop-flow.js";
import { createDotloopRedis, redisConfig } from "../lib/dotloop-store.js";

export const config = { maxDuration: 30 };

const APP_CLIENT = "closeassist-web";
const BUSY = "CloseAssist is getting a lot of use right this minute — wait a minute and try again.";
const RL = new Map();

function rateLimited(req, max, windowMs) {
  const now = Date.now();
  if (RL.size > 5000) RL.clear();
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || (req.socket && req.socket.remoteAddress) || "unknown";
  const hits = (RL.get(ip) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  RL.set(ip, hits);
  return hits.length > max;
}

function corsOrigin(req) {
  if (process.env.ALLOWED_ORIGIN) return process.env.ALLOWED_ORIGIN;
  const o = req.headers.origin;
  if (!o) return "*";
  try { return new URL(o).host === req.headers.host ? o : "https://" + req.headers.host; } catch { return "*"; }
}

export function createDotloopHandler({ env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(), redis } = {}) {
  return async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", corsOrigin(req));
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token, x-app-client");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Vary", "Origin");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    if (req.headers["x-app-client"] !== APP_CLIENT) {
      return res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app." });
    }
    if (rateLimited(req, 120, 10 * 60 * 1000)) return res.status(429).json({ error: BUSY });

    const store = redis || (() => {
      const cfg = redisConfig(env);
      return cfg.ok ? createDotloopRedis({ url: cfg.url, token: cfg.token, fetchImpl }) : null;
    })();
    const flow = createDotloopFlow({ env, fetchImpl, now, redis: store });

    // Feature off: do not start a login, list templates, or create a loop.
    // Status can still report a stored connection, and disconnect can
    // delete it (best-effort revoke of the stored access token only).
    if (!dotloopReady(env)) {
      let body = {};
      try { body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {}); }
      catch { body = {}; }
      const action = body.action || "status";
      if (action !== "status" && action !== "disconnect") {
        return res.status(200).json({ configured: false, connected: false, label: "" });
      }
      const secret = env.APP_SECRET;
      const acct = secret ? accountOf(secret, req.headers["x-app-token"]) : null;
      if (!acct) {
        if (action === "disconnect") return res.status(401).json({ error: "Sign in to CloseAssist first." });
        return res.status(200).json({ configured: false, connected: false, label: "" });
      }
      try {
        if (action === "status") return res.status(200).json(await flow.status(acct));
        return res.status(200).json(await flow.disconnect(acct));
      } catch {
        return res.status(500).json({ error: "Dotloop is not available." });
      }
    }

    const secret = env.APP_SECRET;
    if (!secret) return res.status(500).json({ error: "Server missing APP_SECRET." });
    const acct = accountOf(secret, req.headers["x-app-token"]);
    if (!acct) return res.status(401).json({ error: "Sign in to CloseAssist first." });

    let body;
    try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
    catch { return res.status(400).json({ error: "Bad request body." }); }
    const action = body.action || "status";

    try {
      if (action === "status") return res.status(200).json(await flow.status(acct));
      if (action === "disconnect") return res.status(200).json(await flow.disconnect(acct));
      if (action === "options") return res.status(200).json(await flow.choices(acct));
      if (action === "templates") return res.status(200).json(await flow.templates(acct, body));
      if (action === "create_loop") return res.status(200).json(await flow.createLoop(acct, body));
      return res.status(400).json({ error: "Unknown action." });
    } catch {
      return res.status(500).json({ error: "Dotloop is not available." });
    }
  };
}

export default function handler(req, res) {
  return createDotloopHandler()(req, res);
}
