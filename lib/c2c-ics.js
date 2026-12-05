// RFC 5545 calendar export for a deal's deadlines (all-day events).
// Lines are CRLF-terminated, text is escaped, long lines are folded at 75 octets.

export function icsEscape(s) {
  return String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

export function foldLine(line) {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const out = [];
  let cur = "", curLen = 0, limit = 75;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    if (curLen + n > limit) { out.push(cur); cur = ""; curLen = 0; limit = 74; }
    cur += ch; curLen += n;
  }
  if (cur) out.push(cur);
  return out.join("\r\n ");
}

const ymd = (iso) => iso.replace(/-/g, "");
const nextDay = (iso) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// deals: [{ deal, timeline }]
export function buildIcs(deals, { nowMs = Date.now(), lang = "en", calName } = {}) {
  const L = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//CloseAssist//Contract-to-Close//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsEscape(calName || (lang === "es" ? "Plazos de cierre" : "Contract-to-close deadlines"))}`,
  ];
  const note = lang === "es" ? "Fecha de ejemplo calculada; el contrato firmado rige. No es asesoría legal." : "Calculated date — the signed contract governs. Not legal advice.";
  for (const { deal, timeline } of deals) {
    const where = [deal.property.address, deal.property.city].filter(Boolean).join(", ");
    for (const m of timeline) {
      if (!m.date) continue;
      const label = m.done && m.doneLabel ? `✓ ${m.doneLabel[lang] || m.doneLabel.en}` : (m.label[lang] || m.label.en);
      const sample = deal.sample ? (lang === "es" ? "[MUESTRA] " : "[SAMPLE] ") : "";
      L.push(
        "BEGIN:VEVENT",
        `UID:${deal.id}-${m.key}@closeassist`,
        `DTSTAMP:${stamp(nowMs)}`,
        `DTSTART;VALUE=DATE:${ymd(m.date)}`,
        `DTEND;VALUE=DATE:${ymd(nextDay(m.date))}`,
        `SUMMARY:${icsEscape(`${sample}${label} — ${deal.property.address}`)}`,
        `LOCATION:${icsEscape(where)}`,
        `DESCRIPTION:${icsEscape(`${m.rule[lang] || m.rule.en}\n${note}`)}`,
        "TRANSP:TRANSPARENT",
        "END:VEVENT",
      );
    }
  }
  L.push("END:VCALENDAR");
  return L.map(foldLine).join("\r\n") + "\r\n";
}
