// Geocoding for IDX map pins. MLS Grid's MRED feed leaves Latitude/Longitude
// null on these records, so the public map has nothing to pin until the
// street addresses are geocoded here. Uses the US Census Bureau's free
// geocoder (no API key, official address data).
//
// Results live in a side key (idx:geo:<ListingKey>) rather than on the MLS
// record itself, so a feed re-sync that still sends null coordinates can
// never wipe them. The public read path (readDisplayable) fills a record's
// lat/lng from the side key whenever the record's own are missing.

export const geoKey = (k) => `idx:geo:${k}`;
// A listing the geocoder cannot match is not retried for a month — new
// construction and address fixes land eventually, just not hourly.
export const GEO_MISS_TTL_MS = 30 * 24 * 3600 * 1000;

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };

async function mgetAll(redis, keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 500) out.push(...(await redis.mget(keys.slice(i, i + 500))));
  return out;
}

// MRED's UnparsedAddress already carries city/state/ZIP; use it as-is then.
// Otherwise compose street + city + state + ZIP from the record's fields.
export function buildAddress(c) {
  if (!c) return null;
  const street = String(c.address || "").trim();
  if (!street) return null;
  const zip = String(c.zip || "").trim();
  if (zip && street.includes(zip)) return street;
  const city = String(c.city || "").trim();
  const st = `${String(c.state || "").trim()} ${zip}`.trim();
  return [street, city, st].filter(Boolean).join(", ");
}

// Continental-US sanity box: a wild geocoder answer is worse than no pin.
export function plausibleCoords(lat, lng) {
  return lat !== null && lng !== null && lat >= 24 && lat <= 50 && lng >= -125 && lng <= -66;
}

// One address against the Census geocoder. Returns {lat, lng} on a match,
// null on a parsed no-match, and throws on transport/HTTP failure so the
// caller can tell "no such address" apart from "geocoder is down".
export async function censusGeocode(address, { fetchImpl = fetch } = {}) {
  const url = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=" + encodeURIComponent(address)
    + "&benchmark=Public_AR_Current&vintage=Current_Current&format=json";
  const r = await fetchImpl(url, { headers: { "User-Agent": "CloseAssist IDX geocoder (msozarealestate@gmail.com)" } });
  if (!r || !r.ok) throw new Error(`census_geocoder_http_${r ? r.status : "no_response"}`);
  const j = await r.json();
  const m = j && j.result && Array.isArray(j.result.addressMatches) ? j.result.addressMatches[0] : null;
  if (!m || !m.coordinates) return null;
  const lat = num(m.coordinates.y), lng = num(m.coordinates.x);
  return plausibleCoords(lat, lng) ? { lat, lng } : null;
}

// Which of these records still need a geocode attempt: no feed coordinates,
// no stored geocode, no fresh miss marker, address display allowed, and a
// street address to look up. `waiting` counts every record still in need,
// including any beyond `limit`.
export async function pickGeocodeCandidates(redis, recs, { nowMs = Date.now(), limit = 40, missTtlMs = GEO_MISS_TTL_MS } = {}) {
  const need = (recs || []).filter((x) => x && x.c && num(x.c.lat) === null && num(x.c.lng) === null
    && x.c.addressDisplay !== false && buildAddress(x.c));
  if (!need.length) return { candidates: [], waiting: 0 };
  const stored = await mgetAll(redis, need.map((x) => geoKey(x.key)));
  const candidates = [];
  let waiting = 0;
  need.forEach((x, i) => {
    const g = parse(stored[i]);
    if (g && num(g.lat) !== null && num(g.lng) !== null) return; // already geocoded
    if (g && g.miss && nowMs - (Number(g.at) || 0) < missTtlMs) return; // recent miss
    waiting++;
    if (candidates.length < limit) candidates.push({ key: x.key, address: buildAddress(x.c) });
  });
  return { candidates, waiting };
}

// Geocode one bounded batch. Hits and misses are both recorded (a miss gets
// the TTL marker); transport errors are counted but NOT marked, so the next
// run retries them.
export async function geocodeBatch({ redis, recs, fetchImpl = fetch, nowMs = Date.now(), limit = 40, concurrency = 4 } = {}) {
  const { candidates, waiting } = await pickGeocodeCandidates(redis, recs, { nowMs, limit });
  let hits = 0, misses = 0, errors = 0, idx = 0;
  async function worker() {
    while (idx < candidates.length) {
      const cand = candidates[idx++];
      try {
        const hit = await censusGeocode(cand.address, { fetchImpl });
        if (hit) { await redis.set(geoKey(cand.key), JSON.stringify({ lat: hit.lat, lng: hit.lng, at: nowMs })); hits++; }
        else { await redis.set(geoKey(cand.key), JSON.stringify({ miss: true, at: nowMs })); misses++; }
      } catch { errors++; }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, candidates.length)) }, () => worker()));
  return { tried: candidates.length, hits, misses, errors, remaining: Math.max(0, waiting - candidates.length) };
}
