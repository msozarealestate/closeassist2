import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPropertyUrl, createMlsClient, toComp, applyRecords, syncRun, searchComps, mlsConfig, prefixedListingId, describeRequest, QUERY_VARIANTS, describeDrops, zip5, statusOf, emptyDrops, isResidentialListing, parseStartDays, parseCatchupAfter, applyCatchupAfter, isCatchingUp, zipSynced, expandSyncZips, DEFAULT_START_DAYS, API_BASE, LIMITS, MlsError } from "../lib/mls-grid.js";
import { cronRunOptions, CATCHUP_PAGES, CRON_PAGES, CATCHUP_TOP } from "../api/mls-sync.js";
import { PresentRedis } from "./present-helpers.js";

const filterOf = (url) => decodeURIComponent(new URL(url).searchParams.get("$filter"));

function fakeFetch(pages) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const p = typeof pages === "function" ? pages(url, calls.length) : pages[calls.length - 1];
    if (p && p.status) return { ok: p.status < 400, status: p.status, json: async () => ({}), text: async () => (p && p.body) || "" };
    return { ok: true, status: 200, json: async () => p };
  };
  fn.calls = calls;
  return fn;
}
const rec = (k, over = {}) => ({ ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Closed", PropertyType: "Residential", ClosePrice: 300000, ListPrice: 305000, LivingArea: 1800, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 0, PostalCode: "60098", UnparsedAddress: `${k} Main St`, CloseDate: "2026-10-01", ModificationTimestamp: `2026-11-0${k}T00:00:00.000Z`, MlgCanView: true, ...over });
const counter = () => { const m = new Map(); return { m, get: async (k) => m.get(k) || null, set: async (k, v) => m.set(k, v), incr: async (k) => { const v = (m.get(k) || 0) + 1; m.set(k, v); return v; } }; };
const noSleep = async () => {};

test("no token: config says not connected and the client refuses to start", () => {
  const c = mlsConfig({});
  assert.equal(c.ok, false);
  assert.throws(() => createMlsClient({ token: "" }), (e) => e instanceof MlsError && e.code === "mls_not_configured");
  assert.deepEqual(mlsConfig({ MLSGRID_TOKEN: "x", MLSGRID_SYNC_ZIPS: "60098, 60014,bad" }).zips, ["60098", "60014"]);
});

test("every query filters one OriginatingSystemName ('mred'); initial uses MlgCanView eq true", () => {
  const u = buildPropertyUrl({ mode: "initial", since: "2026-01-01T00:00:00.000Z" });
  assert.ok(u.startsWith(API_BASE + "/Property?"));
  const f = filterOf(u);
  assert.match(f, /^OriginatingSystemName eq 'mred'/);
  assert.match(f, /MlgCanView eq true/);
  assert.match(f, /ModificationTimestamp gt 2026-01-01T00:00:00Z/);
  // PropertyType is NOT searchable on MLS Grid's replication server (HTTP 400
  // live 2026-12-05) and the StandardStatus `in (...)` list is outside their
  // documented query set; both are filtered locally instead.
  assert.ok(!/PropertyType/.test(f), f);
  assert.ok(!/StandardStatus/.test(f), f);
  assert.equal(new URL(u).searchParams.get("$top"), String(LIMITS.pageTop));
  assert.ok(new URL(u).searchParams.get("$select").includes("ClosePrice"));
});

test("replication drops the MlgCanView filter (so deletes arrive) and needs a cursor", () => {
  const f = filterOf(buildPropertyUrl({ mode: "replicate", since: "2026-11-01T00:00:00.000Z" }));
  assert.ok(!/MlgCanView/.test(f));
  assert.match(f, /ModificationTimestamp gt 2026-11-01/);
  assert.throws(() => buildPropertyUrl({ mode: "replicate" }));
});

test("lookup uses the prefixed MRED ListingId and quotes safely", () => {
  assert.equal(prefixedListingId("12345678"), "MRD12345678");
  assert.equal(prefixedListingId("mrd123"), "MRD123");
  assert.match(filterOf(buildPropertyUrl({ mode: "lookup", listingId: "12345678" })), /ListingId eq 'MRD12345678'/);
});

test("toComp maps RESO fields and statuses", () => {
  const c = toComp(rec("1", { StandardStatus: "ActiveUnderContract", LotSizeAcres: 0.25 }));
  assert.equal(c.status, "pending");
  assert.equal(c.lotSqft, 10890);
  assert.equal(c.source, "mls");
  assert.equal(c.sqft, 1800);
  assert.ok(!("MediaURL" in c));
});

test("client sends Bearer token, throttles between requests, and counts usage", async () => {
  const f = fakeFetch([{ value: [] }, { value: [] }]);
  const waits = [];
  let t = 1000;
  const cnt = counter();
  const client = createMlsClient({ token: "tok", fetchImpl: f, now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; }, counter: cnt });
  await client.get(API_BASE + "/Property?a=1");
  await client.get(API_BASE + "/Property?a=2");
  assert.equal(f.calls[0].opts.headers.Authorization, "Bearer tok");
  assert.equal(waits.length, 1);
  assert.equal(waits[0], LIMITS.minIntervalMs);
  assert.equal([...cnt.m.entries()].filter(([k]) => k.startsWith("mls:req:h:"))[0][1], 2);
});

test("client refuses non-MLS Grid URLs (nextLink can't redirect the token)", async () => {
  const client = createMlsClient({ token: "tok", fetchImpl: fakeFetch([]), sleep: noSleep });
  await assert.rejects(client.get("https://evil.example/v2/Property"), (e) => e.code === "bad_url");
});

test("429 records a backoff and later calls stop before hitting MLS Grid", async () => {
  const f = fakeFetch([{ status: 429 }]);
  const cnt = counter();
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep, counter: cnt, now: () => 5000 });
  await assert.rejects(client.get(API_BASE + "/Property"), (e) => e.code === "mls_rate_limited" && e.status === 429);
  assert.ok(Number(cnt.m.get("mls:backoff")) > 5000);
  await assert.rejects(client.get(API_BASE + "/Property"), (e) => e.code === "mls_backoff");
  assert.equal(f.calls.length, 1);
});

test("hourly budget stops requests before MLS Grid's limit", async () => {
  const f = fakeFetch(() => ({ value: [] }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep, counter: counter(), limits: { ...LIMITS, perHour: 2, minIntervalMs: 0 } });
  await client.get(API_BASE + "/P"); await client.get(API_BASE + "/P");
  await assert.rejects(client.get(API_BASE + "/P"), (e) => e.code === "mls_budget");
  assert.equal(f.calls.length, 2);
});

test("400 'Invalid select field' retries once without $select", async () => {
  const f = fakeFetch((url) => (new URL(url).searchParams.has("$select")
    ? { status: 400, body: JSON.stringify({ error: { message: "Invalid select field" } }) }
    : { value: [{ ListingKey: "x" }] }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const out = await client.get(buildPropertyUrl({ mode: "initial", since: "2026-01-01T00:00:00.000Z" }));
  assert.equal(out.value.length, 1);
  assert.equal(f.calls.length, 2);
  const sel = new URL(f.calls[0].url).searchParams.get("$select");
  for (const field of ["ListOfficeName", "PublicRemarks", "MlgCanUse", "InternetEntireListingDisplayYN", "InternetAddressDisplayYN", "PhotosCount", "PhotosChangeTimestamp"]) {
    assert.ok(sel.includes(field), field);
  }
  assert.ok(!new URL(f.calls[1].url).searchParams.has("$select"));
});

test("401 gives a clear token/subscription error", async () => {
  const client = createMlsClient({ token: "tok", fetchImpl: fakeFetch([{ status: 401 }]), sleep: noSleep });
  await assert.rejects(client.get(API_BASE + "/P"), (e) => e.code === "mls_auth");
});

test("mlsConfig parses ZIP prefixes (3-digit only, deduped)", () => {
  assert.deepEqual(mlsConfig({ MLSGRID_TOKEN: "x", MLSGRID_SYNC_ZIP_PREFIXES: "606, 600,606,60,60638,abc" }).zipPrefixes, ["606", "600"]);
  assert.deepEqual(mlsConfig({ MLSGRID_TOKEN: "x" }).zipPrefixes, []);
});

test("zipSynced matches the exact list or a 3-digit prefix", () => {
  assert.equal(zipSynced("60098", ["60098"], []), true);
  assert.equal(zipSynced("60638", ["60098"], ["606"]), true);
  assert.equal(zipSynced("60638", ["60098"], []), false);
  assert.equal(zipSynced("90210", [], ["600", "606"]), false);
  assert.equal(zipSynced("", [], ["606"]), false);
  assert.equal(zipSynced(null, [], ["606"]), false);
});

test("applyRecords keeps prefix-matched ZIPs and registers them in mls:zips", async () => {
  const r = new PresentRedis();
  const a = await applyRecords(r, [rec("1"), rec("2", { PostalCode: "60638" }), rec("3", { PostalCode: "90210" })], ["60098"], ["606"]);
  assert.equal(a.kept, 2);
  assert.ok(await r.get("mls:l:2"));
  assert.equal(await r.get("mls:l:3"), null);
  assert.deepEqual((await r.smembers("mls:zips")).sort(), ["60098", "60638"]);
});

test("expandSyncZips unions the exact list with registry ZIPs matching a prefix", async () => {
  const r = new PresentRedis();
  await applyRecords(r, [rec("1"), rec("2", { PostalCode: "60638" }), rec("3", { PostalCode: "60101" })], ["60098"], ["606", "601"]);
  assert.deepEqual(await expandSyncZips(r, ["60098"], ["606"]), ["60098", "60638"]);
  assert.deepEqual(await expandSyncZips(r, ["60098"], []), ["60098"]);
});

test("syncRun accepts prefixes without an exact ZIP list", async () => {
  const r = new PresentRedis();
  const client = createMlsClient({ token: "tok", fetchImpl: fakeFetch([{ value: [rec("1", { PostalCode: "60638" })] }]), sleep: noSleep });
  const out = await syncRun({ client, redis: r, zips: [], zipPrefixes: ["606"], now: () => Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(out.kept, 1);
  await assert.rejects(syncRun({ client, redis: r, zips: [], zipPrefixes: [] }), (e) => e.code === "no_zips");
});

test("applyRecords keeps only synced ZIPs and deletes on MlgCanView false", async () => {
  const r = new PresentRedis();
  const a = await applyRecords(r, [rec("1"), rec("2", { PostalCode: "99999" })], ["60098"]);
  assert.equal(a.kept, 1);
  assert.ok(await r.get("mls:l:1"));
  assert.equal(await r.get("mls:l:2"), null);
  const b = await applyRecords(r, [rec("1", { MlgCanView: false, ModificationTimestamp: "2026-11-09T00:00:00.000Z" })], ["60098"]);
  assert.equal(b.removed, 1);
  assert.equal(await r.get("mls:l:1"), null);
  assert.deepEqual(await r.smembers("mls:zip:60098"), []);
  assert.equal(b.maxTs, "2026-11-09T00:00:00.000Z");
});

test("syncRun follows @odata.nextLink, switches to replication, and resumes from the cursor", async () => {
  const r = new PresentRedis();
  const next = API_BASE + "/Property?page=2";
  const f = fakeFetch([{ value: [rec("1")], "@odata.nextLink": next }, { value: [rec("2")] }, { value: [rec("3")] }]);
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const out = await syncRun({ client, redis: r, zips: ["60098"], now: () => Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(out.fetched, 2);
  assert.equal(f.calls[1].url, next);
  assert.equal(out.state.phase, "replicate");
  assert.equal(out.state.cursor, "2026-11-02T00:00:00.000Z");
  const out2 = await syncRun({ client, redis: r, zips: ["60098"] });
  assert.ok(!/MlgCanView/.test(filterOf(f.calls[2].url)));
  assert.match(filterOf(f.calls[2].url), /ModificationTimestamp gt 2026-11-02T00:00:00Z/);
  assert.equal(out2.state.count, 3);
});

test("syncRun stops after the per-run page cap and saves nextLink", async () => {
  const r = new PresentRedis();
  const f = fakeFetch((url, n) => ({ value: [rec(String(n))], "@odata.nextLink": API_BASE + "/Property?p=" + (n + 1) }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const out = await syncRun({ client, redis: r, zips: ["60098"], pages: 2 });
  assert.equal(f.calls.length, 2);
  assert.equal(out.state.next, API_BASE + "/Property?p=3");
  assert.equal(out.state.phase, "initial");
  await assert.rejects(syncRun({ client, redis: r, zips: [] }), (e) => e.code === "no_zips");
});

test("searchComps filters the local replica by status, beds, size, and sold window", async () => {
  const r = new PresentRedis();
  await applyRecords(r, [rec("1"), rec("2", { BedroomsTotal: 6 }), rec("3", { CloseDate: "2024-01-01" }), rec("4", { StandardStatus: "Active", ClosePrice: null }), rec("5", { LivingArea: 4000 })], ["60098"]);
  const out = await searchComps(r, { zips: ["60098"], beds: 3, sqftMin: 1500, sqftMax: 2200, now: () => Date.parse("2026-12-01T00:00:00Z") });
  assert.deepEqual(out.map((c) => c.id).sort(), ["1", "4"]);
});

test("applyRecords uses the same residential filter as the initial sync; non-residential is dropped", async () => {
  const r = new PresentRedis();
  const keep = rec("1");
  const land = rec("2", { PropertyType: "Land" });
  const commercial = rec("3", { PropertyType: "Commercial" });
  const income = rec("4", { PropertyType: "ResidentialIncome" });
  const incomeSpaced = rec("5", { PropertyType: "Residential Income" });
  const lease = rec("6", { PropertyType: "ResidentialLease" });
  const a = await applyRecords(r, [keep, land, commercial, income, incomeSpaced, lease], ["60098"]);
  assert.equal(a.kept, 3);
  assert.ok(await r.get("mls:l:1"));
  assert.equal(await r.get("mls:l:2"), null);
  assert.equal(await r.get("mls:l:3"), null);
  assert.ok(await r.get("mls:l:4"));
  assert.ok(await r.get("mls:l:5"));
  assert.equal(await r.get("mls:l:6"), null);
  assert.ok(isResidentialListing(keep));
  assert.ok(isResidentialListing(income));
  assert.ok(isResidentialListing(incomeSpaced));
  assert.ok(!isResidentialListing(land));
  assert.ok(!isResidentialListing(lease));
  // A listing already in the pool that changes to non-residential is removed.
  const b = await applyRecords(r, [rec("1", { PropertyType: "CommercialSale", ModificationTimestamp: "2026-11-20T00:00:00.000Z" })], ["60098"]);
  assert.equal(b.removed, 1);
  assert.equal(b.kept, 0);
  assert.equal(await r.get("mls:l:1"), null);
  assert.deepEqual((await r.smembers("mls:zip:60098")).sort(), ["4", "5"]);
  // Replication queries still must not filter PropertyType (deletes and type changes have to arrive).
  const url = buildPropertyUrl({ mode: "replicate", since: "2026-11-02T00:00:00.000Z" });
  const filter = decodeURIComponent(new URL(url).searchParams.get("$filter"));
  assert.ok(!/PropertyType/.test(filter), filter);
  assert.match(decodeURIComponent(url), /\$select=.*PropertyType/); // still selected so applyRecords can filter
});

// ---- HTTP 400 "Value out of range" (live 2026-12-06) -----------------------
const oor = { status: 400, body: JSON.stringify({ error: { message: "Value out of range" } }) };

test("buildPropertyUrl: tsMs sends the timestamp with milliseconds like MLS Grid's own docs", () => {
  const u = buildPropertyUrl({ mode: "initial", since: "2026-01-01T00:00:00Z", tsMs: true });
  assert.match(filterOf(u), /ModificationTimestamp gt 2026-01-01T00:00:00\.000Z$/);
  assert.match(filterOf(buildPropertyUrl({ mode: "replicate", since: "2026-01-01T00:00:05.174Z", tsMs: true })), /gt 2026-01-01T00:00:05\.174Z$/);
  // default shape is unchanged
  assert.match(filterOf(buildPropertyUrl({ mode: "initial", since: "2026-01-01T00:00:05.174Z" })), /gt 2026-01-01T00:00:05Z$/);
});

test("a 400 error keeps MLS Grid's detail and a secret-free copy of the request", async () => {
  const f = fakeFetch([oor]);
  const client = createMlsClient({ token: "SECRET-TOKEN", fetchImpl: f, sleep: noSleep });
  const orig = console.error; console.error = () => {};
  let err;
  try { await client.get(buildPropertyUrl({ mode: "initial", since: "2026-01-01T00:00:00Z" })); } catch (e) { err = e; } finally { console.error = orig; }
  assert.equal(err.code, "mls_http");
  assert.equal(err.detail, "Value out of range");
  assert.match(err.request, /\$filter=OriginatingSystemName eq 'mred' and MlgCanView eq true and ModificationTimestamp gt 2026-01-01T00:00:00Z&\$top=1000&\$select=\d+ fields/);
  assert.ok(!/SECRET-TOKEN/.test(err.request + err.message));
});

test("syncRun: 'Value out of range' on the first query walks the variants and remembers the one that works", async () => {
  const r = new PresentRedis();
  // Server rejects whole-second timestamps and $top=1000; accepts ms timestamp with $top=500.
  const f = fakeFetch((url) => {
    const p = new URL(url).searchParams;
    return (/Z$/.test(decodeURIComponent(p.get("$filter"))) && !/\.\d{3}Z$/.test(decodeURIComponent(p.get("$filter")))) || p.get("$top") === "1000" ? oor : { value: [rec("1")] };
  });
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const orig = console.error; console.error = () => {};
  let out;
  try { out = await syncRun({ client, redis: r, zips: ["60098"], now: () => Date.parse("2026-12-06T13:32:00Z") }); } finally { console.error = orig; }
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls.map((c) => new URL(c.url).searchParams.get("$top")), ["1000", "1000", "500"]);
  assert.equal(out.state.qv, "top500");
  assert.equal(out.kept, 1);
  // The next pass starts at the variant that worked (replication uses the cursor).
  f.calls.length = 0;
  const orig2 = console.error; console.error = () => {};
  try { await syncRun({ client, redis: r, zips: ["60098"] }); } finally { console.error = orig2; }
  assert.equal(f.calls.length, 1);
  assert.equal(new URL(f.calls[0].url).searchParams.get("$top"), "500");
});

test("syncRun: only the documented no-timestamp initial import works -> uses it and says so in state", async () => {
  const r = new PresentRedis();
  const f = fakeFetch((url) => (/ModificationTimestamp/.test(decodeURIComponent(new URL(url).searchParams.get("$filter"))) ? oor : { value: [rec("1")] }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const orig = console.error; console.error = () => {};
  let out;
  try { out = await syncRun({ client, redis: r, zips: ["60098"] }); } finally { console.error = orig; }
  assert.equal(out.state.qv, "no_since");
  assert.equal(filterOf(f.calls[f.calls.length - 1].url), "OriginatingSystemName eq 'mred' and MlgCanView eq true");
});

test("syncRun: every variant rejected -> one error listing each request MLS Grid refused; replication never drops its cursor", async () => {
  const r = new PresentRedis();
  const f = fakeFetch(() => oor);
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const orig = console.error; console.error = () => {};
  try {
    await assert.rejects(syncRun({ client, redis: r, zips: ["60098"] }), (e) => {
      assert.equal(e.code, "mls_http");
      assert.match(e.message, /Value out of range/);
      for (const v of QUERY_VARIANTS) assert.ok(e.message.includes(`[${v.name}]`), v.name);
      return true;
    });
    assert.equal(f.calls.length, QUERY_VARIANTS.length);
    // replication phase: no variant may omit the timestamp
    await r.set("mls:state", JSON.stringify({ phase: "replicate", next: null, cursor: "2026-11-02T00:00:00.000Z", count: 5 }));
    f.calls.length = 0;
    await assert.rejects(syncRun({ client, redis: r, zips: ["60098"] }));
    assert.equal(f.calls.length, QUERY_VARIANTS.length - 1);
    assert.ok(f.calls.every((c) => /ModificationTimestamp gt/.test(decodeURIComponent(new URL(c.url).searchParams.get("$filter")))));
  } finally { console.error = orig; }
});

test("syncRun: other 400s (not 'out of range') are not retried across variants", async () => {
  const r = new PresentRedis();
  const f = fakeFetch(() => ({ status: 400, body: JSON.stringify({ error: { message: "Invalid filter" } }) }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const orig = console.error; console.error = () => {};
  try { await assert.rejects(syncRun({ client, redis: r, zips: ["60098"] }), (e) => /Invalid filter/.test(e.message)); } finally { console.error = orig; }
  assert.equal(f.calls.length, 1);
});

// ---- deep $skip (live 2026-12-06: POST /api/mls-sync died on ...&$skip=57000) ----
const deepNext = (skip) => `${API_BASE}/Property?$filter=${encodeURIComponent("OriginatingSystemName eq 'mred' and MlgCanView eq true and ModificationTimestamp gt 2025-10-31T23:55:50Z")}&$top=1000&$skip=${skip}`;
const stateWith = (r, over) => r.set("mls:state", JSON.stringify({ phase: "initial", next: null, cursor: null, count: 0, ...over }));
const quiet = async (fn) => { const o = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = o; } };

test("every failing 400 puts the decoded request (never the token) in the on-screen error", async () => {
  const client = createMlsClient({ token: "SECRET-TOKEN", fetchImpl: fakeFetch([oor]), sleep: noSleep });
  const err = await quiet(() => client.get(deepNext(57000)).catch((e) => e));
  assert.match(err.message, /^MLS Grid returned HTTP 400\. Value out of range \[request: Property\?\$filter=OriginatingSystemName eq 'mred' and MlgCanView eq true and ModificationTimestamp gt 2025-10-31T23:55:50Z&\$top=1000&\$select=\(none\)&\$skip=57000\]$/);
  assert.ok(!/SECRET-TOKEN/.test(err.message));
});

test("syncRun: nextLink refused with 'Value out of range' at a deep $skip -> restarts from the cursor, no $skip", async () => {
  const r = new PresentRedis();
  await stateWith(r, { next: deepNext(57000), cursor: "2026-11-05T10:00:00.250Z", count: 40 });
  const f = fakeFetch((url) => (new URL(url).searchParams.has("$skip") ? oor : { value: [rec("1")] }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const out = await quiet(() => syncRun({ client, redis: r, zips: ["60098"], pages: 1 }));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, deepNext(57000));
  const u2 = new URL(f.calls[1].url);
  assert.ok(!u2.searchParams.has("$skip"));
  assert.match(filterOf(f.calls[1].url), /MlgCanView eq true and ModificationTimestamp gt 2026-11-05T10:00:00Z$/);
  assert.equal(out.kept, 1);
  assert.equal(out.state.restarts, 1);
  assert.equal(out.state.count, 41);
});

test("syncRun never follows a deep $skip: it restarts from the cursor on the next pass", async () => {
  const r = new PresentRedis();
  await stateWith(r, { cursor: "2026-11-01T00:00:00.000Z" });
  const f = fakeFetch((url, n) => (n === 1 ? { value: [rec("2")], "@odata.nextLink": deepNext(LIMITS.maxSkip) } : { value: [rec("3")] }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const out = await syncRun({ client, redis: r, zips: ["60098"], pages: 2 });
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every((c) => !new URL(c.url).searchParams.has("$skip")));
  assert.match(filterOf(f.calls[1].url), /ModificationTimestamp gt 2026-11-02T00:00:00Z$/); // rec("2")'s timestamp is the new cursor
  assert.equal(out.state.phase, "replicate");
});

test("syncRun keeps the progress of earlier pages when a later page fails", async () => {
  const r = new PresentRedis();
  const f = fakeFetch((url, n) => (n === 1 ? { value: [rec("1")], "@odata.nextLink": API_BASE + "/Property?p=2" } : { status: 500 }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  await quiet(() => assert.rejects(syncRun({ client, redis: r, zips: ["60098"], pages: 3 }), (e) => e.code === "mls_http"));
  const saved = JSON.parse(await r.get("mls:state"));
  assert.equal(saved.next, API_BASE + "/Property?p=2");
  assert.equal(saved.cursor, "2026-11-01T00:00:00.000Z");
  assert.equal(saved.count, 1);
});

test("a non-skip 'out of range' on a nextLink is not retried blindly", async () => {
  const r = new PresentRedis();
  await stateWith(r, { next: API_BASE + "/Property?p=2", cursor: "2026-11-01T00:00:00.000Z" });
  const f = fakeFetch(() => oor);
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  await quiet(() => assert.rejects(syncRun({ client, redis: r, zips: ["60098"] }), (e) => /request: /.test(e.message)));
  assert.equal(f.calls.length, 1);
});

test("syncRun: Invalid select fallback still runs on each ladder step (IDX $select fields included)", async () => {
  // $select (now including IDX display fields) is rejected; after the client
  // drops it, "Value out of range" walks the variants until $top=500 works.
  const r = new PresentRedis();
  const f = fakeFetch((url) => {
    const p = new URL(url).searchParams;
    if (p.has("$select")) return { status: 400, body: JSON.stringify({ error: { message: "Invalid select field" } }) };
    return p.get("$top") === "1000" ? oor : { value: [rec("1")] };
  });
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const orig = console.error; console.error = () => {};
  let out;
  try { out = await syncRun({ client, redis: r, zips: ["60098"] }); } finally { console.error = orig; }
  assert.equal(out.kept, 1);
  assert.equal(out.state.qv, "top500");
  const firstSel = new URL(f.calls[0].url).searchParams.get("$select");
  assert.ok(firstSel.includes("ListOfficeName") && firstSel.includes("MlgCanUse"));
  // each of the first three shapes: one attempt with $select, one without
  assert.equal(f.calls.length, 6);
  assert.deepEqual(f.calls.map((c) => [new URL(c.url).searchParams.has("$select"), new URL(c.url).searchParams.get("$top")]), [
    [true, "1000"], [false, "1000"],
    [true, "1000"], [false, "1000"],
    [true, "500"], [false, "500"],
  ]);
});

// ---- "Fetched 3000, kept 0" diagnostics (live 2026-12-06) ----
const quiet2 = async (fn) => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

test("zip5 / type / status matching tolerate real-world formatting", async () => {
  assert.equal(zip5("60098-1234"), "60098");
  assert.equal(zip5(" 60098 "), "60098");
  assert.equal(zip5(60098), "60098");
  assert.equal(zip5(null), "");
  assert.equal(statusOf("Active Under Contract"), "pending");
  assert.equal(statusOf("ActiveUnderContract"), "pending");
  assert.equal(statusOf("Coming Soon"), "active");
  assert.equal(statusOf("Hold"), null);
  const r = new PresentRedis();
  const a = await applyRecords(r, [
    rec("1", { PostalCode: "60098-1234" }),
    rec("2", { PostalCode: " 60098 " }),
    rec("3", { PropertyType: "Residential " }),
    rec("4", { StandardStatus: "Active Under Contract" }),
  ], ["60098"]);
  assert.equal(a.kept, 4);
});

test("applyRecords counts why records are skipped, and what the feed contains", async () => {
  const r = new PresentRedis();
  const a = await applyRecords(r, [
    rec("1"),                                              // kept
    rec("2", { PostalCode: "60614" }),                      // zip
    rec("3", { PostalCode: "60614" }),                      // zip
    rec("4", { PropertyType: "ResidentialLease" }),         // type (in our zip)
    rec("5", { StandardStatus: "Hold" }),                   // status
    rec("6", { MlgCanView: false }),                        // hidden
    { ModificationTimestamp: "2026-11-09T00:00:00Z" },      // no key
    rec("7", { MlgCanUse: ["BO"] }),                        // kept, but no IDX flag
  ], ["60098"]);
  assert.equal(a.kept, 2);
  assert.deepEqual(a.dropped, { hidden: 1, type: 1, zip: 2, status: 1, nokey: 1 });
  assert.equal(a.zipHits, 5); // records 1,4,5,6,7 carry our ZIP
  assert.equal(a.noIdx, 1);
  assert.equal(a.seen.types.Residential, 6);
  assert.equal(a.seen.types.ResidentialLease, 1);
  assert.equal(a.seen.statuses.Hold, 1);
  assert.equal(a.seen.zips["60614"], 2);
});

test("a 'kept 0' run still advances and explains itself (state totals, summary text, log line)", async () => {
  const r = new PresentRedis();
  const lines = [];
  const f = fakeFetch((url, n) => ({ value: [rec("1", { PostalCode: "60614", ModificationTimestamp: `2026-11-0${n}T00:00:00.000Z` })], "@odata.nextLink": API_BASE + "/Property?p=" + (n + 1) }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const o = console.log; console.log = (...a) => lines.push(a.join(" "));
  let out1, out2;
  try {
    out1 = await syncRun({ client, redis: r, zips: ["60098"], pages: 2 });
    out2 = await syncRun({ client, redis: r, zips: ["60098"], pages: 1 });
  } finally { console.log = o; }
  assert.equal(out1.kept, 0);
  assert.equal(out1.dropped.zip, 2);
  assert.equal(out1.state.cursor, "2026-11-02T00:00:00.000Z");
  assert.equal(out2.state.cursor, "2026-11-03T00:00:00.000Z"); // moved on, not re-fetching the same window
  assert.equal(f.calls[2].url, API_BASE + "/Property?p=3");
  assert.equal(out2.state.drops.zip, 3);
  assert.match(describeDrops(out1), /^dropped: zip 2, type 0, status 0, hidden 0; records in your ZIPs: 0; types seen: Residential×2; statuses seen: Closed×2; other ZIPs seen: 60614×2$/);
  assert.ok(lines.some((l) => l.startsWith("mls-sync run ") && /"zip":2/.test(l) && /"otherZips":\{"60614":2\}/.test(l)));
});

test("syncRun stops at the time budget and saves where it stopped", async () => {
  const r = new PresentRedis();
  const f = fakeFetch((url, n) => ({ value: [rec(String(n))], "@odata.nextLink": API_BASE + "/Property?p=" + (n + 1) }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const out = await quiet2(() => syncRun({ client, redis: r, zips: ["60098"], pages: 50, budgetMs: -1 }));
  assert.equal(f.calls.length, 1);
  assert.equal(out.state.next, API_BASE + "/Property?p=2");
});

// ---- catch-up past the Feb 2 2026 Quad Cities / association backfill ----
test("mlsConfig reads start days and catch-up date (and ignores a bad date)", () => {
  assert.equal(mlsConfig({}).startDays, DEFAULT_START_DAYS);
  assert.equal(mlsConfig({}).catchupAfter, null);
  const c = mlsConfig({ MLSGRID_TOKEN: "x", MLSGRID_SYNC_ZIPS: "60098", MLSGRID_SYNC_START_DAYS: "180", MLSGRID_SYNC_CATCHUP_AFTER: "2026-03-01" });
  assert.equal(c.startDays, 180);
  assert.equal(c.catchupAfter, "2026-03-01T00:00:00.000Z");
  assert.equal(parseStartDays("0"), 1);
  assert.equal(parseStartDays("99999"), 4000);
  assert.equal(parseCatchupAfter("nope"), null);
  assert.equal(parseCatchupAfter("2026-03-01T12:00:00.000Z"), "2026-03-01T12:00:00.000Z");
});

test("applyCatchupAfter jumps an early cursor, clears next, and never deletes records or runs during replicate", async () => {
  const r = new PresentRedis();
  await applyRecords(r, [rec("1")], ["60098"]);
  const st = { phase: "initial", next: API_BASE + "/Property?$skip=57000", cursor: "2026-02-02T18:37:43.352Z", count: 7 };
  const jumped = applyCatchupAfter(st, "2026-03-01T00:00:00.000Z");
  assert.deepEqual(jumped, { from: "2026-02-02T18:37:43.352Z", to: "2026-03-01T00:00:00.000Z" });
  assert.equal(st.cursor, "2026-03-01T00:00:00.000Z");
  assert.equal(st.next, null);
  assert.equal(st.count, 7);
  assert.equal(st.catchupJumps, 1);
  assert.equal(applyCatchupAfter(st, "2026-03-01T00:00:00.000Z"), null); // already there
  assert.ok(await r.get("mls:l:1"));
  const rep = { phase: "replicate", cursor: "2026-02-02T18:37:43.352Z", next: "x" };
  assert.equal(applyCatchupAfter(rep, "2026-03-01T00:00:00.000Z"), null);
  assert.equal(rep.cursor, "2026-02-02T18:37:43.352Z");
});

test("syncRun honours CATCHUP_AFTER and START_DAYS without wiping state; a later start does not move an existing cursor", async () => {
  const r = new PresentRedis();
  await r.set("mls:state", JSON.stringify({ phase: "initial", next: API_BASE + "/Property?$skip=9000", cursor: "2026-02-02T18:37:43.352Z", count: 3 }));
  const f = fakeFetch((url) => ({ value: [rec("9")] }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  const out = await quiet2(() => syncRun({ client, redis: r, zips: ["60098"], catchupAfter: "2026-03-01T00:00:00.000Z", pages: 1 }));
  assert.ok(!new URL(f.calls[0].url).searchParams.has("$skip"));
  assert.match(filterOf(f.calls[0].url), /ModificationTimestamp gt 2026-03-01T00:00:00Z$/);
  assert.equal(out.jumped.from, "2026-02-02T18:37:43.352Z");
  assert.equal(out.state.count, 4); // previous count kept, plus the new record
  assert.equal(out.state.catchupJumps, 1);
  // START_DAYS only applies when there is no cursor
  const r2 = new PresentRedis();
  f.calls.length = 0;
  const out2 = await quiet2(() => syncRun({ client, redis: r2, zips: ["60098"], initialSinceDays: 90, now: () => Date.parse("2026-12-07T00:00:00Z"), pages: 1 }));
  assert.match(filterOf(f.calls[0].url), /ModificationTimestamp gt 2026-09-08T00:00:00Z$/);
  f.calls.length = 0;
  await r2.set("mls:state", JSON.stringify({ phase: "initial", next: null, cursor: "2026-02-02T18:37:43.352Z", count: 0 }));
  await quiet2(() => syncRun({ client, redis: r2, zips: ["60098"], initialSinceDays: 90, now: () => Date.parse("2026-12-07T00:00:00Z"), pages: 1 }));
  assert.match(filterOf(f.calls[0].url), /ModificationTimestamp gt 2026-02-02T18:37:43Z$/); // cursor wins over START_DAYS
});

test("isCatchingUp and cronRunOptions: harder pull during the initial import, lighter once caught up", () => {
  const behind = { phase: "initial", cursor: "2026-02-02T18:37:43.352Z" };
  assert.equal(isCatchingUp(behind, Date.parse("2026-12-07T00:00:00Z")), true);
  const opt = cronRunOptions(behind, Date.parse("2026-12-07T00:00:00Z"));
  assert.equal(opt.pages, CATCHUP_PAGES);
  assert.equal(opt.top, CATCHUP_TOP);
  const caught = { phase: "replicate", cursor: "2026-12-06T20:00:00.000Z" };
  assert.equal(isCatchingUp(caught, Date.parse("2026-12-07T00:00:00Z")), false);
  assert.equal(cronRunOptions(caught, Date.parse("2026-12-07T00:00:00Z")).pages, CRON_PAGES);
});

test("catch-up firstPage can use a larger $top than the remembered variant", async () => {
  const r = new PresentRedis();
  const f = fakeFetch((url) => ({ value: [rec("1")] }));
  const client = createMlsClient({ token: "tok", fetchImpl: f, sleep: noSleep });
  await r.set("mls:state", JSON.stringify({ phase: "initial", next: null, cursor: "2026-03-01T00:00:00.000Z", qv: "default", count: 0 }));
  await quiet2(() => syncRun({ client, redis: r, zips: ["60098"], pages: 1, top: 2000 }));
  assert.equal(new URL(f.calls[0].url).searchParams.get("$top"), "2000");
});
