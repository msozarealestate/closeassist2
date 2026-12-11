// POST /api/mls-sync — owner-only, manual "pull the next batch" for the
// local MRED replica (MLS Grid is replication-only). Each call makes at most
// a few throttled requests and saves where it stopped.
// Vercel Cron hits this path hourly (see vercel.json "crons") with
// Authorization: Bearer <CRON_SECRET> — that path skips the app session gate.
// IDX Rule 11 only requires a refresh every 12 hours; hourly is faster and
// stays well under MLS Grid's published caps (2 rps, 7,200/hour, 40,000/24h,
// 4 GB/hour). Our client already caps itself at ~1.6 rps, 6,000/hour, 35,000/day.
// Catch-up (initial import, or cursor > 2 days behind): 80 pages, $top 2000,
// 270s budget. Once caught up: 12 pages. 80 req/hour and 1,920/day is about
// 13% of our hourly cap and 5.5% of our daily cap.
import { MLS_NOT_CONFIGURED, MlsError, syncRun, getSyncState, describeDrops, isCatchingUp, expandSyncZips, storeComp, getBackfillState, startBackfill, backfillRun, BACKFILL_DEFAULT_DAYS, IDX_SET, IDX_SEEDED_KEY, rebuildIdxIndex } from "../lib/mls-grid.js";
import { PRESENT_NOT_CONFIGURED } from "../lib/present-redis.js";
import { setCors, gate, readBody, defaultDeps } from "../lib/present-http.js";
import { idxPhotoSyncEnabled, idxMapEnabled, readDisplayable } from "../lib/idx-public.js";
import { mirrorPhotos, createIdxBlob } from "../lib/idx-photos.js";
import { geocodeBatch, geoKey, GEO_MISS_TTL_MS } from "../lib/geocode.js";

export const config = { maxDuration: 300 };

// Pages per scheduled run once the replica is caught up.
export const CRON_PAGES = 12;
// Harder pull while the initial import is still running (or the cursor is
// more than two days behind). Fits the 300s function budget: a 40-page run
// of 1,000-record pages took ~117s in production on 2026-12-07.
export const CATCHUP_PAGES = 80;
export const CATCHUP_BUDGET_MS = 270000;
export const CATCHUP_TOP = 2000;
export const MANUAL_PAGES = 20;

export function cronRunOptions(st, now = Date.now()) {
  if (isCatchingUp(st, now)) return { pages: CATCHUP_PAGES, budgetMs: CATCHUP_BUDGET_MS, top: CATCHUP_TOP };
  return { pages: CRON_PAGES, budgetMs: 120000 };
}
// Listings whose photos get copied to Blob per run (public IDX page only;
// runs only when IDX_PHOTO_SYNC or IDX_PUBLIC_ENABLED is on).
export const CRON_PHOTO_LISTINGS = 15;
export const MANUAL_PHOTO_LISTINGS = 3;
// Listings geocoded per run for the IDX map (the MLS feed sends no
// coordinates; see lib/geocode.js). Only runs while IDX_MAP_ENABLED is on.
export const CRON_GEO_LIMIT = 40;
export const MANUAL_GEO_LIMIT = 150;

async function runGeocode(deps, { redis, zips, limit }) {
  const env = deps.env || process.env;
  if (!idxMapEnabled(env)) return null;
  try {
    const recs = await readDisplayable(redis, zips);
    return await geocodeBatch({ redis, recs, fetchImpl: deps.fetchImpl, nowMs: deps.now ? deps.now() : Date.now(), limit });
  } catch (err) {
    console.error("idx geocode", err && err.message);
    return { error: (err && err.code) || "error" };
  }
}

export const CRON_REFETCH_LIMIT = 25;
export const MANUAL_REFETCH_LIMIT = 60;

// The feed leaves UnparsedAddress empty, so most replica records have no
// street address to geocode. Refetch address-less displayable listings one
// by one (the lookup selects the street parts), store them back, then run
// the geocode batch over the refreshed set. A refetch that still returns
// no address earns the geo miss marker, so it is retried monthly at most.
async function runGeoPin(deps, { client, redis, zips, refetchLimit, geoLimit }) {
  const env = deps.env || process.env;
  if (!idxMapEnabled(env)) return null;
  try {
    const nowMs = deps.now ? deps.now() : Date.now();
    let recs = await readDisplayable(redis, zips);
    const lacking = recs.filter((x) => !String(x.c.address || "").trim());
    let refetched = 0, refetchTried = 0, refetchErrors = 0;
    if (lacking.length && client && client.lookupListing) {
      const stored = await redis.mget(lacking.map((x) => geoKey(x.key)));
      const targets = [];
      lacking.forEach((x, i) => {
        let g = null;
        try { g = stored[i] ? JSON.parse(stored[i]) : null; } catch { g = null; }
        if (g && g.miss && nowMs - (Number(g.at) || 0) < GEO_MISS_TTL_MS) return;
        if (targets.length < refetchLimit) targets.push(x);
      });
      for (const x of targets) {
        refetchTried++;
        try {
          const comp = await client.lookupListing(x.c.listingId || x.key);
          if (comp && String(comp.address || "").trim()) { await storeComp(redis, comp); refetched++; }
          else await redis.set(geoKey(x.key), JSON.stringify({ miss: true, at: nowMs }));
        } catch { refetchErrors++; }
      }
      if (refetched) recs = await readDisplayable(redis, zips);
    }
    const geo = await geocodeBatch({ redis, recs, fetchImpl: deps.fetchImpl, nowMs, limit: geoLimit });
    return { refetched, refetchTried, refetchErrors, geo };
  } catch (err) {
    console.error("idx geopin", err && err.message);
    return { error: (err && err.code) || "error" };
  }
}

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
      if (body.action === "status") {
        const state = await getSyncState(redis);
        return res.status(200).json({
          state, zips: m.zips, zipPrefixes: m.zipPrefixes || [],
          startDays: m.startDays, catchupAfter: m.catchupAfter || null,
          catchingUp: isCatchingUp(state),
          backfill: await getBackfillState(redis),
          idxIndex: (await redis.smembers(IDX_SET)).length,
        });
      }
      // Owner-only: start the import over (keeps the records we have and
      // overwrites them as pages arrive) so older records pick up fields
      // added later, e.g. the IDX display fields. Spread over several runs.
      if (body.action === "reimport") {
        const st = await getSyncState(redis);
        await redis.set("mls:state", JSON.stringify({ ...st, phase: "initial", next: null, cursor: null, reimportAt: deps.now ? deps.now() : Date.now() }));
        return res.status(200).json({ ok: true, phase: "initial" });
      }
      const client = deps.makeMlsClient(m, redis);
      // Owner-only: reseed the public-IDX displayable index from the replica
      // (no MLS Grid calls). Needed once for records loaded before the
      // index existed; applyRecords keeps it current after that.
      if (body.action === "idxindex") {
        const zips = await expandSyncZips(redis, m.zips, m.zipPrefixes || []);
        return res.status(200).json({ idxIndex: await rebuildIdxIndex(redis, zips) });
      }
      // Owner-only: targeted backfill — replay a bounded modification window
      // to load areas the initial import missed (replication alone never
      // delivers unmodified existing listings). Starts fresh unless
      // {continue:true} resumes the active one; the hourly cron keeps
      // running it until done. Never touches the replication cursor.
      if (body.action === "backfill") {
        let bf = await getBackfillState(redis);
        if (!body.continue || !bf || !bf.active) {
          bf = await startBackfill(redis, { days: body.days || BACKFILL_DEFAULT_DAYS, now: deps.now });
        }
        if (body.startOnly) return res.status(200).json({ backfill: bf, started: true });
        const out = await backfillRun({
          client, redis, zips: m.zips, zipPrefixes: m.zipPrefixes || [],
          pages: CATCHUP_PAGES, budgetMs: 120000, top: CATCHUP_TOP, now: deps.now,
        });
        return res.status(200).json({ backfill: out ? out.state : bf, fetched: out ? out.fetched : 0, kept: out ? out.kept : 0, removed: out ? out.removed : 0 });
      }
      if (body.action === "photos") {
        const photos = await runPhotos(deps, { client, redis, zips: await expandSyncZips(redis, m.zips, m.zipPrefixes || []), maxListings: MANUAL_PHOTO_LISTINGS });
        return res.status(200).json({ photos: photos || { skipped: "idx_photo_sync_off" } });
      }
      // Owner-only: geocode the next batch of displayable listings that the
      // MLS feed left without coordinates, so the IDX map can pin them.
      if (body.action === "geocode") {
        const geo = await runGeocode(deps, { redis, zips: await expandSyncZips(redis, m.zips, m.zipPrefixes || []), limit: MANUAL_GEO_LIMIT });
        return res.status(200).json({ geo: geo || { skipped: "idx_map_off" } });
      }
      // Owner-only: refetch address-less listings (the feed sends no
      // UnparsedAddress) and geocode what comes back — the full pin pipeline.
      if (body.action === "geopin") {
        const geopin = await runGeoPin(deps, { client, redis, zips: await expandSyncZips(redis, m.zips, m.zipPrefixes || []), refetchLimit: MANUAL_REFETCH_LIMIT, geoLimit: MANUAL_GEO_LIMIT });
        return res.status(200).json({ geopin: geopin || { skipped: "idx_map_off" } });
      }
      const st0 = await getSyncState(redis);
      const runOpts = isCron ? cronRunOptions(st0, deps.now ? deps.now() : Date.now()) : { pages: MANUAL_PAGES };
      const out = await syncRun({
        client, redis, zips: m.zips, zipPrefixes: m.zipPrefixes || [], now: deps.now,
        initialSinceDays: m.startDays, catchupAfter: m.catchupAfter || null,
        ...runOpts,
      });
      // An active backfill rides the cron after the normal replication pass
      // (which stays first so freshness never waits on the backfill).
      let backfill = null;
      if (isCron && !(await redis.get(IDX_SEEDED_KEY))) {
        // Index not seeded yet (records predate it, or an earlier seed
        // only partially landed): rebuild from the replica so the public
        // search can see every synced area. Flag set only on completion.
        try { await rebuildIdxIndex(redis, await expandSyncZips(redis, m.zips, m.zipPrefixes || [])); }
        catch (err) { console.error("mls-idx-index", err && err.message); }
      }
      if (isCron) {
        const bf = await getBackfillState(redis);
        if (bf && bf.active) {
          try {
            backfill = await backfillRun({
              client, redis, zips: m.zips, zipPrefixes: m.zipPrefixes || [],
              pages: CATCHUP_PAGES, budgetMs: 120000, top: CATCHUP_TOP, now: deps.now,
            });
          } catch (err) { console.error("mls-backfill", err && err.message); backfill = { error: (err && err.code) || "error" }; }
        }
      }
      const photos = isCron ? await runPhotos(deps, { client, redis, zips: await expandSyncZips(redis, m.zips, m.zipPrefixes || []), maxListings: CRON_PHOTO_LISTINGS }) : null;
      const geo = isCron ? await runGeoPin(deps, { client, redis, zips: await expandSyncZips(redis, m.zips, m.zipPrefixes || []), refetchLimit: CRON_REFETCH_LIMIT, geoLimit: CRON_GEO_LIMIT }) : null;
      const jumped = out.jumped;
      const jumpNote = jumped ? ` Jumped cursor from ${jumped.from || "(start)"} to ${jumped.to} (MLSGRID_SYNC_CATCHUP_AFTER); existing records were kept.` : "";
      return res.status(200).json({ fetched: out.fetched, kept: out.kept, removed: out.removed, phase: out.state.phase, more: !!out.state.next, total: out.state.count, dropped: out.dropped, zipHits: out.zipHits, noIdx: out.noIdx, seen: out.seen, through: out.state.cursor, jumped: jumped || null, summary: describeDrops(out) + jumpNote, ...(photos ? { photos } : {}), ...(geo ? { geo } : {}), ...(backfill ? { backfill: backfill.state || backfill } : {}) });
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

