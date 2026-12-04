// QuickBooks Online OAuth — step 1 (2026-12-03).
// The app POSTs here (with its app token) and gets back the Intuit
// authorize URL; the browser then goes to Intuit's own login + consent
// screen. No QuickBooks password is ever typed into CloseAssist.
//
// The OAuth `state` value is an HMAC-signed payload carrying the
// CloseAssist account (owner/guest) that started the flow, so the
// callback can bind the resulting QBO tokens to that account — a
// guest on the same browser can never ride the owner's connection.
// Same pattern as api/fub-auth.js.
//
// Requires env: APP_SECRET, QBO_CLIENT_ID. If QBO_CLIENT_ID is not
// set yet (Q0 app registration pending), the endpoint answers
// { configured:false } so the app can show setup-pending copy
// instead of an error.

import crypto from "crypto";
import { accountOf } from "../lib/auth.js";

export const config = { maxDuration: 10 };

const APP_CLIENT = "closeassist-web";
const INTUIT_AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
const QBO_SCOPE = "com.intuit.quickbooks.accounting";

export function signState(secret, acct) {
  const payload = Buffer.from(JSON.stringify({
    n: crypto.randomBytes(16).toString("hex"),
    acct: acct === "guest" ? "guest" : "owner",
    exp: Date.now() + 15 * 60 * 1000,
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return payload + "." + sig;
}

export default function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOWED_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token, x-app-client");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Vary", "Origin");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });

  if (req.headers["x-app-client"] !== APP_CLIENT) {
    return res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app." });
  }
  const secret = process.env.APP_SECRET;
  if (!secret) return res.status(500).json({ error: "Server missing APP_SECRET." });
  const clientId = process.env.QBO_CLIENT_ID;
  if (!clientId) {
    return res.status(200).json({ configured: false });
  }

  const acct = accountOf(secret, req.headers["x-app-token"]) || "owner";
  const state = signState(secret, acct);
  const redirectUri = "https://" + req.headers.host + "/api/qbo-callback";
  const url = INTUIT_AUTHORIZE_URL
    + "?client_id=" + encodeURIComponent(clientId)
    + "&scope=" + encodeURIComponent(QBO_SCOPE)
    + "&redirect_uri=" + encodeURIComponent(redirectUri)
    + "&response_type=code"
    + "&state=" + encodeURIComponent(state);
  return res.status(200).json({ configured: true, url });
}
