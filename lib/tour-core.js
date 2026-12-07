// Showing Tour Planner — pure planning math. No network, no AI, no MLS
// calls: callers pass listing snapshots (IDX-displayable records only) and
// get back a suggested visiting order plus a time schedule.
//
// Drive times are ESTIMATES. There is no routing engine in the stack, so a
// leg's minutes come from the straight-line (haversine) distance, a road
// factor, and an average speed. The UI labels them as estimates everywhere
// they appear; they are never presented as real traffic times.

export function tourEnabled(env = {}) {
  return /^(1|true|yes|on)$/i.test(String(env.TOUR_PLANNER_ENABLED || "").trim());
}

export const MAX_STOPS = 12;
export const ROAD_FACTOR = 1.35;      // roads are not straight lines
export const AVG_SPEED_KMH = 45;      // mixed city/suburb driving
export const DRIVE_MODEL_NOTE = "Drive times are estimates from straight-line distance (×1.35 road factor, ~45 km/h average). Check live traffic before you go.";

const toRad = (d) => (d * Math.PI) / 180;

export function haversineKm(a, b) {
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function estimateDriveMinutes(km) {
  if (!Number.isFinite(km) || km <= 0) return 0;
  return Math.max(1, Math.round(((km * ROAD_FACTOR) / AVG_SPEED_KMH) * 60));
}

const hasCoords = (s) => s && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng));

// Clean + validate the stop list the agent picked. Stops without
// coordinates cannot be routed and are reported, not silently dropped.
export function cleanStops(input) {
  const seen = new Set();
  const stops = [], unroutable = [];
  for (const s of Array.isArray(input) ? input : []) {
    if (!s || typeof s !== "object") continue;
    const id = String(s.listingId || s.id || "").slice(0, 40);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const stop = {
      listingId: id,
      street: String(s.street || "").slice(0, 120),
      city: String(s.city || "").slice(0, 60),
      state: String(s.state || "IL").slice(0, 4),
      zip: String(s.zip || "").slice(0, 5),
      price: Number.isFinite(Number(s.price)) ? Number(s.price) : null,
      beds: Number.isFinite(Number(s.beds)) ? Number(s.beds) : null,
      baths: Number.isFinite(Number(s.baths)) ? Number(s.baths) : null,
      office: String(s.office || "").slice(0, 120),
      lat: hasCoords(s) ? Number(s.lat) : null,
      lng: hasCoords(s) ? Number(s.lng) : null,
    };
    (stop.lat === null ? unroutable : stops).push(stop);
    if (stops.length + unroutable.length >= MAX_STOPS) break;
  }
  return { stops, unroutable };
}

function totalKm(order) {
  let km = 0;
  for (let i = 1; i < order.length; i++) km += haversineKm(order[i - 1], order[i]);
  return km;
}

// Suggested order: nearest neighbor from the chosen start, then 2-opt
// passes (start stays fixed) until no swap shortens the route.
export function planRoute(stops, { startId } = {}) {
  const pts = (stops || []).filter(hasCoords);
  if (pts.length < 2) return pts.map((s) => ({ ...s, legKm: 0, legMinutes: 0 }));
  let start = pts.findIndex((s) => s.listingId === startId);
  if (start < 0) start = 0;
  const pool = pts.slice();
  const [first] = pool.splice(start, 1);
  const order = [first];
  while (pool.length) {
    const last = order[order.length - 1];
    let bi = 0, bd = Infinity;
    pool.forEach((p, i) => { const d = haversineKm(last, p); if (d < bd) { bd = d; bi = i; } });
    order.push(pool.splice(bi, 1)[0]);
  }
  // 2-opt (open route, first stop fixed)
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < order.length - 1 && !improved; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const cand = order.slice(0, i).concat(order.slice(i, j + 1).reverse(), order.slice(j + 1));
        if (totalKm(cand) < totalKm(order) - 1e-9) { order.splice(0, order.length, ...cand); improved = true; break; }
      }
    }
  }
  return order.map((s, i) => {
    const km = i === 0 ? 0 : haversineKm(order[i - 1], s);
    return { ...s, legKm: Math.round(km * 10) / 10, legMinutes: estimateDriveMinutes(km) };
  });
}

export function parseStartTime(v, fallback = "10:00") {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v || "").trim());
  if (!m) return fallback;
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

export function fmtTime(minutes) {
  const t = ((Math.round(minutes) % 1440) + 1440) % 1440;
  const h24 = Math.floor(t / 60), m = t % 60;
  const ap = h24 < 12 ? "AM" : "PM";
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(m).padStart(2, "0")} ${ap}`;
}

// Ordered stops + start time + minutes per showing -> arrival/departure
// per stop and the tour's totals.
export function buildSchedule(ordered, { startTime = "10:00", minutesPerShowing = 30 } = {}) {
  const st = parseStartTime(startTime);
  let cur = Number(st.slice(0, 2)) * 60 + Number(st.slice(3, 5));
  const per = Math.max(5, Math.min(240, Math.trunc(Number(minutesPerShowing) || 30)));
  let drive = 0;
  const stops = (ordered || []).map((s, i) => {
    const leg = i === 0 ? 0 : Math.max(0, Math.trunc(Number(s.legMinutes) || 0));
    drive += leg;
    const arrive = cur + leg;
    const depart = arrive + per;
    cur = depart;
    return { ...s, arriveAt: fmtTime(arrive), departAt: fmtTime(depart), legMinutes: leg };
  });
  return {
    stops,
    startTime: st,
    minutesPerShowing: per,
    endTime: fmtTime(cur),
    driveMinutes: drive,
    showingMinutes: per * stops.length,
    totalMinutes: stops.length ? cur - (Number(st.slice(0, 2)) * 60 + Number(st.slice(3, 5))) : 0,
  };
}
