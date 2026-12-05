// Listing data model + the "no invented facts" check for Launch Kit copy.
// Every number, room count, and property feature in marketing copy must come
// from the listing the agent entered (or loaded from MRED). Features the
// agent listed should not silently disappear from the MLS description.

export class ListingError extends Error {
  constructor(message, code = "bad_listing") { super(message); this.code = code; this.status = 400; }
}

const str = (v, n) => String(v ?? "").trim().slice(0, n);
export function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const x = Number(String(v).replace(/[$,\s]/g, ""));
  return Number.isFinite(x) ? x : null;
}

export function normalizeListing(input = {}) {
  const l = {
    source: ["mls", "sample", "manual"].includes(input.source) ? input.source : "manual",
    listingId: str(input.listingId, 20),
    address: str(input.address, 140),
    city: str(input.city, 60),
    state: str(input.state, 20) || "IL",
    zip: str(input.zip, 10),
    price: num(input.price),
    beds: num(input.beds),
    baths: num(input.baths),
    sqft: num(input.sqft),
    lotSqft: num(input.lotSqft),
    lotAcres: num(input.lotAcres),
    yearBuilt: num(input.yearBuilt),
    garage: num(input.garage),
    propertyType: str(input.propertyType, 40),
    features: (Array.isArray(input.features) ? input.features : String(input.features || "").split("\n"))
      .map((f) => str(f, 120)).filter(Boolean).slice(0, 30),
    notes: str(input.notes, 1500),
    openHouse: input.openHouse && input.openHouse.date ? {
      date: /^\d{4}-\d{2}-\d{2}$/.test(input.openHouse.date) ? input.openHouse.date : "",
      start: /^\d{2}:\d{2}$/.test(input.openHouse.start || "") ? input.openHouse.start : "",
      end: /^\d{2}:\d{2}$/.test(input.openHouse.end || "") ? input.openHouse.end : "",
    } : null,
    url: /^https:\/\/[^\s"'<>]{4,300}$/.test(String(input.url || "")) ? String(input.url) : "",
  };
  if (l.openHouse && !l.openHouse.date) l.openHouse = null;
  if (!l.address) throw new ListingError("Add the listing address.", "no_address");
  if (!l.price || l.price <= 0) throw new ListingError("Add the list price.", "no_price");
  return l;
}

// Feature vocabulary with EN + ES wording. A feature mentioned in copy is
// "supported" when any of its words appears in the agent's own listing text
// (features + notes + property type), in either language.
export const FEATURES = [
  ["pool", "pool|swimming pool|piscina|alberca"],
  ["hot_tub", "hot tub|spa\\b|jacuzzi|jacuzzi|tina de hidromasaje"],
  ["fireplace", "fireplaces?|chimenea"],
  ["hardwood", "hardwood|wood floors?|pisos? de madera|madera dura"],
  ["granite", "granite|granito"],
  ["quartz", "quartz|cuarzo"],
  ["stainless", "stainless|acero inoxidable"],
  ["island", "kitchen island|island|isla de cocina|isla"],
  ["basement", "basement|sótano"],
  ["finished_basement", "finished basement|sótano terminado|sótano acabado"],
  ["deck", "deck|terraza de madera"],
  ["patio", "patio(?!\\s+(trasero|delantero|cercado))"],
  ["yard", "back ?yard|front yard|yard|patio trasero|jardín"],
  ["porch", "porch|porche"],
  ["fenced", "fenced|fence|cercad[oa]|cerca perimetral"],
  ["central_air", "central air|a/c|air conditioning|aire acondicionado"],
  ["updated", "updated|renovated|remodeled|remodelled|rehabbed|actualizad[oa]s?|renovad[oa]s?|remodelad[oa]s?"],
  ["new_roof", "new roof|techo nuevo"],
  ["new_windows", "new windows|ventanas nuevas"],
  ["new_hvac", "new furnace|new hvac|new water heater|calefacción nueva|calentador nuevo"],
  ["solar", "solar"],
  ["waterfront", "waterfront|lakefront|riverfront|frente al (lago|río|agua)"],
  ["view", "views|with a view|(lake|city|water|river|park|skyline) view|vistas?\\s+(al|a la|del|de la|a)\\b|vista panorámica"],
  ["lake", "lake|lago"],
  ["primary_suite", "primary suite|master suite|primary bedroom suite|suite principal"],
  ["walk_in_closet", "walk-in closets?|walk in closets?|vestidor"],
  ["laundry", "laundry|lavandería|cuarto de lavado"],
  ["office", "home office|office space|dedicated office|\\bden\\b|oficina en casa|oficina privada"],
  ["vaulted", "vaulted|cathedral ceilings?|techos? abovedados?|techos? altos"],
  ["open_floor", "open floor plan|open concept|open-concept|concepto abierto|planta abierta"],
  ["smart_home", "smart home|smart thermostat|casa inteligente"],
  ["ev_charger", "ev charger|electric vehicle charger|cargador (para )?(vehículos? eléctricos?|ev)"],
  ["sprinkler", "sprinkler|irrigation|riego"],
  ["shed", "shed|cobertizo|bodega"],
  ["pantry", "pantry|despensa|alacena"],
  ["mudroom", "mudroom|mud room"],
  ["bonus_room", "bonus room|rec room|recreation room|cuarto adicional|cuarto de juegos"],
  ["wine", "wine cellar|wine fridge|cava"],
  ["gym", "gym|gimnasio"],
  ["cul_de_sac", "cul-de-sac|cul de sac|calle sin salida"],
  ["corner_lot", "corner lot|lote en esquina|terreno en esquina"],
  ["wooded", "wooded|trees|mature trees|arbolad[oa]|árboles"],
  ["move_in_ready", "move-in ready|move in ready|turnkey|turn-key|lista para mudarse|lista para habitar"],
  ["luxury", "luxury|luxurious|lujo|lujos[oa]"],
  ["garage_attached", "attached garage|garaje adjunto|cochera adjunta"],
].map(([id, src]) => ({ id, re: new RegExp(`(?<![\\p{L}])(${src})(?![\\p{L}])`, "giu") }));

export function supportText(l) {
  return [l.propertyType, ...l.features, l.notes].join("\n");
}

export function featuresIn(text) {
  const s = String(text || "");
  const found = [];
  for (const f of FEATURES) {
    f.re.lastIndex = 0;
    const m = f.re.exec(s);
    if (m) found.push({ id: f.id, match: m[0], index: m.index });
  }
  return found;
}

function allowedNumbers(l, agent = {}) {
  const set = new Set();
  const add = (v) => { if (v !== null && v !== undefined && Number.isFinite(Number(v))) set.add(Math.round(Number(v) * 100) / 100); };
  [l.price, l.beds, l.baths, l.sqft, l.lotSqft, l.lotAcres, l.yearBuilt, l.garage].forEach(add);
  if (l.baths) { add(Math.floor(l.baths)); }
  (l.zip.match(/\d+/g) || []).forEach(add);
  (l.address.match(/\d+/g) || []).forEach(add);
  (String(l.listingId || "").match(/\d+/g) || []).forEach(add);
  for (const t of supportText(l).match(/\d[\d,]*(\.\d+)?/g) || []) add(Number(t.replace(/,/g, "")));
  if (l.openHouse) {
    l.openHouse.date.split("-").map(Number).forEach(add);
    for (const t of [l.openHouse.start, l.openHouse.end]) if (t) { const [h, m] = t.split(":").map(Number); add(h); add(h % 12 || 12); add(m); }
  }
  return set;
}

// Strip things that legitimately contain numbers we don't need to verify.
function scrubForNumbers(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, " ")          // phone numbers
    .replace(/\b\d{1,2}(:\d{2})?\s?(a\.?m\.?|p\.?m\.?)/gi, " ")          // times
    .replace(/\b\d{1,2}:\d{2}\b/g, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ");
}

const NUM_RE = /\$?\d[\d,]*(?:\.\d+)?(?:\s?[kKmM](?![a-zA-Z]))?/g;
const parseNum = (raw) => {
  const r = raw.replace(/[$,\s]/g, "");
  const mult = /[kK]$/.test(r) ? 1e3 : /[mM]$/.test(r) ? 1e6 : 1;
  const v = Number(r.replace(/[kKmM]$/, ""));
  return Number.isFinite(v) ? v * mult : null;
};

// Main honesty check. -> flags [{ kind, id, severity, match, index, message }]
export function checkFacts(text, l, { requireFeatures = false } = {}) {
  const s = String(text || "");
  const flags = [];
  const msg = (en, es) => ({ en, es });
  const allowed = allowedNumbers(l);
  const near = (v) => [...allowed].some((a) => Math.abs(a - v) <= Math.max(0.01, Math.abs(a) * 0.006));

  // 1) room counts / sizes / year must match the listing exactly
  const checks = [
    { id: "beds", val: l.beds, re: /(\d+(?:\.\d+)?)[\s-]*(?:bed(?:room)?s?|br|bd|recámaras?|habitaciones?|dormitorios?|cuartos?)(?![a-z])/giu },
    { id: "baths", val: l.baths, alt: l.baths ? Math.floor(l.baths) : null, re: /(\d+(?:\.\d+)?)[\s-]*(?:full\s+)?(?:bath(?:room)?s?|ba|baños?)(?![a-z])/giu },
    { id: "garage", val: l.garage, re: /(\d+)[\s-]*car(?![a-z])|garaje\s+para\s+(\d+)|cochera\s+para\s+(\d+)/giu },
    { id: "year", val: l.yearBuilt, re: /(?:built\s+in|construida\s+en|construido\s+en|año\s+de\s+construcción:?)\s+(\d{4})/giu },
  ];
  for (const c of checks) {
    c.re.lastIndex = 0;
    let m;
    while ((m = c.re.exec(s))) {
      const v = Number(m[1] || m[2] || m[3]);
      if (c.val === null || c.val === undefined) {
        flags.push({ kind: "facts", id: `${c.id}_not_in_listing`, severity: "block", match: m[0], index: m.index, message: msg(`Mentions ${c.id} but the listing has no ${c.id} value.`, `Menciona ${c.id} pero el listado no tiene ese dato.`) });
      } else if (v !== c.val && v !== c.alt) {
        flags.push({ kind: "facts", id: `${c.id}_mismatch`, severity: "block", match: m[0], index: m.index, message: msg(`Says ${v} but the listing says ${c.val}.`, `Dice ${v} pero el listado dice ${c.val}.`) });
      }
    }
  }

  // 2) every other number must be one of the listing's numbers
  const clean = scrubForNumbers(s);
  NUM_RE.lastIndex = 0;
  let m;
  while ((m = NUM_RE.exec(clean))) {
    const raw = m[0].trim();
    const v = parseNum(raw);
    if (v === null) continue;
    if (!raw.startsWith("$") && v <= 10 && !/[kKmM]$/.test(raw)) continue; // small counts are covered by the room checks above
    if (!near(v)) flags.push({ kind: "facts", id: "number_not_in_listing", severity: "block", match: raw, index: m.index, message: msg(`“${raw}” isn't in the listing data.`, `“${raw}” no está en los datos del listado.`) });
  }

  // 3) features: nothing the agent didn't list
  const support = featuresIn(supportText(l)).map((f) => f.id);
  const garageOk = l.garage && l.garage > 0;
  // Place names ("Crystal Lake", "Lake St") aren't features.
  let scan = s;
  for (const place of [l.address, l.city, l.state, l.zip].filter(Boolean)) scan = scan.split(place).join(" ".repeat(place.length));
  scan = scan.replace(/\b[A-Z][a-z]+\s+(Lake|View|Park)\b|\b(Lake|Park)\s+(County|St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Blvd)\b/g, (x) => " ".repeat(x.length));
  for (const f of featuresIn(scan)) {
    if (support.includes(f.id)) continue;
    if (f.id === "garage_attached" && garageOk && /attached|adjunt/i.test(supportText(l))) continue;
    flags.push({ kind: "facts", id: "feature_not_in_listing", feature: f.id, severity: "block", match: f.match, index: f.index, message: msg(`“${f.match}” isn't in the listing's features or notes. Add it there if it's true, or remove it here.`, `“${f.match}” no está en las características ni notas del listado. Agrégalo allí si es cierto o quítalo aquí.`) });
  }

  // 4) unverifiable promises
  const promise = /\b(guaranteed?|won'?t\s+last|best\s+(deal|value|home|price)|lowest\s+price|appreciat(e|ion)|investment\s+will|garantizad[oa]|la\s+mejor\s+(oferta|casa|inversión))\b/giu;
  promise.lastIndex = 0;
  while ((m = promise.exec(s))) flags.push({ kind: "facts", id: "unverifiable_claim", severity: "caution", match: m[0], index: m.index, message: msg("Promise or claim you can't back up with the listing data.", "Promesa o afirmación que no puedes respaldar con los datos del listado.") });

  // 5) nothing dropped (MLS description): listed features + core facts should appear
  if (requireFeatures) {
    const present = featuresIn(s).map((f) => f.id);
    for (const sf of featuresIn(supportText(l))) {
      if (!present.includes(sf.id)) flags.push({ kind: "facts", id: "feature_missing", feature: sf.id, severity: "caution", match: "", index: -1, message: msg(`A listed feature (“${sf.match}”) isn't mentioned.`, `Una característica del listado (“${sf.match}”) no se menciona.`) });
    }
    if (l.beds && !/(bed|br\b|recámara|habitaci|dormitorio)/i.test(s)) flags.push({ kind: "facts", id: "beds_missing", severity: "caution", match: "", index: -1, message: msg("Bedroom count isn't mentioned.", "No se menciona el número de recámaras.") });
    if (l.baths && !/(bath|baño)/i.test(s)) flags.push({ kind: "facts", id: "baths_missing", severity: "caution", match: "", index: -1, message: msg("Bathroom count isn't mentioned.", "No se menciona el número de baños.") });
  }
  return flags.sort((a, b) => a.index - b.index);
}
