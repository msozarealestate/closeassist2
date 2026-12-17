// Muse Video 2.0 backup. Every Gemini and Gateway call is a fake fetch.
// No live video generation.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createVideoHandler } from "../api/video.js";
import { createVideoJobHandler } from "../api/video-job.js";
import { geminiVideoModel, MUSE_VIDEO_MODEL } from "../lib/ai-models.js";
import { buildBody } from "../lib/gemini-omni.js";
import {
  buildMuseStartBody, createMuseVideo, decodeMuseOperation, MUSE_START_BODY_LIMIT, MUSE_START_URL, MUSE_STATUS_URL,
} from "../lib/muse-video.js";
import {
  createListingVideoProvider, museIsPrimary, shouldFallbackToBackup, videoBackupActive,
  videoProviderConfigured, videoProviderMissingMessage,
} from "../lib/video-generation.js";
import { createStudioProviders } from "../lib/video-studio-providers.js";
import { JPEG, makeDeps, mockReq, mockRes, validBody } from "./helpers.js";

const GEMINI_KEY = "gemini-test-key-do-not-leak";
const GATEWAY_KEY = "gateway-test-key-do-not-leak";
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

function httpResult(status, body, extra = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? {});
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (typeof body === "string" ? JSON.parse(body) : body),
    text: async () => text,
    arrayBuffer: async () => extra.bytes || Buffer.from(text),
  };
}

function clipParams(over = {}) {
  return {
    prompt: "Slow push-in across the kitchen.",
    images: [{ bytes: JPEG, mime_type: "image/jpeg" }],
    duration: 8,
    ratio: "16:9",
    resolution: "720p",
    ...over,
  };
}

function liveEnv(over = {}) {
  return {
    AI_PROVIDERS_LIVE: "1",
    GEMINI_API_KEY: GEMINI_KEY,
    AI_GATEWAY_API_KEY: GATEWAY_KEY,
    VIDEO_BACKUP_ENABLED: "1",
    ...over,
  };
}

function recorder(handler) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), opts, body });
    return handler(String(url), body, calls);
  };
  return { calls, fetchImpl };
}

function noSecrets(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(text.includes(GEMINI_KEY), false);
  assert.equal(text.includes(GATEWAY_KEY), false);
  assert.equal(/Bearer\s+[A-Za-z0-9._~+/-]{8,}/i.test(text), false);
}

async function start(deps, body = validBody()) {
  const res = mockRes();
  await createVideoHandler(deps)(mockReq({ body }), res);
  return res;
}
async function poll(deps, id) {
  const res = mockRes();
  await createVideoJobHandler(deps)(mockReq({ method: "GET", query: { id } }), res);
  return res;
}

function handlerDeps(env, fetchImpl) {
  const provider = createListingVideoProvider(env, { fetchImpl });
  const made = makeDeps({ env, providerKey: videoProviderConfigured(env) });
  made.deps.makeProvider = () => provider;
  made.deps.hasProviderKey = () => videoProviderConfigured(env);
  made.deps.providerMissingMessage = () => videoProviderMissingMessage(env);
  return made;
}

describe("Muse request shape (no network)", () => {
  test("prompt, reference images, duration, and aspect ratio", () => {
    const body = buildMuseStartBody(clipParams({
      ratio: "9:16",
      images: [
        { bytes: JPEG, mime_type: "image/jpeg" },
        { bytes: Buffer.from("png-bytes"), mime_type: "image/png" },
      ],
    }));
    assert.equal(body.n, 1);
    assert.equal(body.duration, 8);
    assert.equal(body.aspectRatio, "9:16");
    assert.equal(body.resolution, "720x1280");
    assert.match(body.prompt, /@Image1, @Image2/);
    assert.equal(body.inputReferences.length, 2);
    assert.equal(body.inputReferences[0].type, "file");
    assert.equal(body.inputReferences[0].mediaType, "image/jpeg");
    assert.equal(body.inputReferences[0].data, JPEG.toString("base64"));
    assert.equal(body.inputReferences[1].mediaType, "image/png");
    assert.equal(JSON.stringify(body).includes(GATEWAY_KEY), false);
  });

  test("start posts to the gateway and never echoes the key", async () => {
    const { calls, fetchImpl } = recorder(() => httpResult(202, { operation: { gatewayJobId: "job_abc" } }));
    const muse = createMuseVideo({ apiKey: GATEWAY_KEY, fetchImpl });
    const job = await muse.startJob(clipParams());
    assert.equal(job.provider, "muse");
    assert.equal(job.model, MUSE_VIDEO_MODEL);
    assert.equal(job.status, "running");
    assert.equal(decodeMuseOperation(job.id).gatewayJobId, "job_abc");
    assert.equal(calls[0].url, MUSE_START_URL);
    assert.equal(calls[0].opts.headers.Authorization, `Bearer ${GATEWAY_KEY}`);
    assert.equal(calls[0].opts.headers["ai-model-id"], MUSE_VIDEO_MODEL);
    assert.equal(calls[0].opts.headers["ai-video-model-specification-version"], "4");
    assert.equal(calls[0].opts.headers["ai-gateway-auth-method"], "api-key");
    assert.match(calls[0].opts.headers["idempotency-key"], /^muse_/);
    assert.equal(calls[0].body.duration, 8);
    assert.equal(calls[0].body.aspectRatio, "16:9");
    assert.equal(calls[0].body.resolution, "1280x720");
    assert.equal(calls[0].body.inputReferences[0].data, JPEG.toString("base64"));
    noSecrets(calls[0].body);
  });

  test("status and download: pending, bytes, url, and a token-shaped error", async () => {
    const mp4 = Buffer.from("mp4-bytes");
    const secretUrl = "https://ai-gateway.vercel.sh/v4/ai/video-model/content?token=super-secret-token";
    const { calls, fetchImpl } = recorder((url) => {
      if (url === MUSE_START_URL) return httpResult(202, { operation: { gatewayJobId: "job_abc" } });
      if (url === MUSE_STATUS_URL) {
        const n = calls.filter((c) => c.url === MUSE_STATUS_URL).length;
        return httpResult(200, n === 1
          ? { status: "pending" }
          : { status: "completed", videos: [{ type: "url", url: secretUrl, mediaType: "video/mp4" }] });
      }
      if (url === secretUrl) return httpResult(200, "", { bytes: mp4 });
      return httpResult(500, { error: { message: `nope ${GATEWAY_KEY}` } });
    });
    const muse = createMuseVideo({ apiKey: GATEWAY_KEY, fetchImpl });
    const id = (await muse.startJob(clipParams())).id;
    assert.equal((await muse.getJob(id)).status, "running");
    const done = await muse.getJob(id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.outputUri, secretUrl);
    const statusCall = calls.filter((c) => c.url === MUSE_STATUS_URL)[0];
    assert.deepEqual(statusCall.body, { operation: { gatewayJobId: "job_abc" } });
    assert.equal(statusCall.opts.headers.Authorization, `Bearer ${GATEWAY_KEY}`);
    const bytes = await muse.download(secretUrl);
    assert.equal(Buffer.compare(bytes, mp4), 0);
    const download = calls.at(-1);
    assert.equal(download.opts.method, "GET");
    assert.equal(download.opts.headers, undefined);
    const denied = createMuseVideo({
      apiKey: GATEWAY_KEY,
      fetchImpl: async () => httpResult(403, { error: { message: GATEWAY_KEY } }),
    });
    await assert.rejects(denied.download(secretUrl), (err) => {
      noSecrets(err.message);
      assert.match(err.message, /HTTP 403/);
      assert.equal(err.message.includes("super-secret-token"), false);
      assert.match(err.message, /video-model\/content/);
      return true;
    });
  });

  test("a gateway error body that contains the key is redacted", async () => {
    const muse = createMuseVideo({
      apiKey: GATEWAY_KEY,
      fetchImpl: async () => httpResult(500, { error: { message: `boom ${GATEWAY_KEY}` } }),
    });
    await assert.rejects(muse.startJob(clipParams()), (err) => {
      assert.match(err.message, /HTTP 500/);
      assert.match(err.message, /\[redacted\]/);
      noSecrets(err.message);
      return true;
    });
  });

  test("missing AI_GATEWAY_API_KEY throws before any request", () => {
    const fetchImpl = () => { throw new Error("network"); };
    assert.throws(() => createMuseVideo({ apiKey: "", fetchImpl }), (err) => {
      assert.match(err.message, /AI_GATEWAY_API_KEY is not set/);
      assert.match(err.message, /Nothing was sent or charged/);
      noSecrets(err.message);
      return true;
    });
    assert.throws(() => createMuseVideo({ apiKey: "   ", fetchImpl }), /AI_GATEWAY_API_KEY/);
  });
});

describe("fallback policy", () => {
  test("gemini model id stays Omni when VIDEO_MODEL names Muse", () => {
    assert.equal(geminiVideoModel({}), "gemini-omni-1.2-flash");
    assert.equal(geminiVideoModel({ VIDEO_MODEL: MUSE_VIDEO_MODEL }), "gemini-omni-1.2-flash");
    assert.equal(geminiVideoModel({ VIDEO_MODEL: "gemini-omni-9" }), "gemini-omni-9");
    assert.equal(buildBody(clipParams()).model, "gemini-omni-1.2-flash");
  });

  test("primary success does not call the gateway", async () => {
    const env = liveEnv();
    const { calls, fetchImpl } = recorder((url) => {
      if (url.includes("ai-gateway")) throw new Error("backup must not be called");
      return httpResult(200, { id: "int-1", status: "in_progress" });
    });
    const provider = createListingVideoProvider(env, { fetchImpl });
    const job = await provider.startJob(clipParams());
    assert.equal(job.status, "running");
    assert.equal(job.id, "int-1");
    assert.equal(job.provider, "gemini");
    assert.equal(job.model, "gemini-omni-1.2-flash");
    assert.equal(job.fallback, false);
    assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL]);
    assert.equal(calls[0].body.model, "gemini-omni-1.2-flash");
    assert.equal(calls[0].opts.headers["x-goog-api-key"], GEMINI_KEY);

    const made = handlerDeps(env, fetchImpl);
    const res = await start(made.deps);
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(res.body.provider, undefined);
    assert.equal(res.body.model, undefined);
    assert.equal(res.body.fallback, undefined);
    assert.equal(res.body.status, "running");
    const stored = JSON.parse(await made.redis.get(`lv:job:${res.body.job_id}`));
    assert.equal(stored.videoProvider, "gemini");
    assert.equal(stored.model, "gemini-omni-1.2-flash");
    assert.equal(stored.fallback, undefined);
    noSecrets(res.body);
    assert.ok(calls.every((c) => !c.url.includes("ai-gateway")));
  });

  test("primary 503, 429, and timeout fall back to Muse and the job records it", async () => {
    for (const fail of ["503", "429", "timeout"]) {
      const env = liveEnv();
      let museJobs = 0;
      const { calls, fetchImpl } = recorder((url) => {
        if (url.includes("generativelanguage")) {
          if (fail === "timeout") {
            const err = new Error("The operation was aborted due to timeout");
            err.name = "TimeoutError";
            throw err;
          }
          return httpResult(Number(fail), { error: { message: `down ${GATEWAY_KEY}` } });
        }
        if (url === MUSE_START_URL) {
          museJobs += 1;
          return httpResult(202, { operation: { gatewayJobId: `job_${fail}` } });
        }
        if (url === MUSE_STATUS_URL) {
          return httpResult(200, {
            status: "completed",
            videos: [{ type: "base64", data: Buffer.from("mp4").toString("base64"), mediaType: "video/mp4" }],
          });
        }
        throw new Error(`unexpected ${url}`);
      });
      const made = handlerDeps(env, fetchImpl);
      const res = await start(made.deps);
      assert.equal(res.statusCode, 202, `${fail} ${JSON.stringify(res.body)}`);
      assert.equal(res.body.provider, "muse");
      assert.equal(res.body.model, MUSE_VIDEO_MODEL);
      assert.equal(res.body.fallback, true);
      assert.equal(res.body.status, "running");
      noSecrets(res.body);
      const stored = JSON.parse(await made.redis.get(`lv:job:${res.body.job_id}`));
      assert.equal(stored.videoProvider, "muse");
      assert.equal(stored.model, MUSE_VIDEO_MODEL);
      assert.equal(stored.fallback, true);
      assert.match(stored.providerId, /^muse:/);
      noSecrets(stored);
      assert.equal(museJobs, 1);
      assert.ok(calls.some((c) => c.url === GEMINI_URL));
      assert.ok(calls.some((c) => c.url === MUSE_START_URL));
      const polled = await poll(made.deps, res.body.job_id);
      assert.equal(polled.body.status, "succeeded");
      assert.equal(polled.body.provider, "muse");
      assert.equal(polled.body.fallback, true);
      assert.match(polled.body.video_url, /^https:\/\/blob\.example\//);
      noSecrets(polled.body);
      assert.ok(calls.some((c) => c.url === MUSE_STATUS_URL));
    }
  });

  test("an upstream 400 is not sent to the backup", async () => {
    const { calls, fetchImpl } = recorder(() => httpResult(400, { error: { message: "bad prompt" } }));
    const provider = createListingVideoProvider(liveEnv(), { fetchImpl });
    await assert.rejects(provider.startJob(clipParams()), /HTTP 400/);
    assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL]);
  });

  test("missing AI_GATEWAY_API_KEY fails closed with a clear error", async () => {
    const env = liveEnv({ AI_GATEWAY_API_KEY: "" });
    const { calls, fetchImpl } = recorder((url) => {
      if (url.includes("ai-gateway")) throw new Error("gateway must not be called");
      return httpResult(503, { error: { message: `unavailable ${GEMINI_KEY}` } });
    });
    const provider = createListingVideoProvider(env, { fetchImpl });
    await assert.rejects(provider.startJob(clipParams()), (err) => {
      assert.match(err.message, /AI_GATEWAY_API_KEY is not set/);
      assert.match(err.message, /Nothing was sent to the backup/);
      noSecrets(err.message);
      return true;
    });
    assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL]);

    const made = handlerDeps(env, fetchImpl);
    const res = await start(made.deps);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, "provider_failed");
    assert.equal(res.body.refunded, true);
    assert.match(res.body.error, /AI_GATEWAY_API_KEY is not set/);
    noSecrets(res.body);

    const primary = liveEnv({ VIDEO_MODEL: MUSE_VIDEO_MODEL, AI_GATEWAY_API_KEY: "  ", GEMINI_API_KEY: "" });
    assert.equal(museIsPrimary(primary), true);
    assert.equal(videoProviderConfigured(primary), false);
    assert.match(videoProviderMissingMessage(primary), /AI_GATEWAY_API_KEY is not set/);
    assert.throws(() => createListingVideoProvider(primary, { fetchImpl: () => { throw new Error("network"); } }), (err) => {
      assert.match(err.message, /AI_GATEWAY_API_KEY is not set/);
      assert.match(err.message, /Nothing was sent or charged/);
      noSecrets(err.message);
      return true;
    });
    const blocked = makeDeps({ env: primary, providerKey: false });
    blocked.deps.providerMissingMessage = () => videoProviderMissingMessage(primary);
    blocked.deps.makeProvider = () => { throw new Error("must not build a provider"); };
    const denied = await start(blocked.deps);
    assert.equal(denied.statusCode, 503);
    assert.equal(denied.body.code, "provider_not_configured");
    assert.match(denied.body.error, /AI_GATEWAY_API_KEY is not set/);
    assert.match(denied.body.error, /Nothing was sent or charged/);
    noSecrets(denied.body);
    assert.equal(blocked.provider.calls.start, 0);
  });

  test("selecting meta/muse-video-2.0 uses the gateway and skips Gemini", async () => {
    const env = liveEnv({ VIDEO_MODEL: MUSE_VIDEO_MODEL, VIDEO_BACKUP_ENABLED: "0", GEMINI_API_KEY: "" });
    const { calls, fetchImpl } = recorder((url) => {
      if (url.includes("generativelanguage")) throw new Error("gemini must not be called");
      return httpResult(202, { operation: { gatewayJobId: "job_primary" } });
    });
    const made = handlerDeps(env, fetchImpl);
    const res = await start(made.deps);
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(res.body.provider, "muse");
    assert.equal(res.body.model, MUSE_VIDEO_MODEL);
    assert.equal(res.body.fallback, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, MUSE_START_URL);
    assert.equal(calls[0].opts.headers["ai-model-id"], MUSE_VIDEO_MODEL);
    noSecrets(res.body);
  });

  test("backup flag off does not call Muse when Gemini fails", async () => {
    const env = liveEnv({ VIDEO_BACKUP_ENABLED: "0", VIDEO_BACKUP_MODEL: "" });
    assert.equal(videoBackupActive(env), false);
    const { calls, fetchImpl } = recorder(() => httpResult(503, { error: { message: "down" } }));
    const provider = createListingVideoProvider(env, { fetchImpl });
    await assert.rejects(provider.startJob(clipParams()), /HTTP 503/);
    assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL]);
  });

  test("stub / non-live mode never calls the gateway and studio stubs stay stubs", async () => {
    const env = {
      AI_PROVIDERS_LIVE: "0",
      VIDEO_BACKUP_ENABLED: "1",
      VIDEO_BACKUP_MODEL: MUSE_VIDEO_MODEL,
      VIDEO_MODEL: MUSE_VIDEO_MODEL,
      AI_GATEWAY_API_KEY: GATEWAY_KEY,
      GEMINI_API_KEY: GEMINI_KEY,
    };
    assert.equal(museIsPrimary(env), false);
    assert.equal(videoBackupActive(env), false);
    const studio = createStudioProviders(env, { fetchImpl: () => { throw new Error("studio network"); } });
    assert.equal(studio.stub, true);
    assert.equal((await studio.synthesize({ text: "hello there friends", language: "en-US" })).provider, "stub");
    const { calls, fetchImpl } = recorder((url) => {
      if (url.includes("ai-gateway")) throw new Error("gateway must not be called");
      return httpResult(200, { id: "int-stub", status: "in_progress" });
    });
    const provider = createListingVideoProvider(env, { fetchImpl });
    const job = await provider.startJob(clipParams());
    assert.equal(job.provider, "gemini");
    assert.equal(job.model, "gemini-omni-1.2-flash");
    assert.equal(job.fallback, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_URL);
    assert.equal(calls[0].body.model, "gemini-omni-1.2-flash");
    const made = handlerDeps(env, fetchImpl);
    const res = await start(made.deps);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.provider, undefined);
    assert.equal(res.body.fallback, undefined);
    noSecrets(res.body);
  });

  test("a failed Gemini job starts Muse once, even when Muse then returns 500", async () => {
    const { calls, fetchImpl } = recorder((url) => {
      if (url.includes("generativelanguage")) return httpResult(200, { id: "int-fail", status: "failed", error: { message: "no video" } });
      return httpResult(500, { error: { message: "muse down" } });
    });
    const provider = createListingVideoProvider(liveEnv(), { fetchImpl });
    await assert.rejects(provider.startJob(clipParams()), (err) => {
      assert.equal(err.fallbackAttempted, true);
      assert.match(err.message, /also failed/);
      return true;
    });
    assert.equal(calls.filter((c) => c.url === GEMINI_URL).length, 1);
    assert.equal(calls.filter((c) => c.url === MUSE_START_URL).length, 1);
  });

  test("photos that would exceed the async start cap are hosted, not inlined", async () => {
    const big = Buffer.alloc(220 * 1024, 7);
    const hosted = "https://blob.example/listing-video/muse-ref.jpg";
    let uploads = 0;
    const { calls, fetchImpl } = recorder(() => httpResult(202, { operation: { gatewayJobId: "job_big" } }));
    const muse = createMuseVideo({
      apiKey: GATEWAY_KEY,
      fetchImpl,
      uploadImage: async (img) => { uploads += 1; assert.equal(img.bytes.length, big.length); return hosted; },
    });
    const inline = buildMuseStartBody(clipParams({ images: [{ bytes: big, mime_type: "image/jpeg" }] }));
    assert.ok(Buffer.byteLength(JSON.stringify(inline)) > MUSE_START_BODY_LIMIT);
    const job = await muse.startJob(clipParams({ images: [{ bytes: big, mime_type: "image/jpeg" }] }));
    assert.equal(job.id.startsWith("muse:"), true);
    assert.equal(uploads, 1);
    assert.equal(calls[0].body.inputReferences[0].type, "url");
    assert.equal(calls[0].body.inputReferences[0].url, hosted);
    assert.equal(calls[0].body.inputReferences[0].data, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(calls[0].body)) <= MUSE_START_BODY_LIMIT);
    const bare = createMuseVideo({
      apiKey: GATEWAY_KEY,
      fetchImpl: () => { throw new Error("network"); },
    });
    await assert.rejects(
      bare.startJob(clipParams({ images: [{ bytes: big, mime_type: "image/jpeg" }] })),
      (err) => /too large to send inline/.test(err.message) && /Nothing was sent/.test(err.message),
    );
  });

  test("360p previews are not sent to Muse, as primary or as backup", async () => {
    const { calls, fetchImpl } = recorder((url) => {
      if (url.includes("ai-gateway")) throw new Error("gateway must not be called");
      return httpResult(503, { error: { message: "down" } });
    });
    const backup = createListingVideoProvider(liveEnv(), { fetchImpl });
    await assert.rejects(backup.startJob(clipParams({ resolution: "360p" })), /HTTP 503/);
    assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL]);

    const primaryCalls = [];
    const primary = createMuseVideo({
      apiKey: GATEWAY_KEY,
      fetchImpl: async (url) => { primaryCalls.push(String(url)); return httpResult(202, { operation: { gatewayJobId: "nope" } }); },
    });
    await assert.rejects(primary.startJob(clipParams({ resolution: "360p" })), (err) => {
      assert.match(err.message, /only renders 720p/);
      assert.match(err.message, /Nothing was sent or charged/);
      return true;
    });
    assert.equal(primaryCalls.length, 0);
  });

  test("fallback classification", () => {
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    assert.equal(shouldFallbackToBackup(timeout), true);
    const rate = new Error("Gemini API POST /interactions returned HTTP 429: quota");
    rate.status = 502;
    assert.equal(shouldFallbackToBackup(rate), true);
    const down = new Error("Gemini API POST /interactions returned HTTP 503: unavailable");
    assert.equal(shouldFallbackToBackup(down), true);
    const bad = new Error("At least one image is required.");
    bad.status = 400;
    assert.equal(shouldFallbackToBackup(bad), false);
    const upstream400 = new Error("Gemini API POST /interactions returned HTTP 400: bad");
    upstream400.status = 502;
    assert.equal(shouldFallbackToBackup(upstream400), false);
  });
});
