// Dotloop OAuth — step 2.
// Dotloop redirects the browser here after the agent approves (or
// denies) on Dotloop's site. The redirect URL is exactly
// https://closeassist.app/api/dotloop-callback — Dotloop requires that
// match. We verify the signed state, require the state cookie set by
// the start step to match it (only the browser that started the flow
// can finish it), and consume the state's nonce from Redis (a state
// finishes exactly once, and only if this server issued it). Then we
// trade the one-time code for tokens (HTTP Basic client auth) and
// store them encrypted, keyed by the CloseAssist account inside the
// state. The browser is sent back to /app.html?dotloop=<result>.
// Tokens never touch the page.
//
// Requires env: APP_SECRET, DOTLOOP_ENABLED, DOTLOOP_CLIENT_ID,
// DOTLOOP_CLIENT_SECRET, and Redis (KV_REST_API_* or UPSTASH_REDIS_REST_*).

import { dotloopReady, verifyState } from "../lib/dotloop.js";
import { createDotloopFlow } from "../lib/dotloop-flow.js";
import { consumeStateNonce, createDotloopRedis, redisConfig } from "../lib/dotloop-store.js";

export const config = { maxDuration: 15 };

const STATE_COOKIE = "ca_dl_st";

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

function clearStateCookie(res) {
  res.setHeader("Set-Cookie", STATE_COOKIE + "=; Path=/api; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
}

function back(res, q) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Location", "/app.html?" + q);
  return res.status(302).end();
}

function denied(q) {
  if (!q) return false;
  if (q.response === "denied") return true;
  const err = String(q.error || "");
  return err === "access_denied" || err === "denied";
}

export function createDotloopCallbackHandler({ env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(), redis } = {}) {
  return async function handler(req, res) {
    try {
      if (!dotloopReady(env)) return back(res, "dotloop=unavailable");
      const q = req.query || {};
      if (denied(q)) return back(res, "dotloop=denied");
      const st = verifyState(env.APP_SECRET, q.state, now());
      if (!st || !q.code) return back(res, "dotloop=error");
      // The finishing browser must be the one that started the flow: the
      // HttpOnly cookie set at the start has to carry the same state.
      if (!readStateCookie(req) || readStateCookie(req) !== String(q.state)) return back(res, "dotloop=error");
      clearStateCookie(res);

      const store = redis || (() => {
        const cfg = redisConfig(env);
        return cfg.ok ? createDotloopRedis({ url: cfg.url, token: cfg.token, fetchImpl }) : null;
      })();
      if (!store) return back(res, "dotloop=error");
      // Single use: the nonce must be one this server issued, unconsumed,
      // and issued for the same account the state names.
      const issuedTo = await consumeStateNonce(store, st.n);
      if (!issuedTo || issuedTo !== st.acct) return back(res, "dotloop=error");

      const flow = createDotloopFlow({ env, fetchImpl, now, redis: store });
      const result = await flow.completeLogin(st.acct, q.code, String(q.state));
      if (!result.ok) return back(res, result.reason === "unavailable" ? "dotloop=unavailable" : "dotloop=error");
      return back(res, "dotloop=connected");
    } catch {
      return back(res, "dotloop=error");
    }
  };
}

export default function handler(req, res) {
  return createDotloopCallbackHandler()(req, res);
}
