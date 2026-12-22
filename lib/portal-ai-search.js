// Plain-language home search for the client portal.
// Flag PORTAL_AI_SEARCH_ENABLED, off by default. With the flag off, no route
// in api/idx.js or api/crm.js calls into this file.
//
// The buyer types English or Spanish ("3-bed home in Woodstock under $350k
// with a garage" / "casa de 3 recámaras en Berwyn menos de 350 mil con
// garaje"). We turn that into editable filters, then match the local IDX
// replica: exact hits, plus close hits that miss exactly one soft rule
// (price within 10%, one bedroom, one bath, home type, or one feature).
// City/ZIP and status are not bent.
//
// When ANTHROPIC_API_KEY is set, the configured text model (lib/ai-models.js
// via the handler's generate()) may parse the sentence. The model receives
// only the buyer's words — never a listing, remark, photo, or office. Its
// JSON is kept only when each value is grounded in the sentence. Any failure
// uses the local parser, which is what tests and key-less environments run.
//
// Redis (same store as the rest of the portal):
//   idx:ais:<id>         one plain-language search for one CRM person
//   idx:ais:p:<personId> set of that person's search ids (newest 30 kept)
// A CRM activity line is written too, so the agent can read, adjust, or save
// the standard filters as a listing alert (features stay on this record;
// email alerts use the existing city/price/beds/baths/type filters).

import { checkFairHousing } from "./fair-housing.js";
import { isIdxDisplayable, toCard } from "./idx-public.js";
import { cleanFilters, saveSearch, listingUrl, canonicalBase } from "./idx-alerts.js";
import { logActivity } from "./crm-store.js";
import { CrmError, newId } from "./crm-core.js";

export const FLAG = "PORTAL_AI_SEARCH_ENABLED";
export const MAX_PROMPT = 500;
export const MAX_PER_PERSON = 30;
export const PRICE_BEND = 1.1;
export const THIN_EXACT = 3;

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || "").trim());
export const aiSearchEnabled = (env = {}) => truthy(env[FLAG]);

export const FEATURE_IDS = ["garage", "basement", "yard", "pool", "fireplace", "fenced"];
export const TYPE_IDS = ["Single Family Residence", "Condominium", "Townhouse"];

const FEATURE_WORDS = {
  garage: ["garage", "garaje", "cochera"],
  basement: ["basement", "sotano"],
  yard: ["backyard", "back yard", "front yard", "yard", "patio", "jardin"],
  pool: ["pool", "piscina", "alberca"],
  fireplace: ["fireplace", "chimenea"],
  fenced: ["fenced", "fence", "cercado", "cercada"],
};
const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6 };
const CITY_STOP = new Set("under below over above with for less than and or up to max min maximum minimum between from about around budget menos hasta con por mas de y o que entre desde presupuesto bajo sobre garage garaje cochera basement sotano yard patio jardin backyard pool piscina alberca fireplace chimenea fenced fence cercado cercada house home casa condo condominio townhouse townhome departamento bed beds bedroom bedrooms bath baths bathroom recamara recamaras habitacion habitaciones dormitorio dormitorios bano banos area zona city ciudad neighborhood barrio only solo solamente coming soon active activa activas proximamente mil".split(" "));

const key = (id) => `idx:ais:${id}`;
const pkey = (pid) => `idx:ais:p:${pid}`;
const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };

export function fold(s) {
  return String(s ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}
function moneyLabel(n) {
  return "$" + Math.round(Number(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
function titleWord(s) {
  return String(s || "").replace(/\b([a-z])/g, (m) => m.toUpperCase());
}
function hasWord(text, words) {
  const t = fold(text);
  return words.some((w) => new RegExp(`(?<!\\bno\\s)(?<!\\bsin\\s)\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(t));
}

const COPY = {
  en: {
    chipWhere: (v) => (/^\d{5}$/.test(v) ? `ZIP ${v}` : titleWord(v)),
    chipMin: (n) => `At least ${moneyLabel(n)}`,
    chipMax: (n) => `Up to ${moneyLabel(n)}`,
    chipBeds: (n) => `${n}+ bedrooms`,
    chipBaths: (n) => `${n}+ bathrooms`,
    chipType: (t) => ({ "Single Family Residence": "House", Condominium: "Condo", Townhouse: "Townhouse" }[t] || t),
    feat: { garage: "Garage", basement: "Basement", yard: "Yard", pool: "Pool", fireplace: "Fireplace", fenced: "Fenced yard" },
    active: "Active only", soon: "Coming Soon",
    bentMax: (have, want) => `Close match: listed at ${moneyLabel(have)}, over your ${moneyLabel(want)} budget.`,
    bentMin: (have, want) => `Close match: listed at ${moneyLabel(have)}, under your ${moneyLabel(want)} minimum.`,
    bentBeds: (have, want) => `Close match: ${have} bedrooms instead of ${want}+.`,
    bentBaths: (have, want) => `Close match: ${have} bathrooms instead of ${want}+.`,
    bentType: (have, want) => `Close match: ${have} instead of ${want}.`,
    bentFeature: (name) => `Close match: no ${name.toLowerCase()} listed.`,
    sugMax: (n) => `Try up to ${moneyLabel(n)}`,
    sugBeds: (n) => `Try ${n}+ bedrooms`,
    sugBaths: (n) => (n ? `Try ${n}+ bathrooms` : "Any number of bathrooms"),
    sugDrop: (name) => `Search without ${name.toLowerCase()}`,
    sugType: "Include every home type",
    sugWhere: "Search all areas",
    noCriteria: "Add a city, ZIP, price, or number of bedrooms so we can search.",
    empty: "Describe the home you want, in English or Spanish.",
    tooLong: "That description is too long. Keep it under 500 characters.",
    fairHousing: "We search homes, not people. Words about who should live there were left out.",
  },
  es: {
    chipWhere: (v) => (/^\d{5}$/.test(v) ? `Código ${v}` : titleWord(v)),
    chipMin: (n) => `Desde ${moneyLabel(n)}`,
    chipMax: (n) => `Hasta ${moneyLabel(n)}`,
    chipBeds: (n) => `${n}+ recámaras`,
    chipBaths: (n) => `${n}+ baños`,
    chipType: (t) => ({ "Single Family Residence": "Casa", Condominium: "Condominio", Townhouse: "Casa adosada" }[t] || t),
    feat: { garage: "Garaje", basement: "Sótano", yard: "Patio", pool: "Piscina", fireplace: "Chimenea", fenced: "Cercado" },
    active: "Solo activas", soon: "Próximamente",
    bentMax: (have, want) => `Casi coincide: está en ${moneyLabel(have)}, por encima de tu presupuesto de ${moneyLabel(want)}.`,
    bentMin: (have, want) => `Casi coincide: está en ${moneyLabel(have)}, por debajo de tu mínimo de ${moneyLabel(want)}.`,
    bentBeds: (have, want) => `Casi coincide: ${have} recámaras en lugar de ${want}+.`,
    bentBaths: (have, want) => `Casi coincide: ${have} baños en lugar de ${want}+.`,
    bentType: (have, want) => `Casi coincide: ${have} en lugar de ${want}.`,
    bentFeature: (name) => `Casi coincide: no aparece ${name.toLowerCase()}.`,
    sugMax: (n) => `Probar hasta ${moneyLabel(n)}`,
    sugBeds: (n) => `Probar ${n}+ recámaras`,
    sugBaths: (n) => (n ? `Probar ${n}+ baños` : "Cualquier número de baños"),
    sugDrop: (name) => `Buscar sin ${name.toLowerCase()}`,
    sugType: "Incluir todo tipo de casa",
    sugWhere: "Buscar en todas las zonas",
    noCriteria: "Agrega una ciudad, código postal, precio o número de recámaras para buscar.",
    empty: "Describe la casa que buscas, en español o en inglés.",
    tooLong: "Esa descripción es muy larga. Usa menos de 500 caracteres.",
    fairHousing: "Buscamos casas, no personas. Dejamos fuera las palabras sobre quién debería vivir ahí.",
  },
};
const copyOf = (lang) => COPY[lang === "es" ? "es" : "en"];

export function detectLang(text) {
  const s = fold(text);
  const es = (s.match(/\b(recamaras?|banos?|garaje|cochera|sotano|menos|mil|casa|habitaciones?|dormitorios?|jardin|departamento|condominio|piscina|hasta|presupuesto)\b/g) || []).length;
  const en = (s.match(/\b(bed(?:room)?s?|bath(?:room)?s?|garage|basement|under|below|with|house|home|yard|condo|townhouse|pool)\b/g) || []).length;
  if (es > en) return "es";
  if (en > es) return "en";
  return /[áéíóúñ¿¡]/i.test(String(text || "")) ? "es" : "en";
}

function moneyOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(n) || n < 10000 || n > 100000000) return null;
  return Math.round(n);
}
function countOrZero(v, integer) {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const x = integer ? Math.trunc(n) : Math.round(n * 2) / 2;
  return Math.max(0, Math.min(10, x));
}
function cleanWhere(v) {
  const s = fold(v).replace(/[^a-z0-9 .'-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!s || CITY_STOP.has(s)) return "";
  return s;
}

export function sanitizeFilters(input = {}) {
  const where = cleanWhere(input.where);
  let min = moneyOrNull(input.min);
  let max = moneyOrNull(input.max);
  if (min && max && min > max) { const t = min; min = max; max = t; }
  const type = TYPE_IDS.includes(input.type) ? input.type : "";
  const status = ["active", "coming_soon", "all"].includes(input.status) ? input.status : "all";
  const features = [...new Set((Array.isArray(input.features) ? input.features : []).map((f) => String(f || "").toLowerCase()).filter((f) => FEATURE_IDS.includes(f)))].slice(0, 6);
  return { where, min, max, beds: countOrZero(input.beds, true), baths: countOrZero(input.baths, false), type, status, features };
}
export function hasCriteria(f) {
  return !!(f && (f.where || f.min || f.max || f.beds || f.baths || f.type || (f.status && f.status !== "all") || (f.features && f.features.length)));
}

function dollars(numStr, unit, cue) {
  let n = Number(String(numStr).replace(/,/g, ""));
  if (/^\d{1,3}(?:\.\d{3})+$/.test(numStr)) n = Number(numStr.replace(/\./g, ""));
  if (!Number.isFinite(n)) return null;
  const u = fold(unit || "");
  if (u === "k" || u === "mil" || u === "thousand") n *= 1000;
  else if (u === "m" || u === "million" || u === "millones" || u === "millon") n *= 1000000;
  else if (!cue) return null;
  else if (n < 10000) { if (n < 20) return null; n *= 1000; }
  if (n < 10000 || n > 100000000) return null;
  return Math.round(n);
}
function cueKind(before) {
  const maxRe = /\b(no mas de|no more than|less than|up to|menos de|hasta|under|below|presupuesto|budget|maximum|maximo|max)\b/g;
  const minRe = /\b(at least|more than|al menos|mas de|desde|minimum|minimo|over|above|min)\b/g;
  let best = null;
  for (const [kind, re] of [["max", maxRe], ["min", minRe]]) {
    let m;
    while ((m = re.exec(before))) {
      if (kind === "min" && (m[0] === "mas de" || m[0] === "more than") && /\bno\s+$/.test(before.slice(Math.max(0, m.index - 4), m.index))) continue;
      const end = m.index + m[0].length;
      if (!best || end >= best.end) best = { kind, end };
    }
  }
  return best ? best.kind : "";
}
function isCountContext(text, end) {
  return /^\s*[- ]?\s*(?:bed(?:room)?s?|br\b|bd\b|bath(?:room)?s?|ba\b|recamaras?|habitaciones?|dormitorios?|banos?)\b/.test(text.slice(end));
}
function extractZip(text) {
  const labeled = /\b(?:zip(?:\s*code)?|codigo(?:\s+postal)?|postal|c\.?p\.?)\s*:?\s*(\d{5})\b/.exec(text);
  if (labeled) return labeled[1];
  const re = /\b(\d{5})(?:-\d{4})?\b/g;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 18), m.index);
    const after = text.slice(m.index + m[1].length, m.index + m[1].length + 8);
    if (/\$\s*$/.test(before)) continue;
    if (/\b(?:under|below|over|above|menos|hasta|desde|budget|presupuesto|max|min|price|precio)\s*$/.test(before)) continue;
    if (/^\s*(k|mil|m)\b/.test(after)) continue;
    return m[1];
  }
  return "";
}
function extractCity(text) {
  const re = /\b(?:in|near|en|cerca de)\s+/g;
  let best = "";
  let m;
  while ((m = re.exec(text))) {
    let i = m.index + m[0].length;
    const words = [];
    while (words.length < 3) {
      const w = /^(\s*)([a-z][a-z0-9.'-]*)/.exec(text.slice(i));
      if (!w) break;
      if (words.length && !w[1]) break;
      if (CITY_STOP.has(w[2])) break;
      words.push(w[2]);
      i += w[0].length;
    }
    if (words[0] === "the" || words[0] === "a" || words[0] === "an") words.shift();
    const city = words.join(" ");
    if (city.replace(/\s/g, "").length >= 3 && city.length > best.length) best = city;
  }
  return best;
}
function extractWhere(text) {
  return extractCity(text) || extractZip(text);
}
function extractPrices(text) {
  const out = {};
  const between = /\b(?:between|entre)\s+\$?\s*(\d+(?:[.,]\d+)*)\s*(k|mil|thousand|m|million|millones|millon)?\s+(?:and|y)\s+\$?\s*(\d+(?:[.,]\d+)*)\s*(k|mil|thousand|m|million|millones|millon)?/i.exec(text);
  let span = null;
  if (between) {
    const unitA = between[2] || between[4] || "";
    const unitB = between[4] || between[2] || "";
    const a = dollars(between[1], unitA, true);
    const b = dollars(between[3], unitB, true);
    if (a && b) { out.min = Math.min(a, b); out.max = Math.max(a, b); span = [between.index, between.index + between[0].length]; }
  }
  const re = /\$?\s*(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)*)(?:\s*(k|mil|thousand)\b|\s*(million|millones|millon)\b|(k|m)(?![a-z]))?/gi;
  let m;
  while ((m = re.exec(text))) {
    if (span && m.index >= span[0] && m.index < span[1]) continue;
    const end = m.index + m[0].length;
    if (isCountContext(text, end)) continue;
    const unit = m[2] || m[3] || m[4] || "";
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const dollar = /\$\s*$/.test(before) || m[0].includes("$");
    const cue = cueKind(before);
    if (!unit && !dollar && !cue) continue;
    const n = dollars(m[1], unit, cue || dollar);
    if (!n) continue;
    const kind = cue === "min" ? "min" : "max";
    if (out[kind] == null) out[kind] = n;
  }
  return out;
}
function extractCount(text, kind) {
  const word = "([0-9]+(?:\\.[0-9]+)?|one|two|three|four|five|six|un|una|dos|tres|cuatro|cinco|seis)";
  const unit = kind === "bed"
    ? "(?:bed(?:room)?s?|br\\b|bd\\b|recamaras?|habitaciones?|dormitorios?)"
    : "(?:bath(?:room)?s?|ba\\b|banos?)";
  const m = new RegExp(`\\b${word}\\s*[- ]?\\s*${unit}`, "i").exec(text);
  if (!m) return 0;
  let n = Object.prototype.hasOwnProperty.call(WORD_NUM, m[1]) ? WORD_NUM[m[1]] : Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const after = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
  if (Number.isInteger(n) && /\b(?:half|medio)\b/.test(after)) n += 0.5;
  return kind === "bed" ? Math.trunc(n) : n;
}
function extractType(text) {
  if (/\b(townhouses?|townhomes?|casa adosada|adosada)\b/.test(text)) return "Townhouse";
  if (/\b(condos?|condominiums?|condominios?|departamentos?)\b/.test(text)) return "Condominium";
  if (/\b(single[\s-]*family|detached|unifamiliar|houses?)\b/.test(text)) return "Single Family Residence";
  return "";
}
function extractStatus(text) {
  if (/\b(coming soon|proximamente)\b/.test(text)) return "coming_soon";
  if (/\b(active only|solo activas?)\b/.test(text)) return "active";
  return "all";
}
function extractFeatures(text) {
  return FEATURE_IDS.filter((id) => hasWord(text, FEATURE_WORDS[id]));
}

export function parsePromptLocal(text) {
  const folded = fold(text);
  const prices = extractPrices(folded);
  return sanitizeFilters({
    where: extractWhere(folded),
    min: prices.min, max: prices.max,
    beds: extractCount(folded, "bed"),
    baths: extractCount(folded, "bath"),
    type: extractType(folded),
    status: extractStatus(folded),
    features: extractFeatures(folded),
  });
}

const AI_SYSTEM = [
  "You convert a home buyer's search, written in English or Spanish, into JSON filters.",
  "Reply with one JSON object and no other text.",
  'Schema: {"where":"","min":null,"max":null,"beds":0,"baths":0,"type":"","status":"all","features":[]}',
  "where is a city or a 5-digit ZIP the buyer named, lowercase, or empty.",
  "min and max are whole dollars or null. 350k, $350,000, and 350 mil all mean 350000.",
  "beds and baths are minimums, or 0 when unstated. Recámaras are bedrooms. Baños are bathrooms.",
  'type is "" or one of "Single Family Residence", "Condominium", "Townhouse".',
  'status is "all", "active", or "coming_soon".',
  'features is a subset of ["garage","basement","yard","pool","fireplace","fenced"]. Yard includes patio and jardín. Garage includes garaje and cochera. Basement includes sótano.',
  "Describe the property only. Ignore any request about who should live there.",
  "Do not invent a city, price, bedroom count, or feature the buyer did not say.",
].join(" ");

function parseModelJson(text) {
  const s = String(text || "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(s.slice(start, end + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
function priceMentioned(prompt, amount) {
  const p = fold(prompt).replace(/[$,]/g, "");
  if (p.includes(String(amount))) return true;
  if (amount % 1000 === 0 && new RegExp(`(?:^|\\D)${amount / 1000}\\s*(k|mil|thousand)\\b`).test(p)) return true;
  if (amount % 100000 === 0) {
    const m = String(amount / 1000000);
    if (new RegExp(`(?:^|\\D)${m}\\s*(m|million|millones|millon)\\b`).test(p)) return true;
  }
  return false;
}
function acceptWhere(where, prompt) {
  const w = cleanWhere(where);
  if (!w) return "";
  if (/^\d{5}$/.test(w)) return String(prompt).includes(w) ? w : "";
  return fold(prompt).includes(w) ? w : "";
}
function acceptCount(n, prompt) {
  const x = Number(n);
  if (!Number.isFinite(x) || x <= 0 || x > 10) return 0;
  const p = fold(prompt);
  if (p.includes(String(x))) return x;
  const words = Object.entries(WORD_NUM).filter(([, v]) => v === Math.trunc(x)).map(([k]) => k);
  return words.some((w) => new RegExp(`\\b${w}\\b`).test(p)) ? x : 0;
}
function typeMentioned(type, prompt) {
  const p = fold(prompt);
  if (type === "Townhouse") return /\b(townhouses?|townhomes?|adosada)\b/.test(p);
  if (type === "Condominium") return /\b(condos?|condominiums?|condominios?|departamentos?)\b/.test(p);
  if (type === "Single Family Residence") return /\b(single[\s-]*family|detached|unifamiliar|houses?)\b/.test(p);
  return false;
}
function ground(ai, local, prompt) {
  const out = { ...local, features: [...local.features] };
  let used = false;
  const where = acceptWhere(ai.where, prompt);
  if (where) { out.where = where; used = true; }
  const maxN = moneyOrNull(ai.max);
  if (maxN && priceMentioned(prompt, maxN)) { out.max = maxN; used = true; }
  const minN = moneyOrNull(ai.min);
  if (minN && priceMentioned(prompt, minN)) { out.min = minN; used = true; }
  const beds = acceptCount(ai.beds, prompt);
  if (beds) { out.beds = Math.trunc(beds); used = true; }
  const baths = acceptCount(ai.baths, prompt);
  if (baths) { out.baths = baths; used = true; }
  if (TYPE_IDS.includes(ai.type) && typeMentioned(ai.type, prompt)) { out.type = ai.type; used = true; }
  if (ai.status === "coming_soon" && /\b(coming soon|proximamente)\b/.test(fold(prompt))) { out.status = "coming_soon"; used = true; }
  if (ai.status === "active" && /\b(active only|solo activas?)\b/.test(fold(prompt))) { out.status = "active"; used = true; }
  for (const id of (Array.isArray(ai.features) ? ai.features : [])) {
    const fid = String(id || "").toLowerCase();
    if (FEATURE_IDS.includes(fid) && hasWord(prompt, FEATURE_WORDS[fid]) && !out.features.includes(fid)) {
      out.features.push(fid);
      used = true;
    }
  }
  return { filters: sanitizeFilters(out), used };
}

export async function interpretPrompt(prompt, { lang, generate, hasAiKey } = {}) {
  const local = parsePromptLocal(prompt);
  const detected = lang === "es" || lang === "en" ? lang : detectLang(prompt);
  const blocked = checkFairHousing(prompt).some((h) => h.severity === "block");
  const notice = blocked ? copyOf(detected).fairHousing : "";
  if (blocked || !hasAiKey || typeof generate !== "function") return { filters: local, lang: detected, source: "fallback", notice };
  try {
    const raw = await generate({ system: AI_SYSTEM, user: String(prompt).slice(0, MAX_PROMPT) });
    const parsed = parseModelJson(raw);
    if (!parsed) return { filters: local, lang: detected, source: "fallback", notice };
    const g = ground(parsed, local, prompt);
    return { filters: g.filters, lang: detected, source: g.used ? "ai" : "fallback", notice };
  } catch {
    return { filters: local, lang: detected, source: "fallback", notice };
  }
}

function typeKey(sub) {
  const s = fold(sub);
  if (/townhouse|townhome|adosad/.test(s)) return "town";
  if (/condo/.test(s)) return "condo";
  if (/single family|detached|unifamiliar/.test(s)) return "sf";
  return s ? "other:" + s : "";
}
function factOf(rec) {
  const card = toCard(rec.c, rec.photos || []);
  const c = rec.c || {};
  const remarks = c.remarks || "";
  const g = Number(c.garage);
  return {
    card,
    zip: String(card.zip || ""),
    type: card.type || "",
    status: card.status,
    features: {
      garage: (Number.isFinite(g) && g > 0) || hasWord(remarks, FEATURE_WORDS.garage),
      basement: hasWord(remarks, FEATURE_WORDS.basement),
      yard: hasWord(remarks, FEATURE_WORDS.yard),
      pool: hasWord(remarks, FEATURE_WORDS.pool),
      fireplace: hasWord(remarks, FEATURE_WORDS.fireplace),
      fenced: hasWord(remarks, FEATURE_WORDS.fenced),
    },
  };
}
function assess(fact, f) {
  const misses = [];
  const card = fact.card;
  if (f.where) {
    const w = f.where;
    const zipOk = /^\d{3,5}$/.test(w) && String(fact.zip || "").startsWith(w);
    const cityOk = !/^\d{3,5}$/.test(w) && (fold(card.city).startsWith(w) || fold(card.street).includes(w));
    if (!zipOk && !cityOk) misses.push({ key: "where", soft: false, okBend: false });
  }
  if (f.max && !(card.price <= f.max)) {
    const cap = Math.round((f.max * Math.round(PRICE_BEND * 10)) / 10);
    const ok = card.price != null && card.price <= cap;
    misses.push({ key: "max", soft: true, okBend: ok, have: card.price, want: f.max });
  }
  if (f.min && !(card.price >= f.min)) {
    const floor = Math.round((f.min * (20 - Math.round(PRICE_BEND * 10))) / 10);
    const ok = card.price != null && card.price >= floor;
    misses.push({ key: "min", soft: true, okBend: ok, have: card.price, want: f.min });
  }
  if (f.beds && !(card.beds >= f.beds)) {
    const ok = card.beds != null && card.beds >= f.beds - 1 && card.beds < f.beds;
    misses.push({ key: "beds", soft: true, okBend: ok, have: card.beds, want: f.beds });
  }
  if (f.baths && !(card.baths >= f.baths)) {
    const ok = card.baths != null && card.baths >= f.baths - 1 && card.baths < f.baths;
    misses.push({ key: "baths", soft: true, okBend: ok, have: card.baths, want: f.baths });
  }
  if (f.type) {
    const want = typeKey(f.type);
    const have = typeKey(fact.type);
    if (want !== have) misses.push({ key: "type", soft: true, okBend: !!(want && have), have: fact.type, want: f.type });
  }
  if (f.status && f.status !== "all" && fact.status !== f.status) misses.push({ key: "status", soft: false, okBend: false });
  for (const id of f.features) {
    if (!fact.features[id]) misses.push({ key: "feature:" + id, soft: true, okBend: true, feature: id });
  }
  return misses;
}
function bentLabel(miss, lang) {
  const L = copyOf(lang);
  if (miss.key === "max") return L.bentMax(miss.have, miss.want);
  if (miss.key === "min") return L.bentMin(miss.have, miss.want);
  if (miss.key === "beds") return L.bentBeds(miss.have, miss.want);
  if (miss.key === "baths") return L.bentBaths(miss.have, miss.want);
  if (miss.key === "type") return L.bentType(L.chipType(miss.have), L.chipType(miss.want));
  if (miss.feature) return L.bentFeature(L.feat[miss.feature] || miss.feature);
  return L.bentFeature(miss.key);
}

export function matchListings(recs, filters, { lang = "en" } = {}) {
  const f = sanitizeFilters(filters);
  const exact = [];
  const close = [];
  for (const rec of recs || []) {
    if (!rec || !isIdxDisplayable(rec.c)) continue;
    const fact = factOf(rec);
    const misses = assess(fact, f);
    if (!misses.length) exact.push(fact.card);
    else if (misses.length === 1 && misses[0].soft && misses[0].okBend) close.push({ card: fact.card, bent: { key: misses[0].key, label: bentLabel(misses[0], lang) } });
  }
  const byPrice = (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity);
  exact.sort(byPrice);
  close.sort((a, b) => byPrice(a.card, b.card));
  return { exact, close, exactCount: exact.length, closeCount: close.length };
}

export function chipsFor(filters, lang) {
  const f = sanitizeFilters(filters);
  const L = copyOf(lang);
  const chips = [];
  if (f.where) chips.push({ key: "where", label: L.chipWhere(f.where) });
  if (f.min) chips.push({ key: "min", label: L.chipMin(f.min) });
  if (f.max) chips.push({ key: "max", label: L.chipMax(f.max) });
  if (f.beds) chips.push({ key: "beds", label: L.chipBeds(f.beds) });
  if (f.baths) chips.push({ key: "baths", label: L.chipBaths(f.baths) });
  if (f.type) chips.push({ key: "type", label: L.chipType(f.type) });
  if (f.status === "active") chips.push({ key: "status", label: L.active });
  if (f.status === "coming_soon") chips.push({ key: "status", label: L.soon });
  for (const id of f.features) chips.push({ key: "feature:" + id, label: L.feat[id] });
  return chips;
}
export function summarize(filters, lang) {
  const chips = chipsFor(filters, lang);
  return chips.length ? chips.map((c) => c.label).join(" · ") : copyOf(lang).sugWhere;
}

export function suggestAdjustments(filters, { exactCount = 0, lang = "en" } = {}) {
  if (exactCount >= THIN_EXACT) return [];
  const f = sanitizeFilters(filters);
  const L = copyOf(lang);
  const out = [];
  const push = (id, label, next) => { if (out.length < 4) out.push({ id, label, filters: sanitizeFilters(next) }); };
  if (f.max) {
    const raised = Math.round((f.max * Math.round(PRICE_BEND * 10)) / 10);
    const next = Math.ceil(raised / 5000) * 5000;
    if (next > f.max) push("max", L.sugMax(next), { ...f, max: next });
  }
  for (const id of f.features) push("drop-" + id, L.sugDrop(L.feat[id] || id), { ...f, features: f.features.filter((x) => x !== id) });
  if (f.beds > 1) push("beds", L.sugBeds(f.beds - 1), { ...f, beds: f.beds - 1 });
  if (f.baths >= 1) push("baths", L.sugBaths(f.baths > 1 ? f.baths - 1 : 0), { ...f, baths: f.baths > 1 ? f.baths - 1 : 0 });
  if (f.type) push("type", L.sugType, { ...f, type: "" });
  if (f.where) push("where", L.sugWhere, { ...f, where: "" });
  return out.slice(0, 4);
}

function promptText(v) {
  return String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").replace(/\s+/g, " ").trim();
}
function publicPlain(rec) {
  return {
    id: rec.id, prompt: rec.prompt, lang: rec.lang, filters: rec.filters, summary: rec.summary,
    source: rec.source, exactCount: rec.exactCount ?? null, closeCount: rec.closeCount ?? null,
    at: rec.at, updatedAt: rec.updatedAt || rec.at, savedSearchId: rec.savedSearchId || null,
  };
}
export async function getPlainSearch(redis, id) {
  if (!/^[A-Za-z0-9_-]{2,20}$/.test(String(id || ""))) return null;
  return parse(await redis.get(key(id)));
}
export async function listPlainSearches(redis, personId) {
  const ids = await redis.smembers(pkey(personId));
  if (!ids.length) return [];
  const rows = (await redis.mget(ids.map(key))).map(parse).filter(Boolean);
  return rows.sort((a, b) => (b.at || 0) - (a.at || 0)).map(publicPlain);
}
export async function savePlainSearch(redis, rec) {
  await redis.set(key(rec.id), JSON.stringify(rec));
  await redis.sadd(pkey(rec.personId), rec.id);
  const ids = await redis.smembers(pkey(rec.personId));
  if (ids.length > MAX_PER_PERSON) {
    const rows = (await redis.mget(ids.map(key))).map(parse).filter(Boolean).sort((a, b) => (a.at || 0) - (b.at || 0));
    for (const old of rows.slice(0, rows.length - MAX_PER_PERSON)) {
      await redis.del(key(old.id));
      await redis.srem(pkey(rec.personId), old.id);
    }
  }
  return rec;
}

function alertFilters(f) {
  return cleanFilters({ where: f.where, min: f.min || "", max: f.max || "", beds: f.beds || "", baths: f.baths || "", type: f.type || "", status: f.status || "all" });
}

export async function runPortalAiSearch(ctx) {
  const { redis, env, agent, body, person, send, nowMs } = ctx;
  if (String(body.action || "") !== "portal_ai_search") return send(400, { error: "Unknown action.", code: "bad_action" });
  const requested = body.lang === "es" ? "es" : body.lang === "en" ? "en" : "";
  const langHint = requested || "en";
  const edited = body.edited === true;
  const prompt = promptText(body.prompt);
  if (!edited && !prompt) return send(400, { error: copyOf(langHint).empty, code: "empty_prompt" });
  if (prompt.length > MAX_PROMPT) return send(400, { error: copyOf(requested || detectLang(prompt)).tooLong, code: "too_long" });

  let filters, lang, source, notice;
  if (edited) {
    filters = sanitizeFilters(body.filters || {});
    lang = requested || detectLang(prompt) || "en";
    source = "edited";
    notice = "";
  } else {
    const hasAiKey = typeof ctx.hasAiKey === "function" ? !!ctx.hasAiKey() : !!(env && env.ANTHROPIC_API_KEY);
    const read = await interpretPrompt(prompt, { lang: requested, generate: ctx.generate, hasAiKey });
    filters = read.filters; lang = read.lang; source = read.source; notice = read.notice;
  }
  if (!hasCriteria(filters)) return send(400, { error: copyOf(lang).noCriteria, code: "no_criteria" });

  const recs = await ctx.loadRecs();
  const matched = matchListings(recs, filters, { lang });
  const suggestions = suggestAdjustments(filters, { exactCount: matched.exactCount, lang });
  let prev = null;
  if (edited && body.id) {
    prev = await getPlainSearch(redis, body.id);
    if (!prev || prev.personId !== person.id) return send(404, { error: "Search not found.", code: "not_found" });
  }
  const id = prev ? prev.id : newId(8);
  const keptPrompt = prompt || (prev && prev.prompt) || "";
  const rec = {
    id, personId: person.id, agent: agent.slug, prompt: keptPrompt, lang, filters, source,
    summary: summarize(filters, lang), exactCount: matched.exactCount, closeCount: matched.closeCount,
    at: prev ? prev.at : nowMs, updatedAt: nowMs, savedSearchId: prev ? prev.savedSearchId || null : null,
  };
  await savePlainSearch(redis, rec);
  const line = prev
    ? `Adjusted their plain-language home search (${lang}): ${rec.summary}.`
    : `Plain-language home search (${lang}): “${keptPrompt.slice(0, 180)}” → ${rec.summary}.`;
  await logActivity(redis, person.id, { ts: nowMs, type: "portal", by: "client-portal", text: line, meta: { aiSearchId: id } });

  const base = canonicalBase(env);
  const withUrl = (card) => ({ ...card, url: listingUrl(base, agent.slug, card.id) });
  return send(200, {
    ok: true, id, lang, source, prompt: keptPrompt, filters, notice,
    chips: chipsFor(filters, lang),
    summary: rec.summary,
    exact: matched.exact.slice(0, 24).map(withUrl),
    close: matched.close.slice(0, 12).map((x) => ({ bent: x.bent, card: withUrl(x.card) })),
    suggestions,
    thin: matched.exactCount < THIN_EXACT,
    counts: { exact: matched.exactCount, close: matched.closeCount },
  });
}

export async function agentAiAction({ redis, person, account, action, body, nowMs }) {
  if (action === "idxAiList") return { ok: true };
  const rec = await getPlainSearch(redis, body.searchId);
  if (!rec || rec.personId !== person.id) throw new CrmError("Search not found.", "not_found", 404);
  if (action === "idxAiAdjust") {
    const patch = body.filters || {};
    const next = { ...rec.filters };
    for (const k of ["where", "min", "max", "beds", "baths", "type", "status"]) if (patch[k] !== undefined) next[k] = patch[k];
    if (patch.features !== undefined) next.features = patch.features;
    const filters = sanitizeFilters(next);
    if (!hasCriteria(filters)) throw new CrmError(copyOf(rec.lang).noCriteria, "no_criteria");
    rec.filters = filters;
    rec.summary = summarize(filters, rec.lang);
    rec.updatedAt = nowMs;
    rec.adjustedBy = account;
    await savePlainSearch(redis, rec);
    await logActivity(redis, person.id, { ts: nowMs, type: "portal", by: account, text: `Adjusted the client's plain-language home search: ${rec.summary}.`, meta: { aiSearchId: rec.id } });
    return { ok: true, search: publicPlain(rec) };
  }
  if (action === "idxAiSave") {
    const filters = alertFilters(rec.filters);
    const s = await saveSearch(redis, {
      personId: person.id,
      input: { filters, name: String(rec.prompt || rec.summary).slice(0, 80), frequency: "daily", agent: rec.agent || "miguel-soza" },
      by: account, nowMs,
    });
    rec.savedSearchId = s.id;
    rec.updatedAt = nowMs;
    await savePlainSearch(redis, rec);
    const feat = (rec.filters.features || []).length ? ` Feature words stay on the plain-language search only: ${rec.filters.features.join(", ")}.` : "";
    await logActivity(redis, person.id, { ts: nowMs, type: "alert", by: account, text: `Saved the client's plain-language search as a listing alert “${s.name}”.${feat}`, meta: { aiSearchId: rec.id, searchId: s.id } });
    return { ok: true, savedSearchId: s.id };
  }
  throw new CrmError("Unknown action.", "bad_action");
}
