import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { sign } from "../lib/auth.js";
import { handleBilling, handleBillingWebhook } from "../lib/billing-http.js";
import { stripeConfig } from "../lib/stripe-client.js";
import { billingStorageConfig, creditTopup, getBalanceTenths } from "../lib/billing-store.js";
import { packById } from "../lib/billing-config.js";

const SECRET = "test-secret-not-real";
const NOW = 1_796_400_000_000;
const WH_SECRET = "whsec_test_value";

class MemoryRedis {
  constructor() { this.kv = new Map(); this.lists = new Map(); }
  async get(k) { return this.kv.has(k) ? this.kv.get(k) : null; }
  async set(k, v) { this.kv.set(k, String(v)); return "OK"; }
  async setNx(k, v) { if (this.kv.has(k)) return false; this.kv.set(k, String(v)); return true; }
  async incrBy(k, n) { const next = (Number(this.kv.get(k)) || 0) + Math.trunc(n); this.kv.set(k, String(next)); return next; }
  async lpush(k, v) { const a = this.lists.get(k) || []; a.unshift(v); this.lists.set(k, a); return a.length; }
  async lrange(k, start, stop) { const a = this.lists.get(k) || []; return a.slice(start, stop + 1); }
  async ltrim(k, start, stop) { const a = this.lists.get(k) || []; this.lists.set(k, a.slice(start, stop + 1)); return "OK"; }
}

function fakeRes() {
  return {
    statusCode: 0, jsonBody: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.jsonBody = o; return this; },
    end() { return this; },
  };
}

function appReq({ token, body }) {
  return {
    method: "POST",
    headers: { "x-app-client": "closeassist-web", "x-app-token": token, host: "closeassist.app" },
    body,
  };
}

function fakeStripe({ prices = [], sessionUrl = "https://checkout.stripe.com/c/pay/cs_test_123" } = {}) {
  const calls = [];
  return {
    calls,
    async listPrices() { return prices; },
    async createCheckoutSession(args) { calls.push(args); return { id: "cs_test_123", url: sessionUrl }; },
  };
}

function makeDeps({ redis = new MemoryRedis(), stripe = fakeStripe(), env = {} } = {}) {
  const fullEnv = { APP_SECRET: SECRET, STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: WH_SECRET, KV_REST_API_URL: "https://x", KV_REST_API_TOKEN: "t", ...env };
  return {
    deps: {
      stripeCfg: () => stripeConfig(fullEnv),
      billingCfg: () => billingStorageConfig(fullEnv),
      makeRedis: () => redis,
      makeStripe: () => stripe,
      now: () => NOW,
      env: fullEnv,
    },
    redis,
    stripe,
  };
}

const ownerToken = () => sign(SECRET, undefined, "owner");
const guestToken = () => sign(SECRET, undefined, "guest");

function signedWebhookReq(payloadObj, { secret = WH_SECRET, ts = Math.floor(NOW / 1000) } = {}) {
  const payload = JSON.stringify(payloadObj);
  const v1 = crypto.createHmac("sha256", secret).update(`${ts}.${payload}`, "utf8").digest("hex");
  return { method: "POST", headers: { "stripe-signature": `t=${ts},v1=${v1}` }, rawBody: payload };
}

const completedEvent = (sessionId = "cs_test_123") => ({
  type: "checkout.session.completed",
  data: { object: { id: sessionId, metadata: { ca_account: "owner", ca_pack: "p40" } } },
});

describe("billing endpoint", () => {
  test("packs lists the four decided packs", async () => {
    const { deps } = makeDeps();
    const res = fakeRes();
    await handleBilling(appReq({ token: ownerToken(), body: { action: "packs" } }), res, deps);
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.configured, true);
    assert.deepEqual(res.jsonBody.packs.map((p) => p.id), ["p20", "p40", "p75", "p150"]);
    assert.equal(res.jsonBody.packs[1].bonusPercent, 15);
  });

  test("packs reports configured:false before the Stripe key exists", async () => {
    const { deps } = makeDeps({ env: { STRIPE_SECRET_KEY: "" } });
    const res = fakeRes();
    await handleBilling(appReq({ token: ownerToken(), body: { action: "packs" } }), res, deps);
    assert.equal(res.jsonBody.configured, false);
  });

  test("balance reflects top-ups and is open to guests (not owner-only)", async () => {
    const { deps, redis } = makeDeps();
    await creditTopup(redis, "guest", packById("p40"), "cs_seed", NOW);
    const res = fakeRes();
    await handleBilling(appReq({ token: guestToken(), body: { action: "balance" } }), res, deps);
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.balanceCredits, 46);
    assert.equal(res.jsonBody.txns.length, 1);
  });

  test("no token is rejected", async () => {
    const { deps } = makeDeps();
    const res = fakeRes();
    await handleBilling(appReq({ token: undefined, body: { action: "balance" } }), res, deps);
    assert.equal(res.statusCode, 401);
  });

  test("checkout binds the session to the account and pack", async () => {
    const stripe = fakeStripe({ prices: [{ id: "price_40", active: true, metadata: { ca_pack: "p40" } }] });
    const { deps } = makeDeps({ stripe });
    const res = fakeRes();
    await handleBilling(appReq({ token: ownerToken(), body: { action: "checkout", packId: "p40" } }), res, deps);
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.url, "https://checkout.stripe.com/c/pay/cs_test_123");
    assert.equal(stripe.calls.length, 1);
    assert.equal(stripe.calls[0].priceId, "price_40");
    assert.equal(stripe.calls[0].account, "owner");
    assert.equal(stripe.calls[0].packId, "p40");
    assert.match(stripe.calls[0].successUrl, /billing=success/);
  });

  test("checkout rejects an unknown pack and a pack missing from Stripe", async () => {
    const { deps } = makeDeps();
    const bad = fakeRes();
    await handleBilling(appReq({ token: ownerToken(), body: { action: "checkout", packId: "p999" } }), bad, deps);
    assert.equal(bad.statusCode, 400);
    const missing = fakeRes();
    await handleBilling(appReq({ token: ownerToken(), body: { action: "checkout", packId: "p75" } }), missing, deps);
    assert.equal(missing.statusCode, 409);
    assert.equal(missing.jsonBody.code, "pack_not_in_stripe");
  });
});

describe("stripe webhook", () => {
  test("a signed completed event credits the pack, once", async () => {
    const { deps, redis } = makeDeps();
    const res = fakeRes();
    await handleBillingWebhook(signedWebhookReq(completedEvent()), res, deps);
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.credited, true);
    assert.equal(await getBalanceTenths(redis, "owner"), 460);

    const replay = fakeRes();
    await handleBillingWebhook(signedWebhookReq(completedEvent()), replay, deps);
    assert.equal(replay.jsonBody.credited, false);
    assert.equal(await getBalanceTenths(redis, "owner"), 460);
  });

  test("a bad signature is rejected and credits nothing", async () => {
    const { deps, redis } = makeDeps();
    const res = fakeRes();
    await handleBillingWebhook(signedWebhookReq(completedEvent(), { secret: "whsec_wrong" }), res, deps);
    assert.equal(res.statusCode, 400);
    assert.equal(await getBalanceTenths(redis, "owner"), 0);
  });

  test("a stale timestamp is rejected", async () => {
    const { deps } = makeDeps();
    const res = fakeRes();
    await handleBillingWebhook(signedWebhookReq(completedEvent(), { ts: Math.floor(NOW / 1000) - 3600 }), res, deps);
    assert.equal(res.statusCode, 400);
  });

  test("expired sessions and foreign sessions are acknowledged without crediting", async () => {
    const { deps, redis } = makeDeps();
    const expired = fakeRes();
    await handleBillingWebhook(signedWebhookReq({ type: "checkout.session.expired", data: { object: { id: "cs_x", metadata: { ca_account: "owner", ca_pack: "p40" } } } }), expired, deps);
    assert.equal(expired.statusCode, 200);
    const foreign = fakeRes();
    await handleBillingWebhook(signedWebhookReq({ type: "checkout.session.completed", data: { object: { id: "cs_y", metadata: {} } } }), foreign, deps);
    assert.equal(foreign.statusCode, 200);
    assert.equal(await getBalanceTenths(redis, "owner"), 0);
  });
});
