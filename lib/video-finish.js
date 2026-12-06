// Applies a provider result to a job record: upload the MP4 to Blob on success,
// refund the reservation on failure. Used by both video routes.
import { JOB_TTL_SECONDS } from "./video-config.js";
import { saveJob } from "./video-store.js";
import { refundVideo } from "./video-pricing.js";
import { getBranding } from "./video-branding.js";
import { sha256 } from "./video-staging.js";

export async function finishJob({ job, result, redis, guard, deps, cfg, compose = true }) {
  const now = deps.now();
  if (result.status === "succeeded") {
    let bytes = result.videoBytes;
    if (!bytes && result.outputUri) bytes = await deps.makeProvider().download(result.outputUri);
    if (!bytes || !bytes.length) throw new Error("Gemini reported success but no video came back.");
    job.videoUrl = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}.mp4`, bytes);
    job.status = "succeeded";
    if (compose) await composeIfNeeded({ job, redis, deps, cfg, save: false }); // best effort; a failure leaves the job succeeded and retryable
  } else if (result.status === "failed" || result.status === "cancelled") {
    job.status = result.status;
    job.error = result.error || "The video service did not return a clip.";
    if (!job.refunded) {
      await guard.release(job.reservation);
      job.refunded = true;
    }
    // Agent-paid renders get their credits back when the provider
    // fails or cancels (mirrors the spend-guard refund). Expired jobs
    // follow the spend policy: no refund, Google may have billed.
    if (job.billing && !job.creditsRefunded) {
      await refundVideo(redis, job.billing, job.id, now).catch(() => {});
      job.creditsRefunded = true;
    }
  }
  job.updatedAt = now;
  await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}

// ---- The finishing step (narration + "Virtually staged" label + end slate) ------------
export const MAX_COMPOSE_ATTEMPTS = 3;

export function needsCompose(job) {
  if (job && job.pack) return false; // a pack video is finished by lib/video-pack-job.js (its clips are never released)
  const s = job && job.studio;
  if (!s || s.composed_url) return false;
  const m = s.export_metadata || {};
  return !!(m.virtually_staged || (s.compose_inputs && s.compose_inputs.narration_url) || (s.finishing_plan && s.finishing_plan.end_slate));
}

const https = (u) => typeof u === "string" && /^https:\/\//.test(u);

// The narration, label and end slate for a job's finishing step (same for one clip and for a whole pack video).
// A staged job without its required label overlay is refused here: an unlabeled staged file is never made.
export async function gatherFinishInputs({ job, redis, deps }) {
  const s = job.studio || {};
  const nUrl = s.compose_inputs && s.compose_inputs.narration_url;
  const narration = nUrl ? await deps.fetchBytes(nUrl) : null;
  const plan = s.finishing_plan || {};
  const overlay = (plan.overlays || []).find((o) => o.id === "virtually_staged");
  if (s.export_metadata && s.export_metadata.virtually_staged && !(overlay && overlay.text)) throw new Error("The staged video has no label to burn in.");
  let slate = null;
  if (plan.end_slate) {
    const brand = await getBranding(redis, job.account).catch(() => null);
    const same = (img, hash) => (brand && img && hash && sha256(Buffer.from(img)) === hash ? img : null); // only the exact pictures the plan was made with
    slate = { branding: plan.end_slate.branding, headshot: brand ? same(brand.headshot, plan.end_slate.branding.headshot_sha256) : null, logo: brand ? same(brand.logo, plan.end_slate.branding.logo_sha256) : null };
  }
  return { narration, label: overlay ? overlay.text : null, slate, plan };
}

// Runs the composer when it is switched on and the job still needs it. Never throws:
// the render is already paid for and kept; a failed finish is recorded on the job and
// retried on a later poll (up to MAX_COMPOSE_ATTEMPTS). A staged video stays held until
// composed_url exists, so a failure here can never release an unlabeled staged file.
export async function composeIfNeeded({ job, redis, deps, cfg, save = true }) {
  const composer = deps.composer;
  if (!composer || !composer.live || job.status !== "succeeded" || !needsCompose(job)) return job;
  const s = job.studio;
  if ((s.compose_attempts || 0) >= MAX_COMPOSE_ATTEMPTS) return job;
  s.compose_attempts = (s.compose_attempts || 0) + 1;
  try {
    if (!https(job.videoUrl)) throw new Error("The render has no address to finish.");
    const video = await deps.fetchBytes(job.videoUrl);
    const { narration, label, slate, plan } = await gatherFinishInputs({ job, redis, deps });
    const out = await composer.compose({ video, narration, label, slate });
    s.composed_url = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}-final.mp4`, out);
    plan.composer = { status: "composed", at: deps.now(), steps: [narration ? "narration" : null, label ? "label" : null, slate ? "end_slate" : null].filter(Boolean) };
    s.finishing_plan = plan;
    delete s.compose_error;
  } catch (err) {
    s.compose_error = String((err && err.message) || "The finishing step failed.").slice(0, 300);
  }
  job.updatedAt = deps.now();
  if (save) await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}
