import { test } from "node:test";
import assert from "node:assert/strict";
import { createMlsClient, startBackfill, backfillRun, getBackfillState, getSyncState, API_BASE } from "../lib/mls-grid.js";
import { PresentRedis } from "./present-helpers.js";

const filterOf = (url) => decodeURIComponent(new URL(url).searchParams.get("$filter"));
const rec = (k, over = {}) => ({ ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", ListPrice: 305000, LivingArea: 1800, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 0, PostalCode: "60638", UnparsedAddress: `${k} Main St`, ModificationTimestamp: `2026-11-0${k}T00:00:00.000Z`, MlgCanView: true, MlgCanUse: ["IDX"], ListOfficeName: "Test Office", ...over });
function fakeFetch(pages) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const p = typeof pages === "function" ? pages(url, calls.length) : pages[calls.length - 1];
    if (p && p.status) return { ok: p.status < 400, status: p.status, json: async () => ({}), text: async () => p.body || "" };
    return { ok: true, status: 200, json: async () => p };
  };
  fn.calls = calls;
  return fn;
}
const noSleep = async () => {};
const NOW = Date.parse("2026-12-10T00:00:00Z");

test("backfillRun returns null when no backfill is active", async () => {
  const r = new PresentRedis();
  const client = createMlsClient({ token: "tok", fetchImpl: fakeFetch([]), sleep: noSleep });
  assert.equal(await backfillRun({ client, redis: r, zips: [], zipPrefixes: ["606"] }), null);
});

test("backfill loads missing-area listings and never touches mls:state", async () => {
  const r = new PresentRedis();
  await r.set("mls:state", JSON.stringify({ phase: "replicate", next: null, cursor: "2026-12-10T00:00:00.000Z", count: 1340, updatedAt: NOW }));
  const next = API_BASE + "/Property?page=2";
  const f = fakeFetch([
    { value: [rec("1"), rec("2", { PostalCode: "99999" })], "@odata.nextLink": next },
    { value: [rec("3", { PostalCode: "60614" })] },
  ]);
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const st = await startBackfill(r, { days: 180, now: () => NOW });
  assert.equal(st.active, true);
  assert.equal(st.since, new Date(NOW - 180 * 86400000).toISOString());
  const out = await backfillRun({ client, redis: r, zips: ["60098"], zipPrefixes: ["606"], now: () => NOW });
  assert.equal(out.fetched, 3);
  assert.equal(out.kept, 2); // 60638 + 60614 kept, 99999 dropped by ZIP
  assert.ok(await r.get("mls:l:1"));
  assert.ok(await r.get("mls:l:3"));
  assert.equal(await r.get("mls:l:2"), null);
  assert.deepEqual((await r.smembers("mls:zip:60638")), ["1"]);
  // Initial-import query shape, window edge as the first since.
  assert.match(filterOf(f.calls[0].url), /MlgCanView eq true/);
  assert.ok(filterOf(f.calls[0].url).includes(st.since.replace(/\.\d+Z$/, ".000Z")) || filterOf(f.calls[0].url).includes("ModificationTimestamp gt"));
  assert.equal(f.calls[1].url, next);
  // Done: inactive, totals saved, replication state untouched.
  const bf = await getBackfillState(r);
  assert.equal(bf.active, false);
  assert.equal(bf.fetched, 3);
  assert.equal(bf.kept, 2);
  assert.ok(bf.doneAt);
  const sync = await getSyncState(r);
  assert.equal(sync.cursor, "2026-12-10T00:00:00.000Z");
  assert.equal(sync.count, 1340);
  // A second run is a no-op.
  assert.equal(await backfillRun({ client, redis: r, zips: ["60098"], zipPrefixes: ["606"] }), null);
});

test("backfill resumes from its own cursor after the page cap", async () => {
  const r = new PresentRedis();
  const f = fakeFetch((url, n) => ({ value: [rec(String(n))], "@odata.nextLink": API_BASE + "/Property?p=" + (n + 1) }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  await startBackfill(r, { days: 30, now: () => NOW });
  const out = await backfillRun({ client, redis: r, zips: [], zipPrefixes: ["606"], pages: 2, now: () => NOW });
  assert.equal(out.state.active, true);
  assert.equal(out.state.cursor, "2026-11-02T00:00:00.000Z");
  assert.equal(out.state.next, API_BASE + "/Property?p=3");
  // Resume follows the saved nextLink.
  const out2 = await backfillRun({ client, redis: r, zips: [], zipPrefixes: ["606"], pages: 1, now: () => NOW });
  assert.equal(f.calls[2].url, API_BASE + "/Property?p=3");
  assert.equal(out2.state.fetched, 3);
});

test("startBackfill clamps days and resets state", async () => {
  const r = new PresentRedis();
  const st = await startBackfill(r, { days: 9999, now: () => NOW });
  assert.equal(st.days, 400);
  const st2 = await startBackfill(r, { days: 0, now: () => NOW });
  assert.equal(st2.days, 180); // falsy -> default
});

import { applyRecords, rebuildIdxIndex, IDX_SET } from "../lib/mls-grid.js";
import { readDisplayable } from "../lib/idx-public.js";

test("displayable index: applyRecords indexes Active IDX listings, drops on status change/delete", async () => {
  const r = new PresentRedis();
  await applyRecords(r, [
    rec("1"), // Active 60638, IDX -> indexed
    rec("2", { StandardStatus: "Closed" }), // not displayable
    rec("3", { PostalCode: "60098", MlgCanUse: ["VOW"] }), // no IDX permission
  ], ["60098"], ["606"]);
  assert.deepEqual(await r.smembers(IDX_SET), ["1"]);
  // Status change to Closed removes it from the index.
  await applyRecords(r, [rec("1", { StandardStatus: "Closed", ModificationTimestamp: "2026-11-09T00:00:00.000Z" })], ["60098"], ["606"]);
  assert.deepEqual(await r.smembers(IDX_SET), []);
  // Back to Active, then MlgCanView false delete also clears the index.
  await applyRecords(r, [rec("1", { ModificationTimestamp: "2026-11-10T00:00:00.000Z" })], ["60098"], ["606"]);
  assert.deepEqual(await r.smembers(IDX_SET), ["1"]);
  await applyRecords(r, [rec("1", { MlgCanView: false, ModificationTimestamp: "2026-11-11T00:00:00.000Z" })], ["60098"], ["606"]);
  assert.deepEqual(await r.smembers(IDX_SET), []);
});

test("rebuildIdxIndex seeds from replica; readDisplayable sees later ZIP prefixes", async () => {
  const r = new PresentRedis();
  // Simulate pre-index records written straight into ZIP sets, many 600xx
  // non-displayable records ahead of one Chicago Active in sorted order.
  for (let i = 0; i < 50; i++) {
    const k = `s${i}`;
    await r.set(`mls:l:${k}`, JSON.stringify({ source: "mls", listingId: `MRD${k}`, rawStatus: "Closed", canUse: ["IDX"], officeName: "Office", zip: "60098", city: "Woodstock", address: "1 Main St", modified: "2026-11-01T00:00:00.000Z" }));
    await r.sadd("mls:zip:60098", k);
  }
  await r.set("mls:l:chi1", JSON.stringify({ source: "mls", listingId: "MRDchi1", rawStatus: "Active", canUse: ["IDX"], officeName: "Office", zip: "60638", city: "Chicago", address: "2 Main St", listPrice: 300000, modified: "2026-11-02T00:00:00.000Z" }));
  await r.sadd("mls:zip:60638", "chi1");
  await r.sadd("mls:zips", "60098"); await r.sadd("mls:zips", "60638");
  const out = await rebuildIdxIndex(r, ["60098", "60638"]);
  assert.equal(out.scanned, 51);
  assert.equal(out.indexed, 1);
  const recs = await readDisplayable(r, ["60098", "60638"]);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].c.zip, "60638");
});
