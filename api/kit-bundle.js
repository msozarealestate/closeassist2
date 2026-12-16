// POST /api/kit-bundle { action, ... } — One-Click Listing Kit bundle.
//   store_originals -> store ONE original listing photo (the page sends one
//                      photo per request for Vercel's ~4.5 MB body limit)
//                      and return its Blob URL. (owner / active agent)
//   publish         -> signed, expiring public share page data: the video
//                      next to the ORIGINAL photos with an AI-disclosure
//                      banner. (owner / active agent)
// The video URL comes only from the caller's own finished job record
// (loadJob + ownership check), never from client input. A render that is
// still running, failed, or expired never blocks publishing — the share
// page shows the originals and "Video coming soon".
// Reading/revoking the link reuses GET/POST /api/present-share (its GET has
// no kind allowlist, so kind "kit-bundle" reads back with no change there).
import crypto from "node:crypto";
import { normalizeListing, ListingError } from "../lib/listing-facts.js";
import { createShare, MAX_SHARE_BYTES } from "../lib/share-store.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps as presentDeps } from "../lib/present-http.js";
import { storageConfig as videoStorageConfig, createBlobStore, loadJob } from "../lib/video-store.js";
import { getBranding, publicBranding } from "../lib/video-branding.js";
import {
  KitBundleError, validateOriginalPhoto, validateOriginals, clampBundleDays,
  buildBundlePresentation, disclosureLines, cleanKit, cleanAgent,
} from "../lib/kit-bundle.js";

export const config = { maxDuration: 60 };

export function createKitBundleHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const action = String(body.action || "");
    // Member-only for both actions: guests never store photos or publish.
    const account = await gate(req, res, deps, "member");
    if (!account) return;

    try {
      if (action === "store_originals") {
        const cfg = deps.blobConfig();
        if (!cfg.ok) return res.status(503).json({ error: "Photo storage isn't configured. Nothing was stored.", code: "storage_not_configured", missing: cfg.missing });
        const photo = validateOriginalPhoto(body.photo);
        const index = Number.isInteger(body.index) && body.index >= 0 && body.index < 10 ? body.index : 0;
        const safeAccount = String(account).replace(/[^A-Za-z0-9_-]/g, "_");
        const id = deps.newId ? deps.newId() : crypto.randomBytes(12).toString("base64url");
        const pathname = `kit-originals/${safeAccount}/${id}.${photo.ext}`;
        const url = await deps.makeBlob(cfg).putAsset(pathname, photo.bytes, photo.mime);
        return res.status(200).json({ url, index });
      }

      if (action === "publish") {
        const cfg = deps.storageConfig();
        if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
        const redis = deps.makeRedis(cfg);
        const listing = normalizeListing(body.listing || {});
        const lang = body.lang === "es" ? "es" : "en";
        const originals = validateOriginals(body.originals);

        // Video from the caller's own job record only. body.video_url and
        // friends are ignored on purpose.
        let videoUrl = "", videoStatus = "", videoHeld = false;
        if (body.job_id) {
          const job = await loadJob(redis, String(body.job_id));
          if (!job || job.account !== account) return res.status(404).json({ error: "No such video job.", code: "not_found" });
          videoStatus = job.status || "";
          const staged = !!(job.studio && job.studio.export_metadata && job.studio.export_metadata.virtually_staged);
          // A 360p preview draft is never a deliverable: publishing with a
          // preview job id falls back to "Video coming soon" + originals.
          if (job.kind !== "preview" && job.status === "succeeded" && job.videoUrl) {
            // A virtually staged clip without its burned-in label is held,
            // same rule as /api/video-studio publish.
            if (staged && !(job.studio && job.studio.composed_url)) videoHeld = true;
            else videoUrl = (job.studio && job.studio.composed_url) || job.videoUrl;
          }
        }

        const profile = await getBranding(redis, account).catch(() => null);
        const presentation = buildBundlePresentation({
          listing,
          kit: cleanKit(body.kit),
          lang,
          agent: cleanAgent(body.agent),
          branding: publicBranding(profile),
          originals,
          videoUrl,
          videoStatus,
          videoHeld,
          nowMs: deps.now(),
        });
        if (Buffer.byteLength(JSON.stringify(presentation)) > MAX_SHARE_BYTES) {
          return res.status(413).json({ error: "Too large to publish — use a smaller logo or headshot.", code: "too_large" });
        }
        const days = clampBundleDays(body.days);
        const out = await createShare(redis, {
          secret: deps.env.APP_SECRET, account, presentation, days, nowMs: deps.now(), newId: deps.newId,
        });
        const path = `/kit-share.html?view=${encodeURIComponent(out.token)}`;
        const host = String(req.headers.host || "");
        const link = host ? `https://${host}${path}` : path;
        return res.status(200).json({
          token: out.token, id: out.id, exp: out.exp, days, path,
          video_url: videoUrl, video_status: videoStatus, video_held: videoHeld,
          disclosure: disclosureLines(lang, link, listing),
        });
      }

      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof ListingError || err instanceof KitBundleError) {
        return res.status(err.status || 400).json({ error: err.message, code: err.code });
      }
      console.error("kit-bundle error", err && err.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}

export function defaultDeps(env = process.env) {
  return {
    ...presentDeps(env),
    blobConfig: () => videoStorageConfig(env),
    makeBlob: (cfg) => createBlobStore({ token: cfg.blobToken }),
    newId: undefined,
  };
}

export default async function handler(req, res) {
  try {
    return await createKitBundleHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("kit-bundle fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
