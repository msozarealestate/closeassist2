// Character Sheet — core logic for the standalone likeness-sheet feature.
//
// A signed-in account uploads photos of ONE person and gets back a single
// 16:9 character sheet (three panels on flat medium grey) generated through
// the same Gemini image path as virtual staging (Nano Banana 2.1). The
// sheet is the reusable presenter reference for the video storefront; this
// module is deliberately separate from the agent app: no CRM, MLS, Dotloop
// or desk code is touched, and the page (public/character-sheet.html) talks
// only to api/character-sheet.js.
//
// Money: the existing billing ledger only (lib/billing-store.js). First
// sheet per account is free via claimFreeSheet; every later sheet debits
// SHEET_DEBIT_TENTHS (0.5 credit); a failed generation refunds the debit
// and restores an unused free claim, so a provider bug never costs the
// customer or quietly burns their free sheet.
//
// Paid calls: the generator is a STUB unless AI_PROVIDERS_LIVE=1, exactly
// like lib/video-studio-providers.js — with the flag off the stub returns
// the front photo unchanged and no network call is ever made.
import { decodeImage, sniffImageType, ValidationError } from "./video-validate.js";
import { SHEET_DEBIT_TENTHS } from "./billing-config.js";
import { claimFreeSheet, debit, refundDebit, getBalanceTenths } from "./billing-store.js";
import { GEMINI_INTERACTIONS_URL, findOutput, ProviderConfigError, ProviderCallError } from "./ai-providers.js";
import { stagingModel } from "./ai-models.js";
import { providersLive } from "./video-studio-providers.js";

export const FLAG = "CHARACTER_SHEET_ENABLED";
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || "").trim());
export const characterSheetEnabled = (env = {}) => truthy(env[FLAG]);

export class SheetError extends Error {
  constructor(message, code = "sheet_failed", status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// ---- The approved layout ---------------------------------------------------
// One 16:9 sheet, ~2752x1536, three panels on plain flat medium grey. The
// prompt is a FIXED server-side template (same pattern as the honest-listing
// prefix and the staging prompt): users never see or edit it.
export const SHEET_ASPECT_RATIO = "16:9";
export const SHEET_WIDTH = 2752;
export const SHEET_HEIGHT = 1536;

export const SHEET_PROMPT = [
  "Create one photorealistic character reference sheet as a single 16:9 image, about 2752x1536 pixels, returned as a JPEG.",
  "Build it from the reference photos of the same person attached to this request.",
  "Layout: exactly three panels side by side on one plain, flat, medium-grey studio background, evenly lit, no scenery, no floor or wall detail.",
  "Left panel: the person full body from the front, head to shoes, standing straight, arms relaxed at their sides.",
  "Middle panel: the person full body from the back, same pose, same outfit, same build.",
  "Right panel: a close-up of the face and shoulders, looking directly at the camera.",
  "Keep the same face, hair, facial hair, skin tone, age, build and outfit in every panel. Keep the person exactly as they appear in the reference photos — do not beautify, slim, age, restyle or idealize them.",
  "Photorealistic. No text, no labels, no watermark, no props, no other people, no logos.",
].join(" ");

export function buildSheetRequest({ model, images }) {
  return {
    model,
    input: [
      { type: "text", text: SHEET_PROMPT },
      ...(images || []).map((img) => ({
        type: "image",
        data: Buffer.from(img.bytes).toString("base64"),
        mime_type: img.mime_type || img.mime,
      })),
    ],
    response_format: { type: "image", aspect_ratio: SHEET_ASPECT_RATIO, image_size: "2K" },
  };
}

// ---- Input validation ------------------------------------------------------
// Required: front full-body (head to shoes) + face close-up. Optional: left
// profile, right profile, separate outfit photo. Photo bytes are validated
// by the same decoder Listing Video uses (magic-byte sniff, size cap,
// JPEG/PNG/WebP only — lib/video-validate.js decodeImage).
export const PHOTO_SLOTS = [
  { key: "front", label: "front full-body photo", required: true },
  { key: "face", label: "face close-up", required: true },
  { key: "leftProfile", label: "left profile photo", required: false },
  { key: "rightProfile", label: "right profile photo", required: false },
  { key: "outfit", label: "outfit photo", required: false },
];

export function validateSheetRequest(body) {
  const data = body && typeof body === "object" ? body : {};

  // Consent gate FIRST, mirroring Listing Video's people_consent rule
  // (lib/video-validate.js): a person sheet without the likeness consent
  // is rejected before anything is decoded, charged or sent.
  if (data.consent !== true) {
    throw new ValidationError(
      "Confirm the person in these photos agreed to an AI likeness, and that the sheet keeps them exactly as they appear.",
      "ack_consent",
    );
  }

  const photos = data.photos && typeof data.photos === "object" ? data.photos : {};
  const images = {};
  const ordered = [];
  PHOTO_SLOTS.forEach((slot, i) => {
    const item = photos[slot.key];
    if (item === undefined || item === null || item === "") {
      if (slot.required) {
        throw new ValidationError(
          slot.key === "front"
            ? "Please add the front full-body photo, head to shoes."
            : "Please add a clear face close-up photo.",
          slot.key === "front" ? "missing_front_photo" : "missing_face_photo",
        );
      }
      return;
    }
    const decoded = decodeImage(item, i);
    images[slot.key] = decoded;
    ordered.push(decoded);
  });

  const outfitLabel = String(data.outfitLabel ?? data.outfit ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || "Outfit 1";
  return { consent: true, outfitLabel, images, orderedImages: ordered };
}

// ---- Generation ------------------------------------------------------------
// Stub generator: returns the front photo unchanged (the staging stub's
// pattern), so the whole flow — consent, billing, storage, gallery — runs
// end to end for free until AI_PROVIDERS_LIVE is turned on.
export function createStubSheetGenerator() {
  const calls = { generate: 0, last: null };
  return {
    stub: true,
    calls,
    async generate({ images }) {
      calls.generate++;
      calls.last = images;
      const front = (images || [])[0];
      if (!front || !front.bytes) throw new ProviderCallError("The sheet service returned no picture.");
      return { bytes: front.bytes, mime: front.mime_type || front.mime || "image/jpeg", provider: "stub", stub: true };
    },
  };
}

// Live generator: Gemini image model (Nano Banana 2.1 by default, the
// staging model) over the same Interactions API shape as lib/ai-providers.js.
export function createGeminiSheetGenerator({ apiKey, model, fetchImpl = globalThis.fetch } = {}) {
  return {
    stub: false,
    async generate({ images }) {
      if (!apiKey) throw new ProviderConfigError("GEMINI_API_KEY is not set on the server.");
      const res = await fetchImpl(GEMINI_INTERACTIONS_URL, {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(buildSheetRequest({ model, images })),
        signal: AbortSignal.timeout(55000),
      });
      if (!res.ok) {
        let detail = "";
        try { const j = await res.json(); detail = (j && j.error && (j.error.message || j.error)) || ""; } catch { /* keep empty */ }
        throw new ProviderCallError(`The sheet service returned HTTP ${res.status}${detail ? ": " + String(detail).slice(0, 300) : ""}`);
      }
      const item = findOutput(await res.json(), "image");
      if (!item) throw new ProviderCallError("The sheet service returned no picture.");
      const raw = item.data || (item.inline_data && item.inline_data.data) || "";
      const bytes = Buffer.from(raw, "base64");
      const mime = sniffImageType(bytes);
      if (!bytes.length || !mime) throw new ProviderCallError("The sheet service returned something that is not a JPEG, PNG, or WebP picture.");
      return { bytes, mime, provider: "gemini-image", stub: false };
    },
  };
}

// Paid calls stay stubbed unless AI_PROVIDERS_LIVE is already on — this
// factory never turns it on (same rule as createStudioProviders).
export function createSheetGenerator(env = process.env, { fetchImpl } = {}) {
  if (!providersLive(env)) return createStubSheetGenerator();
  const f = fetchImpl ? { fetchImpl } : {};
  return createGeminiSheetGenerator({ apiKey: env.GEMINI_API_KEY, model: stagingModel(env), ...f });
}

// ---- Sheet records (Redis) ---------------------------------------------------
// One record per outfit per account; the index key lists the outfit slugs
// so the gallery is one read. Records hold the Blob URL, never photo bytes.
const sheetKey = (account, slug) => `charsheet:${account}:sheet:${slug}`;
const indexKey = (account) => `charsheet:${account}:index`;
const MAX_SHEETS = 50;
// Mirrors freeSheetKey in lib/billing-store.js — needed only to restore an
// unused free claim when a FREE generation fails (the billing redis client
// has no "unclaim"; deleting the marker is the inverse of claimFreeSheet).
const freeSheetKey = (account) => `billing:${account}:sheet_free_used`;

export const outfitSlug = (label) =>
  String(label || "outfit").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "outfit";

const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };

export function publicSheet(rec) {
  if (!rec) return null;
  return {
    id: rec.id, outfit: rec.outfit, url: rec.url, mime: rec.mime,
    createdAt: rec.createdAt, stub: !!rec.stub, free: !!rec.free,
  };
}

export async function saveSheetRecord(redis, account, record) {
  const slug = outfitSlug(record.outfit);
  await redis.set(sheetKey(account, slug), JSON.stringify(record));
  const idx = parse(await redis.get(indexKey(account))) || [];
  const next = [slug, ...idx.filter((x) => x !== slug)].slice(0, MAX_SHEETS);
  await redis.set(indexKey(account), JSON.stringify(next));
  return record;
}

export async function listSheets(redis, account) {
  const idx = parse(await redis.get(indexKey(account))) || [];
  const out = [];
  for (const slug of idx) {
    const rec = parse(await redis.get(sheetKey(account, slug)));
    if (rec && rec.account === account) out.push(publicSheet(rec));
  }
  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function getSheet(redis, account, id) {
  const idx = parse(await redis.get(indexKey(account))) || [];
  for (const slug of idx) {
    const rec = parse(await redis.get(sheetKey(account, slug)));
    if (rec && rec.account === account && rec.id === id) return rec;
  }
  return null;
}

// ---- Create flow -------------------------------------------------------------
// validate → claim free sheet OR debit 0.5 → generate → store in Blob →
// save record. Any failure after the claim/debit restores the account:
// paid sheets refund through the ledger (idempotent by ref), and a failed
// FREE generation deletes the free-claim marker so the free sheet is not
// burned by a provider bug.
export async function createSheet({ redis, blob, generator, account, body, now = Date.now(), newId }) {
  const req = validateSheetRequest(body);
  const id = String(newId ? newId() : `cs_${now.toString(36)}`);
  const ref = `sheet:${account}:${id}`;

  const free = await claimFreeSheet(redis, account);
  let charged = false;
  if (!free) {
    const d = await debit(redis, account, SHEET_DEBIT_TENTHS, "sheet", ref, now);
    if (!d.ok) {
      throw new SheetError(
        "Not enough credits for a character sheet (0.5 credit). Top up and try again.",
        "insufficient_credits",
        402,
      );
    }
    charged = true;
  }

  try {
    const out = await generator.generate({ images: req.orderedImages });
    if (!out || !out.bytes || !out.bytes.length) throw new ProviderCallError("The sheet service returned no picture.");
    const mime = out.mime || "image/jpeg";
    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    const url = await blob.putAsset(`character-sheets/${account}/${id}.${ext}`, out.bytes, mime);
    const record = {
      id, account, outfit: req.outfitLabel, url, mime,
      createdAt: now, stub: !!out.stub, provider: out.provider || "",
      free, chargedTenths: charged ? SHEET_DEBIT_TENTHS : 0,
    };
    await saveSheetRecord(redis, account, record);
    return { sheet: publicSheet(record), free, balanceTenths: await getBalanceTenths(redis, account) };
  } catch (e) {
    if (charged) { try { await refundDebit(redis, account, ref, now); } catch { /* refund is idempotent; surface the original error */ } }
    if (free && typeof redis.del === "function") { try { await redis.del(freeSheetKey(account)); } catch { /* best effort */ } }
    throw e;
  }
}
