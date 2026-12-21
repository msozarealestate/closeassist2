// ShowingTime layer storage (lib/showingtime.js holds the logic).
//   st:conn:<account>   the agent's ShowingTime identity (NO password —
//                       sign-in happens on ShowingTime's own site)
//   st:req:<tourId>     { tourId, account, requests: { [listingId]: req } }
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };
const connKey = (account) => `st:conn:${account}`;
const reqKey = (tourId) => `st:req:${tourId}`;

export async function getConnection(redis, account) {
  return parse(await redis.get(connKey(account)));
}
export async function saveConnection(redis, account, connection) {
  await redis.set(connKey(account), JSON.stringify(connection));
  return connection;
}
export async function deleteConnection(redis, account) {
  await redis.del(connKey(account));
}

export async function getRequests(redis, tour) {
  const rec = parse(await redis.get(reqKey(tour.id)));
  if (!rec || (tour.account !== "owner" && rec.account !== tour.account)) return { tourId: tour.id, account: tour.account, requests: {} };
  return rec;
}
export async function saveRequests(redis, rec) {
  await redis.set(reqKey(rec.tourId), JSON.stringify(rec));
  return rec;
}
