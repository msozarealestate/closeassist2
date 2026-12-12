// Listing alerts for saved searches on the public IDX page (flag:
// IDX_ALERTS_ENABLED, off by default). Runs from its own cron
// (/api/idx-alerts) after the hourly MRED sync and reads ONLY our local
// replica, exactly like the public page: same isIdxDisplayable() records,
// same toCard() field whitelist, same matchesQuery() rules. No MLS Grid call,
// no AI anywhere (MLS Grid AI Use Addendum): every word in an alert is a fixed
// template filled with whitelisted fields.
//
// Redis:
//   idx:ss:<id>              saved search JSON (owned by one CRM person)
//   idx:ss:all               set of saved search ids
//   idx:ss:p:<personId>      set of that person's saved search ids
//   idx:prev:<ListingKey>    compact prior snapshot { p, s, o, c, g? }
//   idx:prev:index           JSON array of ListingKeys displayable last run
//   idx:q:<ssId>             pending events for the next digest (list)
//   idx:qi:<personId>        pending instant events (favorites only)
//   idx:sent:<pid>:<mls>:<kind>:<fp>  dedupe marker, 30-day TTL
//   idx:alerted:<personId>   MLS #s already emailed to this person (for "left")
//   idx:fav:<personId>       favorite MLS #s (written by the client portal)
//   idx:alerts:state / idx:alerts:lock
//
// MLS Grid IDX Rules / MRED rules applied in alerts:
//   - only IDX-eligible Active / Coming Soon records, whitelisted fields;
//     street hidden when InternetAddressDisplayYN is false;
//   - no price history: a price change reads "New price" + current price only;
//   - a listing that leaves IDX reads only "No longer listed on our site"
//     (no status, no close price, no expired/withdrawn detail);
//   - every listing shows its MLS # and listing office; every email carries the
//     "Based on information submitted to the MLS GRID as of …" disclaimer and
//     the "various participants" line.
import crypto from "node:crypto";
import { issueLinkToken } from "./idx-tracking.js";
import { isIdxDisplayable, toCard, parseQuery, matchesQuery, readDisplayable, syncInfo, isStale, notices, isOwnPhotoUrl } from "./idx-public.js";
import { IDX_AGENTS, idxAgent } from "./idx-agents.js";
import { signinToPerson } from "./crm-intake.js";
import { upsertPerson, savePersonRaw, logActivity, getPersonUnchecked } from "./crm-store.js";
import { CrmError, newId, normalizeTasks, fullName, normEmail } from "./crm-core.js";

export const FLAG = "IDX_ALERTS_ENABLED";
export const DEFAULT_BASE_URL = "https://withsoza.com";
export const DIGEST_MAX = 10;
export const SENT_TTL = 30 * 86400;
export const GONE_TTL = 90 * 86400;
export const ALERTED_TTL = 180 * 86400;
export const MAX_SEARCHES_PER_PERSON = 10;
export const QUEUE_CAP = 200;
export const QUIET_START = 21;   // 9 p.m. America/Chicago
export const QUIET_END = 8;      // 8 a.m.
export const RUN_BUDGET_MS = 50000;
export const MAX_EMAILS_PER_RUN = 300;
export const FREQUENCIES = ["daily", "weekly", "paused"];
export const KINDS = ["new", "back_on_market", "new_price", "status", "left"];
export const IDX_SOURCE = "Website IDX";

export const EMAIL_OPT_IN_TEXT = "Yes, email me new homes and updates that match this search. I can unsubscribe at any time with one click.";
export const SMS_CONSENT_TEXT = "Optional: text me about homes that match this search. Message and data rates may apply. Reply STOP to opt out. Consent is not a condition of any purchase.";

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || "").trim());
export const alertsEnabled = (env = {}) => truthy(env[FLAG]);
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

// ---- config ---------------------------------------------------------------
export function canonicalBase(env = {}) {
  const raw = String(env.IDX_CANONICAL_BASE_URL || "").trim().replace(/\/+$/, "");
  try { const u = new URL(raw); if (u.protocol === "https:") return u.origin; } catch { /* fall through */ }
  return DEFAULT_BASE_URL;
}

// ---- keys -----------------------------------------------------------------
export const ssKey = (id) => `idx:ss:${id}`;
export const SS_ALL = "idx:ss:all";
export const ssPersonKey = (pid) => `idx:ss:p:${pid}`;
export const prevKey = (k) => `idx:prev:${k}`;
export const PREV_INDEX = "idx:prev:index";
export const queueKey = (ssId) => `idx:q:${ssId}`;
export const instantKey = (pid) => `idx:qi:${pid}`;
export const sentKey = (pid, mls, kind, fp) => `idx:sent:${pid}:${mls}:${kind}:${fp}`;
export const alertedKey = (pid) => `idx:alerted:${pid}`;
export const favKey = (pid) => `idx:fav:${pid}`;
export const STATE_KEY = "idx:alerts:state";
export const LOCK_KEY = "idx:alerts:lock";

// ---- filters --------------------------------------------------------------
// Same filters as the public search (minus sort / page).
export function cleanFilters(q = {}) {
  const f = parseQuery(q || {});
  return { where: f.where, min: f.min, max: f.max, beds: f.beds, baths: f.baths, type: f.type, status: f.status };
}
const kfmt = (n) => (n >= 1e6 ? `$${Math.round(n / 1e5) / 10}M` : `$${Math.round(n / 1000)}k`);
const titleCase = (s) => String(s || "").replace(/\b([a-z])/g, (m) => m.toUpperCase());
export function describeFilters(f = {}) {
  const parts = [];
  parts.push(f.where ? titleCase(f.where) : "All areas");
  if (f.min && f.max) parts.push(`${kfmt(f.min)}–${kfmt(f.max)}`);
  else if (f.min) parts.push(`${kfmt(f.min)}+`);
  else if (f.max) parts.push(`up to ${kfmt(f.max)}`);
  if (f.beds) parts.push(`${f.beds}+ bd`);
  if (f.baths) parts.push(`${f.baths}+ ba`);
  if (f.type) parts.push(f.type);
  if (f.status === "coming_soon") parts.push("Coming Soon");
  else if (f.status === "active") parts.push("Active");
  return parts.join(" · ");
}
export function searchUrl(base, slug, f = {}) {
  const p = new URLSearchParams();
  for (const k of ["where", "min", "max", "beds", "baths", "type"]) if (f[k]) p.set(k, String(f[k]));
  if (f.status && f.status !== "all") p.set("status", f.status);
  const s = p.toString();
  return `${base}/homes/${encodeURIComponent(slug)}${s ? "?" + s : ""}`;
}
export const listingUrl = (base, slug, id) => `${base}/homes/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`;

// ---- unsubscribe tokens (one per person: stops ALL listing alert email) ----
const hmac = (secret, msg) => crypto.createHmac("sha256", String(secret)).update(msg).digest("base64url").slice(0, 32);
export function unsubToken(secret, personId) {
  if (!secret) throw new Error("APP_SECRET missing");
  return `${personId}.${hmac(secret, "idx-unsub-v1:" + personId)}`;
}
export function verifyUnsub(secret, token) {
  const m = /^([A-Za-z0-9_-]{6,30})\.([A-Za-z0-9_-]{32})$/.exec(String(token || ""));
  if (!m || !secret) return null;
  const want = hmac(secret, "idx-unsub-v1:" + m[1]);
  const a = Buffer.from(want), b = Buffer.from(m[2]);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? m[1] : null;
}
export const unsubUrl = (base, token) => `${base}/api/idx?unsub=${encodeURIComponent(token)}`;

// ---- saved searches --------------------------------------------------------
export function normalizeSearch(input = {}, prev = null) {
  const s = prev ? { ...prev } : { id: newId(8), createdAt: null };
  if (input.filters !== undefined || !prev) s.filters = cleanFilters(input.filters || {});
  if (input.name !== undefined || !prev) s.name = str(input.name, 80) || describeFilters(s.filters);
  if (input.frequency !== undefined || !prev) s.frequency = FREQUENCIES.includes(input.frequency) ? input.frequency : (prev ? prev.frequency : "daily");
  const ch = input.channels || {};
  if (input.channels !== undefined || !prev) s.channels = { email: ch.email !== false, sms: false };   // SMS stored as consent only; not sent yet
  if (input.agent !== undefined || !prev) s.agent = idxAgent(input.agent) ? String(input.agent).toLowerCase() : Object.keys(IDX_AGENTS)[0];
  return s;
}

export async function getSearch(redis, id) { return /^[A-Za-z0-9_-]{6,20}$/.test(String(id || "")) ? parse(await redis.get(ssKey(id))) : null; }
export async function listSearchesFor(redis, personId) {
  const ids = await redis.smembers(ssPersonKey(personId));
  if (!ids.length) return [];
  return (await redis.mget(ids.map(ssKey))).map(parse).filter(Boolean).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}
export async function listAllSearches(redis) {
  const ids = await redis.smembers(SS_ALL);
  const out = [];
  for (let i = 0; i < ids.length; i += 300) out.push(...(await redis.mget(ids.slice(i, i + 300).map(ssKey))).map(parse));
  return out.filter(Boolean);
}
export async function saveSearch(redis, { personId, input, by, nowMs, prev = null }) {
  if (!prev) {
    const mine = await listSearchesFor(redis, personId);
    if (mine.length >= MAX_SEARCHES_PER_PERSON) throw new CrmError(`Up to ${MAX_SEARCHES_PER_PERSON} saved searches per person.`, "too_many_searches");
  }
  const s = normalizeSearch(input, prev);
  if (!prev) Object.assign(s, { personId, createdAt: nowMs, createdBy: by || "" });
  s.updatedAt = nowMs;
  await redis.set(ssKey(s.id), JSON.stringify(s));
  await redis.sadd(SS_ALL, s.id);
  await redis.sadd(ssPersonKey(personId), s.id);
  return s;
}
export async function deleteSearch(redis, s) {
  await redis.del(ssKey(s.id));
  await redis.del(queueKey(s.id));
  await redis.srem(SS_ALL, s.id);
  await redis.srem(ssPersonKey(s.personId), s.id);
  return { ok: true };
}
// Same filters as an existing search of this person -> that search.
export async function findSameSearch(redis, personId, filters) {
  const f = JSON.stringify(cleanFilters(filters));
  return (await listSearchesFor(redis, personId)).find((s) => JSON.stringify(s.filters) === f) || null;
}

// ---- consent ---------------------------------------------------------------
// -> { ok, reason } reason: no_email | not_opted_in | unsubscribed | no_contact_consent
export function emailStatus(p) {
  if (!p) return { ok: false, reason: "no_person" };
  const email = (p.emails || [])[0];
  if (!email) return { ok: false, reason: "no_email" };
  const a = p.idxAlerts || {};
  if (!a.emailOptIn || !a.emailOptIn.at) return { ok: false, reason: "not_opted_in" };
  if (a.unsubscribedAt && a.unsubscribedAt >= a.emailOptIn.at) return { ok: false, reason: "unsubscribed" };
  if ((p.tags || []).includes("No contact consent")) return { ok: false, reason: "no_contact_consent" };
  return { ok: true, email };
}
export const STATUS_TEXT = {
  ok: "Opted in to email alerts",
  no_email: "No email address on file",
  not_opted_in: "Waiting for the client to opt in (they can opt in from the search page)",
  unsubscribed: "Client unsubscribed from alert emails",
  no_contact_consent: "Blocked: this contact is tagged “No contact consent”",
  no_person: "Contact not found",
};

// ---- snapshots + events (pure) --------------------------------------------
export function snapOf(c) {
  const card = toCard(c);
  return { p: card.price ?? null, s: card.status, o: card.office, c: card.city || "" };
}
// prev: Map key -> snapshot | null (null = never seen); current: [{ key, c }]
// prevIndex: Set of keys displayable last run.
// -> { events: [{ kind, key, id, fp, snap }], writes: [[key, snap]], gone: [[key, snap]] }
export function computeEvents({ prevIndex, prevSnaps, current, day }) {
  const events = [], writes = [], seen = new Set();
  for (const x of current) {
    const key = x.key, id = x.c.listingId, now = snapOf(x.c), was = prevSnaps.get(key) || null;
    seen.add(key);
    let changed = true;
    if (!was) events.push({ kind: "new", key, id, fp: "1" });
    else if (was.g || !prevIndex.has(key)) events.push({ kind: "back_on_market", key, id, fp: day });
    else {
      if (was.p !== now.p && now.p != null) events.push({ kind: "new_price", key, id, fp: String(now.p) });
      if (was.s !== now.s) events.push({ kind: "status", key, id, fp: now.s });
      changed = was.p !== now.p || was.s !== now.s || was.o !== now.o || was.c !== now.c;
    }
    if (changed) writes.push([key, now]);
  }
  const gone = [];
  for (const key of prevIndex) {
    if (seen.has(key)) continue;
    const was = prevSnaps.get(key);
    if (!was || was.g) continue;
    gone.push([key, { ...was, g: 1 }]);
    events.push({ kind: "left", key, id: was.id || null, fp: "1", snap: was });
  }
  return { events, writes, gone };
}

// ---- time ------------------------------------------------------------------
function chicagoParts(ms) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  const g = (t) => (parts.find((p) => p.type === t) || {}).value;
  return { hour: Number(g("hour")) % 24, weekday: g("weekday"), day: `${g("year")}-${g("month")}-${g("day")}` };
}
export const chicagoHour = (ms) => chicagoParts(ms).hour;
export function isQuiet(ms) { const h = chicagoHour(ms); return h >= QUIET_START || h < QUIET_END; }
export function digestDue(ss, ms) {
  if (!ss || ss.frequency === "paused") return false;
  if (isQuiet(ms)) return false;
  const t = chicagoParts(ms);
  if (ss.lastDigestDay === t.day) return false;
  if (ss.frequency === "weekly") {
    if (t.weekday !== "Mon") return false;
  }
  return true;
}

// ---- rendering (fixed templates; no AI) -------------------------------------
export const KIND_LABEL = { new: "New match", back_on_market: "Back on the market", new_price: "New price", status: "Status update", left: "No longer listed on our site" };
const money = (n) => (n == null ? "Price not listed" : "$" + Number(n).toLocaleString("en-US"));
const statusLabel = (s) => (s === "coming_soon" ? "Coming Soon" : "Active");
const fmtBath = (b) => String(Math.round(b * 2) / 2);
function factsLine(c) { return [c.beds != null ? `${c.beds} bd` : "", c.baths != null ? `${fmtBath(c.baths)} ba` : "", c.sqft ? `${Number(c.sqft).toLocaleString("en-US")} sq ft` : ""].filter(Boolean).join(" · "); }
function whereLine(c) { return c.addressHidden ? `${c.city}${c.city ? ", " : ""}${c.state || "IL"} (address not shown at the seller's request)` : [c.street, c.city, [c.state, c.zip].filter(Boolean).join(" ")].filter(Boolean).join(", "); }
function headline(item) {
  const c = item.card;
  if (item.kind === "new_price") return `New price: ${money(c.price)}`;
  if (item.kind === "status") return `Now ${statusLabel(c.status)} · ${money(c.price)}`;
  if (item.kind === "back_on_market") return `Back on the market · ${money(c.price)}`;
  return `${statusLabel(c.status)} · ${money(c.price)}`;
}

// items: [{ kind, card } | { kind: "left", id, city, office }]
// Why the person gets alert email (p.idxAlerts.emailOptIn.source).
export function whyText(why, host) {
  return why === "portal" ? `You're getting this because you signed in to your saved homes page on ${host}.` : `You're getting this because you asked for email updates for a home search on ${host}.`;
}
export const emailWhyOf = (p) => ((p && p.idxAlerts && p.idxAlerts.emailOptIn && p.idxAlerts.emailOptIn.source === "portal") ? "portal" : "signup");

export function renderAlertEmail({ agent, person, ss, items, more = 0, notice, base, unsub, kind = "digest", emailWhy = "signup", linkToken = "" }) {
  // Personalized links carry a linking-only token in the fragment so the
  // visit attaches to this contact even through the withsoza.com proxy.
  const withLt = (u) => (linkToken ? `${u}#ca-lt=${linkToken}` : u);
  const first = (person && person.first) || "";
  const n = items.filter((i) => i.kind !== "left").length;
  const title = kind === "instant"
    ? `Update on a home you saved${items[0] && items[0].card ? `: ${items[0].card.addressHidden ? items[0].card.city : items[0].card.street}` : ""}`
    : `${n ? `${n} home${n === 1 ? "" : "s"}` : "Updates"} for your search: ${ss ? ss.name : ""}`;
  const subject = str(title, 140);
  const ssUrl = withLt(ss ? searchUrl(base, agent.slug, ss.filters) : `${base}/homes/${encodeURIComponent(agent.slug)}`);
  const host = base.replace(/^https:\/\//, "");
  const rows = items.map((it) => {
    if (it.kind === "left") {
      return `<tr><td style="padding:12px 0;border-top:1px solid #e4dfd5;font:14px/1.45 Arial,sans-serif;color:#1d2b2a">`
        + `<div style="font-weight:700">No longer listed on our site</div>`
        + `<div>MLS #${esc(it.id)}${it.city ? ` · ${esc(it.city)}` : ""}</div>`
        + `<div style="color:#3b4a48;font-size:13px">Listed by ${esc(it.office)}</div></td></tr>`;
    }
    const c = it.card, url = withLt(listingUrl(base, agent.slug, c.id));
    const img = c.photo && isOwnPhotoUrl(c.photo) ? `<a href="${esc(url)}"><img src="${esc(c.photo)}" width="560" alt="${esc(c.addressHidden ? c.city : c.street)}" style="display:block;width:100%;max-width:560px;height:auto;border-radius:10px;border:0"></a>` : "";
    return `<tr><td style="padding:14px 0;border-top:1px solid #e4dfd5;font:14px/1.45 Arial,sans-serif;color:#1d2b2a">`
      + `<div style="font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#c8553d">${esc(KIND_LABEL[it.kind] || "Update")}</div>`
      + img
      + `<div style="font-size:19px;font-weight:700;margin-top:6px">${esc(headline(it))}</div>`
      + `<div style="font-weight:600">${esc(whereLine(c))}</div>`
      + (factsLine(c) ? `<div style="color:#3b4a48">${esc(factsLine(c))}</div>` : "")
      + `<div style="color:#3b4a48;font-size:13px;margin-top:4px">MLS #${esc(c.id)} · Listed by ${esc(c.office)}</div>`
      + `<div style="margin-top:8px"><a href="${esc(url)}" style="display:inline-block;background:#1d2b2a;color:#ffffff;text-decoration:none;font-weight:700;border-radius:8px;padding:9px 14px">See this home</a></div>`
      + `</td></tr>`;
  }).join("");
  const contact = [agent.phone, agent.email].filter(Boolean).join(" · ");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>`
    + `<body style="margin:0;background:#f7f5f0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f5f0"><tr><td align="center" style="padding:18px 10px">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e4dfd5;border-radius:14px"><tr><td style="padding:18px 20px">`
    + `<div style="font:800 20px/1.2 Arial,sans-serif;color:#1d2b2a">${esc(agent.brokerage)}</div>`
    + `<div style="font:14px Arial,sans-serif;color:#3b4a48">${esc(agent.name)}</div>`
    + `<p style="font:15px/1.5 Arial,sans-serif;color:#1d2b2a;margin:14px 0 4px">${first ? `Hi ${esc(first)},` : "Hi,"}</p>`
    + `<p style="font:15px/1.5 Arial,sans-serif;color:#1d2b2a;margin:0 0 6px">${kind === "instant" ? "There's an update on a home you saved." : `Here ${n === 1 ? "is" : "are"} the latest update${items.length === 1 ? "" : "s"} for <b>${esc(ss ? ss.name : "")}</b>.`}</p>`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>`
    + (more > 0 ? `<p style="font:14px Arial,sans-serif;margin:10px 0"><a href="${esc(ssUrl)}" style="color:#c8553d;font-weight:700">See ${more} more on the site</a></p>` : "")
    + `<p style="font:14px Arial,sans-serif;margin:14px 0 0"><a href="${esc(ssUrl)}" style="color:#1d2b2a;font-weight:700">View this search</a></p>`
    + `<p style="font:14px/1.5 Arial,sans-serif;color:#1d2b2a;margin:14px 0 0">Questions? Just reply, or reach ${esc(agent.name)}${contact ? ` at ${esc(contact)}` : ""}.</p>`
    + `<div style="border-top:2px solid #e4dfd5;margin-top:18px;padding-top:12px;font:12px/1.5 Arial,sans-serif;color:#3b4a48">`
    + `<p style="margin:0 0 6px"><b>${esc(notice.source)}</b></p>`
    + `<p style="margin:0 0 6px">${esc(notice.basedOn)}</p>`
    + `<p style="margin:0 0 6px">${esc(notice.variousParticipants)}</p>`
    + `<p style="margin:0 0 6px">${esc(notice.personalUse)}</p>`
    + `<p style="margin:0 0 6px">${esc(agent.name)}, ${esc(agent.brokerage)}${agent.postalAddress ? `, ${esc(agent.postalAddress)}` : ""}. Equal Housing Opportunity.</p>`
    + `<p style="margin:0">${esc(whyText(emailWhy, host))} <a href="${esc(unsub)}" style="color:#3b4a48;font-weight:700">Unsubscribe with one click</a>.</p>`
    + `</div></td></tr></table></td></tr></table></body></html>`;
  const text = [
    first ? `Hi ${first},` : "Hi,",
    "",
    kind === "instant" ? "There's an update on a home you saved." : `Latest updates for ${ss ? ss.name : ""}:`,
    "",
    ...items.map((it) => it.kind === "left"
      ? `No longer listed on our site — MLS #${it.id}${it.city ? `, ${it.city}` : ""}. Listed by ${it.office}.`
      : `${KIND_LABEL[it.kind]}: ${headline(it)}\n${whereLine(it.card)}${factsLine(it.card) ? "\n" + factsLine(it.card) : ""}\nMLS #${it.card.id} · Listed by ${it.card.office}\n${withLt(listingUrl(base, agent.slug, it.card.id))}\n`),
    more > 0 ? `See ${more} more: ${ssUrl}` : "",
    `View this search: ${ssUrl}`,
    "",
    notice.source, notice.basedOn, notice.variousParticipants, notice.personalUse,
    `${agent.name}, ${agent.brokerage}${agent.postalAddress ? `, ${agent.postalAddress}` : ""}. Equal Housing Opportunity.`,
    `${whyText(emailWhy, host)} Unsubscribe with one click: ${unsub}`,
  ].filter((x) => x !== "").join("\n");
  return { subject, html, text, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } };
}

// ---- public "Email me new matches" signup ---------------------------------
// Creates or merges a CRM person (same dedupe as the other public forms),
// records an explicit email opt-in, stores (but doesn't use) SMS consent, and
// saves the search. -> { person, search, created }
export async function recordSearchSignup(redis, { agent, body, nowMs, today }) {
  const email = normEmail(body.email);
  if (!email) throw new CrmError("Please add your email so we can send you new matches.", "no_email");
  if (!(body.emailOptIn === true || body.emailOptIn === "on" || body.emailOptIn === "true")) throw new CrmError("Please check the box so we can email you.", "no_opt_in");
  const sms = body.smsConsent === true || body.smsConsent === "on" || body.smsConsent === "true";
  const name = str(body.name, 120) || email.split("@")[0];
  const s = signinToPerson({ name, email, phone: body.phone, consent: false, lang: body.lang }, { consentText: "" });
  // Explicit email opt-in, so not "No contact consent"; the tag tells the agent what they agreed to.
  const tags = s.input.tags.filter((t) => t !== "Open House" && t !== "No contact consent").concat([IDX_SOURCE, "Saved search", sms ? "Text alerts consent" : "Email alerts only"]);
  const input = { ...s.input, tags };
  const filters = cleanFilters(body.filters || {});
  const activity = `${IDX_SOURCE} — saved a search: ${describeFilters(filters)}.`;
  let r;
  try {
    r = await upsertPerson(redis, { account: agent.account, input, by: "website-idx", source: IDX_SOURCE, nowMs, activity });
  } catch (e) {
    if (e instanceof CrmError && e.code === "duplicate_other_agent") r = await upsertPerson(redis, { account: "owner", input, by: "website-idx", source: IDX_SOURCE, nowMs, activity });
    else throw e;
  }
  const p = r.person;
  const prevA = p.idxAlerts || {};
  p.idxAlerts = {
    ...prevA,
    emailOptIn: { at: nowMs, text: EMAIL_OPT_IN_TEXT, source: "website", email },
    unsubscribedAt: null,
    smsConsent: sms ? { at: nowMs, text: SMS_CONSENT_TEXT, phone: s.input.phones[0] || "" } : (prevA.smsConsent || null),
  };
  const same = await findSameSearch(redis, p.id, filters);
  const search = same
    ? await saveSearch(redis, { personId: p.id, input: { frequency: same.frequency === "paused" ? "daily" : same.frequency }, by: "website-idx", nowMs, prev: same })
    : await saveSearch(redis, { personId: p.id, input: { filters, agent: agent.slug, frequency: "daily", name: body.searchName }, by: "website-idx", nowMs });
  p.tasks = normalizeTasks([...(p.tasks || []), { type: "email", title: `Welcome ${fullName(p)} — saved a search on your site: ${search.name}`.slice(0, 160), due: today }]);
  p.updatedAt = nowMs;
  await savePersonRaw(redis, p);
  await logActivity(redis, p.id, { ts: nowMs, type: "intake", by: "website-idx", text: [`Saved a search on the website: ${search.name}.`, "Opted in to listing alert emails.", sms ? "Also agreed to text alerts (stored; text alerts aren't sent yet)." : ""].filter(Boolean).join("\n"), meta: { searchId: search.id } });
  return { person: p, search, created: r.created };
}

export async function unsubscribePerson(redis, personId, { nowMs, via = "link" } = {}) {
  const p = await getPersonUnchecked(redis, personId);
  if (!p) return { ok: false };
  if (p.idxAlerts && p.idxAlerts.unsubscribedAt && (!p.idxAlerts.emailOptIn || p.idxAlerts.unsubscribedAt >= p.idxAlerts.emailOptIn.at)) return { ok: true, already: true, person: p };
  p.idxAlerts = { ...(p.idxAlerts || {}), unsubscribedAt: nowMs };
  p.updatedAt = nowMs;
  await savePersonRaw(redis, p);
  await logActivity(redis, p.id, { ts: nowMs, type: "alert", by: "idx-alerts", text: `Unsubscribed from listing alert emails (${via}).` });
  return { ok: true, person: p };
}

// ---- the cron run ----------------------------------------------------------
async function mgetAll(redis, keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 500) out.push(...(await redis.mget(keys.slice(i, i + 500))));
  return out;
}
async function msetAll(redis, pairs) {
  for (let i = 0; i < pairs.length; i += 200) {
    const chunk = pairs.slice(i, i + 200).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
    if (redis.mset) await redis.mset(chunk);
    else for (const [k, v] of chunk) await redis.set(k, v);
  }
}

// Step 1: diff the replica against the prior snapshots -> events.
export async function detectEvents(redis, recs, { nowMs }) {
  const day = chicagoParts(nowMs).day;
  const prevIndex = new Set(parse(await redis.get(PREV_INDEX)) || []);
  const keys = [...new Set([...recs.map((x) => x.key), ...prevIndex])];
  const raw = await mgetAll(redis, keys.map(prevKey));
  const prevSnaps = new Map();
  keys.forEach((k, i) => { const v = parse(raw[i]); if (v) prevSnaps.set(k, v); });
  const out = computeEvents({ prevIndex, prevSnaps, current: recs, day });
  // remember the MLS # on the snapshot so a "left" event can name it
  const idOf = new Map(recs.map((x) => [x.key, x.c.listingId]));
  await msetAll(redis, out.writes.map(([k, s]) => [prevKey(k), { ...s, id: idOf.get(k) }]));
  for (const [k, s] of out.gone) await redis.set(prevKey(k), JSON.stringify(s), GONE_TTL);
  await redis.set(PREV_INDEX, JSON.stringify(recs.map((x) => x.key)));
  return out.events;
}

function eventToItem(ev, cardById) {
  if (ev.kind === "left") return { kind: "left", id: ev.id, city: ev.city || "", office: ev.office || "" };
  const card = cardById.get(ev.id);
  return card ? { kind: ev.kind, card } : null;
}

// Main entry. deps: { redis, env, zips, nowMs, sender, agents?, budgetMs? }
export async function runAlerts({ redis, env = {}, zips = [], nowMs, sender, agents = IDX_AGENTS, budgetMs = RUN_BUDGET_MS, clock = () => Date.now() }) {
  const started = clock();
  const out = { events: 0, queued: 0, digests: 0, instant: 0, skipped: {}, mode: sender.mode, seeded: false, stale: false };
  const skip = (r) => { out.skipped[r] = (out.skipped[r] || 0) + 1; };
  const lock = await redis.get(LOCK_KEY);
  if (lock && nowMs - Number(lock) < 240000) return { ...out, locked: true };
  await redis.set(LOCK_KEY, String(nowMs), 300);
  try {
    const state = parse(await redis.get(STATE_KEY)) || {};
    const info = await syncInfo(redis);
    if (isStale(info.updatedAt, nowMs)) { out.stale = true; return out; }
    const recs = await readDisplayable(redis, zips);
    const cardById = new Map(recs.map((x) => [x.c.listingId, toCard(x.c, x.photos)]));
    const notice = notices({ agent: agents[Object.keys(agents)[0]], updatedAt: info.updatedAt, zips });
    const searches = (await listAllSearches(redis)).filter((s) => s.frequency !== "paused");
    const people = new Map();
    for (const pid of new Set(searches.map((s) => s.personId))) people.set(pid, await getPersonUnchecked(redis, pid));

    // 1) events (only when the sync produced new data since our last run)
    if (state.lastStamp !== info.updatedAt) {
      if (!state.seeded) {
        await detectEvents(redis, recs, { nowMs });   // first run: snapshot only, no flood of "new" alerts
        out.seeded = true;
        state.seeded = true;
      } else {
        const events = await detectEvents(redis, recs, { nowMs });
        out.events = events.length;
        for (const ev of events) if (ev.kind === "left" && ev.snap) { ev.city = ev.snap.c; ev.office = ev.snap.o; }
        const favCache = new Map(), alertedCache = new Map();
        const setOf = async (cache, key) => { if (!cache.has(key)) cache.set(key, new Set(await redis.smembers(key))); return cache.get(key); };
        for (const ss of searches) {
          const p = people.get(ss.personId);
          if (!p || !emailStatus(p).ok || !ss.channels || !ss.channels.email) continue;
          const f = { ...cleanFilters(ss.filters) };
          const favs = await setOf(favCache, favKey(p.id));
          const alerted = await setOf(alertedCache, alertedKey(p.id));
          for (const ev of events) {
            let hit;
            if (ev.kind === "left") hit = ev.id && (favs.has(ev.id) || alerted.has(ev.id));
            else { const card = cardById.get(ev.id); hit = card && matchesQuery(card, f); }
            if (!hit) continue;
            await redis.lpush(queueKey(ss.id), JSON.stringify({ kind: ev.kind, id: ev.id, fp: ev.fp, city: ev.city, office: ev.office, at: nowMs }));
            out.queued++;
          }
          await redis.ltrim(queueKey(ss.id), 0, QUEUE_CAP - 1);
        }
        // instant: favorites only, for people who turned it on
        for (const p of people.values()) {
          if (!p || !(p.idxAlerts && p.idxAlerts.instantFavorites) || !emailStatus(p).ok) continue;
          const favs = await setOf(favCache, favKey(p.id));
          for (const ev of events) {
            if (!ev.id || !favs.has(ev.id) || ev.kind === "new") continue;
            await redis.lpush(instantKey(p.id), JSON.stringify({ kind: ev.kind, id: ev.id, fp: ev.fp, city: ev.city, office: ev.office, at: nowMs }));
          }
          await redis.ltrim(instantKey(p.id), 0, 49);
        }
      }
      state.lastStamp = info.updatedAt;
    }

    // 2) send what's due (digests + instant), outside quiet hours
    let sentCount = 0;
    const sendOne = async ({ p, agent, ss, events, kind }) => {
      const st = emailStatus(p);
      if (!st.ok) { skip(st.reason); return false; }
      // latest event per listing, in a fixed order
      const byListing = new Map();
      for (const ev of events) if (ev && ev.id && !byListing.has(ev.id)) byListing.set(ev.id, ev);   // queue is newest-first
      const order = (k) => KINDS.indexOf(k);
      const fresh = [];
      for (const ev of [...byListing.values()].sort((a, b) => order(a.kind) - order(b.kind))) {
        if (ev.kind !== "left") {
          const card = cardById.get(ev.id);
          if (!card) { skip("no_longer_displayable"); continue; }
          if (ss && kind === "digest" && !matchesQuery(card, cleanFilters(ss.filters))) { skip("no_longer_matches"); continue; }
        }
        if (await redis.get(sentKey(p.id, ev.id, ev.kind, ev.fp))) { skip("duplicate"); continue; }
        const item = eventToItem(ev, cardById);
        if (item) fresh.push({ ev, item });
      }
      if (!fresh.length) return false;
      const take = fresh.slice(0, kind === "digest" ? DIGEST_MAX : 3);
      const base = canonicalBase(env);
      const unsub = unsubUrl(base, unsubToken(env.APP_SECRET, p.id));
      const msg = renderAlertEmail({ agent, person: p, ss, items: take.map((x) => x.item), more: kind === "digest" ? fresh.length - take.length : 0, notice, base, unsub, kind, emailWhy: emailWhyOf(p), linkToken: issueLinkToken(env.APP_SECRET, { agentSlug: agent.slug, contactId: p.id, nowMs }) });
      const r = await sender.send({
        to: st.email, ...msg, tag: kind === "digest" ? "idx_digest" : "idx_instant", replyTo: agent.email,
        forceDryRun: !agent.postalAddress, dryRunReason: "agent postal address not set (required in marketing email)",
      });
      if (!r.ok) { skip("send_failed"); console.error("idx alert send failed", r.status || "", r.error || ""); return false; }
      for (const x of take) await redis.set(sentKey(p.id, x.ev.id, x.ev.kind, x.ev.fp), String(nowMs), SENT_TTL);
      for (const x of take) if (x.ev.kind !== "left") await redis.sadd(alertedKey(p.id), x.ev.id);
      await redis.expire(alertedKey(p.id), ALERTED_TTL);
      p.idxAlerts = { ...(p.idxAlerts || {}), lastSentAt: nowMs, lastSentMode: r.mode };
      await savePersonRaw(redis, p);
      await logActivity(redis, p.id, { ts: nowMs, type: "alert", by: "idx-alerts", text: `${kind === "digest" ? "Listing alert" : "Favorite update"} email${r.mode === "dry_run" ? " (dry run — not actually sent)" : ""}: ${take.length} update${take.length === 1 ? "" : "s"}${ss ? ` for “${ss.name}”` : ""} — ${take.map((x) => "MLS #" + x.ev.id).join(", ")}.`, meta: { searchId: ss ? ss.id : undefined, mode: r.mode } });
      sentCount++;
      return true;
    };

    if (!isQuiet(nowMs)) {
      for (const ss of searches) {
        if (clock() - started > budgetMs || sentCount >= MAX_EMAILS_PER_RUN) { skip("budget"); break; }
        if (!digestDue(ss, nowMs)) continue;
        const p = people.get(ss.personId);
        const agent = agents[ss.agent] || agents[Object.keys(agents)[0]];
        const events = (await redis.lrange(queueKey(ss.id), 0, QUEUE_CAP - 1)).map(parse).filter(Boolean);
        if (!events.length) continue;
        const sent = p ? await sendOne({ p, agent, ss, events, kind: "digest" }) : false;
        await redis.del(queueKey(ss.id));
        if (!sent) continue;
        out.digests++;
        // one digest per day (per week for weekly) — the day is only used up by a real email
        const cur = await getSearch(redis, ss.id);
        if (cur) await redis.set(ssKey(ss.id), JSON.stringify({ ...cur, lastDigestDay: chicagoParts(nowMs).day, lastSentAt: nowMs }));
      }
      for (const p of people.values()) {
        if (!p || !(p.idxAlerts && p.idxAlerts.instantFavorites)) continue;
        if (clock() - started > budgetMs || sentCount >= MAX_EMAILS_PER_RUN) { skip("budget"); break; }
        const events = (await redis.lrange(instantKey(p.id), 0, 49)).map(parse).filter(Boolean);
        if (!events.length) continue;
        const ss = searches.find((s) => s.personId === p.id) || null;
        const agent = agents[(ss && ss.agent) || ""] || agents[Object.keys(agents)[0]];
        if (await sendOne({ p, agent, ss: null, events, kind: "instant" })) out.instant++;
        await redis.del(instantKey(p.id));
      }
    }
    state.lastRunAt = nowMs;
    state.last = { events: out.events, queued: out.queued, digests: out.digests, instant: out.instant, mode: sender.mode };
    await redis.set(STATE_KEY, JSON.stringify(state));
    return out;
  } finally {
    await redis.del(LOCK_KEY);
  }
}

// What the CRM shows for one person.
export async function alertsSummaryFor(redis, p, env = {}) {
  const searches = await listSearchesFor(redis, p.id);
  const st = emailStatus(p);
  const base = canonicalBase(env);
  return {
    status: st.ok ? "ok" : st.reason,
    statusText: STATUS_TEXT[st.ok ? "ok" : st.reason],
    optedInAt: (p.idxAlerts && p.idxAlerts.emailOptIn && p.idxAlerts.emailOptIn.at) || null,
    unsubscribedAt: (p.idxAlerts && p.idxAlerts.unsubscribedAt) || null,
    smsConsentAt: (p.idxAlerts && p.idxAlerts.smsConsent && p.idxAlerts.smsConsent.at) || null,
    lastSentAt: (p.idxAlerts && p.idxAlerts.lastSentAt) || null,
    lastSentMode: (p.idxAlerts && p.idxAlerts.lastSentMode) || null,
    instantFavorites: !!(p.idxAlerts && p.idxAlerts.instantFavorites),
    searches: searches.map((s) => ({ ...s, url: searchUrl(base, s.agent, s.filters) })),
  };
}
