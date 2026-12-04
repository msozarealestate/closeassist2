// CloseAssist -> QuickBooks Online connector (Q1: OAuth plumbing).
// Actions (body.action), all POST:
//   "status"     -> how the caller is connected (OAuth login / nothing),
//                   plus the connected company name — no QBO write
//   "disconnect" -> best-effort revoke at Intuit + clear the OAuth
//                   login cookies
// (push-commission / push-expense land in Q2/Q3.)
//
// Auth to QBO: the agent connected via Intuit's own login page
// (api/qbo-auth.js + api/qbo-callback.js); tokens ride in HttpOnly
// cookies bound to the caller's CloseAssist account. API calls use
// Bearer auth; an expired access token is refreshed transparently
// (Intuit rotates the refresh token on every refresh, ~100-day life).
// There is deliberately NO shared/server key fallback — each agent's
// books are theirs alone. Same shape as api/fub.js.
//
// Env: QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_ENV ("sandbox" selects
// the sandbox API host; anything else is production). When the client
// credentials are unset (Q0 pending), actions answer
// { configured:false } instead of erroring.

import { accountOf } from "../lib/auth.js";

export const config = { maxDuration: 30 };

const INTUIT_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const INTUIT_REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";

function qboApiBase() {
  return process.env.QBO_ENV === "sandbox"
    ? "https://sandbox-quickbooks.api.intuit.com"
    : "https://quickbooks.api.intuit.com";
}
function qboConfigured() {
  return !!(process.env.QBO_CLIENT_ID && process.env.QBO_CLIENT_SECRET);
}

async function qboFetch(path, options = {}, cred = {}) {
  const attempt = async (bearer) => {
    const res = await fetch(qboApiBase() + path, {
      ...options,
      headers: {
        "Authorization": "Bearer " + (bearer || ""),
        "Accept": "application/json",
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data };
  };
  let r = await attempt(cred.bearer);
  // OAuth access tokens live ~60 minutes; on a 401, refresh once and retry.
  if (r.status === 401 && cred.bearer && cred.refresh) {
    const fresh = await cred.refresh();
    if (fresh) r = await attempt(fresh);
  }
  return r;
}

// ── OAuth token cookies ──────────────────────────────────────────
function parseCookies(req) {
  const out = {};
  const raw = (req.headers && req.headers.cookie) || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}
function tokenCookie(name, value, maxAge) {
  return name + "=" + encodeURIComponent(value) + "; Path=/; Max-Age=" + maxAge + "; HttpOnly; Secure; SameSite=Lax";
}
function oauthCookieSet(at, rt, realm, acct, expiresIn, rtExpiresIn) {
  const rtMaxAge = Number(rtExpiresIn) || 100 * 24 * 3600;
  return [
    tokenCookie("ca_qbo_at", at, Number(expiresIn) || 3600),
    tokenCookie("ca_qbo_rt", rt, rtMaxAge),
    tokenCookie("ca_qbo_realm", realm, rtMaxAge),
    tokenCookie("ca_qbo_acct", acct, rtMaxAge),
  ];
}
function oauthCookieClear() {
  return ["ca_qbo_at", "ca_qbo_rt", "ca_qbo_realm", "ca_qbo_acct"].map((n) => tokenCookie(n, "", 0));
}
async function refreshQboTokens(rt) {
  const clientId = process.env.QBO_CLIENT_ID;
  const clientSecret = process.env.QBO_CLIENT_SECRET;
  if (!clientId || !clientSecret || !rt) return null;
  try {
    const r = await fetch(INTUIT_TOKEN_URL, {
      method: "POST",
      headers: {
        "Authorization": "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt }).toString(),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.access_token) return null;
    // Intuit rotates the refresh token on every refresh — always keep
    // the newest one it hands back.
    return { at: data.access_token, rt: data.refresh_token || rt, expiresIn: data.expires_in, rtExpiresIn: data.x_refresh_token_expires_in };
  } catch { return null; }
}

function qboErr(r, fallback) {
  const f = r.data && r.data.Fault;
  const fe = f && Array.isArray(f.Error) && f.Error[0];
  return (fe && (fe.Detail || fe.Message)) || r.data?.error_description || r.data?.error || fallback;
}

// ── abuse floor (same shape as api/fub.js) ───────────────────────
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
const GLOBAL = { hour: [], day: [] };
function globalCeiling(hourMax, dayMax) {
  const now = Date.now();
  GLOBAL.hour = GLOBAL.hour.filter((t) => now - t < 3600e3);
  GLOBAL.day = GLOBAL.day.filter((t) => now - t < 86400e3);
  if (GLOBAL.hour.length >= hourMax || GLOBAL.day.length >= dayMax) return true;
  GLOBAL.hour.push(now); GLOBAL.day.push(now);
  return false;
}
function corsOrigin(req) {
  if (process.env.ALLOWED_ORIGIN) return process.env.ALLOWED_ORIGIN;
  const o = req.headers.origin;
  if (!o) return "*";
  try { return new URL(o).host === req.headers.host ? o : "https://" + req.headers.host; } catch (e) { return "*"; }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", corsOrigin(req));
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token, x-app-client");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Vary", "Origin");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });

  if (req.headers["x-app-client"] !== APP_CLIENT) {
    return res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app. If you're in the app, hard-refresh — your copy may be out of date." });
  }
  if (rateLimited(req, 300, 10 * 60 * 1000)) {
    return res.status(429).json({ error: BUSY });
  }
  if (globalCeiling(1000, 6000)) {
    return res.status(429).json({ error: BUSY });
  }

  let body;
  try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
  catch { return res.status(400).json({ error: "Bad request body." }); }

  const action = body.action || "status";
  const configured = qboConfigured();

  // OAuth login: tokens in cookies, bound to the CloseAssist account
  // that connected them. A valid app token naming a DIFFERENT account
  // (owner vs guest on a shared browser) never sees the connection.
  const cookies = parseCookies(req);
  const tokenAcct = accountOf(process.env.APP_SECRET, req.headers["x-app-token"]);
  const oauthBound = !!(cookies.ca_qbo_rt && cookies.ca_qbo_acct && tokenAcct && cookies.ca_qbo_acct === tokenAcct);
  let oauthAt = oauthBound ? (cookies.ca_qbo_at || null) : null;
  const realm = oauthBound ? (cookies.ca_qbo_realm || null) : null;
  const cred = {};
  if (oauthBound) {
    cred.refresh = async () => {
      const t = await refreshQboTokens(cookies.ca_qbo_rt);
      if (!t) return null;
      oauthAt = t.at;
      res.setHeader("Set-Cookie", oauthCookieSet(t.at, t.rt, realm, tokenAcct, t.expiresIn, t.rtExpiresIn));
      return t.at;
    };
    if (!oauthAt) oauthAt = await cred.refresh();
    if (oauthAt) cred.bearer = oauthAt;
  }

  try {
    if (action === "status") {
      if (!configured) return res.status(200).json({ configured: false, connected: false, via: null });
      if (cred.bearer && realm) {
        let label = "";
        try {
          const r = await qboFetch("/v3/company/" + encodeURIComponent(realm) + "/companyinfo/" + encodeURIComponent(realm), {}, cred);
          if (r.ok) {
            const ci = r.data && r.data.CompanyInfo;
            label = (ci && ci.CompanyName) || "";
          }
        } catch { /* company name is a nicety; connected stands without it */ }
        return res.status(200).json({ configured: true, connected: true, via: "oauth", label });
      }
      return res.status(200).json({ configured: true, connected: false, via: null });
    }

    if (action === "disconnect") {
      if (cookies.ca_qbo_rt || cookies.ca_qbo_at) {
        if (configured && (cookies.ca_qbo_rt || cookies.ca_qbo_at)) {
          try {
            await fetch(INTUIT_REVOKE_URL, {
              method: "POST",
              headers: {
                "Authorization": "Basic " + Buffer.from(process.env.QBO_CLIENT_ID + ":" + process.env.QBO_CLIENT_SECRET).toString("base64"),
                "Content-Type": "application/x-www-form-urlencoded",
                "Accept": "application/json",
              },
              body: new URLSearchParams({ token: cookies.ca_qbo_rt || cookies.ca_qbo_at }).toString(),
            });
          } catch { /* revocation is best-effort; clearing cookies disconnects locally regardless */ }
        }
        res.setHeader("Set-Cookie", oauthCookieClear());
      }
      return res.status(200).json({ configured, ok: true });
    }

    return res.status(400).json({ error: "Unknown action." });
  } catch (e) {
    return res.status(500).json({ error: e.message || "Server error." });
  }
}
