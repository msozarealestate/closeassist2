// Showing Tour Planner (agent-facing). OFF unless TOUR_PLANNER_ENABLED.
//   POST /api/tours { action: "bootstrap" | "search" | "people" | "plan" |
//                     "save" | "list" | "get" | "delete" | "share" | "revoke" }
//   GET  /api/tours?token=<share token>   -> public, read-only tour view
// Listings come ONLY from the local MRED replica and ONLY when they are
// IDX-displayable (lib/idx-public.js) — same eligibility as the public
// search, so expired/withdrawn/opted-out homes can never enter a tour.
// No AI is used anywhere in this file. Drive times are distance estimates
// (lib/tour-core.js) and are labeled as such in every response.
import { tourEnabled, cleanStops, planRoute, buildSchedule, parseStartTime, DRIVE_MODEL_NOTE, MAX_STOPS } from "../lib/tour-core.js";
import { createTour, getTour, getTourUnchecked, listTours, deleteTour, newTourId } from "../lib/tour-store.js";
import { displayableCached, syncInfo, findListing, toDetail, search, notices } from "../lib/idx-public.js";
import { idxAgent } from "../lib/idx-agents.js";
import { getPerson, listPeople, logActivity } from "../lib/crm-store.js";
import { CrmError } from "../lib/crm-core.js";
import { createShare, readShare, revokeShare, verifyShareToken } from "../lib/share-store.js";
import { gate, readBody, defaultDeps, chicagoDay } from "../lib/present-http.js";
import { showingtimeEnabled, cleanConnection, buildRequestPayload, buildTourIcs, SHOWINGTIME_URL, REQUEST_STATUSES } from "../lib/showingtime.js";
import { getConnection, saveConnection, deleteConnection, getRequests, saveRequests } from "../lib/st-store.js";

export const config = { maxDuration: 20 };

const s = (v, n) => String(v ?? "").slice(0, n);
// CRM people store first/last (lib/crm-core normalizePerson), not `name`.
const personDisplayName = (p) => [p && p.first, p && p.last].filter(Boolean).join(" ") || (p && p.name) || "";
const validDate = (v, fallback) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : fallback);

function snapshot(detail) {
  return {
    listingId: detail.id,
    street: detail.street || "", city: detail.city || "", state: detail.state || "IL", zip: detail.zip || "",
    price: detail.price ?? null, beds: detail.beds ?? null, baths: detail.baths ?? null,
    office: detail.office || "", lat: detail.lat ?? null, lng: detail.lng ?? null,
  };
}

async function resolveStops(deps, redis, listingIds) {
  const m = deps.mlsConfig();
  const info = await syncInfo(redis);
  const recs = await displayableCached(redis, m.zips || [], { stamp: info.updatedAt, nowMs: deps.now() });
  const stops = [], missing = [];
  for (const id of listingIds) {
    const hit = findListing(recs, id);
    if (!hit) { missing.push(String(id)); continue; }
    stops.push(snapshot(toDetail(hit.c, hit.photos)));
  }
  return { stops, missing };
}

function planFromStops(stops, body, nowMs) {
  const { stops: clean, unroutable } = cleanStops(stops);
  const ordered = planRoute(clean, { startId: s(body.startId, 40) || undefined });
  const schedule = buildSchedule(ordered, {
    startTime: parseStartTime(body.startTime),
    minutesPerShowing: body.minutesPerShowing,
  });
  return { schedule, unroutable: unroutable.map((x) => x.listingId) };
}

export function publicTourView(tour) {
  const agent = idxAgent("miguel-soza");
  const n = notices({ agent: { email: "", dmcaEmail: "" }, updatedAt: tour.updatedAt, zips: [] });
  return {
    kind: "tour-view",
    title: tour.title,
    date: tour.date,
    startTime: tour.startTime,
    endTime: tour.endTime,
    minutesPerShowing: tour.minutesPerShowing,
    driveMinutes: tour.driveMinutes,
    driveNote: DRIVE_MODEL_NOTE,
    personName: tour.personName || "",
    agentName: tour.agentName || "",
    agentBrokerage: tour.agentBrokerage || "",
    stops: (tour.stops || []).map((st, i) => ({
      n: i + 1, arriveAt: st.arriveAt, departAt: st.departAt, legMinutes: st.legMinutes || 0,
      street: st.street, city: st.city, state: st.state, zip: st.zip,
      price: st.price, beds: st.beds, baths: st.baths, office: st.office, listingId: st.listingId,
    })),
    notices: { source: n.source, basedOn: n.basedOn, variousParticipants: n.variousParticipants },
  };
}

export function createToursHandler(deps) {
  return async function handler(req, res) {
    const env = deps.env || process.env;
    res.setHeader("Cache-Control", "no-store");
    if (!tourEnabled(env)) return res.status(404).json({ error: "Not found.", code: "not_found" });
    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: "Storage isn't connected.", code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);
    const nowMs = deps.now();

    // ── public share view (signed token, no login) ──
    if (req.method === "GET") {
      const v = verifyShareToken(env.APP_SECRET, String((req.query || {}).token || ""), nowMs);
      if (!v.ok) return res.status(404).json({ error: "This link isn't valid anymore.", code: "bad_link" });
      const rec = await readShare(redis, v.id);
      if (!rec || !rec.presentation || rec.presentation.kind !== "tour") return res.status(404).json({ error: "This link isn't valid anymore.", code: "bad_link" });
      const tour = await getTourUnchecked(redis, rec.presentation.tourId);
      if (!tour) return res.status(404).json({ error: "This tour isn't available anymore.", code: "bad_link" });
      return res.status(200).json(publicTourView(tour));
    }
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });

    const account = await gate(req, res, deps, "member");
    if (!account) return;   // gate already responded
    const body = readBody(req) || {};
    const action = String(body.action || "");

    try {
      if (action === "bootstrap") {
        return res.status(200).json({ enabled: true, account, driveNote: DRIVE_MODEL_NOTE, maxStops: MAX_STOPS });
      }

      if (action === "search") {
        const m = deps.mlsConfig();
        const info = await syncInfo(redis);
        const recs = await displayableCached(redis, m.zips || [], { stamp: info.updatedAt, nowMs });
        const out = search(recs, body.query || {}, { pageSize: 60 });
        const byId = new Map(recs.map((x) => [String(x.c.listingId), x]));
        const results = [];
        let noCoords = 0;
        for (const card of out.results) {
          const hit = byId.get(String(card.id));
          // toDetail nulls the coordinates when the seller withheld the
          // address — those homes can't be routed and aren't offered.
          const d = hit ? toDetail(hit.c, hit.photos) : null;
          if (!d || d.lat === null || d.lng === null) { noCoords++; continue; }
          results.push({ ...card, lat: d.lat, lng: d.lng });
        }
        return res.status(200).json({ results, total: out.total, noCoords });
      }

      if (action === "people") {
        const people = await listPeople(redis, account);
        return res.status(200).json({ people: people.map((p) => ({ id: p.id, name: personDisplayName(p) })) });
      }

      if (action === "plan") {
        const ids = Array.isArray(body.listingIds) ? body.listingIds.map((x) => s(x, 40)).filter(Boolean).slice(0, MAX_STOPS) : [];
        if (!ids.length) return res.status(400).json({ error: "Pick at least one home first.", code: "no_stops" });
        const { stops, missing } = await resolveStops(deps, redis, ids);
        if (!stops.length) return res.status(400).json({ error: "None of those homes are available for showings right now.", code: "no_stops" });
        const { schedule, unroutable } = planFromStops(stops, body, nowMs);
        return res.status(200).json({ schedule, missing, unroutable, driveNote: DRIVE_MODEL_NOTE });
      }

      if (action === "save") {
        const ids = Array.isArray(body.listingIds) ? body.listingIds.map((x) => s(x, 40)).filter(Boolean).slice(0, MAX_STOPS) : [];
        if (!ids.length) return res.status(400).json({ error: "Pick at least one home first.", code: "no_stops" });
        let person = null;
        if (body.personId) {
          try { person = await getPerson(redis, String(body.personId), account); } catch (e) { if (!(e instanceof CrmError)) throw e; }
          if (!person) return res.status(400).json({ error: "That CRM contact isn't available on your account.", code: "bad_person" });
        }
        const { stops, missing } = await resolveStops(deps, redis, ids);
        if (!stops.length) return res.status(400).json({ error: "None of those homes are available for showings right now.", code: "no_stops" });
        const { schedule, unroutable } = planFromStops(stops, body, nowMs);
        const agent = idxAgent("miguel-soza");
        const tour = {
          id: newTourId(),
          account,
          personId: person ? person.id : null,
          personName: person ? personDisplayName(person) : "",
          title: s(body.title, 120) || `Showing tour — ${validDate(body.date, chicagoDay(nowMs))}`,
          date: validDate(body.date, chicagoDay(nowMs)),
          startTime: schedule.startTime,
          minutesPerShowing: schedule.minutesPerShowing,
          endTime: schedule.endTime,
          driveMinutes: schedule.driveMinutes,
          stops: schedule.stops,
          agentName: account === "owner" && agent ? agent.name : "",
          agentBrokerage: account === "owner" && agent ? agent.brokerage : "",
          createdAt: nowMs, updatedAt: nowMs,
        };
        await createTour(redis, tour);
        if (person) {
          await logActivity(redis, person.id, {
            type: "tour", by: account, ts: nowMs,
            text: `Showing tour planned for ${tour.date}: ${tour.stops.length} home${tour.stops.length === 1 ? "" : "s"}, ${tour.startTime}–${tour.endTime} (${tour.stops.map((x) => x.street || x.city).join("; ")}).`,
          });
        }
        return res.status(200).json({ tour, missing, unroutable });
      }

      if (action === "list") {
        const tours = await listTours(redis, account, { personId: body.personId ? String(body.personId) : null });
        return res.status(200).json({
          tours: tours.map((t) => ({
            id: t.id, title: t.title, date: t.date, startTime: t.startTime, endTime: t.endTime,
            stops: (t.stops || []).length, personId: t.personId, personName: t.personName || "", updatedAt: t.updatedAt,
          })),
        });
      }

      if (action === "get") {
        const tour = await getTour(redis, String(body.id || ""), account);
        if (!tour) return res.status(404).json({ error: "Tour not found.", code: "not_found" });
        return res.status(200).json({ tour, driveNote: DRIVE_MODEL_NOTE });
      }

      if (action === "delete") {
        const ok = await deleteTour(redis, String(body.id || ""), account);
        return res.status(ok ? 200 : 404).json(ok ? { ok: true } : { error: "Tour not found.", code: "not_found" });
      }

      if (action === "share") {
        const tour = await getTour(redis, String(body.id || ""), account);
        if (!tour) return res.status(404).json({ error: "Tour not found.", code: "not_found" });
        if (!env.APP_SECRET) return res.status(500).json({ error: "Server missing APP_SECRET.", code: "server_config" });
        const sh = await createShare(redis, {
          secret: env.APP_SECRET, account, days: body.days, nowMs,
          presentation: { kind: "tour", tourId: tour.id, title: tour.title },
        });
        return res.status(200).json({ token: sh.token, shareId: sh.id, exp: sh.exp, path: `/tour-view.html?t=${sh.token}` });
      }

      if (action === "revoke") {
        const out = await revokeShare(redis, { id: String(body.shareId || ""), account });
        return res.status(out.ok ? 200 : 404).json(out.ok ? { ok: true } : { error: "Share link not found.", code: "not_found" });
      }

      // ── ShowingTime layer (SHOWINGTIME_ENABLED). No password is stored
      // and nothing is submitted to ShowingTime from here: requests are
      // prepared in CloseAssist, the agent submits them in their own
      // ShowingTime session, and statuses are tracked here. ──
      if (action === "stStatus") {
        if (!showingtimeEnabled(env)) return res.status(200).json({ enabled: false });
        const conn = await getConnection(redis, account);
        return res.status(200).json({ enabled: true, url: SHOWINGTIME_URL, connected: !!conn, connection: conn });
      }
      if (action.startsWith("st")) {
        if (!showingtimeEnabled(env)) return res.status(404).json({ error: "The ShowingTime layer isn't turned on.", code: "showingtime_off" });

        if (action === "stConnect") {
          const out = cleanConnection(body.connection || body, nowMs);
          if (!out.ok) return res.status(400).json({ error: out.error, code: "bad_connection" });
          await saveConnection(redis, account, out.connection);
          return res.status(200).json({ connected: true, connection: out.connection });
        }
        if (action === "stDisconnect") {
          await deleteConnection(redis, account);
          return res.status(200).json({ ok: true });
        }

        const tour = await getTour(redis, String(body.id || ""), account);
        if (!tour) return res.status(404).json({ error: "Tour not found.", code: "not_found" });

        if (action === "stPrepare") {
          const conn = await getConnection(redis, account);
          if (!conn) return res.status(400).json({ error: "Connect ShowingTime first (your ShowingTime email — no password is stored).", code: "st_not_connected" });
          const rec = await getRequests(redis, tour);
          for (const stop of tour.stops || []) {
            const cur = rec.requests[stop.listingId];
            if (!cur || cur.status === "prepared") rec.requests[stop.listingId] = buildRequestPayload(tour, stop, conn, nowMs);
          }
          rec.account = tour.account;
          await saveRequests(redis, rec);
          return res.status(200).json({ requests: (tour.stops || []).map((st) => rec.requests[st.listingId]).filter(Boolean), url: SHOWINGTIME_URL });
        }

        if (action === "stRequests") {
          const rec = await getRequests(redis, tour);
          return res.status(200).json({ requests: (tour.stops || []).map((st) => rec.requests[st.listingId]).filter(Boolean) });
        }

        if (action === "stSetStatus") {
          const status = String(body.status || "");
          if (!REQUEST_STATUSES.includes(status)) return res.status(400).json({ error: "Unknown request status.", code: "bad_status" });
          const rec = await getRequests(redis, tour);
          const req = rec.requests[String(body.listingId || "")];
          if (!req) return res.status(400).json({ error: "Prepare the showing requests first.", code: "no_request" });
          req.status = status;
          if (body.confirmationCode !== undefined) req.confirmationCode = s(body.confirmationCode, 60).trim();
          req.updatedAt = nowMs;
          await saveRequests(redis, rec);
          return res.status(200).json({ request: req });
        }

        if (action === "stIcs") {
          const rec = await getRequests(redis, tour);
          return res.status(200).json({ ics: buildTourIcs(tour, rec.requests, nowMs), filename: `showing-tour-${tour.date}.ics` });
        }
      }

      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (e) {
      console.error("tours error", e && e.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createToursHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("tours fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
