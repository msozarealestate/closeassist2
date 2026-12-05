// "Stage empty rooms" rules, checks, and receipts.
//
// Virtual staging here means ONE thing: adding movable furniture and decor to
// a photo of an empty room. It never changes walls, floors, ceilings, windows,
// doors, fixtures, built-ins, views, lighting, or room size, and it never
// hides or removes a defect. Staged pictures are always labeled, and the
// agent's original photo stays available beside them.
import crypto from "crypto";
import { sniffImageType } from "./video-validate.js";
import { ROOM_TYPES, STYLES, STAGED_LABEL, STAGED_LABEL_LONG } from "./video-studio-config.js";

export const STAGING_RULES = [
  "ONLY add movable furniture and decor (sofas, chairs, tables, beds, rugs, lamps, plants, pillows, throws). Do not hang art or mirrors; they touch the walls.",
  "NEVER change, add, remove, move, resize, repaint, or restyle: walls, floors, ceilings, windows, doors, trim, fixtures, built-ins, cabinets, counters, appliances, outlets, vents, stairs, fireplaces, or anything outside the window (the view).",
  "NEVER change the room's size, shape, camera angle, perspective, or lighting. Do not make the space look larger, brighter, newer, or more updated.",
  "NEVER hide, repair, or remove a defect (stains, cracks, damage, wear, clutter that belongs to the property). Furniture must not cover a defect on purpose.",
  "Do not add people, pets, text, logos, or watermarks. Keep the result photo-sized exactly like the input.",
];

export function stagingPrompt({ room = "living", style = "neutral" } = {}) {
  const r = ROOM_TYPES[room] ? ROOM_TYPES[room].en : ROOM_TYPES.living.en;
  const s = STYLES[style] ? STYLES[style].en : STYLES.neutral.en;
  return [
    "VIRTUAL STAGING RULES (always follow; they override anything else):",
    ...STAGING_RULES.map((x, i) => `${i + 1}. ${x}`),
    `Room: ${r}. Furniture style: ${s}, simple, scaled realistically to the room.`,
  ].join("\n");
}

export const isRoom = (v) => Object.prototype.hasOwnProperty.call(ROOM_TYPES, v);
export const isStyle = (v) => Object.prototype.hasOwnProperty.call(STYLES, v);

export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ---- Pixel size without a decoder (JPEG, PNG, WebP) ----------------------
export function imageSize(buf) {
  try {
    const mime = sniffImageType(buf);
    if (mime === "image/png") return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (mime === "image/jpeg") {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
      return null;
    }
    if (mime === "image/webp") {
      const kind = buf.toString("ascii", 12, 16);
      if (kind === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
      if (kind === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (kind === "VP8L") { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
    }
  } catch { /* fall through */ }
  return null;
}

// A staged result must be a real image the same pixel size as the original
// (room size/shape/crop unchanged). It cannot prove no wall moved, which is why
// the agent still reviews it; this is the cheap automatic guard.
// mode "exact" (default; the free stub, which returns the photo itself): same pixel size.
// mode "aspect" (the real image model): it can only return fixed sizes per aspect ratio
// (3:2 at 2K is 2528x1696), so the check is the SAME SHAPE within 3%: nothing cropped,
// padded, or stretched. The adapter already refused photos whose shape it cannot keep.
export const ASPECT_TOLERANCE = 0.03;
export function verifyStagedResult(originalBytes, stagedBytes, { mode = "exact" } = {}) {
  const mime = sniffImageType(stagedBytes);
  if (!mime) return { ok: false, code: "staged_not_image", message: "The staging result was not a JPEG, PNG, or WebP image." };
  const a = imageSize(originalBytes), b = imageSize(stagedBytes);
  if (mode === "aspect") {
    if (!a || !b) return { ok: false, code: "staged_size_unknown", message: "Could not read the staged picture's size to check it kept the photo's shape, so it was discarded." };
    const off = Math.abs((b.w / b.h) / (a.w / a.h) - 1);
    if (off > ASPECT_TOLERANCE) {
      return { ok: false, code: "staged_size_changed", message: `The staged picture is ${b.w}×${b.h} but the photo is ${a.w}×${a.h}. Staging must not crop or reshape the picture, so it was discarded.` };
    }
    return { ok: true, mime, ...(a.w !== b.w || a.h !== b.h ? { resized: { from: a, to: b } } : {}) };
  }
  if (a && b && (a.w !== b.w || a.h !== b.h)) {
    return { ok: false, code: "staged_size_changed", message: `The staged picture is ${b.w}×${b.h} but the photo is ${a.w}×${a.h}. Staging must not change the picture size or crop, so it was discarded.` };
  }
  return { ok: true, mime };
}

// ---- Receipts -------------------------------------------------------------
// The staging endpoint signs {account, original sha, staged sha}. /api/video
// asks for a receipt for each photo the agent marks staged, and records them
// in the export metadata. Without a receipt a photo is not described as staged
// by us, and a forged receipt fails the signature.
const b64u = (s) => Buffer.from(s).toString("base64url");
export function signReceipt(secret, data) {
  const payload = b64u(JSON.stringify(data));
  return payload + "." + crypto.createHmac("sha256", secret).update(payload).digest("hex");
}
export function verifyReceipt(secret, token) {
  if (!secret || typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  const a = Buffer.from(sig || ""), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return null; }
}

export function stagedLabelFor(lang) { return { short: STAGED_LABEL[lang === "es" ? "es" : "en"], long: STAGED_LABEL_LONG[lang === "es" ? "es" : "en"] }; }
