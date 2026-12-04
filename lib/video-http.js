// Shared HTTP plumbing for the Listing Video routes: CORS, owner-only auth
// (same signed x-app-token as api/fub.js / api/qbo.js), and default deps.
import { accountOf } from "./auth.js";
import { displayCredits } from "./video-config.js";
import { storageConfig, createUpstashRedis, createBlobStore } from "./video-store.js";
import { createGeminiOmni } from "./gemini-omni.js";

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

// Real dependencies; tests pass their own.
export function defaultDeps(env = process.env) {
  return {
    storageConfig: () => storageConfig(env),
    makeRedis: (cfg) => createUpstashRedis({ url: cfg.redisUrl, token: cfg.redisToken }),
    makeBlob: (cfg) => createBlobStore({ token: cfg.blobToken }),
    makeProvider: () => createGeminiOmni({ apiKey: env.GEMINI_API_KEY }),
    hasProviderKey: () => !!env.GEMINI_API_KEY,
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    env,
  };
}

export function publicJob(job) {
  return {
    job_id: job.id,
    status: job.status,
    video_url: job.videoUrl || null,
    error: job.error || null,
    refunded: !!job.refunded,
    credits: displayCredits(job.duration),
    duration: job.duration,
    aspect_ratio: job.ratio,
    resolution: job.resolution,
    created_at: job.createdAt,
  };
}
