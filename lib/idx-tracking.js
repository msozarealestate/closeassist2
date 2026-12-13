// Home-search & buyer activity tracking for the public IDX pages (/homes),
// surfaced in the CRM ("Site Activity" + per-contact "Home Search Activity").
//
// Proxy-safe by design: withsoza.com proxies /homes and /api/idx and strips
// cookie/set-cookie headers, so identity is an anonymous visitorId the
// client keeps in localStorage and sends in JSON payloads — never a cookie.
// The raw visitorId is never stored; only its SHA-256 hash keys the data.
// Raw IPs are never stored either (the rate limiter hashes them too).
//
// Storage (same Upstash Redis as the CRM; every key is bounded + TTL'd):
//   idx:trk:feed:<slug>                  capped list of recent events (newest first)
//   idx:trk:day:<slug>:<yyyymmdd>:<type> per-day event counter (accurate totals)
//   idx:trk:v:<slug>:<visitorHash>       capped list of one visitor's events
//   idx:trk:link:<slug>:<visitorHash>    visitor -> CRM contact id
//   idx:trk:cv:<slug>:<contactId>        set of visitor hashes linked to a contact
//   idx:trk:rl:<hash>:<window>           track-endpoint rate counter
// Portal linking through the proxy: the client-portal session cookie is
// stripped by withsoza.com, so a signed-in client also gets a purpose-scoped
// LINK token (HMAC-signed with APP_SECRET, bound to one agent slug + contact,
// 90-day expiry) that the page keeps in localStorage and sends in payloads.
// It can ONLY attribute activity to that contact — it is never accepted as
// portal authentication, so a stolen token can at worst misattribute
// searches/views, never open the client's saved homes/notes. Issued on
// portal sign-in (URL fragment), in alert-email links (fragment), and
// refreshed in authenticated portal responses. Never stored server-side.
// Everything fails safe: no Redis (or a Redis error) is a silent no-op /
// empty summary, so tracking can never break search or lead forms.
import crypto from "node:crypto";

export const TRACK_TTL = 90 * 86400;          // 90 days, refreshed on write
export const FEED_CAP = 2000;                 // recent events kept per agent page
export const VISITOR_CAP = 200;               // events kept per visitor
export const MAX_VISITORS_PER_CONTACT = 20;
export const TRACK_RATE_PER_10_MIN = 240;     // per visitor+IP hash
export const LINK_TOKEN_TTL_MS = 90 * 86400000; // matches tracking retention

const feedKey = (slug) => `idx:trk:feed:${slug}`;
const dayKey = (slug, ymd, type) => `idx:trk:day:${slug}:${ymd}:${type}`;
const visitorKey = (slug, vh) => `idx:trk:v:${slug}:${vh}`;
const linkKey = (slug, vh) => `idx:trk:link:${slug}:${vh}`;
const contactVisitorsKey = (slug, contactId) => `idx:trk:cv:${slug}:${contactId}`;

const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
const int = (v, lo, hi) => { const n = num(v, lo, hi); return n == null ? null : Math.trunc(n); };
export const validSlug = (s) => /^[a-z0-9-]{2,60}$/.test(String(s || ""));
export const validVisitorId = (v) => /^[A-Za-z0-9_-]{16,80}$/.test(String(v || ""));
export const validContactId = (v) => /^[A-Za-z0-9_-]{6,40}$/.test(String(v || ""));
export const visitorHash = (visitorId) => crypto.createHash("sha256").update("closeassist-idx-visitor-v1:" + String(visitorId)).digest("hex").slice(0, 32);

const BOT_UA = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|headless|lighthouse|pingdom|uptimerobot|scrapy|semrush|ahrefs|mj12|dotbot|petalbot|bytespider|gptbot|claudebot|ccbot|applebot|yandex|baidu|duckduck|preview|monitor|curl|wget|python-requests|go-http|axios|node-fetch|okhttp|java\/|libwww|phantom|puppeteer|playwright|selenium/i;
export function isBotUserAgent(ua) {
  const s = String(ua || "").trim();
  if (!s) return true; // real browsers (incl. sendBeacon) always send a UA
  return BOT_UA.test(s);
}

function cleanHost(v) {
  const s = str(v, 120).toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
  return /^[a-z0-9.-]{1,100}$/.test(s) && s.includes(".") ? s : "";
}

// Validate + normalize one client event. Returns null for anything unusable.
// Listing fields are re-derived server-side in api/idx.js from the displayable
// replica, so a client can never inject a fake/expired listing here.
export function cleanTrackEvent(body = {}) {
  const type = body.event === "search" || body.event === "listing_view" ? body.event : null;
  if (!type || !validVisitorId(body.visitorId)) return null;
  const base = { type, utmSource: str(body.utmSource, 60), referrerHost: cleanHost(body.referrerHost) };
  if (type === "search") {
    return {
      ...base,
      where: str(body.where ?? body.query, 80),
      minPrice: int(body.minPrice ?? body.min, 0, 100_000_000),
      maxPrice: int(body.maxPrice ?? body.max, 0, 100_000_000),
      beds: num(body.beds, 0, 20),
      baths: num(body.baths, 0, 20),
      homeType: str(body.homeType ?? body.type, 40),
      resultCount: int(body.resultCount, 0, 100_000),
    };
  }
  const listingId = str(body.listingId ?? body.listing, 30).toUpperCase();
  if (!/^[A-Z0-9-]{1,30}$/.test(listingId)) return null;
  return {
    ...base,
    listingId,
    address: str(body.address, 160),
    city: str(body.city, 60),
    price: int(body.price, 0, 100_000_000),
    office: str(body.office, 120),
  };
}

const ymd = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");

// Lightweight per-visitor+IP budget for the public track endpoint. The IP is
// hashed into the key, never stored raw. Fails open (tracking is best-effort).
export async function trackRateLimited(redis, { ip, visitorId, nowMs = Date.now() } = {}) {
  if (!redis) return false;
  try {
    const h = crypto.createHash("sha256").update("closeassist-idx-track-rl-v1:" + String(ip || "") + ":" + String(visitorId || "")).digest("hex").slice(0, 24);
    const k = `idx:trk:rl:${h}:${Math.floor(nowMs / 600000)}`;
    const n = await redis.incrBy(k, 1);
    if (n === 1) await redis.expire(k, 1200);
    return n > TRACK_RATE_PER_10_MIN;
  } catch { return false; }
}

// Record one event. Never throws. -> { recorded, reason? }
export async function recordTrackEvent(redis, { agentSlug, body, userAgent, nowMs = Date.now() } = {}) {
  if (!redis || !validSlug(agentSlug)) return { recorded: false, reason: "unconfigured" };
  if (isBotUserAgent(userAgent)) return { recorded: false, reason: "bot" };
  const ev = cleanTrackEvent(body);
  if (!ev) return { recorded: false, reason: "invalid" };
  try {
    const vh = visitorHash(body.visitorId);
    const contactId = (await redis.get(linkKey(agentSlug, vh))) || null;
    const rec = { ts: nowMs, vh, ...(contactId ? { contactId } : {}), ...ev };
    const json = JSON.stringify(rec);
    await redis.lpush(feedKey(agentSlug), json);
    await redis.ltrim(feedKey(agentSlug), 0, FEED_CAP - 1);
    await redis.expire(feedKey(agentSlug), TRACK_TTL);
    await redis.lpush(visitorKey(agentSlug, vh), json);
    await redis.ltrim(visitorKey(agentSlug, vh), 0, VISITOR_CAP - 1);
    await redis.expire(visitorKey(agentSlug, vh), TRACK_TTL);
    const dk = dayKey(agentSlug, ymd(nowMs), ev.type);
    const n = await redis.incrBy(dk, 1);
    if (n === 1) await redis.expire(dk, TRACK_TTL + 5 * 86400);
    return { recorded: true };
  } catch { return { recorded: false, reason: "storage" }; }
}

// Link a visitor to a CRM contact. Past events attach retroactively because
// getContactActivity reads the visitor's retained event list. Never throws.
export async function linkVisitorToContact(redis, { agentSlug, visitorId, contactId, nowMs = Date.now() } = {}) {
  if (!redis || !validSlug(agentSlug) || !validVisitorId(visitorId) || !validContactId(contactId)) return { linked: false };
  try {
    const vh = visitorHash(visitorId);
    const prev = await redis.get(linkKey(agentSlug, vh));
    if (prev && prev !== contactId) await redis.srem(contactVisitorsKey(agentSlug, prev), vh);
    await redis.set(linkKey(agentSlug, vh), contactId, TRACK_TTL);
    const mine = await redis.smembers(contactVisitorsKey(agentSlug, contactId));
    if (mine.includes(vh) || mine.length < MAX_VISITORS_PER_CONTACT) {
      await redis.sadd(contactVisitorsKey(agentSlug, contactId), vh);
      await redis.expire(contactVisitorsKey(agentSlug, contactId), TRACK_TTL);
    }
    return { linked: true };
  } catch { return { linked: false }; }
}

// ---- link tokens (proxy-safe portal identity, linking ONLY) -----------------
// lt1.<agentSlug>.<contactId>.<expiryBase36>.<hmac32>
const linkSig = (secret, slug, contactId, exp36) =>
  crypto.createHmac("sha256", String(secret)).update(`idx-link-v1:${slug}:${contactId}:${exp36}`).digest("base64url").slice(0, 32);

export function issueLinkToken(secret, { agentSlug, contactId, nowMs = Date.now(), ttlMs = LINK_TOKEN_TTL_MS } = {}) {
  if (!secret || !validSlug(agentSlug) || !validContactId(contactId)) return "";
  const exp36 = Math.floor((nowMs + ttlMs) / 1000).toString(36);
  return `lt1.${agentSlug}.${contactId}.${exp36}.${linkSig(secret, agentSlug, contactId, exp36)}`;
}

// -> contactId or null. Wrong agent, expired, forged, or missing secret: null.
export function verifyLinkToken(secret, token, { agentSlug, nowMs = Date.now() } = {}) {
  const m = /^lt1\.([a-z0-9-]{2,60})\.([A-Za-z0-9_-]{6,40})\.([a-z0-9]{1,12})\.([A-Za-z0-9_-]{32})$/.exec(String(token || ""));
  if (!m || !secret || m[1] !== agentSlug) return null;
  const expSec = parseInt(m[3], 36);
  if (!Number.isFinite(expSec) || expSec * 1000 <= nowMs) return null;
  const want = Buffer.from(linkSig(secret, m[1], m[2], m[3]));
  const got = Buffer.from(m[4]);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? m[2] : null;
}

// Verify a client-supplied link token and attach this visitor to its contact.
// Never throws; grants nothing beyond activity attribution.
export async function linkVisitorByToken(redis, { secret, agentSlug, visitorId, linkToken, nowMs = Date.now() } = {}) {
  const contactId = verifyLinkToken(secret, linkToken, { agentSlug, nowMs });
  if (!contactId) return { linked: false };
  return linkVisitorToContact(redis, { agentSlug, visitorId, contactId, nowMs });
}

const PRICE_BUCKETS = [
  [0, 200000, "Under $200k"], [200000, 300000, "$200k–$300k"], [300000, 400000, "$300k–$400k"],
  [400000, 500000, "$400k–$500k"], [500000, 750000, "$500k–$750k"], [750000, Infinity, "$750k+"],
];
function priceBucket(ev) {
  const p = ev.maxPrice ?? ev.minPrice;
  if (p == null) return null;
  const b = PRICE_BUCKETS.find(([lo, hi]) => p >= lo && p < hi);
  return b ? b[2] : null;
}
function topCounts(items, keyOf, limit = 8) {
  const m = new Map();
  for (const it of items) {
    const k = keyOf(it);
    if (!k) continue;
    const cur = m.get(k) || { key: k, count: 0, sample: it };
    cur.count++;
    m.set(k, cur);
  }
  return [...m.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

const emptySummary = (agentSlug, days) => ({
  agentSlug, days, searches: 0, listingViews: 0, visitors: 0,
  topSearches: [], topListings: [], priceRanges: [], sources: [], recent: [],
});

// Overall activity for one agent page over the last `days` days. Totals come
// from the per-day counters (accurate); breakdowns/recent come from the
// capped feed (a recent sample at very high volume). Recent entries resolve
// linked visitors to CRM names so named leads stand out from anonymous ones.
export async function getAgentActivitySummary(redis, agentSlug, opts = {}) {
  const days = Math.min(90, Math.max(1, Math.trunc(Number(opts.days) || 30)));
  const nowMs = opts.nowMs || Date.now();
  if (!redis || !validSlug(agentSlug)) return emptySummary(agentSlug, days);
  try {
    // One window for totals, feed, and breakdowns: the `days` UTC calendar
    // days ending today. `since` is UTC midnight of the oldest counted day,
    // and the day-counter keys derive from that same anchor — a rolling
    // `nowMs - days*86400000` cutoff would pull in part of the previous UTC
    // day in the feed/breakdowns while the day counters excluded it.
    const todayUtcStart = Math.floor(nowMs / 86400000) * 86400000;
    const since = todayUtcStart - (days - 1) * 86400000;
    const dayKeys = [];
    for (let i = 0; i < days; i++) {
      const d = ymd(since + i * 86400000);
      dayKeys.push(dayKey(agentSlug, d, "search"), dayKey(agentSlug, d, "listing_view"));
    }
    const counts = await redis.mget(dayKeys);
    let searches = 0, listingViews = 0;
    counts.forEach((c, i) => { if (i % 2 === 0) searches += Number(c) || 0; else listingViews += Number(c) || 0; });

    const feed = (await redis.lrange(feedKey(agentSlug), 0, FEED_CAP - 1)).map(parse).filter((e) => e && e.ts >= since);
    const searchEvs = feed.filter((e) => e.type === "search");
    const viewEvs = feed.filter((e) => e.type === "listing_view");

    const recentRaw = feed.slice(0, 50);
    // Resolve visitor -> contact (covers retroactive links) and contact names.
    const vhs = [...new Set(recentRaw.map((e) => e.vh).filter(Boolean))];
    const linked = vhs.length ? await redis.mget(vhs.map((vh) => linkKey(agentSlug, vh))) : [];
    const linkByVh = new Map(vhs.map((vh, i) => [vh, linked[i] || null]));
    const contactIds = [...new Set(recentRaw.map((e) => e.contactId || linkByVh.get(e.vh)).filter(Boolean))];
    const people = contactIds.length ? await redis.mget(contactIds.map((id) => `crm:p:${id}`)) : [];
    const nameById = new Map(contactIds.map((id, i) => {
      const p = parse(people[i]);
      const name = p ? ([p.first, p.last].filter(Boolean).join(" ").trim() || (p.emails || [])[0] || "") : "";
      return [id, name];
    }));

    return {
      agentSlug, days, searches, listingViews,
      visitors: new Set(feed.map((e) => e.vh).filter(Boolean)).size,
      topSearches: topCounts(searchEvs, (e) => (e.where ? e.where.toLowerCase() : "")).map(({ key, count }) => ({ where: key.replace(/\b\w/g, (c) => c.toUpperCase()), count })),
      topListings: topCounts(viewEvs, (e) => e.listingId, 10).map(({ sample, count }) => ({
        listingId: sample.listingId, address: sample.address, city: sample.city, price: sample.price, office: sample.office, views: count,
      })),
      priceRanges: topCounts(searchEvs, priceBucket, PRICE_BUCKETS.length).map(({ key, count }) => ({ range: key, count })),
      sources: topCounts(feed, (e) => e.utmSource || e.referrerHost).map(({ key, count }) => ({ source: key, count })),
      recent: recentRaw.map((e) => {
        const contactId = e.contactId || linkByVh.get(e.vh) || null;
        const { vh, ...rest } = e;
        return { ...rest, contactId, contactName: contactId ? (nameById.get(contactId) || "") : "" };
      }),
    };
  } catch { return emptySummary(agentSlug, days); }
}

// One contact's linked browsing: homes viewed (with view counts, newest
// first) + recent searches, merged across every visitor linked to them.
export async function getContactActivity(redis, agentSlug, contactId, opts = {}) {
  const empty = { agentSlug, contactId, listingsViewed: [], searches: [], totalViews: 0, totalSearches: 0, lastAt: null };
  if (!redis || !validSlug(agentSlug) || !validContactId(contactId)) return empty;
  try {
    const vhs = (await redis.smembers(contactVisitorsKey(agentSlug, contactId))).slice(0, MAX_VISITORS_PER_CONTACT);
    if (!vhs.length) return empty;
    const lists = await Promise.all(vhs.map((vh) => redis.lrange(visitorKey(agentSlug, vh), 0, VISITOR_CAP - 1)));
    const evs = lists.flat().map(parse).filter(Boolean).sort((a, b) => b.ts - a.ts);
    const views = evs.filter((e) => e.type === "listing_view");
    const searches = evs.filter((e) => e.type === "search");
    const byListing = new Map();
    for (const e of views) {
      const cur = byListing.get(e.listingId);
      if (cur) cur.views++;
      else byListing.set(e.listingId, { listingId: e.listingId, address: e.address, city: e.city, price: e.price, office: e.office, views: 1, lastAt: e.ts });
    }
    return {
      agentSlug, contactId,
      listingsViewed: [...byListing.values()].sort((a, b) => b.lastAt - a.lastAt).slice(0, 50),
      searches: searches.slice(0, 30).map(({ vh, contactId: _c, ...rest }) => rest),
      totalViews: views.length,
      totalSearches: searches.length,
      lastAt: evs.length ? evs[0].ts : null,
    };
  } catch { return empty; }
}
