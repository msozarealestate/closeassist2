// Export metadata + finishing plan for a Listing Video that uses the add-ons.
//
// The finishing plan is the contract for the (future, real) composer that muxes
// the narration track and burns in the label. The rule it enforces:
//   if ANY photo in the clip is virtually staged, a visible "Virtually staged"
//   overlay covers the WHOLE clip, and the export metadata says so.
import { MODEL_ID } from "./video-config.js";
import { verifyReceipt, sha256 } from "./video-staging.js";
import { STAGED_LABEL, STAGED_LABEL_LONG, VOICEOVER_LABEL, langOf, voiceById } from "./video-studio-config.js";

export const EXPORT_SCHEMA = "closeassist.listing-video.v1";

export class PlanError extends Error {
  constructor(message, code = "bad_plan") { super(message); this.code = code; this.status = 400; }
}

// photos: [{ index (1-based), staged_sha256?, original_sha256?, room?, style? }] for STAGED photos only
// voiceover: null | { voice, lang, words, audio_sha256?, duration_sec?, stub? }
export function buildStudioPlan({ duration, ratio = "16:9", lang = "en", photos = [], voiceover = null }) {
  lang = langOf(lang);
  duration = Number(duration);
  const staged = photos.length > 0;
  const overlays = staged ? [{
    kind: "text", id: "virtually_staged", text: STAGED_LABEL[lang], text_all: STAGED_LABEL,
    start_sec: 0, end_sec: duration, position: "bottom-left", opacity: 0.9, required: true,
  }] : [];
  const voice = voiceover ? voiceById(voiceover.voice) : null;
  const meta = {
    schema: EXPORT_SCHEMA,
    ai_generated_video: true,
    model: MODEL_ID,
    virtually_staged: staged,
    virtual_staging: staged ? {
      label: STAGED_LABEL, label_long: STAGED_LABEL_LONG,
      scope: "Movable furniture and decor only. Walls, floors, windows, fixtures, views and room size are not changed; no defects are hidden.",
      staged_photos: photos.map((p) => ({ photo: p.index, original_sha256: p.original_sha256 || null, staged_sha256: p.staged_sha256 || null, room: p.room || null, style: p.style || null })),
      originals_available: true,
    } : null,
    ai_voiceover: voiceover ? {
      label: VOICEOVER_LABEL, provider_voice_type: "preset", voice: voice ? voice.id : voiceover.voice,
      language: langOf(voiceover.lang), words: voiceover.words || null, duration_sec: voiceover.duration_sec || null,
      audio_sha256: voiceover.audio_sha256 || null, cloned_voice: false,
    } : null,
  };
  const plan = {
    duration, ratio,
    overlays,
    audio_track: voiceover ? { kind: "narration", start_sec: 0, language: langOf(voiceover.lang), audio_sha256: voiceover.audio_sha256 || null } : null,
    composer: { status: "not_composed", note: "A composer step must mux the narration and burn the overlay into the MP4 before this is shared. Until then the page previews the label and returns it in the metadata." },
  };
  const out = { export_metadata: meta, finishing_plan: plan };
  assertLabeled(out);
  return out;
}

// Throws unless staged output is labeled everywhere it must be.
export function assertLabeled({ export_metadata: m, finishing_plan: p }) {
  if (!m || !p) throw new PlanError("Missing plan.");
  if (m.virtually_staged) {
    const o = (p.overlays || []).find((x) => x.id === "virtually_staged");
    if (!o || o.required !== true || o.start_sec !== 0 || o.end_sec < p.duration || !o.text) {
      throw new PlanError("Staged video must carry a visible 'Virtually staged' label for its whole length.", "label_missing");
    }
    if (!m.virtual_staging || m.virtual_staging.originals_available !== true || !m.virtual_staging.label) {
      throw new PlanError("Export metadata must record the staging label and that originals are available.", "metadata_missing");
    }
  } else if ((p.overlays || []).some((x) => x.id === "virtually_staged") || m.virtual_staging) {
    throw new PlanError("A clip with no staged photos must not claim to be staged.", "label_mismatch");
  }
  return true;
}

// ---- Turn the page's receipts into a verified plan --------------------------
const RECEIPT_MAX_AGE_MS = 24 * 3600 * 1000;

// studio: { lang, staged: [{ photo, receipt }], voiceover_receipt, acknowledgements: { virtual_staging } }
// images: decoded request photos ([{ bytes }]) when available, so each staged
//         photo is proven to be the exact picture the staging step returned.
export function resolveStudio({ secret, account, studio, images = null, duration, ratio, now = Date.now() }) {
  if (!studio || typeof studio !== "object") return null;
  const fresh = (p) => p && p.account === account && Number.isFinite(p.iat) && now - p.iat <= RECEIPT_MAX_AGE_MS && p.iat <= now + 60_000;
  const staged = Array.isArray(studio.staged) ? studio.staged : [];
  const seen = new Set();
  const photos = staged.map((s) => {
    const p = verifyReceipt(secret, s && s.receipt);
    if (!p || p.t !== "stage" || !fresh(p)) throw new PlanError("A staging receipt is missing, expired, or not yours. Stage that photo again.", "bad_staging_receipt");
    const idx = Number(s.photo);
    if (!Number.isInteger(idx) || idx < 1 || (images && idx > images.length)) throw new PlanError("A staged photo number is not in this clip.", "bad_staged_photo");
    if (seen.has(idx)) throw new PlanError("A photo was marked staged twice.", "bad_staged_photo");
    seen.add(idx);
    if (images && sha256(images[idx - 1].bytes) !== p.staged_sha256) {
      throw new PlanError(`Photo ${idx} is not the staged picture. Use the staged result, or turn staging off for that photo.`, "staged_mismatch");
    }
    return { index: idx, original_sha256: p.original_sha256, staged_sha256: p.staged_sha256, room: p.room, style: p.style };
  });
  if (photos.length) {
    const ack = studio.acknowledgements && studio.acknowledgements.virtual_staging === true;
    if (!ack) throw new PlanError("Please confirm the virtual-staging disclosure: staged photos are labeled and the originals stay available.", "ack_staging");
  }
  let voiceover = null;
  if (studio.voiceover_receipt) {
    const v = verifyReceipt(secret, studio.voiceover_receipt);
    if (!v || v.t !== "vo" || !fresh(v)) throw new PlanError("The voiceover receipt is missing, expired, or not yours. Create the voiceover again.", "bad_voiceover_receipt");
    voiceover = { voice: v.voice, lang: v.lang, words: v.words, audio_sha256: v.audio_sha256, duration_sec: v.duration_sec };
    if (Number.isFinite(duration) && v.duration_sec > duration + 0.5) {
      throw new PlanError(`The narration runs ${v.duration_sec}s but the clip is ${duration}s. Pick a longer clip or shorten the script.`, "voiceover_too_long");
    }
  }
  if (!photos.length && !voiceover) return null;
  return buildStudioPlan({ duration, ratio, lang: studio.lang, photos, voiceover });
}
