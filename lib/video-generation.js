// Listing Video generation provider.
//
// Default (AI_PROVIDERS_LIVE off, or the backup flag off): Gemini Omni only,
// exactly as before. The free studio stubs are untouched; this module does not
// build them.
//
// AI_PROVIDERS_LIVE=1 and VIDEO_MODEL=meta/muse-video-2.0: Muse is the primary
// model, through Vercel AI Gateway (AI_GATEWAY_API_KEY).
//
// AI_PROVIDERS_LIVE=1 and the backup is enabled (VIDEO_BACKUP_ENABLED=1, or
// VIDEO_BACKUP_MODEL=meta/muse-video-2.0): Gemini stays primary. A start that
// fails from an outage, timeout, HTTP 429, or HTTP 5xx is retried once on
// Muse. The job records which provider actually started the clip.
import { MUSE_VIDEO_MODEL, videoModel } from "./ai-models.js";
import { createGeminiOmni, ProviderError } from "./gemini-omni.js";
import { createMuseVideo, isMuseProviderId, redactSecrets } from "./muse-video.js";
import { providersLive } from "./video-studio-providers.js";

export { MUSE_VIDEO_MODEL };

const MISSING_GATEWAY_KEY = "AI_GATEWAY_API_KEY is not set on the server. Nothing was sent or charged.";

export function videoBackupEnabled(env = process.env) {
  // VIDEO_BACKUP_ENABLED turns on meta/muse-video-2.0. Setting VIDEO_BACKUP_MODEL
  // to that same id also turns it on. Any other model id is ignored: this
  // adapter only knows how to call Muse Video 2.0.
  const model = String((env && env.VIDEO_BACKUP_MODEL) || "").trim();
  const flag = /^(1|true)$/i.test(String((env && env.VIDEO_BACKUP_ENABLED) || "").trim());
  return flag || model === MUSE_VIDEO_MODEL;
}

export function museIsPrimary(env = process.env) {
  return providersLive(env) && videoModel(env) === MUSE_VIDEO_MODEL;
}

export function videoBackupActive(env = process.env) {
  return providersLive(env) && videoBackupEnabled(env) && !museIsPrimary(env);
}

export function videoProviderConfigured(env = process.env) {
  if (museIsPrimary(env)) return !!String((env && env.AI_GATEWAY_API_KEY) || "").trim();
  return !!(env && env.GEMINI_API_KEY);
}

export function videoProviderMissingMessage(env = process.env) {
  if (museIsPrimary(env)) return MISSING_GATEWAY_KEY;
  return "GEMINI_API_KEY is not set on the server. Nothing was sent or charged.";
}

// True when a failed primary start should be retried on the backup.
// Local validation (400, no upstream HTTP status) is not retried.
// Upstream 401/403/404 are not retried. Timeouts, 408, 429, 5xx, and other
// provider errors are.
export function museResolutionOk(params) {
  const resolution = String((params && params.resolution) || "720p");
  return resolution === "720p";
}

export function shouldFallbackToBackup(err) {
  if (!err || err.fallbackAttempted) return false;
  const msg = String(err.message || err);
  if (err.status === 400 && !/HTTP \d{3}/.test(msg)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  if (/timeout|timed out|network|fetch failed|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up/i.test(msg)) return true;
  const http = /HTTP (\d{3})/.exec(msg);
  if (http) {
    const code = Number(http[1]);
    return code === 408 || code === 429 || (code >= 500 && code <= 599);
  }
  const status = Number(err.status) || 0;
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  return true;
}

function summarize(err, secrets) {
  return redactSecrets(String((err && (err.message || err)) || "error"), secrets).slice(0, 240);
}

function secretsOf(env) {
  return [env && env.GEMINI_API_KEY, env && env.AI_GATEWAY_API_KEY].filter((v) => String(v || "").trim().length >= 8);
}

export function recordJobProvider(job, started) {
  if (!job || !started) return job;
  if (started.model) job.model = started.model;
  if (started.provider) job.videoProvider = started.provider;
  if (started.fallback) job.fallback = true;
  if (started.fallbackReason) job.fallbackReason = started.fallbackReason;
  return job;
}

export function recordClipProvider(job, clip, started) {
  if (clip && started) {
    if (started.model) clip.model = started.model;
    if (started.provider) clip.videoProvider = started.provider;
    if (started.fallback) clip.fallback = true;
    if (started.fallbackReason) clip.fallbackReason = started.fallbackReason;
  }
  if (!job || !started || !started.provider) return job;
  if (!job.videoProvider) job.videoProvider = started.provider;
  else if (job.videoProvider !== started.provider) job.videoProvider = "mixed";
  if (started.fallback) job.fallback = true;
  if (job.videoProvider !== "mixed" && started.model) job.model = started.model;
  return job;
}

// Extra public fields only when the clip did not come from the default Gemini
// path, so existing responses stay the same shape.
export function providerPublicFields(job) {
  if (!job) return {};
  const show = job.fallback || job.videoProvider === "muse" || job.videoProvider === "mixed";
  if (!show) return {};
  const out = {};
  if (job.videoProvider) out.provider = job.videoProvider;
  if (job.model && job.videoProvider !== "mixed") out.model = job.model;
  if (job.fallback) out.fallback = true;
  return out;
}

function withMuseFallback(gemini, env, fetchImpl, { fallbackOnStart, uploadImage }) {
  const secrets = secretsOf(env);
  const museClient = () => {
    const key = String((env && env.AI_GATEWAY_API_KEY) || "").trim();
    if (!key) return null;
    return createMuseVideo({ apiKey: key, fetchImpl, uploadImage });
  };

  async function runBackup(params, primaryErr) {
    const muse = museClient();
    if (!muse) {
      throw new ProviderError(
        `The video service failed (${summarize(primaryErr, secrets)}). Backup model ${MUSE_VIDEO_MODEL} is enabled, but AI_GATEWAY_API_KEY is not set on the server. Nothing was sent to the backup.`,
        503,
      );
    }
    const idempotencyKey = `muse_${crypto.randomUUID()}`;
    try {
      const started = await muse.startJob(params, { idempotencyKey });
      if (started.status === "failed" || started.status === "cancelled") {
        throw new ProviderError(started.error || "The backup video service did not return a clip.", 502);
      }
      return {
        ...started,
        provider: "muse",
        model: MUSE_VIDEO_MODEL,
        fallback: true,
        fallbackReason: summarize(primaryErr, secrets),
      };
    } catch (err) {
      const wrapped = new ProviderError(
        `The video service failed (${summarize(primaryErr, secrets)}). Backup ${MUSE_VIDEO_MODEL} also failed: ${summarize(err, secrets)}`,
        err.status || 502,
      );
      wrapped.fallbackAttempted = true;
      throw wrapped;
    }
  }

  return {
    async startJob(params) {
      // runBackup sits outside this try. A Muse failure must not be treated as
      // another Gemini failure and started again (that would bill a second clip).
      let primaryFailure = null;
      try {
        const started = await gemini.startJob(params);
        if (!fallbackOnStart || !museResolutionOk(params)) return started;
        if (started.status !== "failed" && started.status !== "cancelled") return started;
        primaryFailure = new ProviderError(started.error || "The video service did not return a clip.", 502);
        if (!shouldFallbackToBackup(primaryFailure)) return started;
      } catch (err) {
        if (!fallbackOnStart || !museResolutionOk(params) || !shouldFallbackToBackup(err)) throw err;
        primaryFailure = err;
      }
      return await runBackup(params, primaryFailure);
    },
    async getJob(id) {
      if (isMuseProviderId(id)) {
        const muse = museClient();
        if (!muse) throw new ProviderError(MISSING_GATEWAY_KEY, 503);
        const job = await muse.getJob(id);
        return { ...job, fallback: true };
      }
      return gemini.getJob(id);
    },
    async download(uri) {
      let host = "";
      try { host = new URL(uri).hostname; } catch { host = ""; }
      if (/(^|\.)googleapis\.com$/i.test(host)) return gemini.download(uri);
      const muse = museClient();
      if (!muse) throw new ProviderError(MISSING_GATEWAY_KEY, 503);
      return muse.download(uri);
    },
  };
}

export function createListingVideoProvider(env = process.env, { fetchImpl, uploadImage } = {}) {
  const fetch = fetchImpl || globalThis.fetch;
  if (!providersLive(env)) return createGeminiOmni({ apiKey: env.GEMINI_API_KEY, fetchImpl: fetch, env });
  if (museIsPrimary(env)) return createMuseVideo({ apiKey: env.AI_GATEWAY_API_KEY, fetchImpl: fetch, uploadImage });
  const gemini = createGeminiOmni({ apiKey: env.GEMINI_API_KEY, fetchImpl: fetch, env });
  // Backup off: the object is the Gemini client alone, even if a gateway key
  // is present. Leave the backup flag on until an in-flight Muse job is polled
  // to completion; polling asks the same provider that started the clip.
  if (!videoBackupActive(env)) return gemini;
  return withMuseFallback(gemini, env, fetch, { fallbackOnStart: true, uploadImage });
}
