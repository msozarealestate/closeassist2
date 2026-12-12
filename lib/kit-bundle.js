// One-Click Listing Kit bundle helpers (pure; no network, no storage).
// The bundle is the public share presentation that puts the AI Listing
// Video next to the ORIGINAL listing photos, with the AI-media disclosure
// impossible to miss. Copy itself comes from lib/launch-kit.js and is never
// altered here — the disclosure travels as its own separate line.
import { checkField, templateKit } from "./launch-kit.js";
import { sniffImageType } from "./video-validate.js";

export const KIT_KIND = "kit-bundle";
export const MAX_ORIGINALS = 10;
export const MAX_VIDEO_PHOTOS = 6;
export const DEFAULT_BUNDLE_DAYS = 30;
export const MAX_BUNDLE_DAYS = 90;
// One original per request (Vercel's ~4.5 MB body limit): the page resizes
// to a 2048 px long edge first, so 3 MB of image bytes is generous.
export const MAX_ORIGINAL_BYTES = 3 * 1024 * 1024;

export const DISCLOSURE = {
  en: {
    banner: "This video was generated with AI from the listing photos and may not exactly match the property. See the original photos below.",
    short: "AI-generated video.",
    social: (link) => `AI-generated video. Original photos: ${link}`,
    mls: (link) => `AI disclosure: the listing video was generated with AI from the original listing photos and may not exactly match the property. Original photos: ${link}`,
    comingSoon: "Video coming soon — the original photos are below.",
  },
  es: {
    banner: "Este video fue generado con IA a partir de las fotos del listado y puede no coincidir exactamente con la propiedad. Mira las fotos originales abajo.",
    short: "Video generado con IA.",
    social: (link) => `Video generado con IA. Fotos originales: ${link}`,
    mls: (link) => `Divulgación de IA: el video del listado fue generado con IA a partir de las fotos originales y puede no coincidir exactamente con la propiedad. Fotos originales: ${link}`,
    comingSoon: "Video próximamente — las fotos originales están abajo.",
  },
};
export const disclosureFor = (lang) => DISCLOSURE[lang === "es" ? "es" : "en"];

// Disclosure lines for social posts and MLS remarks, run through the same
// fair-housing + no-invented-facts checker as every other kit field. The
// MLS description itself is NOT touched; the agent pastes this line into
// remarks separately if their MLS wants it there.
export function disclosureLines(lang, link, listing) {
  const d = disclosureFor(lang);
  const social = d.social(link);
  const mls = d.mls(link);
  return {
    banner: d.banner,
    short: d.short,
    social,
    mls,
    flags: {
      social: listing ? checkField("facebook", social, listing) : [],
      mls: listing ? checkField("facebook", mls, listing) : [],
    },
  };
}

export class KitBundleError extends Error {
  constructor(message, code = "bad_bundle") { super(message); this.code = code; this.status = 400; }
}

const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

// Validate one uploaded original (data URL or bare base64). Magic bytes
// decide the type, never the client's declared type.
export function validateOriginalPhoto(data) {
  let b64 = typeof data === "string" ? data : (data && typeof data === "object" ? data.data : "");
  if (typeof b64 !== "string" || !b64) throw new KitBundleError("Photo is empty.", "bad_photo");
  const comma = b64.indexOf(",");
  if (b64.startsWith("data:") && comma > 0) b64 = b64.slice(comma + 1);
  if (b64.length > Math.ceil(MAX_ORIGINAL_BYTES * 4 / 3) + 8) {
    throw new KitBundleError("Photo is too large. It is resized in the browser first — try again.", "photo_too_large");
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new KitBundleError("Photo is not valid image data.", "bad_photo");
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length) throw new KitBundleError("Photo is empty.", "bad_photo");
  if (bytes.length > MAX_ORIGINAL_BYTES) throw new KitBundleError("Photo is too large. It is resized in the browser first — try again.", "photo_too_large");
  const mime = sniffImageType(bytes);
  if (!mime || !EXT[mime]) throw new KitBundleError("Photo must be a JPEG, PNG, or WebP image.", "bad_photo_type");
  return { bytes, mime, ext: EXT[mime] };
}

// Originals on a published bundle must be files WE stored (Vercel Blob
// public URLs from store_originals), never arbitrary client-supplied URLs —
// the whole point is that these are the agent's real listing photos.
export function isStoredOriginalUrl(u) {
  if (typeof u !== "string" || u.length > 600) return false;
  let url;
  try { url = new URL(u); } catch { return false; }
  return url.protocol === "https:" && url.hostname.endsWith(".public.blob.vercel-storage.com");
}

export function validateOriginals(list) {
  if (!Array.isArray(list) || !list.length) {
    throw new KitBundleError("Add at least one original photo before publishing.", "no_originals");
  }
  if (list.length > MAX_ORIGINALS) {
    throw new KitBundleError(`Use at most ${MAX_ORIGINALS} original photos.`, "too_many_originals");
  }
  const seen = new Set();
  const out = [];
  for (const u of list) {
    if (!isStoredOriginalUrl(u)) throw new KitBundleError("Original photos must be uploaded through the kit first.", "bad_original_url");
    if (!seen.has(u)) { seen.add(u); out.push(u); }
  }
  return out;
}

export function clampBundleDays(days) {
  const d = Math.floor(Number(days));
  if (!Number.isFinite(d) || d < 1) return DEFAULT_BUNDLE_DAYS;
  return Math.min(MAX_BUNDLE_DAYS, d);
}

const str = (v, n) => String(v ?? "").trim().slice(0, n);
export const KIT_FIELDS = ["mls", "instagram", "facebook", "linkedin", "emailSubject", "emailBody"];
export function cleanKit(k = {}) {
  const out = {};
  for (const f of KIT_FIELDS) out[f] = str(k && k[f], 4000);
  return out;
}
export function cleanAgent(a = {}) {
  return { name: str(a.name, 80), phone: str(a.phone, 40), email: str(a.email, 120), brokerage: str(a.brokerage, 120), team: str(a.team, 80) };
}

// Build the share presentation. videoUrl/videoStatus/videoHeld are decided
// by the API from the caller's own job record — never from client input.
export function buildBundlePresentation({ listing, kit = {}, lang = "en", agent = {}, branding = null, originals, videoUrl = "", videoStatus = "", videoHeld = false, nowMs = Date.now() }) {
  const lg = lang === "es" ? "es" : "en";
  const d = disclosureFor(lg);
  const clean = cleanKit(kit);
  return {
    kind: KIT_KIND,
    v: 1,
    lang: lg,
    created: new Date(nowMs).toISOString(),
    sample: listing.source === "sample",
    title: listing.address,
    listing: {
      address: listing.address, city: listing.city, state: listing.state, zip: listing.zip,
      price: listing.price, beds: listing.beds, baths: listing.baths, sqft: listing.sqft,
      lotSqft: listing.lotSqft, yearBuilt: listing.yearBuilt, garage: listing.garage,
      propertyType: listing.propertyType, features: (listing.features || []).slice(0, 12),
      openHouse: listing.openHouse || null,
    },
    // The checked MLS description, exactly as the kit produced it.
    description: clean.mls || templateKit(listing, lg, agent).mls,
    originals: validateOriginals(originals),
    video_url: videoUrl || "",
    video_status: videoStatus || (videoUrl ? "succeeded" : ""),
    video_held: !!videoHeld,
    disclosure: d.banner,
    disclosures: [d.banner],
    branding: branding || null,
    agent: cleanAgent(agent),
  };
}
