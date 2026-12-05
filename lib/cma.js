// CloseAssist CMA engine (pure math, no I/O). Takes a subject property and
// comps (sold / active / pending / expired), applies simple, editable
// dollar adjustments, and returns a suggested price range plus $/sqft and
// days-on-market stats. Every number in the output comes from the inputs;
// nothing is looked up or invented here.
//
// NOT AN APPRAISAL. The CMA is a broker price opinion aid for agents.

export const STATUSES = ["sold", "active", "pending", "expired"];

// Starting values only — the agent edits them per market. Each is "dollars
// per unit of difference", applied as (subject - comp) * rate.
export const DEFAULT_ADJUSTMENTS = {
  perSqft: null,     // null -> 40% of the median sold $/sqft (marginal sqft is worth less than average sqft)
  perBed: 5000,
  perBath: 7500,     // per full-bath equivalent (half bath = 0.5)
  perGarage: 7500,   // per garage space
  perYear: 400,      // per year newer (age)
  perLotSqft: 1,     // per square foot of lot
};

export const DISCLAIMER_EN =
  "This comparative market analysis is an estimate prepared by a real estate licensee to help set a list or offer price. It is not an appraisal and should not be relied on as one. Values depend on condition, updates, and market changes that the data may not reflect.";
export const DISCLAIMER_ES =
  "Este análisis comparativo de mercado es un estimado preparado por un profesional con licencia de bienes raíces para ayudar a fijar un precio de lista u oferta. No es un avalúo y no debe usarse como tal. Los valores dependen del estado de la propiedad, mejoras y cambios del mercado que los datos quizá no reflejen.";

const LIMITS = { comps: 40 };

export class CmaError extends Error {
  constructor(message, code = "invalid_cma") { super(message); this.code = code; this.status = 400; }
}

export function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function bathEq(p) {
  if (p.baths !== undefined && p.baths !== null && p.baths !== "") return num(p.baths);
  const f = num(p.bathsFull), h = num(p.bathsHalf);
  if (f === null && h === null) return null;
  return (f || 0) + 0.5 * (h || 0);
}

export function normalizeStatus(s) {
  const v = String(s || "").toLowerCase().replace(/[\s_-]/g, "");
  if (["sold", "closed"].includes(v)) return "sold";
  if (["active", "comingsoon", "new"].includes(v)) return "active";
  if (["pending", "activeundercontract", "undercontract", "contingent"].includes(v)) return "pending";
  if (["expired", "canceled", "cancelled", "withdrawn", "offmarket"].includes(v)) return "expired";
  return null;
}

export function normalizeProperty(p = {}) {
  return {
    id: p.id ? String(p.id).slice(0, 64) : null,
    address: String(p.address || "").slice(0, 200),
    sqft: num(p.sqft),
    beds: num(p.beds),
    baths: bathEq(p),
    garage: num(p.garage),
    yearBuilt: num(p.yearBuilt),
    lotSqft: num(p.lotSqft),
  };
}

export function normalizeComp(c = {}) {
  const base = normalizeProperty(c);
  const status = normalizeStatus(c.status);
  const listPrice = num(c.listPrice);
  const closePrice = num(c.closePrice);
  // Price used for the comparison: the sale price for solds, else the list price.
  const price = status === "sold" ? (closePrice ?? num(c.price)) : (listPrice ?? num(c.price));
  return {
    ...base,
    status,
    price,
    listPrice,
    closePrice: status === "sold" ? (closePrice ?? num(c.price)) : null,
    originalListPrice: num(c.originalListPrice),
    dom: num(c.dom),
    closeDate: c.closeDate ? String(c.closeDate).slice(0, 10) : null,
    source: c.source === "mls" || c.source === "sample" ? c.source : "manual",
    listingId: c.listingId ? String(c.listingId).slice(0, 40) : null,
    included: c.included !== false,
  };
}

export function resolveAdjustments(adj = {}, soldMedianPpsf = null) {
  const out = {};
  for (const k of Object.keys(DEFAULT_ADJUSTMENTS)) {
    const v = num(adj[k]);
    out[k] = v !== null ? v : DEFAULT_ADJUSTMENTS[k];
  }
  out.perSqftAuto = false;
  if (out.perSqft === null) {
    out.perSqft = soldMedianPpsf ? Math.round(soldMedianPpsf * 0.4) : 0;
    out.perSqftAuto = true;
  }
  return out;
}

export function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
export function mean(xs) {
  const a = xs.filter((x) => Number.isFinite(x));
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
}
// Linear-interpolated percentile (p in 0..1).
export function percentile(xs, p) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((q, r) => q - r);
  if (!a.length) return null;
  if (a.length === 1) return a[0];
  const i = (a.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return a[lo] + (a[hi] - a[lo]) * (i - lo);
}
const roundTo = (x, step) => (x === null ? null : Math.round(x / step) * step);
const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);

// One comp's adjustments, factor by factor. A factor is skipped (0) when
// either side is missing, and listed so the agent can see what was used.
export function adjustComp(subject, comp, rates) {
  const lines = [];
  const add = (factor, s, c, rate) => {
    if (s === null || c === null || !rate) return;
    const diff = s - c;
    if (!diff) return;
    lines.push({ factor, subject: s, comp: c, diff: r2(diff), rate, amount: Math.round(diff * rate) });
  };
  add("sqft", subject.sqft, comp.sqft, rates.perSqft);
  add("beds", subject.beds, comp.beds, rates.perBed);
  add("baths", subject.baths, comp.baths, rates.perBath);
  add("garage", subject.garage, comp.garage, rates.perGarage);
  add("age", subject.yearBuilt, comp.yearBuilt, rates.perYear); // newer subject -> positive
  add("lot", subject.lotSqft, comp.lotSqft, rates.perLotSqft);
  const net = lines.reduce((s, l) => s + l.amount, 0);
  const gross = lines.reduce((s, l) => s + Math.abs(l.amount), 0);
  const adjusted = comp.price !== null ? comp.price + net : null;
  const netPct = comp.price ? r2((net / comp.price) * 100) : null;
  const grossPct = comp.price ? r2((gross / comp.price) * 100) : null;
  const flags = [];
  if (netPct !== null && Math.abs(netPct) > 15) flags.push("net_over_15pct");
  if (grossPct !== null && grossPct > 25) flags.push("gross_over_25pct");
  return { lines, net, gross, netPct, grossPct, adjusted, flags };
}

function statusStats(comps) {
  const prices = comps.map((c) => c.price).filter(Number.isFinite);
  const ppsf = comps.filter((c) => c.price && c.sqft).map((c) => c.price / c.sqft);
  const doms = comps.map((c) => c.dom);
  const ratios = comps.filter((c) => c.closePrice && c.listPrice).map((c) => (c.closePrice / c.listPrice) * 100);
  return {
    count: comps.length,
    minPrice: prices.length ? Math.min(...prices) : null,
    maxPrice: prices.length ? Math.max(...prices) : null,
    medianPrice: median(prices),
    avgPrice: mean(prices) === null ? null : Math.round(mean(prices)),
    medianPpsf: median(ppsf) === null ? null : r2(median(ppsf)),
    avgPpsf: mean(ppsf) === null ? null : r2(mean(ppsf)),
    medianDom: median(doms),
    avgDom: mean(doms) === null ? null : r2(mean(doms)),
    saleToListPct: ratios.length ? r2(median(ratios)) : null,
  };
}

// minBandPct: the range is never narrower than +/- this % of the midpoint
// (agent-editable; 0 turns it off). Tightly clustered comps otherwise give
// a "range" of one price, which overstates precision.
export function runCma({ subject, comps, adjustments, rounding = 1000, minBandPct = 2 } = {}) {
  if (!subject || typeof subject !== "object") throw new CmaError("Add the subject property first.", "no_subject");
  const s = normalizeProperty(subject);
  if (!s.sqft || s.sqft <= 0) throw new CmaError("The subject needs its living area (sq ft).", "subject_sqft");
  if (!Array.isArray(comps) || !comps.length) throw new CmaError("Add at least one comparable.", "no_comps");
  if (comps.length > LIMITS.comps) throw new CmaError(`Use at most ${LIMITS.comps} comparables.`, "too_many_comps");

  const all = comps.map(normalizeComp);
  for (const [i, c] of all.entries()) {
    if (!c.status) throw new CmaError(`Comp ${i + 1} needs a status: sold, active, pending, or expired.`, "comp_status");
    if (!c.price || c.price <= 0) throw new CmaError(`Comp ${i + 1} needs a price.`, "comp_price");
  }
  const used = all.filter((c) => c.included);
  const byStatus = Object.fromEntries(STATUSES.map((st) => [st, used.filter((c) => c.status === st)]));
  const stats = Object.fromEntries(STATUSES.map((st) => [st, statusStats(byStatus[st])]));
  const rates = resolveAdjustments(adjustments, stats.sold.medianPpsf);

  const adjusted = used.map((c) => ({ ...c, adjustment: adjustComp(s, c, rates) }));

  // Range basis: adjusted solds. With fewer than 3 solds, pendings join in
  // (they're the next-best evidence) and confidence drops.
  let basis = adjusted.filter((c) => c.status === "sold");
  let basisLabel = "sold";
  if (basis.length < 3) {
    basis = adjusted.filter((c) => c.status === "sold" || c.status === "pending");
    basisLabel = "sold+pending";
  }
  const vals = basis.map((c) => c.adjustment.adjusted).filter(Number.isFinite);
  let confidence = "low";
  if (basisLabel === "sold" && vals.length >= 5) confidence = "high";
  else if (vals.length >= 3) confidence = "medium";

  let range = null;
  if (vals.length) {
    const midRaw = median(vals);
    const band = Math.max(0, Math.min(10, Number(minBandPct) || 0)) / 100;
    const lowRaw = Math.min(percentile(vals, 0.25), midRaw * (1 - band));
    const highRaw = Math.max(percentile(vals, 0.75), midRaw * (1 + band));
    range = {
      low: roundTo(lowRaw, rounding),
      mid: roundTo(midRaw, rounding),
      high: roundTo(highRaw, rounding),
      basis: basisLabel,
      compsUsed: vals.length,
      confidence,
      minBandPct: band * 100,
      ppsfLow: r2(lowRaw / s.sqft),
      ppsfMid: r2(midRaw / s.sqft),
      ppsfHigh: r2(highRaw / s.sqft),
    };
  }

  const warnings = [];
  if (!range) warnings.push("no_sold_or_pending");
  if (range && confidence === "low") warnings.push("few_comps");
  if (adjusted.some((c) => c.adjustment.flags.length)) warnings.push("large_adjustments");
  if (rates.perSqftAuto && !stats.sold.medianPpsf) warnings.push("no_sqft_rate");
  if (all.some((c) => c.source === "sample")) warnings.push("sample_data");

  return {
    subject: s,
    adjustments: rates,
    comps: adjusted,
    excluded: all.filter((c) => !c.included).length,
    stats,
    range,
    warnings,
    disclaimer: { en: DISCLAIMER_EN, es: DISCLAIMER_ES },
  };
}

// Every number the narrative is allowed to mention (dollars, $/sqft, days,
// counts, percents, sq ft, years). Used by the narrative number guard.
export function allowedNumbers(result) {
  const out = new Set();
  const push = (v) => { if (Number.isFinite(v)) { out.add(Math.round(v)); out.add(r2(v)); } };
  const s = result.subject;
  [s.sqft, s.beds, s.baths, s.garage, s.yearBuilt, s.lotSqft].forEach(push);
  if (result.range) Object.values(result.range).forEach((v) => typeof v === "number" && push(v));
  for (const st of STATUSES) Object.values(result.stats[st]).forEach(push);
  for (const c of result.comps) {
    [c.price, c.listPrice, c.closePrice, c.originalListPrice, c.dom, c.sqft, c.beds, c.baths, c.garage, c.yearBuilt, c.lotSqft,
      c.adjustment.adjusted, c.adjustment.net].forEach(push);
    if (c.price && c.sqft) push(c.price / c.sqft);
  }
  return out;
}

// Dollar figures (prices, adjusted values, $/sq ft) — not counts, beds, or years.
export function allowedMoney(result) {
  const out = new Set();
  const push = (v) => { if (Number.isFinite(v)) { out.add(Math.round(v)); out.add(r2(v)); } };
  if (result.range) ["low", "mid", "high", "ppsfLow", "ppsfMid", "ppsfHigh"].forEach((k) => push(result.range[k]));
  for (const st of STATUSES) {
    const x = result.stats[st];
    if (x) [x.medianPrice, x.avgPrice, x.medianPpsf, x.avgPpsf].forEach(push);
  }
  for (const c of result.comps) {
    [c.price, c.listPrice, c.closePrice, c.originalListPrice, c.adjustment?.adjusted, c.adjustment?.net].forEach(push);
    if (c.price && c.sqft) push(c.price / c.sqft);
  }
  return out;
}

// Percentage figures only (sale-to-list, range band, adjustment %s).
export function allowedPercents(result) {
  const out = new Set();
  const push = (v) => { if (Number.isFinite(v)) { out.add(Math.round(v)); out.add(r2(v)); } };
  for (const st of STATUSES) push(result.stats[st]?.saleToListPct);
  if (result.range) push(result.range.minBandPct);
  for (const c of result.comps) {
    if (c.adjustment) { push(c.adjustment.netPct); push(c.adjustment.grossPct); }
  }
  return out;
}


