// Contract-to-Close Tracker.
//   POST /api/c2c { action, ... }   (owner or ACTIVE agent; guests can't store deals)
//     list                     -> { deals:[{ deal, timeline, summary }], today }
//     get { id }               -> { deal, timeline, summary, shares }
//     create { deal }          -> { deal, ... }       update { id, deal }   delete { id }
//     preview { deal }         -> { timeline }        (no storage; defaults + edits)
//     samples                  -> creates 3 clearly labeled SAMPLE deals (once per account)
//     ics { id? }              -> { ics, filename }   (one deal, or every deal you can see)
//     share { id, days, lang, branding } -> client update link (signed, expiring)
//     revoke { id, shareId }   -> turns a client link off
//     draft { id, audience, lang, agent } -> status email (template; AI optional,
//                                 fact-checked, C2C_DAILY_CAP per agent per day, owner uncapped)
//     review { id?, deal?, text } -> extract dates from pasted contract text and
//                                 compare them to the deal timeline (Opus; suggestions
//                                 only; same daily cap; owner uncapped)
//   GET /api/c2c?t=<token>     -> { status }   (public, read-only, milestones only)
// Only the deal's agent (creator) and the owner can see a deal.
import { createDeal, getDeal, getDealUnchecked, updateDeal, deleteDeal, listDeals, normalizeDeal, DealError, canSee } from "../lib/c2c-store.js";
import { computeTimeline, dealSummary, DISCLAIMER } from "../lib/c2c-deadlines.js";
import { buildIcs } from "../lib/c2c-ics.js";
import { draftEmail } from "../lib/c2c-email.js";
import { reviewContract, REVIEW_TEXT_MAX } from "../lib/c2c-review.js";
import { publicStatus } from "../lib/c2c-public.js";
import { createShare, readShare, revokeShare, verifyShareToken } from "../lib/share-store.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, chicagoDay } from "../lib/present-http.js";
import { defaultDeps } from "../lib/c2c-http.js";

export const config = { maxDuration: 30 };

const str = (v, n) => String(v ?? "").trim().slice(0, n);
const shareListKey = (dealId) => `c2c:shares:${dealId}`;
const tl = (d) => computeTimeline({ contractDate: d.contractDate, closingDate: d.closingDate, overrides: d.milestones });
const view = (d, today) => { const timeline = tl(d); return { deal: d, timeline, summary: dealSummary(timeline, today, d.tasks) }; };

export function sampleDeals(today) {
  const add = (iso, n) => { const x = new Date(iso + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const base = (o) => ({ sample: true, lang: "en", notes: "SAMPLE deal for demo — not a real transaction.", ...o });
  return [
    base({ side: "listing", property: { address: "SAMPLE – 412 Example Maple Ln", city: "Woodstock", zip: "60098" }, price: 389000, earnest: 10000,
      seller: { name: "Sample Seller A" }, buyer: { name: "Sample Buyer A" }, otherAgent: { name: "Sample Coop Agent", company: "Sample Realty" },
      lender: { company: "Sample Mortgage Co." }, title: { company: "Sample Title Co." }, attorneys: { listing: { name: "Sample Attorney (Seller)" }, buyer: { name: "Sample Attorney (Buyer)" } },
      contractDate: add(today, -9), closingDate: add(today, 30), milestones: { earnest: { done: true } } }),
    base({ side: "listing", property: { address: "SAMPLE – 88 Demo Oak Ct", city: "Crystal Lake", zip: "60014" }, price: 515000, earnest: 15000,
      seller: { name: "Sample Seller B" }, buyer: { name: "Sample Buyer B" }, otherAgent: { name: "Sample Coop Agent 2", company: "Example Homes" },
      contractDate: add(today, -3), closingDate: add(today, 41) }),
    base({ side: "both", property: { address: "SAMPLE – 7 Placeholder Birch Dr", city: "McHenry", zip: "60050" }, price: 274900, earnest: 5000,
      seller: { name: "Sample Seller C" }, buyer: { name: "Sample Buyer C" },
      contractDate: add(today, -40), closingDate: add(today, 6),
      milestones: { earnest: { done: true }, attorney: { done: true }, inspection: { done: true }, appraisal: { done: true } } }),
  ];
}

export function createC2cHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    const env = deps.env || process.env;
    const today = chicagoDay(deps.now());

    if (req.method === "GET") {
      const v = verifyShareToken(env.APP_SECRET, String((req.query && req.query.t) || ""), deps.now());
      if (!v.ok) return res.status(v.reason === "expired" ? 410 : 404).json({ error: v.reason === "expired" ? "This link has expired." : "This link isn't valid.", code: v.reason });
      const cfg = deps.storageConfig();
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      const redis = deps.makeRedis(cfg);
      const rec = await readShare(redis, v.id);
      if (!rec || !rec.presentation || rec.presentation.kind !== "c2c") return res.status(404).json({ error: "This link was turned off or has expired.", code: "not_found" });
      const deal = await getDealUnchecked(redis, rec.presentation.dealId);
      if (!deal || !canSee(deal, rec.account)) return res.status(404).json({ error: "This link was turned off or has expired.", code: "not_found" });
      res.setHeader("X-Robots-Tag", "noindex");
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ status: publicStatus(deal, { today, branding: rec.presentation.branding, lang: rec.presentation.lang }), exp: rec.exp });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });

    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const action = String(body.action || "");
    const account = await gate(req, res, deps, "member");
    if (!account) return;

    try {
      if (action === "preview") {
        const d = body.deal || {};
        return res.status(200).json({ timeline: computeTimeline({ contractDate: d.contractDate, closingDate: d.closingDate, overrides: normalizeMilestones(d) }), disclaimer: DISCLAIMER, today });
      }
      const cfg = deps.storageConfig();
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      const redis = deps.makeRedis(cfg);
      const id = str(body.id, 40);

      if (action === "list") {
        const rows = (await listDeals(redis, account)).map((d) => view(d, today));
        rows.sort((a, b) => ((a.summary.next && a.summary.next.date) || "9999") < ((b.summary.next && b.summary.next.date) || "9999") ? -1 : 1);
        return res.status(200).json({ deals: rows, today, disclaimer: DISCLAIMER });
      }
      if (action === "get") {
        const d = await getDeal(redis, id, account);
        return res.status(200).json({ ...view(d, today), today, disclaimer: DISCLAIMER, shares: await dealShares(redis, d.id, deps.now()) });
      }
      if (action === "create") return res.status(200).json({ ...view(await createDeal(redis, account, body.deal || {}, deps.now()), today), today });
      if (action === "update") return res.status(200).json({ ...view(await updateDeal(redis, id, account, body.deal || {}, deps.now()), today), today });
      if (action === "delete") return res.status(200).json(await deleteDeal(redis, id, account));
      if (action === "samples") {
        const have = (await listDeals(redis, account)).filter((d) => d.sample && d.agent === account);
        if (have.length) return res.status(200).json({ deals: have.map((d) => view(d, today)), today, existing: true });
        const made = [];
        for (const s of sampleDeals(today)) made.push(view(await createDeal(redis, account, s, deps.now()), today));
        return res.status(200).json({ deals: made, today });
      }
      if (action === "ics") {
        const lang = body.lang === "es" ? "es" : "en";
        const deals = id ? [await getDeal(redis, id, account)] : await listDeals(redis, account);
        const ics = buildIcs(deals.map((d) => ({ deal: d, timeline: tl(d) })), { nowMs: deps.now(), lang });
        return res.status(200).json({ ics, filename: id ? `deadlines-${id}.ics` : "closeassist-deadlines.ics" });
      }
      if (action === "share") {
        const d = await getDeal(redis, id, account);
        const b = body.branding && typeof body.branding === "object" ? body.branding : {};
        const presentation = {
          kind: "c2c", v: 1, dealId: d.id, lang: body.lang === "es" ? "es" : "en", title: d.property.address,
          branding: publicStatus(d, { today, branding: b }).branding,
        };
        const out = await createShare(redis, { secret: env.APP_SECRET, account, presentation, days: body.days || 30, nowMs: deps.now(), newId: deps.newId });
        await redis.lpush(shareListKey(d.id), JSON.stringify({ id: out.id, exp: out.exp, lang: presentation.lang, by: account, token: out.token }));
        await redis.ltrim(shareListKey(d.id), 0, 19);
        return res.status(200).json({ id: out.id, exp: out.exp, token: out.token, path: `/deal-status.html?t=${encodeURIComponent(out.token)}` });
      }
      if (action === "revoke") {
        await getDeal(redis, id, account);
        const r = await revokeShare(redis, { id: str(body.shareId, 80), account });
        if (!r.ok) return res.status(r.reason === "not_found" ? 404 : 403).json({ error: r.reason === "not_found" ? "Link not found." : "That link isn't yours.", code: r.reason });
        return res.status(200).json({ ok: true });
      }
      if (action === "draft") {
        const d = await getDeal(redis, id, account);
        const audience = body.audience === "agent" ? "agent" : "client";
        const lang = body.lang === "es" ? "es" : "en";
        const a = body.agent || {};
        const agent = { name: str(a.name, 80), brokerage: str(a.brokerage, 120), phone: str(a.phone, 40), email: str(a.email, 120) };
        const timeline = tl(d);
        if (!deps.hasAiKey() || body.ai === false) return res.status(200).json(await draftEmail(d, timeline, { audience, lang, today, agent }));
        if (account !== "owner") {
          const used = await bumpAiCap(redis, account, today);
          if (used > deps.c2cCap()) return res.status(200).json({ ...(await draftEmail(d, timeline, { audience, lang, today, agent })), reason: "daily_cap" });
        }
        return res.status(200).json(await draftEmail(d, timeline, { audience, lang, today, agent, generate: deps.generate }));
      }
      if (action === "review") {
        const text = str(body.text, REVIEW_TEXT_MAX);
        if (!text) return res.status(400).json({ error: "Paste the contract text first.", code: "no_text" });
        const d = id ? await getDeal(redis, id, account) : dealFromBody(body);
        const timeline = tl(d);
        if (!deps.hasAiKey()) return res.status(200).json({ ok: false, reason: "ai_not_configured", disclaimer: DISCLAIMER });
        if (account !== "owner") {
          const used = await bumpAiCap(redis, account, today);
          if (used > deps.c2cCap()) return res.status(200).json({ ok: false, reason: "daily_cap", disclaimer: DISCLAIMER });
        }
        return res.status(200).json(await reviewContract({ text, deal: d, timeline, today, generateReview: deps.review }));
      }
      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof DealError) return res.status(err.status).json({ error: err.message, code: err.code });
      console.error("c2c error", err && err.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}


async function bumpAiCap(redis, account, today) {
  const key = `c2c:ai:${account}:${today}`;
  const used = await redis.incrBy(key, 1);
  if (used === 1) await redis.expire(key, 2 * 86400);
  return used;
}

function dealFromBody(body) {
  const raw = body.deal && typeof body.deal === "object" ? body.deal : {};
  let milestones = {};
  try { milestones = normalizeDeal({ property: { address: "x" }, contractDate: raw.contractDate || "2000-01-01", milestones: raw.milestones }).milestones; } catch { milestones = raw.milestones && typeof raw.milestones === "object" ? raw.milestones : {}; }
  return {
    property: { address: str(raw.property && raw.property.address, 200) },
    contractDate: str(raw.contractDate, 10),
    closingDate: str(raw.closingDate, 10),
    milestones,
  };
}

function normalizeMilestones(d) {
  try { return normalizeDeal({ property: { address: "x" }, contractDate: d.contractDate || "2000-01-01", milestones: d.milestones }).milestones; } catch { return {}; }
}

async function dealShares(redis, dealId, nowMs) {
  const rows = (await redis.lrange(shareListKey(dealId), 0, 19)).map((r) => { try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } }).filter(Boolean);
  const out = [];
  for (const r of rows) {
    if (r.exp * 1000 < nowMs) continue;
    if (!(await readShare(redis, r.id))) continue; // revoked
    out.push({ id: r.id, exp: r.exp, lang: r.lang, path: `/deal-status.html?t=${encodeURIComponent(r.token)}` });
  }
  return out;
}

export default async function handler(req, res) {
  try {
    return await createC2cHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("c2c fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
