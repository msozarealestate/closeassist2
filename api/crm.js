// CloseAssist CRM (phase 4). One function:
//   POST /api/crm { action, ... }        signed-in owner or ACTIVE agent (guests can't store leads)
//   GET  /api/crm?oh=<token>             public: open house sign-in form config
//   POST /api/crm { action:"signin", t } public: open house sign-in (honeypot + rate limits)
//   POST /api/crm?hook=<secret>          public: inbound lead webhook / email-parse stub
// The owner (broker) sees every person and assigns them; an agent sees only people assigned to them.
import {
  CrmError, BUILTIN_LISTS, matches, sortPeople, nextTaskDue, dayOf, planTasks, normalizeTasks, newId,
  csvToPeople, peopleToCsv, fullName, LOG_TYPES, TASK_TYPES, isIso, addDays, splitName, DEFAULT_STAGES, normalizePerson,
} from "../lib/crm-core.js";
import {
  getSettings, saveSettings, allPlans, logActivity, getActivity, getPerson, upsertPerson, updatePerson, assignPerson,
  deletePerson, listPeople, findDuplicate, findDuplicates, canSee, savePersonRaw, rotateHookSecret, accountForHook, cleanFilter,
} from "../lib/crm-store.js";
import { rateLimit, looksLikeSpam, signinToPerson, parseInbound, clientIp } from "../lib/crm-intake.js";
import { draftFollowUp } from "../lib/crm-ai.js";
import { autoSnapshot, refreshSnapshot, getSnapshot, snapshotAddress, sanitizeProperty, dropSnapshot } from "../lib/lead-snapshot.js";
import { fubToInput } from "../lib/crm-fub.js";
import { createShare, readShare, revokeShare, verifyShareToken, listShares } from "../lib/share-store.js";
import { listAccounts, publicAccount } from "../lib/accounts-store.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, chicagoDay } from "../lib/present-http.js";
import { defaultDeps } from "../lib/crm-http.js";
import { portalEnabled, portalSummaryFor } from "../lib/idx-portal.js";
import { aiSearchEnabled, listPlainSearches, agentAiAction } from "../lib/portal-ai-search.js";
import { alertsEnabled, alertsSummaryFor, saveSearch, getSearch, deleteSearch } from "../lib/idx-alerts.js";
import { idxEnabled } from "../lib/idx-public.js";
import { IDX_AGENTS } from "../lib/idx-agents.js";
import { getAgentActivitySummary, getContactActivity } from "../lib/idx-tracking.js";

export const config = { maxDuration: 30 };

const str = (v, n) => String(v ?? "").trim().slice(0, n);
export const CONSENT_TEXT = {
  en: "I agree that the agent and brokerage may contact me by phone, text, or email about real estate. Consent is not a condition of any purchase; message and data rates may apply; reply STOP to opt out.",
  es: "Acepto que el agente y la correduría me contacten por teléfono, mensaje de texto o correo sobre bienes raíces. El consentimiento no es condición de ninguna compra; pueden aplicar cargos de mensajes y datos; responda STOP para darse de baja.",
};

function summary(p, today) {
  const open = (p.tasks || []).filter((t) => !t.done);
  return {
    id: p.id, name: fullName(p), first: p.first, last: p.last, phones: p.phones, emails: p.emails, stage: p.stage, source: p.source, tags: p.tags,
    owner: p.owner, createdAt: p.createdAt, lastContactAt: p.lastContactAt, nextTask: nextTaskDue(p),
    overdue: open.filter((t) => t.due && t.due < today).length, dueToday: open.filter((t) => t.due === today).length,
    priceMin: p.priceMin, priceMax: p.priceMax, areas: p.areas, sample: (p.tags || []).includes("SAMPLE"),
    snap: p.snap || null, hasAddress: !!snapshotAddress(p),
  };
}

async function roster(redis) {
  const recs = await listAccounts(redis, 300);
  return [{ id: "owner", name: "Owner / Broker", status: "active" }, ...recs.map(publicAccount).filter((a) => a.status === "active").map((a) => ({ id: a.id, name: a.name || a.email, status: a.status }))];
}

async function addOpenHouseFollowUp(redis, person, { address, account, nowMs, consent, notes }) {
  const today = dayOf(nowMs);
  const s = await getSettings(redis, account);
  const tasks = person.tasks || [];
  if (consent) {
    if (s.autoPlanOpenHouse) {
      const plan = (await allPlans(redis, account)).find((p) => p.id === "open-house");
      tasks.push(...planTasks(plan, person, { start: today, address }));
    } else tasks.push({ id: newId(6), type: "call", title: `Call — open house follow-up (${address})`, due: addDays(today, 1), done: false, doneAt: null, draft: "", planId: "" });
  }
  person.tasks = normalizeTasks(tasks);
  await savePersonRaw(redis, person);
  await logActivity(redis, person.id, { ts: nowMs, type: "intake", by: "open-house", text: `Signed in at the open house: ${address}.${consent ? "" : " Did NOT consent to be contacted — no follow-up tasks were created."}${notes ? "\n" + notes : ""}` });
}

export function createCrmHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    const env = deps.env || process.env;
    const nowMs = deps.now();
    const today = chicagoDay(nowMs);
    const q = req.query || {};
    const cfg = deps.storageConfig();
    const mls = () => (deps.mlsConfig ? deps.mlsConfig() : { ok: false, zips: [] });
    const snap = (redis, person) => autoSnapshot(redis, person, { mls: mls(), nowMs });

    // ── public: open house form config ──
    if (req.method === "GET") {
      const v = verifyShareToken(env.APP_SECRET, String(q.oh || ""), nowMs);
      if (!v.ok) return res.status(v.reason === "expired" ? 410 : 404).json({ error: v.reason === "expired" ? "This sign-in page has expired." : "This sign-in page isn't valid.", code: v.reason });
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      const rec = await readShare(deps.makeRedis(cfg), v.id);
      if (!rec || rec.presentation?.kind !== "openhouse") return res.status(404).json({ error: "This sign-in page was turned off.", code: "not_found" });
      const p = rec.presentation;
      res.setHeader("X-Robots-Tag", "noindex");
      return res.status(200).json({ form: { address: p.address, city: p.city, date: p.date, lang: p.lang, branding: p.branding, sample: !!p.sample }, consent: CONSENT_TEXT });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });
    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });

    // ── public: inbound webhook (stub) ──
    if (q.hook) {
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      const redis = deps.makeRedis(cfg);
      const account = await accountForHook(redis, String(q.hook));
      if (!account) return res.status(401).json({ error: "Unknown intake key.", code: "bad_hook" });
      if (await rateLimit(redis, { formId: account, nowMs, kind: "hook" })) return res.status(429).json({ error: "Too many leads this hour.", code: "rate_limited" });
      try {
        const lead = parseInbound(body, String(q.provider || ""));
        const r = await upsertPerson(redis, { account, input: { ...lead.input, ...(lead.address ? { address: lead.address } : {}) }, by: "inbound", source: lead.source, nowMs, activity: `Inbound lead — ${lead.source}.` });
        const p = r.person;
        if (lead.message || lead.address) await logActivity(redis, p.id, { ts: nowMs, type: "intake", by: "inbound", text: [lead.address && `Property: ${lead.address}`, lead.message && `Message: ${lead.message}`].filter(Boolean).join("\n") });
        if (r.created) { p.tasks = normalizeTasks([...(p.tasks || []), { type: "call", title: `Call new ${lead.source} lead`, due: today }]); await savePersonRaw(redis, p); }
        await snap(redis, p);
        return res.status(200).json({ ok: true, created: r.created, merged: r.merged });
      } catch (e) {
        if (e instanceof CrmError) return res.status(e.status).json({ error: e.message, code: e.code });
        console.error("crm hook error", e && e.message);
        return res.status(500).json({ error: "Something went wrong.", code: "error" });
      }
    }

    // ── public: open house sign-in ──
    if (body.action === "signin") {
      const v = verifyShareToken(env.APP_SECRET, String(body.t || ""), nowMs);
      if (!v.ok) return res.status(v.reason === "expired" ? 410 : 404).json({ error: "This sign-in page isn't valid anymore.", code: v.reason });
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      const redis = deps.makeRedis(cfg);
      const spam = looksLikeSpam(body, nowMs);
      if (spam) return res.status(200).json({ ok: true }); // look successful to bots; store nothing
      const limited = await rateLimit(redis, { ip: clientIp(req), formId: v.id, nowMs });
      if (limited) return res.status(429).json({ error: "Too many sign-ins from this device. Please wait a few minutes.", code: "rate_limited" });
      const rec = await readShare(redis, v.id);
      if (!rec || rec.presentation?.kind !== "openhouse") return res.status(404).json({ error: "This sign-in page was turned off.", code: "not_found" });
      try {
        const oh = rec.presentation;
        const lang = body.lang === "es" ? "es" : "en";
        const s = signinToPerson(body, { address: oh.address, consentText: CONSENT_TEXT[lang] });
        if (oh.sample) s.input.tags.push("SAMPLE");
        const source = `Open House – ${oh.address}`;
        const r = await upsertPerson(redis, { account: rec.account, input: { ...s.input, consent: s.consent || undefined }, by: "open-house", source, nowMs, activity: `Added from the open house sign-in — ${oh.address}.` });
        await addOpenHouseFollowUp(redis, r.person, { address: oh.address, account: rec.account, nowMs, consent: !!s.consent, notes: s.notes });
        await snap(redis, r.person);
        return res.status(200).json({ ok: true });
      } catch (e) {
        if (e instanceof CrmError) return res.status(e.status).json({ error: e.message, code: e.code });
        console.error("crm signin error", e && e.message);
        return res.status(500).json({ error: "Something went wrong.", code: "error" });
      }
    }

    // ── public: website lead form (public/lead.html) → built-in CRM ──
    // Routed to the agent named by a signed form token when present, else to the owner/broker for routing.
    if (body.action === "lead") {
      if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
      const redis = deps.makeRedis(cfg);
      if (looksLikeSpam(body, nowMs)) return res.status(200).json({ ok: true });
      let account = "owner", formId = "site";
      if (body.t) {
        const v = verifyShareToken(env.APP_SECRET, String(body.t), nowMs);
        const rec = v.ok ? await readShare(redis, v.id) : null;
        if (rec && rec.presentation?.kind === "openhouse") { account = rec.account; formId = v.id; }
      }
      if (await rateLimit(redis, { ip: clientIp(req), formId, nowMs })) return res.status(429).json({ error: "Too many requests. Please wait a few minutes.", code: "rate_limited" });
      try {
        const lang = body.lang === "es" ? "es" : "en";
        const s = signinToPerson({ ...body, consent: body.consent }, { consentText: CONSENT_TEXT[lang] });
        s.input.tags = s.input.tags.filter((t) => t !== "Open House").concat(["Website"]);
        const source = str(body.source, 60).replace(/[^\w .,&'()\-–]/g, "") || "Website – home value page";
        const r = await upsertPerson(redis, { account, input: { ...s.input, address: str(body.propertyAddress, 160), consent: s.consent || undefined }, by: "website", source, nowMs, activity: `Website lead — ${source}.` });
        const msg = str(body.message, 800);
        if (msg) await logActivity(redis, r.person.id, { ts: nowMs, type: "intake", by: "website", text: `Message: ${msg}` });
        if (s.consent) { r.person.tasks = normalizeTasks([...(r.person.tasks || []), { type: "call", title: "Call new website lead", due: today }]); await savePersonRaw(redis, r.person); }
        await snap(redis, r.person);
        return res.status(200).json({ ok: true });
      } catch (e) {
        if (e instanceof CrmError) return res.status(e.status).json({ error: e.message, code: e.code });
        console.error("crm lead error", e && e.message);
        return res.status(500).json({ error: "Something went wrong.", code: "error" });
      }
    }

    // ── signed-in ──
    const action = String(body.action || "");
    const account = await gate(req, res, deps, "member");
    if (!account) return;
    if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);
    const isOwner = account === "owner";
    const id = str(body.id, 40);

    try {
      if (action === "bootstrap") {
        const settings = await getSettings(redis, account);
        const fub = deps.fub ? deps.fub(req, res, account) : { connected: false };
        const team = await roster(redis);
        const meName = isOwner ? "Owner / Broker" : (team.find((a) => a.id === account)?.name || account);
        return res.status(200).json({
          me: account, meName, isOwner, today, settings: { ...settings, hookHash: undefined }, plans: await allPlans(redis, account), builtinLists: BUILTIN_LISTS,
          agents: isOwner ? team : [{ id: account, name: meName }], fub: { connected: !!fub.connected, sync: settings.fubSync }, consent: CONSENT_TEXT,
          idxAlerts: alertsEnabled(env) || portalEnabled(env), idxPortal: portalEnabled(env), idxTracking: idxEnabled(env),
        });
      }

      if (action === "list") {
        const settings = await getSettings(redis, account);
        let filter = cleanFilter(body.filter || {});
        if (body.listId) {
          const l = BUILTIN_LISTS.find((x) => x.id === body.listId) || settings.lists.find((x) => x.id === body.listId);
          if (l) filter = { ...cleanFilter(l.filter), ...filter };
        }
        const all = await listPeople(redis, account);
        const rows = sortPeople(all.filter((p) => matches(p, filter, { nowMs })), String(body.sort || "recent"));
        const counts = {}; for (const p of all) counts[p.stage] = (counts[p.stage] || 0) + 1;
        const listCounts = {}; for (const l of [...BUILTIN_LISTS, ...settings.lists]) listCounts[l.id] = all.filter((p) => matches(p, cleanFilter(l.filter), { nowMs })).length;
        const limit = Math.min(500, Math.max(1, Number(body.limit) || 200));
        return res.status(200).json({ people: rows.slice(0, limit).map((p) => summary(p, today)), total: rows.length, all: all.length, counts, listCounts, today });
      }

      if (action === "get") {
        const p = await getPerson(redis, id, account);
        return res.status(200).json({ person: p, activity: await getActivity(redis, id), today });
      }

      if (action === "create") {
        const settings = await getSettings(redis, account);
        const owner = isOwner && body.assignTo ? str(body.assignTo, 40) : account;
        // The add-person form sends emails/phones as a comma-separated string
        // (readForm). Normalize the same way upsert does, then check every
        // matching person — not just the first key — so a mixed payload can't
        // slip past this probe and steal another agent's dedupe index.
        let hits = [];
        try { hits = await findDuplicates(redis, normalizePerson(body.person || {}, null, { stages: settings.stages })); } catch (e) { if (!(e instanceof CrmError)) throw e; }
        if (hits.some((p) => !canSee(p, account))) return res.status(409).json({ error: "This person is already in the CRM and assigned to another agent. Ask the broker to reassign them.", code: "duplicate_other_agent" });
        const r = await upsertPerson(redis, { account: owner, input: body.person || {}, by: account, nowMs, stages: settings.stages, activity: `Added by hand${body.person?.source ? ` — source: ${body.person.source}` : ""}.` });
        await snap(redis, r.person);
        return res.status(200).json({ person: r.person, created: r.created, merged: r.merged });
      }

      if (action === "update") {
        const patch = { ...(body.person || {}) }; delete patch.tasks; delete patch.snap; delete patch.property;
        const before = await getPerson(redis, id, account);
        const after = await updatePerson(redis, id, account, patch, { by: account, nowMs });
        // address changed -> the old card describes a different home
        if (snapshotAddress(before)?.address !== snapshotAddress(after)?.address) { if (snapshotAddress(after)) await snap(redis, after); else await dropSnapshot(redis, after); }
        return res.status(200).json({ person: await getPerson(redis, id, account) });
      }

      if (action === "delete") return res.status(200).json(await deletePerson(redis, id, account));

      // ── listing alerts (saved searches) for a client — IDX_ALERTS_ENABLED ──
      // The agent can set up a search for a client; email only goes out once
      // the client has opted in themselves (lib/idx-alerts.js emailStatus).
      if (action.startsWith("idxAlerts") || action.startsWith("idxSearch")) {
        if (!alertsEnabled(env) && !portalEnabled(env)) return res.status(404).json({ error: "Listing alerts aren't turned on.", code: "alerts_off" });
        const p = await getPerson(redis, id, account);
        if (action === "idxSearchSave") {
          const input = body.search || {};
          let prev = null;
          if (input.id) { prev = await getSearch(redis, input.id); if (!prev || prev.personId !== p.id) return res.status(404).json({ error: "Saved search not found.", code: "not_found" }); }
          const s = await saveSearch(redis, { personId: p.id, input: { filters: input.filters, name: input.name, frequency: input.frequency, ...(prev ? {} : { agent: input.agent }) }, by: account, nowMs, prev });
          await logActivity(redis, p.id, { ts: nowMs, type: "alert", by: account, text: `${prev ? "Updated" : "Created"} saved search “${s.name}” (${s.frequency}).` });
        } else if (action === "idxSearchDelete") {
          const s = await getSearch(redis, str(body.searchId, 30));
          if (!s || s.personId !== p.id) return res.status(404).json({ error: "Saved search not found.", code: "not_found" });
          await deleteSearch(redis, s);
          await logActivity(redis, p.id, { ts: nowMs, type: "alert", by: account, text: `Deleted saved search “${s.name}”.` });
        } else if (action === "idxAlertsInstant") {
          p.idxAlerts = { ...(p.idxAlerts || {}), instantFavorites: !!body.on };
          p.updatedAt = nowMs;
          await savePersonRaw(redis, p);
        } else if (action !== "idxAlerts") return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
        const fresh = await getPerson(redis, id, account);
        const alerts = { ...(await alertsSummaryFor(redis, fresh, env)), ...(portalEnabled(env) ? { homes: await portalSummaryFor(redis, fresh) } : {}) };
        if (aiSearchEnabled(env)) alerts.plainSearches = await listPlainSearches(redis, fresh.id);
        return res.status(200).json({ alerts });
      }

      // ── home-search site activity (lib/idx-tracking.js) ──
      // Member-gated like every CRM read above; guests never reach here.
      // An agent sees only their own /homes page; the owner sees every page.
      if (action === "idxActivity" || action === "idxContactActivity") {
        const pages = Object.values(IDX_AGENTS).filter((a) => isOwner || a.account === account);
        if (action === "idxActivity") {
          const summaries = [];
          for (const a of pages) {
            summaries.push({
              slug: a.slug, name: a.name,
              d7: await getAgentActivitySummary(redis, a.slug, { days: 7, nowMs }),
              d30: await getAgentActivitySummary(redis, a.slug, { days: 30, nowMs }),
            });
          }
          return res.status(200).json({ activity: summaries[0] || null, pages: summaries });
        }
        const p = await getPerson(redis, id, account);   // visibility gate
        const merged = { listingsViewed: [], searches: [], totalViews: 0, totalSearches: 0, lastAt: null };
        for (const a of Object.values(IDX_AGENTS)) {
          const act = await getContactActivity(redis, a.slug, p.id, { nowMs });
          merged.listingsViewed.push(...act.listingsViewed.map((l) => ({ ...l, agentSlug: a.slug })));
          merged.searches.push(...act.searches);
          merged.totalViews += act.totalViews;
          merged.totalSearches += act.totalSearches;
          if (act.lastAt && (!merged.lastAt || act.lastAt > merged.lastAt)) merged.lastAt = act.lastAt;
        }
        merged.listingsViewed.sort((x, y) => y.lastAt - x.lastAt);
        merged.searches.sort((x, y) => y.ts - x.ts);
        merged.searches = merged.searches.slice(0, 30);
        return res.status(200).json({ searchActivity: merged });
      }

      if (action === "assign") {
        if (!isOwner) return res.status(403).json({ error: "Only the owner/broker can assign leads.", code: "owner_only" });
        const to = str(body.to, 40);
        const ok = (await roster(redis)).some((a) => a.id === to);
        if (!ok) return res.status(400).json({ error: "Pick an active agent.", code: "bad_agent" });
        const ids = (Array.isArray(body.ids) ? body.ids : [id]).map((x) => str(x, 40)).filter(Boolean).slice(0, 200);
        const out = []; for (const pid of ids) out.push((await assignPerson(redis, pid, to, { by: account, nowMs })).id);
        return res.status(200).json({ ok: true, assigned: out.length });
      }

      if (action === "log") {
        const type = LOG_TYPES.includes(body.type) ? body.type : "note";
        const p = await getPerson(redis, id, account);
        const text = str(body.text, 4000);
        if (type === "note" && !text) return res.status(400).json({ error: "Write the note first.", code: "empty" });
        const labels = { call: "Call logged", text: "Text logged", email: "Email logged", note: "Note" };
        const outcome = str(body.outcome, 40);
        const a = await logActivity(redis, id, { ts: nowMs, type, by: account, text: `${labels[type]}${outcome ? ` (${outcome})` : ""}${text ? ": " + text : ""}` });
        if (type !== "note") p.lastContactAt = nowMs;
        if (body.taskId) p.tasks = p.tasks.map((t) => (t.id === body.taskId ? { ...t, done: true, doneAt: nowMs } : t));
        p.updatedAt = nowMs;
        await savePersonRaw(redis, p);
        return res.status(200).json({ person: p, activity: a });
      }

      if (action === "task") {
        const p = await getPerson(redis, id, account);
        const t = body.task || {};
        if (body.taskId) {
          p.tasks = normalizeTasks(p.tasks.map((x) => (x.id === body.taskId ? { ...x, ...(t.title !== undefined ? { title: t.title } : {}), ...(t.due !== undefined ? { due: t.due } : {}), ...(t.type !== undefined ? { type: t.type } : {}), ...(t.done !== undefined ? { done: !!t.done, doneAt: t.done ? nowMs : null } : {}) } : x)));
          if (t.remove) p.tasks = p.tasks.filter((x) => x.id !== body.taskId);
          if (t.done) await logActivity(redis, id, { ts: nowMs, type: "task", by: account, text: `Task done: ${(p.tasks.find((x) => x.id === body.taskId) || {}).title || ""}` });
        } else {
          if (!str(t.title, 160)) return res.status(400).json({ error: "Give the task a title.", code: "empty" });
          p.tasks = normalizeTasks([...p.tasks, { type: TASK_TYPES.includes(t.type) ? t.type : "todo", title: t.title, due: isIso(t.due) ? t.due : today, draft: str(t.draft, 2000) }]);
          await logActivity(redis, id, { ts: nowMs, type: "task", by: account, text: `Task added: ${str(t.title, 160)}${isIso(t.due) ? ` (due ${t.due})` : ""}` });
        }
        p.updatedAt = nowMs;
        await savePersonRaw(redis, p);
        return res.status(200).json({ person: p });
      }

      if (action === "applyPlan") {
        const p = await getPerson(redis, id, account);
        const plan = (await allPlans(redis, account)).find((x) => x.id === body.planId);
        if (!plan) return res.status(404).json({ error: "Action plan not found.", code: "not_found" });
        const start = isIso(body.start) ? body.start : today;
        const add = planTasks(plan, p, { start, agentName: str(body.agentName, 80), address: p.source?.startsWith("Open House – ") ? p.source.slice(13) : "" });
        p.tasks = normalizeTasks([...p.tasks, ...add]);
        p.updatedAt = nowMs;
        await savePersonRaw(redis, p);
        await logActivity(redis, id, { ts: nowMs, type: "plan", by: account, text: `Action plan started: ${plan.name.en} (${add.length} tasks from ${start}). Nothing is sent automatically.` });
        return res.status(200).json({ person: p, added: add.length });
      }

      if (action === "today") {
        const scope = isOwner && body.all ? "owner" : null;
        const people = (await listPeople(redis, account)).filter((p) => scope || p.owner === account);
        const tasks = [];
        for (const p of people) for (const t of p.tasks || []) if (!t.done && t.due && t.due <= today) tasks.push({ person: { id: p.id, name: fullName(p), phones: p.phones, emails: p.emails, stage: p.stage, owner: p.owner, consent: p.consent ? true : !(p.tags || []).includes("No contact consent") }, task: t, overdue: t.due < today });
        tasks.sort((a, b) => (a.task.due < b.task.due ? -1 : a.task.due > b.task.due ? 1 : TASK_TYPES.indexOf(a.task.type) - TASK_TYPES.indexOf(b.task.type)));
        const counts = { call: 0, text: 0, email: 0, todo: 0, showing: 0 }; for (const x of tasks) counts[x.task.type]++;
        return res.status(200).json({ tasks, counts, today });
      }

      if (action === "settings") {
        const s = await saveSettings(redis, account, { ...(body.settings || {}), hookHash: undefined });
        return res.status(200).json({ settings: { ...s, hookHash: undefined } });
      }

      if (action === "hook") {
        const secret = await rotateHookSecret(redis, account);
        return res.status(200).json({ secret, path: `/api/crm?hook=${secret}` });
      }

      if (action === "ohCreate") {
        const address = str(body.address, 140);
        if (!address) return res.status(400).json({ error: "Add the listing address.", code: "no_address" });
        const b = body.branding && typeof body.branding === "object" ? body.branding : {};
        const clean = (v, n) => str(v, n);
        const presentation = {
          kind: "openhouse", v: 1, title: address, address, city: clean(body.city, 60), date: isIso(body.date) ? body.date : "", lang: body.lang === "es" ? "es" : "en", sample: !!body.sample,
          branding: {
            brokerage: clean(b.brokerage, 120), agentName: clean(b.agentName, 80), agentPhone: clean(b.agentPhone, 40), agentEmail: clean(b.agentEmail, 120),
            primary: /^#[0-9a-fA-F]{6}$/.test(b.primary || "") ? b.primary : "", accent: /^#[0-9a-fA-F]{6}$/.test(b.accent || "") ? b.accent : "",
            logo: /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(b.logo || "") && b.logo.length < 300000 ? b.logo : "",
          },
        };
        const out = await createShare(redis, { secret: env.APP_SECRET, account, presentation, days: body.days || 14, nowMs, newId: deps.newId });
        return res.status(200).json({ id: out.id, exp: out.exp, token: out.token, path: `/open-house.html?t=${encodeURIComponent(out.token)}` });
      }
      if (action === "ohList") {
        const rows = (await listShares(redis, account)).filter((r) => r.kind === "openhouse" && r.exp * 1000 > nowMs);
        const live = []; for (const r of rows) if (await readShare(redis, r.id)) live.push(r);
        return res.status(200).json({ forms: live });
      }
      if (action === "ohRevoke") {
        const r = await revokeShare(redis, { id: str(body.formId, 80), account });
        if (!r.ok) return res.status(r.reason === "not_found" ? 404 : 403).json({ error: "Sign-in page not found.", code: r.reason });
        return res.status(200).json({ ok: true });
      }

      if (action === "import") {
        const settings = await getSettings(redis, account);
        const { people, skipped } = csvToPeople(String(body.csv || "").slice(0, 3_000_000), { stages: settings.stages });
        let created = 0, merged = 0, conflicts = 0, cards = 0;
        for (const p of people) {
          try {
            const hits = await findDuplicates(redis, p);
            if (hits.some((h) => !canSee(h, account))) { conflicts++; continue; }
            const r = await upsertPerson(redis, { account, input: p, by: account, nowMs, stages: settings.stages, activity: "Imported from CSV." });
            r.created ? created++ : merged++;
            if (cards < 100 && snapshotAddress(r.person)) { cards++; await snap(redis, r.person); } // the rest build on first open
          } catch (e) {
            if (e instanceof CrmError && (e.code === "duplicate_other_agent" || e.code === "duplicate")) { conflicts++; continue; }
            throw e;
          }
        }
        return res.status(200).json({ created, merged, conflicts, skipped });
      }
      if (action === "export") {
        const people = sortPeople(await listPeople(redis, account), "name");
        const names = {}; if (isOwner) for (const a of await roster(redis)) names[a.id] = a.name;
        return res.status(200).json({ csv: peopleToCsv(people, { agentNames: names }), filename: `closeassist-crm-${today}.csv`, count: people.length });
      }
      if (action === "deviceImport") {
        // Contacts from the in-app on-device CRM (localStorage ca_crm_v1).
        const settings = await getSettings(redis, account);
        const map = { New: "Lead", Contacted: "Lead", Qualified: "Active", Showing: "Active", "Under Contract": "Under Contract", Closed: "Closed", "Past Client": "Past Client", Lost: "Trash" };
        let created = 0, merged = 0, skipped = 0;
        for (const c of (Array.isArray(body.contacts) ? body.contacts : []).slice(0, 2000)) {
          try {
            const input = { first: c.firstName, last: c.lastName, phones: [c.phone], emails: [c.email], source: c.source, stage: settings.stages.includes(map[c.stage]) ? map[c.stage] : settings.stages[0], tags: c.tags, address: c.address, lang: c.language, side: c.side === "seller" ? "seller" : c.side === "both" ? "both" : "buyer" };
            const dup = await findDuplicate(redis, { emails: [String(c.email || "").trim().toLowerCase()].filter(Boolean), phones: [String(c.phone || "").replace(/\D/g, "").slice(-10)].filter((x) => x.length >= 7) });
            if (dup && !canSee(dup, account)) { skipped++; continue; }
            const r = await upsertPerson(redis, { account, input, by: account, nowMs, stages: settings.stages, activity: "Moved from the on-device CRM." });
            if (r.created) {
              const notes = (Array.isArray(c.notes) ? c.notes : []).slice(0, 50);
              for (const n of notes.reverse()) await logActivity(redis, r.person.id, { ts: Date.parse(n.ts) || nowMs, type: "note", by: account, text: String(n.text || n.body || "").slice(0, 2000) });
              const tasks = (Array.isArray(c.tasks) ? c.tasks : []).map((t) => ({ type: "todo", title: t.title || t.text, due: String(t.due || "").slice(0, 10), done: !!t.done }));
              if (tasks.length) { r.person.tasks = normalizeTasks(tasks); await savePersonRaw(redis, r.person); }
              created++;
            } else merged++;
          } catch { skipped++; }
        }
        return res.status(200).json({ created, merged, skipped });
      }

      if (action === "draft") {
        const p = await getPerson(redis, id, account);
        const channel = body.channel === "email" ? "email" : "text";
        const a = body.agent || {};
        const agent = { name: str(a.name, 80), phone: str(a.phone, 40), email: str(a.email, 120), brokerage: str(a.brokerage, 120) };
        if (!deps.hasAiKey() || body.ai === false) return res.status(200).json(await draftFollowUp(p, { channel, agent }));
        if (!isOwner) {
          const key = `crm:ai:${account}:${today}`;
          const used = await redis.incrBy(key, 1);
          if (used === 1) await redis.expire(key, 2 * 86400);
          if (used > deps.crmCap()) return res.status(200).json({ ...(await draftFollowUp(p, { channel, agent })), reason: "daily_cap" });
        }
        return res.status(200).json(await draftFollowUp(p, { channel, agent, generate: deps.generate }));
      }

      // ── lead snapshot card ──
      if (action === "snapshot") {
        const p = await getPerson(redis, id, account);
        const where = snapshotAddress(p);
        if (!where) return res.status(200).json({ snapshot: null, reason: "no_address" });
        let s = await getSnapshot(redis, id);
        if (!s || s.address !== where.address || s.v !== 1) s = await refreshSnapshot(redis, p, { mls: mls(), nowMs });
        return res.status(200).json({ snapshot: s, property: p.property || {} });
      }
      if (action === "snapshotRefresh") {
        const p = await getPerson(redis, id, account);
        if (!snapshotAddress(p)) return res.status(200).json({ snapshot: null, reason: "no_address" });
        if (body.property !== undefined) { p.property = sanitizeProperty(body.property); p.updatedAt = nowMs; await savePersonRaw(redis, p); }
        const a = body.agent || {};
        const agent = { name: str(a.name, 80), phone: str(a.phone, 40), email: str(a.email, 120), brokerage: str(a.brokerage, 120) };
        let ai = null, capped = false;
        if (body.ai !== false && deps.hasAiKey()) {
          if (!isOwner) {
            const key = `crm:sai:${account}:${today}`;
            const used = await redis.incrBy(key, 1);
            if (used === 1) await redis.expire(key, 2 * 86400);
            if (used > deps.snapshotCap()) capped = true;
          }
          if (!capped) ai = { generate: deps.generate };
        }
        const s = await refreshSnapshot(redis, p, { mls: mls(), nowMs, ai, agent });
        if (capped && s.suggestion.source === "template") s.suggestion.reason = "daily_cap";
        return res.status(200).json({ snapshot: s, property: p.property || {} });
      }

      if (action === "fubSync") {
        const settings = await getSettings(redis, account);
        if (!settings.fubSync) return res.status(200).json({ skipped: true, reason: "sync_off" });
        const fub = deps.fub ? deps.fub(req, res, account) : { connected: false };
        if (!fub.connected) return res.status(200).json({ skipped: true, reason: "not_connected" });
        const mine = (await listPeople(redis, account)).filter((p) => p.owner === account);
        let pushed = 0, pulled = 0, merged = 0, errors = 0;
        for (const p of mine.filter((x) => !x.fub?.id && x.stage !== "Trash" && (x.emails.length || x.phones.length)).slice(0, 50)) {
          const r = await fub.client.pushPerson(p);
          if (r.ok && r.data?.id) { p.fub = { id: r.data.id, syncedAt: nowMs }; await savePersonRaw(redis, p); await logActivity(redis, p.id, { ts: nowMs, type: "fub", by: account, text: "Sent to Follow Up Boss." }); pushed++; } else errors++;
        }
        const rr = await fub.client.recentPeople(50);
        if (rr.ok) for (const fp of rr.data?.people || []) {
          try {
            const input = fubToInput(fp);
            const dup = await findDuplicate(redis, { emails: input.emails.map((e) => String(e).toLowerCase()), phones: input.phones.map((x) => String(x).replace(/\D/g, "").slice(-10)) });
            if (dup && !canSee(dup, account)) continue;
            const r = await upsertPerson(redis, { account, input, by: "fub", source: fp.source ? `FUB – ${String(fp.source).slice(0, 60)}` : "Follow Up Boss", nowMs, activity: "Pulled from Follow Up Boss." });
            if (!r.person.fub?.id) { r.person.fub = { id: fp.id, syncedAt: nowMs }; await savePersonRaw(redis, r.person); }
            r.created ? pulled++ : merged++;
          } catch { errors++; }
        } else errors++;
        return res.status(200).json({ pushed, pulled, merged, errors });
      }

      if (action === "idxAiAdjust" || action === "idxAiSave" || action === "idxAiList") {
        if (!aiSearchEnabled(env)) return res.status(404).json({ error: "Not found.", code: "not_found" });
        const p = await getPerson(redis, id, account);
        await agentAiAction({ redis, person: p, account, action, body, nowMs });
        const freshAi = await getPerson(redis, id, account);
        const alertsAi = { ...(await alertsSummaryFor(redis, freshAi, env)), ...(portalEnabled(env) ? { homes: await portalSummaryFor(redis, freshAi) } : {}), plainSearches: await listPlainSearches(redis, freshAi.id) };
        return res.status(200).json({ alerts: alertsAi });
      }

      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof CrmError) return res.status(err.status).json({ error: err.message, code: err.code });
      console.error("crm error", err && err.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createCrmHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("crm fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
