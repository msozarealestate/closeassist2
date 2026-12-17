// Gemini Omni 1.2 Flash client (image-to-video), ASYNC / background mode.
// Ported from /workspace/ai-video-tool/providers/gemini.py, changed from a
// synchronous wait (background=false) to background=true + polling so no
// Vercel function ever waits for a render.
//
//   POST https://generativelanguage.googleapis.com/v1beta/interactions
//   Header: x-goog-api-key: $GEMINI_API_KEY   (server-side only, never sent to the browser)
//   Body:   { model, input: [image..., text], response_format: {type:"video", duration:"8s",
//             aspect_ratio, resolution}, background: true, store: true }
//   Poll:   GET /v1beta/interactions/{id}
//
// VERIFY BEFORE THE FIRST REAL RENDER: background=true requires store=true on
// the Interactions API; confirm both against the current Omni guide.
import { MAX_IMAGES } from "./video-config.js";
import { geminiVideoModel } from "./ai-models.js";

export const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const INTERACTIONS_URL = `${BASE_URL}/interactions`;

export class ProviderError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

export function buildBody({ prompt, images, duration, ratio, resolution, model }) {
  if (!images || !images.length) throw new ProviderError("At least one image is required.", 400);
  if (images.length > MAX_IMAGES) throw new ProviderError(`At most ${MAX_IMAGES} images.`, 400);
  const input = images.map((img) => ({
    type: "image",
    data: Buffer.from(img.bytes).toString("base64"),
    mime_type: img.mime_type,
  }));
  input.push({ type: "text", text: prompt });
  return {
    model: model || geminiVideoModel(),
    input,
    response_format: { type: "video", duration: `${Number(duration)}s`, aspect_ratio: ratio, resolution },
    background: true,
    store: true,
    stream: false,
  };
}

function findVideoItem(data) {
  for (const step of (data && data.steps) || []) {
    if (step.type !== "model_output") continue;
    for (const item of step.content || []) if (item.type === "video") return item;
  }
  if (data && data.output_video && typeof data.output_video === "object") return data.output_video;
  return null;
}

// Interactions JSON -> { id, status: running|succeeded|failed|cancelled, videoBytes, outputUri, error }
export function jobFromInteraction(data) {
  const statusRaw = String((data && data.status) || "").toLowerCase();
  const item = findVideoItem(data);
  const videoBytes = item && item.data ? Buffer.from(item.data, "base64") : null;
  const outputUri = (item && item.uri) || null;
  let status;
  if (["failed", "error"].includes(statusRaw)) status = "failed";
  else if (["cancelled", "canceled"].includes(statusRaw)) status = "cancelled";
  else if (videoBytes || (statusRaw === "completed" && outputUri)) status = "succeeded";
  else if (statusRaw === "completed") status = "failed";
  else status = "running";
  let error = null;
  if (status === "failed" || status === "cancelled") {
    const e = data && (data.error || data.message);
    error = typeof e === "string" ? e : (e && e.message) || "The Gemini API did not return a video.";
  }
  return { id: (data && data.id) || null, status, providerStatus: statusRaw, videoBytes, outputUri, error };
}

async function apiError(where, res) {
  let detail = "";
  try { const j = await res.json(); detail = (j && j.error && j.error.message) || JSON.stringify(j).slice(0, 300); }
  catch { try { detail = (await res.text()).slice(0, 300); } catch { detail = ""; } }
  // Never include the key; Google does not echo it, and we never log headers.
  return new ProviderError(`Gemini API ${where} returned HTTP ${res.status}${detail ? ": " + detail : ""}`, 502);
}

export function createGeminiOmni({ apiKey, fetchImpl = globalThis.fetch, env = process.env, model } = {}) {
  if (!apiKey) throw new ProviderError("GEMINI_API_KEY is not set on the server.", 503);
  const modelId = model || geminiVideoModel(env);
  const headers = { "x-goog-api-key": apiKey, "Content-Type": "application/json" };
  const tag = (job) => ({ ...job, provider: "gemini", model: modelId, fallback: false });
  return {
    // Starts the (billed) render and returns immediately with the interaction id.
    async startJob(params) {
      const res = await fetchImpl(INTERACTIONS_URL, {
        method: "POST", headers, body: JSON.stringify(buildBody({ ...params, model: modelId })),
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) throw await apiError("POST /interactions", res);
      const job = jobFromInteraction(await res.json());
      if (!job.id && job.status === "running") throw new ProviderError("Gemini did not return a job id.", 502);
      return tag(job);
    },
    async getJob(id) {
      const res = await fetchImpl(`${INTERACTIONS_URL}/${encodeURIComponent(id)}`, {
        method: "GET", headers, signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) throw await apiError("GET /interactions/{id}", res);
      return tag(jobFromInteraction(await res.json()));
    },
    // Some responses return a file URI instead of inline bytes; downloading it needs the key.
    async download(uri) {
      const res = await fetchImpl(uri, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw await apiError("GET video file", res);
      return Buffer.from(await res.arrayBuffer());
    },
  };
}
