// Public IDX listing search (pure rules + replica reads). Used by api/idx.js
// and the photo mirror. Data comes ONLY from our local MRED replica
// (lib/mls-grid.js, filled by /api/mls-sync); photos ONLY from our own Blob
// copies (lib/idx-photos.js). Nothing here calls MLS Grid or any AI.
//
// MLS Grid IDX Rules (Oct 29, 2025) + MRED Rules & Regs (5/14/2026) applied:
//   2/7/8  seller/participant opt-outs: MlgCanUse must include "IDX",
//          InternetEntireListingDisplayYN=false hides the listing,
//          InternetAddressDisplayYN=false hides the street address.
//   9      MRED: no exclusion by participant/brokerage identity. We filter only
//          on objective criteria (ZIP, residential, Active/Coming Soon) and
//          show the "Some listings have been excluded" disclosure + criteria.
//   10     thumbnails: <= 8 facts, no site/brokerage contact on cards.
//   11     data older than the freshness limit is not shown.
//   19/20/28 + MRED Rule 30 note: whitelist projection; broker-only fields,
//          listing agreement type and seller names never leave the server.
//   21     remarks shown exactly as supplied (HTML-escaped only), no AI.
//   22     listing brokerage, MLS #, participant contact, status on detail.
//   23/24  source credit, logo slot, "Based on information…as of <time>".
//   26     a search returns every match, capped at 2,500.
//   29     per-IP rate limit + anti-scraping notice.
//   30     DMCA notice (both required paragraphs).
import { SYSTEM, IDX_SET } from "./mls-grid.js";
import { geoKey } from "./geocode.js";

export const MAX_RESULTS = 2500;   // IDX Rule 26 ceiling per search
export const PAGE_SIZE = 24;
export const STALE_HOURS = 24;     // two missed 12-hourly syncs → hide (Rule 11)
export const MAX_PHOTOS = 12;
export const SEARCH_RL = { perMinute: 60 };

export function idxEnabled(env = {}) {
  return /^(1|true|yes|on)$/i.test(String(env.IDX_PUBLIC_ENABLED || "").trim());
}
// Map view of the public search (MapLibre + OpenStreetMap tiles). Separate
// flag so the map can ship and be reviewed before it is switched on; the
// public search itself still needs IDX_PUBLIC_ENABLED.
export function idxMapEnabled(env = {}) {
  return /^(1|true|yes|on)$/i.test(String(env.IDX_MAP_ENABLED || "").trim());
}
export function idxPhotoSyncEnabled(env = {}) {
  return idxEnabled(env) || /^(1|true|yes|on)$/i.test(String(env.IDX_PHOTO_SYNC || "").trim());
}

const normStatus = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();
export function publicStatus(c) {
  const s = normStatus(c && c.rawStatus);
  if (s === "active") return "active";
  if (s === "comingsoon") return "coming_soon";
  return null;
}
export const STATUS_LABEL = { active: "Active", coming_soon: "Coming Soon" };

// Is this replica record allowed on the public IDX page at all?
export function isIdxDisplayable(c) {
  if (!c || c.source !== "mls") return false;
  if (!publicStatus(c)) return false;
  // Records synced before the IDX fields were selected carry no permission
  // data; they stay hidden until the sync refreshes them.
  if (!Array.isArray(c.canUse) || !c.canUse.some((u) => String(u).toUpperCase() === "IDX")) return false;
  if (c.internetDisplay === false) return false;
  if (!c.officeName) return false;   // Rule 22: no brokerage credit, no display
  if (!c.listingId) return false;
  return true;
}

// Our own Blob copies only — never a signed MLS Grid MediaURL.
export function isOwnPhotoUrl(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === "https:" && /(^|\.)public\.blob\.vercel-storage\.com$/i.test(x.hostname);
  } catch { return false; }
}

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const titleCase = (s) => String(s || "").toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());

function streetOf(c) {
  // UnparsedAddress is usually "123 Main St, Woodstock, IL 60098"; keep the street part.
  const first = String(c.address || "").split(",")[0].trim();
  return first || "";
}

export function bathsTotal(c) {
  const f = num(c.bathsFull) || 0, h = num(c.bathsHalf) || 0;
  return f || h ? f + h * 0.5 : null;
}

// Thumbnail projection (search results). Eight facts max: status, price,
// address, beds, baths, sq ft, MLS #, listing office. No agent/site contact.
export function toCard(c, photos = []) {
  const hideAddr = c.addressDisplay === false;
  const photo = (photos || []).find(isOwnPhotoUrl) || null;
  return {
    id: c.listingId,
    status: publicStatus(c),
    price: num(c.listPrice),
    street: hideAddr ? "" : streetOf(c),
    addressHidden: hideAddr,
    city: c.city || "",
    state: c.state || "IL",
    zip: hideAddr ? "" : String(c.zip || "").slice(0, 5),
    beds: num(c.beds),
    baths: bathsTotal(c),
    sqft: num(c.sqft),
    office: c.officeName,
    type: c.subType || "",
    photo,
  };
}

// Detail projection: the card plus the extra IDX-displayable facts.
// Deliberately NOT included: DOM / price history / original price (MRED
// Appendix B lets sellers opt out of market time and price history and the
// feed carries no flag for it), coordinates when the address is withheld.
export function toDetail(c, photos = []) {
  const card = toCard(c, photos);
  const hideAddr = c.addressDisplay === false;
  return {
    ...card,
    bathsFull: num(c.bathsFull),
    bathsHalf: num(c.bathsHalf),
    yearBuilt: num(c.yearBuilt),
    lotSqft: num(c.lotSqft),
    garage: num(c.garage),
    remarks: typeof c.remarks === "string" ? c.remarks : "",   // as supplied; never rewritten
    photos: (photos || []).filter(isOwnPhotoUrl).slice(0, MAX_PHOTOS),
    lat: hideAddr ? null : num(c.lat),
    lng: hideAddr ? null : num(c.lng),
    modified: c.modified || null,
  };
}

// Map pin projection. Coordinates follow the same rule as toDetail: when
// the seller withheld the address (InternetAddressDisplayYN=false) the pin
// is not placed at all. Pins carry no remarks, no contact info, and no
// price history — price is the current list price only.
export function toMapPin(c) {
  if (!c || c.addressDisplay === false) return null;
  const lat = num(c.lat), lng = num(c.lng);
  if (lat === null || lng === null) return null;
  return {
    id: c.listingId,
    status: publicStatus(c),
    price: num(c.listPrice),
    lat, lng,
    city: c.city || "",
    beds: num(c.beds),
    baths: bathsTotal(c),
    office: c.officeName,
  };
}

// Every pin matching the search filters (recs are already displayable-only
// via readDisplayable). Capped like search (Rule 26).
export function mapPins(recs, query) {
  const f = parseQuery(query);
  const pins = [];
  for (const x of recs) {
    if (!matchesQuery(toCard(x.c, x.photos), f)) continue;
    const pin = toMapPin(x.c);
    if (pin) pins.push(pin);
    if (pins.length >= MAX_RESULTS) break;
  }
  return { pins, total: pins.length, query: f };
}

// ---- reading the replica ------------------------------------------------
const lKey = (k) => `mls:l:${k}`;
const zKey = (z) => `mls:zip:${z}`;
export const phKey = (k) => `idx:ph:${k}`;
export const PH_SET = "idx:ph:keys";
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };

async function mgetAll(redis, keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 500) out.push(...(await redis.mget(keys.slice(i, i + 500))));
  return out;
}

// Every displayable record in the synced ZIPs, newest first, with its photo
// URLs. `keyOf` lets callers map back to ListingKey (photo mirror).
export async function readDisplayable(redis, zips, { maxKeys = 60000 } = {}) {
  // Prefer the displayable index (mls:idx, maintained by applyRecords):
  // scanning ZIP sets hits the key cap in sorted-ZIP order long before
  // later prefixes when the replica holds every status. Fall back to the
  // ZIP scan only while the index has not been seeded yet.
  let keys = await redis.smembers(IDX_SET);
  if (!keys.length) {
    keys = [];
    for (const z of zips) keys.push(...(await redis.smembers(zKey(z))));
  }
  const uniq = [...new Set(keys)].slice(0, maxKeys);
  const raw = await mgetAll(redis, uniq.map(lKey));
  const zipSet = new Set(zips);
  const recs = [];
  raw.forEach((r, i) => { const c = parse(r); if (isIdxDisplayable(c) && zipSet.has(String(c.zip || "").slice(0, 5))) recs.push({ key: uniq[i], c }); });
  const ph = recs.length ? await mgetAll(redis, recs.map((x) => phKey(x.key))) : [];
  recs.forEach((x, i) => { const p = parse(ph[i]); x.photos = p && Array.isArray(p.urls) ? p.urls : []; x.photoRec = p; });
  // The MLS feed leaves coordinates null on these records; fill them from
  // our own geocode side keys (lib/geocode.js) so the map can pin them.
  const needGeo = recs.filter((x) => num(x.c.lat) === null || num(x.c.lng) === null);
  if (needGeo.length) {
    const gs = await mgetAll(redis, needGeo.map((x) => geoKey(x.key)));
    needGeo.forEach((x, i) => { const g = parse(gs[i]); if (g && num(g.lat) !== null && num(g.lng) !== null) { x.c.lat = g.lat; x.c.lng = g.lng; } });
  }
  recs.sort((a, b) => String(b.c.modified || "").localeCompare(String(a.c.modified || "")));
  return recs;
}

// Small per-instance cache so a browsing visitor doesn't re-read the whole
// replica on every filter change. Keyed on the sync's updatedAt.
const cache = { at: 0, stamp: null, zips: "", recs: null };
export async function displayableCached(redis, zips, { stamp, nowMs = Date.now(), ttlMs = 120000 } = {}) {
  const z = zips.join(",");
  if (cache.recs && cache.zips === z && cache.stamp === stamp && nowMs - cache.at < ttlMs) return cache.recs;
  const recs = await readDisplayable(redis, zips);
  Object.assign(cache, { at: nowMs, stamp, zips: z, recs });
  return recs;
}
export function clearDisplayCache() { Object.assign(cache, { at: 0, stamp: null, zips: "", recs: null }); }

export async function syncInfo(redis) {
  const st = parse(await redis.get("mls:state")) || {};
  return { updatedAt: Number(st.updatedAt) || null, phase: st.phase || "initial" };
}
export function isStale(updatedAt, nowMs, hours = STALE_HOURS) {
  return !updatedAt || nowMs - updatedAt > hours * 3600000;
}

// ---- search -------------------------------------------------------------
const money = (v) => { const x = Number(String(v ?? "").replace(/[$,\s]/g, "").replace(/k$/i, "000")); return Number.isFinite(x) && x > 0 ? x : null; };

export function parseQuery(q = {}) {
  const s = (v, n) => String(v ?? "").trim().slice(0, n);
  const status = ["active", "coming_soon", "all"].includes(q.status) ? q.status : "all";
  const sort = ["new", "price_asc", "price_desc"].includes(q.sort) ? q.sort : "new";
  const beds = Math.max(0, Math.min(10, Math.trunc(Number(q.beds) || 0)));
  const baths = Math.max(0, Math.min(10, Number(q.baths) || 0));
  return {
    where: s(q.where, 60).toLowerCase(),
    min: money(q.min), max: money(q.max), beds, baths,
    type: s(q.type, 60), status, sort,
    page: Math.max(1, Math.min(200, Math.trunc(Number(q.page) || 1))),
  };
}

export function matchesQuery(card, f) {
  if (f.where) {
    const w = f.where;
    if (/^\d{3,5}$/.test(w)) { if (!String(card.zip || "").startsWith(w)) return false; }
    else if (!String(card.city || "").toLowerCase().startsWith(w) && !String(card.street || "").toLowerCase().includes(w)) return false;
  }
  if (f.min && !(card.price >= f.min)) return false;
  if (f.max && !(card.price <= f.max)) return false;
  if (f.beds && !(card.beds >= f.beds)) return false;
  if (f.baths && !(card.baths >= f.baths)) return false;
  if (f.type && card.type !== f.type) return false;
  if (f.status !== "all" && card.status !== f.status) return false;
  return true;
}

export function search(recs, query, { pageSize = PAGE_SIZE } = {}) {
  const f = parseQuery(query);
  let cards = recs.map((x) => toCard(x.c, x.photos)).filter((c) => matchesQuery(c, f));
  if (f.sort === "price_asc") cards.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
  else if (f.sort === "price_desc") cards.sort((a, b) => (b.price ?? -1) - (a.price ?? -1));
  const total = Math.min(cards.length, MAX_RESULTS);
  cards = cards.slice(0, MAX_RESULTS);
  const start = (f.page - 1) * pageSize;
  return { total, capped: cards.length >= MAX_RESULTS, page: f.page, pageSize, results: cards.slice(start, start + pageSize), query: f };
}

export function facets(recs) {
  const types = new Map(), cities = new Map();
  for (const x of recs) {
    if (x.c.subType) types.set(x.c.subType, (types.get(x.c.subType) || 0) + 1);
    if (x.c.city) { const k = titleCase(x.c.city); cities.set(k, (cities.get(k) || 0) + 1); }
  }
  const order = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  return { types: order(types).slice(0, 20), cities: order(cities).slice(0, 40) };
}

export function findListing(recs, id) {
  const s = String(id || "").trim().toUpperCase();
  if (!/^[A-Z0-9-]{3,30}$/.test(s)) return null;
  return recs.find((x) => String(x.c.listingId).toUpperCase() === s) || null;
}

// ---- required notices (wording from MLS Grid IDX Rules 9, 22, 23, 24, 29, 30) ----
export function notices({ agent, updatedAt, zips, areaLabel }) {
  const asOf = updatedAt
    ? new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", dateStyle: "medium", timeStyle: "short" }).format(new Date(updatedAt)) + " CT"
    : "(not yet synced)";
  return {
    asOf,
    source: "Listings courtesy of Midwest Real Estate Data LLC (MRED) as distributed by MLS GRID.",
    basedOn: `Based on information submitted to the MLS GRID as of ${asOf}. All data is obtained from various sources and may not have been verified by broker or MLS GRID. Supplied Open House Information is subject to change without notice. All information should be independently reviewed and verified for accuracy. Properties may or may not be listed by the office/agent presenting the information.`,
    personalUse: "IDX information is provided exclusively for consumers' personal, noncommercial use, and may not be used for any purpose other than to identify prospective properties consumers may be interested in purchasing. The data is deemed reliable but is not guaranteed by MLS GRID, and the use of MLS GRID Data may be subject to an end user license agreement prescribed by the Member Participant's applicable MLS, if any, and as amended from time to time.",
    variousParticipants: "Properties displayed may be listed or sold by various participants in the MLS.",
    excluded: `Some listings have been excluded from this website. This search shows residential listings with an Active or Coming Soon status in ${areaLabel || `ZIP codes ${(zips || []).join(", ") || "(none set)"}`}.`,
    scraping: "Any use or search of the listing data on this website, other than by a consumer looking to purchase real estate, is prohibited.",
    dmca1: `The Digital Millennium Copyright Act of 1998, 17 U.S.C. § 512 (the "DMCA") provides recourse for copyright owners who believe that material appearing on the Internet infringes their rights under U.S. copyright law. If you believe in good faith that any content or material made available in connection with our website or services infringes your copyright, you (or your agent) may send us a notice requesting that the content or material be removed, or access to it blocked. Notices must be sent in writing by email to: ${agent.dmcaEmail || agent.email}.`,
    dmca2: "The DMCA requires that your notice of alleged copyright infringement include the following information: (1) description of the copyrighted work that is the subject of claimed infringement; (2) description of the alleged infringing content and information sufficient to permit us to locate the content; (3) contact information for you, including your address, telephone number and email address; (4) a statement by you that you have a good faith belief that the content in the manner complained of is not authorized by the copyright owner, or its agent, or by the operation of any law; (5) a statement by you, signed under penalty of perjury, that the information in the notification is accurate and that you have the authority to enforce the copyrights that are claimed to be infringed; and (6) a physical or electronic signature of the copyright owner or a person authorized to act on the copyright owner's behalf. Failure to include all of the above information may result in the delay of the processing of your complaint.",
    accuracy: `Questions about the accuracy of anything on this page? Email ${agent.email}.`,
    system: SYSTEM,
  };
}

// Public-safe agent profile (what the page shows).
export function publicAgent(a) {
  return { slug: a.slug, name: a.name, brokerage: a.brokerage, email: a.email || "", phone: a.phone || "", dmcaEmail: a.dmcaEmail || a.email || "" };
}

// ---- spam: per-IP request budget for listing reads (anti-scraping) ----
export async function readRateLimit(redis, ip, nowMs, perMinute = SEARCH_RL.perMinute) {
  const k = `idx:rl:${ip}:${Math.floor(nowMs / 60000)}`;
  const n = await redis.incrBy(k, 1);
  if (n === 1) await redis.expire(k, 120);
  return n > perMinute;
}
