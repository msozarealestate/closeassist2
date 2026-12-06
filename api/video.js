// POST /api/video — start a Listing Video render. Owner-only while the
// private demo runs; agent accounts join when VIDEO_ALLOW_AGENTS=1 and
// pay credits per render (see lib/billing-store.js).
// Validates, reserves the estimated cost against the persisted spend guard,
// starts Gemini Omni 1.2 Flash in background mode, saves a job record, and
// returns 202 { job_id } right away. The browser polls /api/video-job.
import { estimateCents, guardLimits, JOB_TTL_SECONDS } from "../lib/video-config.js";
import { videoModel } from "../lib/ai-models.js";
import { validateVideoRequest, ValidationError } from "../lib/video-validate.js";
import { resolveStudio, PlanError } from "../lib/video-export.js";
import { getBranding } from "../lib/video-branding.js";
import { buildPrompt } from "../lib/video-prompt.js";
import { createGuard, GuardError } from "../lib/video-guard.js";
import { STORAGE_NOT_CONFIGURED, saveJob } from "../lib/video-store.js";
import { setCors, gateVideo, defaultDeps, publicJob, isOwnerRequest } from "../lib/video-http.js";
import { finishJob } from "../lib/video-finish.js";
import { displayCredits } from "../lib/video-config.js";
import { billingStorageConfig, getBalanceTenths } from "../lib/billing-store.js";
import { tenthsToCredits } from "../lib/billing-config.js";
import { chargeVideo, refundVideo, PackError } from "../lib/video-pricing.js";
import { accountStatus } from "../lib/accounts-store.js";
import { startPack } from "../lib/video-pack-job.js";
import { isPackSeconds, PACK_SECONDS } from "../lib/video-pack-config.js";

export const config = { maxDuration: 60 };

export function createVideoHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const account = gateVideo(req, res, deps);
    if (!account) return;

    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured", missing: cfg.missing });
    if (!deps.hasProviderKey()) {
      return res.status(503).json({ error: "GEMINI_API_KEY is not set on the server. Nothing was sent or charged.", code: "provider_not_configured" });
    }

    let body;
    try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
    catch { return res.status(400).json({ error: "Bad request body.", code: "bad_body" }); }
    if (!body || typeof body !== "object") return res.status(400).json({ error: "Bad request body.", code: "bad_body" });

    // 30 / 45 / 60 seconds = a listing pack: 2-4 clips stitched into ONE finished video (lib/video-pack-job.js).
    if (isPackSeconds(body.duration)) {
      const r = await startPack({ body, deps, cfg, account });
      if (!r.job) return res.status(r.status).json(r.body);
      return res.status(202).json(publicJob(r.job, { owner: isOwnerRequest(req, deps.env) }));
    }
    if (body.pack_id) {
      return res.status(400).json({ error: `A listing pack makes one full-length video. Pick ${PACK_SECONDS.join(", ")} seconds.`, code: "pack_length" });
    }

    let input, studio = null;
    try {
      input = validateVideoRequest(body);
      // Optional add-ons (AI voiceover, virtually staged photos). Receipts from
      // /api/video-studio are verified; staged photos must be the exact staged pictures.
      const brand = body.studio && body.studio.end_slate === true ? await getBranding(deps.makeRedis(cfg), account) : null;
      studio = resolveStudio({ secret: deps.env.APP_SECRET, account, studio: body.studio, images: input.images, motions: input.motions, branding: brand, duration: input.duration, ratio: input.ratio, now: deps.now() });
    } catch (err) {
      if (err instanceof ValidationError || err instanceof PlanError) return res.status(400).json({ error: err.message, code: err.code });
      return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    }

    const redis = deps.makeRedis(cfg);
    const guard = createGuard(redis);
    const id = deps.newId();
    const now = deps.now();
    const cents = estimateCents(input.duration);

    // Agent accounts pay credits per render (the owner is exempt).
    // Debit first: never consume budget or provider time for a render
    // the balance cannot cover. Refunded if the start or reserve fails,
    // and by finishJob if the provider later fails or cancels.
    let billing = null;
    if (account !== "owner") {
      if (!billingStorageConfig(deps.env).ok) {
        return res.status(503).json({ error: "Billing storage is not connected yet. Nothing was charged.", code: "billing_not_configured" });
      }
      if (account.startsWith("u_") && (await accountStatus(redis, account)) !== "active") {
        return res.status(403).json({ error: "This account is not active. Contact the owner.", code: "account_not_active" });
      }
      try { billing = await chargeVideo(redis, { account, duration: input.duration, id, now }); }
      catch (err) { if (err instanceof PackError) return res.status(err.status).json({ error: err.message, code: err.code }); throw err; }
      if (!billing) {
        const balance = await getBalanceTenths(redis, account);
        return res.status(402).json({
          error: `Not enough credits for a ${input.duration}s video — it costs ${displayCredits(input.duration)} credits and your balance is ${tenthsToCredits(balance)}. Buy a credit pack to keep going.`,
          code: "insufficient_credits",
          balanceCredits: tenthsToCredits(balance),
          neededCredits: displayCredits(input.duration),
        });
      }
    }

    let reservation;
    try {
      reservation = await guard.reserve({ account, member: id, estimateCents: cents, now, ...guardLimits(deps.env) });
    } catch (err) {
      if (billing) await refundVideo(redis, billing, id, deps.now()).catch(() => {});
      if (err instanceof GuardError) return res.status(err.status).json({ error: err.message, code: err.code });
      return res.status(503).json({ error: "Video storage is unreachable right now. Nothing was sent or charged.", code: "storage_error" });
    }

    let started;
    try {
      started = await deps.makeProvider().startJob({
        prompt: buildPrompt(input.prompt, input.images.length, { stagedPhotos: studio ? (studio.export_metadata.virtual_staging?.staged_photos || []).map((p) => p.photo) : [], motions: input.motions }),
        images: input.images, duration: input.duration, ratio: input.ratio, resolution: input.resolution,
      });
      if (started.status === "failed" || started.status === "cancelled") throw new Error(started.error || "Gemini refused the request.");
    } catch (err) {
      await guard.release(reservation).catch(() => {});
      if (billing) await refundVideo(redis, billing, id, deps.now()).catch(() => {});
      return res.status(502).json({
        error: `The video service did not start the clip: ${err.message}. ${billing ? "Your credits were refunded." : "Your daily budget was refunded."}`,
        code: "provider_failed", refunded: true,
      });
    }

    const job = {
      id, account, ...(billing ? { billing } : {}), model: videoModel(deps.env), providerId: started.id, status: "running",
      duration: input.duration, ratio: input.ratio, resolution: input.resolution,
      hasPeople: input.hasPeople, acknowledgements: input.acknowledgements,
      prompt: input.prompt.slice(0, 2000), imageCount: input.images.length,
      motions: input.motions,
      ...(studio ? { studio } : {}),
      estimateCents: cents, reservation, refunded: false, createdAt: now, updatedAt: now,
    };
    try {
      await saveJob(redis, job, JOB_TTL_SECONDS);
      // Rare: Gemini returned the finished video inline already.
      if (started.status === "succeeded") await finishJob({ job, result: started, redis, guard, deps, cfg, compose: false }); // finishing runs on the next poll (this route is capped at 60s)
    } catch (err) {
      return res.status(500).json({ error: `The clip started but could not be saved: ${err.message}`, code: "storage_error", job_id: id });
    }
    return res.status(202).json(publicJob(job, { owner: isOwnerRequest(req, deps.env) }));
  };
}

export default createVideoHandler(defaultDeps());
