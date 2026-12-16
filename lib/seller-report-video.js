// Phase 2 stub: narrated screen-style video of an approved Weekly Seller
// Report. planReportVideo() only PLANS — it turns an approved report into an
// ordered list of slides plus a narration script built from the same fixed
// EN/ES templates as the report itself. It calls no TTS, Sandbox, or video
// provider, spends nothing, and touches none of the listing-video files.
//
// Phase 2 wiring (not built; needs Miguel's go-ahead): render each slide as
// a scrolling report page (the Ken Burns renderer in lib/slide-tour.js is
// the closest existing piece), synthesize the narration with the TTS
// providers in lib/video-studio-providers.js using a script shaped like
// lib/video-script.js, lay the narration track under the video with
// lib/video-compose.js, charge credits like Listing Video, and only ever
// start from an approved report after Miguel clicks "Make video".
import { LABELS, SOURCE_LINE, money, pricingSentences, areaSentence, esc } from "./seller-report-render.js";

export class SellerReportVideoError extends Error {
  constructor(message, code = "video_plan") {
    super(message);
    this.code = code;
    this.status = 409;
  }
}

const where = (c) => [c && c.address, c && c.city, c && c.zip].filter(Boolean).join(", ");

// Approved (or already sent) report -> { status: "planned", phase: 2,
// slides: [{ id, title, lines, narration }], narrationScript,
// estimatedSeconds }. Pure: no I/O, no provider calls.
export function planReportVideo(report, { lang = (report && report.lang) || "en" } = {}) {
  if (!report || (report.status !== "approved" && report.status !== "sent")) {
    throw new SellerReportVideoError("Approve the report before planning a video. Videos are only ever made from approved reports.", "not_approved");
  }
  const L = LABELS[lang] || LABELS.en;
  const c = report.competition || {};
  const slides = [];
  const add = (id, title, lines, narration) => {
    const cleanLines = lines.filter(Boolean);
    slides.push({ id, title, lines: cleanLines, narration: narration || cleanLines.join(" ") });
  };

  add("title", L.title, [
    where(report.subject),
    L.weekOf(report.week),
    report.intro || L.introDefault,
    areaSentence(report, lang),
  ], `${L.hello(report.sellerName)} ${report.intro || L.introDefault}`);

  const compLines = [];
  if (c.firstReport) {
    compLines.push(L.s1FirstNote);
    for (const item of c.currentActives || []) compLines.push(`${where(item)} — ${money(item.listPrice)}`);
    if (!(c.currentActives || []).length) compLines.push(L.noneCurrent);
  } else {
    for (const item of c.newActives || []) compLines.push(`${L.newActives}: ${where(item)} — ${money(item.listPrice)}`);
    for (const item of c.priceChanges || []) compLines.push(`${L.priceChanges}: ${where(item)} — ${L.wasNow(money(item.fromPrice), money(item.toPrice))}`);
    for (const item of c.newlyPending || []) compLines.push(`${L.newlyPending}: ${where(item)} — ${money(item.listPrice)}`);
    if (!compLines.length) compLines.push(L.noneNew, L.nonePrice, L.nonePending);
  }
  add("competition", c.firstReport ? L.s1First : L.s1, compLines);

  const saleLines = (report.sales || []).map((s) =>
    `${where(s)} — ${money(s.closePrice)}${s.closeDate ? `, ${L.closed} ${s.closeDate}` : ""}${s.dom !== null && s.dom !== undefined ? `, ${L.dom(s.dom)}` : ""}`);
  add("sales", L.s2, saleLines.length ? saleLines : [L.noneSales]);

  const concessionLines = (report.sales || []).map((s) =>
    s.concession ? L.concessionsTyped(where(s), s.concession) : `${where(s)}: ${L.concessionsNone}`);
  add("concessions", L.s3, [L.concessionsNote, ...(concessionLines.length ? concessionLines : [L.concessionsNone])]);

  // Miguel's fix notes are his words; the narration reads them as typed.
  add("notes", L.s4, [report.notes || L.notesEmpty]);

  add("pricing", L.s5, [L.pricingQuestion, ...pricingSentences(report, lang)]);

  add("closing", L.title, [SOURCE_LINE], SOURCE_LINE);

  const narrationScript = slides.map((s) => s.narration).join("\n\n");
  const words = narrationScript.split(/\s+/).filter(Boolean).length;
  return {
    status: "planned",
    phase: 2,
    listingId: report.listingId,
    week: report.week,
    lang,
    slides,
    narrationScript,
    // Rough planning estimate only (~150 words/minute); nothing is rendered.
    estimatedSeconds: Math.max(10, Math.round((words / 150) * 60)),
    providerCalls: 0,
  };
}

// Re-exported so a future renderer escapes slide text the same way the
// report templates do.
export { esc as escapeSlideText };
