// CloseAssist CRM storage in Upstash Redis (same instance + client as the
// CMA / Launch Kit / Contract-to-Close work).
//   crm:p:<id>            person JSON (incl. tasks), owner = assigned agent account
//   crm:people:<account>  set of ids assigned to that agent
//   crm:people:all        every id (owner/broker view)
//   crm:act:<id>          activity timeline (list, newest first, capped)
//   crm:dx:e:<email> / crm:dx:p:<last10>   dedupe index -> person id
//   crm:settings:<account> stages, saved lists, plans, FUB sync toggle, intake hook hash
//   crm:hook:<sha256>     inbound webhook secret hash -> account
// Access: the owner sees everything; an agent sees only people assigned to them.
import crypto from "node:crypto";
import { CrmError, normalizePerson, dedupeKeys, newId, DEFAULT_STAGES, DEFAULT_PLANS, normalizePlan, MAX_PEOPLE_PER_ACCOUNT } from "./crm-core.js";

const pKey = (id) => `crm:p:${id}`;
const aKey = (a) => `crm:people:${a}`;
const actKey = (id) => `crm:act:${id}`;
const sKey = (a) => `crm:settings:${a}`;
export const ACT_CAP = 500;

const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };
export const canSee = (p, account) => !!p && (account === "owner" || p.owner === account);

// ── settings ──
export async function getSettings(redis, account) {
  const s = parse(await redis.get(sKey(account))) || {};
  return {
    stages: Array.isArray(s.stages) && s.stages.length ? s.stages : DEFAULT_STAGES,
    lists: Array.isArray(s.lists) ? s.lists : [],
    plans: Array.isArray(s.plans) ? s.plans : [],
    fubSync: !!s.fubSync,
    hookSet: !!s.hookHash,
    hookHash: s.hookHash || "",
    autoPlanOpenHouse: s.autoPlanOpenHouse !== false,
  };
}
export async function saveSettings(redis, account, patch) {
  const cur = parse(await redis.get(sKey(account))) || {};
  const next = { ...cur };
  if (patch.stages !== undefined) {
    const st = [...new Set((Array.isArray(patch.stages) ? patch.stages : []).map((x) => String(x || "").trim().slice(0, 40)).filter(Boolean))].slice(0, 15);
    if (st.length < 2) throw new CrmError("Keep at least two stages.", "bad_stages");
    next.stages = st;
  }
  if (patch.lists !== undefined) next.lists = (Array.isArray(patch.lists) ? patch.lists : []).slice(0, 30).map((l) => ({ id: String(l.id || "l_" + newId(5)).slice(0, 30), name: String(l.name || "My list").slice(0, 60), filter: cleanFilter(l.filter) }));
  if (patch.plans !== undefined) next.plans = (Array.isArray(patch.plans) ? patch.plans : []).slice(0, 20).map(normalizePlan);
  if (patch.fubSync !== undefined) next.fubSync = !!patch.fubSync;
  if (patch.autoPlanOpenHouse !== undefined) next.autoPlanOpenHouse = !!patch.autoPlanOpenHouse;
  if (patch.hookHash !== undefined) next.hookHash = patch.hookHash;
  await redis.set(sKey(account), JSON.stringify(next));
  return getSettings(redis, account);
}
export function cleanFilter(f = {}) {
  const o = {};
  for (const k of ["q", "stage", "tag", "source", "agent"]) if (f[k]) o[k] = String(f[k]).slice(0, 80);
  for (const k of ["newDays", "noContactDays"]) if (f[k]) o[k] = Math.max(1, Math.min(3650, Math.trunc(Number(f[k]) || 0))) || undefined;
  if (Array.isArray(f.stages)) o.stages = f.stages.map((s) => String(s).slice(0, 40)).slice(0, 15);
  if (f.hasOverdue) o.hasOverdue = true;
  if (f.dueToday) o.dueToday = true;
  return o;
}
export async function allPlans(redis, account) { const s = await getSettings(redis, account); return [...DEFAULT_PLANS, ...s.plans]; }

// ── activity ──
export async function logActivity(redis, id, act) {
  const a = { id: newId(6), ts: act.ts || Date.now(), type: act.type, by: act.by || "", text: String(act.text || "").slice(0, 4000), meta: act.meta || undefined };
  await redis.lpush(actKey(id), JSON.stringify(a));
  await redis.ltrim(actKey(id), 0, ACT_CAP - 1);
  return a;
}
export async function getActivity(redis, id, n = 200) { return (await redis.lrange(actKey(id), 0, n - 1)).map(parse).filter(Boolean); }

// ── people ──
async function raw(redis, id) { return /^[A-Za-z0-9_-]{6,30}$/.test(String(id || "")) ? parse(await redis.get(pKey(id))) : null; }
export async function getPersonUnchecked(redis, id) { return raw(redis, id); }
export async function getPerson(redis, id, account) {
  const p = await raw(redis, id);
  if (!canSee(p, account)) throw new CrmError("Person not found.", "not_found", 404);
  return p;
}

export async function findDuplicates(redis, p) {
  const out = []; const seen = new Set();
  for (const k of dedupeKeys(p)) {
    const id = await redis.get(k);
    if (!id || seen.has(id)) continue;
    const hit = await raw(redis, id);
    if (hit) { seen.add(id); out.push(hit); }
  }
  return out;
}
export async function findDuplicate(redis, p) { return (await findDuplicates(redis, p))[0] || null; }
async function index(redis, p, prev = null) {
  if (prev) for (const k of dedupeKeys(prev)) if (!dedupeKeys(p).includes(k) && (await redis.get(k)) === p.id) await redis.del(k);
  // Never point a key at this person if it already belongs to someone else
  // (an agent must not overwrite another agent's contact and inherit their inquiries).
  for (const k of dedupeKeys(p)) {
    const existing = await redis.get(k);
    if (existing && existing !== p.id) throw new CrmError("Another person already has that email or phone.", "duplicate", 409);
    await redis.set(k, p.id);
  }
}

// Create, or merge into an existing person with the same email/phone.
// -> { person, created, merged }
export async function upsertPerson(redis, { account, input, by, source, nowMs = Date.now(), stages, activity, mergeOnly = false }) {
  const st = stages || (await getSettings(redis, account)).stages;
  const fresh = normalizePerson({ ...input, ...(source ? { source } : {}) }, null, { stages: st });
  const hits = await findDuplicates(redis, fresh);
  // An agent may only merge into a person they can already see. If any
  // email/phone belongs to someone else (including mixed with their own
  // contact), refuse — otherwise index() would retarget that key here and
  // future inquiries would arrive in this agent's inbox. The owner/broker
  // can see every person, so their merges keep working.
  if (hits.some((h) => !canSee(h, account))) {
    throw new CrmError("This person is already in the CRM and assigned to another agent. Ask the broker to reassign them.", "duplicate_other_agent", 409);
  }
  if (hits.length > 1) throw new CrmError("Those emails or phones belong to more than one person.", "duplicate", 409);
  const dup = hits[0];
  if (dup) {
    // Merge contact points / tags; keep the existing assignment, stage, and source.
    const merged = normalizePerson({
      phones: [...dup.phones, ...fresh.phones], emails: [...dup.emails, ...fresh.emails], tags: [...dup.tags, ...fresh.tags],
      ...(!dup.first && fresh.first ? { first: fresh.first, last: fresh.last } : {}),
      ...(!dup.address && fresh.address ? { address: fresh.address } : {}),
      ...(!dup.areas.length && fresh.areas.length ? { areas: fresh.areas } : {}),
      ...(dup.priceMin == null && fresh.priceMin != null ? { priceMin: fresh.priceMin } : {}),
      ...(dup.priceMax == null && fresh.priceMax != null ? { priceMax: fresh.priceMax } : {}),
    }, dup, { stages: st });
    merged.updatedAt = nowMs;
    if (input.consent) merged.consent = input.consent;
    await redis.set(pKey(dup.id), JSON.stringify(merged));
    await index(redis, merged, dup);
    await logActivity(redis, dup.id, { ts: nowMs, type: "merge", by, text: activity || `Matched an existing person (same email or phone)${source ? ` — ${source}` : ""}.` });
    return { person: merged, created: false, merged: true };
  }
  if (mergeOnly) return { person: null, created: false, merged: false };
  const owned = await redis.smembers(aKey(account));
  if (owned.length >= MAX_PEOPLE_PER_ACCOUNT) throw new CrmError("Person limit reached for this account.", "too_many", 409);
  const p = { ...fresh, id: newId(), owner: account, createdBy: by || account, createdAt: nowMs, updatedAt: nowMs, lastContactAt: null };
  if (input.consent) p.consent = input.consent;
  await redis.set(pKey(p.id), JSON.stringify(p));
  await redis.sadd(aKey(account), p.id);
  await redis.sadd("crm:people:all", p.id);
  await index(redis, p);
  await logActivity(redis, p.id, { ts: nowMs, type: "created", by, text: activity || `Added${p.source ? ` — source: ${p.source}` : ""}.` });
  return { person: p, created: true, merged: false };
}

export async function updatePerson(redis, id, account, input, { by, nowMs = Date.now() } = {}) {
  const prev = await getPerson(redis, id, account);
  const { stages } = await getSettings(redis, account === "owner" ? prev.owner : account);
  const p = normalizePerson({ ...input }, prev, { stages: [...new Set([...stages, ...DEFAULT_STAGES])] });
  // A new email/phone that already belongs to someone else is refused (no silent cross-merge).
  for (const k of dedupeKeys(p)) { const other = await redis.get(k); if (other && other !== id) throw new CrmError("Another person already has that email or phone.", "duplicate", 409); }
  p.updatedAt = nowMs;
  await redis.set(pKey(id), JSON.stringify(p));
  await index(redis, p, prev);
  if (prev.stage !== p.stage) await logActivity(redis, id, { ts: nowMs, type: "stage", by, text: `Stage: ${prev.stage} → ${p.stage}` });
  return p;
}

export async function savePersonRaw(redis, p) { await redis.set(pKey(p.id), JSON.stringify(p)); return p; }

export async function assignPerson(redis, id, toAccount, { by, nowMs = Date.now() } = {}) {
  const p = await getPerson(redis, id, "owner");
  if (p.owner === toAccount) return p;
  await redis.srem(aKey(p.owner), id);
  await redis.sadd(aKey(toAccount), id);
  const from = p.owner; p.owner = toAccount; p.updatedAt = nowMs;
  await redis.set(pKey(id), JSON.stringify(p));
  await logActivity(redis, id, { ts: nowMs, type: "assign", by, text: `Assigned: ${from} → ${toAccount}`, meta: { from, to: toAccount } });
  return p;
}

// Deleting a person removes the record, timeline, dedupe index, and set memberships.
export async function deletePerson(redis, id, account) {
  const p = await getPerson(redis, id, account);
  for (const k of dedupeKeys(p)) if ((await redis.get(k)) === id) await redis.del(k);
  await redis.del(pKey(id));
  await redis.del(actKey(id));
  await redis.del(`crm:snap:${id}`); // lead snapshot card
  await redis.srem(aKey(p.owner), id);
  await redis.srem("crm:people:all", id);
  return { ok: true };
}

export async function listPeople(redis, account) {
  const ids = await redis.smembers(account === "owner" ? "crm:people:all" : aKey(account));
  if (!ids.length) return [];
  const out = [];
  for (let i = 0; i < ids.length; i += 200) out.push(...(await redis.mget(ids.slice(i, i + 200).map(pKey))).map(parse));
  return out.filter((p) => canSee(p, account));
}

// ── inbound webhook secret (only the hash is stored) ──
export const hashSecret = (s) => crypto.createHash("sha256").update("closeassist-crm-hook-v1:" + s).digest("hex");
export async function rotateHookSecret(redis, account) {
  const s = await getSettings(redis, account);
  if (s.hookHash) await redis.del(`crm:hook:${s.hookHash}`);
  const secret = "cah_" + crypto.randomBytes(24).toString("base64url");
  const h = hashSecret(secret);
  await redis.set(`crm:hook:${h}`, account);
  await saveSettings(redis, account, { hookHash: h });
  return secret;
}
export async function accountForHook(redis, secret) {
  if (!/^cah_[A-Za-z0-9_-]{20,60}$/.test(String(secret || ""))) return null;
  return (await redis.get(`crm:hook:${hashSecret(secret)}`)) || null;
}
