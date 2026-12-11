// MRED listing data through MLS Grid's RESO Web API (v2, OData).
// Docs followed (checked 2026-12-04): https://docs.mlsgrid.com/ and
// https://docs.mlsgrid.com/api-documentation/api-version-2.0
//
// Key rules from MLS Grid that shape this file:
// * REPLICATION, not live search. Per MLS Grid's Developer Checklist the
//   searchable fields on the replication server are only
//   ModificationTimestamp, OriginatingSystemName, StandardStatus, ListingId
//   and MlgCanView. PropertyType is NOT searchable there — filtering on it
//   returns HTTP 400 (verified live 2026-12-05) — so PropertyType and
//   StandardStatus are filtered locally in applyRecords/searchComps
//   instead. There is no city/ZIP/radius query, so comps are searched in
//   OUR local replica.
// * Every request must filter on ONE OriginatingSystemName ('mred').
// * Initial import uses MlgCanView eq true; ongoing replication drops that
//   filter and uses ModificationTimestamp gt <greatest seen>, then deletes
//   any record that arrives with MlgCanView = false.
// * Page with @odata.nextLink. $top max 5000 (1000 with $expand); default 500.
// * Rate limits: <= 2 requests/sec, <= 7,200/hour, <= 40,000/24h, <= 4 GB/hour.
//   Going over can suspend the token (HTTP 429). We throttle well under that.
// * Media: MediaURLs are signed, single-use, expire in 1 hour, and must NOT be
//   shown in an app; you download and host your own copy. Phase 1 does not
//   pull media at all (CMA works without photos).
// * Data is gzip-compressed (fetch decompresses automatically).

export const API_BASE = "https://api.mlsgrid.com/v2";
export const SYSTEM = "mred";

// Our own ceilings, safely under MLS Grid's published limits.
export const LIMITS = {
  minIntervalMs: 600,      // ~1.6 rps max from one instance (MLS Grid: 2 rps)
  perHour: 6000,           // MLS Grid: 7,200
  perDay: 35000,           // MLS Grid: 40,000
  pageTop: 1000,
  maxSkip: 10000,          // MLS Grid answers HTTP 400 "Value out of range" for deep $skip (seen at 57000); restart from the cursor before that
  pagesPerRun: 10,         // per manual click; syncRun also stops after a time budget (budgetMs)
  backoffMs: 15 * 60 * 1000,
};

export const SELECT_FIELDS = [
  "ListingKey", "ListingId", "StandardStatus", "PropertyType", "PropertySubType",
  "ListPrice", "OriginalListPrice", "ClosePrice", "CloseDate", "DaysOnMarket",
  "BedroomsTotal", "BathroomsFull", "BathroomsHalf", "LivingArea", "LotSizeSquareFeet",
  "LotSizeAcres", "YearBuilt", "GarageSpaces", "UnparsedAddress", "City",
  "StreetNumber", "StreetName", "StreetSuffix", "StreetDirPrefix", "StreetDirSuffix", "UnitNumber",
  "StateOrProvince", "PostalCode", "Latitude", "Longitude",
  "ModificationTimestamp", "MlgCanView",
  // Public IDX search (api/idx.js). Only fields IDX may show, plus the
  // display-permission flags. Never select broker-only fields (Broker/
  // Private Remarks, showing instructions, lockbox, expiration date, listing
  // agreement type, seller/owner names) — MRED Rule 30 note + MLS Grid IDX
  // Rules 19, 20, 28.
  "ListOfficeName", "PublicRemarks", "MlgCanUse", "InternetEntireListingDisplayYN",
  "InternetAddressDisplayYN", "PhotosCount", "PhotosChangeTimestamp",
];

export const MLS_NOT_CONFIGURED =
  "MRED data isn't connected yet (MLSGRID_TOKEN is not set). Use manual comps or the sample set for now.";

export class MlsError extends Error {
  constructor(message, status = 502, code = "mls_error") { super(message); this.status = status; this.code = code; }
}

// How far back a fresh initial import starts (no cursor yet). Used only when
// mls:state has no cursor — never moves a cursor that already exists.
export const DEFAULT_START_DAYS = 400;

// Non-secret sync options from env. MLSGRID_TOKEN is the only secret here
// and is never logged; the date/days values are safe to show on the status
// endpoint and in runtime logs.
export function parseStartDays(v, fallback = DEFAULT_START_DAYS) {
  const n = Number.parseInt(String(v == null || v === "" ? fallback : v), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(4000, Math.max(1, n));
}

// "2026-03-01" or a full ISO timestamp -> UTC ISO string, or null if unset/invalid.
export function parseCatchupAfter(v) {
  const raw = String(v || "").trim();
  if (!raw) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : raw;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function mlsConfig(env = process.env) {
  const token = env.MLSGRID_TOKEN || "";
  const zips = String(env.MLSGRID_SYNC_ZIPS || "").split(",").map((z) => z.trim()).filter((z) => /^\d{5}$/.test(z));
  const zipPrefixes = [...new Set(String(env.MLSGRID_SYNC_ZIP_PREFIXES || "").split(",").map((z) => z.trim()).filter((z) => /^\d{3}$/.test(z)))];
  return {
    ok: !!token, token, zips, zipPrefixes, system: SYSTEM,
    startDays: parseStartDays(env.MLSGRID_SYNC_START_DAYS),
    catchupAfter: parseCatchupAfter(env.MLSGRID_SYNC_CATCHUP_AFTER),
  };
}

// True when a 5-digit ZIP is in the exact sync list or starts with one of
// the configured 3-digit sync prefixes (e.g. prefix 606 keeps every Chicago
// ZIP). Prefixes let the replica cover a whole metro without listing
// hundreds of ZIPs in MLSGRID_SYNC_ZIPS.
export function zipSynced(zip, zips = [], zipPrefixes = []) {
  if (!zip) return false;
  if (zips.includes(zip)) return true;
  return zipPrefixes.some((p) => zip.startsWith(p));
}

// Every ZIP the replica actually holds records for: the exact list plus any
// ZIP in the mls:zips registry (maintained by applyRecords) that matches a
// configured prefix. Readers that iterate ZIP sets (photo mirroring) use
// this so prefix-kept listings are reachable too.
export async function expandSyncZips(redis, zips = [], zipPrefixes = []) {
  const out = new Set(zips);
  if (zipPrefixes.length && redis) {
    const present = (await redis.smembers("mls:zips")) || [];
    for (const z of present) if (zipPrefixes.some((p) => String(z).startsWith(p))) out.add(z);
  }
  return [...out].sort();
}

// True while the replica is still doing the initial import, or the cursor is
// more than two days behind "now" (a catch-up cron should keep working harder).
export const CATCHUP_BEHIND_MS = 2 * 86400000;
export function isCatchingUp(st, now = Date.now()) {
  if (!st || st.phase !== "replicate") return true;
  if (!st.cursor) return true;
  const t = Date.parse(st.cursor);
  return Number.isFinite(t) && (now - t) > CATCHUP_BEHIND_MS;
}

// If MLSGRID_SYNC_CATCHUP_AFTER is set and the cursor is still before it,
// move the cursor forward and drop a stale nextLink. Existing records stay.
// Returns {from,to} when a jump happened, otherwise null.
export function applyCatchupAfter(st, catchupAfter) {
  if (!catchupAfter || !st || st.phase === "replicate") return null;
  if (st.cursor && st.cursor >= catchupAfter) return null;
  const from = st.cursor || null;
  st.cursor = catchupAfter;
  st.next = null;
  st.catchupJumps = (st.catchupJumps || 0) + 1;
  st.catchupFrom = from;
  st.catchupTo = catchupAfter;
  return { from, to: catchupAfter };
}

const q = (v) => `'${String(v).replace(/'/g, "''")}'`;

// The prefixed ListingId MLS Grid uses for MRED (e.g. MRD12810002).
export function prefixedListingId(id) {
  const s = String(id || "").trim().toUpperCase();
  if (!s) return "";
  return /^MRD/.test(s) ? s : `MRD${s.replace(/\D/g, "")}`;
}

// MLS Grid examples use whole-second UTC timestamps; strip fractional
// seconds from ISO strings so the datetimeoffset literal matches theirs.
const tsLit = (v, ms = false) => {
  const s = String(v);
  if (!ms) return s.replace(/\.\d+Z$/, "Z");
  // Milliseconds form, exactly as MLS Grid echoes ModificationTimestamp back
  // on records (2021-12-09T00:11:06.174Z) and as its docs example writes it.
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
};

// Query shapes tried, in order, when MLS Grid answers a fresh query with
// HTTP 400 "Value out of range" (live 2026-12-06; the message does not name
// the parameter). The variant that works is remembered in the sync state.
//   default  whole-second timestamp, $top=1000 (what shipped)
//   ms       timestamp with milliseconds, like MLS Grid's own docs/records
//   top500   same, $top=500 (MLS Grid's documented default page size)
//   no_since MLS Grid's documented initial-import shape: no timestamp at all
//            (initial import only; pages oldest-first, so it is the last resort)
export const QUERY_VARIANTS = [
  { name: "default", tsMs: false, top: LIMITS.pageTop },
  { name: "ms", tsMs: true, top: LIMITS.pageTop },
  { name: "top500", tsMs: true, top: 500 },
  { name: "no_since", tsMs: true, top: 500, noSince: true },
];

export function buildPropertyUrl({ mode, since, listingId, top = LIMITS.pageTop, select = SELECT_FIELDS, tsMs = false, expand = "" }) {
  const parts = [`OriginatingSystemName eq ${q(SYSTEM)}`];
  if (mode === "lookup") {
    parts.push(`ListingId eq ${q(prefixedListingId(listingId))}`);
  } else if (mode === "initial") {
    // Documented initial-import shape only (OriginatingSystemName +
    // MlgCanView + ModificationTimestamp). PropertyType is not a searchable
    // field on the replication server (HTTP 400) and the StandardStatus
    // `in (...)` list is not in MLS Grid's documented query set either;
    // applyRecords/searchComps apply both filters locally.
    parts.push("MlgCanView eq true");
    if (since) parts.push(`ModificationTimestamp gt ${tsLit(since, tsMs)}`);
  } else if (mode === "replicate") {
    if (!since) throw new MlsError("Replication needs the greatest ModificationTimestamp seen so far.", 500, "no_cursor");
    parts.push(`ModificationTimestamp gt ${tsLit(since, tsMs)}`); // no MlgCanView filter: we need the deletes too
  } else {
    throw new MlsError(`Unknown mode ${mode}`, 500);
  }
  const params = new URLSearchParams();
  params.set("$filter", parts.join(" and "));
  params.set("$select", select.join(","));
  params.set("$top", String(Math.min(expand ? 1000 : 5000, top)));
  if (expand) params.set("$expand", expand);
  return `${API_BASE}/Property?${params.toString().replace(/\+/g, "%20")}`;
}

// MLS Grid enumerations come as "ActiveUnderContract" or "Active Under Contract"
// (both are accepted in queries); compare ignoring case, spaces and punctuation.
const norm = (v) => String(v == null ? "" : v).toLowerCase().replace(/[^a-z0-9]/g, "");
const STATUS_MAP = {
  closed: "sold", active: "active", comingsoon: "active", activeundercontract: "pending", pending: "pending",
  expired: "expired", canceled: "expired", cancelled: "expired", withdrawn: "expired",
};
export const statusOf = (v) => STATUS_MAP[norm(v)] || null;

// The 5-digit ZIP out of whatever PostalCode holds ("60098", " 60098 ", "60098-1234", 60098).
export const zip5 = (v) => { const m = /\d{5}/.exec(String(v == null ? "" : v)); return m ? m[0] : ""; };

// The replication feed leaves UnparsedAddress empty on MRED records, so
// compose the street address from its RESO parts when the full string is
// missing. (City/state/ZIP live in their own fields either way.)
export function composeAddress(r) {
  const full = String((r && r.UnparsedAddress) || "").trim();
  if (full) return full;
  const parts = [r.StreetNumber, r.StreetDirPrefix, r.StreetName, r.StreetSuffix, r.StreetDirSuffix]
    .filter((x) => x != null && String(x).trim() !== "").map((x) => String(x).trim());
  let out = parts.join(" ");
  const unit = String(r.UnitNumber || "").trim();
  if (unit) out = out ? `${out} #${unit}` : `#${unit}`;
  return out;
}

// Store one already-compacted record (e.g. from client.lookupListing) back
// into the replica, keeping the ZIP-set membership applyRecords maintains.
export async function storeComp(redis, comp) {
  if (!comp || !comp.id) return false;
  const zip = zip5(comp.zip);
  await redis.set(lKey(comp.id), JSON.stringify(comp));
  if (zip) { await redis.sadd(zKey(zip), comp.id); await redis.sadd("mls:zips", zip); }
  if (isDisplayableComp(comp)) await redis.sadd(IDX_SET, comp.id);
  else await redis.srem(IDX_SET, comp.id);
  return true;
}

// RESO record -> the comp shape lib/cma.js expects.
export function toComp(r) {
  const lot = r.LotSizeSquareFeet ?? (r.LotSizeAcres ? Math.round(r.LotSizeAcres * 43560) : null);
  return {
    id: r.ListingKey || r.ListingId,
    listingId: r.ListingId || null,
    source: "mls",
    status: statusOf(r.StandardStatus),
    rawStatus: r.StandardStatus || null,
    address: composeAddress(r),
    city: r.City || "",
    zip: r.PostalCode || "",
    listPrice: r.ListPrice ?? null,
    originalListPrice: r.OriginalListPrice ?? null,
    closePrice: r.ClosePrice ?? null,
    closeDate: r.CloseDate || null,
    dom: r.DaysOnMarket ?? null,
    beds: r.BedroomsTotal ?? null,
    bathsFull: r.BathroomsFull ?? null,
    bathsHalf: r.BathroomsHalf ?? null,
    sqft: r.LivingArea ?? null,
    lotSqft: lot,
    yearBuilt: r.YearBuilt ?? null,
    garage: r.GarageSpaces ?? null,
    lat: r.Latitude ?? null,
    lng: r.Longitude ?? null,
    subType: r.PropertySubType || null,
    modified: r.ModificationTimestamp || null,
    // IDX display data (null on records synced before these fields existed;
    // the public search treats those as not displayable until re-synced).
    state: r.StateOrProvince || null,
    officeName: r.ListOfficeName || null,
    remarks: typeof r.PublicRemarks === "string" ? r.PublicRemarks : null,
    canUse: Array.isArray(r.MlgCanUse) ? r.MlgCanUse.map(String) : null,
    internetDisplay: r.InternetEntireListingDisplayYN ?? null,
    addressDisplay: r.InternetAddressDisplayYN ?? null,
    photosCount: r.PhotosCount ?? null,
    photosTs: r.PhotosChangeTimestamp || null,
  };
}

// HTTP client with throttling, shared hourly/daily counters (Redis), and
// 429 backoff. `counter` is optional ({ incr(key, ttl) -> n, get(key), set(key,v,ttl) }).
export const skipOf = (url) => { try { return Number(new URL(url).searchParams.get("$skip")) || 0; } catch { return 0; } };

// Human-readable, secret-free summary of a request URL for errors and logs.
export function describeRequest(url) {
  try {
    const u = new URL(url);
    const filter = u.searchParams.get("$filter") || "";
    const sel = u.searchParams.get("$select");
    return `${u.pathname.replace(/^\/v2\//, "")}?$filter=${filter}` +
      `&$top=${u.searchParams.get("$top") || "(default)"}` +
      `&$select=${sel ? sel.split(",").length + " fields" : "(none)"}` +
      (u.searchParams.has("$expand") ? `&$expand=${u.searchParams.get("$expand")}` : "") +
      (u.searchParams.has("$skip") ? `&$skip=${u.searchParams.get("$skip")}` : "");
  } catch { return "(unreadable url)"; }
}

export function createMlsClient({ token, fetchImpl = globalThis.fetch, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), counter = null, limits = LIMITS }) {
  if (!token) throw new MlsError(MLS_NOT_CONFIGURED, 503, "mls_not_configured");
  let last = 0;
  async function guard() {
    if (counter) {
      const until = Number((await counter.get("mls:backoff")) || 0);
      if (until && now() < until) throw new MlsError("MLS Grid asked us to slow down; sync is paused for a few minutes.", 429, "mls_backoff");
      const hour = Math.floor(now() / 3600000), day = Math.floor(now() / 86400000);
      const h = await counter.incr(`mls:req:h:${hour}`, 3700);
      const d = await counter.incr(`mls:req:d:${day}`, 90000);
      if (h > limits.perHour || d > limits.perDay) throw new MlsError("Our MLS request budget for this hour/day is used up; try later.", 429, "mls_budget");
    }
    const wait = last + limits.minIntervalMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
  }
  async function get(url, retriedNoSelect = false) {
    if (!url.startsWith(API_BASE + "/")) throw new MlsError("Refusing to call a non-MLS Grid URL.", 500, "bad_url");
    await guard();
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Accept-Encoding": "gzip" } });
    if (res.status === 429) {
      if (counter) await counter.set("mls:backoff", String(now() + limits.backoffMs), Math.ceil(limits.backoffMs / 1000) + 60);
      throw new MlsError("MLS Grid rate limit reached (429). Sync paused; it resumes automatically.", 429, "mls_rate_limited");
    }
    if (res.status === 401 || res.status === 403) throw new MlsError("MLS Grid rejected the token. Check MLSGRID_TOKEN and the MRED subscription approval.", 502, "mls_auth");
    if (!res.ok) {
      // Surface MLS Grid's own error detail (OData error JSON) — a bare
      // status code is not diagnosable, as the 2026-12-05 HTTP 400 showed.
      let detail = "";
      try {
        const t = await res.text();
        try { const j = JSON.parse(t); detail = (j.error && (j.error.message || (j.error.details && j.error.details[0] && j.error.details[0].message))) || ""; }
        catch { detail = t; }
      } catch { /* body unreadable; status alone it is */ }
      detail = String(detail || "").replace(/\s+/g, " ").trim().slice(0, 300);
      // MLS Grid's per-MLS schema does not carry every RESO field name, and
      // it rejects the whole query over one bad $select entry ("Invalid
      // select field", live 2026-12-05) without naming the field. Retry
      // once with no $select (full records; we persist only our subset)
      // rather than guessing field names one deploy at a time.
      if (res.status === 400 && !retriedNoSelect && /invalid select/i.test(detail)) {
        try {
          const u = new URL(url);
          if (u.searchParams.has("$select")) { u.searchParams.delete("$select"); return get(u.toString(), true); }
        } catch { /* fall through to the throw below */ }
      }
      const request = describeRequest(url);
      const err = new MlsError(`MLS Grid returned HTTP ${res.status}.${detail ? ` ${detail}` : ""} [request: ${request}]`, 502, "mls_http");
      err.httpStatus = res.status;
      err.detail = detail;
      err.request = request;
      // The URL carries no secret (the token travels in the Authorization
      // header), so it is safe to log: Vercel runtime logs then show exactly
      // what MLS Grid rejected.
      console.error("mls-grid http error", res.status, detail, err.request);
      throw err;
    }
    return res.json();
  }
  return {
    get,
    async lookupListing(listingId) {
      const data = await get(buildPropertyUrl({ mode: "lookup", listingId, top: 1 }));
      const rec = (data.value || []).find((r) => r.MlgCanView !== false);
      return rec ? toComp(rec) : null;
    },
    // One listing with its Media records (IDX photo mirroring). The MediaURLs
    // returned are signed and expire in ~1 hour: download them right away and
    // host our own copy; never hand them to a browser.
    async lookupMedia(listingId) {
      const data = await get(buildPropertyUrl({ mode: "lookup", listingId, top: 1, expand: "Media", select: ["ListingKey", "ListingId", "MlgCanView", "PhotosChangeTimestamp"] }));
      return (data.value || []).find((r) => r.MlgCanView !== false) || null;
    },
    // Image bytes from a signed MediaURL. Same throttle + request budget as
    // API calls. https only, image/* only, size-capped.
    async getImage(url, maxBytes = 8 * 1024 * 1024) {
      if (!/^https:\/\//i.test(String(url || ""))) throw new MlsError("Refusing a non-https media URL.", 500, "bad_url");
      await guard();
      const res = await fetchImpl(url, { headers: { Accept: "image/*" } });
      if (res.status === 429) {
        if (counter) await counter.set("mls:backoff", String(now() + limits.backoffMs), Math.ceil(limits.backoffMs / 1000) + 60);
        throw new MlsError("MLS Grid rate limit reached (429) on media.", 429, "mls_rate_limited");
      }
      if (!res.ok) throw new MlsError(`Media download returned HTTP ${res.status}.`, 502, "mls_media");
      const type = String((res.headers && res.headers.get && res.headers.get("content-type")) || "").split(";")[0].trim().toLowerCase();
      if (!/^image\/(jpeg|jpg|png|webp)$/.test(type)) throw new MlsError("Media is not a supported image.", 502, "mls_media_type");
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new MlsError("Media file too large.", 502, "mls_media_size");
      return { bytes: buf, contentType: type === "image/jpg" ? "image/jpeg" : type };
    },
  };
}

// ---- Local replica (Redis) ----------------------------------------------
// Only listings in MLSGRID_SYNC_ZIPS (or matching MLSGRID_SYNC_ZIP_PREFIXES) are kept (MLS Grid can't filter by ZIP,
// so everything is paged through and filtered here). Keys:
//   mls:l:<ListingKey>  compact comp JSON
//   mls:zip:<zip>       set of ListingKeys
//   mls:state           { phase: initial|replicate, next, cursor, count, updatedAt }
const lKey = (k) => `mls:l:${k}`;
const zKey = (z) => `mls:zip:${z}`;
// Index of ListingKeys currently displayable on the public IDX page
// (Active/Coming Soon + IDX permission + office + listing id). The replica
// holds every status (90k+ records after a backfill), so the public read
// path must not scan ZIP sets and slice — sorted ZIP order filled its key
// cap with 600xx records and Chicago never displayed. applyRecords keeps
// this set current on every write/drop; rebuildIdxIndex() reseeds it from
// the replica when it is empty (e.g. records loaded before the index
// existed). Mirror of isIdxDisplayable in lib/idx-public.js — keep in sync.
export const IDX_SET = "mls:idx";
export function isDisplayableComp(c) {
  if (!c) return false;
  const st = norm(c.rawStatus);
  if (st !== "active" && st !== "comingsoon") return false;
  if (!Array.isArray(c.canUse) || !c.canUse.some((u) => norm(u) === "idx")) return false;
  if (c.internetDisplay === false) return false;
  if (!c.officeName || !c.listingId) return false;
  return true;
}

export async function getSyncState(redis) {
  const raw = await redis.get("mls:state");
  try { return raw ? JSON.parse(raw) : { phase: "initial", next: null, cursor: null, count: 0, updatedAt: null }; }
  catch { return { phase: "initial", next: null, cursor: null, count: 0, updatedAt: null }; }
}

// Same filter the initial sync applies in the query (PropertyType eq 'Residential').
// Replication cannot add that filter (we still need non-residential and MlgCanView
// false records to arrive so we can drop them from our pool).
// Single-family plus 2–4 unit residential income (MRED/RESO "Residential" /
// "Residential Income" / "ResidentialIncome"). Not leases, land, or commercial.
export function isResidentialListing(r) {
  const t = r ? norm(r.PropertyType) : "";
  return t === "residential" || t === "residentialincome";
}

async function dropListing(redis, key) {
  await redis.srem(IDX_SET, key);
  const prev = await redis.get(lKey(key));
  if (!prev) return false;
  try { const p = JSON.parse(prev); if (p.zip) await redis.srem(zKey(p.zip), key); } catch { /* ignore */ }
  await redis.del(lKey(key));
  return true;
}

const bump = (o, k, cap = 40) => { const key = String(k == null || k === "" ? "(none)" : k); if (key in o || Object.keys(o).length < cap) o[key] = (o[key] || 0) + 1; };

export const emptyDrops = () => ({ hidden: 0, type: 0, zip: 0, status: 0, nokey: 0 });

// Applies one page of MLS Grid records to the local replica. Besides what it
// keeps/removes it reports WHY records were skipped (first failing reason, in
// this order: nokey, hidden = MlgCanView false, type, zip, status), how many
// carried one of our ZIPs at all (zipHits), how many kept records lack the IDX
// flag in MlgCanUse (noIdx), and small histograms of what the feed contains
// (seen.types / statuses / zips of records dropped for zip), so a "kept 0"
// run is diagnosable from its own output.
export async function applyRecords(redis, records, zips, zipPrefixes = []) {
  let kept = 0, removed = 0, maxTs = null, zipHits = 0, noIdx = 0;
  const dropped = emptyDrops();
  const seen = { types: {}, statuses: {}, zips: {} };
  for (const r of records) {
    if (r.ModificationTimestamp && (!maxTs || r.ModificationTimestamp > maxTs)) maxTs = r.ModificationTimestamp;
    const key = r.ListingKey || r.ListingId;
    if (!key) { dropped.nokey++; continue; }
    const zip = zip5(r.PostalCode);
    if (zipSynced(zip, zips, zipPrefixes)) zipHits++;
    bump(seen.types, r.PropertyType, 12);
    bump(seen.statuses, r.StandardStatus, 12);
    if (r.MlgCanView === false) {
      // Delete mechanism: remove our copy wherever it lives.
      dropped.hidden++;
      if (await dropListing(redis, key)) removed++;
      continue;
    }
    if (!isResidentialListing(r)) {
      // A listing that changes to commercial/land/etc. must leave the residential pool.
      dropped.type++;
      if (await dropListing(redis, key)) removed++;
      continue;
    }
    if (!zipSynced(zip, zips, zipPrefixes)) { dropped.zip++; bump(seen.zips, zip || "(no zip)", 8); continue; }
    const comp = toComp(r);
    if (!comp.status) { dropped.status++; continue; }
    if (comp.canUse && !comp.canUse.some((u) => norm(u) === "idx")) noIdx++;
    await redis.set(lKey(key), JSON.stringify(comp));
    await redis.sadd(zKey(zip), key);
    await redis.sadd("mls:zips", zip);
    if (isDisplayableComp(comp)) await redis.sadd(IDX_SET, key);
    else await redis.srem(IDX_SET, key);
    kept++;
  }
  return { kept, removed, maxTs, dropped, zipHits, noIdx, seen };
}

const addCounts = (a, b) => { for (const k of Object.keys(b)) a[k] = (a[k] || 0) + b[k]; return a; };
const topN = (o, n = 5) => Object.entries(o).sort((x, y) => y[1] - x[1]).slice(0, n).map(([k, v]) => `${k}×${v}`).join(", ");

// One-line plain-English summary of a run's drop counters.
export function describeDrops({ dropped, zipHits, noIdx, seen }) {
  const d = dropped || emptyDrops();
  let t = `dropped: zip ${d.zip}, type ${d.type}, status ${d.status}, hidden ${d.hidden}` + (d.nokey ? `, no key ${d.nokey}` : "") + `; records in your ZIPs: ${zipHits || 0}` + (noIdx ? `; kept without IDX flag: ${noIdx}` : "");
  if (seen) {
    if (seen.types && Object.keys(seen.types).length) t += `; types seen: ${topN(seen.types)}`;
    if (seen.statuses && Object.keys(seen.statuses).length) t += `; statuses seen: ${topN(seen.statuses)}`;
    if (seen.zips && Object.keys(seen.zips).length) t += `; other ZIPs seen: ${topN(seen.zips)}`;
  }
  return t;
}

// One bounded sync run: up to `pages` requests, then saves where it stopped.
export async function syncRun({ client, redis, zips, zipPrefixes = [], pages = LIMITS.pagesPerRun, now = () => Date.now(), initialSinceDays = DEFAULT_START_DAYS, budgetMs = 100000, catchupAfter = null, top = null }) {
  if (!zips.length && !zipPrefixes.length) throw new MlsError("Set MLSGRID_SYNC_ZIPS (comma-separated ZIP codes) or MLSGRID_SYNC_ZIP_PREFIXES so we only keep your market.", 400, "no_zips");
  const st = await getSyncState(redis);
  let fetched = 0, kept = 0, removed = 0;
  const jumped = applyCatchupAfter(st, catchupAfter);

  // First request of a pass (no nextLink yet). If MLS Grid says "Value out of
  // range" without naming the parameter, walk QUERY_VARIANTS and remember the
  // one that works (st.qv) so later passes start there.
  async function firstPage() {
    const initial = st.phase === "initial";
    const since = st.cursor || (initial ? new Date(now() - initialSinceDays * 86400000).toISOString() : undefined);
    // Millisecond variants resume 1 ms before the cursor so `gt` re-delivers
    // (idempotently) siblings sharing it; the whole-second form already floors.
    const sinceFor = (v) => (v.noSince || !since ? undefined : (v.tsMs && st.cursor ? new Date(Date.parse(since) - 1).toISOString() : since));
    const ladder = QUERY_VARIANTS.filter((v) => initial || !v.noSince);
    const start = Math.max(0, ladder.findIndex((v) => v.name === st.qv));
    const tried = [];
    for (let i = start; i < ladder.length; i++) {
      const v = ladder[i];
      // A resumed import already has a cursor; dropping the timestamp would restart it.
      if (v.noSince && st.cursor) break;
      const pageTop = (top && v.top >= LIMITS.pageTop) ? top : v.top;
      const url = buildPropertyUrl({ mode: initial ? "initial" : "replicate", since: sinceFor(v), top: pageTop, tsMs: v.tsMs });
      try {
        const data = await client.get(url);
        if (st.qv !== v.name) st.qv = v.name;
        return data;
      } catch (e) {
        const outOfRange = e instanceof MlsError && e.code === "mls_http" && /out of range/i.test(e.detail || e.message);
        if (!outOfRange) throw e;
        tried.push(`[${v.name}] ${e.request || describeRequest(url)}`);
      }
    }
    throw new MlsError(`MLS Grid returned HTTP 400. Value out of range, for every query shape we tried. Tried: ${tried.join(" | ")}`, 502, "mls_http");
  }

  const isOutOfRange = (e) => e instanceof MlsError && e.code === "mls_http" && /out of range/i.test(e.detail || e.message);
  const save = async () => { st.count = (st.count || 0) + kept; kept = 0; st.updatedAt = now(); await redis.set("mls:state", JSON.stringify(st)); };
  let keptTotal = 0, restarted = false, zipHits = 0, noIdx = 0;
  const dropped = emptyDrops();
  const seen = { types: {}, statuses: {}, zips: {} };
  const started = Date.now();
  try {
    for (let i = 0; i < pages; i++) {
      let data;
      if (st.next) {
        try { data = await client.get(st.next); }
        catch (e) {
          // MLS Grid refuses deep $skip offsets ("Value out of range" at
          // $skip=57000 live 2026-12-06). Its docs' way to continue an import
          // is a new query with the greatest ModificationTimestamp received.
          if (!restarted && skipOf(st.next) > 0 && st.cursor && isOutOfRange(e)) {
            restarted = true;
            st.next = null;
            st.restarts = (st.restarts || 0) + 1;
            data = await firstPage();
          } else throw e;
        }
      } else data = await firstPage();
      const recs = data.value || [];
      fetched += recs.length;
      const r = await applyRecords(redis, recs, zips, zipPrefixes);
      kept += r.kept; keptTotal += r.kept; removed += r.removed;
      addCounts(dropped, r.dropped); zipHits += r.zipHits; noIdx += r.noIdx;
      addCounts(seen.types, r.seen.types); addCounts(seen.statuses, r.seen.statuses); addCounts(seen.zips, r.seen.zips);
      if (r.maxTs && (!st.cursor || r.maxTs > st.cursor)) st.cursor = r.maxTs;
      st.next = data["@odata.nextLink"] || null;
      if (!st.next) {
        if (st.phase === "initial") st.phase = "replicate"; // initial import done
        break;
      }
      // Never walk deep $skip offsets: restart from the cursor instead.
      if (skipOf(st.next) >= LIMITS.maxSkip) st.next = null;
      // Stay inside the function timeout on bigger runs.
      if (Date.now() - started > budgetMs) break;
    }
  } catch (e) {
    // Keep the progress of pages that already succeeded (next link, cursor,
    // counts) instead of losing it, so a failure on page N doesn't redo 1..N-1.
    try { await save(); } catch { /* storage trouble: report the original error */ }
    throw e;
  }
  // Cumulative drop totals live in the state so {action:"status"} shows them.
  st.drops = addCounts({ ...emptyDrops(), ...(st.drops || {}) }, dropped);
  st.zipHits = (st.zipHits || 0) + zipHits;
  await save();
  const out = { fetched, kept: keptTotal, removed, dropped, zipHits, noIdx, seen, state: st };
  // One log line per run, so Vercel runtime logs show why records were skipped.
  console.log("mls-sync run", JSON.stringify({ fetched, kept: keptTotal, removed, dropped, zipHits, noIdx, types: seen.types, statuses: seen.statuses, otherZips: seen.zips, cursor: st.cursor, phase: st.phase, more: !!st.next, jumped }));
  if (jumped) out.jumped = jumped;
  return out;
}

// Comp search over the local replica.
export async function searchComps(redis, { zips, status = ["sold", "active", "pending", "expired"], beds, sqftMin, sqftMax, soldWithinDays = 180, limit = 25, now = () => Date.now() }) {
  const keys = [];
  for (const z of zips) keys.push(...(await redis.smembers(zKey(z))));
  const raw = await redis.mget(keys.slice(0, 2000).map(lKey));
  const cutoff = new Date(now() - soldWithinDays * 86400000).toISOString().slice(0, 10);
  const out = [];
  for (const r of raw) {
    if (!r) continue;
    let c; try { c = JSON.parse(r); } catch { continue; }
    if (!status.includes(c.status)) continue;
    if (c.status === "sold" && (!c.closeDate || c.closeDate < cutoff)) continue;
    if (beds && c.beds !== null && Math.abs(c.beds - beds) > 1) continue;
    if (sqftMin && c.sqft && c.sqft < sqftMin) continue;
    if (sqftMax && c.sqft && c.sqft > sqftMax) continue;
    out.push(c);
  }
  out.sort((a, b) => String(b.closeDate || b.modified || "").localeCompare(String(a.closeDate || a.modified || "")));
  return out.slice(0, limit);
}

// ── address lookup in the local replica (lead snapshot) ──
const SUFFIX = { street: "st", st: "st", avenue: "ave", ave: "ave", av: "ave", road: "rd", rd: "rd", drive: "dr", dr: "dr", lane: "ln", ln: "ln", court: "ct", ct: "ct", circle: "cir", cir: "cir", boulevard: "blvd", blvd: "blvd", place: "pl", pl: "pl", terrace: "ter", ter: "ter", trail: "trl", trl: "trl", parkway: "pkwy", pkwy: "pkwy", highway: "hwy", hwy: "hwy" };
const DIRS = { north: "n", south: "s", east: "e", west: "w", n: "n", s: "s", e: "e", w: "w" };

// "123 N. Main Street, Apt 4, Woodstock, IL 60098" -> "123 n main st". "" when there's no house number.
export function addressKey(addr) {
  let s = String(addr || "").toLowerCase().split(",")[0];
  s = s.replace(/\s*#\s*\w+.*$/, "").replace(/[.]/g, " ").replace(/\b(apt|apartment|unit|ste|suite|lot)\b.*$/, "").replace(/\s+/g, " ").trim();
  if (!/^\d+[a-z]?\s+\S/.test(s)) return "";
  return s.split(" ").map((t, i) => (i > 0 && DIRS[t] && i < 3 ? DIRS[t] : SUFFIX[t] || t)).join(" ");
}

// 5-digit ZIP from the end of an address ("... IL 60098"), else "".
export function zipFromAddress(addr) {
  const m = /\b[A-Za-z]{2}\.?\s+(\d{5})(?:-\d{4})?\s*$/.exec(String(addr || "").trim()) || /\b(\d{5})(?:-\d{4})?\s*$/.exec(String(addr || "").trim());
  return m ? m[1] : "";
}

// Every replica record whose street address matches. Reads only our own copy; no MLS Grid request.
export async function findByAddress(redis, { zips, address, maxKeys = 6000 }) {
  const key = addressKey(address);
  if (!key) return [];
  const keys = [];
  for (const z of zips) keys.push(...(await redis.smembers(zKey(z))));
  const out = [];
  const list = keys.slice(0, maxKeys);
  for (let i = 0; i < list.length; i += 500) {
    for (const r of await redis.mget(list.slice(i, i + 500).map(lKey))) {
      if (!r) continue;
      let c; try { c = JSON.parse(r); } catch { continue; }
      if (addressKey(c.address) === key) out.push(c);
    }
  }
  out.sort((a, b) => String(b.closeDate || b.modified || "").localeCompare(String(a.closeDate || a.modified || "")));
  return out;
}


// ---- targeted backfill -----------------------------------------------------
// The replica can end up missing whole ZIP areas: the initial import ran
// under a narrower ZIP set (or a catch-up jump skipped history), and
// replication only delivers records modified since the cursor, so existing
// Active listings in the missing areas never arrive. A backfill replays a
// bounded ModificationTimestamp window with the initial-import query shape
// (MlgCanView eq true) through the same applyRecords filter, under its own
// state key. It never touches mls:state: the hourly replication cursor and
// freshness are unaffected, and records already in the replica are simply
// overwritten with the same data. MLS Grid cannot filter by ZIP, status, or
// type, so the window is paged through and filtered locally like every
// other pass. State: mls:backfill { active, days, since, cursor, next,
// fetched, kept, removed, startedAt, updatedAt, doneAt }.
export const BACKFILL_KEY = "mls:backfill";
export const BACKFILL_DEFAULT_DAYS = 180;

export async function getBackfillState(redis) {
  const raw = await redis.get(BACKFILL_KEY);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

export async function startBackfill(redis, { days = BACKFILL_DEFAULT_DAYS, now = () => Date.now() } = {}) {
  const d = Math.max(1, Math.min(400, Math.trunc(Number(days) || BACKFILL_DEFAULT_DAYS)));
  const startedAt = now();
  const st = {
    active: true, days: d,
    since: new Date(startedAt - d * 86400000).toISOString(),
    cursor: null, next: null, fetched: 0, kept: 0, removed: 0,
    startedAt, updatedAt: startedAt, doneAt: null,
  };
  await redis.set(BACKFILL_KEY, JSON.stringify(st));
  return st;
}

// One bounded backfill pass. Returns null when no backfill is active.
export async function backfillRun({ client, redis, zips, zipPrefixes = [], pages = LIMITS.pagesPerRun, budgetMs = 100000, top = 2000, now = () => Date.now() }) {
  if (!zips.length && !zipPrefixes.length) throw new MlsError("Set MLSGRID_SYNC_ZIPS (comma-separated ZIP codes) or MLSGRID_SYNC_ZIP_PREFIXES so we only keep your market.", 400, "no_zips");
  const st = await getBackfillState(redis);
  if (!st || !st.active) return null;
  let fetched = 0, kept = 0, removed = 0, restarted = false;
  const dropped = emptyDrops();
  const started = Date.now();
  const save = async () => { st.updatedAt = now(); await redis.set(BACKFILL_KEY, JSON.stringify(st)); };
  const firstPage = async () => {
    // Resume 1 ms before the cursor so `gt` re-delivers siblings sharing it
    // (idempotent upserts); before any cursor, start at the window edge.
    const since = st.cursor ? new Date(Date.parse(st.cursor) - 1).toISOString() : st.since;
    return client.get(buildPropertyUrl({ mode: "initial", since, top, tsMs: true }));
  };
  try {
    for (let i = 0; i < pages; i++) {
      let data;
      if (st.next) {
        try { data = await client.get(st.next); }
        catch (e) {
          const outOfRange = e instanceof MlsError && e.code === "mls_http" && /out of range/i.test(e.detail || e.message);
          if (!restarted && skipOf(st.next) > 0 && st.cursor && outOfRange) {
            restarted = true;
            st.next = null;
            data = await firstPage();
          } else throw e;
        }
      } else data = await firstPage();
      const recs = data.value || [];
      fetched += recs.length;
      const r = await applyRecords(redis, recs, zips, zipPrefixes);
      kept += r.kept; removed += r.removed;
      addCounts(dropped, r.dropped);
      if (r.maxTs && (!st.cursor || r.maxTs > st.cursor)) st.cursor = r.maxTs;
      st.next = data["@odata.nextLink"] || null;
      if (!st.next) { st.active = false; st.doneAt = now(); break; }
      if (skipOf(st.next) >= LIMITS.maxSkip) st.next = null;
      if (Date.now() - started > budgetMs) break;
    }
  } catch (e) {
    st.fetched += fetched; st.kept += kept; st.removed += removed;
    try { await save(); } catch { /* report the original error */ }
    throw e;
  }
  st.fetched += fetched; st.kept += kept; st.removed += removed;
  await save();
  console.log("mls-backfill run", JSON.stringify({ fetched, kept, removed, dropped, cursor: st.cursor, since: st.since, days: st.days, more: !!st.next, active: st.active, totalFetched: st.fetched, totalKept: st.kept }));
  return { fetched, kept, removed, dropped, state: st };
}

// One-time reseed of the displayable index from records already in the
// replica (no MLS Grid calls). Scans the synced ZIP sets in mget batches.
export const IDX_SEEDED_KEY = "mls:idx:seeded";
export async function rebuildIdxIndex(redis, zips) {
  const keys = new Set();
  for (const z of zips) for (const k of await redis.smembers(zKey(z))) keys.add(k);
  const all = [...keys];
  let indexed = 0;
  for (let i = 0; i < all.length; i += 500) {
    const batch = all.slice(i, i + 500);
    const raw = await redis.mget(batch.map(lKey));
    const add = [], rem = [];
    for (let j = 0; j < batch.length; j++) {
      let c = null;
      try { c = raw[j] ? JSON.parse(raw[j]) : null; } catch { c = null; }
      if (isDisplayableComp(c)) add.push(batch[j]); else rem.push(batch[j]);
    }
    // Batched set writes: one round trip per 500, not per record (the
    // per-record version never finished seeding a 90k replica).
    if (add.length) await redis.sadd(IDX_SET, ...add);
    if (rem.length) await redis.srem(IDX_SET, ...rem);
    indexed += add.length;
  }
  await redis.set(IDX_SEEDED_KEY, new Date().toISOString());
  console.log("mls-idx-index rebuild", JSON.stringify({ scanned: all.length, indexed }));
  return { scanned: all.length, indexed };
}
