// Showing tours in Redis, one JSON per tour, owned by an agent account.
//   tour:<id>            tour JSON (stops are snapshots taken at save time)
//   tour:idx:<account>   set of the account's tour ids
// A tour may be attached to a CRM person: personId references the person
// record at crm:p:<personId> (lib/crm-store.js). Nothing here reads or
// writes the idx:ss: / idx:prev: / idx:sent: keys (client alerts/portal).
import crypto from "node:crypto";

const tKey = (id) => `tour:${id}`;
const iKey = (account) => `tour:idx:${account}`;
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };

export const newTourId = () => `t_${crypto.randomBytes(9).toString("base64url")}`;
export const canSeeTour = (t, account) => !!t && (account === "owner" || t.account === account);

export async function createTour(redis, tour) {
  await redis.set(tKey(tour.id), JSON.stringify(tour));
  await redis.sadd(iKey(tour.account), tour.id);
  return tour;
}

export async function getTour(redis, id, account) {
  const t = parse(await redis.get(tKey(String(id || ""))));
  return canSeeTour(t, account) ? t : null;
}

export async function getTourUnchecked(redis, id) {
  return parse(await redis.get(tKey(String(id || ""))));
}

export async function listTours(redis, account, { personId = null, limit = 50 } = {}) {
  const ids = await redis.smembers(iKey(account));
  const out = [];
  for (const id of ids.slice(0, 200)) {
    const t = parse(await redis.get(tKey(id)));
    if (!canSeeTour(t, account)) continue;
    if (personId && t.personId !== personId) continue;
    out.push(t);
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out.slice(0, limit);
}

export async function deleteTour(redis, id, account) {
  const t = await getTour(redis, id, account);
  if (!t) return false;
  await redis.del(tKey(t.id));
  await redis.srem(iKey(t.account), t.id);
  return true;
}
