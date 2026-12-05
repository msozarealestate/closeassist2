import { test } from "node:test";
import assert from "node:assert/strict";
import * as PDFLib from "pdf-lib";
import qrcode from "qrcode-generator";
import { checkFairHousing } from "../lib/fair-housing.js";
import { normalizeListing, checkFacts, featuresIn, ListingError } from "../lib/listing-facts.js";
import { templateKit, checkKit, writeKit, parseAiJson, kitPrompts, FIELDS, SAMPLE_LISTING } from "../lib/launch-kit.js";
import { kitCapFrom } from "../lib/launch-http.js";
import { createLaunchKitHandler } from "../api/launch-kit.js";
import { createShareHandler } from "../api/present-share.js";
import { buildFlyer, buildPostcard } from "../public/js/kit-pdf.mjs";
import { qrMatrix, qrSvg } from "../public/js/kit-qr.mjs";
import { presentDeps, tokenFor, addAgent, call } from "./present-helpers.js";

const listing = () => normalizeListing(SAMPLE_LISTING);
const blocks = (flags) => flags.filter((f) => f.severity === "block");
const ids = (flags) => flags.map((f) => f.id);

// ---------- fair housing ----------
test("fair housing: flags familial-status wording in EN and ES", () => {
  for (const s of ["Perfect for families!", "Great for kids", "A family-friendly home", "Ideal for young couples", "Ideal para familias", "perfecta para parejas jóvenes", "Adults only", "solo adultos"]) {
    const f = checkFairHousing(s);
    assert.ok(f.some((x) => x.id === "familial" && x.severity === "block"), s);
  }
});

test("fair housing: religion, national origin, sex, disability, age", () => {
  assert.equal(checkFairHousing("Walking distance to church")[0].id, "religion");
  assert.equal(checkFairHousing("Cerca de la iglesia")[0].id, "religion");
  assert.equal(checkFairHousing("in a Christian neighborhood")[0].id, "religion");
  assert.equal(checkFairHousing("an English-speaking neighborhood")[0].id, "national_origin");
  assert.equal(checkFairHousing("Huge man cave")[0].id, "sex");
  assert.equal(checkFairHousing("Not suitable for handicapped buyers")[0].id, "disability");
  assert.equal(checkFairHousing("Perfect for retirees")[0].id, "age");
});

test("fair housing: steering and school claims are cautions (EN + ES)", () => {
  for (const s of ["Exclusive neighborhood", "safe neighborhood", "barrio exclusivo", "zona segura", "Top-rated schools", "buenas escuelas"]) {
    const f = checkFairHousing(s);
    assert.equal(f.length, 1, s);
    assert.equal(f[0].severity, "caution", s);
  }
});

test("fair housing: describing the property is fine (no false positives)", () => {
  for (const s of ["Cozy family room with a fireplace", "No-step entry and wide hallways", "Four bedrooms, two baths", "Fenced backyard", "Sala familiar con chimenea", "Primary suite with walk-in closet"]) {
    assert.deepEqual(checkFairHousing(s), [], s);
  }
});

// ---------- no invented facts ----------
test("facts: wrong room counts, sizes, and numbers are blocked", () => {
  const l = listing();
  const f = checkFacts("Stunning 5-bedroom, 3 bath home with 3,000 sq ft, built in 1999, 3-car garage.", l);
  assert.ok(ids(f).includes("beds_mismatch"));
  assert.ok(ids(f).includes("baths_mismatch"));
  assert.ok(ids(f).includes("year_mismatch"));
  assert.ok(ids(f).includes("garage_mismatch"));
  assert.ok(f.some((x) => x.id === "number_not_in_listing" && x.match === "3,000"));
  assert.ok(checkFacts("Prices up 37% this year", l).some((x) => x.match === "37"));
});

test("facts: correct numbers pass in many formats; phones, times, URLs ignored", () => {
  const l = listing();
  const ok = "4 bedrooms, 2.5 baths, 2,150 sq ft, built in 2004, 2-car garage. Offered at $389,000 ($389K). Call (555) 123-4567. Open Saturday 11 AM–1 PM, December 12. https://example.com/listing.html?view=abc.123 #Exampleton60000";
  assert.deepEqual(blocks(checkFacts(ok, l)), []);
  assert.deepEqual(blocks(checkFacts("4 recámaras, 2.5 baños, 2,150 pies cuadrados, construida en 2004, garaje para 2 autos. $389,000.", l)), []);
});

test("facts: features not in the listing are blocked; listed ones pass in either language", () => {
  const l = listing();
  const bad = checkFacts("Enjoy the pool, granite counters, a new roof, and lake views.", l);
  const feats = bad.filter((x) => x.id === "feature_not_in_listing").map((x) => x.feature).sort();
  assert.deepEqual(feats, ["granite", "lake", "new_roof", "pool", "view"]);
  assert.deepEqual(blocks(checkFacts("Pisos de madera, isla de cocina con cuarzo, sótano terminado, patio cercado y chimenea.", l)), []);
  assert.deepEqual(blocks(checkFacts("Hardwood floors, quartz island, finished basement, fenced backyard, fireplace.", l)), []);
});

test("facts: place names aren't treated as features", () => {
  const l = normalizeListing({ ...SAMPLE_LISTING, address: "12 Lake Street", city: "Crystal Lake", features: [] , notes: ""});
  assert.deepEqual(blocks(checkFacts("Just listed at 12 Lake Street in Crystal Lake.", l)), []);
  assert.ok(blocks(checkFacts("Just listed in Crystal Lake with lake views.", l)).length > 0);
});

test("facts: MLS description must not drop listed features or core facts", () => {
  const l = listing();
  const f = checkFacts("A lovely home in Exampleton with a fireplace.", l, { requireFeatures: true });
  const missing = f.filter((x) => x.id === "feature_missing").map((x) => x.feature);
  assert.ok(missing.includes("hardwood") && missing.includes("finished_basement"));
  assert.ok(ids(f).includes("beds_missing"));
  assert.ok(f.every((x) => x.severity === "caution"));
});

test("facts: unverifiable promises are cautions", () => {
  const f = checkFacts("This one won't last — best value in town, guaranteed!", listing());
  assert.ok(f.filter((x) => x.id === "unverifiable_claim").length >= 2);
});

test("listing validation", () => {
  assert.throws(() => normalizeListing({ price: 1 }), (e) => e instanceof ListingError && e.code === "no_address");
  assert.throws(() => normalizeListing({ address: "1 A St" }), (e) => e.code === "no_price");
  const l = normalizeListing({ address: "1 A St", price: "$300,000", features: "Deck\n\nPool", url: "javascript:alert(1)" });
  assert.equal(l.price, 300000);
  assert.deepEqual(l.features, ["Deck", "Pool"]);
  assert.equal(l.url, "");
});

// ---------- templates ----------
test("templates (EN + ES) pass every check and cover all fields", () => {
  const l = listing();
  for (const lang of ["en", "es"]) {
    const kit = templateKit(l, lang, { name: "Ana Agent", phone: "(555) 010-0000", brokerage: "Demo Realty" });
    for (const f of FIELDS) assert.equal(typeof kit[f], "string", f);
    const flags = checkKit(kit, l);
    for (const f of FIELDS) assert.deepEqual(flags[f], [], `${lang}.${f}: ${JSON.stringify(flags[f])}`);
    assert.match(kit.instagram, lang === "es" ? /#NuevoListado/ : /#JustListed/);
    assert.match(kit.openHouse, lang === "es" ? /Casa abierta/ : /Open house/);
  }
  const noOh = templateKit(normalizeListing({ ...SAMPLE_LISTING, openHouse: null }), "en");
  assert.equal(noOh.openHouse, "");
});

// ---------- AI path (stubbed) ----------
test("AI: clean fields kept, invented or fair-housing fields replaced with the template", async () => {
  const l = listing();
  const tpl = templateKit(l, "en");
  const ai = { ...tpl, mls: "Hardwood floors, quartz kitchen island, finished basement, fenced backyard with patio, fireplace — 4 bedrooms, 2.5 baths.", instagram: "Perfect for families! 🏡 #JustListed", facebook: "Pool and a 3-car garage! #JustListed", linkedin: "New listing: 4 bedrooms, 2.5 baths. #RealEstate" };
  const out = await writeKit(l, { lang: "en", generate: async () => "```json\n" + JSON.stringify(ai) + "\n```" });
  assert.equal(out.fields.mls, "ai");
  assert.equal(out.fields.linkedin, "ai");
  assert.equal(out.fields.instagram, "template");
  assert.equal(out.kit.instagram, tpl.instagram);
  assert.ok(out.rejected.instagram.some((r) => r.id === "familial"));
  assert.equal(out.fields.facebook, "template");
  assert.ok(out.rejected.facebook.some((r) => r.id === "feature_not_in_listing"));
  assert.ok(out.rejected.facebook.some((r) => r.id === "garage_mismatch"));
});

test("AI: errors, junk output, or no key fall back to templates", async () => {
  const l = listing();
  assert.equal((await writeKit(l, { generate: async () => { throw new Error("down"); } })).reason, "ai_error");
  assert.equal((await writeKit(l, { generate: async () => "not json" })).reason, "ai_bad_output");
  assert.equal((await writeKit(l, {})).reason, "ai_not_configured");
  assert.equal(parseAiJson('noise {"mls":"x"} trailing').mls, "x");
});

test("AI prompt carries the facts-only and fair-housing rules", () => {
  const p = kitPrompts(listing(), "es", { name: "Ana" });
  assert.match(p.system, /Use ONLY the facts/);
  assert.match(p.system, /FAIR HOUSING/);
  assert.match(p.system, /Spanish/);
  assert.ok(!/"source"/.test(p.user));
});

// ---------- API: auth + caps ----------
const body = (over = {}) => ({ action: "generate", listing: SAMPLE_LISTING, lang: "en", agent: { name: "Ana" }, ...over });

test("api: template/check/sample for any signed-in session; AI and publish need owner or active agent", async () => {
  const { deps, redis, calls } = presentDeps();
  await addAgent(redis, "u_wait", "pending");
  const h = createLaunchKitHandler({ ...deps, kitCap: () => 20 });
  assert.equal((await call(h, { token: null, body: body({ action: "template" }) })).statusCode, 401);
  const tpl = await call(h, { token: tokenFor("guest"), body: body({ action: "template", lang: "both" }) });
  assert.equal(tpl.statusCode, 200);
  assert.deepEqual(Object.keys(tpl.body.kits).sort(), ["en", "es"]);
  assert.equal((await call(h, { token: tokenFor("guest"), body: body() })).body.code, "guest_not_allowed");
  assert.equal((await call(h, { token: tokenFor("guest"), body: body({ action: "publish" }) })).statusCode, 403);
  assert.equal((await call(h, { token: tokenFor("u_wait"), body: body({ action: "template" }) })).body.code, "account_not_active");
  assert.equal(calls.generate, 0);
  const chk = await call(h, { token: tokenFor("guest"), body: { action: "check", field: "instagram", text: "Perfect for families, with a pool", listing: SAMPLE_LISTING } });
  assert.deepEqual(chk.body.flags.map((f) => f.kind).sort(), ["facts", "fair_housing"]);
  assert.equal((await call(h, { body: { action: "template", listing: { price: 1 } } })).body.code, "no_address");
});

test("api caps: agent capped per day (template fallback), owner uncapped", async () => {
  const p = presentDeps({ generate: async () => JSON.stringify(templateKit(listing(), "en")) });
  await addAgent(p.redis, "u_ok");
  const h = createLaunchKitHandler({ ...p.deps, kitCap: () => 2 });
  const a1 = await call(h, { token: tokenFor("u_ok"), body: body() });
  assert.equal(a1.body.kits.en.source, "ai");
  const a2 = await call(h, { token: tokenFor("u_ok"), body: body({ lang: "both" }) }); // 2 more requested, 1 left
  assert.equal(a2.body.kits.en.source, "ai");
  assert.equal(a2.body.kits.es.reason, "daily_cap");
  assert.equal(a2.body.reason, "daily_cap");
  const a3 = await call(h, { token: tokenFor("u_ok"), body: body() });
  assert.equal(a3.body.kits.en.source, "template");
  assert.equal(p.calls.generate, 2);
  for (let i = 0; i < 5; i++) assert.equal((await call(h, { body: body() })).body.kits.en.source, "ai");
  assert.equal(p.calls.generate, 7);
});

test("api: no AI key -> templates, model never called", async () => {
  const p = presentDeps({ aiKey: false });
  const res = await call(createLaunchKitHandler({ ...p.deps, kitCap: () => 20 }), { body: body() });
  assert.equal(res.body.reason, "ai_not_configured");
  assert.equal(res.body.kits.en.source, "template");
  assert.equal(p.calls.generate, 0);
});

test("LAUNCH_KIT_DAILY_CAP: default 20, numeric override, 0 allowed", () => {
  assert.equal(kitCapFrom({}), 20);
  assert.equal(kitCapFrom({ LAUNCH_KIT_DAILY_CAP: "5" }), 5);
  assert.equal(kitCapFrom({ LAUNCH_KIT_DAILY_CAP: "0" }), 0);
  assert.equal(kitCapFrom({ LAUNCH_KIT_DAILY_CAP: "abc" }), 20);
});

test("api publish: property page via signed share link, readable without login", async () => {
  const p = presentDeps();
  const h = createLaunchKitHandler({ ...p.deps, kitCap: () => 20 });
  const pub = await call(h, { body: { action: "publish", listing: SAMPLE_LISTING, kit: templateKit(listing(), "en"), lang: "en", branding: { brokerage: "Demo Realty" } } });
  assert.equal(pub.statusCode, 200);
  assert.match(pub.body.path, /^\/listing\.html\?view=/);
  const got = await call(createShareHandler(p.deps), { method: "GET", token: null, client: null, query: { t: pub.body.token } });
  assert.equal(got.body.presentation.kind, "listing");
  assert.equal(got.body.presentation.sample, true);
  assert.equal(got.body.presentation.listing.address, SAMPLE_LISTING.address);
  assert.equal((await call(h, { body: { action: "publish", listing: SAMPLE_LISTING, photo: "javascript:x" } })).body.code, "bad_photo");
  assert.equal((await call(h, { body: { action: "publish", listing: SAMPLE_LISTING, photo: "data:image/jpeg;base64," + "A".repeat(500 * 1024) } })).statusCode, 413);
});

// ---------- PDFs + QR ----------
const URL_ = "https://closeassist.example/listing.html?view=abc";
function pdfData(over = {}) {
  const l = listing();
  return { listing: l, kit: templateKit(l, "en"), lang: "en", sample: true, branding: { brokerage: "Demo Realty", primary: "#1f3a5f", accent: "#e0703c", license: "471.000000" }, agent: { name: "Ana Agent", phone: "(555) 010-0000", email: "ana@example.com" }, qr: qrMatrix(qrcode, URL_), openHouseLine: "Saturday, December 12, 11 AM–1 PM", ...over };
}
// 1x1 white PNG
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

test("QR: matrix and SVG", () => {
  const m = qrMatrix(qrcode, URL_);
  assert.ok(m.length >= 21 && m.length === m[0].length);
  assert.ok(m[0][0] && m[0][6] && m[6][0]); // finder pattern corner
  assert.match(qrSvg(m), /^<svg[^>]+viewBox/);
});

test("flyer PDF: letter size, branded, sample label, QR, fair-housing notice", async () => {
  const out = await buildFlyer(PDFLib, pdfData({ photo: PNG, branding: { brokerage: "Demo Realty", logo: PNG } }));
  assert.equal(String.fromCharCode(...out.bytes.slice(0, 5)), "%PDF-");
  assert.equal(out.pages, 1);
  assert.deepEqual(out.size, [612, 792]);
  const doc = await PDFLib.PDFDocument.load(out.bytes);
  const { width, height } = doc.getPage(0).getSize();
  assert.deepEqual([width, height], [612, 792]);
  assert.ok(out.texts.includes("SAMPLE LISTING – not a real property"));
  assert.ok(out.texts.includes("Offered at $389,000"));
  assert.ok(out.texts.includes("Equal Housing Opportunity"));
  assert.ok(out.texts.some((t) => t.includes("Open house: Saturday, December 12")));
  assert.ok(out.qrModules > 100);
});

test("postcard PDF: 6 x 4.25 in, front and back, Spanish labels, emoji-safe", async () => {
  const l = listing();
  const kit = { ...templateKit(l, "es"), postcardHeadline: "¡Recién listada! 🏡" };
  const out = await buildPostcard(PDFLib, pdfData({ lang: "es", kit }));
  assert.equal(out.pages, 2);
  assert.deepEqual(out.size, [432, 306]);
  assert.ok(out.texts.includes("¡Recién listada! "));
  assert.ok(out.texts.includes("Igualdad de Oportunidades de Vivienda"));
  assert.ok(out.texts.includes("LISTADO DE MUESTRA – no es una propiedad real"));
  assert.ok(out.qrModules > 100);
});

test("PDFs without sample, QR, or photo still build", async () => {
  const f = await buildFlyer(PDFLib, pdfData({ sample: false, qr: null }));
  assert.ok(!f.texts.some((t) => /SAMPLE/.test(t)));
  assert.equal(f.qrModules, 0);
  const c = await buildPostcard(PDFLib, pdfData({ sample: false, qr: null, photo: "" }));
  assert.equal(c.pages, 2);
});

test("featuresIn finds vocabulary in both languages", () => {
  assert.deepEqual(featuresIn("piscina y chimenea").map((f) => f.id).sort(), ["fireplace", "pool"]);
});
