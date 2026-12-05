// Contract-to-Close deadline timeline (Illinois / MRED listing workflow).
// Business-day math reuses the app's canonical calculators (shared/calcs.js,
// emitted as api/_calcs.js by build/build.js): weekends and US federal
// holidays (observed) are skipped. Every default below is an EXAMPLE; the
// signed contract governs. Not legal advice.
import { CACalcs } from "../api/_calcs.js";

export const DISCLAIMER = {
  en: "Default deadlines are examples based on common Illinois practice. Your signed contract and any amendments govern — confirm every date with the contract and the attorneys. This is not legal advice.",
  es: "Los plazos predeterminados son ejemplos basados en la práctica común en Illinois. El contrato firmado y sus enmiendas son los que rigen: confirma cada fecha con el contrato y los abogados. Esto no es asesoría legal.",
};

// basis: "contract" (from contract date) | "closing" (from closing date) | "mortgage" (special rule)
// unit: "biz" (business days) | "cal" (calendar days)
export const DEFAULT_MILESTONES = [
  { key: "earnest", basis: "contract", unit: "biz", days: 3, label: { en: "Earnest money due", es: "Depósito de garantía (earnest money)" }, doneLabel: { en: "Earnest money delivered", es: "Depósito de garantía entregado" } },
  { key: "attorney", basis: "contract", unit: "biz", days: 5, label: { en: "Attorney review ends", es: "Fin de la revisión de abogados" }, doneLabel: { en: "Attorney review completed", es: "Revisión de abogados concluida" } },
  { key: "inspection", basis: "contract", unit: "biz", days: 5, label: { en: "Inspection notice due", es: "Aviso de inspección" }, doneLabel: { en: "Inspection period completed", es: "Periodo de inspección concluido" } },
  { key: "appraisal", basis: "contract", unit: "cal", days: 21, label: { en: "Appraisal expected", es: "Avalúo esperado" }, doneLabel: { en: "Appraisal completed", es: "Avalúo completado" } },
  { key: "mortgage", basis: "mortgage", unit: "cal", days: 45, label: { en: "Mortgage commitment due", es: "Compromiso hipotecario" }, doneLabel: { en: "Mortgage commitment received", es: "Compromiso hipotecario recibido" } },
  { key: "walkthrough", basis: "closing", unit: "cal", days: -1, label: { en: "Final walkthrough", es: "Recorrido final" }, doneLabel: { en: "Final walkthrough completed", es: "Recorrido final completado" } },
  { key: "closing", basis: "closing", unit: "cal", days: 0, label: { en: "Closing", es: "Cierre" }, doneLabel: { en: "Closed", es: "Cerrado" } },
];
export const MILESTONE_KEYS = DEFAULT_MILESTONES.map((m) => m.key);

const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const isIso = (s) => ISO.test(String(s || "")) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
const dow = (iso) => new Date(iso + "T00:00:00").getDay();
export const isWeekend = (iso) => { const d = dow(iso); return d === 0 || d === 6; };
export const isHoliday = (iso) => CACalcs.holidaysFor(Number(iso.slice(0, 4))).has(iso);
export const addBizDays = (iso, n) => CACalcs.addBizDays(iso, n);
export const addCalDays = (iso, n) => CACalcs.addCalDays(iso, n);

function rule(m, unit, days) {
  const u = unit === "biz" ? { en: "business", es: "hábiles" } : { en: "calendar", es: "naturales" };
  if (m.basis === "contract") return { en: `${days} ${u.en} days after contract`, es: `${days} días ${u.es} después del contrato` };
  if (m.basis === "closing") return days === 0 ? { en: "Closing date", es: "Fecha de cierre" } : { en: `${Math.abs(days)} ${u.en} day(s) ${days < 0 ? "before" : "after"} closing`, es: `${Math.abs(days)} día(s) ${u.es} ${days < 0 ? "antes" : "después"} del cierre` };
  return { en: `${days} calendar days after contract, or 5 business days before closing if earlier`, es: `${days} días naturales después del contrato, o 5 días hábiles antes del cierre si es antes` };
}

// overrides: { [key]: { days?, unit?, date?, done?, na? } }
export function computeTimeline({ contractDate, closingDate, overrides = {} } = {}) {
  const out = [];
  for (const m of DEFAULT_MILESTONES) {
    const o = overrides[m.key] || {};
    const unit = o.unit === "biz" || o.unit === "cal" ? o.unit : m.unit;
    const days = Number.isFinite(Number(o.days)) && o.days !== "" && o.days !== null && o.days !== undefined ? Math.trunc(Number(o.days)) : m.days;
    let date = null, how = rule(m, unit, days), source = "default";
    if (isIso(o.date)) { date = o.date; source = "manual"; how = { en: "Set by hand", es: "Fijada a mano" }; }
    else if (m.basis === "contract" && isIso(contractDate)) date = unit === "biz" ? addBizDays(contractDate, days) : addCalDays(contractDate, days);
    else if (m.basis === "closing" && isIso(closingDate)) date = days === 0 ? closingDate : unit === "biz" ? addBizDays(closingDate, days) : addCalDays(closingDate, days);
    else if (m.basis === "mortgage" && isIso(contractDate)) {
      date = unit === "biz" ? addBizDays(contractDate, days) : addCalDays(contractDate, days);
      if (isIso(closingDate)) { const five = addBizDays(closingDate, -5); if (five < date) date = five; }
    }
    if (source !== "manual" && (days !== m.days || unit !== m.unit)) source = "edited";
    const flags = [];
    if (date && isWeekend(date)) flags.push("weekend");
    if (date && isHoliday(date)) flags.push("holiday");
    out.push({ key: m.key, label: m.label, doneLabel: m.doneLabel, date, rule: how, source, unit, days, done: !!o.done, na: !!o.na, flags });
  }
  return out.filter((m) => !m.na).sort((a, b) => (a.date || "9999") < (b.date || "9999") ? -1 : (a.date || "9999") > (b.date || "9999") ? 1 : MILESTONE_KEYS.indexOf(a.key) - MILESTONE_KEYS.indexOf(b.key));
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}

// -> "overdue" | "due_week" | "on_track" | "done" | "no_date"
export function milestoneStatus(m, today) {
  if (m.done) return "done";
  if (!m.date) return "no_date";
  const d = daysBetween(today, m.date);
  if (d < 0) return "overdue";
  if (d <= 7) return "due_week";
  return "on_track";
}

// Deal-level summary for the pipeline: worst open milestone + next deadline.
export function dealSummary(timeline, today, tasks = []) {
  const open = timeline.filter((m) => !m.done && m.date);
  const next = open.slice().sort((a, b) => (a.date < b.date ? -1 : 1))[0] || null;
  const statuses = open.map((m) => milestoneStatus(m, today));
  const overdueTasks = tasks.filter((t) => t.status !== "done" && isIso(t.due) && t.due < today).length;
  let badge = "on_track";
  if (statuses.includes("overdue") || overdueTasks) badge = "overdue";
  else if (statuses.includes("due_week")) badge = "due_week";
  if (!open.length && timeline.length && timeline.every((m) => m.done)) badge = "done";
  return { badge, next: next ? { key: next.key, label: next.label, date: next.date, inDays: daysBetween(today, next.date) } : null, overdue: statuses.filter((s) => s === "overdue").length + overdueTasks, done: timeline.filter((m) => m.done).length, total: timeline.length };
}
