// What the client update link shows: milestones only. No private notes,
// no prices, no contacts other than the agent's own card, no documents.
import { computeTimeline, milestoneStatus, DISCLAIMER } from "./c2c-deadlines.js";

export function publicStatus(deal, { today, branding = {}, lang = "en" } = {}) {
  const timeline = computeTimeline({ contractDate: deal.contractDate, closingDate: deal.closingDate, overrides: deal.milestones });
  const s = (v, n) => String(v ?? "").slice(0, n);
  return {
    kind: "c2c-status", v: 1, lang: lang === "es" ? "es" : "en",
    sample: !!deal.sample,
    property: { address: deal.property.address, city: deal.property.city },
    closingDate: deal.closingDate || "",
    milestones: timeline.map((m) => ({ key: m.key, label: m.done ? m.doneLabel : m.label, date: m.date, done: m.done, status: milestoneStatus(m, today) === "overdue" ? "open" : milestoneStatus(m, today) })),
    progress: { done: timeline.filter((m) => m.done).length, total: timeline.length },
    branding: {
      brokerage: s(branding.brokerage, 120), agentName: s(branding.agentName, 80), agentPhone: s(branding.agentPhone, 40), agentEmail: s(branding.agentEmail, 120),
      color: /^#[0-9a-fA-F]{6}$/.test(branding.color || "") ? branding.color : "",
      primary: /^#[0-9a-fA-F]{6}$/.test(branding.primary || "") ? branding.primary : "",
      logo: /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(branding.logo || "") && branding.logo.length < 300000 ? branding.logo : "",
    },
    disclaimer: DISCLAIMER,
    updatedAt: deal.updatedAt || null,
  };
}
