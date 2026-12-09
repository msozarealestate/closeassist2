// MCP account connector — the Dec 9 fix round:
//  1. /api/mcp-account is OAuth-first: 401 + WWW-Authenticate up front.
//  2. Discovery comes from api/oauth-metadata.js (vercel.json rewrites),
//     not static .well-known files.
//  3. The owner account can connect; ineligible accounts get a plain
//     reason + a switch-account path.
//  4. Authorize-page/registration hardening: frame headers in
//     vercel.json, redirect host on the consent screen, per-IP
//     registration rate limit, 90-day client TTL.
//  5. start_listing_video validates seconds against the priced ladder.
// Everything runs on fakes — no network, no paid calls.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

import { sign } from "../lib/auth.js";
import { handleAccounts } from "../lib/accounts-http.js";
import { createAccount, setStatus } from "../lib/accounts-store.js";
import {
  pkceChallenge, wwwAuthenticateHeader, REGISTER_IP_RATE_LIMIT,
  createRegisterHandler, createAuthorizeHandler, createTokenHandler, createMetadataHandler,
} from "../lib/mcp-oauth.js";
import { createMcpAccountHandler } from "../api/mcp-account.js";
import { getBalanceTenths, creditTopup } from "../lib/billing-store.js";
import { PACKS } from "../lib/billing-config.js";
import { SHORT_SECONDS, LONG_SECONDS } from "../lib/video-pricing.js";
import { PresentRedis } from "./present-helpers.js";
import { SECRET, mockReq, mockRes } from "./helpers.js";

const NOW = 1_796_400_000_000; // 2026-12-04 (America/Chicago)
const DAY = 24 * 60 * 60 * 1000;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
const WWW_AUTH = 'Bearer resource_metadata="https://closeassist.app/.well-known/oauth-protected-resource/api/mcp-account", scope="closeassist"';

function makeDeps({ env = {}, redis = new PresentRedis(), now = NOW, startVideo } = {}) {
  let n = 0;
  const deps = {
    env: { APP_SECRET: SECRET, MCP_ACCOUNT_CONNECTOR_ENABLED: "1", ...env },
    storageConfig: () => ({ ok: true, missing: [], redisUrl: "x", redisToken: "x" }),
    makeRedis: () => redis,
    now: () => now,
    newId: () => `job-${++n}`,
    startVideo: startVideo || (async ({ jobId }) => ({ id: jobId, status: "started" })),
  };
  return { deps, redis };
}

const accountsDeps = (redis) => ({
  accountsCfg: () => ({ ok: true, missing: [], redisUrl: "x", redisToken: "x" }),
  makeRedis: () => redis,
  now: () => NOW,
  env: { APP_SECRET: SECRET },
});

async function call(handler, opts) {
  const res = mockRes();
  await handler(mockReq(opts), res);
  return res;
}

async function makeAgent(redis, email, status = "active") {
  const created = await createAccount(redis, { name: "Agent", email, password: "password123" }, NOW);
  assert.ok(created.ok);
  if (status !== "pending") await setStatus(redis, created.account.id, status, NOW);
  return created.account.id;
}

async function appLogin(redis, email) {
  const res = mockRes();
  await handleAccounts(mockReq({ body: { action: "login", email, password: "password123" } }), res, accountsDeps(redis));
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body.token;
}

async function registerClient(deps, headers) {
  const reg = await call(createRegisterHandler(deps), { token: null, client: null, headers, body: { client_name: "Claude", redirect_uris: [REDIRECT] } });
  assert.equal(reg.statusCode, 201, JSON.stringify(reg.body));
  return reg.body.client_id;
}

// Approve with an already-issued app token (agent login token or the
// owner's signed token) and exchange the code. Returns the tokens.
async function approveAndExchange(deps, clientId, appToken, verifier = VERIFIER) {
  const approve = await call(createAuthorizeHandler(deps), {
    token: null, client: null,
    headers: { "x-app-token": appToken },
    body: { action: "approve", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(verifier), state: "xyz" },
  });
  assert.equal(approve.statusCode, 200, JSON.stringify(approve.body));
  const code = new URL(approve.body.redirect).searchParams.get("code");
  assert.ok(code);
  const tok = await call(createTokenHandler(deps), {
    token: null, client: null,
    body: { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT },
  });
  assert.equal(tok.statusCode, 200, JSON.stringify(tok.body));
  return tok.body;
}

async function mcpAccount(deps, body, bearer) {
  const res = mockRes();
  const headers = bearer ? { authorization: "Bearer " + bearer } : {};
  await createMcpAccountHandler(deps)(mockReq({ token: null, client: null, headers, body }), res);
  return res;
}
const rpc = (method, params) => ({ jsonrpc: "2.0", id: 7, method, params });
const toolCall = (name, args = {}) => rpc("tools/call", { name, arguments: args });

// ---------- Fix 1: OAuth-first account endpoint ----------

describe("/api/mcp-account triggers OAuth up front", () => {
  test("unauthenticated initialize and tools/list get 401 + WWW-Authenticate (exposed via CORS)", async () => {
    const { deps } = makeDeps();
    for (const body of [rpc("initialize"), rpc("tools/list"), toolCall("list_my_deals")]) {
      const res = await mcpAccount(deps, body);
      assert.equal(res.statusCode, 401, JSON.stringify(body));
      assert.equal(res.headers["www-authenticate"], WWW_AUTH);
      assert.match(res.headers["access-control-expose-headers"], /WWW-Authenticate/);
    }
    assert.equal(wwwAuthenticateHeader(), WWW_AUTH);
    // A bogus bearer token is still a 401, not a pass.
    const bogus = await mcpAccount(deps, rpc("initialize"), "ca_at_notreal");
    assert.equal(bogus.statusCode, 401);
    assert.equal(bogus.headers["www-authenticate"], WWW_AUTH);
  });

  test("flag off: the account endpoint 404s, even for initialize", async () => {
    const { deps } = makeDeps({ env: { MCP_ACCOUNT_CONNECTOR_ENABLED: "0" } });
    const res = await mcpAccount(deps, rpc("initialize"));
    assert.equal(res.statusCode, 404);
  });

  test("with a valid token: initialize answers, tools/list is ONLY the account tools, calls work, notifications get 202", async () => {
    const { deps, redis } = makeDeps();
    await makeAgent(redis, "ana@example.com");
    const clientId = await registerClient(deps);
    const tokens = await approveAndExchange(deps, clientId, await appLogin(redis, "ana@example.com"));

    const init = await mcpAccount(deps, rpc("initialize"), tokens.access_token);
    assert.equal(init.statusCode, 200);
    assert.equal(init.body.result.serverInfo.name, "closeassist");

    const list = await mcpAccount(deps, rpc("tools/list"), tokens.access_token);
    assert.deepEqual(list.body.result.tools.map((t) => t.name),
      ["list_my_deals", "get_deal", "followups_due_today", "search_contacts", "add_note_to_contact", "create_task", "start_listing_video"]);
    assert.equal(list.body.result.tools[0].annotations.readOnlyHint, true);

    const deals = await mcpAccount(deps, toolCall("list_my_deals"), tokens.access_token);
    assert.equal(deals.statusCode, 200);
    assert.match(deals.body.result.content[0].text, /no deals/i);

    const legacy = await mcpAccount(deps, toolCall("seller_net_sheet", { sale_price: 1 }), tokens.access_token);
    assert.ok(legacy.body.error, "legacy key-based tools are not served here");

    const note = mockRes();
    await createMcpAccountHandler(deps)(mockReq({
      token: null, client: null,
      headers: { authorization: "Bearer " + tokens.access_token },
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    }), note);
    assert.equal(note.statusCode, 202);
    assert.equal(note.body, undefined);
  });
});

// ---------- Fix 2: discovery from API handlers ----------

describe("well-known discovery from the metadata handler", () => {
  test("each doc returns JSON with CORS; protected-resource names /api/mcp-account; openid mirrors the auth server", async () => {
    const { deps } = makeDeps();
    const handler = createMetadataHandler(deps);
    const get = async (doc) => {
      const res = mockRes();
      await handler(mockReq({ method: "GET", token: null, client: null, query: { doc } }), res);
      return res;
    };
    const pr = await get("protected-resource");
    assert.equal(pr.statusCode, 200);
    assert.equal(pr.headers["access-control-allow-origin"], "*");
    assert.equal(pr.headers["content-type"], "application/json");
    assert.equal(pr.body.resource, "https://closeassist.app/api/mcp-account");
    assert.deepEqual(pr.body.authorization_servers, ["https://closeassist.app"]);

    const as = await get("auth-server");
    assert.equal(as.statusCode, 200);
    assert.equal(as.headers["access-control-allow-origin"], "*");
    assert.equal(as.body.issuer, "https://closeassist.app");
    assert.equal(as.body.registration_endpoint, "https://closeassist.app/api/oauth-register");

    const oid = await get("openid");
    assert.equal(oid.statusCode, 200);
    assert.equal(oid.headers["access-control-allow-origin"], "*");
    assert.deepEqual(oid.body, as.body);
  });

  test("flag off: every doc 404s", async () => {
    const { deps } = makeDeps({ env: { MCP_ACCOUNT_CONNECTOR_ENABLED: "0" } });
    const handler = createMetadataHandler(deps);
    for (const doc of ["protected-resource", "auth-server", "openid"]) {
      const res = mockRes();
      await handler(mockReq({ method: "GET", token: null, client: null, query: { doc } }), res);
      assert.equal(res.statusCode, 404, doc);
    }
  });

  test("vercel.json carries the four rewrites and the authorize-page frame headers; the static files are gone", async () => {
    const v = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
    const rw = Object.fromEntries(v.rewrites.map((r) => [r.source, r.destination]));
    assert.equal(rw["/.well-known/oauth-protected-resource"], "/api/oauth-metadata?doc=protected-resource");
    assert.equal(rw["/.well-known/oauth-protected-resource/api/mcp-account"], "/api/oauth-metadata?doc=protected-resource");
    assert.equal(rw["/.well-known/oauth-authorization-server"], "/api/oauth-metadata?doc=auth-server");
    assert.equal(rw["/.well-known/openid-configuration"], "/api/oauth-metadata?doc=openid");
    // Existing routing is preserved.
    assert.equal(rw["/homes/:agent"], "/api/idx?view=page&agent=:agent");
    assert.equal(v.crons.length, 2);

    const hdr = v.headers.find((h) => h.source === "/oauth-authorize.html");
    assert.ok(hdr, "headers block for the authorize page");
    const pairs = Object.fromEntries(hdr.headers.map((h) => [h.key, h.value]));
    assert.equal(pairs["X-Frame-Options"], "DENY");
    assert.equal(pairs["Content-Security-Policy"], "frame-ancestors 'none'");

    for (const f of ["oauth-protected-resource.json", "oauth-authorization-server.json"]) {
      await assert.rejects(access(new URL(`../public/.well-known/${f}`, import.meta.url)), /ENOENT/, f);
    }
  });
});

// ---------- Fix 3: owner connects; ineligible accounts get a reason ----------

describe("owner account + eligibility", () => {
  test("the owner completes authorize → token and can call account tools as 'owner'", async () => {
    const { deps, redis } = makeDeps();
    const clientId = await registerClient(deps);
    const ownerAppToken = sign(SECRET, undefined, "owner");

    const elig = await call(createAuthorizeHandler(deps), {
      token: null, client: null, headers: { "x-app-token": ownerAppToken }, body: { action: "eligibility" },
    });
    assert.equal(elig.statusCode, 200);
    assert.deepEqual({ eligible: elig.body.eligible, account: elig.body.account, owner: elig.body.owner }, { eligible: true, account: "owner", owner: true });

    const tokens = await approveAndExchange(deps, clientId, ownerAppToken);
    const deals = await mcpAccount(deps, toolCall("list_my_deals"), tokens.access_token);
    assert.equal(deals.statusCode, 200, JSON.stringify(deals.body));
    assert.match(deals.body.result.content[0].text, /no deals/i);
  });

  test("pending/disabled/guest are still refused, with a plain-words reason from the eligibility action", async () => {
    const { deps, redis } = makeDeps();
    const pendingId = await makeAgent(redis, "pend@example.com", "pending");
    const disabledId = await makeAgent(redis, "off@example.com", "disabled");
    const clientId = await registerClient(deps);

    const eligFor = async (account) => call(createAuthorizeHandler(deps), {
      token: null, client: null, headers: { "x-app-token": sign(SECRET, undefined, account) }, body: { action: "eligibility" },
    });
    const pend = await eligFor(pendingId);
    assert.equal(pend.body.eligible, false);
    assert.match(pend.body.message, /waiting for approval/);
    const dis = await eligFor(disabledId);
    assert.equal(dis.body.eligible, false);
    assert.match(dis.body.message, /disabled/);
    const guest = await eligFor("guest");
    assert.equal(guest.body.eligible, false);
    assert.match(guest.body.message, /guest/);

    // Approve itself still hard-refuses the same accounts.
    for (const account of [pendingId, disabledId, "guest"]) {
      const res = await call(createAuthorizeHandler(deps), {
        token: null, client: null, headers: { "x-app-token": sign(SECRET, undefined, account) },
        body: { action: "approve", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(VERIFIER) },
      });
      assert.equal(res.statusCode, 403, account);
    }
  });

  test("the authorize page shows the redirect host, an ineligible-account notice, and switch-account buttons", async () => {
    const html = await readFile(new URL("../public/oauth-authorize.html", import.meta.url), "utf8");
    assert.match(html, /id="redirectHost"/);
    assert.match(html, /new URL\(OAUTH\.redirect_uri\)\.host/);
    assert.match(html, /id="noticeCard"/);
    assert.match(html, /id="noticeText"/);
    assert.match(html, /Use a different account/);
    assert.match(html, /doSwitch/);
    assert.match(html, /action: "eligibility"/);
  });
});

// ---------- Fix 4: registration rate limit + client TTL ----------

describe("registration hardening", () => {
  test("registration is rate-limited per IP (20/hour); a different IP is unaffected", async () => {
    const { deps } = makeDeps();
    const ipA = { "x-forwarded-for": "203.0.113.9" };
    let last;
    for (let i = 0; i < REGISTER_IP_RATE_LIMIT.limit; i++) {
      last = await call(createRegisterHandler(deps), { token: null, client: null, headers: ipA, body: { redirect_uris: [REDIRECT] } });
      assert.equal(last.statusCode, 201, `registration ${i + 1}`);
    }
    const over = await call(createRegisterHandler(deps), { token: null, client: null, headers: ipA, body: { redirect_uris: [REDIRECT] } });
    assert.equal(over.statusCode, 429);
    const otherIp = await call(createRegisterHandler(deps), { token: null, client: null, headers: { "x-forwarded-for": "198.51.100.4" }, body: { redirect_uris: [REDIRECT] } });
    assert.equal(otherIp.statusCode, 201);
  });

  test("registered clients carry a 90-day expiry (record + Redis TTL) and are refused once expired", async () => {
    const redis = new PresentRedis();
    const { deps } = makeDeps({ redis });
    const reg = await call(createRegisterHandler(deps), { token: null, client: null, body: { redirect_uris: [REDIRECT] } });
    const clientId = reg.body.client_id;
    assert.equal(reg.body.client_id_expires_at - reg.body.client_id_issued_at, 90 * 24 * 3600);
    assert.equal(redis.ttl.get(`mcpoauth:client:${clientId}`), 90 * 24 * 3600);

    // 91 days later, the same client is refused at authorize time.
    const later = makeDeps({ redis, now: NOW + 91 * DAY });
    const get = mockRes();
    await createAuthorizeHandler(later.deps)(mockReq({
      method: "GET", token: null, client: null,
      query: { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(VERIFIER), code_challenge_method: "S256" },
    }), get);
    assert.equal(get.statusCode, 400);
    const approve = await call(createAuthorizeHandler(later.deps), {
      token: null, client: null, headers: { "x-app-token": sign(SECRET, undefined, "owner") },
      body: { action: "approve", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(VERIFIER) },
    });
    assert.equal(approve.statusCode, 400);
    assert.equal(approve.body.error, "invalid_client");
  });
});

// ---------- Fix 5: video seconds validation ----------

describe("start_listing_video seconds validation", () => {
  test("lengths off the priced ladder are rejected at quote AND confirm; a valid length still quotes", async () => {
    const { deps, redis } = makeDeps();
    const idA = await makeAgent(redis, "ana@example.com");
    await creditTopup(redis, idA, PACKS[0], "seed-topup", NOW);
    const before = await getBalanceTenths(redis, idA);
    const clientId = await registerClient(deps);
    const tokens = await approveAndExchange(deps, clientId, await appLogin(redis, "ana@example.com"));

    for (const bad of [7, 12, 20, 90]) {
      const quote = await mcpAccount(deps, toolCall("start_listing_video", { direction: "Front to back", duration_seconds: bad }), tokens.access_token);
      assert.ok(quote.body.error, `quote ${bad}s must error`);
      assert.match(quote.body.error.message, /must be one of the offered lengths/);
      const confirm = await mcpAccount(deps, toolCall("start_listing_video", { direction: "Front to back", duration_seconds: bad, confirm: true }), tokens.access_token);
      assert.ok(confirm.body.error, `confirm ${bad}s must error`);
      assert.match(confirm.body.error.message, /must be one of the offered lengths/);
    }
    assert.equal(await getBalanceTenths(redis, idA), before, "rejected lengths never touch the ledger");

    const okQuote = await mcpAccount(deps, toolCall("start_listing_video", { direction: "Front to back", duration_seconds: LONG_SECONDS[0] }), tokens.access_token);
    assert.match(okQuote.body.result.content[0].text, /CONFIRMATION REQUIRED/);
    assert.ok(SHORT_SECONDS.includes(8) && LONG_SECONDS.includes(60));
  });
});
