import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { sign } from "../lib/auth.js";
import { MemoryRedis, SECRET, mockReq, mockRes } from "./helpers.js";
import {
  REDIRECT_URI, accountCanConnect, buildLoopIt, cleanPhone, dotloopReady, flagOn,
  matchParticipant, open, parseAddress, pickProfile, publicProfiles, publicTemplates,
  resolveIndividualProfile, safeDotloopMessage, seal, signState, verifyState,
} from "../lib/dotloop.js";
import { connectionKey, loadConnection, saveConnection } from "../lib/dotloop-store.js";
import { createDotloopAuthHandler } from "../api/dotloop-auth.js";
import { createDotloopCallbackHandler } from "../api/dotloop-callback.js";
import { createDotloopHandler } from "../api/dotloop.js";

const CLIENT_ID = "dl-client-test";
const CLIENT_SECRET = "dl-secret-test-value";
const NOW = 1_796_400_000_000;

function envOn(over = {}) {
  return {
    APP_SECRET: SECRET,
    DOTLOOP_ENABLED: "1",
    DOTLOOP_CLIENT_ID: CLIENT_ID,
    DOTLOOP_CLIENT_SECRET: CLIENT_SECRET,
    ...over,
  };
}
const tokenFor = (acct) => sign(SECRET, undefined, acct);
const cookieHeader = (res) => String(res.headers["set-cookie"] || "").split(";")[0];
const location = (res) => res.headers.location || "";

// Runs the real connect flow: POST start (records the state nonce), GET
// redirect (the authorize URL carries the state), and the callback with
// the cookie the start set. Returns the callback response.
async function connectViaFlow({ redis, fetchImpl, acct = "u_a", code = "one-time-code" }) {
  const auth = createDotloopAuthHandler({ env: envOn(), now: () => NOW, redis });
  const post = mockRes();
  await auth(mockReq({ token: tokenFor(acct), body: {} }), post);
  assert.equal(post.statusCode, 200);
  const get = mockRes();
  await auth(mockReq({ method: "GET", token: null, client: null, headers: { cookie: cookieHeader(post) } }), get);
  assert.equal(get.statusCode, 302);
  const state = new URL(location(get)).searchParams.get("state");
  const cb = mockRes();
  await createDotloopCallbackHandler({ env: envOn(), fetchImpl, now: () => NOW, redis })(
    mockReq({ method: "GET", token: null, client: null, headers: { cookie: cookieHeader(get) }, query: { code, state } }),
    cb,
  );
  return cb;
}

function jsonRes(status, data) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) };
}
function scriptedFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method, headers: opts.headers || {}, body: opts.body });
    for (const h of handlers) if (h.match(u)) return h.respond(u, opts);
    return jsonRes(500, { error: "unmocked" });
  };
  return { fetchImpl, calls };
}
function assertClean(value, extra = []) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [CLIENT_SECRET, "access-1", "access-2", "refresh-1", "refresh-2", "one-time-code", ...extra]) {
    assert.equal(text.includes(secret), false, "response leaked " + secret);
  }
}

test("feature flag is off unless enabled and both credentials are set", () => {
  assert.equal(flagOn({}), false);
  assert.equal(flagOn({ DOTLOOP_ENABLED: "0" }), false);
  assert.equal(flagOn({ DOTLOOP_ENABLED: "true" }), true);
  for (const env of [
    {},
    { DOTLOOP_ENABLED: "1" },
    { DOTLOOP_ENABLED: "yes", DOTLOOP_CLIENT_ID: "a" },
    { DOTLOOP_ENABLED: "0", DOTLOOP_CLIENT_ID: "a", DOTLOOP_CLIENT_SECRET: "b" },
    { DOTLOOP_ENABLED: "1", DOTLOOP_CLIENT_ID: "  ", DOTLOOP_CLIENT_SECRET: "b" },
  ]) assert.equal(dotloopReady(env), false);
  assert.equal(dotloopReady({ DOTLOOP_ENABLED: "on", DOTLOOP_CLIENT_ID: "a", DOTLOOP_CLIENT_SECRET: "b" }), true);
  assert.equal(accountCanConnect("u_agent"), true);
  assert.equal(accountCanConnect("owner"), true);
  assert.equal(accountCanConnect("guest"), false);
  assert.equal(accountCanConnect("u_../x"), false);
});

test("state is bound to the agent and rejects tamper, expiry, and guest", () => {
  const state = signState(SECRET, "u_a", NOW);
  assert.equal(verifyState(SECRET, state, NOW + 1000).acct, "u_a");
  assert.equal(verifyState(SECRET, state, NOW + 16 * 60 * 1000), null);
  const [payload, sig] = state.split(".");
  const flipped = payload + "." + (sig[0] === "a" ? "b" : "a") + sig.slice(1);
  assert.equal(verifyState(SECRET, flipped, NOW), null);
  assert.equal(verifyState(SECRET, payload, NOW), null);
  assert.equal(verifyState("different-secret", state, NOW), null);
  assert.equal(verifyState(SECRET, signState(SECRET, "guest", NOW), NOW), null);
  assert.equal(verifyState(SECRET, signState(SECRET, "owner", NOW), NOW).acct, "owner");
});

test("tokens seal per account and the ciphertext does not contain them", () => {
  const rec = { accessToken: "access-1", refreshToken: "refresh-1", label: "Ada Agent" };
  const packed = seal(SECRET, "u_a", rec);
  assert.equal(packed.includes("access-1"), false);
  assert.equal(packed.includes("refresh-1"), false);
  assert.equal(packed.includes(CLIENT_SECRET), false);
  const opened = open(SECRET, "u_a", packed);
  assert.equal(opened.accessToken, "access-1");
  assert.equal(opened.acct, "u_a");
  assert.equal(open(SECRET, "u_b", packed), null);
  assert.equal(open("other-secret", "u_a", packed), null);
  const flipped = packed.replace(/"ct":"/, '"ct":"A');
  assert.equal(open(SECRET, "u_a", flipped), null);
  assert.notEqual(seal(SECRET, "u_a", rec), packed);
});

test("loop payload maps the offer screen onto Loop-It fields", () => {
  const built = buildLoopIt({
    loopName: "123 Oak St, Naperville IL",
    transactionType: "Purchase",
    address: "123 Oak St, Naperville IL 60540",
    mls: "MRD123",
    listPrice: "$625,000",
    offerPrice: "$609,000",
    earnest: "1.5%",
    closingDate: "Aug 15, 2026",
    clientName: "Maya Chen",
    clientEmail: "maya@example.com",
    clientPhone: "555-1212",
    financing: "Conventional",
    clientRole: "BUYER",
    templateId: 1424,
  });
  assert.equal(built.body.transactionType, "PURCHASE_OFFER");
  assert.equal(built.body.status, "PRE_OFFER");
  assert.equal(built.body.streetNumber, "123");
  assert.equal(built.body.city, "Naperville");
  assert.equal(built.body.state, "IL");
  assert.equal(built.body.zipCode, "60540");
  assert.equal(built.body.participants[0].role, "BUYER");
  assert.equal(built.body.templateId, 1424);
  assert.equal(built.body.Phone, undefined);
  assert.equal(buildLoopIt({ loopName: "X", transactionType: "Purchase", templateId: "nope" }).body.templateId, undefined);
  assert.equal(JSON.stringify(built).includes("555-1212"), false);
  assert.equal(JSON.stringify(built).includes("Conventional"), false);
  assert.equal(built.detail.Financials["Purchase/Sale Price"], "609000");
  assert.equal(built.detail.Financials["Earnest Money Amount"], undefined);
  assert.equal(built.detail["Contract Dates"]["Closing Date"], "08/15/2026");
  assert.equal(built.detail["Property Address"]["MLS Number"], "MRD123");
  // A listing number alone is not sent as mlsPropertyId. That is the
  // request Dotloop rejects with "agentCode and mlsVendorId are necessary."
  assert.equal(built.body.mlsPropertyId, undefined);
  assert.equal(built.body.mlsAgentId, undefined);
  assert.equal(built.body.mlsId, undefined);
  assert.equal(built.body.agentCode, undefined);
  assert.equal(built.body.mlsVendorId, undefined);
  assert.equal(built.mlsLookup, false);
  assert.match(built.mlsNote, /MLS agent id/);
  assert.match(built.mlsNote, /MLS id used to search/);

  // Public guide §2.1 names the search companions mlsAgentId and mlsId.
  // "789" is the guide's own example placeholder, not an MRED vendor id.
  const searched = buildLoopIt({
    loopName: "330 Lake",
    transactionType: "Listing",
    address: "330 Lake Avenue, Woodstock IL 60098",
    mls: "12810002",
    mlsAgentId: "AGT-100",
    mlsId: "789",
    templateId: 77,
  });
  assert.equal(searched.body.mlsPropertyId, "12810002");
  assert.equal(searched.body.mlsAgentId, "AGT-100");
  assert.equal(searched.body.mlsId, "789");
  assert.equal(searched.body.templateId, 77);
  assert.equal(searched.body.agentCode, undefined);
  assert.equal(searched.body.mlsVendorId, undefined);
  assert.equal(searched.mlsLookup, true);
  assert.equal(searched.mlsNote, undefined);
  assert.equal(searched.detail["Property Address"]["MLS Number"], "12810002");
  const agentOnly = buildLoopIt({ loopName: "330 Lake", transactionType: "Listing", mls: "12810002", mlsAgentId: "AGT-100" });
  assert.equal(agentOnly.body.mlsPropertyId, undefined);
  assert.match(agentOnly.mlsNote, /not set up yet/);
  const vendorOnly = buildLoopIt({ loopName: "330 Lake", transactionType: "Listing", mls: "12810002", mlsId: "789" });
  assert.equal(vendorOnly.body.mlsPropertyId, undefined);
  assert.match(vendorOnly.mlsNote, /your MLS agent id/);
  assert.equal(buildLoopIt({ loopName: "330 Lake", transactionType: "Listing", mls: "12810002", mlsAgentId: "not an id", mlsId: "789" }).body.mlsPropertyId, undefined);

  const listing = buildLoopIt({ loopName: "1 Main", transactionType: "Listing", listPrice: "$10", address: "1 Main St, Chicago IL 60614", clientName: "Robert Diaz" });
  assert.equal(listing.body.transactionType, "LISTING_FOR_SALE");
  assert.equal(listing.body.status, "PRE_LISTING");
  assert.equal(listing.body.participants[0].role, "SELLER");
  assert.equal(listing.detail["Listing Information"]["Current Price"], "10");
  assert.equal(buildLoopIt({ transactionType: "Lease", loopName: "Unit 4" }).body.transactionType, "LEASE_OFFER");
  assert.equal(buildLoopIt({ transactionType: "Purchase" }).error.includes("name"), true);
  assert.equal(buildLoopIt({ loopName: "X", transactionType: "Other" }).error.includes("transaction"), true);
  assert.equal(pickProfile(
    { data: { defaultProfileId: 9 } },
    [{ id: 9, type: "COMPANY" }, { id: 10, type: "INDIVIDUAL" }],
  ), 10);
  assert.equal(pickProfile({ data: { defaultProfileId: 10 } }, [{ id: 10, type: "INDIVIDUAL" }, { id: 11, type: "INDIVIDUAL" }]), 10);

  const profiles = [
    { id: 9, type: "COMPANY", name: "Office", phone: "999-0100" },
    { id: 10, type: "INDIVIDUAL", name: "Ada", requiresTemplate: false, phone: "999-0100" },
    { id: 11, type: "INDIVIDUAL", name: "Ada Other", requiresTemplate: true },
    { id: 12, type: "INDIVIDUAL", name: "Old", deactivated: true },
  ];
  const pub = publicProfiles(profiles);
  assert.deepEqual(pub.map((p) => p.id), [10, 11]);
  assert.deepEqual(Object.keys(pub[0]).sort(), ["id", "name", "requiresTemplate"]);
  assert.equal(JSON.stringify(pub).includes("999-0100"), false);
  assert.equal(resolveIndividualProfile({ requestedId: 9, profiles }).error.includes("individual"), true);
  assert.equal(resolveIndividualProfile({ requestedId: "10/../x", profiles }).error.includes("individual"), true);
  assert.equal(resolveIndividualProfile({ requestedId: 11, profiles }).profile.id, 11);
  assert.equal(resolveIndividualProfile({ storedId: 10, profiles }).profile.id, 10);
  assert.equal(resolveIndividualProfile({ profiles, accountPayload: { data: { defaultProfileId: 9 } } }).profile.id, 10);

  assert.equal(cleanPhone("(555) 555-5555"), "(555) 555-5555");
  assert.equal(cleanPhone("555-1212"), "555-1212");
  assert.equal(cleanPhone("12"), "");
  assert.equal(cleanPhone("call me"), "");
  assert.deepEqual(publicTemplates({ data: [
    { id: 1424, name: "Buyer offer", transactionType: "PURCHASE_OFFER", shared: true },
    { id: "nope", name: "Skip" },
  ] }), [{ id: 1424, name: "Buyer offer", transactionType: "PURCHASE_OFFER" }]);
  const people = { data: [
    { id: 1, fullName: "Ada Agent", email: "ada@example.com", role: "BUYING_AGENT" },
    { id: 2, fullName: "Maya Chen", email: "maya@example.com", role: "BUYER", Phone: "old" },
    { id: 3, fullName: "Maya Chen", email: "maya@example.com", role: "SELLER" },
  ] };
  assert.equal(matchParticipant(people, { fullName: "Maya Chen", email: "maya@example.com", role: "BUYER" }).id, 2);
  assert.equal(matchParticipant({ data: [
    { id: 2, fullName: "Maya Chen", email: "maya@example.com", role: "BUYER" },
    { id: 3, fullName: "Maya Chen", email: "maya@example.com", role: "BUYER" },
  ] }, { email: "maya@example.com", role: "BUYER" }), null);
});

test("parseAddress handles two-comma, one-comma, country suffix, and ZIP+4 forms", () => {
  // The standard two-comma form that used to fail: city/state/zip came
  // back blank and "Lake Avenue, Woodstock, IL 60098" landed in streetName.
  assert.deepEqual(parseAddress("330 Lake Avenue, Woodstock, IL 60098"), {
    streetNumber: "330", streetName: "Lake Avenue", city: "Woodstock", state: "IL", zip: "60098",
  });
  // The original one-comma form still parses.
  assert.deepEqual(parseAddress("330 Lake Avenue, Woodstock IL 60098"), {
    streetNumber: "330", streetName: "Lake Avenue", city: "Woodstock", state: "IL", zip: "60098",
  });
  // A trailing country is dropped, not parsed as part of the ZIP.
  assert.deepEqual(parseAddress("330 Lake Avenue, Woodstock, IL 60098, USA"), {
    streetNumber: "330", streetName: "Lake Avenue", city: "Woodstock", state: "IL", zip: "60098",
  });
  assert.deepEqual(parseAddress("330 Lake Avenue, Woodstock, IL 60098, US"), {
    streetNumber: "330", streetName: "Lake Avenue", city: "Woodstock", state: "IL", zip: "60098",
  });
  // ZIP+4 survives in both comma forms.
  assert.deepEqual(parseAddress("330 Lake Avenue, Woodstock, IL 60098-1234"), {
    streetNumber: "330", streetName: "Lake Avenue", city: "Woodstock", state: "IL", zip: "60098-1234",
  });
  assert.deepEqual(parseAddress("123 Oak St, Naperville IL 60540-9876"), {
    streetNumber: "123", streetName: "Oak St", city: "Naperville", state: "IL", zip: "60540-9876",
  });
});

test("an MLS lookup keeps MRED's address fields off the detail PATCH; no lookup sends the parsed address", () => {
  const searched = buildLoopIt({
    loopName: "330 Lake",
    transactionType: "Listing",
    address: "330 Lake Avenue, Woodstock, IL 60098",
    mls: "12810002",
    mlsAgentId: "AGT-100",
    mlsId: "789",
  });
  assert.equal(searched.mlsLookup, true);
  // Only the MLS Number goes on the detail — no parsed street/city/state/
  // zip and no Country, so the PATCH cannot overwrite the address fields
  // Dotloop filled from MRED.
  assert.deepEqual(searched.detail["Property Address"], { "MLS Number": "12810002" });
  // The create body still carries the parsed address as before.
  assert.equal(searched.body.streetName, "Lake Avenue");
  assert.equal(searched.body.city, "Woodstock");

  const plain = buildLoopIt({
    loopName: "330 Lake",
    transactionType: "Listing",
    address: "330 Lake Avenue, Woodstock, IL 60098",
    mls: "12810002",
  });
  assert.equal(plain.mlsLookup, false);
  assert.deepEqual(plain.detail["Property Address"], {
    "Street Number": "330",
    "Street Name": "Lake Avenue",
    City: "Woodstock",
    "State/Prov": "IL",
    "Zip/Postal Code": "60098",
    "MLS Number": "12810002",
    Country: "USA",
  });
});

test("the offer screen syncs the Transaction type pill with the side and the picked template", () => {
  const src = fs.readFileSync(new URL("../v10-work.html", import.meta.url), "utf8");
  // Picking a template routes through the syncing chooser, not a bare
  // setTemplateId, and the pill map covers the mappable template types.
  assert.match(src, /onChange=\{\(e\) => chooseDotloopTemplate\(e\.target\.value\)\}/);
  assert.match(src, /PURCHASE_OFFER: "Purchase"/);
  assert.match(src, /LISTING_FOR_SALE: "Listing"/);
  assert.match(src, /LEASE_OFFER: "Lease"/);
  // On open, the pill is pulled back in line with the deal's side.
  assert.match(src, /cur === "Listing" \? "Purchase" : cur/);
  assert.match(src, /cur === "Purchase" \? "Listing" : cur/);
});


test("disabled: auth, callback, and status do not call Dotloop and do not crash", async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; return jsonRes(500, {}); };
  const redis = new MemoryRedis();
  const envs = [{ APP_SECRET: SECRET }, envOn({ DOTLOOP_ENABLED: "0" }), envOn({ DOTLOOP_CLIENT_SECRET: "" })];
  for (const env of envs) {
    const auth = createDotloopAuthHandler({ env, now: () => NOW });
    const res = mockRes();
    await auth(mockReq({ token: tokenFor("u_a"), body: {} }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { configured: false });
    assert.equal(res.headers["set-cookie"], undefined);
    assertClean(res.body);

    const cb = mockRes();
    await createDotloopCallbackHandler({ env, fetchImpl, now: () => NOW, redis })(
      mockReq({ method: "GET", token: null, client: null, query: { code: "one-time-code", state: signState(SECRET, "u_a", NOW) } }),
      cb,
    );
    assert.equal(cb.statusCode, 302);
    assert.match(location(cb), /dotloop=unavailable/);

    const st = mockRes();
    await createDotloopHandler({ env, fetchImpl, now: () => NOW, redis })(
      mockReq({ token: tokenFor("u_a"), body: { action: "status" } }),
      st,
    );
    assert.equal(st.statusCode, 200);
    assert.deepEqual(st.body, { configured: false, connected: false, label: "" });
  }
  assert.equal(called, 0);
  assert.equal(await redis.get(connectionKey("u_a")), null);
});

test("connect: state, exact redirect, encrypted storage, and no secret in the browser payload", async () => {
  const redis = new MemoryRedis();
  const { fetchImpl, calls } = scriptedFetch([
    { match: (u) => u.startsWith("https://auth.dotloop.com/oauth/token") && !u.includes("/revoke"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200, token_type: "Bearer" }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { id: 7, firstName: "Ada", lastName: "Agent", email: "ada@example.com", defaultProfileId: 9 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: [{ id: 9, type: "COMPANY", name: "Office" }, { id: 10, type: "INDIVIDUAL", name: "Ada" }] }) },
  ]);
  const auth = createDotloopAuthHandler({ env: envOn(), now: () => NOW, redis });

  const guest = mockRes();
  await auth(mockReq({ token: tokenFor("guest"), body: {} }), guest);
  assert.equal(guest.statusCode, 403);
  assert.equal(guest.headers["set-cookie"], undefined);
  assertClean(guest.body);

  const anon = mockRes();
  await auth(mockReq({ token: null, body: {} }), anon);
  assert.equal(anon.statusCode, 401);

  const post = mockRes();
  await auth(mockReq({ token: tokenFor("u_a"), body: {} }), post);
  assert.equal(post.statusCode, 200);
  assert.deepEqual(post.body, { configured: true });
  assert.equal((JSON.stringify(post.body) + cookieHeader(post)).includes(CLIENT_ID), false);
  assert.equal((JSON.stringify(post.body) + cookieHeader(post)).includes(CLIENT_SECRET), false);

  const get = mockRes();
  await auth(mockReq({
    method: "GET", token: null, client: null,
    headers: { host: "evil.example", cookie: cookieHeader(post) },
  }), get);
  assert.equal(get.statusCode, 302);
  const loc = new URL(location(get));
  assert.equal(loc.origin + loc.pathname, "https://auth.dotloop.com/oauth/authorize");
  assert.equal(loc.searchParams.get("response_type"), "code");
  assert.equal(loc.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(loc.searchParams.get("redirect_uri"), REDIRECT_URI);
  assert.equal(loc.searchParams.get("redirect_on_deny"), "true");
  assert.equal(location(get).includes(CLIENT_SECRET), false);
  const state = loc.searchParams.get("state");
  assert.equal(verifyState(SECRET, state, NOW).acct, "u_a");

  const cb = createDotloopCallbackHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });
  const badState = state.slice(0, -1) + (state.endsWith("a") ? "b" : "a");
  const bad = mockRes();
  await cb(mockReq({ method: "GET", token: null, client: null, query: { code: "one-time-code", state: badState } }), bad);
  assert.match(location(bad), /dotloop=error/);
  assert.equal(calls.length, 0);
  assert.equal(await redis.get(connectionKey("u_a")), null);

  const denied = mockRes();
  await cb(mockReq({ method: "GET", token: null, client: null, query: { error: "access_denied", state } }), denied);
  assert.match(location(denied), /dotloop=denied/);
  assert.equal(calls.length, 0);

  const ok = mockRes();
  await cb(mockReq({ method: "GET", token: null, client: null, headers: { host: "evil.example", cookie: cookieHeader(get) }, query: { code: "one-time-code", state } }), ok);
  assert.match(location(ok), /\/app\.html\?dotloop=connected$/);
  const tokenCall = calls.find((c) => c.url.includes("/oauth/token"));
  const tokenUrl = new URL(tokenCall.url);
  assert.equal(tokenUrl.searchParams.get("grant_type"), "authorization_code");
  assert.equal(tokenUrl.searchParams.get("code"), "one-time-code");
  assert.equal(tokenUrl.searchParams.get("redirect_uri"), REDIRECT_URI);
  assert.equal(tokenUrl.searchParams.get("state"), state);
  assert.equal(tokenCall.url.includes(CLIENT_ID), false);
  assert.equal(tokenCall.url.includes(CLIENT_SECRET), false);
  assert.equal(Buffer.from(tokenCall.headers.Authorization.replace(/^Basic /, ""), "base64").toString("utf8"), CLIENT_ID + ":" + CLIENT_SECRET);

  const raw = await redis.get(connectionKey("u_a"));
  assert.equal(raw.includes("access-1"), false);
  assert.equal(raw.includes("refresh-1"), false);
  assert.equal(raw.includes(CLIENT_SECRET), false);
  const saved = await loadConnection(redis, SECRET, "u_a");
  assert.equal(saved.accessToken, "access-1");
  assert.equal(saved.refreshToken, "refresh-1");
  assert.equal(saved.label, "Ada Agent");
  assert.equal(saved.profileId, 10);
  assert.equal(await loadConnection(redis, SECRET, "u_b"), null);
  assert.equal(await loadConnection(redis, SECRET, "owner"), null);

  const api = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });
  const mine = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { action: "status" } }), mine);
  assert.deepEqual(mine.body, { configured: true, connected: true, label: "Ada Agent" });
  assertClean(mine.body);
  const other = mockRes();
  await api(mockReq({ token: tokenFor("u_b"), body: { action: "status" } }), other);
  assert.deepEqual(other.body, { configured: true, connected: false, label: "" });
  const unsigned = mockRes();
  await api(mockReq({ token: null, body: { action: "status" } }), unsigned);
  assert.equal(unsigned.statusCode, 401);
});

test("callback stores nothing when Dotloop rejects the code", async () => {
  const redis = new MemoryRedis();
  const { fetchImpl } = scriptedFetch([
    { match: () => true, respond: () => jsonRes(400, { error: "invalid_grant" }) },
  ]);
  const res = await connectViaFlow({ redis, fetchImpl });
  assert.match(location(res), /dotloop=error/);
  assert.equal(await redis.get(connectionKey("u_a")), null);
  assertClean(location(res));
});

test("callback only finishes in the browser that started it, and only once", async () => {
  const redis = new MemoryRedis();
  const { fetchImpl, calls } = scriptedFetch([
    { match: (u) => u.includes("/oauth/token"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { id: 7, firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: [{ id: 10, type: "INDIVIDUAL" }] }) },
  ]);
  const tokenCalls = () => calls.filter((c) => c.url.includes("/oauth/token")).length;
  const auth = createDotloopAuthHandler({ env: envOn(), now: () => NOW, redis });
  const post = mockRes();
  await auth(mockReq({ token: tokenFor("u_a"), body: {} }), post);
  assert.equal(post.statusCode, 200);
  const get = mockRes();
  await auth(mockReq({ method: "GET", token: null, client: null, headers: { cookie: cookieHeader(post) } }), get);
  assert.equal(get.statusCode, 302);
  const state = new URL(location(get)).searchParams.get("state");
  const cookie = cookieHeader(get);
  const cb = createDotloopCallbackHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });

  // Another browser: a perfectly valid state, but no state cookie.
  const noCookie = mockRes();
  await cb(mockReq({ method: "GET", token: null, client: null, query: { code: "one-time-code", state } }), noCookie);
  assert.match(location(noCookie), /dotloop=error/);
  assert.equal(tokenCalls(), 0);
  assert.equal(await redis.get(connectionKey("u_a")), null);

  // A state this server never issued, with a cookie forged to match it:
  // the signature verifies, but no nonce was recorded for it.
  const forged = signState(SECRET, "u_a", NOW);
  const forgedRes = mockRes();
  await cb(mockReq({ method: "GET", token: null, client: null, headers: { cookie: "ca_dl_st=" + encodeURIComponent(forged) }, query: { code: "one-time-code", state: forged } }), forgedRes);
  assert.match(location(forgedRes), /dotloop=error/);
  assert.equal(tokenCalls(), 0);
  assert.equal(await redis.get(connectionKey("u_a")), null);

  // The browser that started the flow finishes it.
  const ok = mockRes();
  await cb(mockReq({ method: "GET", token: null, client: null, headers: { cookie }, query: { code: "one-time-code", state } }), ok);
  assert.match(location(ok), /dotloop=connected/);
  assert.equal(tokenCalls(), 1);

  // The same state and cookie cannot finish a second time.
  const replay = mockRes();
  await cb(mockReq({ method: "GET", token: null, client: null, headers: { cookie }, query: { code: "one-time-code", state } }), replay);
  assert.match(location(replay), /dotloop=error/);
  assert.equal(tokenCalls(), 1);
});

test("refresh replaces an expired access token and create_loop stays on this agent", async () => {
  const redis = new MemoryRedis();
  const loginFetch = scriptedFetch([
    { match: (u) => u.includes("/oauth/token"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 120 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { id: 7, firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: [{ id: 10, type: "INDIVIDUAL" }] }) },
  ]);
  await connectViaFlow({ redis, fetchImpl: loginFetch.fetchImpl });

  let loopHits = 0;
  const { fetchImpl, calls } = scriptedFetch([
    { match: (u) => u.includes("/oauth/token") && !u.includes("/revoke"), respond: (u) => {
      assert.match(u, /grant_type=refresh_token/);
      assert.match(u, /refresh_token=refresh-1/);
      assert.equal(u.includes(CLIENT_SECRET), false);
      return jsonRes(200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 43200 });
    } },
    { match: (u) => u.includes("/loop-it"), respond: (u, opts) => {
      loopHits += 1;
      assert.match(u, /profile_id=10/);
      const body = JSON.parse(opts.body);
      assert.equal(body.name, "123 Oak St");
      assert.equal(body.transactionType, "PURCHASE_OFFER");
      assert.equal(body.participants[0].email, "maya@example.com");
      assert.equal(opts.headers.Authorization, "Bearer access-2");
      return jsonRes(201, { data: { id: 55, name: body.name, loopUrl: "https://www.dotloop.com/m/loop?viewId=55" } });
    } },
    { match: (u) => u.includes("/detail"), respond: (u, opts) => {
      assert.match(u, /\/profile\/10\/loop\/55\/detail$/);
      const body = JSON.parse(opts.body);
      assert.equal(body.Financials["Purchase/Sale Price"], "609000");
      assert.equal(body["Contract Dates"]["Closing Date"], "08/15/2026");
      assert.equal(opts.headers.Authorization, "Bearer access-2");
      return jsonRes(200, { data: {} });
    } },
  ]);
  // Access token from login is already expired (expires_in 120, minus the 60s buffer).
  const api = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW + 90_000, redis });
  const created = mockRes();
  await api(mockReq({
    token: tokenFor("u_a"),
    body: {
      action: "create_loop",
      loopName: "123 Oak St",
      transactionType: "Purchase",
      address: "123 Oak St, Naperville IL 60540",
      offerPrice: "$609,000",
      earnest: "1.5%",
      closingDate: "2026-08-15",
      clientName: "Maya Chen",
      clientEmail: "maya@example.com",
      clientRole: "BUYER",
    },
  }), created);
  assert.equal(created.statusCode, 200);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.loopId, 55);
  assert.equal(created.body.loopUrl, "https://www.dotloop.com/m/loop?viewId=55");
  assert.equal(created.body.detailSaved, true);
  assertClean(created.body);
  assert.equal(loopHits, 1);
  const refreshAt = calls.findIndex((c) => c.url.includes("grant_type=refresh_token"));
  const loopAt = calls.findIndex((c) => c.url.includes("/loop-it"));
  assert.ok(refreshAt >= 0 && refreshAt < loopAt);
  const saved = await loadConnection(redis, SECRET, "u_a");
  assert.equal(saved.accessToken, "access-2");
  assert.equal(saved.refreshToken, "refresh-2");
  assert.equal((await redis.get(connectionKey("u_a"))).includes("access-2"), false);

  const stranger = mockRes();
  await api(mockReq({ token: tokenFor("u_b"), body: { action: "create_loop", loopName: "Nope", transactionType: "Purchase" } }), stranger);
  assert.equal(stranger.body.ok, false);
  assert.equal(stranger.body.connected, false);
  assert.match(stranger.body.error, /not connected/);
});

test("a 401 on create refreshes once and retries", async () => {
  const redis = new MemoryRedis();
  let loops = 0;
  const { fetchImpl } = scriptedFetch([
    { match: (u) => u.includes("authorization_code"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { firstName: "Ada", lastName: "Agent", defaultProfileId: 4 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: [{ id: 4, type: "INDIVIDUAL" }] }) },
    { match: (u) => u.includes("grant_type=refresh_token"), respond: (u, opts) => {
      assert.equal(u.includes(CLIENT_SECRET), false);
      assert.equal(Buffer.from(opts.headers.Authorization.replace(/^Basic /, ""), "base64").toString("utf8"), CLIENT_ID + ":" + CLIENT_SECRET);
      return jsonRes(200, { access_token: "access-2", refresh_token: "refresh-1", expires_in: 43200 });
    } },
    { match: (u) => u.includes("/loop-it"), respond: (u, opts) => {
      loops += 1;
      if (loops === 1) {
        assert.equal(opts.headers.Authorization, "Bearer access-1");
        return jsonRes(401, {});
      }
      assert.equal(opts.headers.Authorization, "Bearer access-2");
      return jsonRes(201, { data: { id: 3, name: "Loop", loopUrl: "http://evil.example/loop" } });
    } },
  ]);
  await connectViaFlow({ redis, fetchImpl });
  const res = mockRes();
  await createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW, redis })(
    mockReq({ token: tokenFor("u_a"), body: { action: "create_loop", loopName: "Loop", transactionType: "Lease" } }),
    res,
  );
  assert.equal(loops, 2);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.loopUrl, "");
  assert.equal(res.body.loopId, 3);
  assertClean(res.body);
  assert.equal((await loadConnection(redis, SECRET, "u_a")).accessToken, "access-2");
});

test("a failed refresh does not drop the stored refresh token or return it", async () => {
  const redis = new MemoryRedis();
  const { fetchImpl } = scriptedFetch([
    { match: (u) => u.includes("/oauth/token") && u.includes("authorization_code"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 120 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: [{ id: 10, type: "INDIVIDUAL" }] }) },
    { match: (u) => u.includes("grant_type=refresh_token"), respond: () => jsonRes(400, { error: "invalid_grant" }) },
  ]);
  await connectViaFlow({ redis, fetchImpl });
  const api = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW + 90_000, redis });
  const res = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { action: "create_loop", loopName: "123 Oak", transactionType: "Purchase" } }), res);
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /connected again/);
  assertClean(res.body);
  const saved = await loadConnection(redis, SECRET, "u_a");
  assert.equal(saved.refreshToken, "refresh-1");
  assert.equal(saved.accessToken, "access-1");
});

test("detail-patch failure still reports the loop, and disconnect revokes then deletes", async () => {
  const redis = new MemoryRedis();
  const { fetchImpl, calls } = scriptedFetch([
    { match: (u) => u.includes("/oauth/token") && !u.includes("revoke") && u.includes("authorization_code"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: [{ id: 10, type: "INDIVIDUAL" }] }) },
    { match: (u) => u.includes("/loop-it"), respond: () => jsonRes(201, { data: { id: 8, name: "Loop", loopUrl: "https://www.dotloop.com/m/loop?viewId=8" } }) },
    { match: (u) => u.includes("/detail"), respond: () => jsonRes(500, { message: "nope" }) },
    { match: (u) => u.includes("/revoke"), respond: (u) => {
      assert.match(u, /token=access-1/);
      assert.equal(u.includes(CLIENT_SECRET), false);
      return jsonRes(200, {});
    } },
  ]);
  await connectViaFlow({ redis, fetchImpl, acct: "owner" });
  const api = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });
  const created = mockRes();
  await api(mockReq({ token: tokenFor("owner"), body: { action: "create_loop", loopName: "Loop", transactionType: "Purchase", offerPrice: "100" } }), created);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.detailSaved, false);
  assert.equal(created.body.loopId, 8);
  assertClean(created.body);

  const bye = mockRes();
  await api(mockReq({ token: tokenFor("owner"), body: { action: "disconnect" } }), bye);
  assert.equal(bye.body.ok, true);
  assertClean(bye.body);
  assert.ok(calls.some((c) => c.url.includes("/oauth/token/revoke")));
  assert.equal(await redis.get(connectionKey("owner")), null);
  const after = mockRes();
  await api(mockReq({ token: tokenFor("owner"), body: { action: "status" } }), after);
  assert.equal(after.body.connected, false);
});

test("the offer screen keeps Zapier and describes Dotloop when it is not available", () => {
  const src = fs.readFileSync(new URL("../v10-work.html", import.meta.url), "utf8");
  assert.match(src, /Create loop in dotloop/);
  assert.match(src, /https:\/\/hooks\.zapier\.com\//);
  assert.match(src, /Connect Dotloop/);
  assert.match(src, /Dotloop is not available/);
  assert.match(src, /Create loop in your dotloop/);
  assert.match(src, /financing: deal\.financing/);
  assert.match(src, /clientPhone: phone\.trim\(\)/);
  assert.match(src, /profiles\.length > 1/);
  assert.match(src, /Dotloop profile/);
  assert.match(src, /Loop template/);
  assert.match(src, /action: "options"/);
  assert.match(src, /action: "templates"/);
  assert.match(src, /You can disconnect the account already linked here/);
  assert.equal(src.includes("DOTLOOP_CLIENT_ID"), false);
  assert.equal(src.includes("DOTLOOP_CLIENT_SECRET"), false);
  assert.equal(src.includes(CLIENT_SECRET), false);
});

const PROFILE_ROWS = [
  { id: 9, type: "COMPANY", name: "Office", phone: "999-0100" },
  { id: 10, type: "INDIVIDUAL", name: "Ada", requiresTemplate: false, phone: "999-0100", fax: "999-0101" },
  { id: 11, type: "INDIVIDUAL", name: "Ada Other", requiresTemplate: true },
  { id: 12, type: "INDIVIDUAL", name: "Old", deactivated: true },
];

function profileFetch() {
  return scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => /\/profile\/10\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [{ id: 1424, name: "Buyer offer", transactionType: "PURCHASE_OFFER", shared: true }] }) },
    { match: (u) => /\/profile\/11\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [{ id: 77, name: "Listing pack", transactionType: "LISTING_FOR_SALE" }] }) },
  ]);
}

test("options and templates stay on this agent and do not return secrets", async () => {
  const redis = new MemoryRedis();
  const login = scriptedFetch([
    { match: (u) => u.includes("/oauth/token"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { id: 7, firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
  ]);
  await connectViaFlow({ redis, fetchImpl: login.fetchImpl });
  const { fetchImpl, calls } = profileFetch();
  const api = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });
  const opt = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { action: "options" } }), opt);
  assert.equal(opt.body.ok, true);
  assert.deepEqual(opt.body.profiles.map((p) => p.id), [10, 11]);
  assert.equal(opt.body.profileId, 10);
  assert.equal(opt.body.requiresTemplate, false);
  assert.deepEqual(opt.body.templates, [{ id: 1424, name: "Buyer offer", transactionType: "PURCHASE_OFFER" }]);
  assert.equal(opt.body.templates[0].shared, undefined);
  assert.equal(opt.body.mlsAgentId, "");
  assert.equal(opt.body.mlsLookupConfigured, false);
  for (const p of opt.body.profiles) assert.deepEqual(Object.keys(p).sort(), ["id", "name", "requiresTemplate"]);
  assertClean(opt.body, ["999-0100", "999-0101"]);
  assert.equal(calls.some((c) => c.url.includes("loop-template") && c.url.includes("/profile/11/")), false);

  const other = mockRes();
  await api(mockReq({ token: tokenFor("u_b"), body: { action: "options" } }), other);
  assert.equal(other.body.connected, false);
  assert.equal(other.body.profiles.length, 0);
  assert.equal(calls.filter((c) => c.url.includes("/profile")).length, 2);

  const switched = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { action: "templates", profileId: 11 } }), switched);
  assert.equal(switched.body.ok, true);
  assert.equal(switched.body.profileId, 11);
  assert.equal(switched.body.requiresTemplate, true);
  assert.deepEqual(switched.body.templates, [{ id: 77, name: "Listing pack", transactionType: "LISTING_FOR_SALE" }]);
  assertClean(switched.body, ["999-0100"]);

  const company = mockRes();
  const before = calls.length;
  await api(mockReq({ token: tokenFor("u_a"), body: { action: "templates", profileId: 9 } }), company);
  assert.equal(company.body.ok, false);
  assert.match(company.body.error, /individual/);
  assert.equal(calls.slice(before).some((c) => c.url.includes("loop-template")), false);
  assert.equal(calls.slice(before).some((c) => c.url.includes("..")), false);
});

test("create uses the chosen profile and template, patches phone, and drops financing", async () => {
  const redis = new MemoryRedis();
  const login = scriptedFetch([
    { match: (u) => u.includes("/oauth/token"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
  ]);
  await connectViaFlow({ redis, fetchImpl: login.fetchImpl });
  let loops = 0;
  const { fetchImpl, calls } = scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => /\/profile\/10\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [{ id: 1424, name: "Buyer offer", transactionType: "PURCHASE_OFFER" }] }) },
    { match: (u) => /\/profile\/11\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [{ id: 77, name: "Listing pack", transactionType: "LISTING_FOR_SALE" }] }) },
    { match: (u) => u.includes("/loop-it"), respond: (u, opts) => {
      loops += 1;
      const body = JSON.parse(opts.body);
      assert.equal(u.includes("profile_id=11"), true);
      assert.equal(body.templateId, 77);
      assert.equal(body.Phone, undefined);
      assert.equal(body.phone, undefined);
      assert.equal(JSON.stringify(body).includes("555-1212"), false);
      assert.equal(JSON.stringify(body).includes("Conventional"), false);
      assert.equal(opts.headers.Authorization, "Bearer access-1");
      return jsonRes(201, { data: { id: 55, name: body.name, loopUrl: "https://www.dotloop.com/m/loop?viewId=55" } });
    } },
    { match: (u) => u.includes("/detail"), respond: (u, opts) => {
      const body = JSON.parse(opts.body);
      assert.equal(JSON.stringify(body).includes("Conventional"), false);
      assert.equal(body.Financials["Purchase/Sale Price"], "609000");
      return jsonRes(200, {});
    } },
    { match: (u) => /\/participant$/.test(u), respond: () => jsonRes(200, { data: [
      { id: 1, fullName: "Ada Agent", email: "ada@example.com", role: "BUYING_AGENT" },
      { id: 2, fullName: "Maya Chen", email: "maya@example.com", role: "BUYER" },
    ] }) },
    { match: (u) => /\/participant\/2$/.test(u), respond: (u, opts) => {
      assert.equal(opts.method, "PATCH");
      assert.deepEqual(JSON.parse(opts.body), { Phone: "555-1212" });
      assert.equal(opts.headers.Authorization, "Bearer access-1");
      return jsonRes(200, { data: { id: 2 } });
    } },
  ]);
  const api = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });
  const base = {
    action: "create_loop",
    loopName: "123 Oak St",
    transactionType: "Purchase",
    address: "123 Oak St, Naperville IL 60540",
    offerPrice: "$609,000",
    financing: "Conventional",
    clientName: "Maya Chen",
    clientEmail: "maya@example.com",
    clientPhone: "555-1212",
    clientRole: "BUYER",
  };

  const missing = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base, profileId: 11 } }), missing);
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.error, "Pick a loop template.");
  assert.equal(loops, 0);

  const foreign = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base, profileId: 11, templateId: 1424 } }), foreign);
  assert.equal(foreign.body.ok, false);
  assert.match(foreign.body.error, /isn't on this Dotloop profile/);
  assert.equal(loops, 0);

  const office = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base, profileId: 9, templateId: 77 } }), office);
  assert.equal(office.body.ok, false);
  assert.match(office.body.error, /individual/);
  assert.equal(loops, 0);
  assert.equal(calls.some((c) => c.url.includes("..")), false);

  const sneaky = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base, profileId: "11/../profile/10" } }), sneaky);
  assert.equal(sneaky.body.ok, false);
  assert.equal(calls.some((c) => c.url.includes("..")), false);
  assert.equal(loops, 0);

  const created = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base, profileId: 11, templateId: 77 } }), created);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.loopId, 55);
  assert.equal(created.body.phoneSaved, true);
  assert.equal(created.body.detailSaved, true);
  assert.equal(loops, 1);
  assertClean(created.body, ["555-1212", "999-0100"]);
  assert.equal((await loadConnection(redis, SECRET, "u_a")).profileId, 11);
  const loopCall = calls.find((c) => c.url.includes("/loop-it"));
  assert.equal(JSON.parse(loopCall.body).participants[0].email, "maya@example.com");
  assert.equal(Object.hasOwn(JSON.parse(loopCall.body).participants[0], "Phone"), false);
});

test("turning the feature off still lets a signed-in agent disconnect without other Dotloop calls", async () => {
  const redis = new MemoryRedis();
  await saveConnection(redis, SECRET, "u_a", {
    accessToken: "access-1", refreshToken: "refresh-1", expiresAt: NOW + 3600_000, label: "Ada Agent", profileId: 10,
  });
  await saveConnection(redis, SECRET, "u_b", {
    accessToken: "", refreshToken: "refresh-1", expiresAt: NOW - 1000, label: "Bea Agent", profileId: 10,
  });
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method, headers: opts.headers || {} });
    assert.match(String(url), /\/oauth\/token\/revoke\?token=access-1$/);
    assert.equal(String(url).includes("api-gateway"), false);
    assert.equal(String(url).includes("grant_type"), false);
    assert.equal(String(url).includes(CLIENT_ID), false);
    assert.equal(String(url).includes(CLIENT_SECRET), false);
    assert.equal((opts.headers || {}).Authorization, undefined);
    return jsonRes(200, {});
  };
  for (const env of [envOn({ DOTLOOP_ENABLED: "0" }), envOn({ DOTLOOP_CLIENT_ID: "", DOTLOOP_CLIENT_SECRET: "" })]) {
    const api = createDotloopHandler({ env, fetchImpl, now: () => NOW, redis });
    const st = mockRes();
    await api(mockReq({ token: tokenFor("u_a"), body: { action: "status" } }), st);
    assert.deepEqual(st.body, { configured: false, connected: true, label: "Ada Agent" });
    assertClean(st.body);
    const quiet = mockRes();
    await api(mockReq({ token: tokenFor("u_a"), body: { action: "create_loop", loopName: "X", transactionType: "Purchase", clientPhone: "555-1212" } }), quiet);
    assert.deepEqual(quiet.body, { configured: false, connected: false, label: "" });
    const opts = mockRes();
    await api(mockReq({ token: tokenFor("u_a"), body: { action: "options" } }), opts);
    assert.equal(opts.body.configured, false);
    assert.equal(calls.length, 0);
    const start = mockRes();
    await createDotloopAuthHandler({ env, now: () => NOW, redis })(mockReq({ token: tokenFor("u_a"), body: {} }), start);
    assert.deepEqual(start.body, { configured: false });
    assert.equal(calls.length, 0);
  }

  const off = envOn({ DOTLOOP_ENABLED: "0" });
  const api = createDotloopHandler({ env: off, fetchImpl, now: () => NOW, redis });
  const guest = mockRes();
  await api(mockReq({ token: tokenFor("guest"), body: { action: "disconnect" } }), guest);
  assert.equal(guest.body.ok, true);
  assert.equal(calls.length, 0);
  assert.ok(await redis.get(connectionKey("u_a")));

  const noAccess = mockRes();
  await api(mockReq({ token: tokenFor("u_b"), body: { action: "disconnect" } }), noAccess);
  assert.equal(noAccess.body.ok, true);
  assert.equal(noAccess.body.configured, false);
  assert.equal(calls.length, 0);
  assert.equal(await redis.get(connectionKey("u_b")), null);
  assertClean(noAccess.body);

  const bye = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { action: "disconnect" } }), bye);
  assert.equal(bye.body.ok, true);
  assert.equal(bye.body.configured, false);
  assertClean(bye.body);
  assert.equal(calls.length, 1);
  assert.equal(await redis.get(connectionKey("u_a")), null);
  const after = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { action: "status" } }), after);
  assert.deepEqual(after.body, { configured: false, connected: false, label: "" });
});

test("safeDotloopMessage reads the documented errors array detail", () => {
  // Dotloop's documented error body: { errors: [{ detail }] }.
  assert.equal(
    safeDotloopMessage({ errors: [{ detail: "A loop template is required for this profile." }] }, "fallback"),
    "A loop template is required for this profile."
  );
  // First usable detail wins; blank entries are skipped.
  assert.equal(
    safeDotloopMessage({ errors: [{ detail: "  " }, { detail: "Second reason." }] }, "fallback"),
    "Second reason."
  );
  // The detail beats the older fields when both are present.
  assert.equal(
    safeDotloopMessage({ errors: [{ detail: "From detail." }], message: "From message." }, "fallback"),
    "From detail."
  );
  // A detail that names a credential value is never shown.
  assert.equal(
    safeDotloopMessage({ errors: [{ detail: "The access token is invalid." }] }, "fallback"),
    "fallback"
  );
  // No usable detail falls back to the older fields, then the fallback.
  assert.equal(safeDotloopMessage({ errors: [] }, "fallback"), "fallback");
  assert.equal(safeDotloopMessage({ errors: "nope", message: "Legacy message." }, "fallback"), "Legacy message.");
  assert.equal(safeDotloopMessage({ errors: [{ detail: 42 }] }, "fallback"), "fallback");
  assert.equal(safeDotloopMessage(null, "fallback"), "fallback");
});

test("create against the stored profile enforces its template rule even without profileId", async () => {
  const redis = new MemoryRedis();
  // The account's default (stored) profile is 11, which requires a template.
  const login = scriptedFetch([
    { match: (u) => u.includes("/oauth/token"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { firstName: "Ada", lastName: "Agent", defaultProfileId: 11 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
  ]);
  await connectViaFlow({ redis, fetchImpl: login.fetchImpl });
  assert.equal((await loadConnection(redis, SECRET, "u_a")).profileId, 11);

  let loops = 0;
  const { fetchImpl, calls } = scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => /\/profile\/11\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [{ id: 77, name: "Listing pack", transactionType: "LISTING_FOR_SALE" }] }) },
    { match: (u) => u.includes("/loop-it"), respond: (u, opts) => {
      loops += 1;
      const body = JSON.parse(opts.body);
      assert.equal(u.includes("profile_id=11"), true);
      assert.equal(body.templateId, 77);
      return jsonRes(201, { data: { id: 56, name: body.name, loopUrl: "https://www.dotloop.com/m/loop?viewId=56" } });
    } },
  ]);
  const api = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });
  const base = {
    action: "create_loop",
    loopName: "456 Elm St",
    transactionType: "Purchase",
    address: "456 Elm St, Naperville IL 60540",
    offerPrice: "$300,000",
    clientName: "Maya Chen",
    clientEmail: "maya@example.com",
    clientRole: "BUYER",
  };

  // No profileId, no templateId: the stored profile's rule blocks the
  // create with the template message instead of a doomed call to Dotloop.
  const blocked = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base } }), blocked);
  assert.equal(blocked.body.ok, false);
  assert.equal(blocked.body.error, "Pick a loop template.");
  assert.equal(loops, 0);

  // No profileId, template chosen: the template goes out on the loop.
  const created = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base, templateId: 77 } }), created);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.loopId, 56);
  assert.equal(loops, 1);
  assert.equal(calls.some((c) => c.url.includes("..")), false);
});

test("create surfaces Dotloop's errors-array detail instead of the generic message", async () => {
  const redis = new MemoryRedis();
  await saveConnection(redis, SECRET, "u_a", {
    accessToken: "access-1", refreshToken: "refresh-1", expiresAt: NOW + 3600_000, label: "Ada Agent", profileId: 10,
  });
  const base = {
    action: "create_loop",
    loopName: "789 Pine St",
    transactionType: "Purchase",
    clientName: "Maya Chen",
    clientEmail: "maya@example.com",
    clientRole: "BUYER",
  };
  const realError = scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => u.includes("/loop-it"), respond: () => jsonRes(400, { errors: [{ status: 400, detail: "A loop with this name already exists in the profile." }] }) },
  ]);
  const api = createDotloopHandler({ env: envOn(), fetchImpl: realError.fetchImpl, now: () => NOW, redis });
  const shown = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base } }), shown);
  assert.equal(shown.body.ok, false);
  assert.equal(shown.body.error, "A loop with this name already exists in the profile.");

  // A detail naming a credential value is never shown; the fallback stays.
  const unsafe = scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => u.includes("/loop-it"), respond: () => jsonRes(400, { errors: [{ detail: "Bearer token rejected by the gateway." }] }) },
  ]);
  const api2 = createDotloopHandler({ env: envOn(), fetchImpl: unsafe.fetchImpl, now: () => NOW, redis });
  const hidden = mockRes();
  await api2(mockReq({ token: tokenFor("u_a"), body: { ...base } }), hidden);
  assert.equal(hidden.body.ok, false);
  assert.equal(hidden.body.error, "Dotloop didn't create the loop.");
});

test("create waits for a template pick whenever the profile has templates, and proceeds when it has none", async () => {
  const redis = new MemoryRedis();
  // Stored profile 10 does NOT require a template, but it HAS templates.
  const login = scriptedFetch([
    { match: (u) => u.includes("/oauth/token"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
  ]);
  await connectViaFlow({ redis, fetchImpl: login.fetchImpl });
  assert.equal((await loadConnection(redis, SECRET, "u_a")).profileId, 10);

  let loops = 0;
  const withTemplates = scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => /\/profile\/10\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [{ id: 1424, name: "Buyer offer", transactionType: "PURCHASE_OFFER" }] }) },
    { match: (u) => u.includes("/loop-it"), respond: (u, opts) => {
      loops += 1;
      const body = JSON.parse(opts.body);
      assert.equal(body.templateId, 1424);
      return jsonRes(201, { data: { id: 57, name: body.name, loopUrl: "https://www.dotloop.com/m/loop?viewId=57" } });
    } },
  ]);
  const api = createDotloopHandler({ env: envOn(), fetchImpl: withTemplates.fetchImpl, now: () => NOW, redis });
  const base = {
    action: "create_loop",
    loopName: "12 Birch Ln",
    transactionType: "Purchase",
    clientName: "Maya Chen",
    clientEmail: "maya@example.com",
    clientRole: "BUYER",
  };

  const blocked = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base } }), blocked);
  assert.equal(blocked.body.ok, false);
  assert.equal(blocked.body.error, "Pick a loop template.");
  assert.equal(loops, 0);

  const created = mockRes();
  await api(mockReq({ token: tokenFor("u_a"), body: { ...base, templateId: 1424 } }), created);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.loopId, 57);
  assert.equal(loops, 1);

  // A profile whose template list comes back empty: nothing to pick, so
  // the create proceeds without a template.
  const redis2 = new MemoryRedis();
  await saveConnection(redis2, SECRET, "u_a", {
    accessToken: "access-1", refreshToken: "refresh-1", expiresAt: NOW + 3600_000, label: "Ada Agent", profileId: 10,
  });
  let loops2 = 0;
  const noTemplates = scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => /\/profile\/10\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [] }) },
    { match: (u) => u.includes("/loop-it"), respond: (u, opts) => {
      loops2 += 1;
      const body = JSON.parse(opts.body);
      assert.equal(body.templateId, undefined);
      return jsonRes(201, { data: { id: 58, name: body.name, loopUrl: "https://www.dotloop.com/m/loop?viewId=58" } });
    } },
  ]);
  const api2 = createDotloopHandler({ env: envOn(), fetchImpl: noTemplates.fetchImpl, now: () => NOW, redis: redis2 });
  const plain = mockRes();
  await api2(mockReq({ token: tokenFor("u_a"), body: { ...base } }), plain);
  assert.equal(plain.body.ok, true);
  assert.equal(plain.body.loopId, 58);
  assert.equal(loops2, 1);
});

test("the offer screen shows every template unfiltered, never preselects, and opens the loop", () => {
  const src = fs.readFileSync(new URL("../v10-work.html", import.meta.url), "utf8");
  // No transaction-type filtering of the template list anywhere.
  assert.equal(src.includes("dotloopTemplatesFor"), false);
  // No "No template" escape hatch and no first-template preselect.
  assert.equal(src.includes("No template"), false);
  assert.match(src, /Pick a loop template/);
  assert.match(src, /<option value="">Pick a loop template<\/option>/);
  // After a create, the loop opens in Dotloop; a blocked popup falls
  // back to an Open in Dotloop button on the same link.
  assert.match(src, /window\.open\(r\.loopUrl, "_blank", "noopener"\)/);
  assert.match(src, /Open in Dotloop/);
  assert.match(src, /href=\{loopLink\}/);
  assert.match(src, /Your MLS agent id/);
  assert.match(src, /mlsAgentId: mlsAgentId\.trim\(\)/);
  assert.equal(src.includes("1016971"), false);
  assert.equal(src.includes("DOTLOOP_MLS_ID"), false);
});

test("a listing number is searched only with the agent's MLS id and the configured MLS id", async () => {
  const redis = new MemoryRedis();
  const login = scriptedFetch([
    { match: (u) => u.includes("/oauth/token"), respond: () => jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 43200 }) },
    { match: (u) => u.endsWith("/account"), respond: () => jsonRes(200, { data: { firstName: "Ada", lastName: "Agent", defaultProfileId: 10 } }) },
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
  ]);
  await connectViaFlow({ redis, fetchImpl: login.fetchImpl });
  const bodies = [];
  const details = [];
  const { fetchImpl } = scriptedFetch([
    { match: (u) => u.endsWith("/profile"), respond: () => jsonRes(200, { data: PROFILE_ROWS }) },
    { match: (u) => /\/profile\/10\/loop-template$/.test(u), respond: () => jsonRes(200, { data: [{ id: 1424, name: "IL -Rockford and Chicago Listing Forms", transactionType: "LISTING_FOR_SALE" }] }) },
    { match: (u) => u.includes("/loop-it"), respond: (u, opts) => {
      const body = JSON.parse(opts.body);
      bodies.push(body);
      return jsonRes(201, { data: { id: 90 + bodies.length, name: body.name, loopUrl: "https://www.dotloop.com/m/loop?viewId=" + (90 + bodies.length) } });
    } },
    { match: (u) => u.includes("/detail"), respond: (u, opts) => {
      details.push(JSON.parse(opts.body));
      return jsonRes(200, {});
    } },
  ]);
  const base = {
    action: "create_loop",
    loopName: "CloseAssist test loop - do not use",
    transactionType: "Listing",
    address: "330 Lake Avenue, Woodstock IL 60098",
    mls: "12810002",
    profileId: 10,
    templateId: 1424,
  };

  // No agent id and no DOTLOOP_MLS_ID: the loop is still created, the
  // listing number is on the detail, and Loop-It is not asked to search.
  const held = createDotloopHandler({ env: envOn(), fetchImpl, now: () => NOW, redis });
  const plain = mockRes();
  await held(mockReq({ token: tokenFor("u_a"), body: { ...base, mlsId: "999", agentCode: "AGT-100", mlsVendorId: "999" } }), plain);
  assert.equal(plain.body.ok, true);
  assert.equal(plain.body.mlsLookup, false);
  assert.match(plain.body.mlsNote, /MLS agent id/);
  assert.equal(bodies[0].templateId, 1424);
  assert.equal(bodies[0].transactionType, "LISTING_FOR_SALE");
  assert.equal(bodies[0].mlsPropertyId, undefined);
  assert.equal(bodies[0].mlsAgentId, undefined);
  assert.equal(bodies[0].mlsId, undefined);
  assert.equal(bodies[0].agentCode, undefined);
  assert.equal(bodies[0].mlsVendorId, undefined);
  assert.equal(details[0]["Property Address"]["MLS Number"], "12810002");

  // The agent id is the one this agent sent. A client-supplied mlsId is
  // ignored until DOTLOOP_MLS_ID is set. "789" is the public guide's
  // example, used here only as that setting.
  const ready = createDotloopHandler({ env: envOn({ DOTLOOP_MLS_ID: "789" }), fetchImpl, now: () => NOW, redis });
  const searched = mockRes();
  await ready(mockReq({ token: tokenFor("u_a"), body: { ...base, mlsAgentId: "AGT-100", mlsId: "999" } }), searched);
  assert.equal(searched.body.ok, true);
  assert.equal(searched.body.mlsLookup, true);
  assert.equal(searched.body.mlsNote, undefined);
  assert.equal(bodies[1].mlsPropertyId, "12810002");
  assert.equal(bodies[1].mlsAgentId, "AGT-100");
  assert.equal(bodies[1].mlsId, "789");
  assert.equal(bodies[1].templateId, 1424);
  assert.equal(bodies[1].agentCode, undefined);
  assert.equal(bodies[1].mlsVendorId, undefined);
  assert.equal((await loadConnection(redis, SECRET, "u_a")).mlsAgentId, "AGT-100");

  // The next create reuses the stored agent id. It does not pick up
  // someone else's id, and it still refuses a browser-supplied vendor id.
  const again = mockRes();
  await ready(mockReq({ token: tokenFor("u_a"), body: { ...base, mlsId: "999" } }), again);
  assert.equal(again.body.ok, true);
  assert.equal(again.body.mlsLookup, true);
  assert.equal(bodies[2].mlsAgentId, "AGT-100");
  assert.equal(bodies[2].mlsId, "789");

  const opt = mockRes();
  await ready(mockReq({ token: tokenFor("u_a"), body: { action: "options" } }), opt);
  assert.equal(opt.body.mlsAgentId, "AGT-100");
  assert.equal(opt.body.mlsLookupConfigured, true);
  const other = mockRes();
  await ready(mockReq({ token: tokenFor("u_b"), body: { action: "options" } }), other);
  assert.equal(other.body.mlsAgentId, "");
  assert.equal(other.body.connected, false);
});
