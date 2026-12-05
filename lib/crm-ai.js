// "Draft a follow-up" for a CRM person. Template first; optional AI draft is
// rejected (template used) when it adds numbers, dates, phones, emails, links,
// listing claims, guarantees, or fair-housing wording not backed by the record.
// Copy only — nothing is sent.
import { checkFairHousing } from "./fair-housing.js";

const first = (p) => p.first || "";
const fmtMoney = (n) => "$" + Math.round(n).toLocaleString("en-US");

export function personFacts(p, agent = {}) {
  return {
    first: first(p), lang: p.lang === "es" ? "es" : "en", stage: p.stage, source: p.source,
    areas: p.areas || [], priceMin: p.priceMin ?? null, priceMax: p.priceMax ?? null,
    address: p.address || "", openHouse: /^Open House – (.+)$/.exec(p.source || "")?.[1] || "",
    agent: { name: agent.name || "", phone: agent.phone || "", brokerage: agent.brokerage || "" },
  };
}

export function templateFollowUp(p, { channel = "text", agent = {} } = {}) {
  const f = personFacts(p, agent);
  const es = f.lang === "es";
  const hi = f.first ? (es ? `Hola ${f.first}` : `Hi ${f.first}`) : (es ? "Hola" : "Hi");
  const me = f.agent.name ? (es ? `, soy ${f.agent.name}` : `, it's ${f.agent.name}`) : "";
  let line;
  if (f.openHouse) line = es ? `Gracias por visitar la casa abierta en ${f.openHouse}. ¿Te quedó alguna pregunta?` : `Thanks for visiting the open house at ${f.openHouse}. Any questions I can answer?`;
  else if (f.stage === "Past Client") line = es ? "Solo quería saludarte. Si tú o alguien que conozcas necesita ayuda con bienes raíces, aquí estoy." : "Just checking in. If you or anyone you know needs real estate help, I'm here.";
  else if (f.stage === "Nurture") line = es ? "Solo para saber cómo van tus planes. Avísame cuando quieras retomar la búsqueda." : "Checking in on your plans. Let me know whenever you'd like to pick the search back up.";
  else if (f.areas.length) line = es ? `¿Sigues buscando en ${f.areas.slice(0, 2).join(" y ")}? Con gusto te envío opciones o coordino visitas.` : `Are you still looking in ${f.areas.slice(0, 2).join(" and ")}? Happy to send options or set up showings.`;
  else line = es ? "¿Cuál es el mejor momento para hablar sobre lo que estás buscando?" : "What's a good time to talk about what you're looking for?";
  if (channel === "email") {
    const sign = [f.agent.name, f.agent.brokerage, f.agent.phone].filter(Boolean).join("\n");
    return { subject: es ? "Seguimiento" : "Checking in", body: `${hi}${es ? ":" : ","}\n\n${line}\n\n${es ? "Saludos" : "Thanks"},\n${sign}`.trim() };
  }
  return { subject: "", body: `${hi}${me}. ${line}` };
}

const digits = (x) => String(x || "").replace(/\D/g, "");
// extra.numbers: additional figures the text may quote (e.g. real snapshot facts).
export function checkFollowUp(text, p, agent = {}, extra = {}) {
  const f = personFacts(p, agent);
  const s = String(text || "");
  const flags = [];
  const add = (id, match) => flags.push({ id, match });
  let scrub = s;
  const cut = (m) => { scrub = scrub.split(m).join(" ".repeat(m.length)); };
  for (const m of s.matchAll(/https?:\/\/\S+|www\.\S+/gi)) { add("link", m[0]); cut(m[0]); }
  const emails = new Set([...(p.emails || []), String(agent.email || "").toLowerCase()].filter(Boolean));
  for (const m of s.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) { if (!emails.has(m[0].toLowerCase())) add("email", m[0]); cut(m[0]); }
  const phones = new Set([...(p.phones || []), digits(agent.phone)].map((d) => d.slice(-10)).filter((d) => d.length >= 7));
  for (const m of s.matchAll(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g)) { if (!phones.has(digits(m[0]).slice(-10))) add("phone", m[0].trim()); cut(m[0]); }
  if (/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}\/\d{1,2}\b|\b\d{1,2}\s+de\s+[a-z]+\b|\b(tomorrow|tonight|this\s+(saturday|sunday|weekend)|mañana|este\s+(sábado|domingo|fin de semana))\b|\b\d{1,2}(:\d{2})?\s*(am|pm|a\.\s?m\.|p\.\s?m\.)/i.test(scrub)) add("date_or_time", (scrub.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}\/\d{1,2}\b|\b\d{1,2}\s+de\s+[a-z]+\b|\b(tomorrow|tonight|this\s+(saturday|sunday|weekend)|mañana|este\s+(sábado|domingo|fin de semana))\b|\b\d{1,2}(:\d{2})?\s*(am|pm|a\.\s?m\.|p\.\s?m\.)/i) || [""])[0]);
  const allowed = new Set([f.priceMin, f.priceMax, ...(extra.numbers || [])].filter((x) => x != null && Number.isFinite(Number(x))).map(Number));
  for (const src of [f.address, f.openHouse, ...f.areas, f.agent.brokerage]) for (const m of String(src || "").matchAll(/\d+/g)) allowed.add(Number(m[0]));
  for (const m of scrub.matchAll(/\$?\d[\d,]*(?:\.\d+)?\s*[kKmM]?\b%?/g)) {
    const raw = m[0].trim(); let v = Number(raw.replace(/[$,%kKmM\s]/g, ""));
    if (/[kK]$/.test(raw)) v *= 1000; if (/[mM]$/.test(raw)) v *= 1e6;
    if (!Number.isFinite(v) || (!raw.startsWith("$") && !raw.endsWith("%") && v <= 10)) continue;
    if (![...allowed].some((a) => Math.abs(a - v) <= Math.max(1, a * 0.005))) add("number", raw);
  }
  const claim = s.match(/\b(just\s+listed|new\s+listing|price\s+(drop|reduc\w*|cut)|back\s+on\s+(the\s+)?market|just\s+sold|off[- ]market|coming\s+soon|rates?\s+(are\s+)?(dropping|down|falling)|bajó\s+de\s+precio|recién\s+listad[ao]|nueva\s+propiedad)\b/i);
  if (claim) add("listing_claim", claim[0]);
  const g = s.match(/\bguarantee[ds]?\b|\bgarantiza(?:do|mos)?\b/i); if (g) add("promise", g[0]);
  for (const fh of checkFairHousing(s)) add("fair_housing", fh.match);
  return flags;
}

export function followUpPrompts(p, { channel, agent }) {
  const f = personFacts(p, agent);
  const system = [
    "You draft one short, friendly follow-up message from a real estate agent to a contact.",
    `Write in ${f.lang === "es" ? "Spanish" : "English"}. Channel: ${channel === "email" ? "email (give a subject)" : "text message, under 300 characters"}.`,
    "Use ONLY the facts in the JSON. Do not mention any listing, price, date, time, rate, or event that is not in it. No links, no guarantees.",
    "Don't describe neighborhoods or people; no fair-housing-sensitive wording.",
    'Return JSON only: {"subject": string, "body": string}.',
  ].join(" ");
  return { system, user: JSON.stringify(f) };
}

export async function draftFollowUp(p, { channel = "text", agent = {}, generate } = {}) {
  const tpl = templateFollowUp(p, { channel, agent });
  if (!generate) return { ...tpl, source: "template", reason: "ai_not_configured" };
  let raw; try { raw = await generate(followUpPrompts(p, { channel, agent })); } catch { return { ...tpl, source: "template", reason: "ai_error" }; }
  let j = null; try { const a = raw.indexOf("{"), b = raw.lastIndexOf("}"); j = JSON.parse(raw.slice(a, b + 1)); } catch {}
  if (!j || typeof j.body !== "string" || !j.body.trim()) return { ...tpl, source: "template", reason: "ai_bad_output" };
  const subject = String(j.subject || "").trim().slice(0, 150), body = j.body.trim().slice(0, channel === "email" ? 2500 : 600);
  const flags = checkFollowUp(`${subject}\n${body}`, p, agent);
  if (flags.length) return { ...tpl, source: "template", reason: "ai_rejected", rejected: flags };
  return { subject: channel === "email" ? subject : "", body, source: "ai" };
}
export { fmtMoney };
