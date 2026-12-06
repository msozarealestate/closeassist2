import { test } from "node:test";
import assert from "node:assert/strict";
import { addressKey, zipFromAddress, applyRecords } from "../lib/mls-grid.js";
import { normalizePerson } from "../lib/crm-core.js";
import { snapshotAddress, sanitizeProperty, buildSnapshotData, snapshotNumbers, templateNextStep, writeNextStep, badgeOf } from "../lib/lead-snapshot.js";
import { snapshotCapFrom } from "../lib/crm-http.js";
import { createCrmHandler } from "../api/crm.js";
import { presentDeps, tokenFor, addAgent, call } from "./present-helpers.js";

const NOW = 1_796_400_000_000; // 2026-12-04
const ADDR = "412 Example Maple Ln, Woodstock, IL 60098";
const rec = (k, over = {}) => ({ ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Closed", PropertyType: "Residential", ClosePrice: 300000, ListPrice: 305000, OriginalListPrice: 310000, LivingArea: 1900, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 0, PostalCode: "60098", UnparsedAddress: `${k} Other St, Woodstock, IL 60098`, CloseDate: "2026-10-15", ModificationTimestamp: "2026-11-01T00:00:00.000Z", MlgCanView: true, ...over });
// The subject home's own past sale + four recent nearby sales. All made-up test data.
async function seedReplica(redis) {
  await applyRecords(redis, [
    rec("S1", { UnparsedAddress: ADDR, ClosePrice: 310000, OriginalListPrice: 325000, ListPrice: 315000, CloseDate: "2026-03-10", DaysOnMarket: 41 }),
    rec("C1", { ClosePrice: 400000, ListPrice: 405000 }), rec("C2", { ClosePrice: 420000, ListPrice: 425000, CloseDate: "2026-10-20" }),
    rec("C3", { ClosePrice: 410000, ListPrice: 410000, CloseDate: "2026-11-02" }), rec("C4", { ClosePrice: 430000, ListPrice: 435000, CloseDate: "2026-09-25" }),
  ], ["60098"]);
}

async function setup(opts = {}) {
  const ctx = presentDeps({ now: NOW, ...opts });
  ctx.deps.crmCap = () => 30; ctx.deps.snapshotCap = () => (opts.snapCap ?? 30);
  ctx.deps.fub = () => ({ connected: false });
  for (const id of ["u_a", "u_b"]) { await addAgent(ctx.redis, id, "active"); await ctx.redis.lpush("accounts:all", id); }
  const h = createCrmHandler(ctx.deps);
  return { ...ctx, h, post: (acct, body, extra = {}) => call(h, { token: tokenFor(acct), body, ...extra }), pub: (body, extra = {}) => call(h, { token: null, client: null, body, ...extra }) };
}
const MLS_ON = { ok: true, token: "t", zips: ["60098"] };
const SELLER = { first: "Sample", last: "Seller", emails: ["sample.seller@example.com"], address: ADDR, source: "Website – home value page", tags: ["SAMPLE"] };
const numbersIn = (t) => [...String(t).matchAll(/\d[\d,]*/g)].map((m) => Number(m[0].replace(/,/g, "")));

test("address matching: street key ignores unit, suffix spelling, case; ZIP parsed from the end", () => {
  assert.equal(addressKey("412 Example Maple Lane, Woodstock, IL 60098"), addressKey("412 example maple ln #3"));
  assert.equal(addressKey("123 North Main Street, Apt 4"), "123 n main st");
  assert.equal(addressKey("Main St"), ""); // no house number -> never matches
  assert.equal(zipFromAddress(ADDR), "60098"); assert.equal(zipFromAddress("12 Elm St"), "");
  assert.deepEqual(snapshotAddress({ address: "5 A St" }), { address: "5 A St", kind: "home" });
  assert.deepEqual(snapshotAddress({ address: "", source: "Open House – 9 Oak Ct" }), { address: "9 Oak Ct", kind: "visited" });
  assert.equal(snapshotAddress({ address: "", source: "Zillow" }), null);
});

test("no MLS data: card says so, shows no value or history, still suggests a next step (no numbers)", async () => {
  const { redis } = await setup();
  const p = normalizePerson(SELLER);
  const d = await buildSnapshotData({ redis, person: p, mls: { ok: false, zips: [] }, nowMs: NOW });
  assert.equal(d.mls.state, "off"); assert.equal(d.mlsData, false);
  assert.deepEqual(d.estimates, []); assert.deepEqual(d.history, []);
  assert.deepEqual(badgeOf(d), { k: "none" });
  const s = templateNextStep(p, d, { agent: { name: "Sample Agent" } });
  assert.match(s.step, /No MLS data yet/); assert.ok(!/\$/.test(s.step + s.message));
  // MLS connected but the address isn't in the replica: still no data, nothing invented
  const d2 = await buildSnapshotData({ redis, person: p, mls: MLS_ON, nowMs: NOW });
  assert.equal(d2.mls.state, "no_match"); assert.equal(d2.mlsData, false); assert.deepEqual(d2.estimates, []);
  // address without a ZIP while several ZIPs are synced, or a ZIP we don't sync
  assert.equal((await buildSnapshotData({ redis, person: normalizePerson({ ...SELLER, address: "412 Example Maple Ln" }), mls: { ok: true, zips: ["60098", "60014"] }, nowMs: NOW })).mls.state, "no_match");
  assert.equal((await buildSnapshotData({ redis, person: normalizePerson({ ...SELLER, address: "1 X St, Y, IL 99999" }), mls: MLS_ON, nowMs: NOW })).mls.state, "zip_not_synced");
});

test("MLS data: history and estimate come only from replica records and the CMA engine", async () => {
  const { redis } = await setup();
  await seedReplica(redis);
  const p = normalizePerson(SELLER);
  const d = await buildSnapshotData({ redis, person: p, mls: MLS_ON, nowMs: NOW });
  assert.equal(d.mlsData, true);
  assert.equal(d.history.length, 1);
  assert.deepEqual({ s: d.history[0].status, o: d.history[0].originalListPrice, l: d.history[0].listPrice, c: d.history[0].closePrice, d: d.history[0].closeDate, dom: d.history[0].dom }, { s: "sold", o: 325000, l: 315000, c: 310000, d: "2026-03-10", dom: 41 });
  const est = d.estimates.find((e) => e.basis === "cma");
  assert.ok(est, "4 nearby sales + the home's size -> a comp-based estimate");
  assert.equal(est.compsUsed, 4);
  assert.ok(est.low >= 400000 && est.high <= 430000, `range stays inside the comps: ${est.low}-${est.high}`);
  assert.ok(!est.comps.some((c) => addressKey(c.address) === addressKey(ADDR)), "the home itself is not its own comp");
  assert.equal(badgeOf(d).k, "cma");
  // fewer than 3 nearby sales -> no estimate (history still shown)
  const sparse = (await setup()).redis;
  await applyRecords(sparse, [rec("S1", { UnparsedAddress: ADDR }), rec("C1")], ["60098"]);
  const d2 = await buildSnapshotData({ redis: sparse, person: p, mls: MLS_ON, nowMs: NOW });
  assert.deepEqual(d2.estimates, []); assert.equal(d2.history.length, 1);
  // every dollar figure in the template step is a real fact
  const s = templateNextStep(p, d, { agent: { name: "Sample Agent" } });
  const allowed = new Set(snapshotNumbers(d));
  for (const n of numbersIn(s.step)) assert.ok(allowed.has(n) || ADDR.includes(String(n)), `unexpected number ${n} in: ${s.step}`);
  assert.deepEqual(numbersIn(s.message).filter((n) => !ADDR.includes(String(n))), []);
});

test("agent-entered data is used, labeled, and validated", async () => {
  const { redis } = await setup();
  assert.throws(() => sanitizeProperty({ estLow: "500000", estHigh: "400000" }), (e) => e.code === "bad_range");
  const prop = sanitizeProperty({ sqft: "1,950", beds: 3, estLow: "$410,000", estHigh: 450000, lastSoldPrice: "305000", lastSoldDate: "2019-05-01", junk: 1, history: [{ event: "price_change", date: "2020-01-02", price: 299000 }, { event: "x", text: "" }] });
  assert.equal(prop.sqft, 1950); assert.equal(prop.estLow, 410000); assert.equal(prop.history.length, 1); assert.ok(!("junk" in prop));
  assert.deepEqual(sanitizeProperty({ sqft: 5, yearBuilt: 1500 }), {}); // out of range -> dropped, not stored
  const p = normalizePerson({ ...SELLER, tags: [] }); p.property = prop;
  const d = await buildSnapshotData({ redis, person: p, mls: { ok: false, zips: [] }, nowMs: NOW });
  assert.equal(d.mlsData, false, "agent numbers never count as MLS data");
  assert.equal(d.hasAgentData, true);
  assert.deepEqual(d.estimates.map((e) => e.basis), ["agent"]);
  assert.deepEqual(d.history.map((h) => h.src), ["agent", "agent"]);
  assert.deepEqual(badgeOf(d), { k: "agent", a: 410000, b: 450000 });
  assert.ok(templateNextStep(p, d).step.includes("$410,000–$450,000"));
});

test("next step AI: invented numbers, dates, claims, fair-housing wording, and numbers in the message are rejected → template", async () => {
  const p = normalizePerson({ ...SELLER, tags: [], lang: "en" }); p.property = sanitizeProperty({ estLow: 410000, estHigh: 450000 });
  const { redis } = await setup();
  const d = await buildSnapshotData({ redis, person: p, mls: { ok: false, zips: [] }, nowMs: NOW });
  const ai = (o) => async () => JSON.stringify(o);
  const GOOD_MSG = `Hi Sample, I took a look at ${ADDR}. When's a good time to chat?`;
  for (const [why, out] of [
    ["invented value", { step: "Tell them it's worth $525,000.", message: GOOD_MSG }],
    ["invented percent", { step: "Mention prices rose 8% here.", message: GOOD_MSG }],
    ["invented date", { step: "Call them Saturday Dec 12.", message: GOOD_MSG }],
    ["listing claim", { step: "Say there was a price drop last month.", message: GOOD_MSG }],
    ["fair housing", { step: "Pitch it as perfect for young families.", message: GOOD_MSG }],
    ["promise", { step: "Guarantee a fast sale.", message: GOOD_MSG }],
    ["link", { step: "Send https://example.com/home.", message: GOOD_MSG }],
    ["number in message", { step: "Offer a walkthrough.", message: "Hi Sample, your home is probably around $410,000. Want to talk?" }],
    ["empty", { step: "", message: "hi" }],
  ]) {
    const r = await writeNextStep(p, d, { generate: ai(out) });
    assert.equal(r.source, "template", why); assert.ok(["ai_rejected", "ai_bad_output"].includes(r.reason), why);
  }
  const ok = await writeNextStep(p, d, { generate: ai({ step: "Call to ask about their timing; your noted estimate is about $410,000–$450,000.", message: GOOD_MSG }) });
  assert.equal(ok.source, "ai"); assert.ok(ok.step.includes("$410,000"));
  assert.equal((await writeNextStep(p, d, {})).reason, "ai_not_configured");
  assert.equal((await writeNextStep(p, d, { generate: async () => { throw new Error("down"); } })).reason, "ai_error");
  // the prompt only carries facts, and tells the model to say nothing about value when there's no MLS data
  let seen; await writeNextStep(p, d, { generate: async (x) => { seen = x; return "{}"; } });
  assert.match(seen.system, /ONLY the facts/); assert.match(seen.system, /No MLS data yet/);
  assert.ok(!/sample\.seller@example\.com/.test(seen.user), "no email/phone sent to the model");
  // no contact consent -> never calls the model, tells the agent to hold outreach
  let called = 0; const nc = normalizePerson({ ...SELLER, tags: ["No contact consent"] });
  const r = await writeNextStep(nc, d, { generate: async () => { called++; return "{}"; } });
  assert.equal(called, 0); assert.equal(r.reason, "no_consent"); assert.equal(r.message, ""); assert.match(r.step, /hold outreach/);
});

test("Spanish people get a Spanish card suggestion", async () => {
  const { redis } = await setup();
  const p = normalizePerson({ ...SELLER, lang: "es", tags: [] });
  const d = await buildSnapshotData({ redis, person: p, mls: { ok: false, zips: [] }, nowMs: NOW });
  const s = templateNextStep(p, d, { agent: { name: "Ana" } });
  assert.match(s.step, /Aún no hay datos del MLS/); assert.match(s.message, /^Hola Sample, soy Ana/);
});

test("intake paths create the card: open house, website form, webhook, CSV, manual add; no address = no card", async () => {
  const { post, pub, redis } = await setup({ mls: MLS_ON });
  await seedReplica(redis);
  // manual add with an address in the replica -> card with data
  const a = (await post("u_a", { action: "create", person: SELLER })).body.person;
  assert.equal(a.snap.k, "cma");
  const g = (await post("u_a", { action: "snapshot", id: a.id })).body;
  assert.equal(g.snapshot.mlsData, true); assert.equal(g.snapshot.kind, "home"); assert.ok(g.snapshot.suggestion.step);
  // no address -> nothing stored
  const b = (await post("u_a", { action: "create", person: { first: "No", last: "Address", emails: ["n@example.com"] } })).body.person;
  assert.equal(b.snap, undefined);
  assert.deepEqual((await post("u_a", { action: "snapshot", id: b.id })).body, { snapshot: null, reason: "no_address" });
  // open house sign-in (visited home)
  const f = (await post("u_a", { action: "ohCreate", address: ADDR, city: "Woodstock", sample: true })).body;
  await pub({ action: "signin", name: "Sample Visitor", email: "v@example.com", phone: "815-555-0177", consent: true, startedAt: NOW - 30000, website: "", t: f.token });
  const v = (await post("u_a", { action: "list" })).body.people.find((x) => x.name === "Sample Visitor");
  assert.ok(v.snap && v.hasAddress);
  assert.equal((await post("u_a", { action: "snapshot", id: v.id })).body.snapshot.kind, "visited");
  // website form (owner queue) with a property address that isn't in the replica -> "none" badge
  await pub({ action: "lead", name: "Web Seller", email: "w@example.com", propertyAddress: "77 Nowhere Rd, Woodstock, IL 60098", consent: true, startedAt: NOW - 20000 });
  const w = (await post("owner", { action: "list" })).body.people.find((x) => x.name === "Web Seller");
  assert.deepEqual({ k: w.snap.k }, { k: "none" });
  // webhook
  const k = (await post("u_a", { action: "hook" })).body;
  await pub({ name: "Hook Seller", email: "hook@example.com", propertyAddress: ADDR }, { query: { hook: k.secret, provider: "zillow" } });
  const hk = (await post("u_a", { action: "list" })).body.people.find((x) => x.name === "Hook Seller");
  assert.equal(hk.snap.k, "cma");
  // CSV import with an Address column
  const r = await post("u_a", { action: "import", csv: "Name,Email,Address\nCsv Seller,csv@example.com,\"412 Example Maple Ln, Woodstock, IL 60098\"\nCsv NoAddr,csv2@example.com,\n" });
  assert.equal(r.body.created, 2);
  const people = (await post("u_a", { action: "list" })).body.people;
  assert.equal(people.find((x) => x.name === "Csv Seller").snap.k, "cma");
  assert.equal(people.find((x) => x.name === "Csv NoAddr").snap, null);
  // changing the address rebuilds the card; clearing it removes it
  const up = (await post("u_a", { action: "update", id: a.id, person: { address: "77 Nowhere Rd, Woodstock, IL 60098" } })).body.person;
  assert.equal(up.snap.k, "none");
  assert.equal((await post("u_a", { action: "snapshot", id: a.id })).body.snapshot.address, "77 Nowhere Rd, Woodstock, IL 60098");
  const cleared = (await post("u_a", { action: "update", id: a.id, person: { address: "" } })).body.person;
  assert.equal(cleared.snap, undefined); assert.equal(await redis.get(`crm:snap:${a.id}`), null);
});

test("regenerate: agent-entered data saved and used; AI next step is capped per agent, owner uncapped, no key = template", async () => {
  const gen = async () => JSON.stringify({ step: "Call to ask about their timing.", message: `Hi Sample, when's a good time to talk about ${ADDR}?` });
  const { post, calls } = await setup({ snapCap: 2, generate: gen });
  const a = (await post("u_a", { action: "create", person: { ...SELLER, tags: [] } })).body.person;
  const r1 = (await post("u_a", { action: "snapshotRefresh", id: a.id, property: { estLow: 410000, estHigh: 450000, sqft: 1900 }, agent: { name: "Sample Agent" } })).body;
  assert.equal(r1.snapshot.suggestion.source, "ai");
  assert.deepEqual(r1.snapshot.estimates.map((e) => e.basis), ["agent"]);
  assert.equal(r1.property.estLow, 410000);
  assert.equal((await post("u_a", { action: "get", id: a.id })).body.person.snap.k, "agent");
  assert.equal((await post("u_a", { action: "snapshotRefresh", id: a.id })).body.snapshot.suggestion.source, "ai"); // property kept when omitted
  const third = (await post("u_a", { action: "snapshotRefresh", id: a.id })).body.snapshot;
  assert.equal(third.suggestion.source, "template"); assert.equal(third.suggestion.reason, "daily_cap");
  assert.equal(third.estimates.length, 1, "data still refreshes when the AI cap is hit");
  for (let i = 0; i < 4; i++) assert.equal((await post("owner", { action: "snapshotRefresh", id: a.id })).body.snapshot.suggestion.source, "ai");
  assert.equal(calls.generate, 6);
  // "Add as task" keeps the message as the task's draft
  const tk = (await post("u_a", { action: "task", id: a.id, task: { title: "Send the snapshot follow-up", type: "text", draft: "Hi Sample, when's a good time?" } })).body.person.tasks.find((x) => x.title === "Send the snapshot follow-up");
  assert.equal(tk.draft, "Hi Sample, when's a good time?");
  // ai:false = template, no model call
  assert.equal((await post("u_a", { action: "snapshotRefresh", id: a.id, ai: false })).body.snapshot.suggestion.source, "template");
  assert.equal(calls.generate, 6);
  assert.equal((await post("u_a", { action: "snapshotRefresh", id: a.id, property: { estLow: 9e5, estHigh: 1e5 } })).statusCode, 400);
  const nk = await setup({ aiKey: false });
  const b = (await nk.post("u_a", { action: "create", person: SELLER })).body.person;
  const rr = (await nk.post("u_a", { action: "snapshotRefresh", id: b.id })).body.snapshot;
  assert.equal(rr.suggestion.reason, "ai_not_configured"); assert.equal(nk.calls.generate, 0);
  assert.equal(snapshotCapFrom({}), 30); assert.equal(snapshotCapFrom({ LEAD_SNAPSHOT_DAILY_CAP: "5" }), 5); assert.equal(snapshotCapFrom({ LEAD_SNAPSHOT_DAILY_CAP: "0" }), 0); assert.equal(snapshotCapFrom({ LEAD_SNAPSHOT_DAILY_CAP: "nope" }), 30);
});

test("access: an agent can't read or refresh another agent's card; delete removes the card", async () => {
  const { post, pub, redis } = await setup();
  const a = (await post("u_a", { action: "create", person: SELLER })).body.person;
  assert.equal((await post("u_b", { action: "snapshot", id: a.id })).statusCode, 404);
  assert.equal((await post("u_b", { action: "snapshotRefresh", id: a.id })).statusCode, 404);
  assert.ok([401, 403].includes((await pub({ action: "snapshot", id: a.id })).statusCode));
  assert.equal((await post("owner", { action: "snapshot", id: a.id })).statusCode, 200);
  // a card or property can't be forged through a plain update
  await post("u_a", { action: "update", id: a.id, person: { snap: { k: "cma", a: 1, b: 2 }, property: { estLow: 1, estHigh: 2 }, first: "Renamed" } });
  const got = (await post("u_a", { action: "get", id: a.id })).body.person;
  assert.equal(got.first, "Renamed"); assert.notEqual(got.snap?.a, 1); assert.equal(got.property, undefined);
  assert.ok(await redis.get(`crm:snap:${a.id}`));
  await post("u_a", { action: "delete", id: a.id });
  assert.equal(await redis.get(`crm:snap:${a.id}`), null);
});
