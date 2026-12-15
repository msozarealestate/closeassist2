// GET /api/video-job?id=<job_id> — poll a Listing Video render (the
// caller's own jobs only; owner-only until the agent rollout switch).
// Asks Gemini for the interaction status; on success copies the MP4 to Vercel
// Blob and returns its URL; on failure refunds the spend reservation.
import { JOB_EXPIRE_MS, JOB_TTL_SECONDS } from "../lib/video-config.js";
import { createGuard } from "../lib/video-guard.js";
import { STORAGE_NOT_CONFIGURED, loadJob, saveJob } from "../lib/video-store.js";
import { setCors, gateVideo, defaultDeps, publicJob, isOwnerRequest } from "../lib/video-http.js";
import { advancePack, failPack } from "../lib/video-pack-job.js";
import { PACK_EXPIRE_MS } from "../lib/video-pack-config.js";
import { finishJob, composeIfNeeded, needsCompose, MAX_COMPOSE_ATTEMPTS } from "../lib/video-finish.js";
import { advancePreviewJob, publicPreview } from "../lib/video-preview.js";

// 300s: the finishing step (ffmpeg in a Vercel Sandbox) runs inside a poll.
export const config = { maxDuration: 300 };

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "expired"]);

export function createVideoJobHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "GET") return res.status(405).json({ error: "Use GET." });
    const account = gateVideo(req, res, deps);
    if (!account) return;
    const ownerView = account === "owner";

    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured", missing: cfg.missing });

    const id = String((req.query && req.query.id) || "");
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return res.status(400).json({ error: "Missing or bad job id.", code: "bad_id" });

    const redis = deps.makeRedis(cfg);
    let job = await loadJob(redis, id);
    if (!job || job.account !== account) return res.status(404).json({ error: "No such video job.", code: "not_found" });
    // 360p preview drafts poll here too (this route has the 300s limit the
    // stitching step needs). Preview jobs only exist while
    // LISTING_VIDEO_PREVIEWS_ENABLED has been on; finals are untouched.
    if (job.kind === "preview") {
      if (job.status !== "running") return res.status(200).json(publicPreview(job, { owner: ownerView }));
      if (!(await redis.setNx(`lv:lock:${id}`, "1", 300))) return res.status(200).json(publicPreview(job, { owner: ownerView }));
      try { job = await advancePreviewJob({ job, redis, deps, cfg }); }
      finally { await redis.del(`lv:lock:${id}`).catch(() => {}); }
      return res.status(200).json(publicPreview(job, { owner: ownerView }));
    }
    if (TERMINAL.has(job.status)) {
      // A finished render whose finishing step has not produced the final file yet (not switched on, or it failed): retry it.
      const retry = job.status === "succeeded" && deps.composer && deps.composer.live && needsCompose(job) && (job.studio.compose_attempts || 0) < MAX_COMPOSE_ATTEMPTS;
      if (!retry) return res.status(200).json(publicJob(job, { owner: ownerView }));
      if (!(await redis.setNx(`lv:lock:${id}`, "1", 300))) return res.status(200).json(publicJob(job, { owner: ownerView }));
      try { job = await composeIfNeeded({ job, redis, deps, cfg }); }
      finally { await redis.del(`lv:lock:${id}`).catch(() => {}); }
      return res.status(200).json(publicJob(job, { owner: ownerView }));
    }

    const now = deps.now();
    if (job.pack && now - job.createdAt > PACK_EXPIRE_MS) {
      // A pack video that ran out of time is refunded in full (shots Google may already have billed stay reserved).
      if (!(await redis.setNx(`lv:lock:${id}`, "1", 300))) return res.status(200).json(publicJob(job, { owner: ownerView }));
      try { job = await failPack({ job, redis, deps, status: "expired", message: "The video took too long and was abandoned." }); }
      finally { await redis.del(`lv:lock:${id}`).catch(() => {}); }
      return res.status(200).json(publicJob(job, { owner: ownerView }));
    }
    if (now - job.createdAt > JOB_EXPIRE_MS && !job.pack) {
      // Not refunded: Google may already have billed a render that never reported back.
      job.status = "expired";
      job.error = "The render took too long and was abandoned. It was not refunded in case Google billed it.";
      job.updatedAt = now;
      await saveJob(redis, job, JOB_TTL_SECONDS);
      return res.status(200).json(publicJob(job, { owner: ownerView }));
    }

    // One finisher at a time, so two polls never double-upload or double-refund.
    if (!(await redis.setNx(`lv:lock:${id}`, "1", 300))) return res.status(200).json(publicJob(job, { owner: ownerView }));
    try {
      if (job.pack) {
        job = await advancePack({ job, redis, deps, cfg });
        return res.status(200).json(publicJob(job, { owner: ownerView }));
      }
      let result;
      try {
        result = await deps.makeProvider().getJob(job.providerId);
      } catch (err) {
        // Transient lookup error: keep the job running; the browser polls again.
        return res.status(200).json({ ...publicJob(job, { owner: ownerView }), note: "Status check failed; will retry." });
      }
      if (result.status !== "running") {
        const guard = createGuard(redis);
        job = await finishJob({ job, result, redis, guard, deps, cfg });
      }
      return res.status(200).json(publicJob(job, { owner: ownerView }));
    } catch (err) {
      return res.status(500).json({ ...publicJob(job, { owner: ownerView }), error: `Could not save the finished clip: ${err.message}`, code: "storage_error" });
    } finally {
      await redis.del(`lv:lock:${id}`).catch(() => {});
    }
  };
}

export default createVideoJobHandler(defaultDeps());
