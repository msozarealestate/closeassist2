// Applies a provider result to a job record: upload the MP4 to Blob on success,
// refund the reservation on failure. Used by both video routes.
import { JOB_TTL_SECONDS } from "./video-config.js";
import { saveJob } from "./video-store.js";
import { refundDebit } from "./billing-store.js";

export async function finishJob({ job, result, redis, guard, deps, cfg }) {
  const now = deps.now();
  if (result.status === "succeeded") {
    let bytes = result.videoBytes;
    if (!bytes && result.outputUri) bytes = await deps.makeProvider().download(result.outputUri);
    if (!bytes || !bytes.length) throw new Error("Gemini reported success but no video came back.");
    job.videoUrl = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}.mp4`, bytes);
    job.status = "succeeded";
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
      await refundDebit(redis, job.billing.account, job.id, now).catch(() => {});
      job.creditsRefunded = true;
    }
  }
  job.updatedAt = now;
  await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}
