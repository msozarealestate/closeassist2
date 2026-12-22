// Client portal for the public IDX search (flag: IDX_PORTAL_ENABLED, off by
// default). No password wall: search stays open to everyone. A visitor can ask
// for a magic link by email to get a page of their own with saved searches
// (edit / pause / delete), favorite homes, a private note per home, and
// showing requests. Everything is keyed to ONE CRM person (one email = one
// person, same dedupe index the rest of the CRM uses).
//
// Redis:
//   idx:pl:<sha256>     magic-link token  -> { pid, agent, at }   TTL 20 min, single use
//   idx:ps:<sha256>     session token     -> { pid, at }          TTL 30 days, sliding (refreshed on each use)
//   idx:plrl:<h>:<hr>   per-email link request counter (3 / hour)
//   idx:fav:<pid>       set of favorite MLS #s (read by the alerts cron)
//   idx:favs:<pid>      JSON [{ id, address, price, office, at }] what was saved (for the CRM panel)
//   idx:notes:<pid>     JSON { "<MLS #>": { text, at } }
//   idx:prl:<pid>:<min> per-person action counter
// Only tokens' SHA-256 hashes are stored. Cookie: HttpOnly, Secure, SameSite=Lax.
// No AI, no MLS Grid call: listings come from the local replica through the
// same isIdxDisplayable / toCard whitelist as the public page.
import crypto from "node:crypto";
import { toCard, findListing } from "./idx-public.js";
import { signinToPerson } from "./crm-intake.js";
import { upsertPerson, savePersonRaw, logActivity, getPersonUnchecked } from "./crm-store.js";
import { recordIdxLead } from "./idx-leads.js";
import { issueLinkToken } from "./idx-tracking.js";
import { CrmError, normEmail, fullName } from "./crm-core.js";
import {
  canonicalBase, listSearchesFor, saveSearch, getSearch, deleteSearch, searchUrl, listingUrl, describeFilters, emailStatus, STATUS_TEXT,
  favKey, IDX_SOURCE, EMAIL_OPT_IN_TEXT, SMS_CONSENT_TEXT, FREQUENCIES, unsubToken, unsubUrl,
} from "./idx-alerts.js";

export const FLAG = "IDX_PORTAL_ENABLED";
export const COOKIE = "idx_portal";
export const LINK_TTL = 20 * 60;
export const SESSION_TTL = 30 * 86400;
export const LINKS_PER_EMAIL_PER_HOUR = 3;
export const ACTIONS_PER_10_MIN = 120;
export const MAX_FAVORITES = 100;
export const MAX_NOTES = 100;
export const NOTE_MAX = 1000;
export const PORTAL_TAG = "Client portal";

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || "").trim());
export const portalEnabled = (env = {}) => truthy(env[FLAG]);
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").trim().slice(0, n);

// ---- tokens ---------------------------------------------------------------
const hashTok = (t) => crypto.createHash("sha256").update("idx-portal-v1:" + String(t)).digest("hex");
export const newToken = () => crypto.randomBytes(32).toString("base64url");
const okTok = (t) => /^[A-Za-z0-9_-]{40,64}$/.test(String(t || ""));
export const linkKey = (t) => `idx:pl:${hashTok(t)}`;
export const sessionKey = (t) => `idx:ps:${hashTok(t)}`;
export const favsMetaKey = (pid) => `idx:favs:${pid}`;
export const notesKey = (pid) => `idx:notes:${pid}`;

export async function issueLink(redis, { pid, agent, nowMs }) {
  const t = newToken();
  await redis.set(linkKey(t), JSON.stringify({ pid, agent, at: nowMs }), LINK_TTL);
  return t;
}
// Single use: read, then delete.
export async function consumeLink(redis, token) {
  if (!okTok(token)) return null;
  const rec = parse(await redis.get(linkKey(token)));
  if (!rec) return null;
  await redis.del(linkKey(token));
  return rec;
}
export async function createSession(redis, pid, nowMs) {
  const t = newToken();
  await redis.set(sessionKey(t), JSON.stringify({ pid, at: nowMs }), SESSION_TTL);
  return t;
}
// -> person id or null. Each use pushes the expiry out another 30 days.
export async function readSession(redis, token) {
  if (!okTok(token)) return null;
  const rec = parse(await redis.get(sessionKey(token)));
  if (!rec || !rec.pid) return null;
  await redis.expire(sessionKey(token), SESSION_TTL);
  return rec.pid;
}
export async function destroySession(redis, token) { if (okTok(token)) await redis.del(sessionKey(token)); }

export function parseCookie(header, name = COOKIE) {
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}
export const cookieHeader = (token, maxAge = SESSION_TTL) => `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

// ---- people ---------------------------------------------------------------
export async function personByEmail(redis, email) {
  const id = await redis.get(`crm:dx:e:${email}`);
  return id ? getPersonUnchecked(redis, id) : null;
}

export function renderLoginEmail({ agent, person, url, base, unsub }) {
  const first = (person && person.first) || "";
  const host = base.replace(/^https:\/\//, "");
  const subject = `Your sign-in link for ${agent.brokerage}`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(subject)}</title></head><body style="margin:0;background:#f7f5f0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:18px 10px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border:1px solid #e4dfd5;border-radius:14px"><tr><td style="padding:20px;font:15px/1.5 Arial,sans-serif;color:#1d2b2a">`
    + `<div style="font:800 20px/1.2 Arial,sans-serif">${esc(agent.brokerage)}</div><div style="color:#3b4a48">${esc(agent.name)}</div>`
    + `<p>${first ? `Hi ${esc(first)},` : "Hi,"}</p><p>Use this button to open your saved homes and searches. The link works once and expires in 20 minutes.</p>`
    + `<p><a href="${esc(url)}" style="display:inline-block;background:#1d2b2a;color:#fff;text-decoration:none;font-weight:700;border-radius:8px;padding:11px 16px">Open my homes</a></p>`
    + `<p style="font-size:13px;color:#3b4a48">If you didn't ask for this, you can ignore this email. Nobody can see your homes without the link.</p>`
    + `<p style="font-size:12px;color:#3b4a48;border-top:1px solid #e4dfd5;padding-top:10px">Sent because someone entered this address on ${esc(host)}.</p>`
    + `<p style="font-size:12px;color:#3b4a48">${esc(agent.name)}, ${esc(agent.brokerage)}${agent.postalAddress ? `, ${esc(agent.postalAddress)}` : ""}.</p>`
    + (unsub ? `<p style="font-size:12px;color:#3b4a48">If you'd rather not get listing alert emails from us, <a href="${esc(unsub)}" style="color:#3b4a48;font-weight:700">unsubscribe with one click</a>.</p>` : "")
    + `</td></tr></table></td></tr></table></body></html>`;
  const text = `${first ? `Hi ${first},` : "Hi,"}\n\nOpen your saved homes and searches: ${url}\n\nThe link works once and expires in 20 minutes. If you didn't ask for this, ignore this email.\n${agent.name}, ${agent.brokerage}${agent.postalAddress ? `, ${agent.postalAddress}` : ""}` + (unsub ? `\nUnsubscribe from listing alert emails with one click: ${unsub}` : "");
  return { subject, html, text };
}

// Always answers the same way (no way to probe which emails are in the CRM).
// -> { ok: true } or throws CrmError for a malformed email.
export async function requestLink(redis, { agent, email: rawEmail, nowMs, today, sender, env }) {
  const email = normEmail(rawEmail);
  if (!email) throw new CrmError("Please enter a valid email address.", "no_email");
  const hr = Math.floor(nowMs / 3600000);
  const k = `idx:plrl:${crypto.createHash("sha256").update(email).digest("hex").slice(0, 24)}:${hr}`;
  const n = await redis.incrBy(k, 1);
  if (n === 1) await redis.expire(k, 7200);
  if (n > LINKS_PER_EMAIL_PER_HOUR) return { ok: true, limited: true };
  let p = await personByEmail(redis, email);
  if (!p) {
    // First visit: the CRM gets a person for them (same merge rules as the other public forms).
    const s = signinToPerson({ name: email.split("@")[0], email, consent: false }, { consentText: "" });
    const tags = [IDX_SOURCE, PORTAL_TAG];
    const input = { ...s.input, tags };
    const activity = `${IDX_SOURCE} — asked for a client portal sign-in link.`;
    let r;
    try { r = await upsertPerson(redis, { account: agent.account, input, by: "website-idx", source: IDX_SOURCE, nowMs, activity }); }
    catch (e) {
      if (e instanceof CrmError && e.code === "duplicate_other_agent") r = await upsertPerson(redis, { account: "owner", input, by: "website-idx", source: IDX_SOURCE, nowMs, activity });
      else throw e;
    }
    p = r.person;
  }
  const token = await issueLink(redis, { pid: p.id, agent: agent.slug, nowMs });
  const base = canonicalBase(env);
  const url = `${base}/api/idx?portal_login=${encodeURIComponent(token)}&agent=${encodeURIComponent(agent.slug)}`;
  const unsub = env && env.APP_SECRET ? unsubUrl(base, unsubToken(env.APP_SECRET, p.id)) : "";
  const msg = renderLoginEmail({ agent, person: p, url, base, unsub });
  try {
    await sender.send({
      to: email, ...msg, tag: "idx_portal_link", replyTo: agent.email,
      ...(unsub ? { headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}),
    });
  }
  catch (e) { console.error("portal link send failed", e && e.message); }
  return { ok: true };
}

// First time this person actually signs in (uses a magic link): opt them into
// listing alert emails, unless they carry the CRM "No contact consent" tag or
// ever unsubscribed. Records when and where the opt-in came from.
// -> "opted_in" | "already_opted_in" | "no_contact_consent" | "unsubscribed" | "not_first" | "no_person"
export async function firstSignInOptIn(redis, pid, { nowMs }) {
  const p = await getPersonUnchecked(redis, pid);
  if (!p) return "no_person";
  const a = p.idxAlerts || {};
  if (a.portalFirstSignInAt) return "not_first";
  let result = "opted_in";
  if ((p.tags || []).includes("No contact consent")) result = "no_contact_consent";
  else if (a.unsubscribedAt) result = "unsubscribed";
  else if (a.emailOptIn && a.emailOptIn.at) result = "already_opted_in";
  p.idxAlerts = {
    ...a,
    portalFirstSignInAt: nowMs,
    ...(result === "opted_in" ? { emailOptIn: { at: nowMs, text: EMAIL_OPT_IN_TEXT, source: "portal" } } : {}),
  };
  if (!(p.tags || []).includes(PORTAL_TAG)) p.tags = [...(p.tags || []), PORTAL_TAG];
  p.updatedAt = nowMs;
  await savePersonRaw(redis, p);
  const why = { opted_in: "Opted in to listing alert emails by signing in to the client portal for the first time.", already_opted_in: "Already opted in to listing alert emails.", no_contact_consent: "Not opted in: tagged “No contact consent”.", unsubscribed: "Not opted in: they unsubscribed before." }[result];
  await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: `First sign-in to the client portal. ${why}` });
  return result;
}

// ---- favorites + notes ------------------------------------------------------
export async function getFavMeta(redis, pid) { const a = parse(await redis.get(favsMetaKey(pid))); return Array.isArray(a) ? a : []; }
export async function getNotes(redis, pid) { const o = parse(await redis.get(notesKey(pid))); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; }
const whereOf = (card) => (card.addressHidden ? `${card.city} (address withheld)` : [card.street, card.city].filter(Boolean).join(", "));

export async function setFavorite(redis, p, { card, on, nowMs }) {
  const meta = await getFavMeta(redis, p.id);
  const has = meta.some((m) => m.id === card.id);
  if (on && !has) {
    if (meta.length >= MAX_FAVORITES) throw new CrmError(`You can save up to ${MAX_FAVORITES} homes.`, "too_many_favorites");
    meta.unshift({ id: card.id, address: whereOf(card), price: card.price ?? null, office: card.office, at: nowMs });
    await redis.set(favsMetaKey(p.id), JSON.stringify(meta));
    await redis.sadd(favKey(p.id), card.id);
    await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: `Saved a home: MLS #${card.id} — ${whereOf(card)}.`, meta: { listingId: card.id } });
  } else if (!on && has) {
    await redis.set(favsMetaKey(p.id), JSON.stringify(meta.filter((m) => m.id !== card.id)));
    await redis.srem(favKey(p.id), card.id);
    await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: `Removed a saved home: MLS #${card.id}.`, meta: { listingId: card.id } });
  }
  return on;
}

export async function setNote(redis, p, { id, text, nowMs }) {
  const notes = await getNotes(redis, p.id);
  const t = str(text, NOTE_MAX);
  if (!t) delete notes[id];
  else {
    if (!notes[id] && Object.keys(notes).length >= MAX_NOTES) throw new CrmError("That's the most notes we can keep. Delete one first.", "too_many_notes");
    notes[id] = { text: t, at: nowMs };
  }
  await redis.set(notesKey(p.id), JSON.stringify(notes));
  await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: t ? `Note on MLS #${id}: ${t.slice(0, 300)}` : `Deleted their note on MLS #${id}.`, meta: { listingId: id } });
  return notes[id] || null;
}

// ---- views ------------------------------------------------------------------
export function showingsOf(p) {
  return (Array.isArray(p.listings) ? p.listings : []).filter((l) => l && l.kind === "showing").map((l) => ({ id: l.listingId, address: l.address, at: l.at, office: l.office }));
}

// The client's own page. Only IDX-eligible listings are shown with details;
// a saved home that left IDX shows only "No longer listed on our site".
export async function portalView(redis, p, { recs, agent, env }) {
  const base = canonicalBase(env);
  const byId = new Map(recs.map((x) => [x.c.listingId, x]));
  const notes = await getNotes(redis, p.id);
  const favs = (await getFavMeta(redis, p.id)).map((m) => {
    const hit = byId.get(m.id);
    const n = notes[m.id] || null;
    if (!hit) return { id: m.id, gone: true, note: n };
    return { id: m.id, card: toCard(hit.c, hit.photos), note: n, url: listingUrl(base, agent.slug, m.id) };
  });
  const favIds = new Set(favs.map((f) => f.id));
  const searches = (await listSearchesFor(redis, p.id)).map((s) => ({ id: s.id, name: s.name, frequency: s.frequency, filters: s.filters, summary: describeFilters(s.filters), url: searchUrl(base, s.agent, s.filters), lastSentAt: s.lastSentAt || null }));
  const st = emailStatus(p);
  return {
    name: fullName(p), first: p.first || "", email: (p.emails || [])[0] || "",
    searches, favorites: favs,
    notes: Object.entries(notes).filter(([id]) => !favIds.has(id)).map(([id, n]) => ({ id, ...n })),
    showings: showingsOf(p).map((s) => ({ ...s, available: byId.has(s.id) })),
    alerts: { ok: st.ok, status: st.ok ? "ok" : st.reason, text: STATUS_TEXT[st.ok ? "ok" : st.reason], optInText: EMAIL_OPT_IN_TEXT, smsText: SMS_CONSENT_TEXT, smsConsent: !!(p.idxAlerts && p.idxAlerts.smsConsent && p.idxAlerts.smsConsent.at), instantFavorites: !!(p.idxAlerts && p.idxAlerts.instantFavorites) },
  };
}

// What the CRM "Homes" panel adds on top of the alerts summary.
export async function portalSummaryFor(redis, p) {
  const [favs, notes] = [await getFavMeta(redis, p.id), await getNotes(redis, p.id)];
  return {
    favorites: favs.map((f) => ({ ...f, note: (notes[f.id] && notes[f.id].text) || "" })),
    notes: Object.entries(notes).map(([id, n]) => ({ id, text: n.text, at: n.at })),
    showings: showingsOf(p),
    portal: !!(p.tags || []).includes(PORTAL_TAG),
  };
}

// ---- request router ---------------------------------------------------------
function originOk(req, env) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  let host; try { host = new URL(origin).host; } catch { return false; }
  const allowed = new Set([req.headers.host, req.headers["x-forwarded-host"], new URL(canonicalBase(env)).host].filter(Boolean).map((h) => String(h).split(",")[0].trim()));
  return allowed.has(host);
}

// Handles every POST action beginning with "portal_" (except the link request,
// which has no session yet). Returns true when it answered.
// ctx: { redis, env, agent, body, req, res, nowMs, today, loadRecs, sender }
export async function portalPost(ctx) {
  const { redis, env, agent, body, req, res, nowMs, today } = ctx;
  const action = String(body.action || "");
  // Refreshed linking-only token rides authenticated responses so the page
  // can keep it in localStorage (the session cookie dies at the withsoza
  // proxy; this token only attributes activity, it never authenticates).
  let linkToken = "";
  const send = (code, obj) => { res.status(code).json(linkToken && obj && typeof obj === "object" ? { ...obj, linkToken } : obj); return true; };
  if (!originOk(req, env)) return send(403, { error: "Please use the website.", code: "bad_origin" });

  if (action === "portal_link") {
    try { await requestLink(redis, { agent, email: body.email, nowMs, today, sender: ctx.sender, env }); }
    catch (e) { if (e instanceof CrmError) return send(400, { error: e.message, code: e.code }); throw e; }
    return send(200, { ok: true });
  }

  const token = parseCookie(req.headers && req.headers.cookie);
  if (action === "portal_logout") {
    await destroySession(redis, token);
    res.setHeader("Set-Cookie", cookieHeader("", 0));
    return send(200, { ok: true });
  }
  const pid = await readSession(redis, token);
  const p = pid ? await getPersonUnchecked(redis, pid) : null;
  if (p) linkToken = issueLinkToken(env && env.APP_SECRET, { agentSlug: agent.slug, contactId: p.id, nowMs });
  if (action === "portal_state") {
    const id = String(body.listing || "").trim().toUpperCase();
    const note = p && id ? (await getNotes(redis, p.id))[id] : null;
    return send(200, { signedIn: !!p, favs: p ? (await getFavMeta(redis, p.id)).map((f) => f.id) : [], note: note ? note.text : "" });
  }
  if (!p) { res.setHeader("Set-Cookie", cookieHeader("", 0)); return send(401, { error: "Please sign in again — your link may have expired.", code: "signed_out" }); }
  const k = `idx:prl:${p.id}:${Math.floor(nowMs / 600000)}`;
  const n = await redis.incrBy(k, 1);
  if (n === 1) await redis.expire(k, 1200);
  if (n > ACTIONS_PER_10_MIN) return send(429, { error: "Too many requests. Please wait a few minutes.", code: "rate_limited" });

  // Plain-language search lives in lib/portal-ai-search.js. With the flag off,
  // api/idx.js answers 404 before this runs; the missing handler is a second gate.
  if (action.startsWith("portal_ai_")) {
    if (typeof ctx.handleAiSearch !== "function") return send(404, { error: "Not found.", code: "not_found" });
    try { return await ctx.handleAiSearch({ ...ctx, person: p, send }); }
    catch (e) {
      if (e instanceof CrmError) return send(e.status || 400, { error: e.message, code: e.code });
      console.error("portal ai search", e && e.message);
      return send(500, { error: "Something went wrong.", code: "error" });
    }
  }

  try {
    const recs = await ctx.loadRecs();
    if (action === "portal_me") return send(200, { me: await portalView(redis, p, { recs, agent, env }) });

    if (action === "portal_search_save") {
      const input = body.search || {};
      let prev = null;
      if (input.id) { prev = await getSearch(redis, str(input.id, 30)); if (!prev || prev.personId !== p.id) return send(404, { error: "Saved search not found.", code: "not_found" }); }
      const s = await saveSearch(redis, { personId: p.id, input: { filters: input.filters, name: input.name, frequency: FREQUENCIES.includes(input.frequency) ? input.frequency : undefined, ...(prev ? {} : { agent: agent.slug }) }, by: "client-portal", nowMs, prev });
      await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: `${prev ? "Changed" : "Created"} their saved search “${s.name}” (${s.frequency}).`, meta: { searchId: s.id } });
      return send(200, { me: await portalView(redis, p, { recs, agent, env }) });
    }
    if (action === "portal_search_delete") {
      const s = await getSearch(redis, str(body.searchId, 30));
      if (!s || s.personId !== p.id) return send(404, { error: "Saved search not found.", code: "not_found" });
      await deleteSearch(redis, s);
      await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: `Deleted their saved search “${s.name}”.` });
      return send(200, { me: await portalView(redis, p, { recs, agent, env }) });
    }
    if (action === "portal_alerts") {
      const a = { ...(p.idxAlerts || {}) };
      if (body.optIn === true) {
        a.emailOptIn = { at: nowMs, text: EMAIL_OPT_IN_TEXT, source: "portal", email: (p.emails || [])[0] || "" };
        a.unsubscribedAt = null;
        p.tags = (p.tags || []).filter((t) => t !== "No contact consent");
        await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: "Opted in to listing alert emails from their client page." });
      } else if (body.optIn === false) {
        a.unsubscribedAt = nowMs;
        await logActivity(redis, p.id, { ts: nowMs, type: "portal", by: "client-portal", text: "Turned off listing alert emails from their client page." });
      }
      p.idxAlerts = a; p.updatedAt = nowMs;
      await savePersonRaw(redis, p);
      return send(200, { me: await portalView(redis, p, { recs, agent, env }) });
    }

    // actions on one listing: it must be IDX-eligible right now
    if (action === "portal_fav" || action === "portal_note" || action === "portal_showing") {
      const hit = findListing(recs, body.listing);
      if (action === "portal_fav" && body.on === false) {
        // removing is always allowed, even if the home has since left IDX
        const id = String(body.listing || "").trim().toUpperCase();
        const meta = await getFavMeta(redis, p.id);
        const m = meta.find((x) => String(x.id).toUpperCase() === id);
        if (m) await setFavorite(redis, p, { card: { id: m.id, street: "", city: "", addressHidden: false, address: m.address }, on: false, nowMs });
        return send(200, { ok: true, on: false });
      }
      if (!hit) return send(404, { error: "That home isn't available on this site anymore.", code: "not_found" });
      const card = toCard(hit.c, hit.photos);
      if (action === "portal_fav") { await setFavorite(redis, p, { card, on: body.on !== false, nowMs }); return send(200, { ok: true, on: body.on !== false }); }
      if (action === "portal_note") { const note = await setNote(redis, p, { id: card.id, text: body.text, nowMs }); return send(200, { ok: true, note }); }
      // showing request: the same recordIdxLead the public "Schedule a showing" uses
      const out = await recordIdxLead(redis, {
        agent, card, kind: "showing", nowMs, today, consentText: "", signedIn: true,
        body: { name: fullName(p), email: (p.emails || [])[0], phone: (p.phones || [])[0], message: body.message, date: body.date, time: body.time },
      });
      return send(200, { ok: true, showings: showingsOf(out.person).map((s) => ({ ...s, available: true })) });
    }
  } catch (e) {
    if (e instanceof CrmError) return send(e.status === 409 ? 400 : e.status, { error: e.message, code: e.code });
    console.error("portal error", e && e.message);
    return send(500, { error: "Something went wrong.", code: "error" });
  }
  return send(400, { error: "Unknown action.", code: "bad_action" });
}

