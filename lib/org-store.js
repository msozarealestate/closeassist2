// Brokerage-level branding and data model (brokerage -> offices -> agents).
// Phase 1 keeps ONE brokerage per deployment ("default"), editable by the
// owner. Agents inherit it; their own Brand profile (name, phone, email,
// team) overrides the person fields, and colors only when the brokerage
// allows agent colors. This is the seam for multi-brokerage later.

export const DEFAULT_ORG_ID = "default";
const orgKey = (id) => `org:brokerage:${id}`;
const HEX = /^#[0-9a-fA-F]{6}$/;
const MAX_LOGO_CHARS = 150 * 1024; // data: URL, ~110 KB image

export const DEFAULT_BRANDING = {
  name: "",
  tagline: "",
  logo: "",               // data:image/png|jpeg|svg+xml;base64,...
  primary: "#2b2622",
  accent: "#e0703c",
  phone: "",
  website: "",
  address: "",
  license: "",
  allowAgentColors: true,
  offices: [],            // [{ id, name, address, phone }]
};

export class OrgError extends Error {
  constructor(message, code = "bad_org") { super(message); this.code = code; this.status = 400; }
}

const str = (v, n) => String(v ?? "").trim().slice(0, n);

export function sanitizeBranding(input = {}) {
  const b = { ...DEFAULT_BRANDING };
  b.name = str(input.name, 120);
  b.tagline = str(input.tagline, 160);
  b.phone = str(input.phone, 40);
  b.website = str(input.website, 200);
  b.address = str(input.address, 200);
  b.license = str(input.license, 80);
  b.allowAgentColors = input.allowAgentColors !== false;
  for (const k of ["primary", "accent"]) {
    if (input[k] !== undefined && input[k] !== "") {
      if (!HEX.test(String(input[k]))) throw new OrgError(`${k} must be a hex color like #1a2b3c.`, "bad_color");
      b[k] = String(input[k]).toLowerCase();
    }
  }
  if (input.logo) {
    const logo = String(input.logo);
    if (!/^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(logo)) throw new OrgError("Logo must be a PNG, JPEG, WebP, or SVG image.", "bad_logo");
    if (logo.length > MAX_LOGO_CHARS) throw new OrgError("Logo is too large; use one under about 100 KB.", "logo_too_large");
    b.logo = logo;
  }
  b.offices = (Array.isArray(input.offices) ? input.offices : []).slice(0, 50).map((o, i) => ({
    id: str(o.id, 40) || `office-${i + 1}`, name: str(o.name, 120), address: str(o.address, 200), phone: str(o.phone, 40),
  }));
  return b;
}

export async function getBranding(redis, id = DEFAULT_ORG_ID) {
  const raw = await redis.get(orgKey(id));
  if (!raw) return { ...DEFAULT_BRANDING };
  try { return { ...DEFAULT_BRANDING, ...(typeof raw === "string" ? JSON.parse(raw) : raw) }; } catch { return { ...DEFAULT_BRANDING }; }
}

export async function setBranding(redis, input, id = DEFAULT_ORG_ID) {
  const b = sanitizeBranding(input);
  b.updatedAt = Date.now();
  await redis.set(orgKey(id), JSON.stringify(b));
  return b;
}

// Brokerage branding + agent overrides -> what a presentation renders.
export function effectiveBranding(org = DEFAULT_BRANDING, agent = {}) {
  const a = agent || {};
  const out = {
    brokerage: str(a.brokerage, 120) || org.name || "",
    tagline: org.tagline || "",
    logo: org.logo || "",
    primary: org.primary || DEFAULT_BRANDING.primary,
    accent: org.accent || DEFAULT_BRANDING.accent,
    officePhone: org.phone || "",
    website: org.website || "",
    officeAddress: org.address || "",
    license: org.license || "",
    agentName: str(a.name, 80),
    agentTeam: str(a.team, 80),
    agentPhone: str(a.phone, 40),
    agentEmail: str(a.email, 120),
    agentArea: str(a.area, 120),
  };
  // Org name wins when set (brokerage owns the brand); agent's free-text brokerage only fills a blank.
  if (org.name) out.brokerage = org.name;
  if (org.allowAgentColors !== false && a.color && HEX.test(a.color)) out.accent = a.color.toLowerCase();
  return out;
}

