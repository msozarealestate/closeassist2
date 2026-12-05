// Listing Launch Kit: marketing copy for a new listing, EN + ES.
// Two writers share one checker:
//   templateKit()  – deterministic copy built only from the listing data
//   AI (via deps.generate) – checked field by field; any field with
//                    fair-housing wording or a fact not in the listing is
//                    thrown out and replaced with the template version.
import { checkFairHousing } from "./fair-housing.js";
import { checkFacts } from "./listing-facts.js";

export const FIELDS = ["mls", "instagram", "facebook", "linkedin", "emailSubject", "emailBody", "openHouse", "flyerHeadline", "flyerBlurb", "postcardHeadline", "postcardBody"];
export const LIMITS = { mls: 1000, instagram: 2200, facebook: 2000, linkedin: 1300, emailSubject: 120, emailBody: 3000, openHouse: 1500, flyerHeadline: 60, flyerBlurb: 600, postcardHeadline: 40, postcardBody: 350 };

export const SAMPLE_LABEL = { en: "SAMPLE LISTING – not a real property", es: "LISTADO DE MUESTRA – no es una propiedad real" };
export const SAMPLE_LISTING = {
  source: "sample",
  address: "200 Example Lane (sample)",
  city: "Exampleton", state: "IL", zip: "60000",
  price: 389000, beds: 4, baths: 2.5, sqft: 2150, lotSqft: 10400, yearBuilt: 2004, garage: 2,
  propertyType: "single_family",
  features: ["Hardwood floors on the main level", "Kitchen island with quartz counters", "Finished basement", "Fenced backyard with patio", "Fireplace in the family room"],
  notes: "Roof replaced in 2021. Two-car attached garage.",
  openHouse: { date: "2026-12-12", start: "11:00", end: "13:00" },
};

const money = (v) => "$" + Math.round(v).toLocaleString("en-US");
const fmtNum = (v) => Number(v).toLocaleString("en-US");
const tag = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]/g, "");

export function fmtTime(hhmm, lang) {
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number);
  const h12 = h % 12 || 12, ap = h < 12 ? (lang === "es" ? "a. m." : "AM") : (lang === "es" ? "p. m." : "PM");
  return `${h12}${m ? ":" + String(m).padStart(2, "0") : ""} ${ap}`;
}
export function fmtDate(iso, lang) {
  if (!iso) return "";
  const d = new Date(iso + "T12:00:00Z");
  return d.toLocaleDateString(lang === "es" ? "es-US" : "en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
}

export const PROPERTY_TYPES = {
  single_family: { en: "Single-family home", es: "Casa unifamiliar" },
  townhouse: { en: "Townhouse", es: "Casa adosada" },
  condo: { en: "Condo", es: "Condominio" },
  multi_family: { en: "Multi-family building", es: "Edificio multifamiliar" },
  land: { en: "Lot", es: "Terreno" },
};
export function typeLabel(l, lang) {
  const k = Object.keys(PROPERTY_TYPES).find((key) => key === l.propertyType || PROPERTY_TYPES[key].en === l.propertyType || PROPERTY_TYPES[key].es === l.propertyType);
  return k ? PROPERTY_TYPES[k][lang === "es" ? "es" : "en"] : (l.propertyType || (lang === "es" ? "Casa" : "Home"));
}

function factLine(l, lang, sep = " · ") {
  const es = lang === "es";
  const parts = [];
  if (l.beds) parts.push(es ? `${l.beds} recámaras` : `${l.beds} bedrooms`);
  if (l.baths) parts.push(es ? `${l.baths} baños` : `${l.baths} baths`);
  if (l.sqft) parts.push(es ? `${fmtNum(l.sqft)} pies cuadrados` : `${fmtNum(l.sqft)} sq ft`);
  if (sep !== " · " && parts.length > 1) return parts.slice(0, -1).join(", ") + (lang === "es" ? " y " : " and ") + parts[parts.length - 1];
  return parts.join(sep);
}

export function templateKit(l, lang = "en", agent = {}) {
  const es = lang === "es";
  const place = [l.city, l.state].filter(Boolean).join(", ");
  const addr = [l.address, place].filter(Boolean).join(", ");
  const type = typeLabel(l, lang);
  const facts = factLine(l, lang);
  const feats = l.features;
  const featList = feats.length ? feats.map((f) => "• " + f).join("\n") : "";
  const garage = l.garage ? (es ? `garaje para ${l.garage} autos` : `${l.garage}-car garage`) : "";
  const built = l.yearBuilt ? (es ? `construida en ${l.yearBuilt}` : `built in ${l.yearBuilt}`) : "";
  const extras = [garage, built].filter(Boolean).join(es ? ", " : ", ");
  const link = l.url ? (es ? `\nDetalles: ${l.url}` : `\nDetails: ${l.url}`) : "";
  const sign = [agent.name, agent.phone, agent.brokerage].filter(Boolean).join(" · ");
  const oh = l.openHouse ? `${fmtDate(l.openHouse.date, lang)}${l.openHouse.start ? ", " + fmtTime(l.openHouse.start, lang) : ""}${l.openHouse.end ? "–" + fmtTime(l.openHouse.end, lang) : ""}` : "";
  const city = tag(l.city);
  const tags = es
    ? ["#NuevoListado", "#CasaEnVenta", city && `#BienesRaices${city}`, city && `#Casas${city}`].filter(Boolean).join(" ")
    : ["#JustListed", "#HomeForSale", city && `#${city}RealEstate`, city && `#${city}Homes`].filter(Boolean).join(" ");

  const prose = factLine(l, lang, ", ");
  const mls = es
    ? [`${type} en ${place || l.address} con ${prose}${extras ? ", " + extras : ""}.`, feats.length ? `Características: ${feats.join("; ")}.` : "", l.notes].filter(Boolean).join(" ")
    : [`${type} in ${place || l.address} with ${prose}${extras ? ", " + extras : ""}.`, feats.length ? `Features: ${feats.join("; ")}.` : "", l.notes].filter(Boolean).join(" ");

  const kit = es ? {
    mls,
    instagram: `🏡 ¡Recién listada! ${addr}\n${money(l.price)} · ${facts}\n${featList}${oh ? `\n\nCasa abierta: ${oh}` : ""}${link}\n\n${tags}`,
    facebook: `¡Nuevo listado! ${addr} — ${money(l.price)}.\n${facts}${extras ? ", " + extras : ""}.\n${featList}${oh ? `\n\nCasa abierta: ${oh}.` : ""}\nEscríbeme para una visita privada.${link}\n\n${tags}`,
    linkedin: `Nuevo listado en ${place || l.address}: ${facts}, a ${money(l.price)}. Si alguien de su red está buscando casa en la zona, con gusto le comparto los detalles.${link}\n\n#BienesRaices #NuevoListado`,
    emailSubject: `Recién listada: ${l.address} — ${money(l.price)}`,
    emailBody: `Hola:\n\nAcabo de listar ${addr} a ${money(l.price)}.\n\n${facts}${extras ? "\n" + extras : ""}\n${featList}${oh ? `\n\nCasa abierta: ${oh}.` : ""}${link}\n\nSi usted o alguien que conoce quiere verla, respóndame y coordinamos.\n\nGracias,\n${sign}`,
    openHouse: oh ? `Casa abierta — ${addr}\n${oh}\n${money(l.price)} · ${facts}\n${featList}${link}\n\n¡Le esperamos!${sign ? "\n" + sign : ""}` : "",
    flyerHeadline: `Recién listada en ${l.city || "venta"}`.slice(0, LIMITS.flyerHeadline),
    flyerBlurb: [`${type} con ${facts}${extras ? ", " + extras : ""}.`, l.notes].filter(Boolean).join(" ").slice(0, LIMITS.flyerBlurb),
    postcardHeadline: "¡Recién listada!",
    postcardBody: `${addr}\n${money(l.price)} · ${facts}${oh ? `\nCasa abierta: ${oh}` : ""}`.slice(0, LIMITS.postcardBody),
  } : {
    mls,
    instagram: `🏡 Just listed! ${addr}\n${money(l.price)} · ${facts}\n${featList}${oh ? `\n\nOpen house: ${oh}` : ""}${link}\n\n${tags}`,
    facebook: `New listing! ${addr} — ${money(l.price)}.\n${facts}${extras ? ", " + extras : ""}.\n${featList}${oh ? `\n\nOpen house: ${oh}.` : ""}\nMessage me for a private showing.${link}\n\n${tags}`,
    linkedin: `New listing in ${place || l.address}: ${facts}, offered at ${money(l.price)}. If someone in your network is looking in the area, I'm happy to share details.${link}\n\n#RealEstate #JustListed`,
    emailSubject: `Just listed: ${l.address} — ${money(l.price)}`,
    emailBody: `Hi,\n\nI just listed ${addr} at ${money(l.price)}.\n\n${facts}${extras ? "\n" + extras : ""}\n${featList}${oh ? `\n\nOpen house: ${oh}.` : ""}${link}\n\nIf you or someone you know would like to see it, just reply and we'll set up a time.\n\nThanks,\n${sign}`,
    openHouse: oh ? `Open house — ${addr}\n${oh}\n${money(l.price)} · ${facts}\n${featList}${link}\n\nStop by and take a look!${sign ? "\n" + sign : ""}` : "",
    flyerHeadline: `Just listed in ${l.city || "town"}`.slice(0, LIMITS.flyerHeadline),
    flyerBlurb: [`${type} with ${facts}${extras ? ", " + extras : ""}.`, l.notes].filter(Boolean).join(" ").slice(0, LIMITS.flyerBlurb),
    postcardHeadline: "Just listed!",
    postcardBody: `${addr}\n${money(l.price)} · ${facts}${oh ? `\nOpen house: ${oh}` : ""}`.slice(0, LIMITS.postcardBody),
  };
  return kit;
}

// One checker for every field (AI, template, or the agent's own edits).
export function checkField(field, text, listing) {
  const flags = [...checkFairHousing(text), ...checkFacts(text, listing, { requireFeatures: field === "mls" })];
  if (LIMITS[field] && String(text || "").length > LIMITS[field]) {
    flags.push({ kind: "length", id: "too_long", severity: "caution", match: "", index: -1, message: { en: `Longer than ${LIMITS[field]} characters.`, es: `Más de ${LIMITS[field]} caracteres.` } });
  }
  return flags;
}
export function checkKit(kit, listing) {
  const out = {};
  for (const f of FIELDS) out[f] = checkField(f, kit[f] || "", listing);
  return out;
}
const rejects = (flags) => flags.some((x) => x.kind === "fair_housing" || (x.kind === "facts" && x.severity === "block"));

export function kitPrompts(l, lang, agent = {}) {
  const system = [
    "You write marketing copy for a real estate listing for a licensed agent.",
    "FACTS: Use ONLY the facts in the LISTING JSON. Never add, guess, or upgrade a feature, room, material, view, location perk, school, condition (e.g. 'updated', 'move-in ready'), or number that isn't there. Don't leave out the listed features in the MLS description.",
    "Quote numbers exactly as given (price, beds, baths, sq ft, year, garage). Don't add percentages, distances, or dates other than the open house.",
    "FAIR HOUSING: Describe the property, never the people who should live there. Do not mention or imply race, color, religion, national origin, sex, disability, familial status (no 'perfect for families', 'great for kids', 'family-friendly'), age, or marital status. No steering words like 'exclusive', 'safe', 'quiet neighborhood', 'desirable area', and no school-quality claims. No places of worship.",
    "No promises like 'won't last' or 'best value'. Plain and warm, not hype. Emojis only in Instagram/Facebook (max 2).",
    lang === "es" ? "Write everything in neutral Latin American Spanish." : "Write everything in American English.",
    `Return ONLY a JSON object with these string keys: ${FIELDS.join(", ")}.`,
    `Limits (characters): ${Object.entries(LIMITS).map(([k, v]) => `${k} ${v}`).join(", ")}.`,
    "instagram/facebook/linkedin: captions ending with 3-6 relevant hashtags (city/real-estate tags only). emailBody: a short note to the agent's sphere ending with the agent's name. openHouse: an invite using the open house date/time, or \"\" if there is none. mls: plain text, no emojis, no hashtags, no agent contact info.",
  ].join("\n");
  const facts = { ...l };
  delete facts.source;
  const user = "LISTING JSON:\n" + JSON.stringify({ listing: facts, agent: { name: agent.name || "", brokerage: agent.brokerage || "", phone: agent.phone || "" } });
  return { system, user };
}

export function parseAiJson(text) {
  const s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { const o = JSON.parse(s.slice(start, end + 1)); return o && typeof o === "object" ? o : null; } catch { return null; }
}

// -> { kit, flags, fields: { name: "ai"|"template" }, rejected: { name: [flag ids] }, source }
export async function writeKit(l, { lang = "en", agent = {}, generate }) {
  const tpl = templateKit(l, lang, agent);
  const result = (kit, src, extra = {}) => ({ kit, flags: checkKit(kit, l), fields: Object.fromEntries(FIELDS.map((f) => [f, src[f] || "template"])), source: Object.values(src).includes("ai") ? "ai" : "template", ...extra });
  if (!generate) return result(tpl, {}, { reason: "ai_not_configured" });
  let raw;
  try { raw = await generate(kitPrompts(l, lang, agent)); } catch { return result(tpl, {}, { reason: "ai_error" }); }
  const ai = parseAiJson(raw);
  if (!ai) return result(tpl, {}, { reason: "ai_bad_output" });
  const kit = {}, src = {}, rejected = {};
  for (const f of FIELDS) {
    const text = typeof ai[f] === "string" ? ai[f].trim() : "";
    if (f === "openHouse" && !l.openHouse) { kit[f] = ""; src[f] = "template"; continue; }
    if (!text) { kit[f] = tpl[f]; src[f] = "template"; continue; }
    const flags = checkField(f, text, l);
    if (rejects(flags)) {
      kit[f] = tpl[f]; src[f] = "template";
      rejected[f] = flags.filter((x) => x.kind !== "length" && (x.kind === "fair_housing" || x.severity === "block")).map((x) => ({ id: x.id, match: x.match }));
    } else { kit[f] = text; src[f] = "ai"; }
  }
  return result(kit, src, { rejected });
}
