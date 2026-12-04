// Thin Stripe API client over fetch — no SDK dependency, same style as
// the other CloseAssist libs. Only what billing needs: Checkout session
// creation, pack price lookup, and webhook signature verification.
// Keys live in Vercel env (STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET)
// and are delivered browser-to-browser; they never pass through chat.

import crypto from "node:crypto";

export function stripeConfig(env = process.env) {
  const secretKey = env.STRIPE_SECRET_KEY || "";
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET || "";
  return {
    ok: !!secretKey,
    secretKey,
    webhookSecret,
    hasWebhookSecret: !!webhookSecret,
    mode: env.STRIPE_ENV === "live" ? "live" : "sandbox",
  };
}

export function createStripe({ secretKey, fetchImpl = globalThis.fetch }) {
  async function request(method, path, params) {
    const isPost = method === "POST";
    const qs = params ? new URLSearchParams(params).toString() : "";
    const res = await fetchImpl(`https://api.stripe.com/v1${path}${isPost ? "" : qs ? `?${qs}` : ""}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        ...(isPost ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(isPost ? { body: qs } : {}),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Stripe error: ${(j.error && j.error.message) || res.status}`);
    return j;
  }
  return {
    // Create a hosted Checkout session for one pack. The CloseAssist
    // account and pack ride in metadata so the webhook can credit the
    // right balance without trusting anything the browser sends back.
    async createCheckoutSession({ priceId, account, packId, successUrl, cancelUrl }) {
      return request("POST", "/checkout/sessions", {
        mode: "payment",
        "line_items[0][price]": priceId,
        "line_items[0][quantity]": "1",
        success_url: successUrl,
        cancel_url: cancelUrl,
        client_reference_id: account,
        "metadata[ca_account]": account,
        "metadata[ca_pack]": packId,
      });
    },
    async listPrices() {
      const j = await request("GET", "/prices", { active: "true", limit: "100" });
      return Array.isArray(j.data) ? j.data : [];
    },
  };
}

// Pure helper: find the active price whose metadata tags it as a pack.
export function findPackPriceId(prices, packId) {
  const hit = (prices || []).find((p) => p && p.active !== false && p.metadata && p.metadata.ca_pack === packId);
  return hit ? hit.id : null;
}

// Stripe webhook signature check: header "t=<ts>,v1=<hmac>[,v1=...]",
// signed payload "<ts>.<raw body>", HMAC-SHA256 with the endpoint
// secret. Constant-time compare; 5-minute timestamp tolerance.
export function verifyWebhookSignature({ payload, header, secret, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!payload || !header || !secret) return false;
  let t = null;
  const v1s = [];
  for (const part of String(header).split(",")) {
    const [k, v] = part.split("=", 2);
    if (k === "t") t = v;
    else if (k === "v1") v1s.push(v);
  }
  if (!t || v1s.length === 0) return false;
  const ts = Number(t);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${payload}`, "utf8").digest();
  return v1s.some((v1) => {
    let given;
    try { given = Buffer.from(v1, "hex"); } catch { return false; }
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}
