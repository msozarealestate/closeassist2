// CloseAssist CRM: pure data rules (no I/O). People, stages, smart lists,
// action plans, CSV, dedupe keys. Used by lib/crm-store.js and api/crm.js.
import crypto from "node:crypto";

export const DEFAULT_STAGES = ["Lead", "Active", "Under Contract", "Closed", "Past Client", "Nurture", "Trash"];
export const STAGE_ES = { Lead: "Prospecto", Active: "Activo", "Under Contract": "Bajo contrato", Closed: "Cerrado", "Past Client": "Cliente anterior", Nurture: "Seguimiento a largo plazo", Trash: "Descartado" };
export const DEFAULT_SOURCES = ["Open House", "Website", "Zillow", "Realtor.com", "Referral", "Sphere", "Sign call", "Social", "Other"];
export const TASK_TYPES = ["call", "text", "email", "todo", "showing"];
export const LOG_TYPES = ["call", "text", "email", "note"];
export const MAX_PEOPLE_PER_ACCOUNT = 5000;
export const MAX_TASKS = 200;

export class CrmError extends Error {
  constructor(message, code = "bad_request", status = 400) { super(message); this.code = code; this.status = status; }
}

const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const isIso = (s) => ISO.test(String(s || "")) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
export const newId = (n = 9) => crypto.randomBytes(n).toString("base64url");
export const normEmail = (e) => { const s = String(e || "").trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 160 ? s : ""; };
export const normPhone = (p) => { const d = String(p || "").replace(/\D/g, ""); const t = d.length === 11 && d[0] === "1" ? d.slice(1) : d; return t.length >= 7 && t.length <= 15 ? t : ""; };
const money = (v) => { if (v === null || v === undefined || v === "") return null; const x = Number(String(v).replace(/[$,\s]/g, "").replace(/k$/i, "000")); return Number.isFinite(x) && x >= 0 ? Math.round(x) : null; };
const list = (v, n, each) => (Array.isArray(v) ? v : String(v ?? "").split(/[,;\n]/)).map((x) => str(x, each)).filter(Boolean).slice(0, n);
const uniq = (a) => [...new Set(a)];

export function splitName(full) {
  const parts = str(full, 120).split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: "", last: "" };
  return { first: parts[0], last: parts.slice(1).join(" ") };
}
export const fullName = (p) => `${p.first || ""} ${p.last || ""}`.trim() || p.emails?.[0] || p.phones?.[0] || "(no name)";

// Merge input over prev; validate. Never touches owner/createdBy/ids.
export function normalizePerson(input = {}, prev = null, { stages = DEFAULT_STAGES } = {}) {
  const p = prev ? JSON.parse(JSON.stringify(prev)) : { tasks: [], tags: [], phones: [], emails: [], areas: [] };
  const has = (k) => input[k] !== undefined;
  if (has("name") && !has("first") && !has("last")) Object.assign(input, splitName(input.name));
  if (has("first")) p.first = str(input.first, 60);
  if (has("last")) p.last = str(input.last, 60);
  if (has("phones") || has("phone")) p.phones = uniq(list(has("phones") ? input.phones : [input.phone], 5, 30).map(normPhone).filter(Boolean));
  if (has("emails") || has("email")) p.emails = uniq(list(has("emails") ? input.emails : [input.email], 5, 160).map(normEmail).filter(Boolean));
  if (has("address")) p.address = str(input.address, 160);
  if (has("source")) p.source = str(input.source, 80);
  if (has("stage")) p.stage = stages.includes(input.stage) ? input.stage : (p.stage || stages[0]);
  if (has("tags")) p.tags = uniq(list(input.tags, 30, 40));
  if (has("priceMin")) p.priceMin = money(input.priceMin);
  if (has("priceMax")) p.priceMax = money(input.priceMax);
  if (has("areas")) p.areas = uniq(list(input.areas, 15, 60));
  if (has("background")) p.background = str(input.background, 4000);
  if (has("lang")) p.lang = input.lang === "es" ? "es" : "en";
  if (has("side")) p.side = ["buyer", "seller", "both", "renter", "other"].includes(input.side) ? input.side : "buyer";
  if (has("tasks")) p.tasks = normalizeTasks(input.tasks);
  p.first = p.first || ""; p.last = p.last || "";
  p.phones = p.phones || []; p.emails = p.emails || []; p.tags = p.tags || []; p.areas = p.areas || []; p.tasks = p.tasks || [];
  p.stage = p.stage && stages.includes(p.stage) ? p.stage : (prev ? p.stage || stages[0] : stages[0]);
  p.source = p.source || "Other";
  p.lang = p.lang === "es" ? "es" : "en";
  if (p.priceMin && p.priceMax && p.priceMin > p.priceMax) throw new CrmError("Price range: minimum is above maximum.", "bad_price");
  if (!p.first && !p.last && !p.phones.length && !p.emails.length) throw new CrmError("Add a name, phone, or email.", "empty_person");
  return p;
}

export function normalizeTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).slice(0, MAX_TASKS).map((t) => ({
    id: str(t.id, 20) || newId(6),
    type: TASK_TYPES.includes(t.type) ? t.type : "todo",
    title: str(t.title, 160) || "Follow up",
    due: isIso(t.due) ? t.due : "",
    done: !!t.done,
    doneAt: t.done ? (Number(t.doneAt) || null) : null,
    draft: str(t.draft, 2000),
    planId: str(t.planId, 30),
  }));
}

export function dedupeKeys(p) {
  return [...(p.emails || []).map((e) => `crm:dx:e:${e}`), ...(p.phones || []).map((d) => `crm:dx:p:${d.slice(-10)}`)];
}

// ── dates ──
export function addDays(iso, n) { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
export function dayOf(ms) { return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(ms)); }
export function daysSince(ms, nowMs) { return ms ? Math.floor((nowMs - ms) / 86400000) : Infinity; }

// ── smart lists ──
// filter: { q, stage, stages[], tag, source, agent, newDays, noContactDays, hasOverdue, dueToday, excludeTrash }
export function matches(p, f = {}, { nowMs = Date.now() } = {}) {
  const today = dayOf(nowMs);
  if (f.excludeTrash !== false && !f.stage && p.stage === "Trash") return false;
  if (f.stage && p.stage !== f.stage) return false;
  if (Array.isArray(f.stages) && f.stages.length && !f.stages.includes(p.stage)) return false;
  if (f.tag && !(p.tags || []).some((t) => t.toLowerCase() === String(f.tag).toLowerCase())) return false;
  if (f.source && !String(p.source || "").toLowerCase().startsWith(String(f.source).toLowerCase())) return false;
  if (f.agent && p.owner !== f.agent) return false;
  if (f.newDays && !(daysSince(p.createdAt, nowMs) <= Number(f.newDays) && !p.lastContactAt)) return false;
  if (f.noContactDays && !(daysSince(p.lastContactAt || 0, nowMs) >= Number(f.noContactDays))) return false;
  if (f.hasOverdue && !(p.tasks || []).some((t) => !t.done && t.due && t.due < today)) return false;
  if (f.dueToday && !(p.tasks || []).some((t) => !t.done && t.due && t.due <= today)) return false;
  if (f.q) {
    const q = String(f.q).toLowerCase().trim();
    const qd = q.replace(/\D/g, "");
    const hay = [p.first, p.last, fullName(p), ...(p.emails || []), p.address, p.source, ...(p.tags || []), ...(p.areas || [])].join(" ").toLowerCase();
    if (!(hay.includes(q) || (qd.length >= 3 && (p.phones || []).some((d) => d.includes(qd))))) return false;
  }
  return true;
}

export function nextTaskDue(p) { const open = (p.tasks || []).filter((t) => !t.done && t.due).map((t) => t.due).sort(); return open[0] || ""; }

export function sortPeople(people, sort = "recent") {
  const by = {
    recent: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
    oldest: (a, b) => (a.createdAt || 0) - (b.createdAt || 0),
    name: (a, b) => fullName(a).localeCompare(fullName(b)),
    lastContact: (a, b) => (a.lastContactAt || 0) - (b.lastContactAt || 0), // least recently contacted first
    nextTask: (a, b) => (nextTaskDue(a) || "9999") < (nextTaskDue(b) || "9999") ? -1 : (nextTaskDue(a) || "9999") > (nextTaskDue(b) || "9999") ? 1 : 0,
    stage: (a, b) => DEFAULT_STAGES.indexOf(a.stage) - DEFAULT_STAGES.indexOf(b.stage),
  };
  return people.slice().sort(by[sort] || by.recent);
}

export const BUILTIN_LISTS = [
  { id: "new", name: { en: "New leads (7 days, not contacted)", es: "Prospectos nuevos (7 días, sin contacto)" }, filter: { newDays: 7 } },
  { id: "due", name: { en: "Tasks due today or overdue", es: "Tareas para hoy o vencidas" }, filter: { dueToday: true } },
  { id: "quiet7", name: { en: "No contact in 7+ days (Lead/Active)", es: "Sin contacto en 7+ días (Prospecto/Activo)" }, filter: { noContactDays: 7, stages: ["Lead", "Active"] } },
  { id: "quiet30", name: { en: "No contact in 30+ days", es: "Sin contacto en 30+ días" }, filter: { noContactDays: 30 } },
  { id: "openhouse", name: { en: "Open house sign-ins", es: "Registros de casa abierta" }, filter: { source: "Open House" } },
  { id: "nurture", name: { en: "Nurture", es: "Seguimiento a largo plazo" }, filter: { stage: "Nurture" } },
  { id: "past", name: { en: "Past clients", es: "Clientes anteriores" }, filter: { stage: "Past Client" } },
];

// ── action plans ──
// steps: [{ day, type, title:{en,es}, template:{en,es} }]  — creates tasks (and drafts); never sends.
export const DEFAULT_PLANS = [
  { id: "new-buyer", name: { en: "New buyer lead — first 2 weeks", es: "Comprador nuevo — primeras 2 semanas" }, steps: [
    { day: 0, type: "call", title: { en: "Call — introduce yourself", es: "Llamar — presentarte" }, template: { en: "", es: "" } },
    { day: 0, type: "text", title: { en: "Text — quick hello", es: "Mensaje — saludo" }, template: { en: "Hi {first}, this is {agent}. Thanks for reaching out! What's the best time for a quick call about your home search?", es: "Hola {first}, soy {agent}. ¡Gracias por escribir! ¿Cuál es el mejor momento para una llamada breve sobre tu búsqueda de casa?" } },
    { day: 1, type: "email", title: { en: "Email — what you're looking for", es: "Correo — qué estás buscando" }, template: { en: "Hi {first},\n\nGreat to connect. To send you the right homes, could you tell me the areas, price range, and must-haves you have in mind?\n\nThanks,\n{agent}", es: "Hola {first}:\n\nUn gusto conectar. Para enviarte las casas adecuadas, ¿me cuentas las zonas, el rango de precio y lo indispensable para ti?\n\nSaludos,\n{agent}" } },
    { day: 3, type: "call", title: { en: "Call — check in", es: "Llamar — dar seguimiento" }, template: { en: "", es: "" } },
    { day: 7, type: "text", title: { en: "Text — any homes catch your eye?", es: "Mensaje — ¿alguna casa te gustó?" }, template: { en: "Hi {first}, it's {agent}. Have any homes caught your eye this week? Happy to set up showings.", es: "Hola {first}, soy {agent}. ¿Alguna casa te llamó la atención esta semana? Con gusto coordino visitas." } },
    { day: 14, type: "email", title: { en: "Email — still searching?", es: "Correo — ¿sigues buscando?" }, template: { en: "Hi {first},\n\nJust checking in on your search. Is now still a good time, or should I follow up later?\n\n{agent}", es: "Hola {first}:\n\nSolo para saber cómo va tu búsqueda. ¿Sigue siendo buen momento o te escribo más adelante?\n\n{agent}" } },
  ] },
  { id: "open-house", name: { en: "Open house follow-up", es: "Seguimiento de casa abierta" }, steps: [
    { day: 0, type: "text", title: { en: "Text — thanks for visiting", es: "Mensaje — gracias por visitar" }, template: { en: "Hi {first}, this is {agent}. Thanks for stopping by the open house at {address}! Any questions about the home?", es: "Hola {first}, soy {agent}. ¡Gracias por visitar la casa abierta en {address}! ¿Tienes alguna pregunta sobre la casa?" } },
    { day: 1, type: "call", title: { en: "Call — open house follow-up", es: "Llamar — seguimiento de casa abierta" }, template: { en: "", es: "" } },
    { day: 3, type: "email", title: { en: "Email — similar homes?", es: "Correo — ¿casas similares?" }, template: { en: "Hi {first},\n\nThanks again for visiting {address}. Would you like me to send similar homes as they come up?\n\n{agent}", es: "Hola {first}:\n\nGracias otra vez por visitar {address}. ¿Quieres que te envíe casas similares cuando salgan?\n\n{agent}" } },
    { day: 7, type: "call", title: { en: "Call — check in", es: "Llamar — dar seguimiento" }, template: { en: "", es: "" } },
  ] },
  { id: "nurture", name: { en: "Nurture — monthly check-in (3 months)", es: "Seguimiento mensual (3 meses)" }, steps: [
    { day: 0, type: "email", title: { en: "Email — monthly check-in", es: "Correo — saludo mensual" }, template: { en: "Hi {first},\n\nHope all is well! If anything changes with your plans, I'm here to help.\n\n{agent}", es: "Hola {first}:\n\n¡Espero que todo vaya bien! Si algo cambia en tus planes, aquí estoy para ayudarte.\n\n{agent}" } },
    { day: 30, type: "call", title: { en: "Call — catch up", es: "Llamar — ponerse al día" }, template: { en: "", es: "" } },
    { day: 60, type: "text", title: { en: "Text — checking in", es: "Mensaje — saludo" }, template: { en: "Hi {first}, it's {agent}. Just checking in. Anything I can help with?", es: "Hola {first}, soy {agent}. Solo para saludar. ¿Te puedo ayudar en algo?" } },
    { day: 90, type: "email", title: { en: "Email — quarterly check-in", es: "Correo — saludo trimestral" }, template: { en: "Hi {first},\n\nIt's been a few months. Happy to help whenever you're ready.\n\n{agent}", es: "Hola {first}:\n\nYa pasaron unos meses. Con gusto te ayudo cuando estés listo.\n\n{agent}" } },
  ] },
];

export function normalizePlan(pl = {}) {
  const steps = (Array.isArray(pl.steps) ? pl.steps : []).slice(0, 30).map((s) => ({
    day: Math.max(0, Math.min(365, Math.trunc(Number(s.day) || 0))),
    type: TASK_TYPES.includes(s.type) ? s.type : "todo",
    title: { en: str(s.title?.en ?? s.title, 120) || "Follow up", es: str(s.title?.es ?? s.title?.en ?? s.title, 120) || "Seguimiento" },
    template: { en: str(s.template?.en ?? s.template, 1500), es: str(s.template?.es ?? s.template?.en ?? s.template, 1500) },
  })).sort((a, b) => a.day - b.day);
  if (!steps.length) throw new CrmError("An action plan needs at least one step.", "bad_plan");
  return { id: str(pl.id, 30) || "p_" + newId(5), name: { en: str(pl.name?.en ?? pl.name, 80) || "Action plan", es: str(pl.name?.es ?? pl.name?.en ?? pl.name, 80) || "Plan de acción" }, steps };
}

export function fillTemplate(t, vars) {
  return String(t || "").replace(/\{(first|agent|address|area)\}/g, (_, k) => vars[k] || "");
}

// -> tasks to append. Nothing is sent; text/email steps carry a draft.
export function planTasks(plan, person, { start, agentName = "", address = "" } = {}) {
  const lang = person.lang === "es" ? "es" : "en";
  const vars = { first: person.first || (lang === "es" ? "hola" : "there"), agent: agentName || (lang === "es" ? "tu agente" : "your agent"), address: address || person.address || "", area: (person.areas || [])[0] || "" };
  return plan.steps.map((s) => ({
    id: newId(6), type: s.type, title: s.title[lang] || s.title.en, due: addDays(start, s.day), done: false, doneAt: null,
    draft: fillTemplate(s.template[lang] || s.template.en, vars).replace(/\s+([,.!?])/g, "$1"), planId: plan.id,
  }));
}

// ── CSV ──
export function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false;
  const s = String(text || "").replace(/^\ufeff/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

const HEAD = {
  first: ["first name", "firstname", "first", "nombre"], last: ["last name", "lastname", "last", "apellido"], name: ["name", "full name", "contact name", "nombre completo"],
  email: ["email", "email address", "email 1", "e-mail", "correo", "primary email"], email2: ["email 2", "secondary email"],
  phone: ["phone", "phone number", "phone 1", "mobile", "cell", "mobile phone", "teléfono", "telefono", "primary phone"], phone2: ["phone 2", "home phone", "work phone"],
  stage: ["stage", "status", "lead status", "etapa"], source: ["source", "lead source", "fuente"], tags: ["tags", "tag", "etiquetas"],
  address: ["address", "street address", "property address", "dirección", "direccion"], background: ["notes", "note", "background", "notas"],
  priceMin: ["price min", "min price", "minimum price"], priceMax: ["price max", "max price", "maximum price", "price"], areas: ["areas", "cities", "city", "zonas"],
};
export const CSV_MAX_ROWS = 2000;

export function csvToPeople(text, { stages = DEFAULT_STAGES } = {}) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new CrmError("The CSV needs a header row and at least one person.", "bad_csv");
  if (rows.length - 1 > CSV_MAX_ROWS) throw new CrmError(`Import up to ${CSV_MAX_ROWS} rows at a time.`, "too_many_rows");
  const head = rows[0].map((h) => String(h).trim().toLowerCase());
  const idx = {}; for (const [k, names] of Object.entries(HEAD)) idx[k] = head.findIndex((h) => names.includes(h));
  const get = (r, k) => (idx[k] >= 0 ? String(r[idx[k]] ?? "").trim() : "");
  const out = [], skipped = [];
  rows.slice(1).forEach((r, i) => {
    const stageRaw = get(r, "stage");
    const stage = stages.find((s) => s.toLowerCase() === stageRaw.toLowerCase()) || mapStage(stageRaw, stages);
    const input = {
      first: get(r, "first"), last: get(r, "last"), emails: [get(r, "email"), get(r, "email2")].filter(Boolean), phones: [get(r, "phone"), get(r, "phone2")].filter(Boolean),
      stage, source: get(r, "source") || "CSV import", tags: get(r, "tags"), address: get(r, "address"), background: get(r, "background"),
      priceMin: get(r, "priceMin"), priceMax: get(r, "priceMax"), areas: get(r, "areas"),
    };
    if (!input.first && !input.last && get(r, "name")) Object.assign(input, splitName(get(r, "name")));
    try { out.push(normalizePerson(input, null, { stages })); } catch (e) { skipped.push({ row: i + 2, reason: e.message }); }
  });
  return { people: out, skipped };
}
function mapStage(raw, stages) {
  const s = raw.toLowerCase();
  const m = /past|former|anterior/.test(s) ? "Past Client" : /closed|sold|cerrad/.test(s) ? "Closed" : /contract|pending|contrato/.test(s) ? "Under Contract" : /active|hot|showing|qualified|activo/.test(s) ? "Active" : /nurture|warm|cold|long|watch/.test(s) ? "Nurture" : /trash|lost|dead|junk|descart/.test(s) ? "Trash" : "Lead";
  return stages.includes(m) ? m : stages[0];
}
const cell = (v) => { const s = String(v ?? ""); const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s; return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
export function peopleToCsv(people, { agentNames = {} } = {}) {
  const cols = ["First Name", "Last Name", "Email", "Email 2", "Phone", "Phone 2", "Stage", "Source", "Tags", "Address", "Price Min", "Price Max", "Areas", "Assigned Agent", "Created", "Last Contact", "Background"];
  const lines = [cols.join(",")];
  for (const p of people) lines.push([p.first, p.last, p.emails[0], p.emails[1], p.phones[0], p.phones[1], p.stage, p.source, p.tags.join("; "), p.address, p.priceMin ?? "", p.priceMax ?? "", p.areas.join("; "), agentNames[p.owner] || p.owner, p.createdAt ? new Date(p.createdAt).toISOString() : "", p.lastContactAt ? new Date(p.lastContactAt).toISOString() : "", p.background || ""].map(cell).join(","));
  return lines.join("\r\n") + "\r\n";
}
