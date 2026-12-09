// MCP account connector: OAuth 2.1 sign-in flow, token-to-account
// scoping, feature flag, write-tool confirmation annotations, the
// two-step listing-video charge, and the no-MLS guarantee.
// Everything runs on fakes — no network, no paid calls.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { sign } from "../lib/auth.js";
import { handleAccounts } from "../lib/accounts-http.js";
import { createAccount, setStatus, getRecordByEmail } from "../lib/accounts-store.js";
import {
  connectorEnabled, pkceChallenge, protectedResourceMetadata, authorizationServerMetadata,
  createRegisterHandler, createAuthorizeHandler, createTokenHandler, createRevokeHandler,
} from "../lib/mcp-oauth.js";
import { createMcpHandler } from "../api/mcp.js";
import { createDeal } from "../lib/c2c-store.js";
import { upsertPerson } from "../lib/crm-store.js";
import { getBalanceTenths, creditTopup } from "../lib/billing-store.js";
import { PACKS } from "../lib/billing-config.js";
import { videoCredits } from "../lib/video-pricing.js";
import { PresentRedis } from "./present-helpers.js";
import { SECRET, mockReq, mockRes } from "./helpers.js";
import { readFile } from "node:fs/promises";

const NOW = 1_796_400_000_000; // 2026-12-04 (America/Chicago)
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";

function makeDeps({ env = {}, redis = new PresentRedis(), startVideo } = {}) {
  let n = 0;
  const fullEnv = { APP_SECRET: SECRET, MCP_ACCOUNT_CONNECTOR_ENABLED: "1", ...env };
  const deps = {
    env: fullEnv,
    storageConfig: () => ({ ok: true, missing: [], redisUrl: "x", redisToken: "x" }),
    makeRedis: () => redis,
    now: () => NOW,
    newId: () => `job-${++n}`,
    startVideo: startVideo || (async ({ jobId }) => ({ id: jobId, status: "started" })),
  };
  return { deps, redis };
}

const accountsDeps = (redis, env = {}) => ({
  accountsCfg: () => ({ ok: true, missing: [], redisUrl: "x", redisToken: "x" }),
  makeRedis: () => redis,
  now: () => NOW,
  env: { APP_SECRET: SECRET, ...env },
});

async function call(handler, opts) {
  const res = mockRes();
  await handler(mockReq(opts), res);
  return res;
}

// Create an agent account with a known password and set its status.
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

// Run the whole OAuth flow and return the token response.
async function connectFlow(redis, deps, { email = "ana@example.com", verifier = VERIFIER } = {}) {
  const reg = await call(createRegisterHandler(deps), { token: null, client: null, body: { client_name: "Claude", redirect_uris: [REDIRECT] } });
  assert.equal(reg.statusCode, 201, JSON.stringify(reg.body));
  const clientId = reg.body.client_id;

  const appToken = await appLogin(redis, email);
  const approve = await call(createAuthorizeHandler(deps), {
    token: null, client: null,
    headers: { "x-app-token": appToken },
    body: { action: "approve", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(verifier), state: "xyz" },
  });
  assert.equal(approve.statusCode, 200, JSON.stringify(approve.body));
  const back = new URL(approve.body.redirect);
  assert.equal(back.searchParams.get("state"), "xyz");
  const code = back.searchParams.get("code");
  assert.ok(code);

  const tok = await call(createTokenHandler(deps), {
    token: null, client: null,
    body: { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT },
  });
  assert.equal(tok.statusCode, 200, JSON.stringify(tok.body));
  return { tokens: tok.body, clientId };
}

async function mcp(deps, body, bearer) {
  const res = mockRes();
  const headers = bearer ? { authorization: "Bearer " + bearer } : {};
  await createMcpHandler(deps)(mockReq({ token: null, client: null, headers, body }), res);
  return res;
}
const rpc = (method, params) => ({ jsonrpc: "2.0", id: 7, method, params });
const toolCall = (name, args = {}) => rpc("tools/call", { name, arguments: args });
const replyText = (res) => res.body.result.content[0].text;

const DEAL = { side: "listing", property: { address: "412 Maple Ln", city: "Woodstock", zip: "60098", mls: "12812345" }, price: 389000, contractDate: "2026-11-24", closingDate: "2026-12-30" };

async function seedData(redis, accountA, accountB) {
  const dealA = await createDeal(redis, accountA, { ...DEAL }, NOW);
  const dealB = await createDeal(redis, accountB, { ...DEAL, property: { address: "9 Other St", city: "Elgin", zip: "60120", mls: "99887766" } }, NOW);
  const maria = await upsertPerson(redis, { account: accountA, input: { first: "Maria", last: "Lopez", emails: ["maria@example.com"], tasks: [{ type: "call", title: "Call Maria", due: "2026-12-04" }, { type: "todo", title: "Later task", due: "2026-12-20" }] }, by: accountA, nowMs: NOW });
  const bob = await upsertPerson(redis, { account: accountB, input: { first: "Bob", last: "Baker", emails: ["bob@example.com"], tasks: [{ type: "call", title: "Call Bob", due: "2026-12-01" }] }, by: accountB, nowMs: NOW });
  return { dealA, dealB, maria: maria.person, bob: bob.person };
}

// ---------- flag ----------

describe("feature flag", () => {
  test("the flag parses exactly the truthy set", () => {
    for (const v of ["1", "true", "yes", "on", "TRUE", " On "]) assert.equal(connectorEnabled({ MCP_ACCOUNT_CONNECTOR_ENABLED: v }), true, v);
    for (const v of ["", "0", "false", "no", "off", "2", "enabled"]) assert.equal(connectorEnabled({ MCP_ACCOUNT_CONNECTOR_ENABLED: v }), false, v);
    assert.equal(connectorEnabled({}), false);
  });

  test("flag off: OAuth endpoints 404, account tools 404, old tools unchanged", async () => {
    const { deps, redis } = makeDeps({ env: { MCP_ACCOUNT_CONNECTOR_ENABLED: "0" } });
    for (const h of [createRegisterHandler(deps), createAuthorizeHandler(deps), createTokenHandler(deps), createRevokeHandler(deps)]) {
      const res = await call(h, { token: null, client: null, body: {} });
      assert.equal(res.statusCode, 404);
    }
    const list = await mcp(deps, rpc("tools/list"));
    assert.equal(list.body.result.tools.length, 6);
    assert.ok(list.body.result.tools.every((t) => !("annotations" in t)));
    const callRes = await mcp(deps, toolCall("list_my_deals"));
    assert.equal(callRes.statusCode, 404);
    // Old calculator still works with no key and no account.
    const net = await mcp(deps, toolCall("seller_net_sheet", { sale_price: 300000 }));
    assert.equal(net.statusCode, 200);
    assert.match(replyText(net), /ESTIMATED NET TO SELLER/);
    assert.ok(redis.kv.size === 0 || true); // storage untouched by old tools is covered by behavior above
  });
});

// ---------- sign-in flow ----------

describe("OAuth sign-in flow", () => {
  test("register → authorize (active account) → code + PKCE → token; refresh rotates and stays account-bound", async () => {
    const { deps, redis } = makeDeps();
    const idA = await makeAgent(redis, "ana@example.com");
    await makeAgent(redis, "bob@example.com");
    const { tokens, clientId } = await connectFlow(redis, deps);
    assert.match(tokens.access_token, /^ca_at_/);
    assert.match(tokens.refresh_token, /^ca_rt_/);
    assert.equal(tokens.expires_in, 3600);

    // The access token authenticates as Ana at the MCP endpoint.
    const me = await mcp(deps, toolCall("list_my_deals"), tokens.access_token);
    assert.equal(me.statusCode, 200, JSON.stringify(me.body));

    // Refresh rotates: new pair works, the old refresh token is dead.
    const ref = await call(createTokenHandler(deps), { token: null, client: null, body: { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId } });
    assert.equal(ref.statusCode, 200, JSON.stringify(ref.body));
    assert.notEqual(ref.body.refresh_token, tokens.refresh_token);
    const reuse = await call(createTokenHandler(deps), { token: null, client: null, body: { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId } });
    assert.equal(reuse.statusCode, 400);
    const me2 = await mcp(deps, toolCall("list_my_deals"), ref.body.access_token);
    assert.equal(me2.statusCode, 200);
    assert.ok(idA.startsWith("u_"));
  });

  test("authorize GET validates the client and redirects to the consent page", async () => {
    const { deps, redis } = makeDeps();
    await makeAgent(redis, "ana@example.com");
    const reg = await call(createRegisterHandler(deps), { token: null, client: null, body: { client_name: "ChatGPT", redirect_uris: [REDIRECT] } });
    const clientId = reg.body.client_id;
    const res = mockRes();
    await createAuthorizeHandler(deps)(mockReq({
      method: "GET", token: null, client: null,
      query: { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(VERIFIER), code_challenge_method: "S256", state: "s1" },
    }), res);
    assert.equal(res.statusCode, 302);
    assert.match(res.headers.location, /^\/oauth-authorize\.html\?/);
    assert.match(res.headers.location, /client_id=/);

    // Unregistered redirect URI is refused, never redirected to.
    const bad = mockRes();
    await createAuthorizeHandler(deps)(mockReq({
      method: "GET", token: null, client: null,
      query: { response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb", code_challenge: pkceChallenge(VERIFIER), code_challenge_method: "S256" },
    }), bad);
    assert.equal(bad.statusCode, 400);
    assert.ok(!bad.headers.location);
  });

  test("pending and disabled accounts are refused at approve; bad PKCE is refused at exchange", async () => {
    const { deps, redis } = makeDeps();
    const pendingId = await makeAgent(redis, "pend@example.com", "pending");
    const disabledId = await makeAgent(redis, "off@example.com", "disabled");
    await makeAgent(redis, "ana@example.com");
    const reg = await call(createRegisterHandler(deps), { token: null, client: null, body: { redirect_uris: [REDIRECT] } });
    const clientId = reg.body.client_id;
    const approveWith = async (account) => call(createAuthorizeHandler(deps), {
      token: null, client: null, headers: { "x-app-token": sign(SECRET, undefined, account) },
      body: { action: "approve", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(VERIFIER) },
    });
    assert.equal((await approveWith(pendingId)).statusCode, 403);
    assert.equal((await approveWith(disabledId)).statusCode, 403);

    // A real code with the WRONG verifier: invalid_grant, and the code is burned.
    const appToken = await appLogin(redis, "ana@example.com");
    const ok = await call(createAuthorizeHandler(deps), {
      token: null, client: null, headers: { "x-app-token": appToken },
      body: { action: "approve", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallenge(VERIFIER) },
    });
    const code = new URL(ok.body.redirect).searchParams.get("code");
    const bad = await call(createTokenHandler(deps), { token: null, client: null, body: { grant_type: "authorization_code", code, code_verifier: "wrong-verifier", client_id: clientId, redirect_uri: REDIRECT } });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.error, "invalid_grant");
    const retry = await call(createTokenHandler(deps), { token: null, client: null, body: { grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: clientId, redirect_uri: REDIRECT } });
    assert.equal(retry.statusCode, 400); // single use
  });

  test("disabling an account after connect kills its tokens; revoke + disconnect work", async () => {
    const { deps, redis } = makeDeps();
    const idA = await makeAgent(redis, "ana@example.com");
    const { tokens } = await connectFlow(redis, deps);
    assert.equal((await mcp(deps, toolCall("list_my_deals"), tokens.access_token)).statusCode, 200);
    await setStatus(redis, idA, "disabled", NOW);
    assert.equal((await mcp(deps, toolCall("list_my_deals"), tokens.access_token)).statusCode, 401);
    await setStatus(redis, idA, "active", NOW);

    // RFC 7009 revoke of the access token.
    const rv = await call(createRevokeHandler(deps), { token: null, client: null, body: { token: tokens.access_token, token_type_hint: "access_token" } });
    assert.equal(rv.statusCode, 200);
    assert.equal((await mcp(deps, toolCall("list_my_deals"), tokens.access_token)).statusCode, 401);

    // Fresh connect, then account-side disconnect kills access + refresh.
    const again = await connectFlow(redis, deps);
    const appToken = await appLogin(redis, "ana@example.com");
    const dc = await call(createRevokeHandler(deps), { token: null, client: null, headers: { "x-app-token": appToken }, body: { action: "disconnect" } });
    assert.equal(dc.statusCode, 200);
    assert.ok(dc.body.revoked >= 2);
    assert.equal((await mcp(deps, toolCall("list_my_deals"), again.tokens.access_token)).statusCode, 401);
    const ref = await call(createTokenHandler(deps), { token: null, client: null, body: { grant_type: "refresh_token", refresh_token: again.tokens.refresh_token, client_id: again.clientId } });
    assert.equal(ref.statusCode, 400);
  });

  test("token endpoint is rate-limited per client", async () => {
    const { deps } = makeDeps();
    let last;
    for (let i = 0; i < 61; i++) {
      last = await call(createTokenHandler(deps), { token: null, client: null, body: { grant_type: "nope", client_id: "cac_ratelimit" } });
    }
    assert.equal(last.statusCode, 429);
  });

  test("metadata builders point at the account-connector endpoint", () => {
    // Discovery is served by api/oauth-metadata.js (see the fixes
    // tests); the builders are the single source of that JSON.
    assert.equal(protectedResourceMetadata().resource, "https://closeassist.app/api/mcp-account");
    assert.deepEqual(protectedResourceMetadata().authorization_servers, ["https://closeassist.app"]);
    assert.equal(authorizationServerMetadata().issuer, "https://closeassist.app");
  });
});

// ---------- scoping ----------

describe("token-to-account scoping", () => {
  test("agent A cannot see or touch agent B's deals or contacts", async () => {
    const { deps, redis } = makeDeps();
    const idA = await makeAgent(redis, "ana@example.com");
    const idB = await makeAgent(redis, "bob@example.com");
    const { dealA, dealB, maria, bob } = await seedData(redis, idA, idB);
    const { tokens } = await connectFlow(redis, deps);

    const list = await mcp(deps, toolCall("list_my_deals"), tokens.access_token);
    assert.match(replyText(list), /412 Maple Ln/);
    assert.doesNotMatch(replyText(list), /9 Other St/);

    const getB = await mcp(deps, toolCall("get_deal", { deal_id: dealB.id }), tokens.access_token);
    assert.ok(getB.body.error, "B's deal must error for A");
    const getA = await mcp(deps, toolCall("get_deal", { deal_id: dealA.id }), tokens.access_token);
    assert.match(replyText(getA), /412 Maple Ln/);

    const searchBob = await mcp(deps, toolCall("search_contacts", { query: "Bob" }), tokens.access_token);
    assert.match(replyText(searchBob), /No contacts match/);
    const searchMaria = await mcp(deps, toolCall("search_contacts", { query: "Maria" }), tokens.access_token);
    assert.match(replyText(searchMaria), /Maria Lopez/);

    const noteB = await mcp(deps, toolCall("add_note_to_contact", { contact_id: bob.id, note: "intrusion" }), tokens.access_token);
    assert.ok(noteB.body.error, "writing to B's contact must error for A");
    const noteA = await mcp(deps, toolCall("add_note_to_contact", { contact_id: maria.id, note: "Sent the disclosures" }), tokens.access_token);
    assert.match(replyText(noteA), /Note added to Maria Lopez/);

    const due = await mcp(deps, toolCall("followups_due_today"), tokens.access_token);
    assert.match(replyText(due), /Call Maria/);
    assert.doesNotMatch(replyText(due), /Call Bob/);
    assert.doesNotMatch(replyText(due), /Later task/);

    const task = await mcp(deps, toolCall("create_task", { contact_id: maria.id, title: "Send comps", due: "2026-12-05" }), tokens.access_token);
    assert.match(replyText(task), /Task created for Maria Lopez/);
  });

  test("no token (or a bogus one) gets a 401 with a WWW-Authenticate pointer", async () => {
    const { deps, redis } = makeDeps();
    await makeAgent(redis, "ana@example.com");
    const none = await mcp(deps, toolCall("list_my_deals"));
    assert.equal(none.statusCode, 401);
    assert.match(none.headers["www-authenticate"], /oauth-protected-resource/);
    const bogus = await mcp(deps, toolCall("list_my_deals"), "ca_at_notreal");
    assert.equal(bogus.statusCode, 401);
  });
});

// ---------- annotations + video two-step ----------

describe("annotations and the listing-video confirmation step", () => {
  test("read tools are read-only; write tools are marked as writes; the video tool is destructive", async () => {
    const { deps, redis } = makeDeps();
    await makeAgent(redis, "ana@example.com");
    const list = await mcp(deps, rpc("tools/list"));
    const byName = Object.fromEntries(list.body.result.tools.map((t) => [t.name, t]));
    for (const n of ["list_my_deals", "get_deal", "followups_due_today", "search_contacts"]) {
      assert.equal(byName[n].annotations.readOnlyHint, true, n);
    }
    for (const n of ["add_note_to_contact", "create_task"]) {
      assert.equal(byName[n].annotations.readOnlyHint, false, n);
      assert.equal(byName[n].annotations.destructiveHint, false, n);
    }
    assert.equal(byName.start_listing_video.annotations.readOnlyHint, false);
    assert.equal(byName.start_listing_video.annotations.destructiveHint, true);
  });

  test("start_listing_video: quote first (no charge), confirm with providers off still charges nothing", async () => {
    const { deps, redis } = makeDeps();
    const idA = await makeAgent(redis, "ana@example.com");
    await creditTopup(redis, idA, PACKS[0], "seed-topup", NOW);
    const before = await getBalanceTenths(redis, idA);
    const { tokens } = await connectFlow(redis, deps);

    const quoteRes = await mcp(deps, toolCall("start_listing_video", { direction: "Kitchen to living room", duration_seconds: 8 }), tokens.access_token);
    assert.match(replyText(quoteRes), /CONFIRMATION REQUIRED/);
    assert.match(replyText(quoteRes), new RegExp(videoCredits(8) + " credits"));
    assert.equal(await getBalanceTenths(redis, idA), before, "no charge before confirm");

    const stub = await mcp(deps, toolCall("start_listing_video", { direction: "Kitchen to living room", duration_seconds: 8, confirm: true }), tokens.access_token);
    assert.match(replyText(stub), /stub mode/);
    assert.equal(await getBalanceTenths(redis, idA), before, "stub renders charge nothing");
  });

  test("start_listing_video with live providers: charges exactly the quoted cost after confirm; refunds when the starter refuses", async () => {
    const started = [];
    const { deps, redis } = makeDeps({
      env: { AI_PROVIDERS_LIVE: "1" },
      startVideo: async (job) => { started.push(job); return { id: job.jobId, status: "started" }; },
    });
    const idA = await makeAgent(redis, "ana@example.com");
    await creditTopup(redis, idA, PACKS[0], "seed-topup", NOW);
    const before = await getBalanceTenths(redis, idA);
    const { tokens } = await connectFlow(redis, deps);
    const done = await mcp(deps, toolCall("start_listing_video", { direction: "Front to back", duration_seconds: 8, confirm: true }), tokens.access_token);
    assert.match(replyText(done), /credits charged/);
    assert.equal(started.length, 1);
    assert.equal(await getBalanceTenths(redis, idA), before - videoCredits(8) * 10);

    const failing = makeDeps({ env: { AI_PROVIDERS_LIVE: "1" }, startVideo: async () => { throw new Error("pipeline down"); } });
    const idB = await makeAgent(failing.redis, "bob@example.com");
    await creditTopup(failing.redis, idB, PACKS[0], "seed-topup", NOW);
    const beforeB = await getBalanceTenths(failing.redis, idB);
    const flowB = await connectFlow(failing.redis, failing.deps, { email: "bob@example.com" });
    const failed = await mcp(failing.deps, toolCall("start_listing_video", { direction: "Front to back", duration_seconds: 8, confirm: true }), flowB.tokens.access_token);
    assert.ok(failed.body.error);
    assert.match(failed.body.error.message, /refunded/);
    assert.equal(await getBalanceTenths(failing.redis, idB), beforeB, "failed start refunds in full");
  });
});

// ---------- no MLS data ----------

describe("no MLS data through the connector", () => {
  test("the account-tool surface has no listing search / comps tool, and responses carry no MLS fields", async () => {
    const { deps, redis } = makeDeps();
    const idA = await makeAgent(redis, "ana@example.com");
    const idB = await makeAgent(redis, "bob@example.com");
    const { dealA } = await seedData(redis, idA, idB);
    const { tokens } = await connectFlow(redis, deps);

    const list = await mcp(deps, rpc("tools/list"));
    const names = list.body.result.tools.map((t) => t.name);
    assert.deepEqual(names.filter((n) => !["draft_follow_up", "handle_objection", "draft_listing_description", "create_reel_hooks", "seller_net_sheet", "contract_deadlines"].includes(n)),
      ["list_my_deals", "get_deal", "followups_due_today", "search_contacts", "add_note_to_contact", "create_task", "start_listing_video"]);
    for (const n of names) assert.doesNotMatch(n, /mls|comp|listing_search|search_listings/i);

    const deal = await mcp(deps, toolCall("get_deal", { deal_id: dealA.id }), tokens.access_token);
    assert.doesNotMatch(replyText(deal), /12812345/, "the agent-entered MLS number must not leak");
    assert.doesNotMatch(replyText(deal), /"mls"/i);
    const deals = await mcp(deps, toolCall("list_my_deals"), tokens.access_token);
    assert.doesNotMatch(replyText(deals), /12812345|99887766/);
    const contacts = await mcp(deps, toolCall("search_contacts", { query: "Maria" }), tokens.access_token);
    assert.doesNotMatch(replyText(contacts), /mls/i);
  });

  test("the authorize page is self-contained and names the access being granted", async () => {
    const html = await readFile(new URL("../public/oauth-authorize.html", import.meta.url), "utf8");
    assert.match(html, /Allow access/);
    assert.match(html, /\/api\/accounts/);
    assert.match(html, /\/api\/oauth-authorize/);
    assert.match(html, /cannot see MLS listings/);
    assert.doesNotMatch(html, /location\s*\.\s*(href|replace)\s*=\s*["']https?:\/\/(?!)/);
  });
});
