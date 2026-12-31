// Weekly Seller Report. All data made up. No network, no MLS Grid call, no
// real email (fake/dry-run sender), no AI, no paid render.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createSellerReportHandler } from "../api/seller-report.js";
import { applyRecords } from "../lib/mls-grid.js";
import { runCma, median } from "../lib/cma.js";
import {
  sellerReportEnabled, weekOf, isTuesdayChicago, pricingCheck, detectChanges,
  DEFAULT_RADIUS_MILES, DEFAULT_SOLD_WINDOW_DAYS,
} from "../lib/seller-report.js";
import { renderReportHtml, renderReportText, SOURCE_LINE } from "../lib/seller-report-render.js";
import { planReportVideo } from "../lib/seller-report-video.js";
import { PresentRedis, presentDeps, tokenFor, addAgent, SECRET } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";

const TUE = Date.parse("2026-12-15T14:00:00Z");        // Tue 8:00 a.m. Chicago
const NEXT_TUE = Date.parse("2026-12-22T14:00:00Z");   // Tue Dec 22
const WED = Date.parse("2026-12-16T14:00:00Z");        // Wed Dec 16

const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential",
  PropertySubType: "Single Family Residence", ListPrice: 300000, OriginalListPrice: 111111,
  BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1800, YearBuilt: 1999,
  GarageSpaces: 2, UnparsedAddress: `${k} Sample St`, City: "Exampleton", StateOrProvince: "IL",
  PostalCode: "60098", ModificationTimestamp: "2026-12-14T00:00:00.000Z",
  MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"], ListOfficeName: "Sample Office Realty",
  PublicRemarks: "BROKER-ONLY-REMARK-TEXT", InternetEntireListingDisplayYN: true,
  InternetAddressDisplayYN: true, PhotosCount: 12,
  ...over,
});
const sold = (k, closeDate, closePrice, over = {}) => rec(k, {
  StandardStatus: "Closed", CloseDate: closeDate, ClosePrice: closePrice, DaysOnMarket: 42, ...over,
});

async function seeded(records, zips = ["60098"]) {
  const redis = new PresentRedis();
  await applyRecords(redis, records, zips);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: TUE - 3600000, count: records.length }));
  return redis;
}
function baseRecords() {
  return [
    rec("1001", { ListPrice: 305000 }),                                            // Miguel's listing
    rec("1002", { ListPrice: 299000, LivingArea: 1750 }),                          // comparable active
    rec("1003", { ListPrice: 315000, BedroomsTotal: 4, LivingArea: 2000 }),        // comparable active
    rec("1004", { StandardStatus: "Pending", ListPrice: 290000 }),                 // comparable pending
    sold("1005", "2026-11-20", 295000, { LivingArea: 1700, DaysOnMarket: 42 }),    // recent sale
    sold("1006", "2026-10-05", 310000, { LivingArea: 1900, DaysOnMarket: 30 }),    // recent sale
    sold("1007", "2026-08-01", 280000),                                            // outside 90-day window
    rec("1008", { BedroomsTotal: 6, LivingArea: 3200, ListPrice: 450000 }),        // not comparable
  ];
}
function fakeSender(mode = "dry_run") {
  const sent = [];
  return { sent, mode, async send(m) { sent.push(m); return { ok: true, mode }; } };
}
function handlerFor(redis, { env = {}, now = TUE, sender = fakeSender() } = {}) {
  const { deps } = presentDeps({ redis, env: { WEEKLY_SELLER_REPORT_ENABLED: "1", CRON_SECRET: "cs", ...env }, now });
  return { h: createSellerReportHandler({ ...deps, makeEmailSender: () => sender }), sender };
}
async function call(h, body, { token = tokenFor("owner"), method = "POST", headers } = {}) {
  const res = mockRes();
  await h(mockReq({ method, token, body, headers }), res);
  return res;
}
async function addSubject(h, over = {}) {
  const r = await call(h, { action: "add_listing", mlsNumber: "1001", sellerName: "Pat", sellerEmail: "pat@example.com", ...over });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  return r.body.listing;
}

// ------------------------------------------------------------------ 1. flag
test("1. flag off (unset/0/false): endpoint 404, cron GET skipped, defaults named", async () => {
  for (const v of [undefined, "", "0", "false", "no", "off"]) {
    assert.equal(sellerReportEnabled({ WEEKLY_SELLER_REPORT_ENABLED: v }), false, String(v));
  }
  for (const v of ["1", "true", "yes", "on", " TRUE "]) {
    assert.equal(sellerReportEnabled({ WEEKLY_SELLER_REPORT_ENABLED: v }), true, v);
  }
  assert.equal(DEFAULT_RADIUS_MILES, 1);
  assert.equal(DEFAULT_SOLD_WINDOW_DAYS, 90);
  const redis = await seeded(baseRecords());
  for (const env of [{}, { WEEKLY_SELLER_REPORT_ENABLED: "0" }, { WEEKLY_SELLER_REPORT_ENABLED: "false" }]) {
    const { deps } = presentDeps({ redis, env: { CRON_SECRET: "cs", ...env }, now: TUE });
    const h = createSellerReportHandler(deps);
    assert.equal((await call(h, { action: "config" })).statusCode, 404);
    assert.equal((await call(h, { action: "generate" })).statusCode, 404);
    const cron = await call(h, undefined, { token: null, method: "GET", headers: { authorization: "Bearer " + "cs" } });
    assert.equal(cron.statusCode, 200);
    assert.deepEqual(cron.body, { skipped: "seller_report_off" });
    const anon = await call(h, undefined, { token: null, method: "GET" });
    assert.equal(anon.statusCode, 404);
  }
  assert.equal(await redis.get("wsr:listings"), null, "nothing written while off");
});

// ------------------------------------------------------------- 2. owner-only
test("2. owner-only: guest/agent/signed-out refused; cron GET needs the bearer", async () => {
  const redis = await seeded(baseRecords());
  const { h } = handlerFor(redis);
  assert.equal((await call(h, { action: "config" }, { token: tokenFor("guest") })).statusCode, 403);
  await addAgent(redis, "u_a1");
  assert.equal((await call(h, { action: "config" }, { token: tokenFor("u_a1") })).statusCode, 403);
  assert.equal((await call(h, { action: "config" }, { token: null })).statusCode, 401);
  assert.equal((await call(h, { action: "config" })).statusCode, 200);
  const noBearer = await call(h, undefined, { token: null, method: "GET" });
  assert.equal(noBearer.statusCode, 405);
  const wrong = await call(h, undefined, { token: null, method: "GET", headers: { authorization: "Bearer " + "nope" } });
  assert.equal(wrong.statusCode, 405);
  const cron = await call(h, undefined, { token: null, method: "GET", headers: { authorization: "Bearer " + "cs" } });
  assert.equal(cron.statusCode, 200);
});

// ------------------------------------------------------------- 3. listings
test("3. add by MLS # finds it in the replica, rejects unknown; pause/remove work", async () => {
  const redis = await seeded([...baseRecords(), rec("key-9", { ListingId: "MRD1009" })]);
  const { h } = handlerFor(redis);
  const entry = await addSubject(h);
  assert.equal(entry.listingId, "MRD1001");
  assert.equal(entry.zip, "60098");
  assert.equal(entry.radiusMiles, 1);
  assert.equal(entry.soldWindowDays, 90);
  const dup = await call(h, { action: "add_listing", mlsNumber: "MRD1001" });
  assert.equal(dup.statusCode, 409);
  const unknown = await call(h, { action: "add_listing", mlsNumber: "99999999" });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.body.code, "not_in_replica");
  // ListingKey is not the MLS # here: found by scanning the supplied ZIP.
  const byZip = await call(h, { action: "add_listing", mlsNumber: "1009", zip: "60098" });
  assert.equal(byZip.statusCode, 200, JSON.stringify(byZip.body));
  assert.equal(byZip.body.listing.replicaId, "key-9");
  const paused = await call(h, { action: "update_listing", listingId: "MRD1001", paused: true });
  assert.equal(paused.body.listing.paused, true);
  const genPaused = await call(h, { action: "generate", listingId: "MRD1001" });
  assert.equal(genPaused.statusCode, 409);
  await call(h, { action: "update_listing", listingId: "MRD1001", paused: false });
  const removed = await call(h, { action: "remove_listing", listingId: "MRD1009" });
  assert.equal(removed.statusCode, 200);
  const list = await call(h, { action: "listings" });
  assert.deepEqual(list.body.listings.map((l) => l.listingId), ["MRD1001"]);
});

// ---------------------------------------------------------- 4. first report
test("4. first report: no snapshot, competition labeled Current competition", async () => {
  const redis = await seeded(baseRecords());
  const { h } = handlerFor(redis);
  await addSubject(h);
  const gen = await call(h, { action: "generate", listingId: "MRD1001" });
  assert.equal(gen.statusCode, 200, JSON.stringify(gen.body));
  const report = gen.body.report;
  assert.equal(report.week, "2026-12-15");
  assert.equal(report.status, "draft");
  assert.equal(report.competition.firstReport, true);
  assert.deepEqual(report.competition.currentActives.map((c) => c.listingId).sort(), ["MRD1002", "MRD1003"]);
  assert.equal(report.competition.newActives.length, 0);
  const preview = await call(h, { action: "preview", listingId: "MRD1001" });
  assert.ok(preview.body.html.includes("Current competition"));
  assert.ok(preview.body.text.includes("first weekly report"));
  assert.ok(!preview.body.text.includes("1001 Sample St — $305,000\n- 1001"), "subject not its own competition");
  const snap = JSON.parse(await redis.get("wsr:snap:MRD1001"));
  assert.equal(snap.week, "2026-12-15");
  assert.ok(snap.items["1002"] && snap.items["1004"], "snapshot holds comparable actives+pendings");
  assert.ok(!snap.items["1001"], "subject not in snapshot");
});

// --------------------------------------------------------- 5. second report
test("5. second report detects new active, price change, newly pending once; subject excluded", async () => {
  const redis = await seeded(baseRecords());
  const { h } = handlerFor(redis);
  await addSubject(h);
  await call(h, { action: "generate", listingId: "MRD1001" });
  // Week 2 replica: 1010 is new, 1002 dropped price, 1003 went pending.
  await applyRecords(redis, [
    rec("1010", { ListPrice: 301000 }),
    rec("1002", { ListPrice: 289000, LivingArea: 1750 }),
    rec("1003", { StandardStatus: "Pending", ListPrice: 315000, BedroomsTotal: 4, LivingArea: 2000 }),
  ], ["60098"]);
  const { h: h2 } = handlerFor(redis, { now: NEXT_TUE });
  const gen = await call(h2, { action: "generate", listingId: "MRD1001" });
  const c = gen.body.report.competition;
  assert.equal(gen.body.report.week, "2026-12-22");
  assert.equal(c.firstReport, false);
  assert.equal(c.sinceWeek, "2026-12-15");
  assert.deepEqual(c.newActives.map((x) => x.listingId), ["MRD1010"]);
  assert.deepEqual(c.priceChanges.map((x) => [x.listingId, x.fromPrice, x.toPrice]), [["MRD1002", 299000, 289000]]);
  assert.deepEqual(c.newlyPending.map((x) => x.listingId), ["MRD1003"]);
  const allIds = [...c.newActives, ...c.priceChanges, ...c.newlyPending].map((x) => x.listingId);
  assert.ok(!allIds.includes("MRD1001"), "subject never its own competition");
  // Regenerating inside the same week keeps the same detection (base preserved).
  const again = await call(h2, { action: "generate", listingId: "MRD1001" });
  assert.deepEqual(again.body.report.competition.newActives.map((x) => x.listingId), ["MRD1010"]);
  assert.deepEqual(again.body.report.competition.priceChanges.map((x) => x.listingId), ["MRD1002"]);
  // Pure detector: unchanged set produces no events.
  const items = { a: { listingId: "MRDa", status: "active", listPrice: 1 } };
  const none = detectChanges(items, [{ id: "a", listingId: "MRDa", status: "active", listPrice: 1 }]);
  assert.equal(none.newActives.length + none.priceChanges.length + none.newlyPending.length, 0);
});

// ------------------------------------------------------------------ 6. area
test("6. radius used when coordinates exist; ZIP (+extra ZIPs) fallback otherwise; report says which", async () => {
  const redis = await seeded([
    rec("2001", { PostalCode: "60098", Latitude: 42.0, Longitude: -88.0, ListPrice: 305000 }),
    rec("2002", { PostalCode: "60098", Latitude: 42.005, Longitude: -88.0, ListPrice: 299000 }), // ~0.35 mi
    rec("2003", { PostalCode: "60098", Latitude: 42.05, Longitude: -88.0, ListPrice: 298000 }),  // ~3.5 mi, same ZIP
    rec("3001", { PostalCode: "60100", ListPrice: 305000 }),                                       // no coords
    rec("3002", { PostalCode: "60101", ListPrice: 299000 }),                                       // extra ZIP
    rec("3003", { PostalCode: "60102", ListPrice: 297000 }),                                       // other ZIP
  ], ["60098", "60100", "60101", "60102"]);
  const { h } = handlerFor(redis);
  await call(h, { action: "add_listing", mlsNumber: "2001" });
  const r1 = (await call(h, { action: "generate", listingId: "MRD2001" })).body.report;
  assert.equal(r1.area.mode, "radius");
  assert.deepEqual(r1.competition.currentActives.map((c) => c.listingId), ["MRD2002"], "far same-ZIP home excluded by radius");
  const p1 = await call(h, { action: "preview", listingId: "MRD2001" });
  assert.ok(p1.body.text.includes("within 1 mile"), p1.body.text.slice(0, 400));

  await call(h, { action: "add_listing", mlsNumber: "3001", zip: "60100", extraZips: ["60101"] });
  const r2 = (await call(h, { action: "generate", listingId: "MRD3001" })).body.report;
  assert.equal(r2.area.mode, "zip");
  assert.deepEqual(r2.area.zips, ["60100", "60101"]);
  assert.deepEqual(r2.competition.currentActives.map((c) => c.listingId), ["MRD3002"], "extra ZIP in, other ZIP out");
  const p2 = await call(h, { action: "preview", listingId: "MRD3001" });
  assert.ok(p2.body.text.includes("ZIP 60100, 60101"));
  assert.ok(p2.body.text.includes("No map coordinates"));
});

// ----------------------------------------------------------------- 7. solds
test("7. solds inside window only, with close price/date/DOM/$sqft; concessions honest + typed", async () => {
  const redis = await seeded(baseRecords());
  const { h } = handlerFor(redis);
  await addSubject(h);
  const report = (await call(h, { action: "generate", listingId: "MRD1001" })).body.report;
  assert.deepEqual(report.sales.map((s) => s.listingId), ["MRD1005", "MRD1006"], "90-day window, newest first");
  const s = report.sales[0];
  assert.equal(s.closePrice, 295000);
  assert.equal(s.closeDate, "2026-11-20");
  assert.equal(s.dom, 42);
  assert.equal(s.ppsf, Math.round((295000 / 1700) * 100) / 100);
  assert.equal(s.concession, null);
  const preview = await call(h, { action: "preview", listingId: "MRD1001" });
  assert.ok(preview.body.text.includes("Concessions: not in our MLS data"));
  assert.ok(preview.body.text.includes("42 days on market"));
  const saved = await call(h, {
    action: "save_notes", listingId: "MRD1001",
    concessions: { 1005: "$5,000 toward buyer's closing costs" },
  });
  assert.equal(saved.body.report.sales[0].concession, "$5,000 toward buyer's closing costs");
  const preview2 = await call(h, { action: "preview", listingId: "MRD1001" });
  assert.ok(preview2.body.text.includes("$5,000 toward buyer's closing costs (confirmed by Miguel)"));
});

// --------------------------------------------------------------- 8. pricing
test("8. pricing check matches runCma/medians; no-sqft listing gets price-only check", async () => {
  const view = (id, status, price, sqft) => ({
    id, listingId: `MRD${id}`, status, listPrice: status === "sold" ? price + 5000 : price,
    closePrice: status === "sold" ? price : null, closeDate: status === "sold" ? "2026-11-01" : null,
    sqft, beds: 3, bathsFull: 2, bathsHalf: 0, garage: 2, yearBuilt: 2000, lotSqft: 8000,
    dom: 30, ppsf: Math.round((price / sqft) * 100) / 100, distanceMiles: null,
  });
  const subject = { address: "1 Sample St", sqft: 1800, beds: 3, bathsFull: 2, bathsHalf: 1, listPrice: 305000, garage: 2, yearBuilt: 1999, lotSqft: 8000 };
  const actives = [view("a1", "active", 299000, 1750), view("a2", "active", 315000, 2000)];
  const pendings = [view("p1", "pending", 290000, 1800)];
  const solds = [view("s1", "sold", 295000, 1700), view("s2", "sold", 310000, 1900), view("s3", "sold", 300000, 1800)];
  const pricing = pricingCheck({ subject, actives, pendings, solds });
  const expected = runCma({ subject, comps: [...solds, ...pendings, ...actives] });
  assert.deepEqual(pricing.cma.range, expected.range);
  assert.equal(pricing.actives.medianPrice, median([299000, 315000]));
  assert.equal(pricing.solds.medianPrice, median([295000, 310000, 300000]));
  assert.equal(pricing.subjectPpsf, Math.round((305000 / 1800) * 100) / 100);
  assert.ok(pricing.disclaimer.en.includes("not an appraisal"));

  const noSqft = pricingCheck({ subject: { ...subject, sqft: null }, actives, pendings, solds });
  assert.equal(noSqft.ppsfAvailable, false);
  assert.equal(noSqft.subjectPpsf, null);
  assert.equal(noSqft.actives.medianPpsf, null);
  assert.equal(noSqft.actives.medianPrice, 307000);
  assert.equal(noSqft.cma, null);
  assert.equal(noSqft.cmaUnavailableReason, "no_sqft");

  // Integration: report pricing carries the same numbers.
  const redis = await seeded(baseRecords());
  const { h } = handlerFor(redis);
  await addSubject(h);
  const report = (await call(h, { action: "generate", listingId: "MRD1001" })).body.report;
  assert.equal(report.pricing.subjectPrice, 305000);
  assert.equal(report.pricing.actives.count, 2);
  assert.equal(report.pricing.solds.count, 2);
  assert.ok(report.pricing.cma && report.pricing.cma.range, "CMA range present");
});

// -------------------------------------------------------------- 9. approval
test("9. export/send refuse a draft; editing an approved report returns it to draft", async () => {
  const redis = await seeded(baseRecords());
  const { h, sender } = handlerFor(redis);
  await addSubject(h);
  await call(h, { action: "generate", listingId: "MRD1001" });
  assert.equal((await call(h, { action: "export", listingId: "MRD1001" })).statusCode, 409);
  assert.equal((await call(h, { action: "send", listingId: "MRD1001" })).statusCode, 409);
  assert.equal(sender.sent.length, 0);
  const approved = await call(h, { action: "approve", listingId: "MRD1001" });
  assert.equal(approved.body.report.status, "approved");
  assert.ok(approved.body.report.approvedAt);
  const exported = await call(h, { action: "export", listingId: "MRD1001" });
  assert.equal(exported.statusCode, 200);
  assert.ok(exported.body.html.startsWith("<!DOCTYPE html>"));
  assert.ok(exported.body.text.includes("Pricing check"));
  const edited = await call(h, { action: "save_notes", listingId: "MRD1001", notes: "Paint the front door." });
  assert.equal(edited.body.report.status, "draft");
  assert.equal(edited.body.report.approvedAt, null);
  assert.equal((await call(h, { action: "export", listingId: "MRD1001" })).statusCode, 409);
  // Regenerate cannot overwrite an approved report either.
  await call(h, { action: "approve", listingId: "MRD1001" });
  assert.equal((await call(h, { action: "generate", listingId: "MRD1001" })).statusCode, 409);
});

// ------------------------------------------------------------------ 10. send
test("10. send only on explicit action for approved report; dry-run leaves nothing; generate/cron never send", async () => {
  const redis = await seeded(baseRecords());
  const { h, sender } = handlerFor(redis);
  await addSubject(h);
  await call(h, { action: "generate", listingId: "MRD1001" });
  assert.equal(sender.sent.length, 0, "generate sends nothing");
  await call(h, { action: "approve", listingId: "MRD1001" });
  const sent = await call(h, { action: "send", listingId: "MRD1001" });
  assert.equal(sent.statusCode, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.dryRun, true);
  assert.equal(sent.body.report.status, "sent");
  assert.equal(sent.body.report.sendDryRun, true);
  assert.ok(sent.body.report.sentAt);
  assert.equal(sender.sent.length, 1);
  assert.equal(sender.sent[0].to, "pat@example.com");
  assert.ok(sender.sent[0].html.includes(SOURCE_LINE));
  // A dry-run send may be repeated explicitly once email is configured.
  const { h: hReal, sender: realSender } = handlerFor(redis, { sender: fakeSender("resend") });
  const resent = await call(hReal, { action: "send", listingId: "MRD1001" });
  assert.equal(resent.statusCode, 200);
  assert.equal(resent.body.dryRun, false);
  assert.equal(realSender.sent.length, 1);
  // A real send cannot be repeated.
  assert.equal((await call(hReal, { action: "send", listingId: "MRD1001" })).statusCode, 409);
  assert.equal(realSender.sent.length, 1);
  // No seller email saved -> refused before any sender call.
  const redis2 = await seeded(baseRecords());
  const { h: h2, sender: s2 } = handlerFor(redis2);
  await call(h2, { action: "add_listing", mlsNumber: "1001" });
  await call(h2, { action: "generate", listingId: "MRD1001" });
  await call(h2, { action: "approve", listingId: "MRD1001" });
  assert.equal((await call(h2, { action: "send", listingId: "MRD1001" })).statusCode, 400);
  assert.equal(s2.sent.length, 0);
});

// ------------------------------------------------------------- 11. scheduled
test("11. scheduled run builds drafts only, only on a Tuesday in America/Chicago", async () => {
  assert.equal(isTuesdayChicago(TUE), true);
  assert.equal(isTuesdayChicago(WED), false);
  assert.equal(weekOf(WED), "2026-12-15");
  const redis = await seeded(baseRecords());
  const { h, sender } = handlerFor(redis);
  await addSubject(h);
  const { h: hWed } = handlerFor(redis, { now: WED });
  const wed = await call(hWed, undefined, { token: null, method: "GET", headers: { authorization: "Bearer " + "cs" } });
  assert.deepEqual(wed.body.skipped, "not_tuesday");
  assert.equal(await redis.get("wsr:report:MRD1001:2026-12-15"), null);
  const tue = await call(h, undefined, { token: null, method: "GET", headers: { authorization: "Bearer " + "cs" } });
  assert.equal(tue.statusCode, 200);
  assert.equal(tue.body.generated.length, 1);
  const report = JSON.parse(await redis.get("wsr:report:MRD1001:2026-12-15"));
  assert.equal(report.status, "draft", "scheduled run never approves");
  assert.equal(report.generatedBy, "scheduled");
  assert.equal(sender.sent.length, 0, "scheduled run never sends");
  const again = await call(h, undefined, { token: null, method: "GET", headers: { authorization: "Bearer " + "cs" } });
  assert.deepEqual(again.body.skipped, [{ listingId: "MRD1001", reason: "already_generated" }]);
  const status = await call(h, { action: "status" });
  assert.equal(status.body.state.week, "2026-12-15");
});

// ------------------------------------------------------------- 12. rendering
test("12. rendering: source line, data-updated, notes escaped, no broker-only fields, ES labels", async () => {
  const redis = await seeded(baseRecords());
  const { h } = handlerFor(redis);
  await addSubject(h, { lang: "es" });
  await call(h, { action: "generate", listingId: "MRD1001" });
  await call(h, { action: "save_notes", listingId: "MRD1001", notes: "<script>alert(1)</script> Pintar la puerta & el cerco." });
  const preview = await call(h, { action: "preview", listingId: "MRD1001" });
  assert.ok(preview.body.html.includes(SOURCE_LINE));
  assert.ok(preview.body.html.includes("Datos del MLS actualizados"));
  assert.ok(preview.body.html.includes("Competencia actual"));
  assert.ok(preview.body.html.includes("&lt;script&gt;"), "notes escaped");
  assert.ok(!preview.body.html.includes("<script>alert"), "no raw script");
  for (const bad of ["BROKER-ONLY-REMARK-TEXT", "111111", "PublicRemarks", "canUse", "internetDisplay", "photosCount"]) {
    assert.ok(!preview.body.html.includes(bad), `html must not contain ${bad}`);
    assert.ok(!preview.body.text.includes(bad), `text must not contain ${bad}`);
  }
  const report = preview.body.report;
  const en = renderReportText({ ...report, lang: "en" }, { agent: { name: "Miguel Soza", brokerage: "Keller Williams ONEChicago" } });
  assert.ok(en.includes("MLS data last updated:"));
  assert.ok(en.includes("Are we priced to sell your house, or your neighbors'?"));
  const html = renderReportHtml(report, { printable: true });
  assert.ok(html.includes('lang="es"'));
});

// ------------------------------------------------------------ 13. video stub
test("13. phase 2 stub: planReportVideo on approved report, calls no provider", async () => {
  const redis = await seeded(baseRecords());
  const { h } = handlerFor(redis);
  await addSubject(h);
  await call(h, { action: "generate", listingId: "MRD1001" });
  const draft = (await call(h, { action: "get", listingId: "MRD1001" })).body.report;
  assert.throws(() => planReportVideo(draft), /Approve the report/);
  assert.equal((await call(h, { action: "video_plan", listingId: "MRD1001" })).statusCode, 409);
  await call(h, { action: "save_notes", listingId: "MRD1001", notes: "Paint the front door." });
  await call(h, { action: "approve", listingId: "MRD1001" });
  const approved = (await call(h, { action: "get", listingId: "MRD1001" })).body.report;
  const plan = planReportVideo(approved);
  assert.equal(plan.status, "planned");
  assert.equal(plan.phase, 2);
  assert.equal(plan.providerCalls, 0);
  assert.deepEqual(plan.slides.map((s) => s.id), ["title", "competition", "sales", "concessions", "notes", "pricing", "closing"]);
  assert.ok(plan.narrationScript.includes("Paint the front door."));
  assert.ok(plan.estimatedSeconds > 0);
  const viaApi = await call(h, { action: "video_plan", listingId: "MRD1001" });
  assert.equal(viaApi.statusCode, 200);
  const src = fs.readFileSync(new URL("../lib/seller-report-video.js", import.meta.url), "utf8");
  assert.ok(!/from\s+["']\.\/(video-studio-providers|video-compose|slide-tour|gemini)/.test(src), "stub imports no provider/renderer");
  assert.ok(!/\bfetch\s*\(/.test(src), "stub makes no network call");
});

// --------------------------------------------------------------- source guard
test("feature reads replica only: no MLS Grid token/client, no AI, in new server files", () => {
  for (const f of ["../api/seller-report.js", "../lib/seller-report.js", "../lib/seller-report-render.js", "../lib/seller-report-video.js"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!/MLSGRID_TOKEN|makeMlsClient|lookupListing|anthropic|openai|gemini/i.test(src), f);
  }
  const page = fs.readFileSync(new URL("../public/seller-report.html", import.meta.url), "utf8");
  assert.ok(page.includes("Coming in phase 2"));
  assert.ok(page.includes("disabled"), "Make video button disabled");
  assert.ok(page.includes("WEEKLY_SELLER_REPORT_ENABLED"), "page names the flag when off");
  assert.ok(page.includes("closeassist-token"), "same login as other tool pages");
});
