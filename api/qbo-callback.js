// QuickBooks Online OAuth — step 2 (2026-12-03).
// Intuit redirects the browser here after the agent logs in and
// approves (or denies) on Intuit's own site:
//   ?code&state&realmId   (realmId = the QBO company id)
//   ?error=access_denied&state   on denial
// We verify the signed state, trade the one-time code for tokens at
// Intuit's token endpoint (HTTP Basic client auth, form-encoded
// body), and store the tokens + realm in HttpOnly cookies:
//   ca_qbo_at     access token (~60-minute life)
//   ca_qbo_rt     refresh token (rotates; ~100-day life)
//   ca_qbo_realm  the connected company (realm) id
//   ca_qbo_acct   the CloseAssist account the tokens are bound to
// The browser is then sent back into the app with ?qbo=<result>; the
// tokens themselves never touch the page or localStorage.
// Same pattern as api/fub-callback.js.
//
// Requires env: APP_SECRET, QBO_CLIENT_ID, QBO_CLIENT_SECRET.

import crypto from "crypto";

export const config = { maxDuration: 15 };

const INTUIT_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";

function verifyState(secret, state) {
  if (!secret || !state || typeof state !== "string" || !state.includes(".")) return null;
  const [payload, sig] = state.split(".");
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  const a = Buffer.from(sig || "");
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || Date.now() > data.exp) return null;
    return data;
  } catch { return null; }
}

function cookie(name, value, maxAge) {
  return name + "=" + encodeURIComponent(value)
    + "; Path=/; Max-Age=" + maxAge
    + "; HttpOnly; Secure; SameSite=Lax";
}

export default async function handler(req, res) {
  const back = (q) => {
    res.setHeader("Location", "/app.html?" + q);
    return res.status(302).end();
  };
  try {
    const q = req.query || {};
    if (q.error) return back("qbo=denied");
    const st = verifyState(process.env.APP_SECRET, q.state);
    if (!st || !q.code || !q.realmId) return back("qbo=error");
    const clientId = process.env.QBO_CLIENT_ID;
    const clientSecret = process.env.QBO_CLIENT_SECRET;
    if (!clientId || !clientSecret) return back("qbo=error");

    const redirectUri = "https://" + req.headers.host + "/api/qbo-callback";
    const basic = Buffer.from(clientId + ":" + clientSecret).toString("base64");
    const r = await fetch(INTUIT_TOKEN_URL, {
      method: "POST",
      headers: {
        "Authorization": "Basic " + basic,
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: String(q.code),
        redirect_uri: redirectUri,
      }).toString(),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.access_token || !data.refresh_token) return back("qbo=error");

    const rtMaxAge = Number(data.x_refresh_token_expires_in) || 100 * 24 * 3600;
    const acct = st.acct === "guest" ? "guest" : "owner";
    res.setHeader("Set-Cookie", [
      cookie("ca_qbo_at", data.access_token, Number(data.expires_in) || 3600),
      cookie("ca_qbo_rt", data.refresh_token, rtMaxAge),
      cookie("ca_qbo_realm", String(q.realmId), rtMaxAge),
      cookie("ca_qbo_acct", acct, rtMaxAge),
    ]);
    return back("qbo=connected");
  } catch {
    return back("qbo=error");
  }
}
