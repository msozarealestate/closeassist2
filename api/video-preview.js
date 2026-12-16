// POST /api/video-preview { action, ... } — cheap 360p previews for
// Listing Video (lib/video-preview.js). Behind LISTING_VIDEO_PREVIEWS_ENABLED,
// off by default: with the flag off every request answers 404 and the site
// behaves exactly as before. Miguel decides when to turn it on.
//
//   preview      start a 360p draft of the same request the agent would
//                render at 720p (same photos, direction, length, shape,
//                camera moves and add-ons; same acknowledgements).
//   status       poll a preview (the page normally polls GET /api/video-job,
//                which has the longer time limit for stitching).
//   render_final start the 720p final from an approved preview's stored
//                inputs. Fresh render, never an upscale. Idempotent.
import { STORAGE_NOT_CONFIGURED, loadJob } from "../lib/video-store.js";
import { setCors, gateVideo, defaultDeps, publicJob, isOwnerRequest } from "../lib/video-http.js";
import {
  previewsEnabled, startPreview, advancePreviewJob, renderFinal, publicPreview,
} from "../lib/video-preview.js";

export const config = { maxDuration: 60 };

export function createVideoPreviewHandler(deps) {
  return async function handler(req, res) {
    if (!previewsEnabled(deps.env)) {
      return res.status(404).json({ error: "Not found.", code: "not_found" });
    }
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const account = gateVideo(req, res, deps);
    if (!account) return;

    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured", missing: cfg.missing });

    let body;
    try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
    catch { return res.status(400).json({ error: "Bad request body.", code: "bad_body" }); }
    if (!body || typeof body !== "object") return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const action = String(body.action || "");
    const ownerView = isOwnerRequest(req, deps.env);

    try {
      if (action === "preview" || action === "render_final") {
        if (!deps.hasProviderKey()) {
          return res.status(503).json({ error: "GEMINI_API_KEY is not set on the server. Nothing was sent or charged.", code: "provider_not_configured" });
        }
      }
      if (action === "preview") {
        const r = await startPreview({ body, deps, cfg, account });
        if (!r.job) return res.status(r.status).json(r.body);
        return res.status(202).json(publicPreview(r.job, { owner: ownerView, env: deps.env }));
      }
      if (action === "status") {
        const id = String(body.job_id || body.preview_job_id || "");
        if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return res.status(400).json({ error: "Missing or bad job id.", code: "bad_id" });
        const redis = deps.makeRedis(cfg);
        let job = await loadJob(redis, id);
        if (!job || job.account !== account || job.kind !== "preview") {
          return res.status(404).json({ error: "No such preview.", code: "not_found" });
        }
        if (job.status === "running") {
          if (!(await redis.setNx(`lv:lock:${id}`, "1", 300))) {
            return res.status(200).json(publicPreview(job, { owner: ownerView, env: deps.env }));
          }
          try { job = await advancePreviewJob({ job, redis, deps, cfg }); }
          finally { await redis.del(`lv:lock:${id}`).catch(() => {}); }
        }
        return res.status(200).json(publicPreview(job, { owner: ownerView, env: deps.env }));
      }
      if (action === "render_final") {
        const r = await renderFinal({ previewId: body.preview_job_id || body.job_id, deps, cfg, account });
        if (!r.job) return res.status(r.status).json(r.body);
        const view = publicJob(r.job, { owner: ownerView });
        view.preview_job_id = r.preview.id;
        view.total_credits = publicPreview(r.preview).total_credits;
        return res.status(202).json(view);
      }
      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      console.error("video-preview error", err && err.message);
      return res.status(500).json({ error: "Something went wrong. Nothing was charged twice; check the preview before retrying.", code: "error" });
    }
  };
}

export default createVideoPreviewHandler(defaultDeps());
