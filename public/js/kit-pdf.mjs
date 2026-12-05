// Listing Launch Kit PDFs (flyer + postcard), built with pdf-lib.
// Shared by the browser page (window.PDFLib from the CDN) and the tests
// (the pdf-lib npm package). Returns { bytes, texts } — `texts` lists every
// string drawn, so tests can check labels without parsing the PDF.

const L = {
  en: { beds: "Beds", baths: "Baths", sqft: "Sq ft", garage: "Garage", year: "Built", lot: "Lot sq ft", features: "Features", openHouse: "Open house", scan: "Scan for details", eho: "Equal Housing Opportunity", verify: "Information provided by the listing agent. Buyers should verify all details.", postage: "Postage", offered: "Offered at" },
  es: { beds: "Recámaras", baths: "Baños", sqft: "Pies²", garage: "Garaje", year: "Construida", lot: "Terreno pies²", features: "Características", openHouse: "Casa abierta", scan: "Escanea para detalles", eho: "Igualdad de Oportunidades de Vivienda", verify: "Información proporcionada por el agente del listado. Los compradores deben verificar todos los detalles.", postage: "Franqueo", offered: "Precio" },
};
export const SAMPLE_PDF_LABEL = { en: "SAMPLE LISTING – not a real property", es: "LISTADO DE MUESTRA – no es una propiedad real" };

function hexRgb(PDFLib, hex, dflt) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "") || /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(dflt);
  return PDFLib.rgb(parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255);
}
const money = (v) => (v ? "$" + Math.round(v).toLocaleString("en-US") : "");

async function setup(PDFLib, d) {
  const doc = await PDFLib.PDFDocument.create();
  doc.setTitle(String(d.listing.address || "Listing"));
  doc.setCreator("CloseAssist Listing Launch Kit");
  const F = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  const FB = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);
  const texts = [];
  const okChar = new Map();
  const safe = (s) => {
    let o = "";
    for (const ch of String(s == null ? "" : s).replace(/[\u2192]/g, "->").replace(/[\u2212]/g, "-").replace(/[\u2022]/g, "\u2022")) {
      if (ch === "\n") { o += ch; continue; }
      if (!okChar.has(ch)) { try { F.widthOfTextAtSize(ch, 10); okChar.set(ch, true); } catch { okChar.set(ch, false); } }
      if (okChar.get(ch)) o += ch;
    }
    return o.replace(/[ \t]+/g, " ");
  };
  const wrap = (text, font, size, width) => {
    const out = [];
    safe(text).split("\n").forEach((para) => {
      let line = "";
      for (const w of para.split(/\s+/).filter(Boolean)) {
        const test = line ? line + " " + w : w;
        if (font.widthOfTextAtSize(test, size) > width && line) { out.push(line); line = w; } else line = test;
      }
      out.push(line);
    });
    return out;
  };
  const draw = (page, text, opts) => { const t = safe(text); if (!t) return; texts.push(t); page.drawText(t, opts); };
  const b = d.branding || {};
  const C = {
    brand: hexRgb(PDFLib, b.primary, "#2b2622"), accent: hexRgb(PDFLib, b.accent, "#e0703c"),
    ink: PDFLib.rgb(0.17, 0.15, 0.13), faint: PDFLib.rgb(0.42, 0.38, 0.34), white: PDFLib.rgb(1, 1, 1),
    line: PDFLib.rgb(0.91, 0.87, 0.82), sampleBg: PDFLib.rgb(1, 0.95, 0.79), sampleInk: PDFLib.rgb(0.42, 0.29, 0),
  };
  const embed = async (dataUrl) => {
    if (!dataUrl || !/^data:image\/(png|jpeg);base64,/.test(dataUrl)) return null;
    const b64 = dataUrl.split(",")[1];
    const bytes = typeof Buffer !== "undefined" ? Uint8Array.from(Buffer.from(b64, "base64")) : Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    try { return /png/.test(dataUrl.slice(0, 20)) ? await doc.embedPng(bytes) : await doc.embedJpg(bytes); } catch { return null; }
  };
  return { doc, F, FB, texts, safe, wrap, draw, C, b, embed, T: L[d.lang === "es" ? "es" : "en"] };
}

function drawQr(PDFLib, page, matrix, x, y, size) {
  const n = matrix.length, q = 2, cell = size / (n + q * 2);
  page.drawRectangle({ x, y, width: size, height: size, color: PDFLib.rgb(1, 1, 1) });
  let count = 0;
  matrix.forEach((row, r) => row.forEach((on, c) => {
    if (on) { count++; page.drawRectangle({ x: x + (c + q) * cell, y: y + size - (r + q + 1) * cell, width: cell + 0.05, height: cell + 0.05, color: PDFLib.rgb(0, 0, 0) }); }
  }));
  return count;
}

// Draw an image filling the box, cropped to it (clip path), centered.
function coverImage(PDFLib, page, img, x, y, w, h) {
  const s = Math.max(w / img.width, h / img.height), iw = img.width * s, ih = img.height * s;
  page.pushOperators(PDFLib.pushGraphicsState(), PDFLib.rectangle(x, y, w, h), PDFLib.clip(), PDFLib.endPath());
  page.drawImage(img, { x: x - (iw - w) / 2, y: y - (ih - h) / 2, width: iw, height: ih });
  page.pushOperators(PDFLib.popGraphicsState());
}

function factCells(l, T) {
  return [
    l.beds != null && [T.beds, String(l.beds)],
    l.baths != null && [T.baths, String(l.baths)],
    l.sqft != null && [T.sqft, Number(l.sqft).toLocaleString("en-US")],
    l.garage != null && [T.garage, String(l.garage)],
    l.yearBuilt != null && [T.year, String(l.yearBuilt)],
  ].filter(Boolean);
}

// d: { listing, kit, lang, branding, agent, photo (data URL), qr (matrix|null), sample, openHouseLine }
export async function buildFlyer(PDFLib, d) {
  const S = await setup(PDFLib, d);
  const { doc, F, FB, draw, wrap, C, b, T } = S;
  const l = d.listing, k = d.kit || {}, a = d.agent || {};
  const W = 612, H = 792, M = 40;
  const page = doc.addPage([W, H]);
  let qrModules = 0;
  // header band
  page.drawRectangle({ x: 0, y: H - 70, width: W, height: 70, color: C.brand });
  page.drawRectangle({ x: 0, y: H - 76, width: W, height: 6, color: C.accent });
  draw(page, (b.brokerage || "").toUpperCase(), { x: M, y: H - 42, size: 13, font: FB, color: C.white });
  if (b.tagline) draw(page, b.tagline, { x: M, y: H - 58, size: 9, font: F, color: C.white });
  const logo = await S.embed(b.logo);
  if (logo) { const s = logo.scaleToFit(130, 44); page.drawRectangle({ x: W - M - s.width - 8, y: H - 62, width: s.width + 8, height: 52, color: C.white }); page.drawImage(logo, { x: W - M - s.width - 4, y: H - 58 + (44 - s.height) / 2, width: s.width, height: s.height }); }
  let y = H - 96;
  if (d.sample) {
    page.drawRectangle({ x: M, y: y - 20, width: W - 2 * M, height: 22, color: C.sampleBg });
    draw(page, SAMPLE_PDF_LABEL[d.lang === "es" ? "es" : "en"], { x: M + 8, y: y - 14, size: 10, font: FB, color: C.sampleInk });
    y -= 30;
  }
  // headline + address
  for (const ln of wrap(k.flyerHeadline || "", FB, 26, W - 2 * M).slice(0, 2)) { draw(page, ln, { x: M, y: y - 24, size: 26, font: FB, color: C.brand }); y -= 30; }
  draw(page, [l.address, [l.city, l.state].filter(Boolean).join(", "), l.zip].filter(Boolean).join(", "), { x: M, y: y - 14, size: 12, font: F, color: C.faint });
  y -= 26;
  // Fit everything above the footer: the photo gets whatever space is left (max 270pt).
  const footTop = 150;
  const blurbLines = wrap(k.flyerBlurb || "", F, 11, W - 2 * M).slice(0, 6);
  const feats = (l.features || []).slice(0, 10);
  const featRows = Math.ceil(feats.length / 2);
  const blocks = 40 + 54 + blurbLines.length * 15 + 6 + (feats.length ? 18 + featRows * 14 + 8 : 0) + (d.openHouseLine ? 36 : 0);
  const photo = await S.embed(d.photo);
  if (photo) {
    const ph = Math.min(270, y - footTop - 16 - blocks - 14);
    if (ph >= 90) {
      coverImage(PDFLib, page, photo, M, y - ph, W - 2 * M, ph);
      y -= ph + 14;
    }
  }
  // price + facts
  draw(page, `${T.offered} ${money(l.price)}`, { x: M, y: y - 26, size: 24, font: FB, color: C.accent });
  y -= 40;
  const cells = factCells(l, T);
  const cw = (W - 2 * M) / Math.max(1, cells.length);
  cells.forEach(([lab, val], i) => {
    page.drawRectangle({ x: M + i * cw + 2, y: y - 40, width: cw - 4, height: 40, color: PDFLib.rgb(0.98, 0.96, 0.94), borderColor: C.line, borderWidth: 0.8 });
    draw(page, val, { x: M + i * cw + 10, y: y - 20, size: 14, font: FB, color: C.ink });
    draw(page, lab.toUpperCase(), { x: M + i * cw + 10, y: y - 33, size: 7.5, font: FB, color: C.faint });
  });
  y -= 54;
  // blurb
  for (const ln of blurbLines) { draw(page, ln, { x: M, y: y - 11, size: 11, font: F, color: C.ink }); y -= 15; }
  y -= 6;
  // features (two columns)
  if (feats.length) {
    draw(page, T.features.toUpperCase(), { x: M, y: y - 10, size: 9, font: FB, color: C.brand }); y -= 18;
    const colW = (W - 2 * M) / 2;
    const rows = featRows;
    feats.forEach((f, i) => {
      const col = i < rows ? 0 : 1, row = i < rows ? i : i - rows;
      draw(page, "\u2022 " + wrap(f, F, 9.5, colW - 10)[0], { x: M + col * colW, y: y - 10 - row * 14, size: 9.5, font: F, color: C.ink });
    });
    y -= rows * 14 + 8;
  }
  // open house
  if (d.openHouseLine) {
    page.drawRectangle({ x: M, y: y - 28, width: W - 2 * M, height: 26, color: C.accent });
    draw(page, `${T.openHouse}: ${d.openHouseLine}`, { x: M + 10, y: y - 19, size: 11, font: FB, color: C.white });
    y -= 36;
  }
  // footer: agent + QR
  page.drawLine({ start: { x: M, y: footTop }, end: { x: W - M, y: footTop }, thickness: 1, color: C.line });
  let ay = footTop - 22;
  draw(page, a.name || "", { x: M, y: ay, size: 14, font: FB, color: C.brand }); ay -= 16;
  for (const ln of [a.team, a.phone, a.email].filter(Boolean)) { draw(page, ln, { x: M, y: ay, size: 10, font: F, color: C.ink }); ay -= 13; }
  if (d.qr) { qrModules = drawQr(PDFLib, page, d.qr, W - M - 104, footTop - 116, 104); draw(page, T.scan, { x: W - M - 104, y: footTop - 128, size: 8, font: FB, color: C.faint }); }
  const office = [b.brokerage, b.officeAddress, b.officePhone, b.website, b.license ? "Lic. " + b.license : ""].filter(Boolean).join("  |  ");
  draw(page, office, { x: M, y: 44, size: 8, font: F, color: C.faint });
  draw(page, T.verify, { x: M, y: 32, size: 7, font: F, color: C.faint });
  draw(page, T.eho, { x: M, y: 20, size: 7, font: FB, color: C.faint });
  const bytes = await doc.save();
  return { bytes, texts: S.texts, qrModules, pages: doc.getPageCount(), size: [W, H] };
}

// 6 x 4.25 in postcard: front (photo / headline) and back (details, agent, QR, mailing area).
export async function buildPostcard(PDFLib, d) {
  const S = await setup(PDFLib, d);
  const { doc, F, FB, draw, wrap, C, b, T } = S;
  const l = d.listing, k = d.kit || {}, a = d.agent || {};
  const W = 432, H = 306, M = 18;
  let qrModules = 0;
  // FRONT
  const front = doc.addPage([W, H]);
  const photo = await S.embed(d.photo);
  front.drawRectangle({ x: 0, y: 0, width: W, height: H, color: C.brand });
  if (photo) {
    coverImage(PDFLib, front, photo, 0, 0, W, H);
  }
  front.drawRectangle({ x: 0, y: 0, width: W, height: 92, color: C.brand, opacity: photo ? 0.92 : 1 });
  front.drawRectangle({ x: 0, y: 92, width: W, height: 5, color: C.accent });
  draw(front, k.postcardHeadline || "", { x: M, y: 58, size: 24, font: FB, color: C.white });
  draw(front, [l.address, l.city].filter(Boolean).join(", "), { x: M, y: 38, size: 11, font: F, color: C.white });
  draw(front, money(l.price), { x: M, y: 18, size: 14, font: FB, color: C.white });
  if (b.brokerage) draw(front, b.brokerage.toUpperCase(), { x: W - M - FB.widthOfTextAtSize(S.safe(b.brokerage.toUpperCase()), 8), y: 18, size: 8, font: FB, color: C.white });
  if (d.sample) { front.drawRectangle({ x: M, y: H - 30, width: W - 2 * M, height: 18, color: C.sampleBg }); draw(front, SAMPLE_PDF_LABEL[d.lang === "es" ? "es" : "en"], { x: M + 6, y: H - 24, size: 8.5, font: FB, color: C.sampleInk }); }
  // BACK
  const back = doc.addPage([W, H]);
  const half = W / 2 + 10;
  back.drawRectangle({ x: 0, y: H - 6, width: W, height: 6, color: C.accent });
  let y = H - 26;
  if (d.sample) { draw(back, SAMPLE_PDF_LABEL[d.lang === "es" ? "es" : "en"], { x: M, y, size: 7, font: FB, color: C.sampleInk }); y -= 12; }
  for (const ln of wrap(k.postcardBody || "", F, 9, half - M - 10).slice(0, 8)) { draw(back, ln, { x: M, y, size: 9, font: F, color: C.ink }); y -= 12; }
  y -= 6;
  draw(back, a.name || "", { x: M, y, size: 11, font: FB, color: C.brand }); y -= 12;
  for (const ln of [a.phone, a.email].filter(Boolean)) { draw(back, ln, { x: M, y, size: 8.5, font: F, color: C.ink }); y -= 11; }
  if (d.qr) { qrModules = drawQr(PDFLib, back, d.qr, M, 30, 64); draw(back, T.scan, { x: M + 70, y: 56, size: 7.5, font: FB, color: C.faint }); }
  draw(back, [b.brokerage, b.officePhone, b.license ? "Lic. " + b.license : ""].filter(Boolean).join(" | "), { x: M, y: 18, size: 6.5, font: F, color: C.faint });
  draw(back, T.eho, { x: M, y: 9, size: 6, font: FB, color: C.faint });
  // mailing side
  back.drawLine({ start: { x: half, y: 20 }, end: { x: half, y: H - 20 }, thickness: 0.6, color: C.line });
  back.drawRectangle({ x: W - M - 50, y: H - M - 58, width: 50, height: 50, borderColor: C.faint, borderWidth: 0.6 });
  draw(back, T.postage, { x: W - M - 44, y: H - M - 36, size: 7, font: F, color: C.faint });
  for (let i = 0; i < 4; i++) back.drawLine({ start: { x: half + 16, y: 120 - i * 22 }, end: { x: W - M, y: 120 - i * 22 }, thickness: 0.5, color: C.line });
  const bytes = await doc.save();
  return { bytes, texts: S.texts, qrModules, pages: doc.getPageCount(), size: [W, H] };
}
