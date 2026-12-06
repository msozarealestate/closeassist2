// Contract-to-Close deals in Upstash Redis (same instance + client as the
// CMA/Presentations work). Access: a deal is visible only to the account
// that created it (its agent) and to the owner.
//   c2c:deal:<id>        deal JSON
//   c2c:deals:<account>  set of the agent's deal ids
//   c2c:all              set of every deal id (owner pipeline)
import crypto from "node:crypto";
import { MILESTONE_KEYS, isIso } from "./c2c-deadlines.js";

export class DealError extends Error {
  constructor(message, code = "bad_deal", status = 400) { super(message); this.code = code; this.status = status; }
}

export const MAX_DEALS_PER_AGENT = 200;
const dKey = (id) => `c2c:deal:${id}`;
const aKey = (a) => `c2c:deals:${a}`;
const str = (v, n) => String(v ?? "").trim().slice(0, n);
const num = (v) => { if (v === null || v === undefined || v === "") return null; const x = Number(String(v).replace(/[$,\s]/g, "")); return Number.isFinite(x) ? x : null; };
const url = (v) => (/^https:\/\/[^\s"'<>]{3,500}$/.test(String(v || "")) ? String(v) : "");
const person = (p = {}) => ({ name: str(p.name, 80), company: str(p.company, 100), phone: str(p.phone, 40), email: str(p.email, 120) });
const newId = () => crypto.randomBytes(9).toString("base64url");

export const SIDES = ["listing", "buyer", "both"];
export const TASK_STATUSES = ["todo", "doing", "done"];

export const DEFAULT_TASKS = {
  listing: [
    "Send fully executed contract to all parties",
    "Confirm earnest money received by escrow",
    "Send contract to seller's attorney",
    "Order title commitment / confirm title company",
    "Schedule inspection access with sellers",
    "Coordinate appraisal access",
    "Order payoff / confirm seller's lender info",
    "Order survey (if required)",
    "Confirm utilities transfer and final readings",
    "Schedule final walkthrough",
    "Confirm closing time and location with all parties",
  ],
  buyer: [
    "Confirm buyer's attorney has the contract",
    "Deliver earnest money",
    "Schedule home inspection",
    "Send inspection response (if any) during attorney review",
    "Buyer's loan application submitted",
    "Appraisal ordered by lender",
    "Mortgage commitment received",
    "Homeowner's insurance bound",
    "Buyer wires funds / confirms cashier's check",
  ],
};
export const DEFAULT_DOCS = [
  "Executed purchase contract",
  "Earnest money receipt",
  "Attorney approval / modification letter",
  "Inspection report",
  "Lead-based paint disclosure (pre-1978)",
  "Residential Real Property Disclosure",
  "Mortgage commitment letter",
  "Appraisal report",
  "Title commitment",
  "Survey",
  "Closing Disclosure / settlement statement",
];

function cleanTasks(list, existing) {
  return (Array.isArray(list) ? list : existing || []).slice(0, 80).map((t) => ({
    id: str(t.id, 20) || newId(),
    side: SIDES.includes(t.side) ? t.side : "listing",
    title: str(t.title, 160),
    owner: str(t.owner, 60),
    due: isIso(t.due) ? t.due : "",
    status: TASK_STATUSES.includes(t.status) ? t.status : "todo",
  })).filter((t) => t.title);
}
function cleanDocs(list, existing) {
  return (Array.isArray(list) ? list : existing || []).slice(0, 60).map((d) => ({
    id: str(d.id, 20) || newId(), name: str(d.name, 120), status: d.status === "received" ? "received" : "missing", url: url(d.url),
  })).filter((d) => d.name);
}
function cleanMilestones(m = {}) {
  const out = {};
  for (const k of MILESTONE_KEYS) {
    const o = m[k]; if (!o || typeof o !== "object") continue;
    const v = {};
    if (o.days !== undefined && o.days !== "" && o.days !== null && Number.isFinite(Number(o.days))) v.days = Math.max(-60, Math.min(365, Math.trunc(Number(o.days))));
    if (o.unit === "biz" || o.unit === "cal") v.unit = o.unit;
    if (isIso(o.date)) v.date = o.date;
    if (o.done) v.done = true;
    if (o.na && k !== "closing") v.na = true;
    if (Object.keys(v).length) out[k] = v;
  }
  return out;
}

// Merge input over prev (for updates) and validate.
export function normalizeDeal(input = {}, prev = null) {
  const p = prev || {};
  const pick = (k) => (input[k] !== undefined ? input[k] : p[k]);
  const deal = {
    id: p.id || null,
    agent: p.agent || null,
    sample: !!(p.sample || input.sample),
    side: SIDES.includes(pick("side")) ? pick("side") : "listing",
    property: { address: str((pick("property") || {}).address, 140), city: str((pick("property") || {}).city, 60), zip: str((pick("property") || {}).zip, 10), mls: str((pick("property") || {}).mls, 20) },
    buyer: person(pick("buyer")), seller: person(pick("seller")),
    otherAgent: person(pick("otherAgent")), lender: person(pick("lender")), title: person(pick("title")),
    attorneys: { listing: person((pick("attorneys") || {}).listing), buyer: person((pick("attorneys") || {}).buyer) },
    price: num(pick("price")), earnest: num(pick("earnest")),
    contractDate: isIso(pick("contractDate")) ? pick("contractDate") : "",
    closingDate: isIso(pick("closingDate")) ? pick("closingDate") : "",
    milestones: cleanMilestones(pick("milestones")),
    tasks: cleanTasks(input.tasks, p.tasks),
    documents: cleanDocs(input.documents, p.documents),
    notes: str(pick("notes"), 4000), // private: never leaves the agent/owner views
    lang: pick("lang") === "es" ? "es" : "en",
    createdAt: p.createdAt || null, updatedAt: null,
  };
  if (!deal.property.address) throw new DealError("Add the property address.", "no_address");
  if (!deal.contractDate) throw new DealError("Add the contract (acceptance) date.", "no_contract_date");
  if (deal.closingDate && deal.closingDate < deal.contractDate) throw new DealError("Closing date is before the contract date.", "bad_dates");
  return deal;
}

export function defaultChecklist(side) {
  const sides = side === "both" ? ["listing", "buyer"] : [side];
  const tasks = [];
  for (const s of sides) for (const title of DEFAULT_TASKS[s]) tasks.push({ id: newId(), side: s, title, owner: s === "listing" ? "Listing agent" : "Buyer side", due: "", status: "todo" });
  return { tasks, documents: DEFAULT_DOCS.map((name) => ({ id: newId(), name, status: "missing", url: "" })) };
}

export async function createDeal(redis, account, input, nowMs = Date.now()) {
  const owned = await redis.smembers(aKey(account));
  if (owned.length >= MAX_DEALS_PER_AGENT) throw new DealError("Deal limit reached; archive old deals first.", "too_many");
  const deal = normalizeDeal(input);
  if (!Array.isArray(input.tasks) || !input.tasks.length || !Array.isArray(input.documents)) {
    const d = defaultChecklist(deal.side);
    if (!Array.isArray(input.tasks) || !input.tasks.length) deal.tasks = d.tasks;
    if (!Array.isArray(input.documents)) deal.documents = d.documents;
  }
  deal.id = newId(); deal.agent = account; deal.createdAt = nowMs; deal.updatedAt = nowMs;
  await redis.set(dKey(deal.id), JSON.stringify(deal));
  await redis.sadd(aKey(account), deal.id);
  await redis.sadd("c2c:all", deal.id);
  return deal;
}

async function raw(redis, id) {
  if (!/^[A-Za-z0-9_-]{6,30}$/.test(String(id || ""))) return null;
  const r = await redis.get(dKey(id));
  if (!r) return null;
  try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; }
}
export const canSee = (deal, account) => !!deal && (account === "owner" || deal.agent === account);

// Same "not found" for missing and not-yours, so ids can't be probed.
export async function getDeal(redis, id, account) {
  const d = await raw(redis, id);
  if (!canSee(d, account)) throw new DealError("Deal not found.", "not_found", 404);
  return d;
}
export async function getDealUnchecked(redis, id) { return raw(redis, id); }

export async function updateDeal(redis, id, account, input, nowMs = Date.now()) {
  const prev = await getDeal(redis, id, account);
  const deal = normalizeDeal(input, prev);
  deal.updatedAt = nowMs;
  await redis.set(dKey(id), JSON.stringify(deal));
  return deal;
}

export async function deleteDeal(redis, id, account) {
  const d = await getDeal(redis, id, account);
  await redis.del(dKey(id));
  await redis.srem(aKey(d.agent), id);
  await redis.srem("c2c:all", id);
  return { ok: true };
}

export async function listDeals(redis, account) {
  const ids = await redis.smembers(account === "owner" ? "c2c:all" : aKey(account));
  if (!ids.length) return [];
  const rows = await redis.mget(ids.map(dKey));
  return rows.map((r) => { try { return r ? (typeof r === "string" ? JSON.parse(r) : r) : null; } catch { return null; } })
    .filter((d) => canSee(d, account));
}
