// Showing Tour Planner (api/tours.js + lib/tour-core.js + lib/tour-store.js).
// All data below is made up. No network, no AI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createToursHandler, publicTourView } from "../api/tours.js";
import { tourEnabled, haversineKm, estimateDriveMinutes, cleanStops, planRoute, buildSchedule, parseStartTime, DRIVE_MODEL_NOTE } from "../lib/tour-core.js";
import { applyRecords } from "../lib/mls-grid.js";
import { clearDisplayCache } from "../lib/idx-public.js";
import { upsertPerson, getActivity } from "../lib/crm-store.js";
import { PresentRedis, presentDeps, tokenFor, addAgent } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";

const NOW = Date.parse("2026-12-06T15:00:00Z");
const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 300000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1800, YearBuilt: 1999,
  UnparsedAddress: `${k} Sample St, Exampleton, IL 60098`, City: "Exampleton", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: "2026-12-01T00:00:00.000Z", MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"],
  ListOfficeName: "Sample Office Realty", PublicRemarks: "Sample remarks.", PhotosCount: 0,
  Latitude: 42.30 + Number(k) * 0.01, Longitude: -88.45,
  ...over,
});

async function seeded(records) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - 3600000 }));
  return redis;
}
function tourDeps(redis, { env = { TOUR_PLANNER_ENABLED: "1" }, now = NOW } = {}) {
  return presentDeps({ redis, env, now, mls: { ok: true, token: "t", zips: ["60098"] } }).deps;
}
async function hit(handler, { method = "POST", token = tokenFor("owner"), query = {}, body } = {}) {
  const res = mockRes();
  await handler(mockReq({ method, token, client: "closeassist-web", query, body }), res);
  return res;
}
const j = (res) => (typeof res.body === "string" ? JSON.parse(res.body) : res.body);

// ---------------------------------------------------------------- core math
test("core: haversine + drive estimates are sane and labeled as estimates", () => {
  const woodstock = { lat: 42.3147, lng: -88.4487 }, crystalLake = { lat: 42.2411, lng: -88.3162 };
  const km = haversineKm(woodstock, crystalLake);
  assert.ok(km > 12 && km < 16, `Woodstock->Crystal Lake ~13.7km, got ${km}`);
  assert.equal(estimateDriveMinutes(0), 0);
  assert.ok(estimateDriveMinutes(10) >= 15 && estimateDriveMinutes(10) <= 22);
  assert.ok(DRIVE_MODEL_NOTE.includes("estimates"));
  assert.equal(parseStartTime("9:05"), "09:05");
  assert.equal(parseStartTime("25:99", "10:00"), "10:00");
});

test("core: planRoute visits a scrambled line in order, start fixed, and never worsens with 2-opt", () => {
  const line = [0, 1, 2, 3, 4].map((i) => ({ listingId: `L${i}`, lat: 42 + i * 0.05, lng: -88.4 }));
  const scrambled = [line[3], line[0], line[4], line[1], line[2]];
  const ordered = planRoute(scrambled, { startId: "L0" });
  assert.deepEqual(ordered.map((s) => s.listingId), ["L0", "L1", "L2", "L3", "L4"]);
  assert.equal(ordered[0].legMinutes, 0);
  assert.ok(ordered[1].legMinutes > 0);
  const fromMiddle = planRoute(scrambled, { startId: "L2" });
  assert.equal(fromMiddle[0].listingId, "L2", "chosen start stays first");
  assert.equal(fromMiddle.length, 5);
});

test("core: buildSchedule stacks showings and drive legs", () => {
  const ordered = [
    { listingId: "A", legMinutes: 0 }, { listingId: "B", legMinutes: 12 }, { listingId: "C", legMinutes: 8 },
  ];
  const sc = buildSchedule(ordered, { startTime: "10:00", minutesPerShowing: 30 });
  assert.equal(sc.stops[0].arriveAt, "10:00 AM"); assert.equal(sc.stops[0].departAt, "10:30 AM");
  assert.equal(sc.stops[1].arriveAt, "10:42 AM"); assert.equal(sc.stops[1].departAt, "11:12 AM");
  assert.equal(sc.stops[2].arriveAt, "11:20 AM"); assert.equal(sc.endTime, "11:50 AM");
  assert.equal(sc.driveMinutes, 20); assert.equal(sc.showingMinutes, 90); assert.equal(sc.totalMinutes, 110);
});

test("core: cleanStops dedupes, caps, and splits out stops without coordinates", () => {
  const { stops, unroutable } = cleanStops([
    { listingId: "A", lat: 42, lng: -88 }, { listingId: "A", lat: 42, lng: -88 },
    { listingId: "B" }, { listingId: "C", lat: 42.1, lng: -88.1 },
  ]);
  assert.deepEqual(stops.map((s) => s.listingId), ["A", "C"]);
  assert.deepEqual(unroutable.map((s) => s.listingId), ["B"]);
});

// ---------------------------------------------------------------- handler
test("flag off: every route 404s while TOUR_PLANNER_ENABLED is unset", async () => {
  const redis = await seeded([rec("1")]);
  const h = createToursHandler(tourDeps(redis, { env: {} }));
  assert.equal((await hit(h, { body: { action: "bootstrap" } })).statusCode, 404);
  assert.equal((await hit(h, { method: "GET", token: null, query: { token: "x.y.z" } })).statusCode, 404);
  assert.equal(tourEnabled({ TOUR_PLANNER_ENABLED: "yes" }), true);
  assert.equal(tourEnabled({}), false);
});

test("guests can't use the planner; members can bootstrap", async () => {
  const redis = await seeded([rec("1")]);
  const h = createToursHandler(tourDeps(redis));
  assert.equal((await hit(h, { token: tokenFor("guest"), body: { action: "bootstrap" } })).statusCode, 403);
  const ok = await hit(h, { body: { action: "bootstrap" } });
  assert.equal(ok.statusCode, 200); assert.equal(j(ok).enabled, true);
});

test("search returns only IDX-displayable homes that have coordinates", async () => {
  const redis = await seeded([
    rec("1"), rec("2", { StandardStatus: "Expired" }), rec("3", { Latitude: null, Longitude: null }),
    rec("4", { MlgCanUse: ["VOW"] }),
  ]);
  const h = createToursHandler(tourDeps(redis));
  const res = await hit(h, { body: { action: "search", query: {} } });
  assert.equal(res.statusCode, 200);
  const body = j(res);
  assert.deepEqual(body.results.map((r) => r.id), ["MRD1"]);
  assert.equal(body.noCoords, 1);
  assert.equal(body.results[0].office, "Sample Office Realty");
});

test("plan + save: order is computed, the tour persists, and another account can't see it", async () => {
  const redis = await seeded([rec("1"), rec("2"), rec("3")]);
  const h = createToursHandler(tourDeps(redis));
  const plan = await hit(h, { body: { action: "plan", listingIds: ["MRD3", "MRD1", "MRD2"], startId: "MRD1", startTime: "13:00", minutesPerShowing: 30, date: "2026-12-12" } });
  assert.equal(plan.statusCode, 200);
  assert.deepEqual(j(plan).schedule.stops.map((s) => s.listingId), ["MRD1", "MRD2", "MRD3"]);
  assert.equal(j(plan).schedule.stops[0].arriveAt, "1:00 PM");

  const saved = await hit(h, { body: { action: "save", listingIds: ["MRD3", "MRD1", "MRD2"], startId: "MRD1", startTime: "13:00", minutesPerShowing: 30, date: "2026-12-12", title: "Saturday tour" } });
  assert.equal(saved.statusCode, 200);
  const tour = j(saved).tour;
  assert.equal(tour.title, "Saturday tour");
  assert.equal(tour.stops.length, 3);
  assert.equal(tour.stops[0].office, "Sample Office Realty");

  const list = await hit(h, { body: { action: "list" } });
  assert.equal(j(list).tours.length, 1);

  await addAgent(redis, "u_agent2", "active");
  const other = await hit(h, { token: tokenFor("u_agent2"), body: { action: "get", id: tour.id } });
  assert.equal(other.statusCode, 404, "tours are per-account");

  assert.equal((await hit(h, { body: { action: "delete", id: tour.id } })).statusCode, 200);
  assert.equal(j(await hit(h, { body: { action: "list" } })).tours.length, 0);
});

test("expired homes can't be planned; unknown ids are reported as missing", async () => {
  const redis = await seeded([rec("1"), rec("2", { StandardStatus: "Withdrawn" })]);
  const h = createToursHandler(tourDeps(redis));
  const res = await hit(h, { body: { action: "plan", listingIds: ["MRD1", "MRD2", "MRD999"], startTime: "10:00" } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(j(res).schedule.stops.map((s) => s.listingId), ["MRD1"]);
  assert.deepEqual(j(res).missing.sort(), ["MRD2", "MRD999"]);
});

test("attach: saving with a CRM person links the tour (crm:p:<id>) and logs an activity", async () => {
  const redis = await seeded([rec("1"), rec("2")]);
  const { person } = await upsertPerson(redis, { account: "owner", input: { name: "Test Buyer", email: "buyer@example.com" }, by: "owner", source: "test", nowMs: NOW });
  const h = createToursHandler(tourDeps(redis));
  const saved = await hit(h, { body: { action: "save", listingIds: ["MRD1", "MRD2"], startTime: "09:30", minutesPerShowing: 45, date: "2026-12-13", personId: person.id } });
  assert.equal(saved.statusCode, 200);
  assert.equal(j(saved).tour.personId, person.id);
  assert.equal(j(saved).tour.personName, "Test Buyer");
  assert.ok(await redis.get(`crm:p:${person.id}`), "person record lives at crm:p:<id>");
  const acts = await getActivity(redis, person.id);
  assert.ok(acts.some((a) => a.type === "tour" && /Showing tour planned/.test(a.text)), "activity logged on the person");
  const byPerson = await hit(h, { body: { action: "list", personId: person.id } });
  assert.equal(j(byPerson).tours.length, 1);
  const bad = await hit(h, { body: { action: "save", listingIds: ["MRD1"], personId: "zzzzzz" } });
  assert.equal(bad.statusCode, 400);
});

test("share: signed link serves the public view with office, MLS # and the MLS notices; bad tokens 404", async () => {
  const redis = await seeded([rec("1"), rec("2")]);
  const h = createToursHandler(tourDeps(redis));
  const saved = await hit(h, { body: { action: "save", listingIds: ["MRD1", "MRD2"], startTime: "10:00", minutesPerShowing: 30, date: "2026-12-13" } });
  const tour = j(saved).tour;
  const sh = await hit(h, { body: { action: "share", id: tour.id, days: 7 } });
  assert.equal(sh.statusCode, 200);
  const token = j(sh).token;
  const view = await hit(h, { method: "GET", token: null, query: { token } });
  assert.equal(view.statusCode, 200);
  const v = j(view);
  assert.equal(v.kind, "tour-view");
  assert.equal(v.stops.length, 2);
  assert.equal(v.stops[0].office, "Sample Office Realty");
  assert.equal(v.stops[0].listingId, "MRD1");
  assert.ok(v.notices.basedOn.includes("Based on information submitted to the MLS GRID as of"));
  assert.ok(v.notices.variousParticipants.includes("listed or sold by various participants"));
  assert.ok(v.driveNote.includes("estimates"));
  assert.equal((await hit(h, { method: "GET", token: null, query: { token: token + "x" } })).statusCode, 404);
  // revoke kills the link
  assert.equal((await hit(h, { body: { action: "revoke", shareId: j(sh).shareId } })).statusCode, 200);
  assert.equal((await hit(h, { method: "GET", token: null, query: { token } })).statusCode, 404);
});

test("publicTourView never leaks account internals", async () => {
  const redis = await seeded([rec("1")]);
  const h = createToursHandler(tourDeps(redis));
  const saved = await hit(h, { body: { action: "save", listingIds: ["MRD1"], startTime: "10:00", date: "2026-12-13" } });
  const v = publicTourView(j(saved).tour);
  assert.equal("account" in v, false);
  assert.equal(JSON.stringify(v).includes("owner"), false);
});
