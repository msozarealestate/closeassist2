// Meta Muse Video 2.0 through Vercel AI Gateway (async start + status).
//
// CloseAssist does not depend on the `ai` package. This adapter speaks the
// same HTTP contract the AI SDK uses for experimental_startVideo /
// experimental_getVideoStatus:
//
//   POST https://ai-gateway.vercel.sh/v4/ai/video-model/start
//   POST https://ai-gateway.vercel.sh/v4/ai/video-model/status
//   Header: Authorization: Bearer $AI_GATEWAY_API_KEY
//           ai-model-id: meta/muse-video-2.0
//           ai-video-model-specification-version: 4
//
// A start returns immediately with an operation id. Polling is a separate
// call, matching Gemini Omni (lib/gemini-omni.js): no function waits on a render.
// Nothing here reads or prints the key. Callers pass a fake fetch in tests.
import { MUSE_VIDEO_MODEL } from "./ai-models.js";
import { ProviderError } from "./gemini-omni.js";

export { MUSE_VIDEO_MODEL };

export const GATEWAY_VIDEO_BASE = "https://ai-gateway.vercel.sh/v4/ai";
export const MUSE_START_URL = `${GATEWAY_VIDEO_BASE}/video-model/start`;
export const MUSE_STATUS_URL = `${GATEWAY_VIDEO_BASE}/video-model/status`;

const MUSE_ID_PREFIX = "muse:";
const MISSING_KEY = "AI_GATEWAY_API_KEY is not set on the server. Nothing was sent or charged.";
// Async starts are persisted by AI Gateway and capped at 300 KiB, including a
// small attribution allowance. Stay under that so listing photos are hosted
// instead of inlined as base64 (a 413 would still have been billed nowhere,
// but the backup would never start).
export const MUSE_START_BODY_LIMIT = 280 * 1024;

// 720p frame sizes Muse Video 2.0 accepts. Listing Video only sends 16:9 and 9:16.
const FRAME = {
  "16:9": "1280x720",
  "9:16": "720x1280",
  "4:3": "960x720",
  "3:4": "720x960",
  "1:1": "720x720",
  "21:9": "1680x720",
};
const RATIOS = Object.keys(FRAME);

export function redactSecrets(text, secrets) {
  let s = String(text ?? "");
  for (const secret of secrets || []) {
    const value = String(secret || "");
    if (value.length < 8) continue;
    s = s.split(value).join("[redacted]");
  }
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]");
  s = s.replace(/([?&](?:token|key|api_key|sig)=)[^&\s]+/gi, "$1[redacted]");
  return s;
}

export function encodeMuseOperation(operation) {
  return MUSE_ID_PREFIX + Buffer.from(JSON.stringify(operation), "utf8").toString("base64url");
}

export function decodeMuseOperation(id) {
  const raw = String(id || "");
  if (!raw.startsWith(MUSE_ID_PREFIX)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice(MUSE_ID_PREFIX.length), "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isMuseProviderId(id) {
  return String(id || "").startsWith(MUSE_ID_PREFIX);
}

function referenceImages(images) {
  return (images || []).map((img) => {
    const mediaType = img.mime_type || img.mime || "image/jpeg";
    if (img.url && /^https:\/\//i.test(String(img.url))) {
      return { type: "url", url: String(img.url), mediaType };
    }
    const bytes = Buffer.isBuffer(img.bytes) ? img.bytes : Buffer.from(img.bytes || []);
    if (!bytes.length) throw new ProviderError("A reference photo was empty. Nothing was sent or charged.", 400);
    return { type: "file", mediaType, data: bytes.toString("base64") };
  });
}

function musePrompt(prompt, count) {
  const text = String(prompt || "");
  if (!count) return text;
  const tags = Array.from({ length: count }, (_, i) => `@Image${i + 1}`).join(", ");
  return `${text}\n\nUse the reference photos in order as ${tags}. Do not invent rooms, features, or people that are not in those photos.`;
}

// Body for POST /video-model/start. Throws before any network call when the
// listing clip cannot be expressed as a Muse request.
export function buildMuseStartBody({ prompt, images, duration, ratio, resolution }) {
  if (resolution && String(resolution) !== "720p") {
    throw new ProviderError("Muse Video only renders 720p. Nothing was sent or charged.", 400);
  }
  if (!images || !images.length) throw new ProviderError("At least one image is required.", 400);
  if (images.length > 20) throw new ProviderError("At most 20 reference images.", 400);
  const seconds = Number(duration);
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 30) {
    throw new ProviderError("Muse Video clips must be between 4 and 30 seconds.", 400);
  }
  const aspectRatio = String(ratio || "16:9");
  if (!RATIOS.includes(aspectRatio)) throw new ProviderError("That aspect ratio is not supported by the backup video model.", 400);
  return {
    prompt: musePrompt(prompt, images.length),
    n: 1,
    aspectRatio,
    resolution: FRAME[aspectRatio],
    duration: seconds,
    inputReferences: referenceImages(images),
  };
}

function safeUrl(uri) {
  try {
    const u = new URL(uri);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "video file";
  }
}

async function errorDetail(res, secrets) {
  let detail = "";
  try {
    const j = await res.json();
    const msg = (j && j.error && (j.error.message || j.error)) || (j && j.message) || j;
    detail = typeof msg === "string" ? msg : JSON.stringify(msg);
  } catch {
    try { detail = await res.text(); } catch { detail = ""; }
  }
  return redactSecrets(detail, secrets).slice(0, 300);
}

function videoFromCompleted(videos) {
  const v = Array.isArray(videos) ? videos[0] : null;
  if (!v || typeof v !== "object") return { status: "failed", error: "The backup video service did not return a clip.", videoBytes: null, outputUri: null };
  if (v.type === "base64" && v.data) {
    return { status: "succeeded", videoBytes: Buffer.from(String(v.data), "base64"), outputUri: null, error: null };
  }
  if ((v.type === "url" || v.url) && v.url) {
    return { status: "succeeded", videoBytes: null, outputUri: String(v.url), error: null };
  }
  return { status: "failed", error: "The backup video service did not return a clip.", videoBytes: null, outputUri: null };
}

function jobFromStatus(data, id) {
  const statusRaw = String((data && data.status) || "").toLowerCase();
  const base = { id, provider: "muse", model: MUSE_VIDEO_MODEL, fallback: false, providerStatus: statusRaw };
  if (statusRaw === "completed") {
    const clip = videoFromCompleted(data.videos);
    return { ...base, ...clip };
  }
  if (statusRaw === "error" || statusRaw === "failed") {
    const err = data && (data.error || data.message);
    const message = typeof err === "string" ? err : (err && err.message) || "The backup video service did not return a clip.";
    return { ...base, status: "failed", videoBytes: null, outputUri: null, error: message };
  }
  if (statusRaw === "cancelled" || statusRaw === "canceled") {
    return { ...base, status: "cancelled", videoBytes: null, outputUri: null, error: "Video generation was cancelled." };
  }
  return { ...base, status: "running", videoBytes: null, outputUri: null, error: null };
}

async function hostOversizedImages(images, uploadImage) {
  if (typeof uploadImage !== "function") {
    throw new ProviderError("These photos are too large to send inline to the backup video service. Nothing was sent or charged.", 413);
  }
  const hosted = [];
  for (const img of images) {
    if (img && /^https:\/\//i.test(String(img.url || ""))) {
      hosted.push({ mime_type: img.mime_type || img.mime, url: String(img.url) });
      continue;
    }
    const url = await uploadImage(img);
    if (!/^https:\/\//i.test(String(url || ""))) {
      throw new ProviderError("The reference photo could not be stored for the backup video service. Nothing was sent or charged.", 503);
    }
    hosted.push({ mime_type: img.mime_type || img.mime || "image/jpeg", url: String(url) });
  }
  return hosted;
}

export function createMuseVideo({ apiKey, fetchImpl = globalThis.fetch, model = MUSE_VIDEO_MODEL, uploadImage } = {}) {
  const key = String(apiKey || "").trim();
  if (!key) throw new ProviderError(MISSING_KEY, 503);
  if (model !== MUSE_VIDEO_MODEL) throw new ProviderError("The only gateway video backup wired here is meta/muse-video-2.0.", 400);
  const secrets = [key];
  const headers = () => ({
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "ai-gateway-auth-method": "api-key",
    "ai-gateway-protocol-version": "0.0.1",
    "ai-video-model-specification-version": "4",
    "ai-model-id": MUSE_VIDEO_MODEL,
  });

  async function post(url, body, where, extraHeaders) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { ...headers(), ...extraHeaders },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45000),
      });
    } catch (err) {
      const message = redactSecrets(err && err.message, secrets);
      const wrapped = new ProviderError(`AI Gateway video ${where} failed: ${message || "network error"}`, 502);
      wrapped.name = (err && err.name) || wrapped.name;
      throw wrapped;
    }
    if (!res.ok) {
      const detail = await errorDetail(res, secrets);
      throw new ProviderError(`AI Gateway video ${where} returned HTTP ${res.status}${detail ? ": " + detail : ""}`, res.status || 502);
    }
    return res.json();
  }

  return {
    async startJob(params, options = {}) {
      let body = buildMuseStartBody(params);
      if (Buffer.byteLength(JSON.stringify(body)) > MUSE_START_BODY_LIMIT) {
        body = buildMuseStartBody({ ...params, images: await hostOversizedImages(params.images, uploadImage) });
      }
      if (Buffer.byteLength(JSON.stringify(body)) > MUSE_START_BODY_LIMIT) {
        throw new ProviderError("The backup video request is too large to start. Nothing was sent or charged.", 413);
      }
      const idempotencyKey = options.idempotencyKey || `muse_${crypto.randomUUID()}`;
      const data = await post(MUSE_START_URL, body, "start", { "idempotency-key": idempotencyKey });
      const operation = data && data.operation;
      if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
        throw new ProviderError("AI Gateway did not return a video job id.", 502);
      }
      return {
        id: encodeMuseOperation(operation),
        status: "running",
        videoBytes: null,
        outputUri: null,
        error: null,
        provider: "muse",
        model: MUSE_VIDEO_MODEL,
        fallback: false,
      };
    },
    async getJob(id) {
      const operation = decodeMuseOperation(id);
      if (!operation) throw new ProviderError("The stored video job id could not be read.", 502);
      const data = await post(MUSE_STATUS_URL, { operation }, "status");
      const job = jobFromStatus(data, id);
      if (job.error) job.error = redactSecrets(job.error, secrets).slice(0, 300);
      return job;
    },
    // Gateway content URLs carry their own token. Do not send the API key, and
    // do not put the URL (or its query string) into an error.
    async download(uri) {
      if (!/^https:\/\//i.test(String(uri || ""))) throw new ProviderError("The video file address was not a usable https URL.", 502);
      let res;
      try {
        res = await fetchImpl(uri, { method: "GET", signal: AbortSignal.timeout(120000) });
      } catch (err) {
        throw new ProviderError(`AI Gateway video download failed: ${redactSecrets(err && err.message, secrets) || "network error"}`, 502);
      }
      if (!res.ok) throw new ProviderError(`AI Gateway video download returned HTTP ${res.status} for ${safeUrl(uri)}`, 502);
      return Buffer.from(await res.arrayBuffer());
    },
  };
}
