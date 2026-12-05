// Social captions for a listing: Instagram, Facebook, X, WhatsApp, TikTok, Snapchat.
// Same two-writer design as the Launch Kit: a deterministic template built only
// from the listing facts, and an optional AI draft (deps.generate, a stub by
// default) that is checked platform by platform. A draft with fair-housing
// wording or a fact not in the listing is replaced by the template version.
import { checkFairHousing } from "./fair-housing.js";
import { checkFacts } from "./listing-facts.js";
import { parseAiJson } from "./launch-kit.js";
import { langOf } from "./video-studio-config.js";

export const PLATFORMS = {
  instagram: { limit: 2200, label: "Instagram" },
  facebook: { limit: 2000, label: "Facebook" },
  x: { limit: 280, label: "X" },
  whatsapp: { limit: 700, label: "WhatsApp" },
  tiktok: { limit: 300, label: "TikTok" },
  snapchat: { limit: 250, label: "Snapchat" },
};
export const PLATFORM_IDS = Object.keys(PLATFORMS);

const money = (v) => "$" + Math.round(v).toLocaleString("en-US");
const fmt = (v) => Number(v).toLocaleString("en-US");
const tag = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]/g, "");
const clean = (s) => String(s || "").replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
const cut = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…");

function factsLine(l, es) {
  const p = [];
  if (l.beds) p.push(es ? `${l.beds} recámaras` : `${l.beds} bedrooms`);
  if (l.baths) p.push(es ? `${l.baths} baños` : `${l.baths} baths`);
  if (l.sqft) p.push(es ? `${fmt(l.sqft)} pies cuadrados` : `${fmt(l.sqft)} sq ft`);
  return p.join(" · ");
}

export function templateCaptions(l, lang = "en", agent = {}) {
  lang = langOf(lang);
  const es = lang === "es";
  const addr = clean(l.address), place = [l.city, l.state].filter(Boolean).join(", ");
  const where = [addr, place].filter(Boolean).join(", ");
  const facts = factsLine(l, es);
  const price = es ? `Ofrecida en ${money(l.price)}` : `Offered at ${money(l.price)}`;
  const feats = (l.features || []).slice(0, 3);
  const city = tag(l.city);
  const tags = (es ? ["#NuevoListado", "#BienesRaices"] : ["#JustListed", "#RealEstate"]).concat(city ? [`#${city}Homes`] : []);
  const phone = agent.phone ? (es ? `Escríbeme o llámame: ${agent.phone}` : `Message or call me: ${agent.phone}`) : (es ? "Escríbeme para más información." : "Message me for details.");
  const head = es ? "¡Nueva en el mercado!" : "Just listed!";
  const out = {
    instagram: [`${head} 🏡`, where, facts, price, feats.length ? feats.map((f) => "• " + f).join("\n") : "", tags.join(" ")].filter(Boolean).join("\n\n"),
    facebook: [`${head} ${where}.`, [facts, price].filter(Boolean).join(" · "), feats.length ? feats.map((f) => "• " + f).join("\n") : "", agent.name ? (es ? `— ${agent.name}` : `— ${agent.name}`) : ""].filter(Boolean).join("\n\n"),
    x: `${head} ${where}. ${facts ? facts + ". " : ""}${price}. ${tags.slice(0, 2).join(" ")}`,
    whatsapp: `${es ? "Nueva propiedad" : "New listing"}: ${where}.\n${[facts, price].filter(Boolean).join(" · ")}\n${phone}`,
    tiktok: `${head} ${where}. ${facts ? facts + ". " : ""}${price}. ${tags.join(" ")}`,
    snapchat: `${head} ${addr}${l.city ? ", " + l.city : ""}. ${facts ? facts + ". " : ""}${price}.`,
  };
  for (const id of PLATFORM_IDS) out[id] = cut(out[id].trim(), PLATFORMS[id].limit);
  return out;
}

export function checkCaption(platform, text, listing) {
  const s = String(text || "");
  const flags = [...checkFairHousing(s), ...checkFacts(s, listing)];
  const pct = /\d\s?%|\b(?:percent|por\s+ciento)\b/giu;
  for (let m; (m = pct.exec(s)); ) flags.push({ kind: "facts", id: "percent_not_in_listing", severity: "block", match: m[0], index: m.index, message: { en: "Percentages aren't part of the listing facts.", es: "Los porcentajes no forman parte de los datos del listado." } });
  const limit = PLATFORMS[platform] && PLATFORMS[platform].limit;
  if (limit && s.length > limit) flags.push({ kind: "length", id: "too_long", severity: "caution", match: "", index: -1, message: { en: `Longer than the ${limit}-character limit used for ${PLATFORMS[platform].label}.`, es: `Más del límite de ${limit} caracteres que usamos para ${PLATFORMS[platform].label}.` } });
  return flags;
}
export const captionBlocks = (flags) => flags.some((f) => f.kind === "fair_housing" || (f.kind === "facts" && f.severity === "block"));

export function captionPrompts(l, lang, agent = {}) {
  const system = [
    "You write social media captions for a real estate listing, for a licensed agent.",
    "FACTS: Use ONLY the facts in the LISTING JSON. Never add, guess, or upgrade a feature, room, material, view, location perk, school, condition (e.g. 'updated', 'move-in ready'), or number that isn't there. Quote numbers exactly. No percentages, distances, or dates.",
    "FAIR HOUSING: Describe the property, never the people who should live there. No mention or implication of race, color, religion, national origin, sex, disability, familial status ('perfect for families'), age, or marital status. No steering words, no school-quality claims, no places of worship.",
    "No hype or promises ('won't last', 'best value'). Plain and warm. At most 2 emojis. Hashtags only for city and real estate.",
    lang === "es" ? "Write everything in neutral Latin American Spanish." : "Write everything in American English.",
    `Return ONLY a JSON object with these string keys: ${PLATFORM_IDS.join(", ")}.`,
    `Limits (characters): ${PLATFORM_IDS.map((k) => `${k} ${PLATFORMS[k].limit}`).join(", ")}. Write social media captions that fit.`,
  ].join("\n");
  const facts = { ...l }; delete facts.source;
  return { system, user: "LISTING JSON:\n" + JSON.stringify({ listing: facts, agent: { name: agent.name || "", phone: agent.phone || "" } }) };
}

// -> { captions, flags, sources, rejected?, source, reason? }
export async function writeCaptions(l, { lang = "en", agent = {}, generate } = {}) {
  lang = langOf(lang);
  const tpl = templateCaptions(l, lang, agent);
  const res = (captions, sources, extra = {}) => ({
    captions, sources,
    flags: Object.fromEntries(PLATFORM_IDS.map((id) => [id, checkCaption(id, captions[id], l)])),
    source: Object.values(sources).includes("ai") ? "ai" : "template", ...extra,
  });
  const allTpl = Object.fromEntries(PLATFORM_IDS.map((id) => [id, "template"]));
  if (!generate) return res(tpl, allTpl, { reason: "ai_not_configured" });
  let raw;
  try { raw = await generate(captionPrompts(l, lang, agent)); } catch { return res(tpl, allTpl, { reason: "ai_error" }); }
  const ai = parseAiJson(raw);
  if (!ai) return res(tpl, allTpl, { reason: "ai_bad_output" });
  const captions = {}, sources = {}, rejected = {};
  for (const id of PLATFORM_IDS) {
    const text = typeof ai[id] === "string" ? ai[id].trim() : "";
    const flags = text ? checkCaption(id, text, l) : [];
    if (!text || captionBlocks(flags) || flags.some((f) => f.kind === "fair_housing" || f.kind === "length")) {
      captions[id] = tpl[id]; sources[id] = "template";
      if (text) rejected[id] = flags.filter((f) => f.severity === "block" || f.kind === "fair_housing" || f.kind === "length").map((f) => ({ id: f.id, match: f.match }));
    } else { captions[id] = text; sources[id] = "ai"; }
  }
  return res(captions, sources, { rejected });
}
