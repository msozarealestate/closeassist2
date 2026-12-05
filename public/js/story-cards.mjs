// 9:16 branded story cards ("Just Listed", "Open House", "Price Improved",
// "Sold") and the video end slate. Drawn with canvas in the browser (the page
// exports them as PNG); the drawing code only needs a 2D context, so Node tests
// run it against a recording fake.
// Every word on a card comes from the listing facts the agent entered plus the
// card title, so the cards pass the same fair-housing and no-invented-facts
// checkers as the captions (tested).
export const CARD_W = 1080, CARD_H = 1920;
export const CARD_TYPES = ["just_listed", "open_house", "price_improved", "sold"];
export const TITLES = {
  just_listed: { en: "Just Listed", es: "Recién listada" },
  open_house: { en: "Open House", es: "Casa abierta" },
  price_improved: { en: "Price Improved", es: "Precio mejorado" },
  sold: { en: "Sold", es: "Vendida" },
};
export const SAMPLE_TAG = { en: "SAMPLE – not a real property", es: "MUESTRA – no es una propiedad real" };

const money = (v) => "$" + Math.round(v).toLocaleString("en-US");
const clean = (s) => String(s || "").replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
function fmtDate(iso, lang) {
  if (!iso) return "";
  return new Date(iso + "T12:00:00Z").toLocaleDateString(lang === "es" ? "es-US" : "en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
}
function fmtTime(hhmm, lang) {
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number), es = lang === "es";
  return `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""} ${h < 12 ? (es ? "a. m." : "AM") : (es ? "p. m." : "PM")}`;
}

// -> { title, lines: string[], needs?: "openHouse" }   (lines only use listing facts)
export function cardText(type, l, lang = "en") {
  lang = lang === "es" ? "es" : "en";
  const es = lang === "es", title = (TITLES[type] || TITLES.just_listed)[lang];
  const place = [l.city, l.state].filter(Boolean).join(", ");
  const facts = [l.beds ? (es ? `${l.beds} recámaras` : `${l.beds} bedrooms`) : "", l.baths ? (es ? `${l.baths} baños` : `${l.baths} baths`) : "", l.sqft ? (es ? `${Number(l.sqft).toLocaleString("en-US")} pies cuadrados` : `${Number(l.sqft).toLocaleString("en-US")} sq ft`) : ""].filter(Boolean).join(" · ");
  const addr = clean(l.address);
  if (type === "open_house") {
    const oh = l.openHouse;
    if (!oh || !oh.date) return { title, lines: [addr, place, facts].filter(Boolean), needs: "openHouse" };
    const when = fmtDate(oh.date, lang), time = [fmtTime(oh.start, lang), fmtTime(oh.end, lang)].filter(Boolean).join(" – ");
    return { title, lines: [when, time, addr, place].filter(Boolean) };
  }
  if (type === "price_improved") return { title, lines: [addr, place, es ? `Nuevo precio ${money(l.price)}` : `New price ${money(l.price)}`, facts].filter(Boolean) };
  if (type === "sold") return { title, lines: [addr, place].filter(Boolean) };
  return { title, lines: [addr, place, es ? `Ofrecida en ${money(l.price)}` : `Offered at ${money(l.price)}`, facts].filter(Boolean) };
}

const FONT = '"DM Sans", system-ui, -apple-system, "Segoe UI", sans-serif';
const font = (w, px) => `${w} ${px}px ${FONT}`;

function wrap(ctx, text, maxW, maxLines = 2) {
  const words = String(text).split(/\s+/), lines = []; let cur = "";
  for (const w of words) {
    const t = cur ? cur + " " + w : w;
    if (ctx.measureText(t).width <= maxW || !cur) cur = t; else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) { const keep = lines.slice(0, maxLines); keep[maxLines - 1] = keep[maxLines - 1].replace(/\s*\S*$/, "…"); return keep; }
  return lines;
}
function cover(ctx, img, w, h) {
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  const s = Math.max(w / iw, h / ih), dw = iw * s, dh = ih * s;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
}
function fit(ctx, img, x, y, maxW, maxH) {
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height, s = Math.min(maxW / iw, maxH / ih);
  ctx.drawImage(img, x, y, iw * s, ih * s);
}
function circleImage(ctx, img, cx, cy, r) {
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.closePath(); ctx.clip();
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height, s = Math.max((2 * r) / iw, (2 * r) / ih);
  ctx.drawImage(img, cx - (iw * s) / 2, cy - (ih * s) / 2, iw * s, ih * s); ctx.restore();
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

// Contact block shared by cards and the end slate.
function drawContact(ctx, { x, y, w, h, branding, images, dark = false }) {
  const b = branding || {}, ink = dark ? "#ffffff" : "#2b2622", soft = dark ? "rgba(255,255,255,.82)" : "#6b5f52";
  const pad = 40, r = Math.min(110, h / 2 - pad / 2);
  let tx = x + pad;
  if (images && images.headshot) { circleImage(ctx, images.headshot, x + pad + r, y + h / 2, r); tx = x + pad + 2 * r + 36; }
  const logoW = images && images.logo ? 260 : 0, maxText = x + w - pad - logoW - tx - (logoW ? 24 : 0);
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  const rows = [[b.name, 700, 46, ink], [b.brokerage, 500, 34, soft], [b.phone, 700, 40, ink], [b.website ? String(b.website).replace(/^https?:\/\//, "").replace(/\/$/, "") : "", 500, 32, soft]].filter((r_) => r_[0]);
  const lineH = 52, top = y + h / 2 - (rows.length * lineH) / 2 + 38;
  rows.forEach((row, i) => { ctx.font = font(row[1], row[2]); ctx.fillStyle = row[3]; ctx.fillText(wrap(ctx, row[0], maxText, 1)[0], tx, top + i * lineH); });
  if (images && images.logo) fit(ctx, images.logo, x + w - pad - logoW, y + h / 2 - 70, logoW, 140);
}

// ctx: CanvasRenderingContext2D. spec: { type, lang, listing, branding, photo?, stagedLabel?, images:{headshot?,logo?}, w?, h? }
export function drawStoryCard(ctx, spec) {
  const w = spec.w || CARD_W, h = spec.h || CARD_H, lang = spec.lang === "es" ? "es" : "en";
  const colors = (spec.branding && spec.branding.colors) || { primary: "#1f3a5f", accent: "#e0703c" };
  const t = cardText(spec.type, spec.listing, lang);
  ctx.save();
  ctx.fillStyle = colors.primary; ctx.fillRect(0, 0, w, h);
  if (spec.photo) cover(ctx, spec.photo, w, h);
  // legibility: soft dark gradient behind the text areas
  let gr = ctx.createLinearGradient(0, h * 0.28, 0, h * 0.86); gr.addColorStop(0, "rgba(0,0,0,0)"); gr.addColorStop(1, "rgba(0,0,0,0.78)");
  ctx.fillStyle = gr; ctx.fillRect(0, h * 0.28, w, h * 0.58);
  // title band
  ctx.fillStyle = colors.accent; ctx.fillRect(0, 210, w, 200);
  ctx.fillStyle = "#ffffff"; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.font = font(800, t.title.length > 12 ? 110 : 132);
  ctx.fillText(t.title.toUpperCase(), 72, 350, w - 144);
  // lines
  let y = 1010;
  t.lines.forEach((line, i) => {
    const big = (spec.type === "open_house" && i < 2) || (i === 0 && spec.type !== "open_house");
    ctx.font = font(big ? 800 : 600, big ? 76 : 50); ctx.fillStyle = "#ffffff";
    const wrapped = wrap(ctx, line, w - 144, big ? 2 : 1);
    for (const piece of wrapped) { ctx.fillText(piece, 72, y); y += big ? 88 : 66; }
    y += 8;
  });
  if (t.needs) { ctx.font = font(600, 44); ctx.fillStyle = colors.accent; ctx.fillText(lang === "es" ? "Agrega fecha y hora de casa abierta" : "Add the open house date and time", 72, y + 20); }
  // footer card
  ctx.fillStyle = "rgba(255,255,255,0.96)"; roundRect(ctx, 48, 1500, w - 96, 340, 36); ctx.fill();
  drawContact(ctx, { x: 48, y: 1500, w: w - 96, h: 340, branding: spec.branding, images: spec.images });
  // A card whose background photo is virtually staged always carries the label.
  if (spec.stagedLabel) {
    ctx.font = font(700, 34); const tw = ctx.measureText(spec.stagedLabel).width;
    ctx.fillStyle = "rgba(14,124,102,0.95)"; roundRect(ctx, 72, 1420, tw + 44, 62, 14); ctx.fill();
    ctx.fillStyle = "#ffffff"; ctx.fillText(spec.stagedLabel, 94, 1463);
  }
  if (spec.listing && spec.listing.source === "sample") { ctx.font = font(700, 30); ctx.fillStyle = "#ffffff"; ctx.fillText(SAMPLE_TAG[lang], 72, 120); }
  ctx.restore();
  return t;
}

// End slate appended after the video: brand colors, headshot, logo, contact, address.
export function drawEndSlate(ctx, spec) {
  const w = spec.w || 1920, h = spec.h || 1080, lang = spec.lang === "es" ? "es" : "en", l = spec.listing || {};
  const colors = (spec.branding && spec.branding.colors) || { primary: "#1f3a5f", accent: "#e0703c" };
  ctx.save();
  ctx.fillStyle = colors.primary; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = colors.accent; ctx.fillRect(0, h * 0.5 - 6, w * 0.12, 12);
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.fillStyle = "#ffffff"; ctx.font = font(800, Math.round(h * 0.07));
  const addr = [clean(l.address), [l.city, l.state].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
  if (addr) ctx.fillText(wrap(ctx, addr, w * 0.8, 1)[0], w * 0.07, h * 0.28);
  drawContact(ctx, { x: w * 0.05, y: h * 0.4, w: w * 0.9, h: h * 0.4, branding: spec.branding, images: spec.images, dark: true });
  if (l.source === "sample") { ctx.font = font(700, Math.round(h * 0.03)); ctx.fillStyle = "#ffffff"; ctx.fillText(SAMPLE_TAG[lang], w * 0.07, h * 0.92); }
  ctx.restore();
}

// Browser helper: new canvas -> draw -> PNG Blob.
export function renderCardPng(spec, makeCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h })) {
  const c = makeCanvas(spec.w || CARD_W, spec.h || CARD_H);
  drawStoryCard(c.getContext("2d"), spec);
  return new Promise((resolve) => c.toBlob((b) => resolve(b), "image/png"));
}
export function renderSlatePng(spec, makeCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h })) {
  const c = makeCanvas(spec.w || 1920, spec.h || 1080);
  drawEndSlate(c.getContext("2d"), spec);
  return new Promise((resolve) => c.toBlob((b) => resolve(b), "image/png"));
}
