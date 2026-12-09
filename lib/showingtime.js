// ShowingTime connection + showing requests for tours.
//
// ShowingTime has NO public API and no OAuth for third-party apps (checked
// Dec 2026): access is partner-only via MLS/vendor agreements, and
// automating their website would violate their terms. So this layer does
// NOT collect ShowingTime passwords and does NOT submit requests itself.
// It stores the agent's ShowingTime identity, prepares one structured
// showing request per tour stop (the exact shape a partner API would
// take: listing, window, agent, client), deep-links the agent into their
// own ShowingTime session to submit, and tracks each request's status
// and confirmation code back in CloseAssist. If a partner API ever opens,
// `buildRequestPayload` output is the submission body.

export function showingtimeEnabled(env = {}) {
  return /^(1|true|yes|on)$/i.test(String(env.SHOWINGTIME_ENABLED || "").trim());
}

// Where the agent signs in and submits requests — ShowingTime's own site.
export const SHOWINGTIME_URL = "https://app.showingtime.com";

export const REQUEST_STATUSES = ["prepared", "requested", "confirmed", "declined", "cancelled"];
export const STATUS_LABELS = {
  prepared: "Prepared — not sent yet",
  requested: "Requested in ShowingTime",
  confirmed: "Confirmed",
  declined: "Declined",
  cancelled: "Cancelled",
};

const s = (v, n) => String(v ?? "").slice(0, n);

// The agent's ShowingTime identity. Deliberately NO password field —
// sign-in happens on ShowingTime's own site, never through CloseAssist.
export function cleanConnection(input = {}, nowMs = Date.now()) {
  const email = s(input.email, 120).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { ok: false, error: "Enter the email you use for ShowingTime." };
  return {
    ok: true,
    connection: {
      email,
      name: s(input.name, 80).trim(),
      phone: s(input.phone, 40).trim(),
      mlsId: s(input.mlsId, 30).trim(),
      mlsName: s(input.mlsName, 60).trim() || "MRED",
      updatedAt: nowMs,
    },
  };
}

// One structured showing request for one tour stop, windowed on the tour's
// planned arrival–departure. Times are the tour's (America/Chicago local).
export function buildRequestPayload(tour, stop, connection, nowMs = Date.now()) {
  return {
    listingId: stop.listingId,
    address: [stop.street, stop.city, stop.state, stop.zip].filter(Boolean).join(", "),
    listingOffice: stop.office || "",
    date: tour.date,
    startTime: stop.arriveAt || "",
    endTime: stop.departAt || "",
    windowLabel: `${tour.date} · ${stop.arriveAt || ""} – ${stop.departAt || ""}`,
    agent: {
      name: (connection && connection.name) || tour.agentName || "",
      email: (connection && connection.email) || "",
      phone: (connection && connection.phone) || "",
      mlsId: (connection && connection.mlsId) || "",
    },
    clientName: tour.personName || "",
    price: stop.price ?? null,
    status: "prepared",
    confirmationCode: "",
    preparedAt: nowMs,
    updatedAt: nowMs,
  };
}

const icsEscape = (v) => String(v ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const icsStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// "10:00 AM" -> minutes since midnight (tour times are formatted labels).
function labelToMinutes(label) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(label || "").trim());
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (/pm/i.test(m[3])) h += 12;
  return h * 60 + Number(m[2]);
}

// Calendar file for the tour's requested windows (floating local times,
// America/Chicago noted in the summary text). Works in Google/Apple/
// Outlook calendars and sits next to ShowingTime's own iCal sync.
export function buildTourIcs(tour, requestsByListing = {}, nowMs = Date.now()) {
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//CloseAssist//Showing Tour//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
  ];
  const ymd = String(tour.date || "").replace(/-/g, "");
  for (const stop of tour.stops || []) {
    const a = labelToMinutes(stop.arriveAt), d = labelToMinutes(stop.departAt);
    if (a === null || d === null || !ymd) continue;
    const at = (min) => `${ymd}T${String(Math.floor(min / 60)).padStart(2, "0")}${String(min % 60).padStart(2, "0")}00`;
    const req = requestsByListing[stop.listingId] || {};
    const addr = [stop.street, stop.city, stop.state, stop.zip].filter(Boolean).join(", ");
    lines.push(
      "BEGIN:VEVENT",
      `UID:tour-${tour.id}-${stop.listingId}@closeassist.app`,
      `DTSTAMP:${icsStamp(nowMs)}`,
      `DTSTART:${at(a)}`,
      `DTEND:${at(d)}`,
      `SUMMARY:${icsEscape(`Showing — ${stop.street || stop.city} (${stop.arriveAt}–${stop.departAt} CT)`)}`,
      `LOCATION:${icsEscape(addr)}`,
      `DESCRIPTION:${icsEscape(`MLS #${stop.listingId} · Listed by ${stop.office || ""}${req.status ? ` · ShowingTime: ${STATUS_LABELS[req.status] || req.status}` : ""}${req.confirmationCode ? ` · Confirmation ${req.confirmationCode}` : ""}${tour.personName ? ` · Client: ${tour.personName}` : ""}`)}`,
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}
