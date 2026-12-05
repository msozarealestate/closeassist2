// POST /api/launch-kit { action, ... }
//   sample    -> SAMPLE LISTING – not a real property (any signed-in session)
//   template  -> kit built only from the listing data, no AI (any signed-in session)
//   check     -> fair-housing + no-invented-facts flags for edited copy (any signed-in session)
//   generate  -> AI kit, checked field by field, template fallback (owner / active agent;
//                per-agent daily cap LAUNCH_KIT_DAILY_CAP, owner uncapped)
//   publish   -> single-property page as a signed, expiring read-only link (owner / active agent)
// MRED lookup by MLS # reuses POST /api/cma { action:"lookup" }.
import { normalizeListing, ListingError } from "../lib/listing-facts.js";
import { templateKit, checkKit, checkField, writeKit, FIELDS, SAMPLE_LISTING, SAMPLE_LABEL } from "../lib/launch-kit.js";
import { createShare, MAX_SHARE_BYTES } from "../lib/share-store.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, chicagoDay } from "../lib/present-http.js";
import { defaultDeps } from "../lib/launch-http.js";

export const config = { maxDuration: 60 };

const str = (v, n) => String(v ?? "").trim().slice(0, n);
const langsOf = (v) => (v === "both" ? ["en", "es"] : [v === "es" ? "es" : "en"]);
function cleanAgent(a = {}) {
  return { name: str(a.name, 80), phone: str(a.phone, 40), email: str(a.email, 120), brokerage: str(a.brokerage, 120), team: str(a.team, 80) };
}
function cleanKit(k = {}) {
  const out = {};
  for (const f of FIELDS) out[f] = str(k[f], 4000);
  return out;
}

export function createLaunchKitHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const action = String(body.action || "");
    const account = await gate(req, res, deps, ["generate", "publish"].includes(action) ? "member" : "any");
    if (!account) return;

    try {
      if (action === "sample") return res.status(200).json({ listing: SAMPLE_LISTING, label: SAMPLE_LABEL });

      const listing = normalizeListing(body.listing || {});
      const agent = cleanAgent(body.agent);

      if (action === "template") {
        const kits = {};
        for (const lang of langsOf(body.lang)) { const kit = templateKit(listing, lang, agent); kits[lang] = { kit, flags: checkKit(kit, listing), source: "template", fields: Object.fromEntries(FIELDS.map((f) => [f, "template"])) }; }
        return res.status(200).json({ kits });
      }

      if (action === "check") {
        if (body.field) {
          if (!FIELDS.includes(body.field)) return res.status(400).json({ error: "Unknown field.", code: "bad_field" });
          return res.status(200).json({ flags: checkField(body.field, str(body.text, 6000), listing) });
        }
        return res.status(200).json({ flags: checkKit(cleanKit(body.kit), listing) });
      }

      if (action === "generate") {
        const langs = langsOf(body.lang);
        const kits = {};
        if (!deps.hasAiKey()) {
          for (const lang of langs) kits[lang] = await writeKit(listing, { lang, agent });
          return res.status(200).json({ kits, reason: "ai_not_configured" });
        }
        const cfg = deps.storageConfig();
        if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
        let allowed = langs.length;
        if (account !== "owner") {
          const redis = deps.makeRedis(cfg);
          const key = `kit:ai:${account}:${chicagoDay(deps.now())}`;
          const used = await redis.incrBy(key, langs.length);
          if (used === langs.length) await redis.expire(key, 2 * 86400);
          const cap = deps.kitCap();
          allowed = Math.max(0, Math.min(langs.length, cap - (used - langs.length)));
        }
        let capped = false;
        for (const [i, lang] of langs.entries()) {
          if (i < allowed) kits[lang] = await writeKit(listing, { lang, agent, generate: deps.generate });
          else { capped = true; kits[lang] = { ...(await writeKit(listing, { lang, agent })), reason: "daily_cap" }; }
        }
        return res.status(200).json({ kits, ...(capped ? { reason: "daily_cap" } : {}) });
      }

      if (action === "publish") {
        const cfg = deps.storageConfig();
        if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
        const photo = String(body.photo || "");
        if (photo && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)) return res.status(400).json({ error: "Photo must be a JPEG, PNG, or WebP image.", code: "bad_photo" });
        const lang = body.lang === "es" ? "es" : "en";
        const kit = cleanKit(body.kit);
        const presentation = {
          kind: "listing", v: 1, lang, created: new Date(deps.now()).toISOString(),
          sample: listing.source === "sample",
          listing: { ...listing, url: "" },
          description: kit.mls || templateKit(listing, lang, agent).mls,
          headline: kit.flyerHeadline || "",
          openHouseText: kit.openHouse || "",
          photo,
          branding: body.branding && typeof body.branding === "object" ? JSON.parse(JSON.stringify(body.branding)) : {},
          title: listing.address,
        };
        if (Buffer.byteLength(JSON.stringify(presentation)) > MAX_SHARE_BYTES) return res.status(413).json({ error: "Too large to publish — use a smaller photo or logo.", code: "too_large" });
        const out = await createShare(deps.makeRedis(cfg), { secret: deps.env.APP_SECRET, account, presentation, days: body.days || 60, nowMs: deps.now(), newId: deps.newId });
        return res.status(200).json({ token: out.token, id: out.id, exp: out.exp, path: `/listing.html?view=${encodeURIComponent(out.token)}` });
      }

      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof ListingError) return res.status(400).json({ error: err.message, code: err.code });
      console.error("launch-kit error", err && err.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createLaunchKitHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("launch-kit fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
