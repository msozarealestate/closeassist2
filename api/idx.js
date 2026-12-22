// Public MLS listing search for one agent, with CRM leads.
//   GET  /homes/<slug>             -> HTML (vercel.json rewrite to ?view=page)
//   GET  /homes/<slug>/<MLS #>     -> HTML, listing detail
//   GET  /api/idx?agent=<slug>&where=&min=&max=&beds=&baths=&type=&status=&sort=&page=   -> JSON results
//   GET  /api/idx?agent=<slug>&listing=<MLS #>                                          -> JSON listing
//   POST /api/idx { action: "track", agent, visitorId, event: "search"|"listing_view", ... }
//        -> anonymous site-activity tracking (lib/idx-tracking.js; localStorage
//           visitorId, no cookies, so it works through the withsoza.com proxy)
//   POST /api/idx { action: "ask"|"showing", agent, listing, name, email, phone, ... }   -> CRM lead
//   POST /api/idx { action: "save_search", agent, filters, name, email, emailOptIn, smsConsent }
//        -> CRM person + saved search (only when IDX_ALERTS_ENABLED is also on)
//   GET|POST /api/idx?portal_login=<token>  magic-link sign-in (GET shows a button so
//        mail scanners can't use the link up; POST signs in and redirects). IDX_PORTAL_ENABLED.
//   POST /api/idx { action: "portal_*" }  client portal (cookie session): portal_link, portal_me,
//        portal_state, portal_fav, portal_note, portal_showing, portal_search_save/delete, portal_alerts, portal_logout
//   POST /api/idx { action: "portal_ai_search" }  plain-language search (PORTAL_AI_SEARCH_ENABLED)
//   GET  /homes/<slug>/account            the client page (no-store)
//   GET|POST /api/idx?unsub=<token>  listing-alert unsubscribe (one-click POST per
//        RFC 8058; GET shows a confirm button). Always answers, even with the flags off.
// OFF unless IDX_PUBLIC_ENABLED is set: every route answers 404 until then.
// Reads only our local MRED replica + our Blob photo copies. No MLS Grid
// request happens on a visitor's request. Plain-language search
// (PORTAL_AI_SEARCH_ENABLED, off by default) sends only the buyer's words
// to the model, never a listing record.
import { idxEnabled, idxMapEnabled, displayableCached, syncInfo, isStale, search, mapPins, facets, findListing, toCard, toDetail, notices, publicAgent, readRateLimit } from "../lib/idx-public.js";
import { idxAgent } from "../lib/idx-agents.js";
import { renderPage, notFoundHtml } from "../lib/idx-page.js";
import { recordIdxLead } from "../lib/idx-leads.js";
import { expandSyncZips } from "../lib/mls-grid.js";
import { looksLikeSpam, rateLimit, clientIp } from "../lib/crm-intake.js";
import { CrmError } from "../lib/crm-core.js";
import { CONSENT_TEXT } from "./crm.js";
import { readBody, defaultDeps, chicagoDay } from "../lib/present-http.js";
import { portalEnabled, portalPost, consumeLink, createSession, cookieHeader, firstSignInOptIn, parseCookie, readSession } from "../lib/idx-portal.js";
import { recordTrackEvent, linkVisitorToContact, linkVisitorByToken, issueLinkToken, trackRateLimited } from "../lib/idx-tracking.js";
import { renderPortalPage } from "../lib/idx-portal-page.js";
import { aiSearchEnabled, runPortalAiSearch } from "../lib/portal-ai-search.js";
import { injectPortalAiSearch } from "../lib/portal-ai-search-ui.js";
import { createEmailSender } from "../lib/email-send.js";
import { alertsEnabled, recordSearchSignup, verifyUnsub, unsubscribePerson, EMAIL_OPT_IN_TEXT, SMS_CONSENT_TEXT } from "../lib/idx-alerts.js";

export const config = { maxDuration: 20 };

function notFound(req, res, html) {
  res.setHeader("Cache-Control", "no-store");
  if (html) { res.setHeader("Content-Type", "text/html; charset=utf-8"); return res.status(404).send(notFoundHtml()); }
  return res.status(404).json({ error: "Not found.", code: "not_found" });
}

const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function unsubHtml(state, token) {
  const msg = state === "done" ? "You're unsubscribed. You won't get any more listing alert emails from us."
    : state === "bad" ? "This unsubscribe link isn't valid. Reply to any alert email and we'll take you off the list."
    : "Stop getting listing alert emails?";
  const form = state === "ask" ? `<form method="post" action="/api/idx?unsub=${encodeURIComponent(token)}"><button type="submit" style="font:inherit;font-weight:700;border:0;border-radius:10px;background:#1d2b2a;color:#fff;padding:12px 18px;cursor:pointer">Unsubscribe</button></form>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Listing alerts</title></head><body style="font:16px/1.5 system-ui,sans-serif;background:#f7f5f0;color:#1d2b2a;padding:60px 20px;text-align:center"><h1 style="font-size:22px">${escH(msg)}</h1>${form}</body></html>`;
}

export function createIdxHandler(deps) {
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const q = req.query || {};
    const isPage = q.view === "page";
    res.setHeader("X-Content-Type-Options", "nosniff");
    // ── listing-alert unsubscribe: must keep working whatever the flags say ──
    if (q.unsub !== undefined) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Robots-Tag", "noindex");
      const pid = verifyUnsub(env.APP_SECRET, String(q.unsub || ""));
      if (!pid) return res.status(400).send(unsubHtml("bad"));
      if (req.method === "GET") return res.status(200).send(unsubHtml("ask", String(q.unsub)));
      if (req.method !== "POST") return res.status(405).send(unsubHtml("bad"));
      const cfg0 = deps.storageConfig();
      if (!cfg0.ok) return res.status(503).send(unsubHtml("bad"));
      await unsubscribePerson(deps.makeRedis(cfg0), pid, { nowMs: deps.now(), via: "one-click link" });
      return res.status(200).send(unsubHtml("done"));
    }
    // ── client portal magic link ──
    if (q.portal_login !== undefined) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Robots-Tag", "noindex");
      res.setHeader("Referrer-Policy", "no-referrer");
      if (!idxEnabled(env) || !portalEnabled(env)) return res.status(404).send(notFoundHtml());
      const pageHtml = (msg, form) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Sign in</title></head><body style="font:16px/1.5 system-ui,sans-serif;background:#f7f5f0;color:#1d2b2a;padding:60px 20px;text-align:center"><h1 style="font-size:22px">${escH(msg)}</h1>${form || ""}</body></html>`;
      if (req.method === "GET") return res.status(200).send(pageHtml("Open your saved homes?", `<form method="post" action="/api/idx?portal_login=${encodeURIComponent(String(q.portal_login))}"><button type="submit" style="font:inherit;font-weight:700;border:0;border-radius:10px;background:#1d2b2a;color:#fff;padding:12px 18px;cursor:pointer">Open my homes</button></form>`));
      if (req.method !== "POST") return res.status(405).send(pageHtml("Not allowed."));
      const cfg1 = deps.storageConfig();
      if (!cfg1.ok) return res.status(503).send(pageHtml("Please try again in a minute."));
      const redis1 = deps.makeRedis(cfg1);
      const rec = await consumeLink(redis1, String(q.portal_login));
      if (!rec) {
        const slug = String(q.agent || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 60) || "miguel-soza";
        return res.status(400).send(pageHtml("This link has expired or was already used.", `<p><a href="/homes/${slug}/account">Ask for a new sign-in link</a></p>`));
      }
      try { await firstSignInOptIn(redis1, rec.pid, { nowMs: deps.now() }); } catch (e) { console.error("portal first sign-in", e && e.message); }
      const session = await createSession(redis1, rec.pid, deps.now());
      res.setHeader("Set-Cookie", cookieHeader(session));
      // The withsoza.com proxy strips Set-Cookie, so also hand the page a
      // linking-only token in the URL fragment (never sent to a server; the
      // page moves it to localStorage and strips it). Not portal auth.
      const lt = issueLinkToken(env.APP_SECRET, { agentSlug: rec.agent, contactId: rec.pid, nowMs: deps.now() });
      res.setHeader("Location", `/homes/${encodeURIComponent(rec.agent)}/account${lt ? `#ca-lt=${lt}` : ""}`);
      return res.status(303).send("");
    }
    if (!idxEnabled(env)) return notFound(req, res, isPage);
    const agent = idxAgent(q.agent || (req.method === "POST" ? (readBody(req) || {}).agent : ""), deps.agents);
    if (!agent) return notFound(req, res, isPage);
    if (req.method !== "GET" && req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
    const cfg = deps.storageConfig();
    const m = deps.mlsConfig();
    if (!cfg.ok) return res.status(503).json({ error: "Listings are unavailable right now.", code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);
    const nowMs = deps.now();
    const ip = clientIp(req);
    const prefixes = m.zipPrefixes || [];
    const zips = await expandSyncZips(redis, m.zips || [], prefixes);
    const areaLabel = prefixes.length ? `the Chicago metropolitan area (ZIP prefixes ${prefixes.join(", ")})` : null;

    // ── leads + site-activity tracking ──
    if (req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      const body = readBody(req) || {};
      if (body.action === "track") {
        // Best-effort analytics: always 200, never blocks search/forms.
        try {
          if (!(await trackRateLimited(redis, { ip, visitorId: body.visitorId, nowMs }))) {
            if (body.linkToken) await linkVisitorByToken(redis, { secret: env.APP_SECRET, agentSlug: agent.slug, visitorId: body.visitorId, linkToken: body.linkToken, nowMs });
            const payload = { ...body };
            if (body.event === "listing_view") {
              // Only displayable (Active/Coming Soon, IDX-eligible) listings are
              // tracked, with fields from our replica — never client-supplied.
              const info = await syncInfo(redis);
              const recs = await displayableCached(redis, zips, { stamp: info.updatedAt, nowMs });
              const hit = findListing(recs, body.listingId ?? body.listing);
              if (!hit) return res.status(200).json({ ok: true });
              const card = toCard(hit.c, hit.photos);
              Object.assign(payload, {
                listingId: card.id,
                address: card.addressHidden ? `${card.city} (address withheld)` : [card.street, card.city].filter(Boolean).join(", "),
                city: card.city, price: card.price, office: card.office,
              });
            }
            await recordTrackEvent(redis, { agentSlug: agent.slug, body: payload, userAgent: req.headers && req.headers["user-agent"], nowMs });
          }
        } catch (e) { console.error("idx track error", e && e.message); }
        return res.status(200).json({ ok: true });
      }
      if (looksLikeSpam(body, nowMs)) return res.status(200).json({ ok: true });   // honeypot / too fast: silently drop
      if (String(body.action || "").startsWith("portal_")) {
        // A signed-in client (magic-link session) browsing /homes: link this
        // browser's anonymous visitorId to their contact. Best-effort only.
        if (body.visitorId && portalEnabled(env)) {
          try {
            const pid = await readSession(redis, parseCookie(req.headers && req.headers.cookie));
            if (pid) await linkVisitorToContact(redis, { agentSlug: agent.slug, visitorId: body.visitorId, contactId: pid, nowMs });
            else if (body.linkToken) await linkVisitorByToken(redis, { secret: env.APP_SECRET, agentSlug: agent.slug, visitorId: body.visitorId, linkToken: body.linkToken, nowMs });
          } catch (e) { console.error("idx portal link error", e && e.message); }
        }
        if (!portalEnabled(env)) return res.status(404).json({ error: "Not found.", code: "not_found" });
        if (String(body.action || "").startsWith("portal_ai_") && !aiSearchEnabled(env)) return res.status(404).json({ error: "Not found.", code: "not_found" });
        // sign-in link requests are the only portal call that is open to bots: same spam floor + IP budget as the other forms
        if (body.action === "portal_link" && (await rateLimit(redis, { ip, formId: `idx:${agent.slug}`, nowMs }))) return res.status(429).json({ error: "Too many requests. Please wait a few minutes.", code: "rate_limited" });
        return portalPost({
          redis, env, agent, body, req, res, nowMs, today: chicagoDay(nowMs),
          sender: deps.makeEmailSender ? deps.makeEmailSender(redis) : createEmailSender({ env, redis }),
          loadRecs: async () => { const i = await syncInfo(redis); return displayableCached(redis, zips, { stamp: i.updatedAt, nowMs }); },
          handleAiSearch: aiSearchEnabled(env) ? (ctx) => runPortalAiSearch({ ...ctx, generate: deps.generate, hasAiKey: deps.hasAiKey }) : null,
        });
      }
      if (await rateLimit(redis, { ip, formId: `idx:${agent.slug}`, nowMs })) return res.status(429).json({ error: "Too many requests. Please wait a few minutes.", code: "rate_limited" });
      if (body.action === "save_search") {
        if (!alertsEnabled(env)) return res.status(404).json({ error: "Not found.", code: "not_found" });
        try {
          const signup = await recordSearchSignup(redis, { agent, body, nowMs, today: chicagoDay(nowMs) });
          if (body.visitorId && signup.person) await linkVisitorToContact(redis, { agentSlug: agent.slug, visitorId: body.visitorId, contactId: signup.person.id, nowMs });
          return res.status(200).json({ ok: true });
        } catch (e) {
          if (e instanceof CrmError) return res.status(e.status === 409 ? 400 : e.status).json({ error: e.status === 409 ? "We couldn't save that. Please email us instead." : e.message, code: e.code });
          console.error("idx save_search error", e && e.message);
          return res.status(500).json({ error: "Something went wrong.", code: "error" });
        }
      }
      const info = await syncInfo(redis);
      const recs = await displayableCached(redis, zips, { stamp: info.updatedAt, nowMs });
      const hit = findListing(recs, body.listing);
      if (!hit) return res.status(404).json({ error: "That home isn't available on this site anymore.", code: "not_found" });
      try {
        const lang = body.lang === "es" ? "es" : "en";
        const lead = await recordIdxLead(redis, { agent, card: toCard(hit.c, hit.photos), body, kind: String(body.action || ""), consentText: CONSENT_TEXT[lang], nowMs, today: chicagoDay(nowMs) });
        if (body.visitorId && lead.person) await linkVisitorToContact(redis, { agentSlug: agent.slug, visitorId: body.visitorId, contactId: lead.person.id, nowMs });
        return res.status(200).json({ ok: true });
      } catch (e) {
        if (e instanceof CrmError) return res.status(e.status === 409 ? 400 : e.status).json({ error: e.status === 409 ? "We couldn't save that. Please email us instead." : e.message, code: e.code });
        console.error("idx lead error", e && e.message);
        return res.status(500).json({ error: "Something went wrong.", code: "error" });
      }
    }

    // ── reads ── (anti-scraping budget per IP; heavy hitters are logged for review)
    if (await readRateLimit(redis, ip, nowMs)) {
      console.warn("idx rate limited", JSON.stringify({ agent: agent.slug, ip: String(ip).slice(0, 64) }));
      res.setHeader("Retry-After", "60");
      return isPage ? res.status(429).send("Too many requests. Please wait a minute.") : res.status(429).json({ error: "Too many requests.", code: "rate_limited" });
    }
    const info = await syncInfo(redis);
    const stale = isStale(info.updatedAt, nowMs);
    const recs = stale ? [] : await displayableCached(redis, zips, { stamp: info.updatedAt, nowMs });
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=120");

    if (q.map) {
      // Map pins: same displayable-only records, coordinates withheld when
      // the seller withheld the address. Off unless IDX_MAP_ENABLED is set.
      if (!idxMapEnabled(env)) return notFound(req, res, false);
      const out = mapPins(recs, q);
      return res.status(200).json({ pins: out.pins, total: out.total, stale, updatedAt: info.updatedAt });
    }
    if (isPage && String(q.listing || "").toLowerCase() === "account") {
      if (!portalEnabled(env)) return notFound(req, res, true);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      let page = renderPortalPage({ agent: publicAgent(agent), notices: notices({ agent, updatedAt: info.updatedAt, zips, areaLabel }) });
      if (aiSearchEnabled(env)) page = injectPortalAiSearch(page);
      return res.send(page);
    }
    if (isPage) {
      const boot = {
        agent: publicAgent(agent),
        notices: notices({ agent, updatedAt: info.updatedAt, zips, areaLabel }),
        consentText: CONSENT_TEXT.en,
        stale,
        facets: facets(recs),
        portal: portalEnabled(env),
        alerts: alertsEnabled(env) ? { optInText: EMAIL_OPT_IN_TEXT, smsText: SMS_CONSENT_TEXT } : null,
        mapEnabled: idxMapEnabled(env),
      };
      if (q.listing) {
        const hit = findListing(recs, q.listing);
        boot.view = "detail";
        boot.detail = hit ? toDetail(hit.c, hit.photos) : null;
        boot.query = { status: "all", sort: "new" };
        if (!hit) res.status(404);
      } else {
        const out = search(recs, q);
        boot.view = "list";
        boot.search = { results: out.results, total: out.total, page: out.page };
        boot.query = out.query;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(renderPage(boot));
    }
    if (q.listing) {
      const hit = findListing(recs, q.listing);
      if (!hit) return res.status(404).json({ error: "Not found.", code: "not_found", stale });
      return res.status(200).json({ listing: toDetail(hit.c, hit.photos), stale, updatedAt: info.updatedAt });
    }
    const out = search(recs, q);
    return res.status(200).json({ results: out.results, total: out.total, page: out.page, pageSize: out.pageSize, capped: out.capped, stale, updatedAt: info.updatedAt });
  };
}

export default async function handler(req, res) {
  try {
    return await createIdxHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("idx fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
