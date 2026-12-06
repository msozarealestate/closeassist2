// POST /api/mls-sync — owner-only, manual "pull the next batch" for the
// local MRED replica (MLS Grid is replication-only). Each call makes at most
// a few throttled requests and saves where it stopped.
// Vercel Cron also hits this path twice a day (IDX Rule 11: refresh at least every 12 hours) (see vercel.json "crons") with
// a GET carrying Authorization: Bearer <redacted> — that path skips the app
// session gate and pulls more pages per run, so the initial import finishes
// in days instead of months of manual clicks.
import { MLS_NOT_CONFIGURED, MlsError, syncRun, getSyncState, describeDrops } from "../lib/mls-grid.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps } from "../lib/present-http.js";
import { idxPhotoSyncEnabled } from "../lib/idx-public.js";
import { mirrorPhotos, createIdxBlob } from "../lib/idx-photos.js";

export const config = { maxDuration: 300 };

// Pages per scheduled run (manual owner runs keep the mls-grid default of 3).
export const CRON_PAGES = 40;
// Listings whose photos get copied to Blob per run (public IDX page only;
// runs only when IDX_PHOTO_SYNC or IDX_PUBLIC_ENABLED is on).
export const CRON_PHOTO_LISTINGS = 15;
export const MANUAL_PHOTO_LISTINGS = 3;

async function runPhotos(deps, { client, redis, zips, maxListings }) {
  const env = deps.env || process.env;
  if (!idxPhotoSyncEnabled(env)) return null;
  const blob = deps.makeIdxBlob ? deps.makeIdxBlob() : null;
  if (!blob) return { skipped: "blob_not_configured" };
  try {
    return await mirrorPhotos({ client, redis, blob, zips, maxListings, nowMs: deps.now ? deps.now() : Date.now() });
  } catch (err) {
    console.error("idx photo mirror", err && err.message);
    return { error: (err && err.code) || "error" };
  }
}

export function cronAuthorized(req, env) {
  const secret = env && env.CRON_SECRET;
  if (!secret) return false;
  const auth = req.headers && req.headers.authorization;
  return typeof auth === "string" && auth === ("Bearer " + secret);
}

export function createMlsSyncHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    const isCron = cronAuthorized(req, deps.env || process.env);
    let body = {};
    if (!isCron) {
      if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
      body = readBody(req) || {};
      const account = await gate(req, res, deps, "owner");
      if (!account) return;
    }
    const m = deps.mlsConfig();
    if (!m.ok) return res.status(503).json({ error: MLS_NOT_CONFIGURED, code: "mls_not_configured" });
    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: PRESENT_NOT_CONFIGURED, code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);
    try {
      if (body.action === "status") return res.status(200).json({ state: await getSyncState(redis), zips: m.zips });
      // Owner-only: start the import over (keeps the records we have and
      // overwrites them as pages arrive) so older records pick up fields
      // added later, e.g. the IDX display fields. Spread over several runs.
      if (body.action === "reimport") {
        const st = await getSyncState(redis);
        await redis.set("mls:state", JSON.stringify({ ...st, phase: "initial", next: null, cursor: null, reimportAt: deps.now ? deps.now() : Date.now() }));
        return res.status(200).json({ ok: true, phase: "initial" });
      }
      const client = deps.makeMlsClient(m, redis);
      if (body.action === "photos") {
        const photos = await runPhotos(deps, { client, redis, zips: m.zips, maxListings: MANUAL_PHOTO_LISTINGS });
        return res.status(200).json({ photos: photos || { skipped: "idx_photo_sync_off" } });
      }
      const out = await syncRun({ client, redis, zips: m.zips, now: deps.now, ...(isCron ? { pages: CRON_PAGES, budgetMs: 240000 } : {}) });
      const photos = isCron ? await runPhotos(deps, { client, redis, zips: m.zips, maxListings: CRON_PHOTO_LISTINGS }) : null;
      return res.status(200).json({ fetched: out.fetched, kept: out.kept, removed: out.removed, phase: out.state.phase, more: !!out.state.next, total: out.state.count, dropped: out.dropped, zipHits: out.zipHits, noIdx: out.noIdx, seen: out.seen, through: out.state.cursor, summary: describeDrops(out), ...(photos ? { photos } : {}) });
    } catch (err) {
      if (err instanceof MlsError) return res.status(err.status).json({ error: err.message, code: err.code });
      throw err;
    }
  };
}

export default async function handler(req, res) {
  try {
    const env = process.env;
    return await createMlsSyncHandler({
      ...defaultDeps(env),
      makeIdxBlob: () => (env.BLOB_READ_WRITE_TOKEN ? createIdxBlob({ token: env.BLOB_READ_WRITE_TOKEN }) : null),
    })(req, res);
  } catch (err) {
    console.error("mls-sync fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}

