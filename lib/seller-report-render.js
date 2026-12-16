// Fixed EN/ES templates for the Weekly Seller Report. No AI-written text
// anywhere: every sentence is a template here filled with the computed
// numbers from lib/seller-report.js. Miguel's own fix notes are escaped and
// shown as he typed them; CloseAssist never writes them.
//
// The report is a private update for Miguel's own seller and includes closed
// sales, close prices and days on market from our replica — fields the
// public IDX pages deliberately leave out. It carries the MRED/MLS GRID
// source line the repo already uses and the replica's "data last updated"
// time. Whether sold prices/DOM may go in a private seller report is an open
// question for Miguel/his broker (see docs/WEEKLY_SELLER_REPORT.md); no IDX
// notices are assumed to apply here and none are invented.

export const SOURCE_LINE = "Listings courtesy of Midwest Real Estate Data LLC (MRED) as distributed by MLS GRID.";

export const LABELS = {
  en: {
    title: "Your weekly market update",
    hello: (name) => (name ? `Hi ${name},` : "Hi,"),
    introDefault: "Here is this week's look at the homes competing with yours, what has sold nearby, and where your price sits.",
    areaRadius: (r, zips) => `Area used: comparable homes within ${r} mile${r === 1 ? "" : "s"} of your home, searched in ZIP ${zips}. Homes without map coordinates in those ZIPs are included by ZIP.`,
    areaZip: (zips) => `Area used: comparable homes in ZIP ${zips}. (No map coordinates were available for your home, so ZIP was used instead of a radius.)`,
    filters: (bed, pct, days) => `Comparable means within ${bed} bedroom${bed === 1 ? "" : "s"} and ${pct}% of your home's size. Recent sales are from the last ${days} days.`,
    s1: "New competition",
    s1First: "Current competition",
    s1FirstNote: "This is your first weekly report, so here is the competition currently on the market. Next week this section will show only what changed.",
    s1Since: (week) => `What changed nearby since the report for the week of ${week}:`,
    newActives: "New on the market",
    priceChanges: "Price changes",
    newlyPending: "Went pending (under contract)",
    noneNew: "No new comparable listings came on the market this week.",
    nonePrice: "No comparable listings changed price this week.",
    nonePending: "No comparable listings went pending this week.",
    noneCurrent: "No comparable homes are currently listed nearby.",
    wasNow: (from, to) => `was ${from}, now ${to}`,
    backOnMarket: "back on the market",
    s2: "Recent sales nearby",
    noneSales: "No comparable homes closed in the window used for this report.",
    closed: "Closed",
    dom: (d) => `${d} days on market`,
    s3: "Seller concessions",
    concessionsNone: "Concessions: not in our MLS data",
    concessionsNote: "Our MLS data does not include what sellers paid toward buyers' closing costs, so it is only shown where Miguel has confirmed it.",
    concessionsTyped: (addr, text) => `${addr}: ${text} (confirmed by Miguel)`,
    s4: "Miguel's notes for your home",
    notesEmpty: "No specific fix notes this week.",
    s5: "Pricing check",
    pricingQuestion: "Are we priced to sell your house, or your neighbors'?",
    yourPrice: (price) => `Your list price is ${price}.`,
    yourPpsf: (ppsf) => `That is ${ppsf} per square foot.`,
    noSqft: "Your home's square footage is not in our MLS data, so this check compares prices only, not price per square foot.",
    activeMedian: (n, med, lo, hi) => `Comparable homes currently for sale (${n}): median list price ${med}, ranging from ${lo} to ${hi}.`,
    soldMedian: (n, med, lo, hi) => `Comparable homes that sold (${n}): median close price ${med}, ranging from ${lo} to ${hi}.`,
    soldPpsf: (avg, med) => `Nearby solds averaged ${avg} per square foot (median ${med}).`,
    activePpsf: (med) => `Comparable active listings sit at a median of ${med} per square foot.`,
    vsActive: (pct, dir) => `Your list price is ${pct}% ${dir} the median comparable active list price.`,
    above: "above",
    below: "below",
    even: "even with",
    vsSoldPpsf: (pct, dir) => `Your price per square foot is ${pct}% ${dir} the median sold price per square foot.`,
    rank: (belowCount, total) => `Of the ${total} comparable homes in this report, ${belowCount} are priced below yours.`,
    cmaRange: (lo, mid, hi, n) => `The comparable-sales range for your home is ${lo} to ${hi} (midpoint ${mid}), based on ${n} comparable${n === 1 ? "" : "s"}.`,
    cmaNone: "There are not enough comparable sales yet to build a value range; the medians above are the best guide this week.",
    dataUpdated: (when) => `MLS data last updated: ${when}.`,
    dataUpdatedUnknown: "MLS data last updated: not available.",
    mls: "MLS #",
    listedBy: "Listed by",
    bd: "bd",
    ba: "ba",
    sqft: "sq ft",
    perSqft: "/sq ft",
    subject: "Your home",
    weekOf: (week) => `Week of ${week}`,
  },
  es: {
    title: "Su actualización semanal del mercado",
    hello: (name) => (name ? `Hola ${name}:` : "Hola:"),
    introDefault: "Aquí está el resumen de esta semana: las casas que compiten con la suya, lo que se ha vendido cerca y dónde está su precio.",
    areaRadius: (r, zips) => `Área usada: casas comparables dentro de ${r} milla${r === 1 ? "" : "s"} de su casa, buscadas en el código postal ${zips}. Las casas sin coordenadas en esos códigos postales se incluyen por código postal.`,
    areaZip: (zips) => `Área usada: casas comparables en el código postal ${zips}. (No había coordenadas para su casa, así que se usó el código postal en lugar de un radio.)`,
    filters: (bed, pct, days) => `Comparable significa dentro de ${bed} recámara${bed === 1 ? "" : "s"} y ${pct}% del tamaño de su casa. Las ventas recientes son de los últimos ${days} días.`,
    s1: "Nueva competencia",
    s1First: "Competencia actual",
    s1FirstNote: "Este es su primer informe semanal, así que aquí está la competencia actualmente en el mercado. La próxima semana esta sección mostrará solo lo que cambió.",
    s1Since: (week) => `Lo que cambió cerca desde el informe de la semana del ${week}:`,
    newActives: "Nuevas en el mercado",
    priceChanges: "Cambios de precio",
    newlyPending: "Pasaron a pendiente (bajo contrato)",
    noneNew: "No salieron nuevas casas comparables al mercado esta semana.",
    nonePrice: "Ninguna casa comparable cambió de precio esta semana.",
    nonePending: "Ninguna casa comparable pasó a pendiente esta semana.",
    noneCurrent: "No hay casas comparables actualmente en venta cerca.",
    wasNow: (from, to) => `antes ${from}, ahora ${to}`,
    backOnMarket: "de vuelta en el mercado",
    s2: "Ventas recientes cerca",
    noneSales: "No se cerraron ventas comparables en el período usado para este informe.",
    closed: "Cerró",
    dom: (d) => `${d} días en el mercado`,
    s3: "Concesiones del vendedor",
    concessionsNone: "Concesiones: no están en nuestros datos del MLS",
    concessionsNote: "Nuestros datos del MLS no incluyen lo que los vendedores pagaron hacia los costos de cierre de los compradores, así que solo se muestra cuando Miguel lo ha confirmado.",
    concessionsTyped: (addr, text) => `${addr}: ${text} (confirmado por Miguel)`,
    s4: "Notas de Miguel para su casa",
    notesEmpty: "Sin notas específicas de arreglos esta semana.",
    s5: "Revisión de precio",
    pricingQuestion: "¿Estamos en precio para vender su casa, o la de sus vecinos?",
    yourPrice: (price) => `Su precio de lista es ${price}.`,
    yourPpsf: (ppsf) => `Eso es ${ppsf} por pie cuadrado.`,
    noSqft: "Los pies cuadrados de su casa no están en nuestros datos del MLS, así que esta revisión compara solo precios, no precio por pie cuadrado.",
    activeMedian: (n, med, lo, hi) => `Casas comparables actualmente en venta (${n}): precio de lista mediano ${med}, desde ${lo} hasta ${hi}.`,
    soldMedian: (n, med, lo, hi) => `Casas comparables que se vendieron (${n}): precio de cierre mediano ${med}, desde ${lo} hasta ${hi}.`,
    soldPpsf: (avg, med) => `Las ventas cercanas promediaron ${avg} por pie cuadrado (mediana ${med}).`,
    activePpsf: (med) => `Las casas comparables activas están en una mediana de ${med} por pie cuadrado.`,
    vsActive: (pct, dir) => `Su precio de lista está ${pct}% ${dir} del precio de lista mediano comparable activo.`,
    above: "por encima",
    below: "por debajo",
    even: "al nivel",
    vsSoldPpsf: (pct, dir) => `Su precio por pie cuadrado está ${pct}% ${dir} del precio mediano vendido por pie cuadrado.`,
    rank: (belowCount, total) => `De las ${total} casas comparables en este informe, ${belowCount} están en un precio menor que la suya.`,
    cmaRange: (lo, mid, hi, n) => `El rango de ventas comparables para su casa es de ${lo} a ${hi} (punto medio ${mid}), basado en ${n} comparable${n === 1 ? "" : "s"}.`,
    cmaNone: "Todavía no hay suficientes ventas comparables para formar un rango de valor; las medianas de arriba son la mejor guía esta semana.",
    dataUpdated: (when) => `Datos del MLS actualizados por última vez: ${when}.`,
    dataUpdatedUnknown: "Datos del MLS actualizados por última vez: no disponible.",
    mls: "MLS #",
    listedBy: "Listada por",
    bd: "rec.",
    ba: "baños",
    sqft: "pies²",
    perSqft: "/pie²",
    subject: "Su casa",
    weekOf: (week) => `Semana del ${week}`,
  },
};

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const money = (n) => (n === null || n === undefined ? "—" : "$" + Math.round(Number(n)).toLocaleString("en-US"));
export const moneyPpsf = (n) => (n === null || n === undefined ? "—" : "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 }));

export function fmtChicago(ms, lang = "en") {
  if (!ms) return null;
  return new Intl.DateTimeFormat(lang === "es" ? "es-US" : "en-US", {
    timeZone: "America/Chicago", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(ms));
}

const bathsOf = (c) => {
  if (c.bathsFull === null && c.bathsHalf === null) return null;
  return (c.bathsFull || 0) + 0.5 * (c.bathsHalf || 0);
};

function factsLine(c, L) {
  const parts = [];
  if (c.beds !== null) parts.push(`${c.beds} ${L.bd}`);
  const ba = bathsOf(c);
  if (ba !== null) parts.push(`${ba} ${L.ba}`);
  if (c.sqft) parts.push(`${Number(c.sqft).toLocaleString("en-US")} ${L.sqft}`);
  if (c.distanceMiles !== null && c.distanceMiles !== undefined) parts.push(`${c.distanceMiles} mi`);
  return parts.join(" · ");
}

function whereLine(c) {
  return [c.address, c.city, c.zip].filter(Boolean).join(", ");
}

function dirWord(L, pct) {
  if (pct === null || pct === undefined) return null;
  if (Math.abs(pct) < 0.5) return L.even;
  return pct > 0 ? L.above : L.below;
}

// Neutral pricing sentences built only from the computed numbers.
export function pricingSentences(report, lang = report.lang || "en") {
  const L = LABELS[lang] || LABELS.en;
  const p = report.pricing || {};
  const out = [];
  if (p.subjectPrice) out.push(L.yourPrice(money(p.subjectPrice)));
  if (p.ppsfAvailable && p.subjectPpsf) out.push(L.yourPpsf(moneyPpsf(p.subjectPpsf)));
  if (!p.ppsfAvailable) out.push(L.noSqft);
  if (p.actives && p.actives.count) {
    out.push(L.activeMedian(p.actives.count, money(p.actives.medianPrice), money(p.actives.minPrice), money(p.actives.maxPrice)));
    if (p.ppsfAvailable && p.actives.medianPpsf) out.push(L.activePpsf(moneyPpsf(p.actives.medianPpsf)));
  }
  if (p.solds && p.solds.count) {
    out.push(L.soldMedian(p.solds.count, money(p.solds.medianPrice), money(p.solds.minPrice), money(p.solds.maxPrice)));
    if (p.ppsfAvailable && p.solds.avgPpsf) out.push(L.soldPpsf(moneyPpsf(p.solds.avgPpsf), moneyPpsf(p.solds.medianPpsf)));
  }
  if (p.vsActiveMedianPct !== null && p.vsActiveMedianPct !== undefined) {
    out.push(L.vsActive(Math.abs(Math.round(p.vsActiveMedianPct * 10) / 10), dirWord(L, p.vsActiveMedianPct)));
  }
  if (p.vsSoldMedianPpsfPct !== null && p.vsSoldMedianPpsfPct !== undefined) {
    out.push(L.vsSoldPpsf(Math.abs(Math.round(p.vsSoldMedianPpsfPct * 10) / 10), dirWord(L, p.vsSoldMedianPpsfPct)));
  }
  if (p.pricedBelowCount !== null && p.comparedCount) out.push(L.rank(p.pricedBelowCount, p.comparedCount));
  if (p.cma && p.cma.range) {
    out.push(L.cmaRange(money(p.cma.range.low), money(p.cma.range.mid), money(p.cma.range.high), p.cma.range.compsUsed));
  } else if (p.ppsfAvailable) {
    out.push(L.cmaNone);
  }
  return out;
}

export function areaSentence(report, lang = report.lang || "en") {
  const L = LABELS[lang] || LABELS.en;
  const area = report.area || {};
  const zips = (area.zips || []).join(", ");
  const base = area.mode === "radius" ? L.areaRadius(area.radiusMiles, zips) : L.areaZip(zips);
  const s = report.settings || {};
  return `${base} ${L.filters(s.bedTolerance ?? 1, s.sqftTolerancePct ?? 25, s.soldWindowDays ?? 90)}`;
}

export function reportSubject(report, lang = report.lang || "en") {
  const L = LABELS[lang] || LABELS.en;
  const addr = whereLine(report.subject || {});
  return `${L.title} — ${addr} (${L.weekOf(report.week)})`;
}

function competitionGroups(report, L) {
  const c = report.competition || {};
  if (c.firstReport) {
    return [{ title: null, items: c.currentActives || [], empty: L.noneCurrent, kind: "current" }];
  }
  return [
    { title: L.newActives, items: c.newActives || [], empty: L.noneNew, kind: "new" },
    { title: L.priceChanges, items: c.priceChanges || [], empty: L.nonePrice, kind: "price" },
    { title: L.newlyPending, items: c.newlyPending || [], empty: L.nonePending, kind: "pending" },
  ];
}

function compLineText(c, L, kind) {
  const price = c.status === "sold" ? c.closePrice : c.listPrice;
  const bits = [whereLine(c), money(price)];
  if (kind === "price") bits.push(`(${L.wasNow(money(c.fromPrice), money(c.toPrice))})`);
  if (c.change === "back_on_market") bits.push(`(${L.backOnMarket})`);
  const facts = factsLine(c, L);
  if (facts) bits.push(facts);
  if (c.ppsf) bits.push(`${moneyPpsf(c.ppsf)}${L.perSqft}`);
  if (c.listingId) bits.push(`${L.mls} ${c.listingId}`);
  if (c.officeName) bits.push(`${L.listedBy} ${c.officeName}`);
  return bits.filter(Boolean).join(" — ");
}

export function renderReportText(report, { agent = {}, lang = report.lang || "en" } = {}) {
  const L = LABELS[lang] || LABELS.en;
  const lines = [];
  lines.push(L.title);
  lines.push(`${whereLine(report.subject || {})} · ${L.weekOf(report.week)}`);
  lines.push("");
  lines.push(L.hello(report.sellerName));
  lines.push(report.intro || L.introDefault);
  lines.push(areaSentence(report, lang));
  lines.push("");
  const c = report.competition || {};
  lines.push(`1. ${c.firstReport ? L.s1First : L.s1}`);
  if (c.firstReport) lines.push(L.s1FirstNote);
  else if (c.sinceWeek) lines.push(L.s1Since(c.sinceWeek));
  for (const g of competitionGroups(report, L)) {
    if (g.title) lines.push(g.title + ":");
    if (!g.items.length) lines.push(`- ${g.empty}`);
    for (const item of g.items) lines.push(`- ${compLineText(item, L, g.kind)}`);
  }
  lines.push("");
  lines.push(`2. ${L.s2}`);
  if (!(report.sales || []).length) lines.push(`- ${L.noneSales}`);
  for (const s of report.sales || []) {
    const bits = [whereLine(s), money(s.closePrice)];
    if (s.closeDate) bits.push(`${L.closed} ${s.closeDate}`);
    if (s.dom !== null && s.dom !== undefined) bits.push(L.dom(s.dom));
    const facts = factsLine(s, L);
    if (facts) bits.push(facts);
    if (s.ppsf) bits.push(`${moneyPpsf(s.ppsf)}${L.perSqft}`);
    if (s.listingId) bits.push(`${L.mls} ${s.listingId}`);
    if (s.officeName) bits.push(`${L.listedBy} ${s.officeName}`);
    lines.push(`- ${bits.filter(Boolean).join(" — ")}`);
  }
  lines.push("");
  lines.push(`3. ${L.s3}`);
  lines.push(L.concessionsNote);
  if (!(report.sales || []).length) lines.push(`- ${L.concessionsNone}`);
  for (const s of report.sales || []) {
    lines.push(s.concession ? `- ${L.concessionsTyped(whereLine(s), s.concession)}` : `- ${whereLine(s)}: ${L.concessionsNone}`);
  }
  lines.push("");
  lines.push(`4. ${L.s4}`);
  lines.push(report.notes ? report.notes : L.notesEmpty);
  lines.push("");
  lines.push(`5. ${L.s5}`);
  lines.push(L.pricingQuestion);
  for (const s of pricingSentences(report, lang)) lines.push(s);
  lines.push("");
  lines.push((report.pricing && report.pricing.disclaimer && report.pricing.disclaimer[lang]) || "");
  lines.push(SOURCE_LINE);
  const when = fmtChicago(report.dataUpdatedAt, lang);
  lines.push(when ? L.dataUpdated(when) : L.dataUpdatedUnknown);
  if (agent.name) {
    lines.push("");
    lines.push([agent.name, agent.brokerage, agent.phone, agent.email, agent.postalAddress].filter(Boolean).join(" · "));
  }
  return lines.join("\n");
}

function compItemHtml(c, L, kind) {
  const price = c.status === "sold" ? c.closePrice : c.listPrice;
  const extra = [];
  if (kind === "price") extra.push(esc(L.wasNow(money(c.fromPrice), money(c.toPrice))));
  if (c.change === "back_on_market") extra.push(esc(L.backOnMarket));
  const facts = factsLine(c, L);
  const meta = [facts, c.ppsf ? `${moneyPpsf(c.ppsf)}${L.perSqft}` : "", c.listingId ? `${L.mls} ${c.listingId}` : "", c.officeName ? `${L.listedBy} ${c.officeName}` : ""]
    .filter(Boolean).map(esc).join(" · ");
  return `<li><strong>${esc(whereLine(c))}</strong> — ${esc(money(price))}${extra.length ? ` (${extra.join("; ")})` : ""}${meta ? `<br><span class="meta">${meta}</span>` : ""}</li>`;
}

export function renderReportHtml(report, { agent = {}, lang = report.lang || "en", printable = false } = {}) {
  const L = LABELS[lang] || LABELS.en;
  const c = report.competition || {};
  const groups = competitionGroups(report, L).map((g) => `
    ${g.title ? `<h3>${esc(g.title)}</h3>` : ""}
    ${g.items.length ? `<ul>${g.items.map((item) => compItemHtml(item, L, g.kind)).join("")}</ul>` : `<p>${esc(g.empty)}</p>`}`).join("");
  const sales = (report.sales || []).length
    ? `<ul>${report.sales.map((s) => {
        const meta = [
          s.closeDate ? `${L.closed} ${s.closeDate}` : "",
          s.dom !== null && s.dom !== undefined ? L.dom(s.dom) : "",
          factsLine(s, L),
          s.ppsf ? `${moneyPpsf(s.ppsf)}${L.perSqft}` : "",
          s.listingId ? `${L.mls} ${s.listingId}` : "",
          s.officeName ? `${L.listedBy} ${s.officeName}` : "",
        ].filter(Boolean).map(esc).join(" · ");
        return `<li><strong>${esc(whereLine(s))}</strong> — ${esc(money(s.closePrice))}${meta ? `<br><span class="meta">${meta}</span>` : ""}</li>`;
      }).join("")}</ul>`
    : `<p>${esc(L.noneSales)}</p>`;
  const concessions = (report.sales || []).length
    ? `<ul>${report.sales.map((s) => `<li>${s.concession ? esc(L.concessionsTyped(whereLine(s), s.concession)) : `${esc(whereLine(s))}: ${esc(L.concessionsNone)}`}</li>`).join("")}</ul>`
    : `<p>${esc(L.concessionsNone)}</p>`;
  const notes = report.notes
    ? `<p>${esc(report.notes).replace(/\n/g, "<br>")}</p>`
    : `<p>${esc(L.notesEmpty)}</p>`;
  const pricing = pricingSentences(report, lang).map((s) => `<p>${esc(s)}</p>`).join("");
  const when = fmtChicago(report.dataUpdatedAt, lang);
  const disclaimer = (report.pricing && report.pricing.disclaimer && report.pricing.disclaimer[lang]) || "";
  const body = `
  <h1>${esc(L.title)}</h1>
  <p class="sub"><strong>${esc(whereLine(report.subject || {}))}</strong> · ${esc(L.weekOf(report.week))}</p>
  <p>${esc(L.hello(report.sellerName))}</p>
  <p>${esc(report.intro || L.introDefault)}</p>
  <p class="meta">${esc(areaSentence(report, lang))}</p>
  <h2>1. ${esc(c.firstReport ? L.s1First : L.s1)}</h2>
  ${c.firstReport ? `<p>${esc(L.s1FirstNote)}</p>` : c.sinceWeek ? `<p>${esc(L.s1Since(c.sinceWeek))}</p>` : ""}
  ${groups}
  <h2>2. ${esc(L.s2)}</h2>
  ${sales}
  <h2>3. ${esc(L.s3)}</h2>
  <p>${esc(L.concessionsNote)}</p>
  ${concessions}
  <h2>4. ${esc(L.s4)}</h2>
  ${notes}
  <h2>5. ${esc(L.s5)}</h2>
  <p><em>${esc(L.pricingQuestion)}</em></p>
  ${pricing}
  <hr>
  <p class="meta">${esc(disclaimer)}</p>
  <p class="meta">${esc(SOURCE_LINE)}</p>
  <p class="meta">${esc(when ? L.dataUpdated(when) : L.dataUpdatedUnknown)}</p>
  ${agent.name ? `<p class="meta">${esc([agent.name, agent.brokerage, agent.phone, agent.email, agent.postalAddress].filter(Boolean).join(" · "))}</p>` : ""}`;
  if (!printable) return `<div class="wsr-report">${body}</div>`;
  return `<!DOCTYPE html>
<html lang="${lang === "es" ? "es" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(reportSubject(report, lang))}</title>
<style>
  body { font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #1c1c1e; max-width: 760px; margin: 24px auto; padding: 0 20px 40px; line-height: 1.5; }
  h1 { font-size: 24px; margin-bottom: 4px; }
  h2 { font-size: 18px; margin-top: 28px; border-bottom: 2px solid #e5e0d8; padding-bottom: 4px; }
  h3 { font-size: 15px; margin: 16px 0 6px; }
  ul { padding-left: 20px; }
  li { margin-bottom: 8px; }
  .sub { color: #555; margin-top: 0; }
  .meta { color: #666; font-size: 13px; }
  hr { border: none; border-top: 1px solid #e5e0d8; margin-top: 28px; }
  @media print { body { margin: 0 auto; } }
</style>
</head>
<body>${body}
</body>
</html>`;
}
