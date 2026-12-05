// Per-agent branding profile for Listing Video: headshot, brokerage logo,
// colors, and contact, saved once and applied to the story cards, the video end
// slate, and the client share page. Stored per account in Redis.
import { sniffImageType } from "./video-validate.js";

export const DEFAULT_COLORS = { primary: "#1f3a5f", accent: "#e0703c" };
export const MAX_BRAND_IMAGE_BYTES = 120 * 1024;
const brandKey = (account) => `vbrand:${account}`;

const str = (v, n) => String(v ?? "").trim().slice(0, n);
export class BrandError extends Error { constructor(message, code = "bad_branding") { super(message); this.code = code; this.status = 400; } }

function image(v, label) {
  if (v === undefined || v === null || v === "") return "";
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(v));
  if (!m) throw new BrandError(`The ${label} must be a PNG, JPEG, or WebP image.`, "bad_brand_image");
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length > MAX_BRAND_IMAGE_BYTES) throw new BrandError(`The ${label} is over ${MAX_BRAND_IMAGE_BYTES / 1024} KB. Use a smaller copy.`, "brand_image_too_large");
  if (sniffImageType(bytes) !== m[1]) throw new BrandError(`The ${label} isn't a real ${m[1].slice(6).toUpperCase()} image.`, "bad_brand_image");
  return String(v);
}
function color(v, dflt) { const s = String(v || "").trim(); return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : dflt; }
function website(v) {
  const s = String(v || "").trim(); if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:\/\//i.test(s)) throw new BrandError("The website must be a normal web address.", "bad_website");
  const u = /^https?:\/\//i.test(s) ? s : "https://" + s;
  if (!/^https:\/\/[^\s"'<>]{3,200}$/.test(u)) throw new BrandError("The website must be a normal web address.", "bad_website");
  return u;
}

export function normalizeBranding(b = {}) {
  const email = str(b.email, 120);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BrandError("That email address doesn't look right.", "bad_email");
  return {
    name: str(b.name, 80), brokerage: str(b.brokerage, 120), phone: str(b.phone, 40), email, website: website(b.website),
    colors: { primary: color(b.colors && b.colors.primary, DEFAULT_COLORS.primary), accent: color(b.colors && b.colors.accent, DEFAULT_COLORS.accent) },
    headshot: image(b.headshot, "headshot"), logo: image(b.logo, "logo"),
  };
}
export async function getBranding(redis, account) {
  const raw = await redis.get(brandKey(account));
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
}
export async function setBranding(redis, account, branding) {
  await redis.set(brandKey(account), JSON.stringify(branding));
  return branding;
}
// Everything the agent saved on their profile is meant to be shown on cards and the client page.
export const publicBranding = (b) => (b ? { name: b.name, brokerage: b.brokerage, phone: b.phone, email: b.email, website: b.website, colors: b.colors, headshot: b.headshot, logo: b.logo } : null);
