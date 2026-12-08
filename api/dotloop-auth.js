// Dotloop OAuth — step 1.
// The signed-in app POSTs here. We answer { configured:false } when
// DOTLOOP_ENABLED is off or the client credentials are missing, so the
// page can say Dotloop is not available. When it is on, we record the
// state's nonce in Redis (the callback consumes it, so a flow can only
// be finished once), set a short-lived HttpOnly cookie holding the
// signed state (the CloseAssist account, a nonce, and an expiry), and
// the browser navigates to GET this same path, which redirects to
// Dotloop. The cookie is scoped to /api so the callback can compare it
// against the returned state: only the browser that started the flow
// can finish it. The client id is only on that redirect, which Dotloop
// requires. The client secret is never sent to the browser.
//
// Requires env: APP_SECRET, and (only when the feature is on)
// DOTLOOP_ENABLED, DOTLOOP_CLIENT_ID, DOTLOOP_CLIENT_SECRET, and Redis.

import { accountOf } from "../lib/auth.js";
import { accountCanConnect, authorizeUrl, dotloopReady, signState, verifyState } from "../lib/dotloop.js";
import { createDotloopRedis, redisConfig, saveStateNonce } from "../lib/dotloop-store.js";

export const config = { maxDuration: 10 };

const APP_CLIENT = "closeassist-web";
const STATE_COOKIE = "ca_dl_st";

function cors(req, res) {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOWED_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token, x-app-client");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
}

function stateCookie(value, maxAge) {
  return STATE_COOKIE + "=" + encodeURIComponent(value)
    + "; Path=/api; Max-Age=" + maxAge
    + "; HttpOnly; Secure; SameSite=Lax";
}

function readStateCookie(req) {
  const raw = (req.headers && req.headers.cookie) || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    if (part.slice(0, i).trim() !== STATE_COOKIE) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ""; }
  }
  return "";
}

function back(res, q) {
  res.setHeader("Location", "/app.html?" + q);
  return res.status(302).end();
}

export function createDotloopAuthHandler({ env = process.env, now = () => Date.now(), redis, fetchImpl = globalThis.fetch } = {}) {
  return async function handler(req, res) {
    cors(req, res);
    if (req.method === "OPTIONS") return res.status(200).end();

    if (req.method === "GET") {
      if (!dotloopReady(env)) return back(res, "dotloop=unavailable");
      const secret = env.APP_SECRET;
      const st = verifyState(secret, readStateCookie(req), now());
      if (!st) return back(res, "dotloop=error");
      const url = authorizeUrl(String(env.DOTLOOP_CLIENT_ID).trim(), readStateCookie(req));
      // Keep the cookie alive for the callback (it is compared there and
      // cleared there) with whatever time the state has left.
      const remain = Math.max(1, Math.floor((st.exp - now()) / 1000));
      res.setHeader("Set-Cookie", stateCookie(readStateCookie(req), remain));
      res.setHeader("Location", url);
      return res.status(302).end();
    }

    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    if (req.headers["x-app-client"] !== APP_CLIENT) {
      return res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app." });
    }
    if (!dotloopReady(env)) return res.status(200).json({ configured: false });

    const secret = env.APP_SECRET;
    if (!secret) return res.status(500).json({ error: "Server missing APP_SECRET." });
    const acct = accountOf(secret, req.headers["x-app-token"]);
    if (!acct) return res.status(401).json({ error: "Sign in to CloseAssist first." });
    if (!accountCanConnect(acct)) {
      return res.status(403).json({ error: "The shared guest login can't connect a Dotloop account. Sign in with your own CloseAssist account." });
    }

    const state = signState(secret, acct, now());
    const issued = verifyState(secret, state, now());
    const store = redis || (() => {
      const cfg = redisConfig(env);
      return cfg.ok ? createDotloopRedis({ url: cfg.url, token: cfg.token, fetchImpl }) : null;
    })();
    if (!issued || !store) return res.status(503).json({ error: "Dotloop is not available right now." });
    try {
      await saveStateNonce(store, issued.n, acct, 15 * 60);
    } catch {
      return res.status(503).json({ error: "Dotloop is not available right now." });
    }
    res.setHeader("Set-Cookie", stateCookie(state, 15 * 60));
    return res.status(200).json({ configured: true });
  };
}

export default function handler(req, res) {
  return createDotloopAuthHandler()(req, res);
}
