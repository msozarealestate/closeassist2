// POST /api/slide-tour — Quick Slide Tour: 3–12 listing photos -> one silent
// 1080p Ken Burns MP4, rendered in a Vercel Sandbox (~$0.01, no AI video model).
// Member-gated with the same x-app-token / x-app-client pattern as /api/video
// (owner, plus agent accounts when VIDEO_ALLOW_AGENTS=1; guests are rejected).
// The finished MP4 is stored in Vercel Blob; fails closed with 503 when Blob
// storage or the Sandbox switch is not configured. Nothing is charged here.
import { setCors, gateVideo, defaultDeps } from "../lib/video-http.js";
import { STORAGE_NOT_CONFIGURED } from "../lib/video-store.js";
import { sniffImageType } from "../lib/video-validate.js";
import { getBranding, publicBranding } from "../lib/video-branding.js";
import {
  planSlideTour, createSlideTourRenderer, SlideTourError,
  SLIDE_MIN_PHOTOS, SLIDE_MAX_PHOTOS,
} from "../lib/slide-tour.js";

export const config = { maxDuration: 120 };

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;      // client resizes to 1600 px JPEG first
const MAX_TOTAL_BYTES = 3.2 * 1024 * 1024;    // stays under Vercel's ~4.5 MB body limit
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp"];
// SSRF guard: URL photos may only come from our own Vercel Blob store.
const BLOB_HOST = /^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$/i;

export function isAllowedPhotoUrl(value) {
  try {
    const u = new URL(String(value || ""));
    return u.protocol === "https:" && BLOB_HOST.test(u.hostname);
  } catch { return false; }
}

function decodePhoto(item, index) {
  const n = index + 1;
  let b64 = item && typeof item === "object" ? (item.data || item.dataUrl || "") : item;
  if (typeof b64 !== "string" || !b64) throw new SlideTourError(`Photo ${n} is empty.`, "bad_image");
  const declared = /^data:(image\/[a-z]+);base64,/i.exec(b64);
  if (declared && !ALLOWED_MIME.includes(declared[1].toLowerCase())) {
    throw new SlideTourError(`Photo ${n} must be a JPEG, PNG, or WebP image.`, "bad_image_type");
  }
  const comma = b64.indexOf(",");
  if (b64.startsWith("data:") && comma > 0) b64 = b64.slice(comma + 1);
  if (b64.length > Math.ceil(MAX_PHOTO_BYTES * 4 / 3) + 8) {
    throw new SlideTourError(`Photo ${n} is too large. Photos are resized in the browser before upload.`, "image_too_large");
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new SlideTourError(`Photo ${n} is not valid image data.`, "bad_image");
  const bytes = Buffer.from(b64, "base64");
  return checkBytes(bytes, n);
}

function checkBytes(bytes, n) {
  if (!bytes || !bytes.length) throw new SlideTourError(`Photo ${n} is empty.`, "bad_image");
  if (bytes.length > MAX_PHOTO_BYTES) {
    throw new SlideTourError(`Photo ${n} is too large. Photos are resized in the browser before upload.`, "image_too_large");
  }
  const mime = sniffImageType(bytes);
  if (!mime || !ALLOWED_MIME.includes(mime)) {
    throw new SlideTourError(`Photo ${n} must be a JPEG, PNG, or WebP image.`, "bad_image_type");
  }
  return bytes;
}

export function createSlideTourHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const account = gateVideo(req, res, deps);
    if (!account) return;
    if (account === "guest") {
      return res.status(403).json({ error: "Quick Slide Tour is for signed-in members only.", code: "member_only" });
    }

    const cfg = deps.storageConfig();
    if (!cfg.ok || !cfg.blobToken) {
      return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured", missing: cfg.missing });
    }
    const renderer = deps.renderer || createSlideTourRenderer(deps.env);
    if (!renderer.live) {
      return res.status(503).json({
        error: "Quick Slide Tour is not switched on yet. The owner must set SLIDE_TOUR_SANDBOX_LIVE=1. Nothing was rendered or charged.",
        code: "slide_tour_off",
      });
    }

    let body;
    try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
    catch { return res.status(400).json({ error: "Bad request body.", code: "bad_body" }); }
    if (!body || typeof body !== "object") return res.status(400).json({ error: "Bad request body.", code: "bad_body" });

    try {
      const list = Array.isArray(body.photos) ? body.photos : [];
      if (list.length < SLIDE_MIN_PHOTOS || list.length > SLIDE_MAX_PHOTOS) {
        throw new SlideTourError(`Use ${SLIDE_MIN_PHOTOS} to ${SLIDE_MAX_PHOTOS} photos for a slide tour.`, "bad_photo_count");
      }
      const photoBytes = [];
      let total = 0;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        let bytes;
        if (item && typeof item === "object" && item.url) {
          if (!isAllowedPhotoUrl(item.url)) {
            throw new SlideTourError(`Photo ${i + 1} must be uploaded or come from CloseAssist storage.`, "bad_photo_url");
          }
          bytes = checkBytes(await deps.fetchBytes(item.url), i + 1);
        } else {
          bytes = decodePhoto(item, i);
        }
        total += bytes.length;
        if (total > MAX_TOTAL_BYTES) {
          throw new SlideTourError("These photos are too large together. Remove one and try again.", "payload_too_large");
        }
        photoBytes.push(bytes);
      }

      const includeSlate = body.includeSlate === true || body.include_slate === true;
      let branding = null;
      if (includeSlate) {
        branding = publicBranding(await getBranding(deps.makeRedis(cfg), account));
        if (!branding || (!branding.name && !branding.brokerage)) {
          throw new SlideTourError("Save your brand in the My brand tab first, or turn the end slate off.", "slate_needs_brand");
        }
      }

      const plan = planSlideTour({
        photos: photoBytes,
        aspectRatio: body.aspectRatio || body.aspect_ratio || "16:9",
        secondsPerPhoto: body.secondsPerPhoto ?? body.seconds_per_photo ?? undefined,
        includeSlate,
        branding,
      });
      const mp4 = await renderer.render({ plan, photoBytes, branding });
      const blob = deps.makeBlob(cfg);
      const pathname = `slide-tours/${account}/${deps.newId()}.mp4`;
      const url = blob.putAsset
        ? await blob.putAsset(pathname, mp4, "video/mp4")
        : await blob.putVideo(pathname, mp4);
      return res.status(200).json({
        ok: true,
        url,
        durationSeconds: plan.durationSeconds,
        width: plan.width,
        height: plan.height,
        fps: plan.fps,
        photoCount: plan.photoCount,
        estimatedCostUsd: plan.estimatedCostUsd,
      });
    } catch (err) {
      if (err instanceof SlideTourError) {
        return res.status(err.status || 400).json({ error: err.message, code: err.code });
      }
      return res.status(502).json({ error: "The slide tour could not be made. Nothing was charged.", code: "render_failed" });
    }
  };
}

export default createSlideTourHandler({ ...defaultDeps(), renderer: createSlideTourRenderer() });
