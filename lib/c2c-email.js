// "Draft a status update email" for the client or the other agent.
// Template first; optional AI draft is checked and REJECTED (template used
// instead) when it mentions a date, number, phone, email, link, or status
// that isn't in the deal record. Copy-to-clipboard only — nothing is sent.
import { checkFairHousing } from "./fair-housing.js";
import { milestoneStatus } from "./c2c-deadlines.js";

const MONTHS_EN = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTHS_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

export function fmtDay(iso, lang = "en") {
  if (!iso) return "";
  const d = new Date(iso + "T12:00:00Z");
  return d.toLocaleDateString(lang === "es" ? "es-US" : "en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
}
const money = (n) => (n || n === 0 ? "$" + Math.round(n).toLocaleString("en-US") : "");
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";

// ── Template ────────────────────────────────────────────────
export function templateEmail(deal, timeline, { audience = "client", lang = "en", today, agent = {} } = {}) {
  const es = lang === "es";
  const addr = deal.property.address;
  const done = timeline.filter((m) => m.done);
  const upcoming = timeline.filter((m) => !m.done && m.date).slice(0, 4);
  const overdue = upcoming.filter((m) => today && milestoneStatus(m, today) === "overdue");
  const who = audience === "agent"
    ? firstName(deal.otherAgent.name)
    : firstName(deal.side === "buyer" ? deal.buyer.name : deal.seller.name);
  const L = (m) => m.label[lang] || m.label.en;
  const lines = [];
  lines.push(who ? (es ? `Hola ${who}:` : `Hi ${who},`) : (es ? "Hola:" : "Hi,"));
  lines.push("");
  lines.push(es ? `Aquí va una actualización rápida sobre ${addr}.` : `Here's a quick status update on ${addr}.`);
  if (done.length) {
    lines.push("");
    lines.push(es ? "Completado:" : "Completed:");
    for (const m of done) lines.push(`• ${m.doneLabel ? m.doneLabel[lang] || m.doneLabel.en : L(m)}`);
  }
  if (upcoming.length) {
    lines.push("");
    lines.push(es ? "Próximos pasos:" : "Coming up:");
    for (const m of upcoming) lines.push(`• ${L(m)} — ${fmtDay(m.date, lang)}${overdue.includes(m) ? (es ? " (pendiente, estamos dando seguimiento)" : " (open — we're following up)") : ""}`);
  }
  if (deal.closingDate) { lines.push(""); lines.push(es ? `Cierre programado: ${fmtDay(deal.closingDate, lang)}.` : `Closing is scheduled for ${fmtDay(deal.closingDate, lang)}.`); }
  lines.push("");
  lines.push(audience === "agent"
    ? (es ? "Avísame si tu lado necesita algo o si alguna fecha no coincide con tus registros." : "Let me know if your side needs anything or if any date doesn't match your records.")
    : (es ? "Las fechas siguen el contrato; si algo cambia te aviso. Escríbeme con cualquier pregunta." : "Dates follow the contract; I'll let you know if anything changes. Reach out with any questions."));
  lines.push("");
  lines.push(es ? "Saludos," : "Thanks,");
  if (agent.name) lines.push(agent.name);
  if (agent.brokerage) lines.push(agent.brokerage);
  if (agent.phone) lines.push(agent.phone);
  const subject = es ? `Actualización: ${addr}` : `Status update: ${addr}`;
  return { subject, body: lines.join("\n") };
}

// ── Fact guard ──────────────────────────────────────────────
const digits = (s) => String(s || "").replace(/\D/g, "");
function md(iso) { return iso ? iso.slice(5) : ""; }

export function dealFacts(deal, timeline, agent = {}) {
  const dates = new Set();
  for (const m of timeline) if (m.date) dates.add(m.date);
  if (deal.contractDate) dates.add(deal.contractDate);
  if (deal.closingDate) dates.add(deal.closingDate);
  const people = [deal.buyer, deal.seller, deal.otherAgent, deal.lender, deal.title, deal.attorneys.listing, deal.attorneys.buyer, agent];
  const phones = new Set(people.map((p) => digits(p && p.phone).slice(-10)).filter((d) => d.length >= 7));
  const emails = new Set(people.map((p) => String((p && p.email) || "").toLowerCase()).filter(Boolean));
  const nums = new Set();
  for (const v of [deal.price, deal.earnest]) if (v || v === 0) nums.add(Math.round(v));
  for (const s of [deal.property.address, deal.property.zip, deal.property.mls, deal.property.city, agent.brokerage]) for (const m of String(s || "").matchAll(/\d+/g)) nums.add(Number(m[0]));
  for (const d of dates) nums.add(Number(d.slice(0, 4)));
  return { dates, mds: new Set([...dates].map(md)), years: new Set([...dates].map((d) => d.slice(0, 4))), phones, emails, nums };
}

// Finds dates written as 2026-12-02, 12/2, 12/2/2026, Dec 2, December 2nd, 2026, 2 de diciembre (de 2026).
export function findDates(text) {
  const s = String(text || "");
  const out = [];
  const p2 = (n) => String(n).padStart(2, "0");
  const push = (m, mo, d, y, idx) => { if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) out.push({ match: m, md: `${p2(mo)}-${p2(d)}`, year: y ? String(y).length === 2 ? "20" + y : String(y) : "", index: idx }); };
  let m;
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((m = iso.exec(s))) push(m[0], +m[2], +m[3], m[1], m.index);
  const slash = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;
  while ((m = slash.exec(s))) push(m[0], +m[1], +m[2], m[3], m.index);
  const enNames = MONTHS_EN.map((x) => `${x.slice(0, 3)}${x.length > 3 ? `(?:${x.slice(3)})?` : ""}`).join("|");
  const en = new RegExp(`\\b(${enNames})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "gi");
  while ((m = en.exec(s))) push(m[0], MONTHS_EN.findIndex((x) => x.startsWith(m[1].toLowerCase().slice(0, 3))) + 1, +m[2], m[3], m.index);
  const esRe = new RegExp(`\\b(\\d{1,2})\\s+de\\s+(${MONTHS_ES.join("|")})(?:\\s+(?:de|del)\\s+(\\d{4}))?`, "gi");
  while ((m = esRe.exec(s))) push(m[0], MONTHS_ES.indexOf(m[2].toLowerCase()) + 1, +m[1], m[3], m.index);
  const esAbbr = /\b(\d{1,2})\s+(?:de\s+)?(ene|feb|mar|abr|may|jun|jul|ago|sept?|oct|nov|dic)\b\.?(?:\s+(?:de\s+)?(\d{4}))?/gi;
  const ab = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  while ((m = esAbbr.exec(s))) push(m[0], ab.indexOf(m[2].toLowerCase().slice(0, 3)) + 1, +m[1], m[3], m.index);
  return out;
}

// Status claims that are only OK when that milestone is marked done.
const CLAIMS = [
  { key: "mortgage", re: /\b(loan|mortgage|financing)\s+(?:is\s+|has\s+been\s+|was\s+)?(?:fully\s+)?(approved|committed|cleared)\b|\bclear(?:ed)?\s+to\s+close\b|\bmortgage\s+commitment\s+(?:has\s+been\s+|was\s+)?(received|issued|in)\b|\b(préstamo|hipoteca|financiamiento)\s+(?:ya\s+)?(?:fue\s+|está\s+|ha\s+sido\s+)?aprobad[oa]\b|\bcompromiso\s+hipotecario\s+(?:ya\s+)?(?:fue\s+)?(recibido|emitido)\b/i },
  { key: "appraisal", re: /\bapprais(?:al|ed)\s+(?:is\s+|has\s+been\s+|was\s+)?(complete[d]?|done|back|finished|came\s+in|in\s+at|at\s+value)\b|\bappraised\s+at\b|\bavalúo\s+(?:ya\s+)?(?:fue\s+|está\s+|ha\s+sido\s+)?(completado|listo|recibido|terminado)\b/i },
  { key: "inspection", re: /\binspection\s+(?:is\s+|has\s+been\s+|was\s+)?(complete[d]?|done|passed|resolved|finished|clean)\b|\binspección\s+(?:ya\s+)?(?:fue\s+|está\s+|ha\s+sido\s+)?(completada|aprobada|resuelta|terminada)\b/i },
  { key: "attorney", re: /\battorney\s+review\s+(?:is\s+|has\s+|has\s+been\s+|was\s+)?(complete[d]?|done|over|ended|closed|concluded|finished)\b|\brevisión\s+de\s+(?:los\s+)?abogados\s+(?:ya\s+)?(?:ha\s+|fue\s+|está\s+)?(terminado|terminada|concluido|concluida|completada)\b/i },
  { key: "earnest", re: /\bearnest\s+money\s+(?:has\s+been\s+|was\s+|is\s+)?(received|deposited|delivered|in)\b|\bdepósito\s+de\s+garantía\s+(?:ya\s+)?(?:fue\s+|ha\s+sido\s+)?(recibido|depositado|entregado)\b/i },
  { key: "closing", re: /\b(?:we|you|it|the\s+deal|the\s+sale)\s+(?:have\s+|has\s+)?closed\b|\bclosing\s+(?:is\s+|was\s+)?(complete[d]?|done|finished)\b|\b(?:ya\s+)?(?:se\s+)?cerró\b/i },
];

// -> [{ id, match, message:{en,es} }]  (every flag rejects the AI draft)
export function checkDraft(text, deal, timeline, agent = {}) {
  const s = String(text || "");
  const f = dealFacts(deal, timeline, agent);
  const flags = [];
  const add = (id, match, en, es) => flags.push({ id, match, message: { en, es } });

  let scrub = s;
  const blank = (m) => " ".repeat(m.length);
  for (const d of findDates(s)) {
    const okMd = f.mds.has(d.md);
    const okYear = !d.year || f.dates.has(`${d.year}-${d.md}`);
    if (!okMd || !okYear) add("date_not_in_deal", d.match, `“${d.match}” isn't one of this deal's dates.`, `“${d.match}” no es una de las fechas de este trato.`);
    scrub = scrub.split(d.match).join(blank(d.match));
  }
  for (const m of s.matchAll(/https?:\/\/\S+|www\.\S+/gi)) { add("link", m[0], "Links aren't allowed in the draft.", "No se permiten enlaces en el borrador."); scrub = scrub.split(m[0]).join(blank(m[0])); }
  for (const m of s.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) {
    if (!f.emails.has(m[0].toLowerCase())) add("email_not_in_deal", m[0], `“${m[0]}” isn't in the deal contacts.`, `“${m[0]}” no está en los contactos del trato.`);
    scrub = scrub.split(m[0]).join(blank(m[0]));
  }
  for (const m of s.matchAll(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g)) {
    if (!f.phones.has(digits(m[0]).slice(-10))) add("phone_not_in_deal", m[0], `“${m[0].trim()}” isn't in the deal contacts.`, `“${m[0].trim()}” no está en los contactos del trato.`);
    scrub = scrub.split(m[0]).join(blank(m[0]));
  }
  for (const m of scrub.matchAll(/\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)/gi)) { add("time_not_in_deal", m[0], `The deal has no time “${m[0]}”.`, `El trato no tiene la hora “${m[0]}”.`); scrub = scrub.split(m[0]).join(blank(m[0])); }
  for (const m of scrub.matchAll(/\$?\d[\d,]*(?:\.\d+)?\s*[kKmM]?\b%?/g)) {
    const raw = m[0].trim();
    let v = Number(raw.replace(/[$,%kKmM\s]/g, ""));
    if (/[kK]$/.test(raw)) v *= 1000; if (/[mM]$/.test(raw)) v *= 1e6;
    if (!Number.isFinite(v)) continue;
    if (!raw.startsWith("$") && !raw.endsWith("%") && v <= 10) continue; // small counts ("3 items")
    if (![...f.nums].some((a) => Math.abs(a - v) <= Math.max(0.5, a * 0.005))) add("number_not_in_deal", raw, `“${raw}” isn't in the deal.`, `“${raw}” no está en el trato.`);
  }
  const done = new Set(timeline.filter((m) => m.done).map((m) => m.key));
  for (const c of CLAIMS) {
    const m = s.match(c.re);
    if (m && !done.has(c.key)) add("status_not_in_deal", m[0], `Says “${m[0]}” but that milestone isn't marked done.`, `Dice “${m[0]}” pero ese hito no está marcado como completado.`);
  }
  if (/\bguarantee[ds]?\b|\bgarantiza(?:do|mos)?\b/i.test(s)) add("promise", s.match(/\bguarantee[ds]?\b|\bgarantiza(?:do|mos)?\b/i)[0], "No guarantees in status updates.", "Sin garantías en las actualizaciones.");
  for (const fh of checkFairHousing(s)) add("fair_housing", fh.match, fh.message.en, fh.message.es);
  return flags;
}

// ── AI ──────────────────────────────────────────────────────
export function emailPrompts(deal, timeline, { audience, lang, today, agent = {} }) {
  const facts = {
    property: [deal.property.address, deal.property.city].filter(Boolean).join(", "),
    recipient: audience === "agent" ? { role: "cooperating agent", name: deal.otherAgent.name } : { role: deal.side === "buyer" ? "buyer client" : "seller client", name: deal.side === "buyer" ? deal.buyer.name : deal.seller.name },
    today,
    closingDate: deal.closingDate || null,
    milestones: timeline.filter((m) => m.date).map((m) => ({ name: m.done && m.doneLabel ? m.doneLabel.en : m.label.en, date: m.date, written: fmtDay(m.date, lang), status: m.done ? "done" : "open" })),
    signature: { name: agent.name || "", brokerage: agent.brokerage || "", phone: agent.phone || "" },
  };
  const system = [
    "You draft short, friendly real-estate transaction status emails for an Illinois listing agent.",
    `Write in ${lang === "es" ? "Spanish" : "English"}.`,
    "Use ONLY the facts in the JSON. Do not add dates, times, amounts, phone numbers, emails, links, or events that are not in it.",
    "Only say a milestone is complete if its status is \"done\". Open milestones are upcoming or pending — never say they are approved, complete, or cleared.",
    "No guarantees, no legal advice, no private notes. Under 160 words.",
    "Return JSON only: {\"subject\": string, \"body\": string}.",
  ].join(" ");
  return { system, user: JSON.stringify(facts) };
}

function parseJson(text) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { const j = JSON.parse(s.slice(a, b + 1)); return j && typeof j.subject === "string" && typeof j.body === "string" ? j : null; } catch { return null; }
}

export async function draftEmail(deal, timeline, { audience = "client", lang = "en", today, agent = {}, generate } = {}) {
  const tpl = templateEmail(deal, timeline, { audience, lang, today, agent });
  if (!generate) return { ...tpl, source: "template", reason: "ai_not_configured" };
  let raw;
  try { raw = await generate(emailPrompts(deal, timeline, { audience, lang, today, agent })); } catch { return { ...tpl, source: "template", reason: "ai_error" }; }
  const ai = parseJson(raw);
  if (!ai || !ai.body.trim()) return { ...tpl, source: "template", reason: "ai_bad_output" };
  const subject = ai.subject.trim().slice(0, 150), body = ai.body.trim().slice(0, 3000);
  const flags = checkDraft(`${subject}\n${body}`, deal, timeline, agent);
  if (flags.length) return { ...tpl, source: "template", reason: "ai_rejected", rejected: flags.map((x) => ({ id: x.id, match: x.match })) };
  return { subject, body, source: "ai" };
}
