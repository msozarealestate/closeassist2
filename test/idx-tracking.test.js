// Home-search & buyer activity tracking (lib/idx-tracking.js + wiring).
// All people/listings are fictional.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  recordTrackEvent, linkVisitorToContact, getAgentActivitySummary, getContactActivity,
  cleanTrackEvent, isBotUserAgent, visitorHash, trackRateLimited, TRACK_TTL,
} from "../lib/idx-tracking.js";
import { createIdxHandler } from "../api/idx.js";
import { createCrmHandler } from "../api/crm.js";
import { presentDeps, tokenFor, addAgent, call, mockReq, mockRes, PresentRedis } from "./present-helpers.js";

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
async function idxSetup(records) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - 3600000 }));
  const ctx = presentDeps({ redis, now: NOW, env: { IDX_PUBLIC_ENABLED: "1" }, mls: { ok: true, token: "t", zips: ["60098"] } });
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
