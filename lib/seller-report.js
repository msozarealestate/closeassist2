// Weekly Seller Report (flag WEEKLY_SELLER_REPORT_ENABLED, off by default).
//
// For each seller listing Miguel manages by hand, build a weekly DRAFT market
// update from our local MRED replica only: new/changed competition, recent
// sales, seller concessions (only where Miguel typed one — the replica has
// no concession field), Miguel's own fix notes, and a pricing check built on
// lib/cma.js runCma. Miguel reviews and approves every report; nothing is
// sent automatically, ever. Sending happens only on his explicit Send click
// for an approved report, through lib/email-send.js (dry-run until an email
// provider is configured).
//
// No MLS Grid request is made by this feature (replica reads only) and no
// MLS data goes to any AI model: every sentence is a fixed template in
// lib/seller-report-render.js filled with computed numbers.
//
// The replica has no listing-agent field, no list date, and no concession
// field, so:
//   - Miguel maintains the "My seller listings" list himself (by MLS #);
//   - "new since last week" is detected by comparing this week's comparable
//     nearby actives/pendings with a compact snapshot saved at the previous
//     report (wsr:snap:<listingId>); the first report has no snapshot and
//     labels the section "Current competition";
//   - concessions read "not in our MLS data" unless Miguel typed one.
//
// Storage (new wsr: keys only):
//   wsr:listings                    JSON array of managed seller listings
//   wsr:report:<listingId>:<week>   one report JSON (week = Tuesday, Chicago)
//   wsr:snap:<listingId>            compact comparable-set snapshot + base
//   wsr:weeks:<listingId>           JSON array of report weeks, newest first
//   wsr:state                       last scheduled (cron) run state
import { runCma, median, mean, DISCLAIMER_EN, DISCLAIMER_ES } from "./cma.js";
import { getSyncState, prefixedListingId, zip5 } from "./mls-grid.js";
import { haversineKm } from "./tour-core.js";
import { geoKey, plausibleCoords } from "./geocode.js";

export const FLAG = "WEEKLY_SELLER_REPORT_ENABLED";
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || "").trim());
export const sellerReportEnabled = (env = {}) => truthy(env[FLAG]);

// ---- defaults (PROPOSALS for Miguel; every one is changeable per listing) --
export const DEFAULT_RADIUS_MILES = 1;          // when coordinates exist
export const DEFAULT_SOLD_WINDOW_DAYS = 90;     // recent-sales window
export const DEFAULT_BED_TOLERANCE = 1;         // comps within +/- this many beds
export const DEFAULT_SQFT_TOLERANCE_PCT = 25;   // comps within +/- this % sqft
export const DEFAULTS = Object.freeze({
  radiusMiles: DEFAULT_RADIUS_MILES,
  soldWindowDays: DEFAULT_SOLD_WINDOW_DAYS,
  bedTolerance: DEFAULT_BED_TOLERANCE,
  sqftTolerancePct: DEFAULT_SQFT_TOLERANCE_PCT,
  area: "same ZIP plus any extra ZIPs Miguel adds; radius applies inside those ZIPs when coordinates exist",
});

export const MAX_LISTINGS = 50;
export const MAX_AREA_KEYS = 6000;        // replica keys read per report
export const MAX_COMPETITION_SHOWN = 25;
export const MAX_SALES_SHOWN = 15;
export const MAX_CMA_COMPS = 40;          // lib/cma.js limit
export const KM_PER_MILE = 1.609344;

export const LISTINGS_KEY = "wsr:listings";
export const STATE_KEY = "wsr:state";
export const reportKey = (listingId, week) => `wsr:report:${listingId}:${week}`;
export const snapKey = (listingId) => `wsr:snap:${listingId}`;
export const weeksKey = (listingId) => `wsr:weeks:${listingId}`;

export class SellerReportError extends Error {
  constructor(message, status = 400, code = "seller_report") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const numOrNull = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const r2 = (x) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);

// ---- Chicago time / week anchor ---------------------------------------------
function chicagoParts(ms) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(ms));
  const g = (t) => (parts.find((p) => p.type === t) || {}).value;
  return { weekday: g("weekday"), year: Number(g("year")), month: Number(g("month")), day: Number(g("day")) };
}
export const isTuesdayChicago = (ms) => chicagoParts(ms).weekday === "Tue";

// The report week is the Tuesday (America/Chicago) of the current week, so a
// report generated any day that week lands under the same week key.
export function weekOf(ms) {
  const p = chicagoParts(ms);
  const idx = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + (2 - idx)));
  return d.toISOString().slice(0, 10);
}

// ---- managed seller listings -------------------------------------------------
function cleanZips(v) {
  const arr = Array.isArray(v) ? v : String(v || "").split(/[\s,]+/);
  return [...new Set(arr.map((z) => zip5(z)).filter((z) => /^\d{5}$/.test(z)))].slice(0, 10);
}
function clampNum(v, fallback, min, max) {
  const n = numOrNull(v);
  return n === null ? fallback : Math.min(max, Math.max(min, n));
}

// Settings Miguel can change per listing; anything missing/invalid falls
// back to the named defaults above.
export function cleanSettings(input = {}, prev = {}) {
  const pick = (k) => (input[k] !== undefined ? input[k] : prev[k]);
  return {
    sellerName: str(pick("sellerName"), 80),
    sellerEmail: str(pick("sellerEmail"), 160).toLowerCase(),
    lang: pick("lang") === "es" ? "es" : "en",
    paused: pick("paused") === true,
    extraZips: cleanZips(pick("extraZips")),
    radiusMiles: clampNum(pick("radiusMiles"), DEFAULT_RADIUS_MILES, 0.1, 25),
    soldWindowDays: Math.round(clampNum(pick("soldWindowDays"), DEFAULT_SOLD_WINDOW_DAYS, 7, 730)),
    bedTolerance: Math.round(clampNum(pick("bedTolerance"), DEFAULT_BED_TOLERANCE, 0, 5)),
    sqftTolerancePct: clampNum(pick("sqftTolerancePct"), DEFAULT_SQFT_TOLERANCE_PCT, 1, 200),
  };
}

export async function listSellerListings(redis) {
  const arr = parse(await redis.get(LISTINGS_KEY));
  return Array.isArray(arr) ? arr : [];
}
async function saveSellerListings(redis, listings) {
  await redis.set(LISTINGS_KEY, JSON.stringify(listings));
}

// Replica-only lookup by MLS #. The replica is keyed by ListingKey
// (mls:l:<key>) with ZIP sets (mls:zip:<zip>); there is no index by MLS #,
// so try the direct keys first, then scan the ZIP sets Miguel supplied
// (the listing's ZIP / extra ZIPs) for a record whose listingId matches.
// Never calls MLS Grid.
export async function findInReplica(redis, mlsNumber, zips = []) {
  const raw = str(mlsNumber, 40).toUpperCase();
  const digits = raw.replace(/\D/g, "");
  if (!digits) throw new SellerReportError("Enter an MLS number like 12345678.", 400, "bad_listing_id");
  const wanted = prefixedListingId(raw);
  const matches = (c) => c && (String(c.listingId || "").toUpperCase() === wanted || String(c.id || "") === raw || String(c.id || "") === digits);
  for (const key of [...new Set([raw, wanted, digits])]) {
    const c = parse(await redis.get(`mls:l:${key}`));
    if (matches(c)) return c;
  }
  const scanZips = cleanZips(zips);
  if (scanZips.length) {
    const keys = [];
    for (const z of scanZips) keys.push(...(await redis.smembers(`mls:zip:${z}`)));
    const uniq = [...new Set(keys)].slice(0, MAX_AREA_KEYS);
    for (let i = 0; i < uniq.length; i += 500) {
      const rawRecs = await redis.mget(uniq.slice(i, i + 500).map((k) => `mls:l:${k}`));
      for (const r of rawRecs) {
        const c = parse(r);
        if (matches(c)) return c;
      }
    }
  }
  return null;
}

const listingIdOf = (comp) => String(comp.listingId || comp.id || "").trim();

export async function addSellerListing(redis, input = {}, nowMs = Date.now()) {
  const settings = cleanSettings(input);
  const comp = await findInReplica(redis, input.mlsNumber || input.listingId, [input.zip, ...settings.extraZips]);
  if (!comp) {
    throw new SellerReportError(
      "That MLS number is not in our local MLS copy. Check the number, or add the listing's ZIP so it can be searched there. (This feature never calls MLS Grid directly.)",
      404, "not_in_replica",
    );
  }
  const listingId = listingIdOf(comp);
  const listings = await listSellerListings(redis);
  if (listings.some((l) => l.listingId === listingId)) {
    throw new SellerReportError("That listing is already in My seller listings.", 409, "already_added");
  }
  if (listings.length >= MAX_LISTINGS) {
    throw new SellerReportError(`My seller listings is capped at ${MAX_LISTINGS}. Remove one first.`, 409, "too_many_listings");
  }
  const entry = {
    listingId,
    replicaId: String(comp.id || listingId),
    address: str(comp.address, 200),
    city: str(comp.city, 80),
    zip: zip5(comp.zip),
    status: comp.status || null,
    ...settings,
    addedAt: nowMs,
    updatedAt: nowMs,
  };
  listings.push(entry);
  await saveSellerListings(redis, listings);
  return entry;
}

export async function updateSellerListing(redis, listingId, input = {}, nowMs = Date.now()) {
  const listings = await listSellerListings(redis);
  const i = listings.findIndex((l) => l.listingId === listingId);
  if (i < 0) throw new SellerReportError("That listing is not in My seller listings.", 404, "no_listing");
  listings[i] = { ...listings[i], ...cleanSettings(input, listings[i]), updatedAt: nowMs };
  await saveSellerListings(redis, listings);
  return listings[i];
}

export async function removeSellerListing(redis, listingId) {
  const listings = await listSellerListings(redis);
  const next = listings.filter((l) => l.listingId !== listingId);
  if (next.length === listings.length) throw new SellerReportError("That listing is not in My seller listings.", 404, "no_listing");
  await saveSellerListings(redis, next);
  // Past reports/snapshots are kept under their wsr: keys; only the managed
  // list entry goes away, so re-adding the listing keeps its history.
  return { removed: listingId };
}

// ---- replica area read --------------------------------------------------------
// Every replica record in the searched ZIPs (subject ZIP + extra ZIPs),
// with coordinates filled from idx:geo:<ListingKey> when the record's own
// Latitude/Longitude are null (the MRED feed leaves them null).
export async function readArea(redis, zips) {
  const keys = [];
  for (const z of zips) keys.push(...(await redis.smembers(`mls:zip:${z}`)));
  const uniq = [...new Set(keys)].slice(0, MAX_AREA_KEYS);
  const recs = [];
  for (let i = 0; i < uniq.length; i += 500) {
    const rawRecs = await redis.mget(uniq.slice(i, i + 500).map((k) => `mls:l:${k}`));
    rawRecs.forEach((r, j) => {
      const c = parse(r);
      if (c) recs.push({ key: uniq[i + j], c });
    });
  }
  const needGeo = recs.filter((x) => numOrNull(x.c.lat) === null || numOrNull(x.c.lng) === null);
  for (let i = 0; i < needGeo.length; i += 500) {
    const gs = await redis.mget(needGeo.slice(i, i + 500).map((x) => geoKey(x.key)));
    gs.forEach((g, j) => {
      const p = parse(g);
      if (p && numOrNull(p.lat) !== null && numOrNull(p.lng) !== null) {
        needGeo[i + j].c.lat = p.lat;
        needGeo[i + j].c.lng = p.lng;
      }
    });
  }
  return recs;
}

function coordsOf(c) {
  const lat = numOrNull(c && c.lat);
  const lng = numOrNull(c && c.lng);
  return plausibleCoords(lat, lng) ? { lat, lng } : null;
}

// Comparable = inside the area (radius when both sides have coordinates,
// otherwise the searched ZIPs) and inside the bed/sqft filters (a filter is
// skipped when either side is missing that fact, same as searchComps).
export function isComparable(subject, comp, settings, subjectCoords) {
  if (subject.beds != null && comp.beds != null && Math.abs(comp.beds - subject.beds) > settings.bedTolerance) return false;
  if (subject.sqft && comp.sqft) {
    const lo = subject.sqft * (1 - settings.sqftTolerancePct / 100);
    const hi = subject.sqft * (1 + settings.sqftTolerancePct / 100);
    if (comp.sqft < lo || comp.sqft > hi) return false;
  }
  const cc = coordsOf(comp);
  if (subjectCoords && cc) {
    return haversineKm(subjectCoords, cc) <= settings.radiusMiles * KM_PER_MILE;
  }
  return true; // ZIP fallback: already limited to the searched ZIPs
}

export function distanceMiles(subjectCoords, comp) {
  const cc = coordsOf(comp);
  if (!subjectCoords || !cc) return null;
  return r2(haversineKm(subjectCoords, cc) / KM_PER_MILE);
}

// Whitelisted view of a replica record for the report. No remarks, no IDX
// display flags, no photo fields, nothing broker-only (the replica does not
// hold broker-only fields; keep it that way).
export function compView(c, subjectCoords = null) {
  const price = c.status === "sold" ? numOrNull(c.closePrice) : numOrNull(c.listPrice);
  const sqft = numOrNull(c.sqft);
  return {
    id: String(c.id || ""),
    listingId: c.listingId ? String(c.listingId) : null,
    status: c.status || null,
    rawStatus: c.rawStatus || null,
    address: str(c.address, 200),
    city: str(c.city, 80),
    zip: zip5(c.zip),
    listPrice: numOrNull(c.listPrice),
    closePrice: numOrNull(c.closePrice),
    closeDate: c.closeDate ? String(c.closeDate).slice(0, 10) : null,
    dom: numOrNull(c.dom),
    beds: numOrNull(c.beds),
    bathsFull: numOrNull(c.bathsFull),
    bathsHalf: numOrNull(c.bathsHalf),
    sqft,
    lotSqft: numOrNull(c.lotSqft),
    yearBuilt: numOrNull(c.yearBuilt),
    garage: numOrNull(c.garage),
    subType: c.subType ? str(c.subType, 60) : null,
    officeName: c.officeName ? str(c.officeName, 120) : null,
    ppsf: price && sqft ? r2(price / sqft) : null,
    distanceMiles: distanceMiles(subjectCoords, c),
  };
}

// ---- snapshot change detection (pure) -----------------------------------------
// prevItems: { replicaId: { listingId, status, listPrice } } from the
// previous report, or null on the first report. current: comparable nearby
// active/pending compViews (subject already excluded).
export function detectChanges(prevItems, current) {
  const out = { firstReport: !prevItems, newActives: [], priceChanges: [], newlyPending: [], currentActives: [] };
  if (!prevItems) {
    out.currentActives = current.filter((c) => c.status === "active");
    return out;
  }
  for (const c of current) {
    const was = prevItems[c.id] || null;
    if (c.status === "pending") {
      if (!was || was.status === "active") out.newlyPending.push({ ...c, change: was ? "went_pending" : "new_pending" });
    } else if (c.status === "active") {
      if (!was) out.newActives.push({ ...c, change: "new" });
      else if (was.status === "pending") out.newActives.push({ ...c, change: "back_on_market" });
      else if (was.listPrice !== c.listPrice && c.listPrice !== null) {
        out.priceChanges.push({ ...c, change: "price_change", fromPrice: was.listPrice, toPrice: c.listPrice });
      }
    }
  }
  return out;
}

const snapItemsOf = (views) => Object.fromEntries(
  views.slice(0, 1000).map((c) => [c.id, { listingId: c.listingId, status: c.status, listPrice: c.listPrice }]),
);

// ---- pricing check -------------------------------------------------------------
function groupStats(views, { withPpsf }) {
  const prices = views.map((c) => (c.status === "sold" ? c.closePrice : c.listPrice)).filter((x) => x !== null && x > 0);
  const ppsfs = withPpsf ? views.map((c) => c.ppsf).filter((x) => x !== null) : [];
  return {
    count: views.length,
    medianPrice: median(prices),
    minPrice: prices.length ? Math.min(...prices) : null,
    maxPrice: prices.length ? Math.max(...prices) : null,
    medianPpsf: withPpsf ? r2(median(ppsfs)) : null,
    avgPpsf: withPpsf && mean(ppsfs) !== null ? r2(mean(ppsfs)) : null,
  };
}

// Pricing check on runCma (lib/cma.js) — no new pricing math. When the
// subject has no sqft, runCma cannot run: prices only, and say why.
export function pricingCheck({ subject, actives, pendings, solds }) {
  const subjectPrice = numOrNull(subject.listPrice);
  const subjectSqft = numOrNull(subject.sqft);
  const withPpsf = !!(subjectSqft && subjectSqft > 0);
  const pricing = {
    subjectPrice,
    subjectSqft,
    subjectPpsf: withPpsf && subjectPrice ? r2(subjectPrice / subjectSqft) : null,
    ppsfAvailable: withPpsf,
    actives: groupStats(actives, { withPpsf }),
    solds: groupStats(solds, { withPpsf }),
    vsActiveMedianPct: null,
    vsSoldMedianPpsfPct: null,
    pricedBelowCount: null,
    comparedCount: 0,
    cma: null,
    cmaUnavailableReason: null,
    disclaimer: { en: DISCLAIMER_EN, es: DISCLAIMER_ES },
  };
  if (subjectPrice && pricing.actives.medianPrice) {
    pricing.vsActiveMedianPct = r2(((subjectPrice - pricing.actives.medianPrice) / pricing.actives.medianPrice) * 100);
  }
  if (pricing.subjectPpsf && pricing.solds.medianPpsf) {
    pricing.vsSoldMedianPpsfPct = r2(((pricing.subjectPpsf - pricing.solds.medianPpsf) / pricing.solds.medianPpsf) * 100);
  }
  const compared = [...actives, ...pendings, ...solds]
    .map((c) => (c.status === "sold" ? c.closePrice : c.listPrice))
    .filter((x) => x !== null && x > 0);
  pricing.comparedCount = compared.length;
  if (subjectPrice && compared.length) {
    pricing.pricedBelowCount = compared.filter((x) => x < subjectPrice).length;
  }
  if (!withPpsf) {
    pricing.cmaUnavailableReason = "no_sqft";
    return pricing;
  }
  // CMA comps: solds first (most recent), then pendings, then actives,
  // nearest first inside each group; lib/cma.js caps at 40.
  const byNear = (a, b) => (a.distanceMiles ?? 999) - (b.distanceMiles ?? 999);
  const cmaComps = [
    ...[...solds].sort((a, b) => String(b.closeDate || "").localeCompare(String(a.closeDate || ""))),
    ...[...pendings].sort(byNear),
    ...[...actives].sort(byNear),
  ].filter((c) => (c.status === "sold" ? c.closePrice : c.listPrice) > 0).slice(0, MAX_CMA_COMPS);
  if (!cmaComps.length) {
    pricing.cmaUnavailableReason = "no_comps";
    return pricing;
  }
  try {
    const result = runCma({ subject, comps: cmaComps });
    pricing.cma = {
      range: result.range,
      stats: result.stats,
      warnings: result.warnings,
      compsUsed: cmaComps.length,
    };
    if (!result.range) pricing.cmaUnavailableReason = "no_sold_or_pending";
  } catch (err) {
    pricing.cmaUnavailableReason = (err && err.code) || "cma_error";
  }
  return pricing;
}

// ---- report storage -------------------------------------------------------------
export async function getReport(redis, listingId, week) {
  if (!listingId) return null;
  let w = week;
  if (!w) {
    const weeks = parse(await redis.get(weeksKey(listingId)));
    w = Array.isArray(weeks) && weeks.length ? weeks[0] : null;
    if (!w) return null;
  }
  return parse(await redis.get(reportKey(listingId, w)));
}

export async function saveReport(redis, report) {
  await redis.set(reportKey(report.listingId, report.week), JSON.stringify(report));
  const weeks = parse(await redis.get(weeksKey(report.listingId)));
  const arr = Array.isArray(weeks) ? weeks : [];
  if (!arr.includes(report.week)) {
    arr.push(report.week);
    arr.sort().reverse();
    await redis.set(weeksKey(report.listingId), JSON.stringify(arr.slice(0, 104)));
  }
  return report;
}

export async function listReports(redis, listingId) {
  const weeks = parse(await redis.get(weeksKey(listingId)));
  const out = [];
  for (const w of Array.isArray(weeks) ? weeks : []) {
    const r = parse(await redis.get(reportKey(listingId, w)));
    if (r) out.push({ listingId, week: w, status: r.status, generatedAt: r.generatedAt, approvedAt: r.approvedAt || null, sentAt: r.sentAt || null, sendDryRun: !!r.sendDryRun });
  }
  return out;
}

// ---- generate -------------------------------------------------------------------
// Builds (or rebuilds, while still a draft) this week's draft for one managed
// listing. Preserves Miguel's notes / typed concessions / wording on a
// rebuild. Refuses to overwrite an approved or sent report. Never approves,
// never sends.
export async function generateReport(redis, entry, { nowMs = Date.now(), by = "manual" } = {}) {
  const week = weekOf(nowMs);
  const existing = await getReport(redis, entry.listingId, week);
  if (existing && existing.status !== "draft") {
    throw new SellerReportError(
      `This week's report is already ${existing.status}. Edit its notes to return it to draft before regenerating.`,
      409, "report_locked",
    );
  }
  const subjectRec = await findInReplica(redis, entry.listingId, [entry.zip, ...entry.extraZips]);
  if (!subjectRec) {
    throw new SellerReportError("That listing is no longer in our local MLS copy, so no report was built.", 404, "not_in_replica");
  }
  const settings = cleanSettings(entry, entry);
  const zips = [...new Set([zip5(subjectRec.zip) || entry.zip, ...settings.extraZips].filter((z) => /^\d{5}$/.test(z)))];
  const recs = await readArea(redis, zips);
  const subjectFromArea = recs.find((x) => String(x.c.id) === String(subjectRec.id));
  const subject = subjectFromArea ? subjectFromArea.c : subjectRec;
  const subjectCoords = coordsOf(subject);

  const cutoff = new Date(nowMs - settings.soldWindowDays * 86400000).toISOString().slice(0, 10);
  const comparable = [];
  for (const { c } of recs) {
    if (String(c.id) === String(subject.id)) continue;               // never its own competition
    if (c.listingId && String(c.listingId) === entry.listingId) continue;
    if (!["active", "pending", "sold"].includes(c.status)) continue;
    if (c.status === "sold" && (!c.closeDate || String(c.closeDate).slice(0, 10) < cutoff)) continue;
    if (!isComparable(subject, c, settings, subjectCoords)) continue;
    comparable.push(compView(c, subjectCoords));
  }
  const actives = comparable.filter((c) => c.status === "active");
  const pendings = comparable.filter((c) => c.status === "pending");
  const solds = comparable.filter((c) => c.status === "sold")
    .sort((a, b) => String(b.closeDate || "").localeCompare(String(a.closeDate || "")));

  // Snapshot diff. Regenerating inside the same week diffs against the same
  // base the first build that week used (prevItems), so the "new since last
  // week" section does not empty itself out on a rebuild.
  const snap = parse(await redis.get(snapKey(entry.listingId)));
  let prevItems = null;
  let prevWeek = null;
  if (snap && snap.week === week) {
    prevItems = snap.prevItems || null;
    prevWeek = snap.prevWeek || null;
  } else if (snap && snap.items) {
    prevItems = snap.items;
    prevWeek = snap.week || null;
  }
  const changes = detectChanges(prevItems, [...actives, ...pendings]);
  const byNear = (a, b) => (a.distanceMiles ?? 999) - (b.distanceMiles ?? 999);
  const cap = (arr) => [...arr].sort(byNear).slice(0, MAX_COMPETITION_SHOWN);

  const typedConcessions = (existing && existing.typedConcessions) || {};
  const sales = solds.slice(0, MAX_SALES_SHOWN).map((c) => ({
    ...c,
    concession: typedConcessions[c.id] || typedConcessions[c.listingId] || null,
  }));

  const sync = await getSyncState(redis).catch(() => null);
  const report = {
    version: 1,
    listingId: entry.listingId,
    replicaId: String(subject.id || entry.replicaId || entry.listingId),
    week,
    status: "draft",
    lang: settings.lang,
    generatedAt: nowMs,
    generatedBy: by,
    dataUpdatedAt: sync && sync.updatedAt ? sync.updatedAt : null,
    sellerName: settings.sellerName,
    subject: compView(subject, subjectCoords),
    settings: {
      extraZips: settings.extraZips,
      radiusMiles: settings.radiusMiles,
      soldWindowDays: settings.soldWindowDays,
      bedTolerance: settings.bedTolerance,
      sqftTolerancePct: settings.sqftTolerancePct,
    },
    area: {
      mode: subjectCoords ? "radius" : "zip",
      radiusMiles: settings.radiusMiles,
      zips,
      // Listings without coordinates inside the searched ZIPs are included
      // by ZIP even in radius mode; the report says so.
      zipFallbackForMissingCoords: !!subjectCoords,
    },
    competition: {
      firstReport: changes.firstReport,
      sinceWeek: prevWeek,
      newActives: cap(changes.newActives),
      priceChanges: cap(changes.priceChanges),
      newlyPending: cap(changes.newlyPending),
      currentActives: cap(changes.currentActives),
      comparableActiveCount: actives.length,
      comparablePendingCount: pendings.length,
    },
    sales,
    salesCount: solds.length,
    notes: (existing && existing.notes) || "",
    intro: (existing && existing.intro) || "",
    typedConcessions,
    pricing: pricingCheck({ subject, actives, pendings, solds }),
    approvedAt: null,
    sentAt: null,
    sendMode: null,
    sendDryRun: false,
  };
  await saveReport(redis, report);
  await redis.set(snapKey(entry.listingId), JSON.stringify({
    week,
    at: nowMs,
    items: snapItemsOf([...actives, ...pendings]),
    prevItems,
    prevWeek,
  }));
  return report;
}

export async function generateAll(redis, { nowMs = Date.now(), by = "manual", skipExisting = false } = {}) {
  const listings = await listSellerListings(redis);
  const week = weekOf(nowMs);
  const generated = [], skipped = [], errors = [];
  for (const entry of listings) {
    if (entry.paused) { skipped.push({ listingId: entry.listingId, reason: "paused" }); continue; }
    if (skipExisting && (await getReport(redis, entry.listingId, week))) {
      skipped.push({ listingId: entry.listingId, reason: "already_generated" });
      continue;
    }
    try {
      const r = await generateReport(redis, entry, { nowMs, by });
      generated.push({ listingId: r.listingId, week: r.week, status: r.status, firstReport: r.competition.firstReport });
    } catch (err) {
      errors.push({ listingId: entry.listingId, error: err.message, code: err.code || "error" });
    }
  }
  return { week, generated, skipped, errors };
}

// Scheduled run (optional cron GET): Tuesdays in America/Chicago only,
// drafts only, never approves, never sends — it has no email sender at all.
export async function runScheduled(redis, { nowMs = Date.now() } = {}) {
  if (!isTuesdayChicago(nowMs)) return { skipped: "not_tuesday", week: weekOf(nowMs) };
  const out = await generateAll(redis, { nowMs, by: "scheduled", skipExisting: true });
  const state = { lastRunAt: nowMs, ...out };
  await redis.set(STATE_KEY, JSON.stringify(state));
  return state;
}

export async function scheduledState(redis) {
  return parse(await redis.get(STATE_KEY));
}

// ---- notes / approve --------------------------------------------------------------
// Miguel's fix notes, typed concessions, and wording edits. CloseAssist
// never writes the fix notes itself. Any edit to an approved report returns
// it to draft; a sent report is immutable (next week gets a fresh draft).
export async function saveNotes(redis, listingId, week, input = {}, nowMs = Date.now()) {
  const report = await getReport(redis, listingId, week);
  if (!report) throw new SellerReportError("No report found for that listing and week.", 404, "no_report");
  if (report.status === "sent" && !report.sendDryRun) {
    throw new SellerReportError("That report was already sent and can't be edited. Next week's draft will be a fresh copy.", 409, "already_sent");
  }
  if (input.notes !== undefined) report.notes = String(input.notes ?? "").slice(0, 4000);
  if (input.intro !== undefined) report.intro = String(input.intro ?? "").slice(0, 1000);
  if (input.lang === "en" || input.lang === "es") report.lang = input.lang;
  if (input.concessions && typeof input.concessions === "object") {
    const typed = { ...(report.typedConcessions || {}) };
    for (const [k, v] of Object.entries(input.concessions)) {
      const text = str(v, 200);
      if (text) typed[str(k, 64)] = text;
      else delete typed[str(k, 64)];
    }
    report.typedConcessions = typed;
    report.sales = (report.sales || []).map((c) => ({ ...c, concession: typed[c.id] || typed[c.listingId] || null }));
  }
  if (report.status === "approved" || report.status === "sent") {
    report.status = "draft";
    report.approvedAt = null;
    report.sentAt = null;
    report.sendMode = null;
    report.sendDryRun = false;
  }
  report.updatedAt = nowMs;
  await saveReport(redis, report);
  return report;
}

export async function approveReport(redis, listingId, week, nowMs = Date.now()) {
  const report = await getReport(redis, listingId, week);
  if (!report) throw new SellerReportError("No report found for that listing and week.", 404, "no_report");
  if (report.status === "sent" && !report.sendDryRun) {
    throw new SellerReportError("That report was already sent.", 409, "already_sent");
  }
  if (report.status !== "approved") {
    report.status = "approved";
    report.approvedAt = nowMs;
    report.sentAt = null;
    report.sendMode = null;
    report.sendDryRun = false;
    await saveReport(redis, report);
  }
  return report;
}

export function requireApproved(report, what = "export") {
  if (!report) throw new SellerReportError("No report found for that listing and week.", 404, "no_report");
  if (report.status !== "approved" && report.status !== "sent") {
    throw new SellerReportError(`Approve the report before you ${what} it. Nothing goes to a seller from a draft.`, 409, "not_approved");
  }
  return report;
}
