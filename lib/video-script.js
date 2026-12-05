// Voiceover script for Listing Video.
//   templateScript()  – deterministic narration built only from the listing facts
//   writeScript()     – optional AI draft (deps.generate), checked sentence for
//                       sentence by the SAME checkers as the Launch Kit; if the
//                       draft breaks a rule or runs long, the template is used.
//   checkScript()     – used live while the agent edits, and again on the server
//                       before any voiceover is rendered.
// The narration may only state facts the agent entered. Nothing here calls a
// paid service; `generate` is injected (a stub by default, see
// lib/video-studio-providers.js).
import { checkFairHousing } from "./fair-housing.js";
import { checkFacts } from "./listing-facts.js";
import { wordBudget, langOf, MAX_SCRIPT_CHARS } from "./video-studio-config.js";
import { parseAiJson } from "./launch-kit.js";

const fmtNum = (v) => Number(v).toLocaleString("en-US");
const money = (v) => "$" + Math.round(v).toLocaleString("en-US");
export const wordCount = (s) => String(s || "").trim().split(/\s+/).filter(Boolean).length;

// Say the street address without sample/demo parentheticals.
const spoken = (s) => String(s || "").replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
const sentence = (s) => {
  const t = String(s || "").trim().replace(/[.!?\s]+$/, "");
  return t ? t.charAt(0).toUpperCase() + t.slice(1) + "." : "";
};

// -> segments in narrative order; `pri` decides what is dropped first when the clip is short.
function segments(l, lang) {
  const es = lang === "es";
  const segs = [];
  const place = [l.city, l.state].filter(Boolean).join(", ");
  const addr = spoken(l.address);
  segs.push({ key: "intro", order: 0, pri: 0, text: sentence(place ? `${addr} ${es ? "en" : "in"} ${place}` : addr) });

  const parts = [];
  if (l.beds) parts.push(es ? `${l.beds} recámaras` : `${l.beds} bedrooms`);
  if (l.baths) parts.push(es ? `${l.baths} baños` : `${l.baths} baths`);
  if (l.sqft) parts.push(es ? `${fmtNum(l.sqft)} pies cuadrados` : `${fmtNum(l.sqft)} square feet`);
  if (parts.length) {
    const body = parts.length > 1 ? parts.slice(0, -1).join(", ") + (es ? " y " : " and ") + parts[parts.length - 1] : parts[0];
    segs.push({ key: "facts", order: 1, pri: 1, text: sentence(body) });
  }
  (l.features || []).slice(0, 4).forEach((f, i) => {
    const t = sentence(f);
    if (t) segs.push({ key: `feature${i}`, order: 2 + i, pri: 3 + i, text: t });
  });
  if (l.price) segs.push({ key: "price", order: 10, pri: 2, text: sentence(es ? `Ofrecida en ${money(l.price)}` : `Offered at ${money(l.price)}`) });
  return segs;
}

export function templateScript(l, lang = "en", durationSeconds = 8) {
  lang = langOf(lang);
  const budget = wordBudget(durationSeconds, lang);
  const segs = segments(l, lang);
  const keep = [];
  let used = 0;
  for (const s of [...segs].sort((a, b) => a.pri - b.pri)) {
    const w = wordCount(s.text);
    if (s.pri === 0 || used + w <= budget) { keep.push(s); used += w; }
  }
  return keep.sort((a, b) => a.order - b.order).map((s) => s.text).join(" ");
}

const hasBlock = (f) => f.kind === "fair_housing" || (f.kind === "facts" && f.severity === "block") || (f.kind === "length" && f.severity === "block") || f.kind === "empty";
export const scriptBlocks = (flags) => flags.some(hasBlock);

export function checkScript(text, listing, { lang = "en", durationSeconds = 8 } = {}) {
  const s = String(text || "").trim();
  if (!s) return [{ kind: "empty", id: "empty", severity: "block", match: "", index: -1, message: { en: "The script is empty.", es: "El guion está vacío." } }];
  const flags = [...checkFairHousing(s), ...checkFacts(s, listing)];
  // Narration never states percentages (market claims, discounts): the listing facts have none.
  // Checked here so a small number that happens to match some listing digit can't slip through.
  const pct = /\d\s?%|\b(?:percent|por\s+ciento)\b/giu;
  for (let m; (m = pct.exec(s)); ) flags.push({ kind: "facts", id: "percent_not_in_listing", severity: "block", match: m[0], index: m.index, message: { en: "Percentages aren't part of the listing facts, so the narration can't state them.", es: "Los porcentajes no forman parte de los datos del listado, así que la narración no puede mencionarlos." } });
  const budget = wordBudget(durationSeconds, lang), w = wordCount(s);
  if (w > budget * 1.2 || s.length > MAX_SCRIPT_CHARS) {
    flags.push({ kind: "length", id: "too_long", severity: "block", match: "", index: -1, message: { en: `About ${w} words won't fit a ${durationSeconds}-second clip (up to ${budget}). Shorten it or pick a longer clip.`, es: `Unas ${w} palabras no caben en un clip de ${durationSeconds} segundos (hasta ${budget}). Acórtalo o elige un clip más largo.` } });
  } else if (w > budget) {
    flags.push({ kind: "length", id: "tight", severity: "caution", match: "", index: -1, message: { en: `${w} words is a tight fit for ${durationSeconds} seconds (aim for ${budget} or fewer).`, es: `${w} palabras es muy justo para ${durationSeconds} segundos (procura ${budget} o menos).` } });
  }
  return flags;
}

export function scriptPrompts(l, lang, durationSeconds, agent = {}) {
  const budget = wordBudget(durationSeconds, lang);
  const system = [
    "You write a short spoken narration for a real estate listing video for a licensed agent.",
    "FACTS: Use ONLY the facts in the LISTING JSON. Never add, guess, or upgrade a feature, room, material, view, location perk, school, condition (e.g. 'updated', 'move-in ready'), or number that isn't there. Quote numbers exactly as given.",
    "No percentages, distances, or dates. Do not mention staging, furniture, or decor unless it is in the listing facts.",
    "FAIR HOUSING: Describe the property, never the people who should live there. No mention or implication of race, color, religion, national origin, sex, disability, familial status ('perfect for families'), age, or marital status. No steering words ('exclusive', 'safe', 'quiet neighborhood', 'desirable area'), no school-quality claims, no places of worship.",
    "No hype or promises ('won't last', 'best value'). Plain and warm, written to be spoken aloud: short sentences, no emojis, no hashtags, no stage directions.",
    lang === "es" ? "Write in neutral Latin American Spanish." : "Write in American English.",
    `Length: at most ${budget} words (it must be read in ${durationSeconds} seconds).`,
    'Return ONLY a JSON object: {"script": "..."}',
  ].join("\n");
  const facts = { ...l };
  delete facts.source;
  const user = "LISTING JSON:\n" + JSON.stringify({ listing: facts, agent: { name: agent.name || "", brokerage: agent.brokerage || "" } });
  return { system, user };
}

// -> { script, source: "ai"|"template", flags, wordBudget, reason?, rejected? }
export async function writeScript(l, { lang = "en", durationSeconds = 8, agent = {}, generate } = {}) {
  lang = langOf(lang);
  const budget = wordBudget(durationSeconds, lang);
  const tpl = templateScript(l, lang, durationSeconds);
  const out = (script, source, extra = {}) => ({ script, source, flags: checkScript(script, l, { lang, durationSeconds }), wordBudget: budget, ...extra });
  if (!generate) return out(tpl, "template", { reason: "ai_not_configured" });
  let raw;
  try { raw = await generate(scriptPrompts(l, lang, durationSeconds, agent)); } catch { return out(tpl, "template", { reason: "ai_error" }); }
  const parsed = parseAiJson(raw);
  const text = parsed && typeof parsed.script === "string" ? parsed.script.trim() : "";
  if (!text) return out(tpl, "template", { reason: "ai_bad_output" });
  const flags = checkScript(text, l, { lang, durationSeconds });
  if (scriptBlocks(flags) || flags.some((f) => f.kind === "fair_housing")) {
    return out(tpl, "template", { reason: "ai_rejected", rejected: flags.filter((f) => f.severity === "block" || f.kind === "fair_housing").map((f) => ({ id: f.id, match: f.match })) });
  }
  return out(text, "ai");
}
