// Plain-language portal search (English and Spanish). No network, no paid AI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createIdxHandler } from "../api/idx.js";
import { createCrmHandler } from "../api/crm.js";
import { applyRecords } from "../lib/mls-grid.js";
import { clearDisplayCache } from "../lib/idx-public.js";
import { listSearchesFor } from "../lib/idx-alerts.js";
import { getActivity } from "../lib/crm-store.js";
import { PresentRedis, presentDeps, tokenFor, addAgent, SECRET } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";
import {
  aiSearchEnabled, detectLang, parsePromptLocal, interpretPrompt, matchListings, suggestAdjustments,
  savePlainSearch, listPlainSearches, MAX_PER_PERSON,
} from "../lib/portal-ai-search.js";

const NOW = Date.parse("2026-12-06T15:00:00Z");
const HOUR = 3600000;
const EN = "3-bed home in Woodstock under $350k with a garage";
const ES = "casa de 3 recámaras en Berwyn menos de 350 mil con garaje";
const ZIPS = ["60098", "60402"];
const ENV = { IDX_PUBLIC_ENABLED: "1", IDX_ALERTS_ENABLED: "1", IDX_PORTAL_ENABLED: "1", PORTAL_AI_SEARCH_ENABLED: "1", APP_SECRET: SECRET };

const reso = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 340000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 0, LivingArea: 1800, YearBuilt: 1999,
  UnparsedAddress: `${k} Oak St, Woodstock, IL 60098`, City: "Woodstock", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: "2026-12-01T00:00:00.000Z", MlgCanView: true, MlgCanUse: ["IDX"],
  ListOfficeName: "Sample Office Realty", PublicRemarks: "Updated kitchen.", GarageSpaces: 2,
  InternetEntireListingDisplayYN: true, InternetAddressDisplayYN: true,
  ...over,
});

function home(fields) {
  return {
    c: {
      source: "mls", rawStatus: "Active", canUse: ["IDX"], internetDisplay: true, addressDisplay: true,
      officeName: "Sample Office Realty", state: "IL", zip: "60098", address: "10 Oak St",
      city: "Woodstock", listPrice: 340000, beds: 3, bathsFull: 2, bathsHalf: 0,
      subType: "Single Family Residence", garage: 2, remarks: "",
      ...fields,
    },
    photos: [],
  };
}

async function seeded(records) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ZIPS);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - HOUR }));
  return redis;
}
function setup(redis, env = ENV, { aiKey = false, generate } = {}) {
  const sent = [];
  const { deps, calls } = presentDeps({ redis, env, now: NOW, aiKey, generate, mls: { ok: true, token: "t", zips: ZIPS } });
  deps.makeEmailSender = () => ({ mode: "dry_run", async send(m) { sent.push(m); return { ok: true, mode: "dry_run" }; } });
  return { deps, calls, sent, h: createIdxHandler(deps) };
}
async function hit(h, { method = "GET", query = {}, body, headers = {}, ip = "203.0.113.9" } = {}) {
  const res = mockRes();
  res.send = (b) => { res.body = b; return res; };
  await h(mockReq({ method, token: null, client: null, query, body, headers: { "x-forwarded-for": ip, ...headers } }), res);
  return res;
}
const post = (h, body, cookie, extra = {}) => hit(h, { method: "POST", body: { agent: "miguel-soza", ...body }, headers: { ...(cookie ? { cookie } : {}), ...extra } });
async function signIn(h, sent, email = "client@example.com") {
  await post(h, { action: "portal_link", email });
  const tok = /portal_login=([A-Za-z0-9_-]+)/.exec(sent[sent.length - 1].text)[1];
  const l = await hit(h, { method: "POST", query: { portal_login: tok, agent: "miguel-soza" } });
  return l.headers["set-cookie"].split(";")[0];
}
async function crm(redis, env, body, account = "owner") {
  const res = mockRes();
  await createCrmHandler(presentDeps({ redis, env, now: NOW }).deps)(mockReq({ token: tokenFor(account), body }), res);
  return res;
}

test("flag is off unless set the same way as the other portal flags", () => {
  assert.equal(aiSearchEnabled({}), false);
  for (const v of ["", "0", "false", "no", "off"]) assert.equal(aiSearchEnabled({ PORTAL_AI_SEARCH_ENABLED: v }), false, String(v));
  for (const v of ["1", "true", "yes", "on", " TRUE "]) assert.equal(aiSearchEnabled({ PORTAL_AI_SEARCH_ENABLED: v }), true, v);
});

test("English and Spanish sentences become the same kind of filters", () => {
  assert.equal(detectLang(EN), "en");
  assert.equal(detectLang(ES), "es");
  const en = parsePromptLocal(EN);
  assert.equal(en.where, "woodstock");
  assert.equal(en.max, 350000);
  assert.equal(en.min, null);
  assert.equal(en.beds, 3);
  assert.equal(en.baths, 0);
  assert.deepEqual(en.features, ["garage"]);
  assert.equal(en.type, "");
  const es = parsePromptLocal(ES);
  assert.equal(es.where, "berwyn");
  assert.equal(es.max, 350000);
  assert.equal(es.beds, 3);
  assert.deepEqual(es.features, ["garage"]);
  assert.equal(es.type, "");
});

test("parser covers prices, counts, ZIPs, home types, and feature words in both languages", () => {
  assert.equal(parsePromptLocal("under 350").max, 350000);
  assert.equal(parsePromptLocal("más de 200 mil").min, 200000);
  assert.equal(parsePromptLocal("menos de 1.2 millones").max, 1200000);
  assert.deepEqual(
    { min: parsePromptLocal("between 200k and 350k in 60618").min, max: parsePromptLocal("between 200k and 350k in 60618").max, where: parsePromptLocal("between 200k and 350k in 60618").where },
    { min: 200000, max: 350000, where: "60618" },
  );
  assert.equal(parsePromptLocal("entre 200 y 350 mil").min, 200000);
  assert.equal(parsePromptLocal("entre 200 y 350 mil").max, 350000);
  assert.equal(parsePromptLocal("2 baños y medio").baths, 2.5);
  assert.equal(parsePromptLocal("2.5 baths and tres recámaras").beds, 3);
  assert.equal(parsePromptLocal("2.5 baths and tres recámaras").baths, 2.5);
  assert.equal(parsePromptLocal("ZIP 60098").where, "60098");
  assert.equal(parsePromptLocal("código postal 60618").where, "60618");
  assert.equal(parsePromptLocal("departamento en Oak Park con piscina").type, "Condominium");
  assert.equal(parsePromptLocal("departamento en Oak Park con piscina").where, "oak park");
  assert.deepEqual(parsePromptLocal("departamento en Oak Park con piscina").features, ["pool"]);
  assert.equal(parsePromptLocal("townhouse in Berwyn").type, "Townhouse");
  assert.equal(parsePromptLocal("house in Woodstock").type, "Single Family Residence");
  const feats = parsePromptLocal("basement, fenced yard, and a fireplace");
  assert.deepEqual(feats.features, ["basement", "yard", "fireplace", "fenced"]);
  const esFeats = parsePromptLocal("sótano, patio y chimenea");
  assert.deepEqual(esFeats.features, ["basement", "yard", "fireplace"]);
  assert.equal(parsePromptLocal("coming soon in Woodstock").status, "coming_soon");
  assert.equal(parsePromptLocal("solo activas en Berwyn").status, "active");
  assert.equal(parsePromptLocal("no garage").features.length, 0);
});

test("exact matches, one-rule close matches, and thin-result suggestions", () => {
  const filters = parsePromptLocal(EN);
  const recs = [
    home({ listingId: "EXACT" }),
    home({ listingId: "PRICE", listPrice: 370000 }),
    home({ listingId: "NOGARAGE", garage: 0, remarks: "Bright rooms." }),
    home({ listingId: "FAR", listPrice: 420000 }),
    home({ listingId: "CITY", city: "Berwyn", zip: "60402" }),
    home({ listingId: "TWO", listPrice: 370000, garage: 0, remarks: "" }),
    home({ listingId: "CONDO", subType: "Condominium" }),
    home({ listingId: "HIDDEN", addressDisplay: false, remarks: "Secret garage note UNIQUE_REMARK_XYZ" }),
  ];
  const en = matchListings(recs, filters, { lang: "en" });
  const ids = (rows, pick) => rows.map(pick);
  assert.deepEqual(ids(en.exact, (c) => c.id), ["EXACT", "CONDO", "HIDDEN"]);
  assert.equal(en.close.find((x) => x.card.id === "PRICE").bent.key, "max");
  assert.match(en.close.find((x) => x.card.id === "PRICE").bent.label, /Close match/);
  assert.match(en.close.find((x) => x.card.id === "PRICE").bent.label, /\$370,000/);
  assert.match(en.close.find((x) => x.card.id === "PRICE").bent.label, /\$350,000/);
  assert.equal(en.close.find((x) => x.card.id === "NOGARAGE").bent.key, "feature:garage");
  assert.ok(!en.close.some((x) => x.card.id === "FAR" || x.card.id === "CITY" || x.card.id === "TWO"));
  assert.ok(!JSON.stringify(en).includes("UNIQUE_REMARK_XYZ"));
  assert.ok(!("remarks" in en.exact[0]));
  const es = matchListings(recs, filters, { lang: "es" });
  assert.match(es.close.find((x) => x.card.id === "PRICE").bent.label, /Casi coincide/);
  assert.match(es.close.find((x) => x.card.id === "PRICE").bent.label, /\$370,000/);

  const typed = matchListings(recs, parsePromptLocal("3-bed house in Woodstock under $350k with a garage"), { lang: "en" });
  assert.ok(typed.exact.some((c) => c.id === "EXACT"));
  assert.equal(typed.close.find((x) => x.card.id === "CONDO").bent.key, "type");
  assert.match(typed.close.find((x) => x.card.id === "CONDO").bent.label, /Condo/);

  const beds = matchListings([home({ listingId: "B2", beds: 2 })], { where: "woodstock", beds: 3 }, { lang: "en" });
  assert.equal(beds.close[0].bent.key, "beds");
  const baths = matchListings([home({ listingId: "BA", bathsFull: 2 })], { where: "woodstock", baths: 3 }, { lang: "en" });
  assert.equal(baths.close[0].bent.key, "baths");

  const sug = suggestAdjustments(filters, { exactCount: 1, lang: "en" });
  assert.ok(sug.some((s) => s.id === "max" && s.filters.max === 385000));
  assert.match(sug.find((s) => s.id === "max").label, /\$385,000/);
  assert.ok(sug.some((s) => s.id === "drop-garage" && !s.filters.features.includes("garage")));
  assert.equal(suggestAdjustments(filters, { exactCount: 3, lang: "en" }).length, 0);
  const sugEs = suggestAdjustments(parsePromptLocal(ES), { exactCount: 0, lang: "es" });
  assert.match(sugEs.find((s) => s.id === "drop-garage").label, /garaje/i);
  assert.match(sugEs.find((s) => s.id === "where").label, /zonas/);
});

test("AI output is used only when each value is in the sentence; failures use the local parser", async () => {
  let calls = 0;
  const generate = async (p) => { calls++; return p.user; };
  const off = await interpretPrompt(EN, { generate, hasAiKey: false });
  assert.equal(calls, 0);
  assert.equal(off.source, "fallback");
  assert.equal(off.filters.where, "woodstock");

  const odd = "quisiera algo por Woodstock, tope 280000, con sotano";
  const local = parsePromptLocal(odd);
  assert.equal(local.where, "");
  assert.equal(local.max, null);
  assert.deepEqual(local.features, ["basement"]);

  calls = 0;
  const ai = await interpretPrompt(odd, {
    hasAiKey: true,
    generate: async () => JSON.stringify({ where: "Woodstock", max: 280000, beds: 0, features: ["basement", "pool"] }),
  });
  assert.equal(ai.source, "ai");
  assert.equal(ai.filters.where, "woodstock");
  assert.equal(ai.filters.max, 280000);
  assert.deepEqual(ai.filters.features, ["basement"]);

  const junk = await interpretPrompt(EN, { hasAiKey: true, generate: async () => "not json" });
  assert.equal(junk.source, "fallback");
  assert.equal(junk.filters.max, 350000);
  const blown = await interpretPrompt(EN, { hasAiKey: true, generate: async () => { throw new Error("down"); } });
  assert.equal(blown.source, "fallback");
  assert.equal(blown.filters.where, "woodstock");

  const halluc = await interpretPrompt(EN, {
    hasAiKey: true,
    generate: async () => JSON.stringify({ where: "evanston", max: 999999, beds: 9, features: ["pool"] }),
  });
  assert.equal(halluc.source, "fallback");
  assert.equal(halluc.filters.where, "woodstock");
  assert.equal(halluc.filters.max, 350000);
  assert.equal(halluc.filters.beds, 3);
  assert.deepEqual(halluc.filters.features, ["garage"]);

  let saw = null;
  const fh = await interpretPrompt("no kids, 3 bed in Woodstock under 300k", {
    hasAiKey: true,
    generate: async (p) => { saw = p; return "{}"; },
  });
  assert.equal(saw, null);
  assert.match(fh.notice, /homes, not people/i);
  assert.equal(fh.filters.where, "woodstock");
  assert.equal(fh.filters.max, 300000);
  assert.equal(fh.filters.beds, 3);
  const fhEs = await interpretPrompt("sin niños, 3 recámaras en Berwyn", { lang: "es", hasAiKey: false });
  assert.match(fhEs.notice, /no personas/);
});

test("flag off: portal, page, and CRM behave as they did before", async () => {
  const redis = await seeded([reso("1")]);
  const off = { IDX_PUBLIC_ENABLED: "1", IDX_ALERTS_ENABLED: "1", IDX_PORTAL_ENABLED: "1" };
  const { h, sent } = setup(redis, off);
  const cookie = await signIn(h, sent);
  assert.equal((await post(h, { action: "portal_ai_search", prompt: EN }, cookie)).statusCode, 404);
  assert.equal((await post(h, { action: "portal_ai_search", prompt: EN })).statusCode, 404);
  assert.equal((await post(h, { action: "portal_me" }, cookie)).statusCode, 200);
  const page = await hit(h, { query: { view: "page", agent: "miguel-soza", listing: "account" } });
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes("portal-ai-search"));
  assert.ok(!page.body.includes("Describe the home you want"));
  const list = await hit(h, { query: { agent: "miguel-soza" } });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(Object.keys(list.body).sort(), ["capped", "page", "pageSize", "results", "stale", "total", "updatedAt"]);
  const [pid] = await redis.smembers("crm:people:all");
  const panel = await crm(redis, off, { action: "idxAlerts", id: pid });
  assert.equal(panel.statusCode, 200);
  assert.equal(panel.body.alerts.plainSearches, undefined);
  assert.equal((await crm(redis, off, { action: "idxAiAdjust", id: pid, searchId: "x", filters: { where: "woodstock" } })).statusCode, 404);
  assert.ok(![...redis.kv.keys()].some((k) => k.startsWith("idx:ais:")));
});

test("signed-in search returns exact and close homes, logs the words, and stays inside the card fields", async () => {
  const records = [
    reso("1", { ListPrice: 340000, GarageSpaces: 2, PublicRemarks: "UNIQUE_REMARK_XYZ yard" }),
    reso("2", { ListPrice: 370000, GarageSpaces: 2, PublicRemarks: "Garage." }),
    reso("3", { ListPrice: 330000, GarageSpaces: 0, PublicRemarks: "Bright rooms." }),
    reso("5", { ListPrice: 420000, GarageSpaces: 2 }),
    reso("9", { City: "Berwyn", PostalCode: "60402", UnparsedAddress: "9 Oak St, Berwyn, IL 60402", ListPrice: 300000, GarageSpaces: 2 }),
  ];
  const redis = await seeded(records);
  let sentToModel = null;
  const { h, sent, calls } = setup(redis, ENV, {
    aiKey: true,
    generate: async (p) => { sentToModel = p; return JSON.stringify({ where: "woodstock", max: 350000, beds: 3, features: ["garage"] }); },
  });
  const cookie = await signIn(h, sent);
  assert.equal((await post(h, { action: "portal_ai_search", prompt: EN })).statusCode, 401);
  assert.equal((await post(h, { action: "portal_ai_search", prompt: "   " }, cookie)).statusCode, 400);
  assert.equal((await post(h, { action: "portal_ai_search", prompt: EN }, cookie, { origin: "https://evil.example" })).statusCode, 403);
  const r = await post(h, { action: "portal_ai_search", prompt: EN }, cookie);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.lang, "en");
  assert.equal(r.body.source, "ai");
  assert.equal(r.body.filters.where, "woodstock");
  assert.equal(r.body.filters.max, 350000);
  assert.ok(r.body.chips.some((c) => c.label === "Up to $350,000"));
  assert.deepEqual(r.body.exact.map((c) => c.id), ["MRD1"]);
  assert.ok(r.body.close.some((x) => x.card.id === "MRD2" && x.bent.key === "max"));
  assert.ok(r.body.close.some((x) => x.card.id === "MRD3" && x.bent.key === "feature:garage"));
  assert.ok(!r.body.exact.concat(r.body.close.map((x) => x.card)).some((c) => c.id === "MRD5" || c.id === "MRD9"));
  assert.ok(r.body.exact[0].office && r.body.exact[0].url.includes("/homes/miguel-soza/MRD1"));
  assert.ok(!JSON.stringify(r.body).includes("UNIQUE_REMARK_XYZ"));
  assert.equal(sentToModel.user, EN);
  assert.ok(!sentToModel.system.includes("UNIQUE_REMARK_XYZ"));
  assert.equal(calls.generate, 1);
  assert.equal(r.body.thin, true);
  assert.ok(r.body.suggestions.length >= 2);
  const [pid] = await redis.smembers("crm:people:all");
  const act = await getActivity(redis, pid);
  assert.ok(act.some((a) => a.text.includes(EN) && a.by === "client-portal"));
  const panel = await crm(redis, ENV, { action: "idxAlerts", id: pid });
  assert.equal(panel.body.alerts.plainSearches.length, 1);
  assert.equal(panel.body.alerts.plainSearches[0].prompt, EN);

  const es = await post(h, { action: "portal_ai_search", prompt: ES, lang: "es" }, cookie);
  assert.equal(es.statusCode, 200);
  assert.equal(es.body.lang, "es");
  assert.equal(es.body.filters.where, "berwyn");
  assert.ok(es.body.exact.some((c) => c.id === "MRD9"));
  assert.ok(es.body.chips.some((c) => /Hasta \$350,000/.test(c.label)));
  assert.match(es.body.summary, /Berwyn/);

  const edited = await post(h, { action: "portal_ai_search", edited: true, id: r.body.id, filters: { ...r.body.filters, max: 400000 } }, cookie);
  assert.equal(edited.statusCode, 200);
  assert.equal(edited.body.source, "edited");
  assert.ok(edited.body.exact.some((c) => c.id === "MRD2"));

  const page = await hit(h, { query: { view: "page", agent: "miguel-soza", listing: "account" } });
  assert.ok(page.body.includes("portal-ai-search"));
  assert.ok(page.body.includes("Describe the home you want"));
  assert.ok(page.body.includes("Describe la casa que buscas"));
  const publicList = await hit(h, { query: { agent: "miguel-soza", where: "woodstock" } });
  assert.ok(Array.isArray(publicList.body.results));
  assert.equal(publicList.body.exact, undefined);
  const otherPage = await hit(h, { query: { view: "page", agent: "miguel-soza" } });
  assert.ok(!otherPage.body.includes("portal-ai-search"));
});

test("agent can read, adjust, and save a client's plain-language search", async () => {
  const redis = await seeded([reso("1")]);
  const { h, sent } = setup(redis);
  const cookie = await signIn(h, sent);
  const r = await post(h, { action: "portal_ai_search", prompt: EN }, cookie);
  assert.equal(r.statusCode, 200);
  const [pid] = await redis.smembers("crm:people:all");
  await addAgent(redis, "u_a2");
  assert.equal((await crm(redis, ENV, { action: "idxAiAdjust", id: pid, searchId: r.body.id, filters: { where: "berwyn" } }, "guest")).statusCode, 403);
  assert.equal((await crm(redis, ENV, { action: "idxAiAdjust", id: pid, searchId: r.body.id, filters: { where: "berwyn" } }, "u_a2")).statusCode, 404);
  const bad = await crm(redis, ENV, { action: "idxAiAdjust", id: pid, searchId: r.body.id, filters: { where: "", max: "", beds: "", baths: "", type: "", features: [] } });
  assert.equal(bad.statusCode, 400);
  const adj = await crm(redis, ENV, { action: "idxAiAdjust", id: pid, searchId: r.body.id, filters: { where: "berwyn", max: 360000 } });
  assert.equal(adj.statusCode, 200);
  assert.equal(adj.body.alerts.plainSearches[0].filters.where, "berwyn");
  assert.equal(adj.body.alerts.plainSearches[0].filters.max, 360000);
  assert.deepEqual(adj.body.alerts.plainSearches[0].filters.features, ["garage"]);
  const saved = await crm(redis, ENV, { action: "idxAiSave", id: pid, searchId: r.body.id });
  assert.equal(saved.statusCode, 200);
  assert.ok(saved.body.alerts.plainSearches[0].savedSearchId);
  const searches = await listSearchesFor(redis, pid);
  assert.equal(searches.length, 1);
  assert.equal(searches[0].filters.where, "berwyn");
  assert.equal(searches[0].filters.features, undefined);
  const act = await getActivity(redis, pid);
  assert.ok(act.some((a) => /listing alert/.test(a.text) && /garage/.test(a.text)));
  const html = fs.readFileSync(new URL("../public/crm.html", import.meta.url), "utf8");
  assert.ok(html.includes("plainSearches") && html.includes("idxAiSave") && html.includes("idxAiAdjust"));
});

test("only the newest 30 plain-language searches are kept", async () => {
  const redis = new PresentRedis();
  for (let i = 0; i < MAX_PER_PERSON + 1; i++) {
    await savePlainSearch(redis, { id: "s" + i, personId: "person1", prompt: "p" + i, lang: "en", filters: { where: "woodstock", beds: 3 }, at: i });
  }
  const rows = await listPlainSearches(redis, "person1");
  assert.equal(rows.length, MAX_PER_PERSON);
  assert.ok(!rows.some((s) => s.id === "s0"));
  assert.ok(rows.some((s) => s.id === "s" + MAX_PER_PERSON));
});
