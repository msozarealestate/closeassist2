import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { sign, verify, accountOf } from "../lib/auth.js";
import { handleAccounts } from "../lib/accounts-http.js";
import { handleBilling } from "../lib/billing-http.js";
import { stripeConfig } from "../lib/stripe-client.js";
import { billingStorageConfig } from "../lib/billing-store.js";
import { getRecordByEmail, accountStatus } from "../lib/accounts-store.js";

const SECRET = "test-secret-not-real";
const NOW = 1_796_400_000_000;

class MemoryRedis {
  constructor() { this.kv = new Map(); this.lists = new Map(); }
  async get(k) { return this.kv.has(k) ? this.kv.get(k) : null; }
  async set(k, v) { this.kv.set(k, String(v)); return "OK"; }
  async setNx(k, v) { if (this.kv.has(k)) return false; this.kv.set(k, String(v)); return true; }
  async del(k) { this.kv.delete(k); return 1; }
  async incrBy(k, n) { const next = (Number(this.kv.get(k)) || 0) + Math.trunc(n); this.kv.set(k, String(next)); return next; }
  async expire() { return 1; }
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

function req({ token, body }) {
  const headers = { "x-app-client": "closeassist-web", host: "closeassist.app" };
  if (token) headers["x-app-token"] = token;
  return { method: "POST", headers, body };
}

function makeDeps(redis = new MemoryRedis()) {
  return {
    deps: {
      accountsCfg: () => ({ ok: true, missing: [], redisUrl: "x", redisToken: "t" }),
      makeRedis: () => redis,
      now: () => NOW,
      env: { APP_SECRET: SECRET },
    },
    redis,
  };
}

const ownerToken = () => sign(SECRET, undefined, "owner");
const guestToken = () => sign(SECRET, undefined, "guest");

async function signup(deps, over = {}) {
  const res = fakeRes();
  await handleAccounts(req({ body: { action: "signup", name: "Agent Ana", email: "ana@example.com", password: "password123", ...over } }), res, deps);
  return res;
}

async function login(deps, over = {}) {
  const res = fakeRes();
  await handleAccounts(req({ body: { action: "login", email: "ana@example.com", password: "password123", ...over } }), res, deps);
  return res;
}

async function ownerAction(deps, body) {
  const res = fakeRes();
  await handleAccounts(req({ token: ownerToken(), body }), res, deps);
  return res;
}

describe("accountOf security fix", () => {
  test("a user token reads as its own id, never as owner", () => {
    const t = sign(SECRET, undefined, "u_abc123");
    assert.equal(accountOf(SECRET, t), "u_abc123");
    assert.equal(accountOf(SECRET, ownerToken()), "owner");
    assert.equal(accountOf(SECRET, guestToken()), "guest");
  });
  test("a legacy token with no account segment still reads as owner", () => {
    const payload = String(Date.now() + 60000);
    const sig = crypto.createHmac("sha256", SECRET).update(payload).digest("hex");
    const legacy = Buffer.from(payload).toString("base64url") + "." + sig;
    assert.equal(verify(SECRET, legacy), true);
    assert.equal(accountOf(SECRET, legacy), "owner");
  });
});

describe("approval-gated signup", () => {
  test("signup creates a pending account with a hashed password", async () => {
    const { deps, redis } = makeDeps();
    const res = await signup(deps);
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.status, "pending");
    const rec = await getRecordByEmail(redis, "ana@example.com");
    assert.ok(rec.id.startsWith("u_"));
    assert.equal(rec.status, "pending");
    assert.match(rec.pass, /^scrypt:[0-9a-f]+:[0-9a-f]+$/);
    assert.ok(!rec.pass.includes("password123"));
  });

  test("duplicate email is refused, case-insensitively", async () => {
    const { deps } = makeDeps();
    await signup(deps);
    const dup = await signup(deps, { email: "  ANA@Example.com " });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.jsonBody.code, "email_taken");
  });

  test("signup validates name, email, and password length", async () => {
    const { deps } = makeDeps();
    assert.equal((await signup(deps, { name: " " })).jsonBody.code, "bad_name");
    assert.equal((await signup(deps, { email: "not-an-email" })).jsonBody.code, "bad_email");
    assert.equal((await signup(deps, { password: "short" })).jsonBody.code, "bad_password");
  });

  test("a pending account cannot log in", async () => {
    const { deps } = makeDeps();
    await signup(deps);
    const res = await login(deps);
    assert.equal(res.statusCode, 403);
    assert.equal(res.jsonBody.code, "account_pending");
  });

  test("bad password and unknown email get the same generic 401", async () => {
    const { deps } = makeDeps();
    await signup(deps);
    const badPw = await login(deps, { password: "wrong-password" });
    const ghost = await login(deps, { email: "ghost@example.com" });
    assert.equal(badPw.statusCode, 401);
    assert.equal(ghost.statusCode, 401);
    assert.equal(badPw.jsonBody.error, ghost.jsonBody.error);
  });

  test("approve → login issues a token carrying the account id; me returns the profile", async () => {
    const { deps, redis } = makeDeps();
    await signup(deps);
    const rec = await getRecordByEmail(redis, "ana@example.com");
    const list = await ownerAction(deps, { action: "list" });
    assert.equal(list.statusCode, 200);
    assert.equal(list.jsonBody.accounts[0].id, rec.id);
    assert.equal(list.jsonBody.accounts[0].status, "pending");
    assert.ok(!("pass" in list.jsonBody.accounts[0]));

    const approved = await ownerAction(deps, { action: "approve", accountId: rec.id });
    assert.equal(approved.jsonBody.account.status, "active");

    const session = await login(deps);
    assert.equal(session.statusCode, 200);
    assert.equal(accountOf(SECRET, session.jsonBody.token), rec.id);

    const me = fakeRes();
    await handleAccounts(req({ token: session.jsonBody.token, body: { action: "me" } }), me, deps);
    assert.equal(me.jsonBody.email, "ana@example.com");
    assert.equal(me.jsonBody.status, "active");
  });

  test("roster actions are owner-only", async () => {
    const { deps } = makeDeps();
    await signup(deps);
    const res = fakeRes();
    await handleAccounts(req({ token: guestToken(), body: { action: "list" } }), res, deps);
    assert.equal(res.statusCode, 403);
    assert.equal(res.jsonBody.code, "owner_only");
  });

  test("disable blocks login and the status guard; enable restores both", async () => {
    const { deps, redis } = makeDeps();
    await signup(deps);
    const rec = await getRecordByEmail(redis, "ana@example.com");
    await ownerAction(deps, { action: "approve", accountId: rec.id });
    await ownerAction(deps, { action: "disable", accountId: rec.id });
    const blocked = await login(deps);
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.jsonBody.code, "account_disabled");
    assert.equal(await accountStatus(redis, rec.id), "disabled");
    await ownerAction(deps, { action: "enable", accountId: rec.id });
    assert.equal((await login(deps)).statusCode, 200);
  });

  test("owner password reset swaps the credential", async () => {
    const { deps, redis } = makeDeps();
    await signup(deps);
    const rec = await getRecordByEmail(redis, "ana@example.com");
    await ownerAction(deps, { action: "approve", accountId: rec.id });
    const reset = await ownerAction(deps, { action: "reset_password", accountId: rec.id, password: "newpassword99" });
    assert.equal(reset.statusCode, 200);
    assert.equal((await login(deps)).statusCode, 401);
    assert.equal((await login(deps, { password: "newpassword99" })).statusCode, 200);
  });

  test("ten failed logins throttle the eleventh attempt", async () => {
    const { deps, redis } = makeDeps();
    await signup(deps);
    const rec = await getRecordByEmail(redis, "ana@example.com");
    await ownerAction(deps, { action: "approve", accountId: rec.id });
    for (let i = 0; i < 10; i++) await login(deps, { password: "wrong-password" });
    const eleventh = await login(deps);
    assert.equal(eleventh.statusCode, 429);
    assert.equal(eleventh.jsonBody.code, "throttled");
  });
});

describe("money-path guard", () => {
  test("a disabled agent's token cannot start a Stripe checkout", async () => {
    const { deps, redis } = makeDeps();
    await signup(deps);
    const rec = await getRecordByEmail(redis, "ana@example.com");
    await ownerAction(deps, { action: "approve", accountId: rec.id });
    const session = await login(deps);
    await ownerAction(deps, { action: "disable", accountId: rec.id });

    const env = { APP_SECRET: SECRET, STRIPE_SECRET_KEY: "sk_test_x", KV_REST_API_URL: "x", KV_REST_API_TOKEN: "t" };
    const billingDeps = {
      stripeCfg: () => stripeConfig(env),
      billingCfg: () => billingStorageConfig(env),
      makeRedis: () => redis,
      makeStripe: () => ({ listPrices: async () => [{ id: "price_20", active: true, metadata: { ca_pack: "p20" } }], createCheckoutSession: async () => ({ id: "cs_1", url: "https://checkout.stripe.com/x" }) }),
      now: () => NOW,
      env,
    };
    const res = fakeRes();
    await handleBilling(
      { method: "POST", headers: { "x-app-client": "closeassist-web", "x-app-token": session.jsonBody.token, host: "closeassist.app" }, body: { action: "checkout", packId: "p20" } },
      res,
      billingDeps,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.jsonBody.code, "account_not_active");
  });
});
