import { test } from "node:test";
import assert from "node:assert/strict";
import { runCma, adjustComp, normalizeComp, normalizeStatus, resolveAdjustments, percentile, median, CmaError, allowedNumbers, allowedMoney, allowedPercents, DISCLAIMER_EN, DISCLAIMER_ES } from "../lib/cma.js";
import { SAMPLE_COMPS, SAMPLE_SUBJECT } from "../lib/mls-sample.js";
import { findUnsupportedNumbers, templateNarrative, writeNarrative, narrativePrompts } from "../lib/cma-narrative.js";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const subject = { address: "1 Subject St", sqft: 2000, beds: 3, baths: 2, garage: 2, yearBuilt: 2000, lotSqft: 10000 };
const sold = (price, over = {}) => ({ status: "sold", closePrice: price, listPrice: price, sqft: 2000, beds: 3, baths: 2, garage: 2, yearBuilt: 2000, lotSqft: 10000, dom: 20, ...over });

test("median and percentile", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(percentile([100, 200, 300, 400, 500], 0.25), 200);
  assert.equal(percentile([100, 200], 0.5), 150);
});

test("status normalization covers RESO statuses", () => {
  assert.equal(normalizeStatus("Closed"), "sold");
  assert.equal(normalizeStatus("ActiveUnderContract"), "pending");
  assert.equal(normalizeStatus("Canceled"), "expired");
  assert.equal(normalizeStatus("Coming Soon"), "active");
  assert.equal(normalizeStatus("bogus"), null);
});

test("sold comp price uses close price; others use list price", () => {
  assert.equal(normalizeComp({ status: "sold", closePrice: 300000, listPrice: 310000 }).price, 300000);
  assert.equal(normalizeComp({ status: "active", listPrice: 310000 }).price, 310000);
  assert.equal(normalizeComp({ status: "sold", bathsFull: 2, bathsHalf: 1, closePrice: 1 }).baths, 2.5);
});

test("adjustments move the comp toward the subject: (subject - comp) x rate", () => {
  const rates = resolveAdjustments({ perSqft: 50 });
  const a = adjustComp(subject, normalizeComp(sold(300000, { sqft: 1900, beds: 4, garage: 1 })), rates);
  const by = Object.fromEntries(a.lines.map((l) => [l.factor, l.amount]));
  assert.equal(by.sqft, 5000);       // subject bigger -> comp adjusted up
  assert.equal(by.beds, -5000);      // comp has an extra bed -> down
  assert.equal(by.garage, 7500);
  assert.equal(a.net, 7500);
  assert.equal(a.adjusted, 307500);
});

test("auto $/sqft rate is 40% of median sold $/sqft and editable", () => {
  const r = runCma({ subject, comps: [sold(300000), sold(320000), sold(340000)] });
  assert.equal(r.adjustments.perSqftAuto, true);
  assert.equal(r.adjustments.perSqft, Math.round(160 * 0.4));
  const r2 = runCma({ subject, comps: [sold(300000), sold(320000), sold(340000)], adjustments: { perSqft: 90 } });
  assert.equal(r2.adjustments.perSqft, 90);
});

test("range from adjusted solds with quartiles, min band, and confidence", () => {
  const comps = [sold(280000), sold(300000), sold(320000), sold(340000), sold(360000)];
  const r = runCma({ subject, comps });
  assert.equal(r.range.mid, 320000);
  assert.equal(r.range.low, 300000);
  assert.equal(r.range.high, 340000);
  assert.equal(r.range.confidence, "high");
  assert.equal(r.range.basis, "sold");
  const tight = runCma({ subject, comps: [sold(300000), sold(300000), sold(300000)] });
  assert.equal(tight.range.low, 294000);
  assert.equal(tight.range.high, 306000);
  assert.equal(tight.range.confidence, "medium");
  const none = runCma({ subject, comps: [sold(300000), sold(300000), sold(300000)], minBandPct: 0 });
  assert.equal(none.range.low, 300000);
});

test("fewer than 3 solds: pendings join the basis and confidence is low", () => {
  const r = runCma({ subject, comps: [sold(300000), { status: "pending", listPrice: 310000, sqft: 2000 }, { status: "active", listPrice: 999000, sqft: 2000 }] });
  assert.equal(r.range.basis, "sold+pending");
  assert.equal(r.range.compsUsed, 2);
  assert.equal(r.range.confidence, "low");
  assert.ok(r.warnings.includes("few_comps"));
});

test("per-status stats: $/sqft, DOM, sale-to-list; excluded comps ignored", () => {
  const r = runCma({ subject, comps: [sold(300000, { listPrice: 310000, dom: 10 }), sold(400000, { listPrice: 400000, dom: 30 }), { status: "expired", listPrice: 500000, sqft: 2000, dom: 120 }, { ...sold(1), included: false }] });
  assert.equal(r.stats.sold.count, 2);
  assert.equal(r.stats.sold.medianPpsf, 175);
  assert.equal(r.stats.sold.medianDom, 20);
  assert.equal(r.stats.expired.count, 1);
  assert.equal(r.stats.expired.medianDom, 120);
  assert.equal(r.excluded, 1);
  assert.equal(r.stats.active.minPrice, null);
  assert.ok(r.stats.sold.saleToListPct > 98 && r.stats.sold.saleToListPct < 99);
});

test("large adjustments get flagged", () => {
  const r = runCma({ subject, comps: [sold(200000, { sqft: 1000 }), sold(300000), sold(300000)], adjustments: { perSqft: 100 } });
  assert.ok(r.comps[0].adjustment.flags.includes("net_over_15pct"));
  assert.ok(r.warnings.includes("large_adjustments"));
});

test("input validation errors", () => {
  assert.throws(() => runCma({ comps: [sold(1)] }), (e) => e instanceof CmaError && e.code === "no_subject");
  assert.throws(() => runCma({ subject: { sqft: 0 }, comps: [sold(1)] }), (e) => e.code === "subject_sqft");
  assert.throws(() => runCma({ subject, comps: [] }), (e) => e.code === "no_comps");
  assert.throws(() => runCma({ subject, comps: [{ status: "nope", listPrice: 1 }] }), (e) => e.code === "comp_status");
  assert.throws(() => runCma({ subject, comps: [{ status: "sold" }] }), (e) => e.code === "comp_price");
  assert.throws(() => runCma({ subject, comps: Array(41).fill(sold(1)) }), (e) => e.code === "too_many_comps");
});

test("sample data is flagged and always carries the not-an-appraisal disclaimer (EN/ES)", () => {
  const r = runCma({ subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS });
  assert.ok(r.warnings.includes("sample_data"));
  assert.ok(SAMPLE_COMPS.every((c) => c.source === "sample" && /\(sample\)/.test(c.address)));
  assert.equal(r.disclaimer.en, DISCLAIMER_EN);
  assert.equal(r.disclaimer.es, DISCLAIMER_ES);
  assert.match(DISCLAIMER_EN, /not an appraisal/i);
  assert.match(DISCLAIMER_ES, /no es un avalúo/i);
});

test("number guard: template narrative passes; invented figures are caught", () => {
  const r = runCma({ subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS });
  assert.deepEqual(findUnsupportedNumbers(templateNarrative(r, "en"), r), []);
  assert.deepEqual(findUnsupportedNumbers(templateNarrative(r, "es"), r), []);
  const bad = findUnsupportedNumbers("Homes here gained 37% and sold for $999,000 with 47 showings.", r);
  assert.ok(bad.includes("$999,000") && bad.includes("47") && bad.some((x) => /37/.test(x)));
  assert.deepEqual(findUnsupportedNumbers(`The midpoint is $${r.range.mid.toLocaleString("en-US")} (about ${Math.round(r.range.mid / 1000)}k), closed Oct 15, 2026.`, r), []);
  assert.ok(allowedNumbers(r).has(r.range.low));
});

test("writeNarrative: AI text kept when clean, replaced when it invents numbers or fails", async () => {
  const r = runCma({ subject: SAMPLE_SUBJECT, comps: SAMPLE_COMPS });
  const ok = await writeNarrative(r, { generate: async () => `Comps point to about $${r.range.mid.toLocaleString("en-US")}.` });
  assert.equal(ok.source, "ai");
  const lie = await writeNarrative(r, { generate: async () => "Values rose 18% this year to $450,000." });
  assert.equal(lie.source, "template");
  assert.equal(lie.reason, "unsupported_numbers");
  const boom = await writeNarrative(r, { generate: async () => { throw new Error("down"); } });
  assert.equal(boom.reason, "ai_error");
  const p = narrativePrompts(r, "es");
  assert.match(p.system, /ONLY the numbers/);
  assert.match(p.system, /Spanish/);
  assert.match(p.system, /fair housing/);
  assert.ok(!/MlgCanView|token/i.test(p.user));
});

test("number guard: small-count exemption does not apply to percentages or dollar amounts", () => {
  // Subject has 3 beds / 2 baths, so bare "3" and "2" stay exempt. Invented 8% and $5 must not slip through that exemption.
  const r = runCma({ subject, comps: [sold(300000), sold(310000), sold(320000), sold(305000, { status: "active", listPrice: 305000, closePrice: null })] });
  assert.ok(!allowedPercents(r).has(8), "fixture should not include an 8% fact");
  assert.ok(!allowedMoney(r).has(5) && !allowedMoney(r).has(8), "fixture should not include $5 or $8");
  assert.ok(findUnsupportedNumbers("Values rose 8% this quarter.", r).some((x) => /8%/.test(x)));
  assert.ok(findUnsupportedNumbers("Priced at $8.", r).some((x) => /\$8/.test(x)));
  assert.ok(findUnsupportedNumbers("Only $5 down.", r).some((x) => /\$5/.test(x)));
  assert.ok(findUnsupportedNumbers("an 8 percent jump", r).some((x) => /8%/.test(x)));
  // Bare small counts and real facts still pass.
  assert.deepEqual(findUnsupportedNumbers("3 beds and 2 baths on this 2000 sq ft home.", r), []);
  assert.deepEqual(findUnsupportedNumbers(`The midpoint is $${r.range.mid.toLocaleString("en-US")}.`, r), []);
  const pct = r.stats.sold.saleToListPct;
  assert.ok(Number.isFinite(pct));
  assert.deepEqual(findUnsupportedNumbers(`Sold at ${pct}% of list.`, r), []);
  // Allowed-number sets: 8 is a count-like size in "3 beds" only; money/percent sets stay tight.
  assert.ok(allowedNumbers(r).has(3) && allowedNumbers(r).has(2));
  assert.ok(!allowedPercents(r).has(3) || allowedPercents(r).has(pct));
});

test("seller export is blocked when the CMA inputs change after a run (fingerprint)", () => {
  const html = fs.readFileSync(new URL("../public/present.html", import.meta.url), "utf8");
  const block = html.match(/\/\/ CMA-FRESHNESS-START\n([\s\S]*?)\n\s*\/\/ CMA-FRESHNESS-END/);
  assert.ok(block, "present.html must keep the CMA-FRESHNESS helper block");
  const ctx = vm.createContext({});
  vm.runInContext(block[1] + "; this.cmaInputFingerprint = cmaInputFingerprint; this.sellerCmaBlocked = sellerCmaBlocked;", ctx);
  const base = {
    subject: { address: "10 Oak St", sqft: 2000, beds: 3, baths: 2, garage: 2, yearBuilt: 2000, lotSqft: 10000 },
    comps: [{ included: true, status: "sold", address: "12 Oak", price: 300000, closePrice: 300000, sqft: 2000, beds: 3, baths: 2, garage: 2, yearBuilt: 2000, lotSqft: 10000, closeDate: "2026-10-01" }],
    adjustments: { perBed: 5000, perBath: 7500, perGarage: 7500, perYear: 400, perLotSqft: 1 },
    minBandPct: 2,
  };
  const key = ctx.cmaInputFingerprint(base);
  assert.equal(ctx.cmaInputFingerprint({ ...base }), key);
  const moved = { ...base, subject: { ...base.subject, address: "99 Pine St" } };
  assert.notEqual(ctx.cmaInputFingerprint(moved), key);
  const newComp = { ...base, comps: base.comps.concat([{ included: true, status: "sold", address: "14 Oak", price: 310000, closePrice: 310000, sqft: 2100, beds: 3, baths: 2 }]) };
  assert.notEqual(ctx.cmaInputFingerprint(newComp), key);
  const newAdj = { ...base, adjustments: { ...base.adjustments, perBed: 8000 } };
  assert.notEqual(ctx.cmaInputFingerprint(newAdj), key);
  assert.equal(ctx.sellerCmaBlocked({ kind: "seller", needsRerun: true }), true);
  assert.equal(ctx.sellerCmaBlocked({ kind: "seller", needsRerun: false }), false);
  assert.equal(ctx.sellerCmaBlocked({ kind: "buyer", needsRerun: true }), false);
  // Wiring: input changes invalidate, and preview/PDF/share refuse a stale seller CMA.
  assert.match(html, /onCmaInputsChanged\(\)/);
  assert.match(html, /if \(!assertFreshCma\(\)\) return/);
  assert.match(html, /cmaNeedsRerun = false/);
  assert.match(html, /cmaStale:/);
});
