// HTTP handlers for CloseAssist billing: pack list, balance, checkout
// (api/billing.js, app-authenticated) and the Stripe webhook
// (api/billing-webhook.js, signature-authenticated). Mirrors the
// video/FUB/QBO handler style: deps are injectable for tests.

import { accountOf } from "./auth.js";
import { PACKS, packById, packBonusPercent, tenthsToCredits } from "./billing-config.js";
import { billingStorageConfig, createBillingRedis, getBalanceTenths, listTxns, creditTopup } from "./billing-store.js";
import { stripeConfig, createStripe, findPackPriceId, verifyWebhookSignature } from "./stripe-client.js";
import { accountStatus } from "./accounts-store.js";

export const APP_CLIENT = "closeassist-web";

function corsOrigin(req) {
  if (process.env.ALLOWED_ORIGIN) return process.env.ALLOWED_ORIGIN;
  const o = req.headers.origin;
  if (!o) return "*";
  try { return new URL(o).host === req.headers.host ? o : "https://" + req.headers.host; } catch { return "*"; }
}

export function setCors(req, res, methods) {
  res.setHeader("Access-Control-Allow-Origin", corsOrigin(req));
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token, x-app-client");
  res.setHeader("Access-Control-Allow-Methods", methods);
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
}

export function defaultDeps(env = process.env) {
  return {
    stripeCfg: () => stripeConfig(env),
    billingCfg: () => billingStorageConfig(env),
    makeRedis: (cfg) => createBillingRedis({ url: cfg.redisUrl, token: cfg.redisToken }),
    makeStripe: (cfg) => createStripe({ secretKey: cfg.secretKey }),
    now: () => Date.now(),
    env,
  };
}

// Any signed-in CloseAssist account (owner or guest) — billing is NOT
// owner-only; each account buys and spends its own balance.
function requireAccount(req, res, env) {
  if (req.headers["x-app-client"] !== APP_CLIENT) {
    res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app.", code: "bad_client" });
    return null;
  }
  if (!env.APP_SECRET) {
    res.status(500).json({ error: "Server missing APP_SECRET.", code: "server_config" });
    return null;
  }
  const account = accountOf(env.APP_SECRET, req.headers["x-app-token"]);
  if (!account) {
    res.status(401).json({ error: "Session expired — please log in again.", code: "auth_required" });
    return null;
  }
  return account;
}

function packsView() {
  return PACKS.map((p) => ({ id: p.id, priceUsd: p.priceUsd, credits: p.credits, bonusPercent: packBonusPercent(p) }));
}

export async function handleBilling(req, res, deps = defaultDeps()) {
  setCors(req, res, "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only." });
  const account = requireAccount(req, res, deps.env);
  if (!account) return;

  const body = req.body || {};
  const action = body.action || "";
  const sCfg = deps.stripeCfg();
  const bCfg = deps.billingCfg();

  if (action === "packs") {
    return res.status(200).json({ configured: sCfg.ok && bCfg.ok, mode: sCfg.mode, packs: packsView() });
  }

  if (!bCfg.ok) {
    return res.status(200).json({ configured: false, error: "Billing storage is not connected yet.", code: "not_configured" });
  }
  const redis = deps.makeRedis(bCfg);

  if (action === "balance") {
    const balanceTenths = await getBalanceTenths(redis, account);
    const txns = await listTxns(redis, account, 20);
    return res.status(200).json({
      configured: sCfg.ok,
      mode: sCfg.mode,
      balanceCredits: tenthsToCredits(balanceTenths),
      txns: txns.map((t) => ({ ...t, credits: tenthsToCredits(Math.abs(t.tenths)), balanceAfterCredits: tenthsToCredits(t.balanceAfter) })),
    });
  }

  if (action === "checkout") {
    if (!sCfg.ok) return res.status(200).json({ configured: false, error: "Payments are not connected yet.", code: "not_configured" });
    // A disabled agent account's old token must not still spend money.
    if (account.startsWith("u_") && (await accountStatus(redis, account)) !== "active") {
      return res.status(403).json({ error: "This account is not active. Contact the owner.", code: "account_not_active" });
    }
    const pack = packById(String(body.packId || ""));
    if (!pack) return res.status(400).json({ error: "Unknown credit pack.", code: "bad_pack" });
    const stripe = deps.makeStripe(sCfg);
    const priceId = findPackPriceId(await stripe.listPrices(), pack.id);
    if (!priceId) return res.status(409).json({ error: "That pack is not set up in Stripe yet.", code: "pack_not_in_stripe" });
    const base = `https://${req.headers.host}`;
    const session = await stripe.createCheckoutSession({
      priceId,
      account,
      packId: pack.id,
      successUrl: `${base}/?billing=success`,
      cancelUrl: `${base}/?billing=cancelled`,
    });
    if (!session || !session.url) return res.status(502).json({ error: "Stripe did not return a checkout page.", code: "stripe_error" });
    return res.status(200).json({ configured: true, url: session.url, sessionId: session.id });
  }

  return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
}

async function readRawBody(req) {
  if (typeof req.rawBody === "string") return req.rawBody;
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody.toString("utf8");
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// Stripe calls this directly — no app token. Authenticity is the
// webhook signature over the raw body; anything else is rejected.
export async function handleBillingWebhook(req, res, deps = defaultDeps()) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only." });
  const sCfg = deps.stripeCfg();
  if (!sCfg.hasWebhookSecret) return res.status(500).json({ error: "Webhook secret not configured.", code: "server_config" });
  const payload = await readRawBody(req);
  const okSig = verifyWebhookSignature({
    payload,
    header: req.headers["stripe-signature"],
    secret: sCfg.webhookSecret,
    nowSec: Math.floor(deps.now() / 1000),
  });
  if (!okSig) return res.status(400).json({ error: "Bad signature.", code: "bad_signature" });

  let event;
  try { event = JSON.parse(payload); } catch { return res.status(400).json({ error: "Bad payload.", code: "bad_payload" }); }

  if (event.type === "checkout.session.completed") {
    const session = (event.data && event.data.object) || {};
    const meta = session.metadata || {};
    const account = meta.ca_account;
    const pack = packById(String(meta.ca_pack || ""));
    // Sessions without our metadata are acknowledged and ignored, so
    // Stripe does not retry them forever.
    if (account && pack) {
      const bCfg = deps.billingCfg();
      if (!bCfg.ok) return res.status(500).json({ error: "Billing storage not configured.", code: "server_config" });
      const redis = deps.makeRedis(bCfg);
      const result = await creditTopup(redis, account, pack, session.id, deps.now());
      return res.status(200).json({ received: true, credited: result.credited });
    }
  }
  return res.status(200).json({ received: true });
}
