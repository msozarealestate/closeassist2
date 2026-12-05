// AI pricing write-up for a CMA. The model only ever sees the numbers the
// engine computed from the agent's comps, and its answer is checked: any
// figure that is not in the supplied data rejects the draft, and a plain
// template write-up (built only from those numbers) is returned instead.
import { allowedNumbers, allowedMoney, allowedPercents, STATUSES } from "./cma.js";

const money = (v) => (v === null || v === undefined ? "n/a" : "$" + Math.round(v).toLocaleString("en-US"));

export function narrativeFacts(result) {
  const s = result.subject;
  const facts = {
    subject: { address: s.address || "the subject property", sqft: s.sqft, beds: s.beds, baths: s.baths, garage: s.garage, yearBuilt: s.yearBuilt, lotSqft: s.lotSqft },
    suggestedRange: result.range,
    stats: {},
    comps: result.comps.map((c) => ({
      address: c.address, status: c.status, price: c.price, sqft: c.sqft, beds: c.beds, baths: c.baths,
      dom: c.dom, closeDate: c.closeDate, adjustedPrice: c.adjustment.adjusted,
    })),
    warnings: result.warnings,
  };
  for (const st of STATUSES) if (result.stats[st].count) facts.stats[st] = result.stats[st];
  return facts;
}

export function narrativePrompts(result, lang = "en") {
  const system = [
    "You write the pricing section of a real estate listing presentation for a licensed agent.",
    "RULES: Use ONLY the numbers and facts in the JSON the user sends. Do not invent comps, statistics, percentages, school or neighborhood claims, property features, upgrades, or market trends.",
    "If something is not in the data, do not mention it. Round nothing differently than given; quote dollar figures exactly as provided.",
    "Do not describe people or neighborhoods by race, religion, national origin, familial status, disability, or any protected class (fair housing).",
    "Write 3 short paragraphs: what the comps show, the suggested price range and why, and what the active/pending/expired listings say about competition. Plain, confident, no hype.",
    "Do not say this is an appraisal.",
    lang === "es" ? "Write the entire answer in neutral Latin American Spanish." : "Write in English.",
  ].join("\n");
  const user = "CMA DATA (JSON):\n" + JSON.stringify(narrativeFacts(result));
  return { system, user };
}

// Pull every number from the draft and compare it to the allowed set.
// Bare small counts ("3 beds") are exempt; any $ or % figure must match a
// source fact of that kind — "$5" and "8%" are not exempt just because 5 or 8 is a small count.
export function findUnsupportedNumbers(text, result) {
  const allowed = allowedNumbers(result);
  const money = allowedMoney(result);
  const percents = allowedPercents(result);
  const inSet = (n, set, tolMin) => set.has(Math.round(n)) || set.has(Math.round(n * 100) / 100) ||
    [...set].some((a) => Math.abs(a - n) <= Math.max(tolMin, Math.abs(a) * 0.005));
  const bad = [];
  const re = /\$?\d[\d,]*(?:\.\d+)?(?:[kK]\b)?/g;
  const MONTHS = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|ene|abr|ago|dic)[a-zé]*\\.?";
  const clean = String(text || "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(new RegExp(`\\b${MONTHS}\\s+\\d{1,2}(?:,\\s*\\d{4})?`, "gi"), " ")
    .replace(new RegExp(`\\b\\d{1,2}\\s+de\\s+[a-zé]+(?:\\s+de\\s+\\d{4})?`, "gi"), " ");
  let m;
  while ((m = re.exec(clean))) {
    let raw = m[0].trim();
    const before = clean.slice(Math.max(0, m.index - 2), m.index);
    const after = clean.slice(m.index + m[0].length);
    const isMoney = raw.startsWith("$") || /\$\s*$/.test(before);
    const isPct = /^\s*%/.test(after) || /^\s*(percent|pct|por\s*ciento)\b/i.test(after);
    const isK = /k$/i.test(raw);
    const n0 = Number(raw.replace(/[$,kK\s]/g, ""));
    if (!Number.isFinite(n0)) continue;
    const n = isK ? n0 * 1000 : n0;
    // Exemption is only for bare small counts ("3 beds"), never $ or %.
    if (n <= 10 && !isMoney && !isPct) continue;
    if (isPct) raw = raw.replace(/%$/, "") + "%";
    let ok;
    if (isPct) ok = inSet(n, percents, 0.05);
    else if (isMoney) ok = inSet(n, money, 1);
    else {
      ok = inSet(n, allowed, 1) ||
        (n >= 1900 && n <= 2100 && result.comps.some((c) => c.closeDate && c.closeDate.startsWith(String(n))));
    }
    if (!ok) bad.push(raw);
  }
  return bad;
}

// Deterministic write-up from the numbers alone (fallback and "no AI" mode).
export function templateNarrative(result, lang = "en") {
  const r = result.range, sd = result.stats.sold, ac = result.stats.active, pe = result.stats.pending, ex = result.stats.expired;
  const es = lang === "es";
  const p = [];
  if (sd.count) {
    p.push(es
      ? `Analizamos ${sd.count} venta(s) comparable(s). El precio mediano de venta fue ${money(sd.medianPrice)}${sd.medianPpsf ? `, unos ${money(sd.medianPpsf)} por pie cuadrado` : ""}${sd.medianDom !== null ? `, con una mediana de ${sd.medianDom} días en el mercado` : ""}.`
      : `We reviewed ${sd.count} comparable sale(s). The median sale price was ${money(sd.medianPrice)}${sd.medianPpsf ? `, about ${money(sd.medianPpsf)} per square foot` : ""}${sd.medianDom !== null ? `, with a median of ${sd.medianDom} days on market` : ""}.`);
  }
  if (r) {
    p.push(es
      ? `Después de ajustar por tamaño, recámaras, baños, garaje, antigüedad y terreno, el rango sugerido es de ${money(r.low)} a ${money(r.high)}, con un punto medio de ${money(r.mid)} (basado en ${r.compsUsed} comparables; confianza ${({ high: "alta", medium: "media", low: "baja" })[r.confidence]}).`
      : `After adjusting for size, bedrooms, baths, garage, age, and lot, the suggested range is ${money(r.low)} to ${money(r.high)}, with a midpoint of ${money(r.mid)} (based on ${r.compsUsed} comparables; ${r.confidence} confidence).`);
  }
  const comp = [];
  if (ac.count) comp.push(es ? `${ac.count} activa(s) con mediana de ${money(ac.medianPrice)}` : `${ac.count} active at a median of ${money(ac.medianPrice)}`);
  if (pe.count) comp.push(es ? `${pe.count} pendiente(s) con mediana de ${money(pe.medianPrice)}` : `${pe.count} pending at a median of ${money(pe.medianPrice)}`);
  if (ex.count) comp.push(es ? `${ex.count} vencida(s) con mediana de ${money(ex.medianPrice)}` : `${ex.count} expired at a median of ${money(ex.medianPrice)}`);
  if (comp.length) p.push((es ? "Competencia actual: " : "Current competition: ") + comp.join("; ") + ".");
  return p.join("\n\n");
}

// generate({system, user}) -> string. Injected so tests never call Anthropic.
export async function writeNarrative(result, { lang = "en", generate }) {
  const { system, user } = narrativePrompts(result, lang);
  let text = "";
  try {
    text = String((await generate({ system, user })) || "").trim();
  } catch (err) {
    return { text: templateNarrative(result, lang), source: "template", reason: "ai_error" };
  }
  if (!text) return { text: templateNarrative(result, lang), source: "template", reason: "ai_empty" };
  const bad = findUnsupportedNumbers(text, result);
  if (bad.length) return { text: templateNarrative(result, lang), source: "template", reason: "unsupported_numbers", rejected: bad.slice(0, 10) };
  return { text, source: "ai" };
}

