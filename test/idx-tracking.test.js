// Home-search & buyer activity tracking (lib/idx-tracking.js + wiring).
// All people/listings are fictional.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  recordTrackEvent, linkVisitorToContact, getAgentActivitySummary, getContactActivity,
  cleanTrackEvent, isBotUserAgent, visitorHash, trackRateLimited, TRACK_TTL,
  issueLinkToken, verifyLinkToken, linkVisitorByToken,
} from "../lib/idx-tracking.js";
import { createIdxHandler } from "../api/idx.js";
import { createCrmHandler } from "../api/crm.js";
import { presentDeps, tokenFor, addAgent, call, mockReq, mockRes, PresentRedis, SECRET } from "./present-helpers.js";
import { createSession } from "../lib/idx-portal.js";
import { renderAlertEmail } from "../lib/idx-alerts.js";

const NOW = 1_796_400_000_000;
const DAY = 86400000;
const SLUG = "miguel-soza";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15";
const V1 = "visitor-0000000000000001";
const V2 = "visitor-0000000000000002";
const search = (over = {}) => ({ visitorId: V1, event: "search", where: "Woodstock", minPrice: 200000, maxPrice: 350000, beds: 3, resultCount: 12, utmSource: "facebook", referrerHost: "www.facebook.com", ...over });
const view = (over = {}) => ({ visitorId: V1, event: "listing_view", listingId: "12999999", address: "1 Sample St, Woodstock", city: "Woodstock", price: 305000, office: "Sample Realty", ...over });

test("tracking: records search + listing_view, summary aggregates", async () => {
  const redis = new PresentRedis();
  assert.equal((await recordTrackEvent(redis, { agentSlug: SLUG, body: search(), userAgent: UA, nowMs: NOW })).recorded, true);
  await recordTrackEvent(redis, { agentSlug: SLUG, body: search({ where: "woodstock", maxPrice: 450000 }), userAgent: UA, nowMs: NOW - DAY });
  await recordTrackEvent(redis, { agentSlug: SLUG, body: view(), userAgent: UA, nowMs: NOW });
  await recordTrackEvent(redis, { agentSlug: SLUG, body: view({ visitorId: V2 }), userAgent: UA, nowMs: NOW });
  await recordTrackEvent(redis, { agentSlug: SLUG, body: search({ where: "Old Town" }), userAgent: UA, nowMs: NOW - 40 * DAY });

  const d7 = await getAgentActivitySummary(redis, SLUG, { days: 7, nowMs: NOW });
  assert.equal(d7.searches, 2);
  assert.equal(d7.listingViews, 2);
  assert.equal(d7.visitors, 2);
  assert.deepEqual(d7.topSearches, [{ where: "Woodstock", count: 2 }]);
  assert.equal(d7.topListings[0].listingId, "12999999");
  assert.equal(d7.topListings[0].views, 2);
  assert.equal(d7.topListings[0].office, "Sample Realty");
  assert.ok(d7.priceRanges.some((r) => r.range === "$300k–$400k" && r.count === 1));
  assert.ok(d7.sources.some((s) => s.source === "facebook"));
  assert.equal(d7.recent.length, 4);
  assert.equal(d7.recent[0].contactName, "");   // anonymous until linked
  assert.ok(!("vh" in d7.recent[0]));           // visitor hash never exposed
});

test("tracking: summary window is whole UTC days — totals match feed/breakdowns at the boundary", async () => {
  const redis = new PresentRedis();
  const days = 7;
  // Oldest partial day: after a rolling nowMs - days*DAY cutoff but before
  // UTC midnight of the oldest counted day. Must be out of EVERYTHING
  // (totals, recent, breakdowns), not just the day-counter totals.
  const partialDay = NOW - days * DAY + 3600000;
  await recordTrackEvent(redis, { agentSlug: SLUG, body: search({ where: "Partial Town" }), userAgent: UA, nowMs: partialDay });
  await recordTrackEvent(redis, { agentSlug: SLUG, body: view({ visitorId: V2, listingId: "12888888", address: "2 Partial St" }), userAgent: UA, nowMs: partialDay });
  // Inside the window (oldest counted UTC day), plus one exactly at its
  // UTC-midnight start, which counts.
  const windowStart = Math.floor(NOW / DAY) * DAY - (days - 1) * DAY;
  await recordTrackEvent(redis, { agentSlug: SLUG, body: search(), userAgent: UA, nowMs: windowStart });
  await recordTrackEvent(redis, { agentSlug: SLUG, body: view(), userAgent: UA, nowMs: NOW });

  const s = await getAgentActivitySummary(redis, SLUG, { days, nowMs: NOW });
  assert.equal(s.searches, 1);
  assert.equal(s.listingViews, 1);
  assert.equal(s.recent.length, 2);
  assert.equal(s.recent.filter((e) => e.type === "search").length, s.searches);
  assert.equal(s.recent.filter((e) => e.type === "listing_view").length, s.listingViews);
  assert.deepEqual(s.topSearches, [{ where: "Woodstock", count: 1 }]);
  assert.equal(s.topListings.length, 1);
  assert.equal(s.topListings[0].listingId, "12999999");
  assert.equal(s.visitors, 1);   // partial-day visitor not counted either
});

test("tracking: bots and invalid input are dropped, strings truncated", async () => {
  const redis = new PresentRedis();
  for (const ua of ["Googlebot/2.1", "facebookexternalhit/1.1", "curl/8.0", "HeadlessChrome/120", ""]) {
    assert.equal(isBotUserAgent(ua), true, ua);
    assert.equal((await recordTrackEvent(redis, { agentSlug: SLUG, body: search(), userAgent: ua, nowMs: NOW })).recorded, false);
  }
  assert.equal(isBotUserAgent(UA), false);
  assert.equal((await recordTrackEvent(redis, { agentSlug: SLUG, body: search({ visitorId: "short" }), userAgent: UA, nowMs: NOW })).recorded, false);
  assert.equal((await recordTrackEvent(redis, { agentSlug: SLUG, body: { visitorId: V1, event: "click" }, userAgent: UA, nowMs: NOW })).recorded, false);
  assert.equal((await recordTrackEvent(redis, { agentSlug: "bad slug!", body: search(), userAgent: UA, nowMs: NOW })).recorded, false);
  const clean = cleanTrackEvent(search({ where: "x".repeat(500), referrerHost: "https://evil.example/path?q=1", maxPrice: 10 ** 12 }));
  assert.equal(clean.where.length, 80);
  assert.equal(clean.referrerHost, "evil.example");   // host only, never the full URL
  assert.equal(clean.maxPrice, 100_000_000);
  const s = await getAgentActivitySummary(redis, SLUG, { days: 7, nowMs: NOW });
  assert.equal(s.searches, 0);
});

test("tracking: visitor -> contact link attaches past + future activity", async () => {
  const redis = new PresentRedis();
  await redis.set("crm:p:per_sample1", JSON.stringify({ id: "per_sample1", first: "Sample", last: "Buyer", emails: ["sample@example.com"] }));
  await recordTrackEvent(redis, { agentSlug: SLUG, body: view(), userAgent: UA, nowMs: NOW - 2 * DAY });
  await recordTrackEvent(redis, { agentSlug: SLUG, body: search(), userAgent: UA, nowMs: NOW - DAY });
  assert.equal((await getContactActivity(redis, SLUG, "per_sample1")).totalViews, 0);

  const r = await linkVisitorToContact(redis, { agentSlug: SLUG, visitorId: V1, contactId: "per_sample1", nowMs: NOW });
  assert.equal(r.linked, true);
  assert.equal(redis.ttl.get(`idx:trk:link:${SLUG}:${visitorHash(V1)}`), TRACK_TTL);

  await recordTrackEvent(redis, { agentSlug: SLUG, body: view(), userAgent: UA, nowMs: NOW });
  const act = await getContactActivity(redis, SLUG, "per_sample1");
  assert.equal(act.totalViews, 2);               // retroactive + new
  assert.equal(act.totalSearches, 1);
  assert.equal(act.listingsViewed[0].views, 2);
  assert.equal(act.listingsViewed[0].lastAt, NOW);
  assert.equal(act.searches[0].where, "Woodstock");

  const s = await getAgentActivitySummary(redis, SLUG, { days: 7, nowMs: NOW });
  assert.equal(s.recent[0].contactName, "Sample Buyer");   // named lead in the feed
});

test("tracking: no Redis is a graceful no-op", async () => {
  assert.deepEqual(await recordTrackEvent(null, { agentSlug: SLUG, body: search(), userAgent: UA, nowMs: NOW }), { recorded: false, reason: "unconfigured" });
  assert.equal((await linkVisitorToContact(null, { agentSlug: SLUG, visitorId: V1, contactId: "per_sample1" })).linked, false);
  const s = await getAgentActivitySummary(null, SLUG, { days: 30, nowMs: NOW });
  assert.equal(s.searches, 0);
  assert.deepEqual(s.recent, []);
  assert.equal((await getContactActivity(null, SLUG, "per_sample1")).totalViews, 0);
  assert.equal(await trackRateLimited(null, { ip: "203.0.113.9", visitorId: V1, nowMs: NOW }), false);
});

test("tracking: rate limiter hashes the IP and caps volume", async () => {
  const redis = new PresentRedis();
  let limited = false;
  for (let i = 0; i < 245; i++) limited = await trackRateLimited(redis, { ip: "203.0.113.9", visitorId: V1, nowMs: NOW });
  assert.equal(limited, true);
  for (const k of redis.kv.keys()) assert.ok(!k.includes("203.0.113.9"), "raw IP in key");
});

// ── HTTP wiring ──
import { applyRecords } from "../lib/mls-grid.js";
import { clearDisplayCache } from "../lib/idx-public.js";
const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 305000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 0, LivingArea: 1400, YearBuilt: 1990,
  UnparsedAddress: `${k} Sample St, Woodstock, IL 60098`, City: "Woodstock", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: "2026-12-01T00:00:00.000Z", MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"],
  ListOfficeName: "Sample Realty", PublicRemarks: "Sample remarks.", PhotosCount: 0, PhotosChangeTimestamp: "2026-12-01T00:00:00Z",
  ...over,
});
async function idxSetup(records, env = {}) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - 3600000 }));
  const ctx = presentDeps({ redis, now: NOW, env: { IDX_PUBLIC_ENABLED: "1", ...env }, mls: { ok: true, token: "t", zips: ["60098"] } });
  return { redis, h: createIdxHandler(ctx.deps) };
}
const postIdx = async (h, body, headers = {}) => {
  const res = mockRes(); res.send = (b) => { res.body = b; return res; };
  await h(mockReq({ body, token: null, client: null, headers: { "user-agent": UA, "x-forwarded-for": "203.0.113.9", ...headers } }), res);
  return res;
};

test("idx track endpoint: search + view recorded; expired/unknown listings dropped", async () => {
  const { redis, h } = await idxSetup([rec("12999999"), rec("12888888", { StandardStatus: "Expired" })]);
  let res = await postIdx(h, { action: "track", agent: SLUG, ...search() });
  assert.equal(res.statusCode, 200);
  res = await postIdx(h, { action: "track", agent: SLUG, visitorId: V1, event: "listing_view", listingId: "MRD12999999", address: "FAKE ADDRESS", price: 1 });
  assert.equal(res.statusCode, 200);
  res = await postIdx(h, { action: "track", agent: SLUG, visitorId: V1, event: "listing_view", listingId: "MRD12888888" });
  assert.equal(res.statusCode, 200);
  res = await postIdx(h, { action: "track", agent: SLUG, visitorId: V1, event: "listing_view", listingId: "MRD12000000" });
  assert.equal(res.statusCode, 200);
  const s = await getAgentActivitySummary(redis, SLUG, { days: 7, nowMs: NOW });
  assert.equal(s.searches, 1);
  assert.equal(s.listingViews, 1);                       // expired + unknown never tracked
  assert.ok(s.topListings[0].address.includes("Sample St"));  // server-side fields win
  assert.equal(s.topListings[0].price, 305000);
  assert.equal(s.topListings[0].office, "Sample Realty");
});

test("idx lead form links visitorId to the new CRM contact", async () => {
  const { redis, h } = await idxSetup([rec("12999999")]);
  await postIdx(h, { action: "track", agent: SLUG, visitorId: V1, event: "listing_view", listingId: "MRD12999999" });
  const res = await postIdx(h, {
    action: "showing", agent: SLUG, listing: "MRD12999999", visitorId: V1,
    name: "Sample Buyer", email: "sample.buyer@example.com", phone: "8155550142",
    date: "2026-12-20", time: "10:00", consent: true, website: "", startedAt: NOW - 60000,
  });
  assert.equal(res.statusCode, 200);
  const people = [...redis.kv.entries()].filter(([k]) => k.startsWith("crm:p:")).map(([, v]) => JSON.parse(v));
  assert.equal(people.length, 1);
  const act = await getContactActivity(redis, SLUG, people[0].id);
  assert.equal(act.totalViews, 1);   // the pre-lead view followed them onto the contact card
});

test("crm activity endpoints: member-only, guests refused, agent scoping", async () => {
  const ctx = presentDeps({ now: NOW, env: { IDX_PUBLIC_ENABLED: "1" } });
  const { redis } = ctx;
  ctx.deps.crmCap = () => 30;
  ctx.deps.fub = () => ({ connected: false });
  await addAgent(redis, "u_a", "active");
  await redis.lpush("accounts:all", "u_a");
  const h = createCrmHandler(ctx.deps);
  await recordTrackEvent(redis, { agentSlug: SLUG, body: search(), userAgent: UA, nowMs: NOW });

  const guest = await call(h, { token: tokenFor("guest"), body: { action: "idxActivity" } });
  assert.equal(guest.statusCode, 403);
  const anon = await call(h, { token: null, client: null, body: { action: "idxActivity" } });
  assert.notEqual(anon.statusCode, 200);

  const owner = await call(h, { token: tokenFor("owner"), body: { action: "idxActivity" } });
  assert.equal(owner.statusCode, 200);
  assert.equal(owner.body.activity.slug, SLUG);
  assert.equal(owner.body.activity.d7.searches, 1);
  assert.equal(owner.body.activity.d30.searches, 1);

  // A member agent without their own /homes page sees no one else's activity.
  const agent = await call(h, { token: tokenFor("u_a"), body: { action: "idxActivity" } });
  assert.equal(agent.statusCode, 200);
  assert.equal(agent.body.activity, null);

  // Contact activity respects person visibility.
  const created = await call(h, { token: tokenFor("owner"), body: { action: "create", person: { first: "Sample", last: "Buyer", emails: ["sample.buyer@example.com"] } } });
  const pid = created.body.person.id;
  await linkVisitorToContact(redis, { agentSlug: SLUG, visitorId: V1, contactId: pid, nowMs: NOW });
  const mine = await call(h, { token: tokenFor("owner"), body: { action: "idxContactActivity", id: pid } });
  assert.equal(mine.statusCode, 200);
  assert.equal(mine.body.searchActivity.totalSearches, 1);
  const theirs = await call(h, { token: tokenFor("u_a"), body: { action: "idxContactActivity", id: pid } });
  assert.equal(theirs.statusCode, 404);   // not assigned to u_a
  const guestContact = await call(h, { token: tokenFor("guest"), body: { action: "idxContactActivity", id: pid } });
  assert.equal(guestContact.statusCode, 403);
});

// ── link tokens: portal identity through the withsoza proxy ──
test("link token: signed, slug-bound, expiring; forgery rejected", async () => {
  const t = issueLinkToken(SECRET, { agentSlug: SLUG, contactId: "per_sample1", nowMs: NOW });
  assert.ok(t.startsWith(`lt1.${SLUG}.per_sample1.`));
  assert.equal(verifyLinkToken(SECRET, t, { agentSlug: SLUG, nowMs: NOW }), "per_sample1");
  assert.equal(verifyLinkToken(SECRET, t, { agentSlug: "other-agent", nowMs: NOW }), null);   // wrong agent
  assert.equal(verifyLinkToken(SECRET, t, { agentSlug: SLUG, nowMs: NOW + 91 * DAY }), null); // expired
  assert.equal(verifyLinkToken("wrong-secret", t, { agentSlug: SLUG, nowMs: NOW }), null);
  assert.equal(verifyLinkToken(SECRET, t.replace("per_sample1", "per_sample2"), { agentSlug: SLUG, nowMs: NOW }), null); // tampered
  assert.equal(verifyLinkToken(SECRET, "lt1.garbage", { agentSlug: SLUG, nowMs: NOW }), null);
  assert.equal(verifyLinkToken(SECRET, "", { agentSlug: SLUG, nowMs: NOW }), null);
  assert.equal(issueLinkToken("", { agentSlug: SLUG, contactId: "per_sample1", nowMs: NOW }), ""); // no secret, no token
  const redis = new PresentRedis();
  assert.equal((await linkVisitorByToken(redis, { secret: SECRET, agentSlug: SLUG, visitorId: V1, linkToken: t, nowMs: NOW })).linked, true);
  assert.equal((await linkVisitorByToken(redis, { secret: SECRET, agentSlug: SLUG, visitorId: V2, linkToken: t + "x", nowMs: NOW })).linked, false);
  for (const k of redis.kv.keys()) assert.ok(!k.includes(t), "raw link token stored");
});

test("idx track with linkToken links through proxy (no cookies); bad token does not", async () => {
  const { redis, h } = await idxSetup([rec("12999999")]);
  await redis.set("crm:p:per_sample1", JSON.stringify({ id: "per_sample1", first: "Sample", last: "Buyer", emails: ["sample@example.com"] }));
  const lt = issueLinkToken(SECRET, { agentSlug: SLUG, contactId: "per_sample1", nowMs: NOW });
  // No cookie header at all — exactly what the withsoza proxy forwards.
  let res = await postIdx(h, { action: "track", agent: SLUG, visitorId: V1, linkToken: lt, event: "listing_view", listingId: "MRD12999999" });
  assert.equal(res.statusCode, 200);
  res = await postIdx(h, { action: "track", agent: SLUG, ...search() });
  assert.equal(res.statusCode, 200);
  const act = await getContactActivity(redis, SLUG, "per_sample1");
  assert.equal(act.totalViews, 1);
  assert.equal(act.totalSearches, 1);
  // Forged/expired tokens attribute nothing.
  const expired = issueLinkToken(SECRET, { agentSlug: SLUG, contactId: "per_sample1", nowMs: NOW - 91 * DAY });
  await postIdx(h, { action: "track", agent: SLUG, visitorId: V2, linkToken: expired, event: "search", where: "Nowhere" });
  await postIdx(h, { action: "track", agent: SLUG, visitorId: V2, linkToken: lt.replace("per_sample1", "per_sample9"), event: "search", where: "Nowhere" });
  assert.equal(redis.kv.get(`idx:trk:link:${SLUG}:${visitorHash(V2)}`), undefined);
});

test("link token never authenticates the portal (no auth escalation)", async () => {
  const { redis, h } = await idxSetup([rec("12999999")], { IDX_PORTAL_ENABLED: "1" });
  await redis.set("crm:p:per_sample1", JSON.stringify({ id: "per_sample1", first: "Sample", last: "Buyer", emails: ["sample@example.com"], tags: [] }));
  const lt = issueLinkToken(SECRET, { agentSlug: SLUG, contactId: "per_sample1", nowMs: NOW });
  // Token only, no session cookie: portal data stays closed…
  const me = await postIdx(h, { action: "portal_me", agent: SLUG, visitorId: V1, linkToken: lt });
  assert.equal(me.statusCode, 401);
  const st = await postIdx(h, { action: "portal_state", agent: SLUG, visitorId: V1, linkToken: lt, listing: "MRD12999999" });
  assert.equal(st.body.signedIn, false);
  // …but the visitor still got linked for activity attribution.
  assert.equal(redis.kv.get(`idx:trk:link:${SLUG}:${visitorHash(V1)}`), "per_sample1");
  // A real session cookie refreshes the link token in the response.
  const session = await createSession(redis, "per_sample1", NOW);
  const authed = await postIdx(h, { action: "portal_state", agent: SLUG, visitorId: V2, listing: "MRD12999999" }, { cookie: `idx_portal=${session}` });
  assert.equal(authed.body.signedIn, true);
  assert.equal(verifyLinkToken(SECRET, authed.body.linkToken, { agentSlug: SLUG, nowMs: NOW }), "per_sample1");
});

test("alert email links carry the link token in the fragment", () => {
  const lt = issueLinkToken(SECRET, { agentSlug: SLUG, contactId: "per_sample1", nowMs: NOW });
  const base = { agent: { slug: SLUG, name: "Sample Agent", brokerage: "Sample Realty", postalAddress: "1 Sample St" }, person: { first: "Sample" }, ss: { name: "Homes", filters: { where: "Woodstock" } }, items: [], notice: { source: "s", basedOn: "b", variousParticipants: "v", personalUse: "p" }, base: "https://withsoza.com", unsub: "https://withsoza.com/api/idx?unsub=t" };
  const withLt = renderAlertEmail({ ...base, linkToken: lt });
  assert.ok(withLt.html.includes(`#ca-lt=${lt}`));
  assert.ok(withLt.text.includes(`#ca-lt=${lt}`));
  assert.ok(!renderAlertEmail(base).html.includes("ca-lt="));
});
