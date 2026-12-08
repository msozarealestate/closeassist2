// Listing alerts (saved searches) for the public IDX page. All data made up.
// No network, no real email (dry-run sender or a mocked fetch), no AI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createIdxHandler } from "../api/idx.js";
import { createIdxAlertsHandler } from "../api/idx-alerts.js";
import { createCrmHandler } from "../api/crm.js";
import { applyRecords } from "../lib/mls-grid.js";
import { clearDisplayCache } from "../lib/idx-public.js";
import { IDX_AGENTS } from "../lib/idx-agents.js";
import {
  computeEvents, cleanFilters, describeFilters, searchUrl, canonicalBase, unsubToken, verifyUnsub, isQuiet, digestDue,
  emailStatus, recordSearchSignup, listSearchesFor, saveSearch, runAlerts, renderAlertEmail, ssKey, favKey, alertsEnabled, STATE_KEY,
} from "../lib/idx-alerts.js";
import { createEmailSender, emailMode, maskEmail, OUTBOX_KEY } from "../lib/email-send.js";
import { upsertPerson, getPersonUnchecked, getActivity } from "../lib/crm-store.js";
import { PresentRedis, presentDeps, tokenFor, addAgent, SECRET } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";

const NOW = Date.parse("2026-12-06T15:00:00Z");   // 9:00 a.m. Chicago
const HOUR = 3600000;
const AGENTS = { "miguel-soza": { ...IDX_AGENTS["miguel-soza"], postalAddress: "123 Example Rd, Exampleton, IL 60098" } };
const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 300000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1800, YearBuilt: 1999,
  UnparsedAddress: `${k} Sample St, Exampleton, IL 60098`, City: "Exampleton", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: "2026-12-01T00:00:00.000Z", MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"],
  ListOfficeName: "Sample Office Realty", PublicRemarks: "Sample remarks.", OriginalListPrice: 111111, ClosePrice: 987654,
  ...over,
});
async function seeded(records, stamp = NOW - HOUR) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: stamp }));
  return redis;
}
async function resync(redis, records, stamp) {
  clearDisplayCache();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: stamp }));
}
function fakeSender(mode = "dry_run") {
  const sent = [];
  return { sent, mode, async send(m) { sent.push(m); return { ok: true, mode: m.forceDryRun ? "dry_run" : mode }; } };
}
const run = (redis, sender, nowMs, extra = {}) => runAlerts({ redis, env: { APP_SECRET: SECRET, ...extra.env }, zips: ["60098"], nowMs, sender, agents: AGENTS, ...extra });
async function client(redis, { filters = { where: "exampleton", max: 400000 }, optIn = true, email = "buyer@example.com" } = {}) {
  const r = await recordSearchSignup(redis, { agent: AGENTS["miguel-soza"], body: { name: "Pat Buyer", email, filters, emailOptIn: optIn }, nowMs: NOW - 2 * HOUR, today: "2026-12-06" });
  return r;
}
function idxDeps(redis, env = { IDX_PUBLIC_ENABLED: "1", IDX_ALERTS_ENABLED: "1" }) {
  return presentDeps({ redis, env, now: NOW, mls: { ok: true, token: "t", zips: ["60098"] } });
}
async function hit(handler, { method = "GET", query = {}, body, headers = {} } = {}) {
  const res = mockRes();
  res.send = (b) => { res.body = b; return res; };
  await handler(mockReq({ method, token: null, client: null, query, body, headers: { "x-forwarded-for": "203.0.113.7", ...headers } }), res);
  return res;
}

// ---------------------------------------------------------------- flags
test("flag off by default: no signup, no cron work, no signup box on the page", async () => {
  assert.equal(alertsEnabled({}), false);
  assert.equal(alertsEnabled({ IDX_ALERTS_ENABLED: "1" }), true);
  const redis = await seeded([rec("1")]);
  const { deps } = idxDeps(redis, { IDX_PUBLIC_ENABLED: "1" });
  const h = createIdxHandler(deps);
  const page = await hit(h, { query: { view: "page", agent: "miguel-soza" } });
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes('"alerts":{'), "no alerts boot when off");
  const r = await hit(h, { method: "POST", body: { action: "save_search", agent: "miguel-soza", email: "a@example.com", emailOptIn: true, filters: {} } });
  assert.equal(r.statusCode, 404);
  assert.equal(await redis.get("crm:people:all"), null);
  const cron = createIdxAlertsHandler({ ...deps, env: { APP_SECRET: SECRET, CRON_SECRET: "cs" } });
  const c = await hit(cron, { headers: { authorization: "Bearer cs" } });
  assert.deepEqual(c.body, { skipped: "alerts_off" });
});

test("page shows the 'Email me new matches' signup with unchecked opt-in and SMS boxes when on", async () => {
  const redis = await seeded([rec("1")]);
  const h = createIdxHandler(idxDeps(redis).deps);
  const page = await hit(h, { query: { view: "page", agent: "miguel-soza" } });
  assert.ok(page.body.includes("Email me new matches"));
  assert.ok(page.body.includes('"optInText"'));
  assert.ok(!/name="emailOptIn" checked|name="smsConsent" checked/.test(page.body));
});

// ---------------------------------------------------------------- cron auth
test("cron: CRON_SECRET bearer like /api/mls-sync; everyone else needs the owner session", async () => {
  const redis = await seeded([rec("1")]);
  const { deps } = idxDeps(redis);
  const h = createIdxAlertsHandler({ ...deps, env: { APP_SECRET: SECRET, CRON_SECRET: "cs", IDX_ALERTS_ENABLED: "1", MLSGRID_SYNC_ZIPS: "60098" }, makeEmailSender: () => fakeSender(), agents: AGENTS });
  assert.equal((await hit(h)).statusCode, 405);
  assert.equal((await hit(h, { headers: { authorization: "Bearer nope" } })).statusCode, 405);
  const ok = await hit(h, { headers: { authorization: "Bearer cs" } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.seeded, true);
  const agentRes = mockRes();
  await addAgent(redis, "u_a1");
  await h(mockReq({ method: "POST", token: tokenFor("u_a1"), body: { action: "status" } }), agentRes);
  assert.equal(agentRes.statusCode, 403);
  const own = mockRes();
  await h(mockReq({ method: "POST", token: tokenFor("owner"), body: { action: "status" } }), own);
  assert.equal(own.statusCode, 200);
  assert.equal(own.body.email.mode, "dry_run");
  const vj = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url)));
  assert.ok(vj.crons.some((c) => c.path === "/api/idx-alerts"), "own cron entry");
  assert.ok(vj.functions["api/idx-alerts.js"].maxDuration <= 300, "own function budget");
  const src = fs.readFileSync(new URL("../api/idx-alerts.js", import.meta.url), "utf8");
  assert.ok(!/MLSGRID_TOKEN|makeMlsClient|syncRun/.test(src), "never touches the MLS Grid token or API");
});

// ---------------------------------------------------------------- signup
test("public signup creates/merges a CRM person with explicit email opt-in; SMS consent stored only", async () => {
  const redis = await seeded([rec("1")]);
  const h = createIdxHandler(idxDeps(redis).deps);
  const no = await hit(h, { method: "POST", body: { action: "save_search", agent: "miguel-soza", email: "a@example.com", filters: {} } });
  assert.equal(no.statusCode, 400);
  assert.equal(no.body.code, "no_opt_in");
  const r = await hit(h, { method: "POST", body: { action: "save_search", agent: "miguel-soza", name: "Ann Lee", email: "Ann@Example.com", phone: "8155550100", emailOptIn: true, smsConsent: true, filters: { where: "60098", max: "400000", beds: "3", sort: "price_asc" } } });
  assert.equal(r.statusCode, 200);
  const [pid] = await redis.smembers("crm:people:all");
  const p = await getPersonUnchecked(redis, pid);
  assert.equal(p.source, "Website IDX");
  assert.ok(p.tags.includes("Saved search"));
  assert.ok(!p.tags.includes("No contact consent"));
  assert.ok(p.idxAlerts.emailOptIn.at && p.idxAlerts.smsConsent.at);
  assert.equal(emailStatus(p).ok, true);
  const [ss] = await listSearchesFor(redis, pid);
  assert.deepEqual(ss.filters, { where: "60098", min: null, max: 400000, beds: 3, baths: 0, type: "", status: "all" });
  assert.equal(ss.frequency, "daily");
  assert.deepEqual(ss.channels, { email: true, sms: false });
  // same person, same search again -> merged, not duplicated
  await hit(h, { method: "POST", body: { action: "save_search", agent: "miguel-soza", email: "ann@example.com", emailOptIn: true, filters: { where: "60098", max: "400000", beds: "3" } } });
  assert.equal((await redis.smembers("crm:people:all")).length, 1);
  assert.equal((await listSearchesFor(redis, pid)).length, 1);
});

// ---------------------------------------------------------------- events
test("computeEvents: new, new price, status change, left, back on market", () => {
  const c = (over) => ({ source: "mls", listingId: "MRD1", rawStatus: "Active", listPrice: 300000, officeName: "O", city: "X", canUse: ["IDX"], ...over });
  const prevSnaps = new Map([["1", { p: 300000, s: "active", o: "O", c: "X", id: "MRD1" }], ["2", { p: 1, s: "active", o: "O", c: "X", id: "MRD2" }], ["3", { p: 5, s: "active", o: "O", c: "X", id: "MRD3", g: 1 }]]);
  const out = computeEvents({ prevIndex: new Set(["1", "2"]), prevSnaps, day: "2026-12-06", current: [
    { key: "1", c: c({ listPrice: 289000, rawStatus: "ComingSoon" }) }, { key: "3", c: c({ listingId: "MRD3" }) }, { key: "4", c: c({ listingId: "MRD4" }) },
  ] });
  const kinds = out.events.map((e) => `${e.kind}:${e.id}`).sort();
  assert.deepEqual(kinds, ["back_on_market:MRD3", "left:MRD2", "new:MRD4", "new_price:MRD1", "status:MRD1"]);
});

test("first run only snapshots (no flood of 'new'); then a daily digest goes out once, deduped", async () => {
  const redis = await seeded([rec("1"), rec("2", { ListPrice: 900000 })]);
  const { person } = await client(redis);
  const s = fakeSender();
  let out = await run(redis, s, NOW);
  assert.equal(out.seeded, true);
  assert.equal(s.sent.length, 0);
  // next sync: one new matching home, one new non-matching home
  await resync(redis, [rec("3", { ListPrice: 350000 }), rec("4", { City: "Elsewhere", UnparsedAddress: "4 Far Rd, Elsewhere, IL 60098" })], NOW);
  out = await run(redis, s, NOW + 10 * 60000);
  assert.equal(s.sent.length, 1);
  const m = s.sent[0];
  assert.equal(m.to, "buyer@example.com");
  assert.match(m.subject, /1 home for your search/);
  assert.ok(m.html.includes("MLS #MRD3") && m.html.includes("Listed by Sample Office Realty"));
  assert.ok(!m.html.includes("MRD4"));
  assert.ok(m.html.includes("Based on information submitted to the MLS GRID as of"));
  assert.ok(m.html.includes("Properties displayed may be listed or sold by various participants in the MLS."));
  assert.ok(m.html.includes("https://withsoza.com/homes/miguel-soza/MRD3"));
  assert.ok(m.html.includes("https://withsoza.com/api/idx?unsub="));
  assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  for (const bad of ["987,654", "987654", "111,111", "Sample remarks"]) assert.ok(!m.html.includes(bad), bad);
  const acts = await getActivity(redis, person.id);
  assert.ok(acts.some((a) => a.type === "alert" && /MLS #MRD3/.test(a.text)));
  // later the same day: nothing new, nothing resent
  out = await run(redis, s, NOW + 2 * HOUR);
  assert.equal(s.sent.length, 1);
  // next day the same event can't be resent either (dedupe key)
  await redis.lpush(`idx:q:${(await listSearchesFor(redis, person.id))[0].id}`, JSON.stringify({ kind: "new", id: "MRD3", fp: "1" }));
  await run(redis, s, NOW + 24 * HOUR);
  assert.equal(s.sent.length, 1);
  assert.ok([...redis.ttl.entries()].some(([k, v]) => k.startsWith(`idx:sent:${person.id}:MRD3:new:`) && v === 30 * 86400));
});

test("price change says 'New price' with the current price only; never the old price", async () => {
  const redis = await seeded([rec("1", { ListPrice: 360000 })]);
  await client(redis);
  const s = fakeSender();
  await run(redis, s, NOW);
  await resync(redis, [rec("1", { ListPrice: 349900 })], NOW);
  await run(redis, s, NOW + 60000);
  assert.equal(s.sent.length, 1);
  const { html, text } = s.sent[0];
  assert.ok(html.includes("New price: $349,900"));
  assert.ok(!html.includes("360,000") && !text.includes("360,000"));
  assert.ok(!/\bwas\b|reduced|price drop/i.test(text));
});

test("left IDX -> only 'No longer listed on our site' (no status, no close price), only to people who got it", async () => {
  const redis = await seeded([rec("1")]);
  const { person } = await client(redis);
  const other = await client(redis, { email: "other@example.com", filters: { where: "exampleton" } });
  const s = fakeSender();
  await run(redis, s, NOW);
  await resync(redis, [rec("2")], NOW);
  await run(redis, s, NOW + 60000);           // both get MRD2 as new
  assert.equal(s.sent.length, 2);
  await redis.sadd(`idx:alerted:${person.id}`, "MRD1");   // only Pat had seen MRD1
  await resync(redis, [rec("1", { StandardStatus: "Closed", ClosePrice: 410000 })], NOW + 24 * HOUR);
  await run(redis, s, NOW + 24 * HOUR + 60000);
  const leftMails = s.sent.slice(2);
  assert.equal(leftMails.length, 1);
  assert.equal(leftMails[0].to, "buyer@example.com");
  assert.ok(leftMails[0].html.includes("No longer listed on our site"));
  assert.ok(leftMails[0].html.includes("MLS #MRD1") && leftMails[0].html.includes("Sample Office Realty"));
  for (const bad of ["410,000", "Closed", "Sold", "Expired", "Withdrawn"]) assert.ok(!leftMails[0].html.includes(bad), bad);
  assert.ok(other.person.id);
});

test("hidden street stays hidden; quiet hours 9 p.m.–8 a.m. Chicago hold the digest", async () => {
  assert.equal(isQuiet(Date.parse("2026-12-07T03:30:00Z")), true);   // 9:30 p.m. CT
  assert.equal(isQuiet(Date.parse("2026-12-07T13:59:00Z")), true);   // 7:59 a.m. CT
  assert.equal(isQuiet(Date.parse("2026-12-07T14:00:00Z")), false);  // 8:00 a.m. CT
  const night = Date.parse("2026-12-07T04:00:00Z");
  const redis = await seeded([rec("1")], night - HOUR);
  await client(redis);
  const s = fakeSender();
  await run(redis, s, night - 30 * 60000);
  await resync(redis, [rec("5", { InternetAddressDisplayYN: false })], night);
  await run(redis, s, night + 60000);
  assert.equal(s.sent.length, 0, "queued, not sent, during quiet hours");
  await run(redis, s, Date.parse("2026-12-07T14:05:00Z"));
  assert.equal(s.sent.length, 1);
  assert.ok(!s.sent[0].html.includes("5 Sample St"));
  assert.ok(s.sent[0].html.includes("address not shown"));
});

test("no email without opt-in; 'No contact consent' and unsubscribe both stop sends", async () => {
  const redis = await seeded([rec("1")]);
  const r = await upsertPerson(redis, { account: "owner", input: { first: "Agent", last: "Made", emails: ["made@example.com"] }, by: "owner", nowMs: NOW });
  await saveSearch(redis, { personId: r.person.id, input: { filters: { where: "exampleton" } }, by: "owner", nowMs: NOW });
  const { person } = await client(redis);
  const s = fakeSender();
  await run(redis, s, NOW);
  // client tagged No contact consent by the agent
  const p = await getPersonUnchecked(redis, person.id);
  p.tags.push("No contact consent");
  await redis.set(`crm:p:${p.id}`, JSON.stringify(p));
  await resync(redis, [rec("2")], NOW);
  await run(redis, s, NOW + 60000);
  assert.equal(s.sent.length, 0);
  assert.equal(emailStatus(p).reason, "no_contact_consent");
  assert.equal(emailStatus(r.person).reason, "not_opted_in");
});

test("one-click unsubscribe: tokenized, GET confirms, POST unsubscribes, works with every flag off", async () => {
  const redis = await seeded([rec("1")]);
  const { person } = await client(redis);
  const tok = unsubToken(SECRET, person.id);
  assert.equal(verifyUnsub(SECRET, tok), person.id);
  assert.equal(verifyUnsub(SECRET, tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A")), null);
  assert.equal(verifyUnsub("other-secret", tok), null);
  const h = createIdxHandler(idxDeps(redis, {}).deps);   // IDX + alerts both off
  const bad = await hit(h, { query: { unsub: "nope" } });
  assert.equal(bad.statusCode, 400);
  const ask = await hit(h, { query: { unsub: tok } });
  assert.equal(ask.statusCode, 200);
  assert.ok(ask.body.includes("<form method=\"post\""));
  assert.equal(emailStatus(await getPersonUnchecked(redis, person.id)).ok, true, "GET alone doesn't unsubscribe (link scanners)");
  const done = await hit(h, { method: "POST", query: { unsub: tok }, body: "List-Unsubscribe=One-Click" });
  assert.equal(done.statusCode, 200);
  assert.equal(emailStatus(await getPersonUnchecked(redis, person.id)).reason, "unsubscribed");
  const s = fakeSender();
  await run(redis, s, NOW);
  await resync(redis, [rec("2")], NOW);
  await run(redis, s, NOW + 60000);
  assert.equal(s.sent.length, 0);
});

test("instant email only for favorites (opt-in per client), never for plain matches", async () => {
  const redis = await seeded([rec("1"), rec("2")]);
  const { person } = await client(redis, { filters: { where: "nowhere-city" } });
  const p = await getPersonUnchecked(redis, person.id);
  p.idxAlerts.instantFavorites = true;
  await redis.set(`crm:p:${p.id}`, JSON.stringify(p));
  await redis.sadd(favKey(p.id), "MRD1");
  const s = fakeSender();
  await run(redis, s, NOW);
  await resync(redis, [rec("1", { ListPrice: 295000 }), rec("2", { ListPrice: 250000 })], NOW);
  await run(redis, s, NOW + 60000);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].tag, "idx_instant");
  assert.ok(s.sent[0].html.includes("MRD1") && !s.sent[0].html.includes("MRD2"));
});

test("weekly digests wait for Monday; paused searches never send", () => {
  const sun = NOW, mon = NOW + 24 * HOUR;
  assert.equal(digestDue({ frequency: "weekly" }, sun), false);
  assert.equal(digestDue({ frequency: "weekly" }, mon), true);
  assert.equal(digestDue({ frequency: "paused" }, mon), false);
  assert.equal(digestDue({ frequency: "daily", lastDigestDay: "2026-12-06" }, sun), false);
});

test("digest caps at 10 homes with a 'see more' link", async () => {
  const redis = await seeded([rec("1")]);
  await client(redis, { filters: { where: "exampleton" } });
  const s = fakeSender();
  await run(redis, s, NOW);
  await resync(redis, Array.from({ length: 13 }, (_, i) => rec(String(100 + i))), NOW);
  await run(redis, s, NOW + 60000);
  assert.equal(s.sent.length, 1);
  assert.equal((s.sent[0].html.match(/See this home/g) || []).length, 10);
  assert.ok(s.sent[0].html.includes("See 3 more on the site"));
});

// ---------------------------------------------------------------- email adapter
test("email adapter: dry-run unless Resend is configured; never logs full addresses", async () => {
  assert.equal(emailMode({}).mode, "dry_run");
  assert.equal(emailMode({ RESEND_API_KEY: "k" }).mode, "dry_run", "needs a from address too");
  assert.equal(emailMode({ SES_REGION: "us-east-1", SES_ACCESS_KEY_ID: "a", SES_SECRET_ACCESS_KEY: "b", ALERTS_FROM_EMAIL: "x@y.co" }).mode, "dry_run");
  assert.equal(emailMode({ RESEND_API_KEY: "k", ALERTS_FROM_EMAIL: "Alerts <alerts@example.com>" }).mode, "resend");
  assert.equal(maskEmail("buyer@example.com"), "b***@example.com");
  let calls = 0; const logs = [];
  const redis = new PresentRedis();
  const dry = createEmailSender({ env: {}, fetchImpl: () => { calls++; }, redis, log: (...a) => logs.push(a.join(" ")) });
  const r = await dry.send({ to: "buyer@example.com", subject: "Hi", html: "<p>x</p>" });
  assert.equal(r.mode, "dry_run");
  assert.equal(calls, 0);
  assert.ok(!logs.join(" ").includes("buyer@example.com"));
  assert.equal((await redis.lrange(OUTBOX_KEY, 0, 5)).length, 1);
  const seen = [];
  const live = createEmailSender({ env: { RESEND_API_KEY: "re_test", ALERTS_FROM_EMAIL: "Alerts <alerts@example.com>" }, fetchImpl: async (url, init) => { seen.push({ url, init }); return { ok: true, json: async () => ({ id: "em_1" }) }; } });
  const ok = await live.send({ to: "buyer@example.com", subject: "Hi", html: "<p>x</p>", headers: { "List-Unsubscribe": "<https://x>" } });
  assert.equal(ok.mode, "resend");
  assert.equal(seen[0].url, "https://api.resend.com/emails");
  assert.equal(seen[0].init.headers.Authorization, "Bearer re_test");
  assert.equal(JSON.parse(seen[0].init.body).headers["List-Unsubscribe"], "<https://x>");
  const forced = await live.send({ to: "buyer@example.com", subject: "Hi", html: "<p>x</p>", forceDryRun: true, dryRunReason: "no postal address" });
  assert.equal(forced.mode, "dry_run");
  assert.equal(seen.length, 1);
});

test("alerts stay dry-run while the agent's postal address is missing (CAN-SPAM)", async () => {
  assert.equal(IDX_AGENTS["miguel-soza"].postalAddress, "121 E Commercial St, Suite B, Wood Dale, IL 60191");
  assert.equal(IDX_AGENTS["miguel-soza"].phone, "(773) 954-4604");
  assert.equal(IDX_AGENTS["miguel-soza"].dmcaEmail, "msozarealestate@gmail.com");
  const redis = await seeded([rec("1")]);
  await client(redis);
  const s = fakeSender("resend");
  const noAddr = { "miguel-soza": { ...IDX_AGENTS["miguel-soza"], postalAddress: "" } };
  await runAlerts({ redis, env: { APP_SECRET: SECRET }, zips: ["60098"], nowMs: NOW, sender: s, agents: noAddr });
  await resync(redis, [rec("2")], NOW);
  await runAlerts({ redis, env: { APP_SECRET: SECRET }, zips: ["60098"], nowMs: NOW + 60000, sender: s, agents: noAddr });
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].forceDryRun, true);
  // with the address on file, the postal-address block no longer applies
  const s2 = fakeSender("resend");
  await redis.del("idx:alerts:state");
  await run(redis, s2, NOW);
  await resync(redis, [rec("3")], NOW);
  await run(redis, s2, NOW + 60000);
});

// ---------------------------------------------------------------- config + rendering
test("canonical base URL defaults to withsoza.com; saved-search URLs use the public filters", () => {
  assert.equal(canonicalBase({}), "https://withsoza.com");
  assert.equal(canonicalBase({ IDX_CANONICAL_BASE_URL: "https://example.com/" }), "https://example.com");
  assert.equal(canonicalBase({ IDX_CANONICAL_BASE_URL: "http://insecure.example" }), "https://withsoza.com");
  const f = cleanFilters({ where: "Woodstock", min: "200k", max: "400000", beds: "3", status: "all", sort: "price_asc", page: "4" });
  assert.equal(searchUrl("https://withsoza.com", "miguel-soza", f), "https://withsoza.com/homes/miguel-soza?where=woodstock&min=200000&max=400000&beds=3");
  assert.equal(describeFilters(f), "Woodstock · $200k–$400k · 3+ bd");
});

test("rendered email is fixed template text: no AI call anywhere in alerts", async () => {
  const redis = await seeded([rec("1")]);
  const { deps, calls } = idxDeps(redis);
  await client(redis);
  const s = fakeSender();
  await run(redis, s, NOW);
  await resync(redis, [rec("2")], NOW);
  await run(redis, s, NOW + 60000);
  assert.equal(calls.generate, 0);
  assert.ok(deps);
  for (const f of ["../lib/idx-alerts.js", "../lib/email-send.js", "../api/idx-alerts.js"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!/anthropic|openai|generate\(|embedding/i.test(src), f);
  }
  const e = renderAlertEmail({ agent: AGENTS["miguel-soza"], person: { first: "<b>x</b>" }, ss: { name: "A & B", filters: {} }, items: [], notice: { source: "s", basedOn: "b", variousParticipants: "v", personalUse: "p" }, base: "https://withsoza.com", unsub: "https://withsoza.com/api/idx?unsub=t" });
  assert.ok(!e.html.includes("<b>x</b>") && e.html.includes("A &amp; B"));
});

// ---------------------------------------------------------------- CRM
test("CRM: agent creates / edits / deletes a client's saved search; other agents can't; off -> 404", async () => {
  const redis = await seeded([rec("1")]);
  await addAgent(redis, "u_a1"); await addAgent(redis, "u_a2");
  const { person } = await client(redis);
  const call = async (env, account, body) => { const res = mockRes(); await createCrmHandler(presentDeps({ redis, env, now: NOW }).deps)(mockReq({ token: tokenFor(account), body }), res); return res; };
  const on = { IDX_ALERTS_ENABLED: "1" };
  assert.equal((await call({}, "owner", { action: "idxAlerts", id: person.id })).statusCode, 404);
  const boot = await call(on, "owner", { action: "bootstrap" });
  assert.equal(boot.body.idxAlerts, true);
  let r = await call(on, "owner", { action: "idxAlerts", id: person.id });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.alerts.status, "ok");
  assert.equal(r.body.alerts.searches.length, 1);
  r = await call(on, "owner", { action: "idxSearchSave", id: person.id, search: { filters: { where: "woodstock", max: 500000 }, frequency: "weekly" } });
  assert.equal(r.body.alerts.searches.length, 2);
  const created = r.body.alerts.searches.find((s) => s.filters.where === "woodstock");
  assert.equal(created.frequency, "weekly");
  assert.ok(created.url.startsWith("https://withsoza.com/homes/miguel-soza?where=woodstock"));
  r = await call(on, "owner", { action: "idxSearchSave", id: person.id, search: { id: created.id, frequency: "paused" } });
  assert.equal(r.body.alerts.searches.find((s) => s.id === created.id).frequency, "paused");
  assert.equal((await call(on, "u_a2", { action: "idxAlerts", id: person.id })).statusCode, 404);
  r = await call(on, "owner", { action: "idxSearchDelete", id: person.id, searchId: created.id });
  assert.equal(r.body.alerts.searches.length, 1);
  assert.equal(await redis.get(ssKey(created.id)), null);
  const html = fs.readFileSync(new URL("../public/crm.html", import.meta.url), "utf8");
  assert.ok(html.includes('id="homesCard"') && html.includes("idxSearchSave"));
});

test("cron run state is recorded for the owner status view", async () => {
  const redis = await seeded([rec("1")]);
  await run(redis, fakeSender(), NOW);
  const st = JSON.parse(await redis.get(STATE_KEY));
  assert.equal(st.seeded, true);
  assert.equal(st.lastStamp, NOW - HOUR);
});

test("cron covers ZIP-prefix areas (MLSGRID_SYNC_ZIP_PREFIXES) like the public page", async () => {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, [rec("1", { PostalCode: "60614", UnparsedAddress: "1 Sample St, Chicago, IL 60614", City: "Chicago" })], [], ["606"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - HOUR }));
  const { deps } = idxDeps(redis);
  const h = createIdxAlertsHandler({ ...deps, env: { APP_SECRET: SECRET, CRON_SECRET: "cs", IDX_ALERTS_ENABLED: "1", MLSGRID_SYNC_ZIP_PREFIXES: "606" }, makeEmailSender: () => fakeSender(), agents: AGENTS });
  const ok = await hit(h, { headers: { authorization: "Bearer cs" } });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(JSON.parse(await redis.get("idx:prev:index")), ["1"]);
});

test("alert footer: brokerage postal address + 'Unsubscribe with one click'; no 'Reply STOP' (replies aren't received by us)", async () => {
  const redis = await seeded([rec("1")]);
  await client(redis);
  const s = fakeSender("resend");
  await run(redis, s, NOW, { agents: IDX_AGENTS });
  await resync(redis, [rec("2")], NOW);
  await run(redis, s, NOW + 60000, { agents: IDX_AGENTS });
  const { html, text } = s.sent[0];
  for (const body of [html, text]) {
    assert.ok(body.includes("121 E Commercial St, Suite B, Wood Dale, IL 60191"));
    assert.ok(body.includes("Unsubscribe with one click"));
    assert.ok(!/reply stop/i.test(body));
  }
  assert.ok(html.includes("https://withsoza.com/api/idx?unsub="));
  assert.equal(s.sent[0].forceDryRun, false);
});
