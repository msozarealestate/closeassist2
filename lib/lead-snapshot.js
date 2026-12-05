// Lead snapshot card for a CRM person that has a property address.
//
//   * value + history come ONLY from (a) our local MRED replica (lib/mls-grid.js,
//     which stays empty until MLSGRID_TOKEN is set and a sync has run), run through
//     the CMA engine (lib/cma.js), and (b) numbers the agent typed in themselves.
//   * no data -> the card says "No MLS data yet". Nothing is estimated or guessed.
//   * the "suggested next step" is a template, or an optional AI draft that must pass
//     checkFollowUp (no invented numbers/dates/links/claims + fair housing) or the
//     template is used. It is shown for the agent to copy. Nothing is ever sent.
import { runCma } from "./cma.js";
import { searchComps, findByAddress, addressKey, zipFromAddress } from "./mls-grid.js";
import { checkFollowUp } from "./crm-ai.js";
import { CrmError } from "./crm-core.js";
import { savePersonRaw } from "./crm-store.js";

export const SNAP_VERSION = 1;
export const snapKey = (id) => `crm:snap:${id}`;
const money = (n) => "$" + Math.round(n).toLocaleString("en-US");

// -> { address, kind: "home" | "visited" } | null
export function snapshotAddress(p) {
  const a = String(p.address || "").trim();
  if (a) return { address: a, kind: "home" };
  const oh = /^Open House – (.+)$/.exec(p.source || "");
  if (oh) return { address: oh[1].trim(), kind: "visited" };
  return null;
}

// ── what the agent typed in ──
const num = (v, lo, hi) => { if (v === "" || v == null) return null; const x = Number(String(v).replace(/[$,\s]/g, "")); return Number.isFinite(x) && x >= lo && x <= hi ? x : null; };
const isoDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
const EVENTS = ["sold", "listed", "price_change", "note"];
export function sanitizeProperty(input) {
  if (!input || typeof input !== "object") return {};
  const o = {};
  const set = (k, v) => { if (v !== null && v !== undefined && v !== "") o[k] = v; };
  set("sqft", num(input.sqft, 200, 50000)); set("beds", num(input.beds, 0, 20)); set("baths", num(input.baths, 0, 20));
  set("garage", num(input.garage, 0, 20)); set("yearBuilt", num(input.yearBuilt, 1800, 2100)); set("lotSqft", num(input.lotSqft, 0, 50_000_000));
  set("estLow", num(input.estLow, 1000, 1e9)); set("estHigh", num(input.estHigh, 1000, 1e9));
  if (o.estLow && o.estHigh && o.estLow > o.estHigh) throw new CrmError("Your value range: the low is above the high.", "bad_range");
  if ((o.estLow && !o.estHigh) || (!o.estLow && o.estHigh)) { o.estLow = o.estLow || o.estHigh; o.estHigh = o.estHigh || o.estLow; }
  set("lastSoldPrice", num(input.lastSoldPrice, 1000, 1e9)); set("lastSoldDate", isoDate(input.lastSoldDate));
  const hist = (Array.isArray(input.history) ? input.history : []).slice(0, 10).map((h) => ({
    event: EVENTS.includes(h?.event) ? h.event : "note", date: isoDate(h?.date), price: num(h?.price, 0, 1e9), text: String(h?.text || "").trim().slice(0, 120),
  })).filter((h) => h.price !== null || h.text);
  if (hist.length) o.history = hist;
  return o;
}

// ── build the factual part ──
async function mlsFacts(redis, { address, mls, subject, nowMs }) {
  const out = { state: "off", zips: [], matches: [], cma: null };
  if (!mls || !mls.ok) return out;
  const key = addressKey(address);
  const addrZip = zipFromAddress(address);
  const synced = mls.zips || [];
  const zips = addrZip ? (synced.includes(addrZip) ? [addrZip] : []) : synced;
  out.zips = zips;
  if (!key) { out.state = "no_address"; return out; }
  if (!zips.length) { out.state = addrZip ? "zip_not_synced" : "no_zip"; return out; }
  out.matches = await findByAddress(redis, { zips, address });
  out.state = out.matches.length ? "matched" : "no_match";
  // comp-based estimate: needs the subject's living area and ≥3 nearby sales
  const m0 = out.matches[0];
  const spec = (k) => (subject[k] != null ? subject[k] : m0 && m0[k] != null ? m0[k] : null);
  const sqft = spec("sqft");
  const zip = addrZip || (m0 && String(m0.zip || "").slice(0, 5)) || (synced.length === 1 ? synced[0] : "");
  if (sqft && zip && synced.includes(zip)) {
    const beds = spec("beds");
    const near = (await searchComps(redis, { zips: [zip], status: ["sold", "pending"], beds, sqftMin: Math.round(sqft * 0.8), sqftMax: Math.round(sqft * 1.2), soldWithinDays: 180, limit: 25, now: () => nowMs }))
      .filter((c) => addressKey(c.address) !== key);
    try {
      const baths = subject.baths != null ? subject.baths : m0 ? (m0.bathsFull || 0) + 0.5 * (m0.bathsHalf || 0) : null;
      const r = near.length ? runCma({ subject: { address, sqft, beds, baths, garage: spec("garage"), yearBuilt: spec("yearBuilt"), lotSqft: spec("lotSqft") }, comps: near }) : null;
      if (r && r.range && r.range.compsUsed >= 3) {
        out.cma = {
          low: r.range.low, mid: r.range.mid, high: r.range.high, confidence: r.range.confidence, compsUsed: r.range.compsUsed, compBasis: r.range.basis,
          comps: r.comps.filter((c) => c.status === "sold").slice(0, 3).map((c) => ({ address: c.address, price: c.price, closeDate: c.closeDate || null })),
        };
      }
    } catch { /* not enough usable comps */ }
  }
  return out;
}

export async function buildSnapshotData({ redis, person, mls, nowMs }) {
  const where = snapshotAddress(person);
  if (!where) return null;
  const prop = person.property || {};
  const subject = {};
  for (const k of ["sqft", "beds", "baths", "garage", "yearBuilt", "lotSqft"]) if (prop[k] != null) subject[k] = prop[k];
  const f = await mlsFacts(redis, { address: where.address, mls, subject, nowMs });
  const estimates = [];
  if (prop.estLow && prop.estHigh) estimates.push({ basis: "agent", low: prop.estLow, high: prop.estHigh });
  if (f.cma) estimates.push({ basis: "cma", ...f.cma });
  const history = f.matches.slice(0, 6).map((m) => ({
    src: "mls", listingId: m.listingId || null, status: m.status, rawStatus: m.rawStatus || null,
    originalListPrice: m.originalListPrice ?? null, listPrice: m.listPrice ?? null, closePrice: m.closePrice ?? null,
    closeDate: m.closeDate || null, dom: m.dom ?? null, asOf: m.modified || null,
  }));
  if (prop.lastSoldPrice) history.push({ src: "agent", event: "sold", date: prop.lastSoldDate || null, price: prop.lastSoldPrice });
  for (const h of prop.history || []) history.push({ src: "agent", event: h.event, date: h.date, price: h.price, text: h.text });
  const mlsData = history.some((h) => h.src === "mls") || estimates.some((e) => e.basis === "cma");
  return {
    v: SNAP_VERSION, at: nowMs, address: where.address, kind: where.kind,
    sample: (person.tags || []).includes("SAMPLE"),
    mls: { state: f.state, matches: f.matches.length },
    subject: { sqft: subject.sqft ?? f.matches[0]?.sqft ?? null, beds: subject.beds ?? f.matches[0]?.beds ?? null, yearBuilt: subject.yearBuilt ?? f.matches[0]?.yearBuilt ?? null },
    estimates, history, mlsData, hasAgentData: estimates.some((e) => e.basis === "agent") || history.some((h) => h.src === "agent"),
  };
}

// every figure the next-step text may quote
export function snapshotNumbers(d) {
  const n = new Set();
  const add = (v) => { if (Number.isFinite(Number(v)) && v !== null && v !== "") n.add(Number(v)); };
  const year = (s) => { const y = parseInt(String(s || "").slice(0, 4), 10); if (y) add(y); };
  for (const e of d.estimates) { add(e.low); add(e.mid); add(e.high); add(e.compsUsed); for (const c of e.comps || []) { add(c.price); year(c.closeDate); } }
  for (const h of d.history) { add(h.price); add(h.originalListPrice); add(h.listPrice); add(h.closePrice); add(h.dom); year(h.closeDate); year(h.date); year(h.asOf); }
  add(d.subject.sqft); add(d.subject.beds); add(d.subject.yearBuilt);
  return [...n];
}

// ── next step ──
const es = (p) => p.lang === "es";
export function templateNextStep(p, d, { agent = {} } = {}) {
  const spanish = es(p), first = p.first || "";
  const hi = first ? (spanish ? `Hola ${first}` : `Hi ${first}`) : (spanish ? "Hola" : "Hi");
  const me = agent.name ? (spanish ? `, soy ${agent.name}` : `, it's ${agent.name}`) : "";
  if ((p.tags || []).includes("No contact consent")) {
    return { step: spanish ? "No aceptó que lo contacten, así que no llames ni envíes mensajes. Si te escribe primero, registra el contacto y responde." : "They didn't agree to be contacted, so hold outreach. If they reach out first, log it and reply.", message: "" };
  }
  const bits = [];
  const cma = d.estimates.find((e) => e.basis === "cma"), mine = d.estimates.find((e) => e.basis === "agent");
  const sold = d.history.find((h) => h.src === "mls" && h.status === "sold" && h.closePrice) || d.history.find((h) => h.src === "agent" && h.event === "sold" && h.price);
  if (cma) bits.push(spanish ? `Las ventas cercanas sugieren unos ${money(cma.low)}–${money(cma.high)} (basado en comparables, no es un avalúo).` : `Nearby sales suggest roughly ${money(cma.low)}–${money(cma.high)} (comp-based, not an appraisal).`);
  else if (mine) bits.push(spanish ? `Anotaste un rango de ${money(mine.low)}–${money(mine.high)}.` : `You noted about ${money(mine.low)}–${money(mine.high)}.`);
  if (sold) { const price = sold.closePrice || sold.price, date = sold.closeDate || sold.date; bits.push(spanish ? `Se vendió por ${money(price)}${date ? ` en ${date.slice(0, 4)}` : ""}.` : `It sold for ${money(price)}${date ? ` in ${date.slice(0, 4)}` : ""}.`); }
  if (!bits.length) bits.push(spanish ? "Aún no hay datos del MLS; no cites valores." : "No MLS data yet, so don't quote values.");
  const fact = bits.join(" ");
  if (d.kind === "visited") {
    return {
      step: spanish ? `Da seguimiento a la casa abierta en ${d.address}: pregunta qué le pareció y qué busca. ${fact}` : `Follow up on the open house at ${d.address}: ask what they thought and what they're looking for. ${fact}`,
      message: spanish ? `${hi}${me}. Gracias por visitar ${d.address}. ¿Te quedó alguna pregunta o quieres ver otras casas?` : `${hi}${me}. Thanks for stopping by ${d.address}. Any questions, or other homes you'd like to see?`,
    };
  }
  return {
    step: spanish ? `Llama para preguntar por sus planes y ofrece revisar el valor de ${d.address} sin compromiso. ${fact}` : `Call to ask about their timing and offer a no-pressure look at what ${d.address} could be worth. ${fact}`,
    message: spanish ? `${hi}${me}. Estuve revisando ${d.address} y con gusto te explico lo que veo. ¿Cuándo te viene bien hablar?` : `${hi}${me}. I took a look at ${d.address} and can walk you through what I'm seeing. When's a good time to chat?`,
  };
}

export function nextStepPrompts(p, d, agent = {}) {
  const spanish = es(p);
  const facts = {
    lead: { first: p.first || "", stage: p.stage, source: p.source, language: spanish ? "Spanish" : "English" },
    property: { address: d.address, relation: d.kind === "visited" ? "the home the lead visited at an open house" : "the lead's own home" },
    mlsState: d.mlsData ? "matched" : "No MLS data yet",
    estimates: d.estimates.map((e) => ({ by: e.basis === "agent" ? "the agent" : "nearby sold comps", low: e.low, high: e.high, compsUsed: e.compsUsed })),
    history: d.history.map((h) => (h.src === "mls" ? { status: h.status, originalListPrice: h.originalListPrice, listPrice: h.listPrice, closePrice: h.closePrice, closeYear: h.closeDate ? h.closeDate.slice(0, 4) : null } : { event: h.event, price: h.price, year: h.date ? h.date.slice(0, 4) : null })),
    agentName: agent.name || "",
  };
  const system = [
    "You help a real estate agent decide the next step with a new lead. Output is shown to the agent, who copies it; nothing is sent.",
    `Write in ${spanish ? "Spanish" : "English"}.`,
    "Use ONLY the facts in the JSON. Never invent a value, price, date, time, statistic, listing, or event. If the data says 'No MLS data yet', say nothing about value or history.",
    "Call any value an estimate, never a fact or an appraisal. No links, no guarantees, no fair-housing-sensitive wording, no description of people or neighborhoods.",
    'Return JSON only: {"step": string, "message": string}. "step" = 1-2 sentences telling the agent what to do next (max 300 characters). "message" = a short friendly text the agent could send the lead (max 250 characters) that contains NO numbers except the street address.',
  ].join(" ");
  return { system, user: JSON.stringify(facts) };
}

export async function writeNextStep(p, d, { agent = {}, generate } = {}) {
  const tpl = { ...templateNextStep(p, d, { agent }), source: "template" };
  if ((p.tags || []).includes("No contact consent")) return { ...tpl, reason: "no_consent" };
  if (!generate) return { ...tpl, reason: "ai_not_configured" };
  let raw; try { raw = await generate(nextStepPrompts(p, d, agent)); } catch { return { ...tpl, reason: "ai_error" }; }
  let j = null; try { const a = raw.indexOf("{"), b = raw.lastIndexOf("}"); j = JSON.parse(raw.slice(a, b + 1)); } catch { /* handled below */ }
  const step = String(j?.step || "").trim().slice(0, 400), message = String(j?.message || "").trim().slice(0, 400);
  if (!step) return { ...tpl, reason: "ai_bad_output" };
  const flags = checkFollowUp(`${step}\n${message}`, p, agent, { numbers: snapshotNumbers(d) });
  const bare = message.split(d.address).join(" ");
  if (/\d/.test(bare)) flags.push({ id: "number_in_message", match: (bare.match(/\S*\d\S*/) || [""])[0] });
  if (flags.length) return { ...tpl, reason: "ai_rejected", rejected: flags };
  return { step, message, source: "ai" };
}

// ── badge shown in the people list ──
export function badgeOf(s) {
  if (!s) return null;
  const e = s.estimates.find((x) => x.basis === "cma") || s.estimates.find((x) => x.basis === "agent");
  if (e) return { k: e.basis, a: e.low, b: e.high };
  const sold = s.history.find((h) => h.status === "sold" && h.closePrice) || s.history.find((h) => h.event === "sold" && h.price);
  if (sold) return { k: "sold", a: sold.closePrice || sold.price };
  return { k: s.mlsData ? "hist" : "none" };
}

// ── persistence ──
export async function getSnapshot(redis, id) {
  const raw = await redis.get(snapKey(id));
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}
export async function dropSnapshot(redis, p) {
  await redis.del(snapKey(p.id));
  if (p.snap) { delete p.snap; await savePersonRaw(redis, p); }
}

// Rebuild the facts (and the next step). `ai` = { generate, agent } to try the AI wording, else the template.
export async function refreshSnapshot(redis, person, { mls, nowMs, ai = null, agent = {}, keepSuggestion = false }) {
  const data = await buildSnapshotData({ redis, person, mls, nowMs });
  if (!data) { await dropSnapshot(redis, person); return null; }
  const prev = keepSuggestion ? await getSnapshot(redis, person.id) : null;
  const suggestion = prev && prev.address === data.address && prev.suggestion ? prev.suggestion : { ...(await writeNextStep(person, data, { agent, generate: ai?.generate })), at: nowMs };
  const snap = { ...data, suggestion };
  await redis.set(snapKey(person.id), JSON.stringify(snap));
  person.snap = { ...badgeOf(snap), at: nowMs };
  await savePersonRaw(redis, person);
  return snap;
}

// Intake paths (sign-in, website form, webhook, import, manual add) call this. Template wording only; never throws.
export async function autoSnapshot(redis, person, { mls, nowMs }) {
  try { if (person && snapshotAddress(person)) await refreshSnapshot(redis, person, { mls, nowMs }); } catch { /* the card is a nicety; never block a lead */ }
}
