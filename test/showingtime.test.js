// ShowingTime layer on the Tour Planner (api/tours.js st* actions +
// lib/showingtime.js + lib/st-store.js). Made-up data only. ShowingTime
// has no public API: nothing here submits anything to ShowingTime, and
// no password field exists anywhere in the layer.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createToursHandler } from "../api/tours.js";
import { showingtimeEnabled, cleanConnection, buildRequestPayload, buildTourIcs, SHOWINGTIME_URL } from "../lib/showingtime.js";
import { applyRecords } from "../lib/mls-grid.js";
import { clearDisplayCache } from "../lib/idx-public.js";
import { PresentRedis, presentDeps, tokenFor, addAgent } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";

const NOW = Date.parse("2026-12-06T15:00:00Z");
const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 300000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1800, YearBuilt: 1999,
  UnparsedAddress: `${k} Sample St, Exampleton, IL 60098`, City: "Exampleton", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: "2026-12-01T00:00:00.000Z", MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"],
  ListOfficeName: "Sample Office Realty", PublicRemarks: "x", PhotosCount: 0,
  Latitude: 42.30 + Number(k) * 0.01, Longitude: -88.45, ...over,
});
async function seeded(records) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - 3600000 }));
  return redis;
}
function deps(redis, env = { TOUR_PLANNER_ENABLED: "1", SHOWINGTIME_ENABLED: "1" }) {
  return presentDeps({ redis, env, now: NOW, mls: { ok: true, token: "t", zips: ["60098"] } }).deps;
}
async function hit(handler, { token = tokenFor("owner"), body } = {}) {
  const res = mockRes();
  await handler(mockReq({ method: "POST", token, client: "closeassist-web", body }), res);
  return res;
}
const j = (res) => (typeof res.body === "string" ? JSON.parse(res.body) : res.body);

async function savedTour(h) {
  const saved = await hit(h, { body: { action: "save", listingIds: ["MRD1", "MRD2"], startTime: "10:00", minutesPerShowing: 30, date: "2026-12-12" } });
  assert.equal(saved.statusCode, 200);
  return j(saved).tour;
}
async function connected(h) {
  const c = await hit(h, { body: { action: "stConnect", connection: { name: "Miguel Soza", email: "msoza@example.com", phone: "7735550100", mlsId: "1016971" } } });
  assert.equal(c.statusCode, 200);
  return j(c).connection;
}

// ---------------------------------------------------------------- pure layer
test("flag + connection: parses flag, validates email, and the shape has no password field", () => {
  assert.equal(showingtimeEnabled({}), false);
  assert.equal(showingtimeEnabled({ SHOWINGTIME_ENABLED: "1" }), true);
  const bad = cleanConnection({ email: "not-an-email" });
  assert.equal(bad.ok, false);
  const ok = cleanConnection({ email: "Agent@Example.com", name: "A", mlsId: "1016971" }, NOW);
  assert.equal(ok.ok, true);
  assert.equal(ok.connection.email, "agent@example.com");
  assert.equal("password" in ok.connection, false);
  assert.equal(SHOWINGTIME_URL, "https://app.showingtime.com");
});

test("payload: one structured request per stop with the tour's exact window and the client name", () => {
  const tour = { id: "t_1", date: "2026-12-12", personName: "Garcia Family", agentName: "Miguel Soza", stops: [] };
  const stop = { listingId: "MRD1", street: "1 Main St", city: "Woodstock", state: "IL", zip: "60098", office: "Sample Office Realty", price: 305000, arriveAt: "10:00 AM", departAt: "10:30 AM" };
  const p = buildRequestPayload(tour, stop, { name: "Miguel Soza", email: "m@example.com", phone: "773", mlsId: "1016971" }, NOW);
  assert.equal(p.listingId, "MRD1");
  assert.equal(p.windowLabel, "2026-12-12 · 10:00 AM – 10:30 AM");
  assert.equal(p.clientName, "Garcia Family");
  assert.equal(p.agent.mlsId, "1016971");
  assert.equal(p.status, "prepared");
});

test("ics: one VEVENT per stop with local times, MLS # and status in the description", () => {
  const tour = { id: "t_1", date: "2026-12-12", personName: "", stops: [
    { listingId: "MRD1", street: "1 Main St", city: "Woodstock", state: "IL", zip: "60098", office: "Sample Office Realty", arriveAt: "10:00 AM", departAt: "10:30 AM" },
    { listingId: "MRD2", street: "2 Oak St", city: "Woodstock", state: "IL", zip: "60098", office: "Sample Office Realty", arriveAt: "11:03 AM", departAt: "11:33 AM" },
  ] };
  const ics = buildTourIcs(tour, { MRD1: { status: "confirmed", confirmationCode: "ST-123" } }, NOW);
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 2);
  assert.ok(ics.includes("DTSTART:20261212T100000"));
  assert.ok(ics.includes("DTEND:20261212T113300"));
  assert.ok(ics.includes("MLS #MRD1"));
  assert.ok(ics.includes("Confirmation ST-123"));
});

// ---------------------------------------------------------------- handler
test("layer off: stStatus reports disabled and the other st actions 404", async () => {
  const redis = await seeded([rec("1")]);
  const h = createToursHandler(deps(redis, { TOUR_PLANNER_ENABLED: "1" }));
  const st = await hit(h, { body: { action: "stStatus" } });
  assert.equal(st.statusCode, 200); assert.equal(j(st).enabled, false);
  assert.equal((await hit(h, { body: { action: "stConnect", connection: { email: "a@b.com" } } })).statusCode, 404);
});

test("connect -> prepare -> track: requests carry windows, statuses update, confirmed work is not clobbered", async () => {
  const redis = await seeded([rec("1"), rec("2")]);
  const h = createToursHandler(deps(redis));
  const tour = await savedTour(h);

  // prepare before connecting is refused with a clear code
  const early = await hit(h, { body: { action: "stPrepare", id: tour.id } });
  assert.equal(early.statusCode, 400); assert.equal(j(early).code, "st_not_connected");

  await connected(h);
  const st = await hit(h, { body: { action: "stStatus" } });
  assert.equal(j(st).connected, true); assert.equal(j(st).connection.mlsId, "1016971");

  const prep = await hit(h, { body: { action: "stPrepare", id: tour.id } });
  assert.equal(prep.statusCode, 200);
  const reqs = j(prep).requests;
  assert.equal(reqs.length, 2);
  assert.equal(reqs[0].status, "prepared");
  assert.ok(reqs[0].windowLabel.startsWith("2026-12-12 · 10:00 AM"));

  const upd = await hit(h, { body: { action: "stSetStatus", id: tour.id, listingId: "MRD1", status: "confirmed", confirmationCode: "ST-999" } });
  assert.equal(upd.statusCode, 200);
  assert.equal(j(upd).request.confirmationCode, "ST-999");

  // re-preparing must not reset the confirmed request
  const prep2 = await hit(h, { body: { action: "stPrepare", id: tour.id } });
  const first = j(prep2).requests.find((r) => r.listingId === "MRD1");
  assert.equal(first.status, "confirmed"); assert.equal(first.confirmationCode, "ST-999");

  const bad = await hit(h, { body: { action: "stSetStatus", id: tour.id, listingId: "MRD1", status: "teleported" } });
  assert.equal(bad.statusCode, 400);

  const ics = await hit(h, { body: { action: "stIcs", id: tour.id } });
  assert.equal(ics.statusCode, 200);
  assert.ok(j(ics).ics.includes("Confirmation ST-999"));
  assert.equal(j(ics).filename, "showing-tour-2026-12-12.ics");

  // disconnect clears the identity
  await hit(h, { body: { action: "stDisconnect" } });
  assert.equal(j(await hit(h, { body: { action: "stStatus" } })).connected, false);
});

test("requests are per-account: another agent can't prepare or read requests on someone else's tour", async () => {
  const redis = await seeded([rec("1")]);
  const h = createToursHandler(deps(redis));
  const tour = await savedTour(h);
  await connected(h);
  await addAgent(redis, "u_agent2", "active");
  const other = await hit(h, { token: tokenFor("u_agent2"), body: { action: "stPrepare", id: tour.id } });
  assert.equal(other.statusCode, 404);
  const guest = await hit(h, { token: tokenFor("guest"), body: { action: "stStatus" } });
  assert.equal(guest.statusCode, 403);
});

test("no credential surface: the layer's sources contain no ShowingTime password handling", () => {
  const src = fs.readFileSync(new URL("../lib/showingtime.js", import.meta.url), "utf8")
    + fs.readFileSync(new URL("../lib/st-store.js", import.meta.url), "utf8");
  assert.ok(!/password\s*[:=]/i.test(src.replace(/NO password|no password|password field/g, "")), "no password is read or stored");
  assert.ok(!/fetch\(|https?\.request|axios/i.test(src), "nothing calls ShowingTime's site from the server");
});
