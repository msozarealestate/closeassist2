// Extract dates from pasted contract text and compare them to a deal's
// timeline. Suggestions only — nothing is applied until the agent accepts
// and saves. Not legal advice. Never invents a date the model didn't return
// as a valid ISO day.
import { MILESTONE_KEYS, isIso, DISCLAIMER } from "./c2c-deadlines.js";

export const REVIEW_TEXT_MAX = 40000;

function parseJson(text) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

const day = (v) => (isIso(v) ? v : null);

export function reviewPrompts({ text, deal = {}, timeline = [], today } = {}) {
  const current = {
    today: today || null,
    contractDate: deal.contractDate || null,
    closingDate: deal.closingDate || null,
    milestones: Object.fromEntries((timeline || []).map((m) => [m.key, { date: m.date || null }])),
  };
  const system = [
    "You extract dates from a signed real-estate purchase contract for an Illinois listing agent.",
    "Use ONLY dates clearly stated in the contract text. Never invent, guess, or calculate a date that is not written in the text.",
    "If a date is not clearly stated, use null for that field.",
    "Do not give legal advice. Do not mention or change property features, prices, people, or private notes.",
    "Return JSON only with this shape: {\"contractDate\":\"YYYY-MM-DD\"|null,\"closingDate\":\"YYYY-MM-DD\"|null,\"milestones\":{\"earnest\":{\"date\":\"YYYY-MM-DD\"|null},\"attorney\":{\"date\":\"YYYY-MM-DD\"|null},\"inspection\":{\"date\":\"YYYY-MM-DD\"|null},\"appraisal\":{\"date\":\"YYYY-MM-DD\"|null},\"mortgage\":{\"date\":\"YYYY-MM-DD\"|null},\"walkthrough\":{\"date\":\"YYYY-MM-DD\"|null},\"closing\":{\"date\":\"YYYY-MM-DD\"|null}},\"quotes\":[{\"key\":string,\"quote\":string}]}",
    "quotes are short verbatim snippets from the contract that support each extracted date.",
    "The currentDeal dates are what the tracker already has; use them only for comparison, never as a source of dates.",
  ].join(" ");
  const user = JSON.stringify({ currentDeal: current, contractText: String(text || "").slice(0, REVIEW_TEXT_MAX) });
  return { system, user };
}

export function parseReview(raw) {
  const j = parseJson(raw);
  if (!j || typeof j !== "object") return null;
  const milestones = {};
  const src = j.milestones && typeof j.milestones === "object" ? j.milestones : {};
  for (const key of MILESTONE_KEYS) {
    const row = src[key];
    const date = day(row && typeof row === "object" ? row.date : row);
    if (date) milestones[key] = { date };
  }
  const quotes = [];
  if (Array.isArray(j.quotes)) {
    for (const q of j.quotes) {
      if (!q || typeof q !== "object") continue;
      const key = String(q.key || "").trim();
      const quote = String(q.quote || "").trim().slice(0, 240);
      if (!quote) continue;
      if (key !== "contractDate" && key !== "closingDate" && !MILESTONE_KEYS.includes(key)) continue;
      quotes.push({ key, quote });
    }
  }
  return {
    contractDate: day(j.contractDate),
    closingDate: day(j.closingDate),
    milestones,
    quotes,
  };
}

function currentOf(key, deal, timeline) {
  if (key === "contractDate") return deal.contractDate || null;
  if (key === "closingDate") return deal.closingDate || null;
  const m = (timeline || []).find((x) => x.key === key);
  return (m && m.date) || null;
}

export function compareReview(extracted, { deal = {}, timeline = [] } = {}) {
  const comparisons = [];
  const suggestions = { milestones: {} };
  const add = (key, suggested) => {
    if (!suggested) return;
    const current = currentOf(key, deal, timeline);
    const status = !current ? "new" : current === suggested ? "match" : "diff";
    comparisons.push({ key, current, suggested, status });
    if (status === "match") return;
    if (key === "contractDate" || key === "closingDate") suggestions[key] = suggested;
    else suggestions.milestones[key] = { date: suggested };
  };
  add("contractDate", extracted.contractDate);
  add("closingDate", extracted.closingDate);
  for (const key of MILESTONE_KEYS) {
    const row = extracted.milestones && extracted.milestones[key];
    add(key, row && row.date);
  }
  if (!Object.keys(suggestions.milestones).length) delete suggestions.milestones;
  const hasSuggestions = !!(suggestions.contractDate || suggestions.closingDate || suggestions.milestones);
  return { comparisons, suggestions: hasSuggestions ? suggestions : {}, extracted, quotes: extracted.quotes || [] };
}

export async function reviewContract({ text, deal, timeline, today, generateReview } = {}) {
  const clipped = String(text || "").trim();
  if (!clipped) return { ok: false, reason: "no_text", disclaimer: DISCLAIMER };
  if (!generateReview) return { ok: false, reason: "ai_not_configured", disclaimer: DISCLAIMER };
  let raw;
  try { raw = await generateReview(reviewPrompts({ text: clipped, deal, timeline, today })); } catch { return { ok: false, reason: "ai_error", disclaimer: DISCLAIMER }; }
  const extracted = parseReview(raw);
  if (!extracted) return { ok: false, reason: "ai_bad_output", disclaimer: DISCLAIMER };
  return { ok: true, source: "ai", ...compareReview(extracted, { deal, timeline }), disclaimer: DISCLAIMER };
}
