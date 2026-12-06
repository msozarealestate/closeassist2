import { test } from "node:test";
import assert from "node:assert/strict";
import { signShareToken, verifyShareToken, createShare, readShare, revokeShare } from "../lib/share-store.js";
import { sanitizeBranding, effectiveBranding, OrgError } from "../lib/org-store.js";
import { createCmaHandler } from "../api/cma.js";
import { createShareHandler } from "../api/present-share.js";
import { createOrgHandler } from "../api/org.js";
import { createMlsSyncHandler } from "../api/mls-sync.js";
import { SAMPLE_COMPS, SAMPLE_SUBJECT } from "../lib/mls-sample.js";
import { PresentRedis, presentDeps, tokenFor, addAgent, call, SECRET } from "./present-helpers.js";
import { API_BASE } from "../lib/mls-grid.js";

const NOW = 1_796_400_000_000;
const pres = { kind: "seller", title: "Pricing plan", sections: [{ title: "A", body: "b" }] };

// ---- share tokens ----
test("share token: valid, tampered, wrong secret, expired, malformed", () => {
  const exp = Math.floor(NOW / 1000) + 3600;
  const tok = signShareToken(SECRET, "abcdefghijklmnop1234", exp);
  assert.deepEqual(verifyShareToken(SECRET, tok, NOW), { ok: true, id: "abcdefghijklmnop1234", exp });
  const [id, e, sig] = tok.split(".");
  assert.equal(verifyShareToken(SECRET, `${id}.${exp + 999999}.${sig}`, NOW).reason, "bad_signature");
  assert.equal(verifyShareToken(SECRET, `zzzzzzzzzzzzzzzzzzzz.${e}.${sig}`, NOW).reason, "bad_signature");
  assert.equal(verifyShareToken("other", tok, NOW).reason, "bad_signature");
  assert.equal(verifyShareToken(SECRET, tok, (exp + 1) * 1000).reason, "expired");
  assert.equal(verifyShareToken(SECRET, "nope", NOW).reason, "bad_token");
  assert.equal(verifyShareToken(SECRET, undefined, NOW).reason, "bad_token");
});

test("share token can't be swapped with an app login token", () => {
  assert.equal(verifyShareToken(SECRET, tokenFor("owner"), NOW).ok, false);
});

test("createShare stores with TTL (capped at 90 days) and revoke is creator-only", async () => {
  const r = new PresentRedis();
  const out = await createShare(r, { secret: SECRET, account: "u_a", presentation: pres, days: 500, nowMs: NOW });
  assert.equal(r.ttl.get(`pres:share:${out.id}`), 90 * 86400);
  assert.equal(out.exp, Math.floor(NOW / 1000) + 90 * 86400);
  assert.equal((await readShare(r, out.id)).presentation.title, "Pricing plan");
  assert.equal((await revokeShare(r, { id: out.id, account: "u_b" })).reason, "not_yours");
  assert.equal((await revokeShare(r, { id: out.id, account: "u_a" })).ok, true);
  assert.equal(await readShare(r, out.id), null);
});

// ---- auth gating ----
test("cma: missing token 401, wrong client 403", async () => {
  const h = createCmaHandler(presentDeps().deps);
  assert.equal((await call(h, { token: null, body: { action: "config" } })).statusCode, 401);
  assert.equal((await call(h, { client: "other", body: { action: "config" } })).statusCode, 403);
});

test("cma compute works for owner, guest, and active agent; pending agent is blocked", async () => {
  const { deps, redis } = presentDeps();
  await addAgent(redis, "u_ok", "active");
  await addAgent(redis, "u_wait", "pending");
  const h = createCmaHandler(deps);
  const body = { action: "compute", subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS };
  for (const acct of ["owner", "guest", "u_ok"]) {
    const res = await call(h, { token: tokenFor(acct), body });
    assert.equal(res.statusCode, 200, acct);
    assert.ok(res.body.result.range.mid > 0);
  }
  const res = await call(h, { token: tokenFor("u_wait"), body });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "account_not_active");
});

test("agent accounts fail closed when storage is missing", async () => {
  const h = createCmaHandler(presentDeps({ storageOk: false }).deps);
  const res = await call(h, { token: tokenFor("u_ok"), body: { action: "compute", subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS } });
  assert.equal(res.statusCode, 503);
});

test("cma: bad comps return 400 with a clear message", async () => {
  const h = createCmaHandler(presentDeps().deps);
  const res = await call(h, { body: { action: "compute", subject: { sqft: 1000 }, comps: [] } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "no_comps");
});

test("cma: sample action returns labeled sample data; config reports MRED not connected", async () => {
  const h = createCmaHandler(presentDeps().deps);
  const s = await call(h, { body: { action: "sample" } });
  assert.equal(s.body.label.en, "SAMPLE DATA – not real listings");
  assert.ok(s.body.comps.every((c) => c.source === "sample"));
  const c = await call(h, { body: { action: "config" } });
  assert.equal(c.body.mls.connected, false);
});

test("cma: MLS lookup/search without MLSGRID_TOKEN -> 503; guests blocked", async () => {
  const h = createCmaHandler(presentDeps().deps);
  assert.equal((await call(h, { body: { action: "search", zip: "60098" } })).body.code, "mls_not_configured");
  assert.equal((await call(h, { body: { action: "lookup", listingId: "12345678" } })).statusCode, 503);
  assert.equal((await call(h, { token: tokenFor("guest"), body: { action: "search", zip: "60098" } })).body.code, "guest_not_allowed");
});

test("cma: MLS lookup with a token uses the injected client", async () => {
  const mlsClient = { lookupListing: async (id) => (id === "12345678" ? { address: "1 Real St", sqft: 1500 } : null) };
  const h = createCmaHandler(presentDeps({ mls: { ok: true, token: "t", zips: ["60098"] }, mlsClient }).deps);
  const ok = await call(h, { body: { action: "lookup", listingId: "12345678" } });
  assert.equal(ok.body.subject.address, "1 Real St");
  assert.equal((await call(h, { body: { action: "lookup", listingId: "99999999" } })).statusCode, 404);
  assert.equal((await call(h, { body: { action: "lookup", listingId: "x';drop" } })).statusCode, 400);
});

test("narrative: guests blocked; stubbed AI used (no paid call); invented numbers replaced", async () => {
  const body = { action: "narrative", subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS };
  const a = presentDeps();
  const h = createCmaHandler(a.deps);
  assert.equal((await call(h, { token: tokenFor("guest"), body })).statusCode, 403);
  assert.equal(a.calls.generate, 0);
  const ok = await call(h, { body });
  assert.equal(ok.body.source, "ai");
  assert.equal(a.calls.generate, 1);
  assert.match(ok.body.disclaimer.en, /not an appraisal/);
  const b = presentDeps({ generate: async () => "Prices jumped 22% to $512,345." });
  const bad = await call(createCmaHandler(b.deps), { body });
  assert.equal(bad.body.source, "template");
  assert.equal(bad.body.reason, "unsupported_numbers");
});

test("narrative: no AI key -> template, never calls the model", async () => {
  const a = presentDeps({ aiKey: false });
  const res = await call(createCmaHandler(a.deps), { body: { action: "narrative", subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS, lang: "es" } });
  assert.equal(res.body.source, "template");
  assert.match(res.body.text, /rango sugerido/);
  assert.equal(a.calls.generate, 0);
});

test("narrative: per-agent daily cap falls back to template; owner is exempt", async () => {
  const a = presentDeps({ cap: 1 });
  await addAgent(a.redis, "u_ok");
  const h = createCmaHandler(a.deps);
  const body = { action: "narrative", subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS };
  assert.equal((await call(h, { token: tokenFor("u_ok"), body })).body.source, "ai");
  const second = await call(h, { token: tokenFor("u_ok"), body });
  assert.equal(second.body.reason, "daily_cap");
  assert.equal(a.calls.generate, 1);
  assert.equal((await call(h, { body })).body.source, "ai");
  assert.equal((await call(h, { body })).body.source, "ai");
});

// ---- share API ----
test("share API: create (member), public read-only GET, revoke; guests can't create", async () => {
  const { deps, redis } = presentDeps();
  await addAgent(redis, "u_ok");
  const h = createShareHandler(deps);
  assert.equal((await call(h, { token: tokenFor("guest"), body: { action: "create", presentation: pres } })).statusCode, 403);
  const made = await call(h, { token: tokenFor("u_ok"), body: { action: "create", presentation: pres, days: 7 } });
  assert.equal(made.statusCode, 200);
  assert.match(made.body.path, /^\/present\.html\?view=/);
  const got = await call(h, { method: "GET", token: null, client: null, query: { t: made.body.token } });
  assert.equal(got.statusCode, 200);
  assert.equal(got.body.presentation.title, "Pricing plan");
  assert.equal((await call(h, { token: tokenFor("owner"), body: { action: "list" } })).body.shares.length, 0);
  assert.equal((await call(h, { token: tokenFor("u_ok"), body: { action: "list" } })).body.shares.length, 1);
  assert.equal((await call(h, { token: tokenFor("u_ok"), body: { action: "revoke", id: made.body.id } })).statusCode, 200);
  assert.equal((await call(h, { method: "GET", token: null, client: null, query: { t: made.body.token } })).statusCode, 404);
});

test("share API: forged or expired link is refused; oversized or bad presentation rejected", async () => {
  const { deps } = presentDeps();
  const h = createShareHandler(deps);
  assert.equal((await call(h, { method: "GET", query: { t: "a.b.c" } })).statusCode, 404);
  const expired = signShareToken(SECRET, "abcdefghijklmnop1234", Math.floor(NOW / 1000) - 10);
  assert.equal((await call(h, { method: "GET", query: { t: expired } })).statusCode, 410);
  assert.equal((await call(h, { body: { action: "create", presentation: { kind: "nope" } } })).statusCode, 400);
  const big = { ...pres, blob: "x".repeat(500 * 1024) };
  assert.equal((await call(h, { body: { action: "create", presentation: big } })).statusCode, 413);
});

// ---- brokerage branding ----
test("org: anyone signed in can read; only the owner can set", async () => {
  const { deps, redis } = presentDeps();
  await addAgent(redis, "u_ok");
  const h = createOrgHandler(deps);
  const denied = await call(h, { token: tokenFor("u_ok"), body: { action: "set", branding: { name: "X" } } });
  assert.equal(denied.statusCode, 403);
  const set = await call(h, { body: { action: "set", branding: { name: "Lakeside Realty", primary: "#123456", accent: "#ABCDEF" } } });
  assert.equal(set.body.branding.accent, "#abcdef");
  const got = await call(h, { token: tokenFor("u_ok"), body: { action: "get" } });
  assert.equal(got.body.branding.name, "Lakeside Realty");
  assert.equal(got.body.canEdit, false);
  assert.equal((await call(h, { body: { action: "set", branding: { primary: "red" } } })).body.code, "bad_color");
});

test("branding: logo type/size checks; agent overrides respect allowAgentColors", () => {
  assert.throws(() => sanitizeBranding({ logo: "javascript:alert(1)" }), OrgError);
  assert.throws(() => sanitizeBranding({ logo: "data:image/png;base64," + "A".repeat(200 * 1024) }), (e) => e.code === "logo_too_large");
  const org = sanitizeBranding({ name: "Lakeside Realty", accent: "#111111", allowAgentColors: false });
  const eff = effectiveBranding(org, { name: "Ana", brokerage: "Other", color: "#222222", phone: "555" });
  assert.equal(eff.brokerage, "Lakeside Realty");
  assert.equal(eff.accent, "#111111");
  assert.equal(eff.agentName, "Ana");
  const eff2 = effectiveBranding({ ...org, allowAgentColors: true }, { color: "#222222" });
  assert.equal(eff2.accent, "#222222");
  assert.equal(effectiveBranding({ name: "" }, { brokerage: "Solo Agent Co" }).brokerage, "Solo Agent Co");
});

// ---- MLS sync route ----
test("mls-sync: owner only; 503 without token; runs a bounded sync with a token", async () => {
  const off = createMlsSyncHandler(presentDeps().deps);
  assert.equal((await call(off, { token: tokenFor("guest"), body: {} })).statusCode, 403);
  assert.equal((await call(off, { body: {} })).body.code, "mls_not_configured");
  const client = { get: async () => ({ value: [{ ListingKey: "9", StandardStatus: "Closed", PropertyType: "Residential", ClosePrice: 1, PostalCode: "60098", ModificationTimestamp: "2026-11-01T00:00:00Z", MlgCanView: true }] }) };
  const on = createMlsSyncHandler(presentDeps({ mls: { ok: true, token: "t", zips: ["60098"] }, mlsClient: client }).deps);
  const res = await call(on, { body: { action: "run" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.kept, 1);
  assert.equal(res.body.phase, "replicate");
  assert.equal(res.body.through, "2026-11-01T00:00:00Z");
  assert.match(res.body.summary, /^dropped: zip 0, type 0, status 0, hidden 0; records in your ZIPs: 1/);
  assert.ok(API_BASE.startsWith("https://api.mlsgrid.com/v2"));
});

test("mls-sync cron: CRON_SECRET bearer (Vercel Cron GET) syncs without an app session; wrong secret does not", async () => {
  const client = { get: async () => ({ value: [{ ListingKey: "9", StandardStatus: "Closed", PropertyType: "Residential", ClosePrice: 1, PostalCode: "60098", ModificationTimestamp: "2026-11-01T00:00:00Z", MlgCanView: true }] }) };
  const { deps } = presentDeps({ mls: { ok: true, token: "t", zips: ["60098"] }, mlsClient: client, env: { CRON_SECRET: "s3cr3t-value" } });
  const h = createMlsSyncHandler(deps);
  const bearer = (v) => "Bearer " + v;
  const okRes = await call(h, { method: "GET", token: null, client: null, headers: { authorization: bearer("s3cr3t-value") } });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.kept, 1);
  const bad = await call(h, { method: "GET", token: null, client: null, headers: { authorization: bearer("wrong-value") } });
  assert.equal(bad.statusCode, 405);
  const noSecret = createMlsSyncHandler(presentDeps({ mls: { ok: true, token: "t", zips: ["60098"] }, mlsClient: client }).deps);
  const unset = await call(noSecret, { method: "GET", token: null, client: null, headers: { authorization: bearer("s3cr3t-value") } });
  assert.equal(unset.statusCode, 405);
});

