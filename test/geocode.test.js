// Geocoding for IDX map pins (lib/geocode.js) + the mls-sync geocode action.
// The MLS feed sends no coordinates for these records, so pins come from
// geocoding the street addresses with the Census geocoder. All data below
// is made up; the geocoder is a fake fetch. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAddress, censusGeocode, geocodeBatch, pickGeocodeCandidates, geoKey, GEO_MISS_TTL_MS } from "../lib/geocode.js";
import { readDisplayable, mapPins, clearDisplayCache } from "../lib/idx-public.js";
import { applyRecords, toComp, composeAddress, SELECT_FIELDS } from "../lib/mls-grid.js";
import { createMlsSyncHandler } from "../api/mls-sync.js";
import { PresentRedis, presentDeps, tokenFor } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";

const NOW = Date.parse("2026-12-08T15:00:00Z");
const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 300000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1800, YearBuilt: 1999,
  UnparsedAddress: `${k} Sample St`, City: "Exampleton", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: "2026-12-01T00:00:00.000Z", MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"],
  ListOfficeName: "Sample Office Realty", PublicRemarks: "Sample remarks.", PhotosCount: 0, PhotosChangeTimestamp: "2026-12-01T00:00:00Z",
  ...over,
});

// Fake Census geocoder: matches any address containing "Sample St" except
// "9 Sample St" (no match), throws for "Boom St".
function fakeFetch(url) {
  const address = new URL(url).searchParams.get("address") || "";
  if (address.includes("Boom")) return Promise.reject(new Error("network down"));
  const matches = address.includes("Sample St") && !address.includes("9 Sample")
    ? [{ coordinates: { x: -88.4, y: 42.3 } }] : [];
  return Promise.resolve({ ok: true, status: 200, json: async () => ({ result: { addressMatches: matches } }) });
}

test("buildAddress: full address used as-is, parts composed otherwise, null without a street", () => {
  assert.equal(buildAddress({ address: "1 Main St, Chicago, IL 60638", city: "Chicago", state: "IL", zip: "60638" }), "1 Main St, Chicago, IL 60638");
  assert.equal(buildAddress({ address: "1 Main St", city: "Chicago", state: "IL", zip: "60638" }), "1 Main St, Chicago, IL 60638");
  assert.equal(buildAddress({ address: "", city: "Chicago", zip: "60638" }), null);
  assert.equal(buildAddress(null), null);
});

test("censusGeocode: hit parses coordinates, no-match is null, HTTP failure throws", async () => {
  assert.deepEqual(await censusGeocode("1 Sample St, Exampleton, IL 60098", { fetchImpl: fakeFetch }), { lat: 42.3, lng: -88.4 });
  assert.equal(await censusGeocode("9 Sample St, Exampleton, IL 60098", { fetchImpl: fakeFetch }), null);
  await assert.rejects(censusGeocode("1 Boom St", { fetchImpl: fakeFetch }), /network down/);
  await assert.rejects(censusGeocode("1 Sample St", { fetchImpl: async () => ({ ok: false, status: 503 }) }), /census_geocoder_http_503/);
});

test("geocodeBatch fills side keys; readDisplayable + mapPins then pin the listing", async () => {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, [
    rec("1"),                                                        // geocoder hit
    rec("9"),                                                        // geocoder no-match
    rec("2", { InternetAddressDisplayYN: false }),                   // address hidden: never geocoded
    rec("3", { Latitude: 41.9, Longitude: -87.6 }),                  // feed coords already present
    rec("4", { UnparsedAddress: "4 Boom St" }),                      // transport error: no marker
  ], ["60098"]);
  const recs = await readDisplayable(redis, ["60098"]);
  assert.equal(recs.length, 5);

  const out = await geocodeBatch({ redis, recs, fetchImpl: fakeFetch, nowMs: NOW, limit: 40 });
  assert.equal(out.tried, 3);           // records 1, 9, 4 (2 hidden, 3 already has coords)
  assert.equal(out.hits, 1);
  assert.equal(out.misses, 1);
  assert.equal(out.errors, 1);
  assert.equal(out.remaining, 0);

  const hit = JSON.parse(await redis.get(geoKey("1")));
  assert.equal(hit.lat, 42.3); assert.equal(hit.lng, -88.4);
  const miss = JSON.parse(await redis.get(geoKey("9")));
  assert.equal(miss.miss, true);
  assert.equal(await redis.get(geoKey("2")), null);   // hidden address untouched
  assert.equal(await redis.get(geoKey("4")), null);   // error left unmarked for retry

  // The read path fills the record from the side key, and the map pins it.
  const after = await readDisplayable(redis, ["60098"]);
  const pins = mapPins(after, {});
  const ids = pins.pins.map((p) => p.id).sort();
  assert.deepEqual(ids, ["MRD1", "MRD3"]);

  // A second run right away tries only the errored record (fresh miss skipped).
  const again = await geocodeBatch({ redis, recs: after, fetchImpl: fakeFetch, nowMs: NOW + 1000, limit: 40 });
  assert.equal(again.tried, 1);
  // After the miss TTL, the unmatched listing is retried.
  const later = await pickGeocodeCandidates(redis, after, { nowMs: NOW + GEO_MISS_TTL_MS + 1, limit: 40 });
  assert.ok(later.candidates.some((c) => c.key === "9"));
});

test("composeAddress: street parts fill in when UnparsedAddress is empty; SELECT_FIELDS asks for them", () => {
  for (const f of ["StreetNumber", "StreetName", "StreetSuffix", "StreetDirPrefix", "StreetDirSuffix", "UnitNumber"]) assert.ok(SELECT_FIELDS.includes(f), f);
  assert.equal(composeAddress({ UnparsedAddress: "", StreetNumber: "4840", StreetName: "Luna", StreetSuffix: "Ave" }), "4840 Luna Ave");
  assert.equal(composeAddress({ UnparsedAddress: "", StreetNumber: "10", StreetDirPrefix: "N", StreetName: "State", StreetSuffix: "St", UnitNumber: "4B" }), "10 N State St #4B");
  assert.equal(composeAddress({ UnparsedAddress: "9 Full Address Rd", StreetName: "Ignored" }), "9 Full Address Rd");
  assert.equal(toComp(rec("7", { UnparsedAddress: "", StreetNumber: "7", StreetName: "Sample", StreetSuffix: "St" })).address, "7 Sample St");
});

test("mls-sync geopin action: refetches an address-less listing, then geocodes it", async () => {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, [rec("5", { UnparsedAddress: "" })], ["60098"]);
  const before = await readDisplayable(redis, ["60098"]);
  assert.equal(before[0].c.address, "");
  // The lookup returns the same listing with its street parts populated.
  const client = { lookupListing: async () => toComp(rec("5", { UnparsedAddress: "", StreetNumber: "5", StreetName: "Sample", StreetSuffix: "St" })) };
  const { deps } = presentDeps({ redis, mls: { ok: true, token: "t", zips: ["60098"] }, mlsClient: client, env: { IDX_MAP_ENABLED: "1" } });
  deps.fetchImpl = fakeFetch;
  deps.now = () => NOW;
  const h = createMlsSyncHandler(deps);
  const r = mockRes(); await h(mockReq({ body: { action: "geopin" } }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.geopin.refetched, 1);
  assert.equal(r.body.geopin.geo.hits, 1);
  const after = await readDisplayable(redis, ["60098"]);
  assert.equal(after[0].c.address, "5 Sample St");
  assert.equal(after[0].c.lat, 42.3);
  // Second run: the address is on file now, so nothing is refetched.
  const r2 = mockRes(); await h(mockReq({ body: { action: "geopin" } }), r2);
  assert.equal(r2.body.geopin.refetchTried, 0);
});

test("mls-sync geocode action: owner-only, gated on IDX_MAP_ENABLED", async () => {
  const redis = new PresentRedis();
  await applyRecords(redis, [rec("1")], ["60098"]);
  const mk = (env) => {
    const { deps } = presentDeps({ redis, mls: { ok: true, token: "t", zips: ["60098"] }, mlsClient: { get: async () => ({ value: [] }) }, env });
    deps.fetchImpl = fakeFetch;
    deps.now = () => NOW;
    return createMlsSyncHandler(deps);
  };
  const on = mk({ IDX_MAP_ENABLED: "1" });
  const r = mockRes(); await on(mockReq({ body: { action: "geocode" } }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.geo.hits, 1);
  const g = JSON.parse(await redis.get(geoKey("1")));
  assert.equal(g.lat, 42.3);

  const off = mk({});
  const r2 = mockRes(); await off(mockReq({ body: { action: "geocode" } }), r2);
  assert.equal(r2.body.geo.skipped, "idx_map_off");

  const guest = mockRes(); await on(mockReq({ token: tokenFor("guest"), body: { action: "geocode" } }), guest);
  assert.equal(guest.statusCode, 403);
});
