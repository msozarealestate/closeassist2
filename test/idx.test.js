// Public IDX listing search (api/idx.js) + photo mirror + MLS Grid IDX rules.
// All data below is made up. No network, no Blob, no AI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createIdxHandler } from "../api/idx.js";
import { createMlsSyncHandler } from "../api/mls-sync.js";
import { applyRecords, toComp, SELECT_FIELDS, buildPropertyUrl, createMlsClient, MlsError } from "../lib/mls-grid.js";
import { isIdxDisplayable, toCard, toDetail, search, isOwnPhotoUrl, MAX_RESULTS, idxEnabled, idxPhotoSyncEnabled, idxMapEnabled, toMapPin, mapPins, clearDisplayCache, notices, phKey, PH_SET } from "../lib/idx-public.js";
import { mirrorPhotos, pickMedia } from "../lib/idx-photos.js";
import { IDX_AGENTS, idxAgent } from "../lib/idx-agents.js";
import { safeJson } from "../lib/idx-page.js";
import { PresentRedis, presentDeps, tokenFor } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";

const NOW = Date.parse("2026-12-06T15:00:00Z");
const BLOB = "https://abc123.public.blob.vercel-storage.com";
const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 300000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1800, YearBuilt: 1999,
  UnparsedAddress: `${k} Sample St, Exampleton, IL 60098`, City: "Exampleton", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: `2026-12-0${(Number(k) % 5) + 1}T00:00:00.000Z`, MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"],
  ListOfficeName: "Sample Office Realty", PublicRemarks: "Sample remarks.", PhotosCount: 2, PhotosChangeTimestamp: "2026-12-01T00:00:00Z",
  ...over,
});

async function seeded(records, { stamp = NOW - 3600000 } = {}) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: stamp }));
  return redis;
}
function idxDeps(redis, { env = { IDX_PUBLIC_ENABLED: "1" }, now = NOW } = {}) {
  return presentDeps({ redis, env, now, mls: { ok: true, token: "t", zips: ["60098"] } }).deps;
}
async function hit(handler, { method = "GET", query = {}, body, ip = "203.0.113.9" } = {}) {
  const res = mockRes();
  res.send = (b) => { res.body = b; return res; };
  await handler(mockReq({ method, token: null, client: null, query, body, headers: { "x-forwarded-for": ip } }), res);
  return res;
}
const page = (h, q = {}) => hit(h, { query: { view: "page", agent: "miguel-soza", ...q } });

// ---------------------------------------------------------------- gating
test("off by default: page, JSON and lead POST all 404 unless IDX_PUBLIC_ENABLED is on", async () => {
  const redis = await seeded([rec("1")]);
  for (const env of [{}, { IDX_PUBLIC_ENABLED: "" }, { IDX_PUBLIC_ENABLED: "0" }, { IDX_PUBLIC_ENABLED: "false" }]) {
    const h = createIdxHandler(idxDeps(redis, { env }));
    const p = await page(h);
    assert.equal(p.statusCode, 404);
    assert.ok(!String(p.body).includes("Sample Office Realty"));
    assert.equal((await hit(h, { query: { agent: "miguel-soza" } })).statusCode, 404);
    assert.equal((await hit(h, { method: "POST", body: { action: "ask", agent: "miguel-soza", listing: "MRD1", name: "A", email: "a@example.com" } })).statusCode, 404);
  }
  assert.equal(idxEnabled({ IDX_PUBLIC_ENABLED: "true" }), true);
  assert.equal(idxPhotoSyncEnabled({}), false);
  assert.equal(idxPhotoSyncEnabled({ IDX_PHOTO_SYNC: "1" }), true);
  assert.equal(await redis.get("crm:people:all"), null);
});

test("public search serves prefix-covered ZIPs once sync prefixes are configured", async () => {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, [rec("9", { PostalCode: "60638", City: "Chicago", UnparsedAddress: "9 Sample St, Chicago, IL 60638" })], ["60098"], ["606"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - 3600000 }));
  const deps = presentDeps({ redis, env: { IDX_PUBLIC_ENABLED: "1" }, now: NOW, mls: { ok: true, token: "t", zips: ["60098"], zipPrefixes: ["606"] } }).deps;
  const h = createIdxHandler(deps);
  const res = await hit(h, { query: { agent: "miguel-soza", where: "60638" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.total, 1);
  assert.equal(res.body.results[0].zip, "60638");
  const p = await page(h);
  assert.ok(String(p.body).includes("Chicago metropolitan area"));
});

test("unknown agent slug 404s; Miguel's page is the first configured", async () => {
  const h = createIdxHandler(idxDeps(await seeded([rec("1")])));
  assert.equal((await page(h, { agent: "someone-else" })).statusCode, 404);
  assert.equal((await page(h, { agent: "../etc" })).statusCode, 404);
  assert.equal(Object.keys(IDX_AGENTS)[0], "miguel-soza");
  assert.equal(idxAgent("Miguel-Soza").brokerage, "Keller Williams ONEChicago");
  assert.equal(idxAgent("constructor"), null);
});

// ---------------------------------------------------------------- what may be shown
test("IDX eligibility: MlgCanUse must include IDX; seller opt-outs; Active + Coming Soon only; office required", () => {
  const ok = toComp(rec("1"));
  assert.equal(isIdxDisplayable(ok), true);
  assert.equal(isIdxDisplayable(toComp(rec("2", { StandardStatus: "ComingSoon" }))), true);
  assert.equal(isIdxDisplayable(toComp(rec("2", { StandardStatus: "Coming Soon" }))), true);
  for (const s of ["Closed", "Pending", "ActiveUnderContract", "Expired", "Withdrawn", "Canceled"]) assert.equal(isIdxDisplayable(toComp(rec("3", { StandardStatus: s }))), false, s);
  assert.equal(isIdxDisplayable(toComp(rec("4", { MlgCanUse: ["VOW", "BO"] }))), false);
  assert.equal(isIdxDisplayable(toComp(rec("4", { MlgCanUse: undefined }))), false, "pre-IDX records without permission data stay hidden");
  assert.equal(isIdxDisplayable(toComp(rec("5", { InternetEntireListingDisplayYN: false }))), false);
  assert.equal(isIdxDisplayable(toComp(rec("6", { ListOfficeName: "" }))), false);
  assert.equal(isIdxDisplayable({ ...ok, source: "sample" }), false);
});

test("no exclusion by brokerage identity: every office's listings show, including other brokers'", async () => {
  const h = createIdxHandler(idxDeps(await seeded([rec("1", { ListOfficeName: "Smart Home Realty" }), rec("2", { ListOfficeName: "Other Brokerage A" }), rec("3", { ListOfficeName: "Other Brokerage B" })])));
  const r = await hit(h, { query: { agent: "miguel-soza" } });
  assert.deepEqual(r.body.results.map((c) => c.office).sort(), ["Other Brokerage A", "Other Brokerage B", "Smart Home Realty"]);
  assert.ok(!fs.readFileSync(new URL("../lib/idx-public.js", import.meta.url), "utf8").match(/officeName\s*(!==|===)\s*["']/), "no office-name based filtering");
});

test("seller withheld address: no street, ZIP or coordinates, just the city", () => {
  const c = toComp(rec("7", { InternetAddressDisplayYN: false, Latitude: 42.3, Longitude: -88.4 }));
  const d = toDetail(c, []);
  assert.equal(d.street, ""); assert.equal(d.zip, ""); assert.equal(d.lat, null); assert.equal(d.lng, null);
  assert.equal(d.addressHidden, true); assert.equal(d.city, "Exampleton");
});

test("field whitelist: broker-only, seller and agreement fields are never selected or projected", () => {
  for (const f of ["PrivateRemarks", "BrokerRemarks", "ShowingInstructions", "LockBoxLocation", "LockBoxType", "ExpirationDate", "ListingAgreement", "OwnerName", "OccupantName", "OwnerPhone", "BuyerAgencyCompensation"]) {
    assert.ok(!SELECT_FIELDS.includes(f), f);
  }
  const raw = rec("8", { PrivateRemarks: "LOCKBOX 1234", ShowingInstructions: "call owner", OwnerName: "Pat Seller", ListingAgreement: "Exclusive Right To Sell", ExpirationDate: "2027-01-01", DaysOnMarket: 12, OriginalListPrice: 320000 });
  const d = toDetail(toComp(raw), []);
  const s = JSON.stringify(d);
  for (const bad of ["LOCKBOX", "call owner", "Pat Seller", "Exclusive Right", "2027-01-01"]) assert.ok(!s.includes(bad), bad);
  assert.equal(d.dom, undefined); assert.equal(d.originalListPrice, undefined);
  const card = toCard(toComp(raw), []);
  const facts = ["status", "price", "street", "beds", "baths", "sqft", "id", "office"];
  assert.ok(facts.every((k) => k in card));
  assert.ok(!("email" in card) && !("phone" in card) && !("agent" in card), "thumbnails carry no site/brokerage contact");
});

test("photos: only our Blob copies are ever shown, never signed MLS Grid media URLs", () => {
  assert.equal(isOwnPhotoUrl(`${BLOB}/idx/1/00.jpg`), true);
  assert.equal(isOwnPhotoUrl("https://media.mlsgrid.com/token=abc/photo.jpg"), false);
  assert.equal(isOwnPhotoUrl("http://abc.public.blob.vercel-storage.com/x.jpg"), false);
  assert.equal(isOwnPhotoUrl("https://evil.example/abc.public.blob.vercel-storage.com.jpg"), false);
  const d = toDetail(toComp(rec("1")), ["https://media.mlsgrid.com/x.jpg", `${BLOB}/idx/1/00.jpg`]);
  assert.deepEqual(d.photos, [`${BLOB}/idx/1/00.jpg`]);
  assert.equal(d.photo, `${BLOB}/idx/1/00.jpg`);
});

test("remarks are shown exactly as supplied (no rewriting), and escaped so they can't inject script", async () => {
  const text = "Sunny ranch.\n\nNew roof 2024 </script><script>alert(1)</script> & more";
  const h = createIdxHandler(idxDeps(await seeded([rec("1", { PublicRemarks: text })])));
  const j = await hit(h, { query: { agent: "miguel-soza", listing: "MRD1" } });
  assert.equal(j.body.listing.remarks, text);
  const p = await page(h, { listing: "MRD1" });
  assert.equal(p.statusCode, 200);
  assert.ok(!p.body.includes("</script><script>alert(1)"));
  const boot = JSON.parse(p.body.match(/<script id="boot" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(boot.detail.remarks, text);
  assert.ok(!safeJson({ a: "</script>" }).includes("</"));
});

// ---------------------------------------------------------------- search
test("search: city/ZIP, price, beds, baths, type, status; sorts; pagination", async () => {
  const recs = [
    rec("1", { ListPrice: 250000, BedroomsTotal: 2, BathroomsFull: 1, BathroomsHalf: 0, City: "Exampleton" }),
    rec("2", { ListPrice: 410000, BedroomsTotal: 4, BathroomsFull: 3, City: "Sampleville", UnparsedAddress: "2 Oak Ct, Sampleville, IL 60098" }),
    rec("3", { ListPrice: 330000, StandardStatus: "ComingSoon", PropertySubType: "Townhouse" }),
    rec("4", { StandardStatus: "Closed" }),
  ];
  const h = createIdxHandler(idxDeps(await seeded(recs)));
  const q = async (extra) => (await hit(h, { query: { agent: "miguel-soza", ...extra } })).body;
  assert.equal((await q({})).total, 3);
  assert.deepEqual((await q({ where: "sampleville" })).results.map((c) => c.id), ["MRD2"]);
  assert.equal((await q({ where: "60098" })).total, 3);
  assert.equal((await q({ where: "60014" })).total, 0);
  assert.deepEqual((await q({ min: "300000", max: "400000" })).results.map((c) => c.id), ["MRD3"]);
  assert.deepEqual((await q({ beds: "4" })).results.map((c) => c.id), ["MRD2"]);
  assert.equal((await q({ baths: "2" })).total, 2);
  assert.deepEqual((await q({ type: "Townhouse" })).results.map((c) => c.id), ["MRD3"]);
  assert.deepEqual((await q({ status: "coming_soon" })).results.map((c) => c.id), ["MRD3"]);
  assert.deepEqual((await q({ sort: "price_asc" })).results.map((c) => c.price), [250000, 330000, 410000]);
  assert.deepEqual((await q({ sort: "price_desc" })).results.map((c) => c.price), [410000, 330000, 250000]);
});

test("result limits: every match up to the 2,500 per-search ceiling, paged 24 at a time", () => {
  const many = Array.from({ length: 2600 }, (_, i) => ({ key: String(i), c: toComp(rec(String(i + 10))), photos: [] }));
  const out = search(many, { page: 1 });
  assert.equal(out.total, MAX_RESULTS); assert.equal(out.capped, true); assert.equal(out.results.length, 24);
  assert.equal(search(many, { page: 2 }).results[0].id, many[24].c.listingId);
  assert.equal(search(many.slice(0, 600), {}).total, 600, "no artificial cap below 500 / 50%");
});

test("stale data (no sync within 24h) is not shown", async () => {
  const h = createIdxHandler(idxDeps(await seeded([rec("1")], { stamp: NOW - 25 * 3600000 })));
  const j = await hit(h, { query: { agent: "miguel-soza" } });
  assert.equal(j.body.total, 0); assert.equal(j.body.stale, true);
  const p = await page(h);
  assert.match(p.body, /"stale":true/);
});

test("page carries every required notice, brokerage credit, last-updated time and no 'search the MLS' wording", async () => {
  const h = createIdxHandler(idxDeps(await seeded([rec("1", { ListOfficeName: "Other Brokerage A" })])));
  const p = await page(h);
  assert.equal(p.statusCode, 200);
  assert.match(p.headers["content-type"], /text\/html/);
  const boot = JSON.parse(p.body.match(/<script id="boot" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  const N = boot.notices;
  assert.match(N.source, /Midwest Real Estate Data LLC \(MRED\) as distributed by MLS GRID/);
  assert.match(N.basedOn, /^Based on information submitted to the MLS GRID as of Dec 6, 2026, 8:00 AM CT\. All data is obtained from various sources/);
  assert.match(N.personalUse, /personal, noncommercial use/);
  assert.match(N.personalUse, /deemed reliable but is not guaranteed by MLS GRID/);
  assert.match(N.excluded, /^Some listings have been excluded from this website\./);
  assert.match(N.excluded, /60098/);
  assert.match(N.variousParticipants, /various participants in the MLS/);
  assert.match(N.scraping, /other than by a consumer looking to purchase real estate, is prohibited/);
  assert.match(N.dmca1, /17 U\.S\.C\. § 512/); assert.match(N.dmca1, /msozarealestate@gmail\.com\.$/);
  assert.match(N.dmca2, /\(6\) a physical or electronic signature/);
  assert.equal(boot.search.results[0].office, "Other Brokerage A");
  assert.equal(boot.agent.brokerage, "Keller Williams ONEChicago");
  assert.ok(p.body.includes('data-slot="mlsgrid-idx-icon"'), "logo slot on the first page with listings");
  assert.ok(p.body.includes("<div class=\"brk\">Keller Williams ONEChicago</div>"), "brokerage named prominently in the header");
  assert.ok(!/search the mls|access the mls|search the blc/i.test(p.body));
  assert.ok(!/api\.mlsgrid\.com|media\.mlsgrid/i.test(p.body));
  // the detail view shows brokerage, MLS #, status and the participant contact together
  assert.ok(p.body.includes("Listing courtesy of:") && p.body.includes("MLS #:") && p.body.includes("<b>Status:</b>") && p.body.includes("<b>Questions:</b>"));
  const n2 = notices({ agent: IDX_AGENTS["miguel-soza"], updatedAt: null, zips: [] });
  assert.match(n2.basedOn, /as of \(not yet synced\)/);
});

test("anti-scraping: listing reads are rate limited per IP", async () => {
  const h = createIdxHandler(idxDeps(await seeded([rec("1")])));
  let last;
  for (let i = 0; i < 61; i++) last = await hit(h, { query: { agent: "miguel-soza" }, ip: "198.51.100.7" });
  assert.equal(last.statusCode, 429);
  assert.equal((await hit(h, { query: { agent: "miguel-soza" }, ip: "198.51.100.8" })).statusCode, 200);
});

// ---------------------------------------------------------------- leads → CRM
const lead = (over = {}) => ({ action: "ask", agent: "miguel-soza", listing: "MRD1", name: "Rae Sample", email: "rae@example.com", phone: "(815) 555-0190", message: "Is the basement finished?", consent: true, startedAt: NOW - 20000, ...over });

test("'Ask about this home' creates a CRM person: source Website IDX, tagged, listing attached, reply task", async () => {
  const redis = await seeded([rec("1")]);
  const h = createIdxHandler(idxDeps(redis));
  const r = await hit(h, { method: "POST", body: lead() });
  assert.equal(r.statusCode, 200);
  const ids = await redis.smembers("crm:people:owner");
  assert.equal(ids.length, 1);
  const p = JSON.parse(await redis.get(`crm:p:${ids[0]}`));
  assert.equal(p.source, "Website IDX");
  assert.ok(p.tags.includes("Website IDX"));
  assert.equal(p.listings[0].listingId, "MRD1");
  assert.equal(p.listings[0].office, "Sample Office Realty");
  assert.equal(p.listings[0].kind, "ask");
  assert.equal(p.tasks.length, 1); assert.equal(p.tasks[0].type, "call"); assert.equal(p.tasks[0].due, "2026-12-06");
  assert.ok(p.consent && p.consent.text);
  const act = await redis.lrange(`crm:act:${ids[0]}`, 0, 10);
  assert.ok(act.some((a) => /Is the basement finished\?/.test(a) && /MLS #MRD1/.test(a)));
});

test("'Schedule a showing' on a second home merges into the same person (dedupe by email/phone)", async () => {
  const redis = await seeded([rec("1"), rec("2")]);
  const h = createIdxHandler(idxDeps(redis));
  await hit(h, { method: "POST", body: lead() });
  const r = await hit(h, { method: "POST", body: lead({ action: "showing", listing: "MRD2", email: "RAE@example.com", phone: "", date: "2026-12-09", time: "evening", consent: false }), ip: "203.0.113.10" });
  assert.equal(r.statusCode, 200);
  const ids = await redis.smembers("crm:people:owner");
  assert.equal(ids.length, 1);
  const p = JSON.parse(await redis.get(`crm:p:${ids[0]}`));
  assert.deepEqual(p.listings.map((l) => l.listingId), ["MRD2", "MRD1"]);
  assert.ok(p.tags.includes("Showing request"));
  const t = p.tasks.find((x) => x.type === "showing");
  assert.equal(t.due, "2026-12-09"); assert.match(t.title, /evening/); assert.match(t.title, /no marketing consent/);
  assert.equal(p.source, "Website IDX");
});

test("lead already assigned to another agent: merged through the broker, not dropped or stolen", async () => {
  const redis = await seeded([rec("1")]);
  const h = createIdxHandler(idxDeps(redis));
  const { upsertPerson } = await import("../lib/crm-store.js");
  const existing = await upsertPerson(redis, { account: "u_ana", input: { first: "Rae", emails: ["rae@example.com"] }, by: "u_ana", nowMs: NOW });
  assert.equal((await hit(h, { method: "POST", body: lead() })).statusCode, 200);
  const p = JSON.parse(await redis.get(`crm:p:${existing.person.id}`));
  assert.equal(p.owner, "u_ana");
  assert.equal(p.listings[0].listingId, "MRD1");
  assert.equal((await redis.smembers("crm:people:owner")).length, 0);
});

test("lead spam floor: honeypot and instant submits are dropped silently; per-IP rate limit; bad input; unknown listing", async () => {
  const redis = await seeded([rec("1")]);
  const h = createIdxHandler(idxDeps(redis));
  assert.equal((await hit(h, { method: "POST", body: lead({ website: "http://spam" }) })).statusCode, 200);
  assert.equal((await hit(h, { method: "POST", body: lead({ startedAt: NOW - 500 }) })).statusCode, 200);
  assert.equal((await redis.smembers("crm:people:all")).length, 0);
  assert.equal((await hit(h, { method: "POST", body: lead({ email: "", phone: "" }), ip: "203.0.113.20" })).body.code, "no_contact");
  assert.equal((await hit(h, { method: "POST", body: lead({ listing: "MRD999" }), ip: "203.0.113.21" })).statusCode, 404);
  assert.equal((await hit(h, { method: "POST", body: lead({ action: "buy" }), ip: "203.0.113.22" })).statusCode, 400);
  let last;
  for (let i = 0; i < 9; i++) last = await hit(h, { method: "POST", body: lead({ email: `r${i}@example.com` }), ip: "203.0.113.30" });
  assert.equal(last.statusCode, 429);
});

// ---------------------------------------------------------------- photo mirror
function fakeMlsClient({ photos = 2, fail429 = false } = {}) {
  const calls = { lookup: 0, image: 0 };
  return {
    calls,
    lookupMedia: async (id) => { calls.lookup++; if (fail429) throw new MlsError("slow down", 429, "mls_backoff"); return { ListingId: id, PhotosChangeTimestamp: "2026-12-01T00:00:00Z", Media: Array.from({ length: photos }, (_, i) => ({ MediaURL: `https://media.mlsgrid.com/signed/${id}/${i}?exp=1h`, Order: photos - i, MediaCategory: "Photo" })) }; },
    getImage: async () => { calls.image++; return { bytes: Buffer.from("img"), contentType: "image/jpeg" }; },
  };
}
function fakeBlob() {
  const puts = [], dels = [];
  return { puts, dels, putImage: async (path) => { puts.push(path); return `${BLOB}/${path.replace(/\.jpg$/, "")}-rnd.jpg`; }, del: async (urls) => { dels.push(...urls); } };
}

test("photo mirror: copies to Blob, stores only Blob URLs, skips non-IDX listings, bounded per run", async () => {
  const redis = await seeded([rec("1"), rec("2"), rec("3", { MlgCanUse: ["VOW"] }), rec("4", { StandardStatus: "Closed" })]);
  const client = fakeMlsClient(), blob = fakeBlob();
  const r = await mirrorPhotos({ client, redis, blob, zips: ["60098"], maxListings: 1, nowMs: NOW });
  assert.equal(r.mirrored, 1); assert.equal(r.pending, 1); assert.equal(r.photos, 2);
  const r2 = await mirrorPhotos({ client, redis, blob, zips: ["60098"], maxListings: 5, nowMs: NOW });
  assert.equal(r2.mirrored, 1); assert.equal(r2.pending, 0);
  assert.equal(client.calls.lookup, 2, "only the two IDX-displayable listings are fetched");
  for (const k of ["1", "2"]) {
    const ph = JSON.parse(await redis.get(phKey(k)));
    assert.equal(ph.urls.length, 2);
    assert.ok(ph.urls.every(isOwnPhotoUrl));
    assert.ok(!JSON.stringify(ph).includes("mlsgrid"));
  }
  assert.equal((await mirrorPhotos({ client, redis, blob, zips: ["60098"], nowMs: NOW })).mirrored, 0, "nothing to do once copied");
  clearDisplayCache();
  const h = createIdxHandler(idxDeps(redis));
  const j = await hit(h, { query: { agent: "miguel-soza", listing: "MRD1" } });
  assert.equal(j.body.listing.photos.length, 2);
  assert.ok(j.body.listing.photos.every(isOwnPhotoUrl));
});

test("photo mirror: order follows Media.Order; re-copies when photos change; deletes copies of listings that leave IDX", async () => {
  assert.deepEqual(pickMedia([{ MediaURL: "b", Order: 2 }, { MediaURL: "a", Order: 1 }, { MediaURL: "v", Order: 0, MediaCategory: "Video" }]), ["a", "b"]);
  const redis = await seeded([rec("1"), rec("2")]);
  const client = fakeMlsClient(), blob = fakeBlob();
  await mirrorPhotos({ client, redis, blob, zips: ["60098"], maxListings: 5, nowMs: NOW });
  const old1 = JSON.parse(await redis.get(phKey("1"))).urls;
  // listing 1 gets new photos, listing 2 goes under contract
  await applyRecords(redis, [rec("1", { PhotosChangeTimestamp: "2026-12-05T00:00:00Z", ModificationTimestamp: "2026-12-05T00:00:00Z" }), rec("2", { StandardStatus: "ActiveUnderContract" })], ["60098"]);
  const r = await mirrorPhotos({ client, redis, blob, zips: ["60098"], maxListings: 5, nowMs: NOW });
  assert.equal(r.pruned, 1); assert.equal(r.mirrored, 1);
  assert.equal(await redis.get(phKey("2")), null);
  assert.ok(!(await redis.smembers(PH_SET)).includes("2"));
  for (const u of old1) assert.ok(blob.dels.includes(u), "old copies deleted");
});

test("photo mirror stops the run on an MLS Grid 429 / budget error", async () => {
  const redis = await seeded([rec("1"), rec("2")]);
  const client = fakeMlsClient({ fail429: true });
  const r = await mirrorPhotos({ client, redis, blob: fakeBlob(), zips: ["60098"], maxListings: 5, nowMs: NOW });
  assert.equal(client.calls.lookup, 1); assert.equal(r.mirrored, 0); assert.deepEqual(r.errors, ["mls_backoff"]);
});

test("MLS client: media lookup expands Media on one listing; image download is throttled, https + image only", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.startsWith("https://api.mlsgrid.com")) return { ok: true, status: 200, json: async () => ({ value: [{ ListingId: "MRD1", MlgCanView: true, Media: [] }] }) };
    if (url.includes("bad-type")) return { ok: true, status: 200, headers: { get: () => "text/html" }, arrayBuffer: async () => new ArrayBuffer(3) };
    return { ok: true, status: 200, headers: { get: () => "image/jpeg" }, arrayBuffer: async () => new ArrayBuffer(3) };
  };
  const c = createMlsClient({ token: "t", fetchImpl, sleep: async () => {} });
  const r = await c.lookupMedia("1");
  assert.equal(r.ListingId, "MRD1");
  const u = new URL(urls[0]);
  assert.equal(u.searchParams.get("$expand"), "Media");
  assert.match(u.searchParams.get("$filter"), /ListingId eq 'MRD1'/);
  assert.equal((await c.getImage("https://media.example/x.jpg")).contentType, "image/jpeg");
  await assert.rejects(c.getImage("http://media.example/x.jpg"), (e) => e.code === "bad_url");
  await assert.rejects(c.getImage("https://media.example/bad-type"), (e) => e.code === "mls_media_type");
  assert.equal(new URL(buildPropertyUrl({ mode: "lookup", listingId: "1", expand: "Media", top: 5000 })).searchParams.get("$top"), "1000");
});

// ---------------------------------------------------------------- sync route + config
test("mls-sync: photo mirroring runs on cron only when IDX_PHOTO_SYNC/IDX_PUBLIC_ENABLED is on; owner can reimport", async () => {
  const client = { get: async () => ({ value: [rec("1")] }), ...fakeMlsClient() };
  const mk = (env) => {
    const { deps, redis } = presentDeps({ mls: { ok: true, token: "t", zips: ["60098"] }, mlsClient: client, env: { CRON_SECRET: "cron-test-value", ...env } });
    const blob = fakeBlob();
    deps.makeIdxBlob = () => blob;
    return { h: createMlsSyncHandler(deps), redis, blob };
  };
  const cron = (h) => { const res = mockRes(); return h(mockReq({ method: "GET", token: null, client: null, headers: { authorization: "Bearer cron-test-value" } }), res).then(() => res); };
  const off = mk({});
  const r1 = await cron(off.h);
  assert.equal(r1.statusCode, 200); assert.equal(r1.body.photos, undefined); assert.equal(off.blob.puts.length, 0);
  const on = mk({ IDX_PHOTO_SYNC: "1" });
  const r2 = await cron(on.h);
  assert.equal(r2.body.photos.mirrored, 1); assert.equal(on.blob.puts.length, 2);
  // owner-only actions
  const guest = mockRes(); await on.h(mockReq({ token: tokenFor("guest"), body: { action: "reimport" } }), guest);
  assert.equal(guest.statusCode, 403);
  const own = mockRes(); await on.h(mockReq({ body: { action: "reimport" } }), own);
  assert.equal(own.statusCode, 200);
  const st = JSON.parse(await on.redis.get("mls:state"));
  assert.equal(st.phase, "initial"); assert.equal(st.cursor, null);
  const ph = mockRes(); await off.h(mockReq({ body: { action: "photos" } }), ph);
  assert.equal(ph.body.photos.skipped, "idx_photo_sync_off");
});

test("toComp carries the IDX display fields; SELECT_FIELDS asks for them", () => {
  for (const f of ["ListOfficeName", "PublicRemarks", "MlgCanUse", "InternetEntireListingDisplayYN", "InternetAddressDisplayYN", "PhotosChangeTimestamp"]) assert.ok(SELECT_FIELDS.includes(f), f);
  const c = toComp(rec("1"));
  assert.equal(c.officeName, "Sample Office Realty"); assert.deepEqual(c.canUse, ["IDX", "VOW", "BO"]); assert.equal(c.remarks, "Sample remarks."); assert.equal(c.state, "IL");
  assert.equal(toComp(rec("1", { StandardStatus: "ComingSoon" })).status, "active", "CMA status mapping unchanged");
});

test("vercel.json: /homes rewrites to the gated function; MRED sync runs every 12 hours", () => {
  const v = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const rw = v.rewrites.map((r) => r.source);
  assert.ok(rw.includes("/homes/:agent") && rw.includes("/homes/:agent/:listing"));
  // Scoped to the /homes rewrites: vercel.json also carries the MCP
  // connector's well-known rewrites (docs/MCP_CONNECTOR.md).
  const homesRw = v.rewrites.filter((r) => r.source.startsWith("/homes"));
  assert.ok(homesRw.length === 2 && homesRw.every((r) => r.destination.startsWith("/api/idx?view=page")));
  assert.equal(v.crons.find((c) => c.path === "/api/mls-sync").schedule, "0 * * * *");
  assert.ok(!fs.existsSync(new URL("../public/homes.html", import.meta.url)), "no static copy that would bypass the flag");
});

// ---------------------------------------------------------------- map + share (IDX_MAP_ENABLED)
test("map flag: idxMapEnabled parses like the other IDX flags", () => {
  assert.equal(idxMapEnabled({}), false);
  assert.equal(idxMapEnabled({ IDX_MAP_ENABLED: "0" }), false);
  assert.equal(idxMapEnabled({ IDX_MAP_ENABLED: "1" }), true);
  assert.equal(idxMapEnabled({ IDX_MAP_ENABLED: "On" }), true);
});

test("toMapPin: coordinates only when the address may be shown; pin carries office + MLS #, no remarks", () => {
  const withCoords = toComp(rec("1", { Latitude: 42.3147, Longitude: -88.4487 }));
  const pin = toMapPin(withCoords);
  assert.equal(pin.id, "MRD1"); assert.equal(pin.lat, 42.3147); assert.equal(pin.lng, -88.4487);
  assert.equal(pin.office, "Sample Office Realty"); assert.equal(pin.price, 300000);
  assert.equal("remarks" in pin, false);
  assert.equal(toMapPin(toComp(rec("2", { Latitude: 42.3, Longitude: -88.4, InternetAddressDisplayYN: false }))), null, "address withheld -> no pin");
  assert.equal(toMapPin(toComp(rec("3"))), null, "no coordinates -> no pin");
});

test("mapPins: only filter-matching, coordinated, displayable records become pins", async () => {
  const redis = await seeded([
    rec("1", { Latitude: 42.31, Longitude: -88.44 }),
    rec("2", { Latitude: 42.32, Longitude: -88.45, ListPrice: 900000 }),
    rec("3", { Latitude: 42.33, Longitude: -88.46, StandardStatus: "Expired" }),
    rec("4", { Latitude: 42.34, Longitude: -88.47, InternetAddressDisplayYN: false }),
    rec("5"),
  ]);
  const { displayableCached } = await import("../lib/idx-public.js");
  const recs = await displayableCached(redis, ["60098"], { stamp: NOW - 3600000, nowMs: NOW });
  const all = mapPins(recs, {});
  assert.deepEqual(all.pins.map((p) => p.id).sort(), ["MRD1", "MRD2"], "expired + address-hidden + coordinate-less records excluded");
  const cheap = mapPins(recs, { max: "500000" });
  assert.deepEqual(cheap.pins.map((p) => p.id), ["MRD1"], "filters apply to pins too");
});

test("map endpoint: 404 while IDX_MAP_ENABLED is off; pins JSON when on; page carries Share + MapLibre only when on", async () => {
  const redis = await seeded([rec("1", { Latitude: 42.3147, Longitude: -88.4487 })]);
  const off = createIdxHandler(idxDeps(redis, { env: { IDX_PUBLIC_ENABLED: "1" } }));
  assert.equal((await hit(off, { query: { agent: "miguel-soza", map: "1" } })).statusCode, 404);
  const offPage = await page(off);
  assert.equal(offPage.statusCode, 200);
  assert.ok(!String(offPage.body).includes("unpkg.com/maplibre-gl"), "no map assets while the flag is off");
  assert.ok(String(offPage.body).includes('"mapEnabled":false'), "boot tells the page the map + share UI is off");

  const on = createIdxHandler(idxDeps(redis, { env: { IDX_PUBLIC_ENABLED: "1", IDX_MAP_ENABLED: "1" } }));
  const res = await hit(on, { query: { agent: "miguel-soza", map: "1" } });
  assert.equal(res.statusCode, 200);
  const body = typeof res.body === "string" ? JSON.parse(res.body) : res.body;
  assert.equal(body.pins.length, 1);
  assert.equal(body.pins[0].id, "MRD1");
  assert.equal(body.pins[0].office, "Sample Office Realty");
  const onPage = await page(on);
  assert.ok(String(onPage.body).includes("unpkg.com/maplibre-gl"), "map assets load when the flag is on");
  assert.ok(String(onPage.body).includes('"mapEnabled":true'), "boot tells the page the map + share UI is on");
  assert.ok(String(onPage.body).includes("tile.openstreetmap.org"), "free OSM tiles, no paid key");
});
