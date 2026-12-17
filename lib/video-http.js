// Shared HTTP plumbing for the Listing Video routes: CORS, owner-only auth
// (same signed x-app-token as api/fub.js / api/qbo.js), and default deps.
import { accountOf } from "./auth.js";
import { videoCredits } from "./video-pricing.js";
import { storageConfig, createUpstashRedis, createBlobStore } from "./video-store.js";
import { createListingVideoProvider, providerPublicFields, videoProviderConfigured, videoProviderMissingMessage } from "./video-generation.js";
import { createComposer } from "./video-compose.js";
import { packProgress } from "./video-pack-job.js";

export const APP_CLIENT = "closeassist-web";

export function corsOrigin(req) {
  if (process.env.ALLOWED_ORIGIN) return process.env.ALLOWED_ORIGIN;
  const o = req.headers.origin;
  if (!o) return "*";
  try { return new URL(o).host === req.headers.host ? o : "https://" + req.headers.host; } catch { return "*"; }
}

export function setCors(req, res, methods) {
  res.setHeader("Access-Control-Allow-Origin", corsOrigin(req));
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token, x-app-client");
  res.setHeader("Access-Control-Allow-Methods", methods);
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
}

// Returns null when the caller is the owner, otherwise sends the error and returns true.
export function rejectUnlessOwner(req, res, env = process.env) {
  if (req.headers["x-app-client"] !== APP_CLIENT) {
    res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app.", code: "bad_client" });
    return true;
  }
  if (!env.APP_SECRET) {
    res.status(500).json({ error: "Server missing APP_SECRET.", code: "server_config" });
    return true;
  }
  const account = accountOf(env.APP_SECRET, req.headers["x-app-token"]);
  if (!account) {
    res.status(401).json({ error: "Session expired — please log in again.", code: "auth_required" });
    return true;
  }
  if (account !== "owner") {
    res.status(403).json({ error: "Listing Video is a private demo for the account owner only.", code: "owner_only" });
    return true;
  }
  return null;
}

// Returns the caller's account ("owner" | "guest"), or null after
// sending the rejection. Non-owner accounts pass only when the agent
// rollout switch (deps.allowAgents) is on.
export function gateVideo(req, res, deps) {
  const env = deps.env || process.env;
  if (req.headers["x-app-client"] !== APP_CLIENT) {
    res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app.", code: "bad_client" });
    return null;
  }
  if (!env.APP_SECRET) {
    res.status(500).json({ error: "Server missing APP_SECRET.", code: "server_config" });
    return null;
  }
  const account = accountOf(env.APP_SECRET, req.headers["x-app-token"]);
  if (!account) {
    res.status(401).json({ error: "Session expired — please log in again.", code: "auth_required" });
    return null;
  }
  if (account !== "owner" && !deps.allowAgents) {
    res.status(403).json({ error: "Listing Video is a private demo for the account owner only.", code: "owner_only" });
    return null;
  }
  return account;
}

export function providerNotConfigured(deps) {
  const error = deps && typeof deps.providerMissingMessage === "function"
    ? deps.providerMissingMessage()
    : "GEMINI_API_KEY is not set on the server. Nothing was sent or charged.";
  return { error, code: "provider_not_configured" };
}

// Real dependencies; tests pass their own.
export function defaultDeps(env = process.env) {
  return {
    storageConfig: () => storageConfig(env),
    makeRedis: (cfg) => createUpstashRedis({ url: cfg.redisUrl, token: cfg.redisToken }),
    makeBlob: (cfg) => createBlobStore({ token: cfg.blobToken }),
    makeProvider: () => createListingVideoProvider(env, {
      // Listing photos are often larger than AI Gateway's 300 KiB async-start
      // cap once base64-encoded. Host them in Blob and send the URL.
      uploadImage: async (img) => {
        const cfg = storageConfig(env);
        if (!cfg.ok) throw new Error("Video storage is not configured. Nothing was sent or charged.");
        const mime = (img && (img.mime_type || img.mime)) || "image/jpeg";
        const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
        return createBlobStore({ token: cfg.blobToken }).putAsset(
          `listing-video/muse-ref-${crypto.randomUUID()}.${ext}`,
          Buffer.from(img.bytes),
          mime,
        );
      },
    }),
    hasProviderKey: () => videoProviderConfigured(env),
    providerMissingMessage: () => videoProviderMissingMessage(env),
    // Narration + label + end slate (Vercel Sandbox ffmpeg). Not live unless AI_PROVIDERS_LIVE=1.
    composer: createComposer(env),
    fetchBytes: async (url) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`Could not download a file (HTTP ${r.status}).`);
      return Buffer.from(await r.arrayBuffer());
    },
    // Agent access to Listing Video stays OFF until the owner flips
    // VIDEO_ALLOW_AGENTS=1 (agent rollout). Billing debits apply to
    // non-owner accounts whenever this is on; the owner is exempt.
    allowAgents: env.VIDEO_ALLOW_AGENTS === "1",
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    env,
  };
}

// True only when the caller carries a verified OWNER token. The real dollar
// cost of a render is owner-only intelligence: it travels solely in responses
// to owner sessions and is never sent to agent/guest sessions.
export function isOwnerRequest(req, env = process.env) {
  if (!env || !env.APP_SECRET || !req || !req.headers) return false;
  return accountOf(env.APP_SECRET, req.headers["x-app-token"]) === "owner";
}

export function publicJob(job, opts = {}) {
  const view = {
    job_id: job.id,
    status: job.status,
    video_url: job.videoUrl || null,
    error: job.error || null,
    refunded: !!job.refunded,
    credits: videoCredits(job.duration),
    duration: job.duration,
    aspect_ratio: job.ratio,
    resolution: job.resolution,
    created_at: job.createdAt,
  };
  if (job.pack) {
    // ONE finished video. video_url is the stitched file only (set when it exists); never a single shot.
    view.pack_video = true;
    view.progress = packProgress(job);
    if (job.status !== "succeeded") view.video_url = null;
  }
  if (job.studio) {
    // Add-ons (voiceover / virtual staging): the export metadata always travels with the job.
    view.virtually_staged = !!job.studio.export_metadata.virtually_staged;
    view.export_metadata = job.studio.export_metadata;
    view.finishing_plan = job.studio.finishing_plan;
    if (view.virtually_staged) {
      // The raw render has no burned-in label. Until a composer step stores
      // job.studio.composed_url (the labeled MP4), the page may preview the clip
      // with its label overlay but must not offer it as a download.
      view.labeled = !!job.studio.composed_url;
      if (!job.studio.composed_url) view.download_blocked = "virtually_staged_label_pending";
    }
    if (job.studio.composed_url) { view.video_url = job.studio.composed_url; view.composed = true; }
    if (job.studio.compose_error && !job.studio.composed_url) view.compose_error = job.studio.compose_error;
  }
  if (opts.owner) view.cost_usd = job.estimateCents / 100;
  Object.assign(view, providerPublicFields(job));
  return view;
}
