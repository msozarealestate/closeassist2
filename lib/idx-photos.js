// Mirror MRED listing photos into our own Vercel Blob storage for the public
// IDX page. MLS Grid MediaURLs are signed, expire in about an hour and must
// not be shown to browsers, so every photo the page shows is a copy we host.
// Only listings that pass isIdxDisplayable() are mirrored; copies of listings
// that leave the IDX set (sold, withdrawn, opted out, MlgCanView=false) are
// deleted on the next run.
import { readDisplayable, phKey, PH_SET, MAX_PHOTOS, clearDisplayCache } from "./idx-public.js";
import { MlsError } from "./mls-grid.js";

const parse = (r) => { if (!r) return null; try { return typeof r === "string" ? JSON.parse(r) : r; } catch { return null; } };

export function createIdxBlob({ token }) {
  return {
    async putImage(pathname, bytes, contentType) {
      const { put } = await import("@vercel/blob");
      const r = await put(pathname, bytes, { access: "public", contentType, token, addRandomSuffix: true, cacheControlMaxAge: 86400 });
      return r.url;
    },
    async del(urls) {
      if (!urls || !urls.length) return;
      const { del } = await import("@vercel/blob");
      await del(urls, { token });
    },
  };
}

// MLS Grid Media records -> ordered photo URLs (images only).
export function pickMedia(media, max = MAX_PHOTOS) {
  return (Array.isArray(media) ? media : [])
    .filter((m) => m && m.MediaURL && !/video|virtual tour|document|floor ?plan pdf/i.test(String(m.MediaCategory || "")))
    .filter((m) => !m.MediaType || /^(jpe?g|png|webp|image)/i.test(String(m.MediaType)))
    .sort((a, b) => (Number(a.Order) || 0) - (Number(b.Order) || 0))
    .slice(0, max)
    .map((m) => m.MediaURL);
}

const extOf = (t) => (t === "image/png" ? "png" : t === "image/webp" ? "webp" : "jpg");

// One bounded run. -> { mirrored, photos, pruned, pending, errors }
export async function mirrorPhotos({ client, redis, blob, zips, maxListings = 3, maxPhotos = MAX_PHOTOS, maxPrune = 50, nowMs = Date.now() }) {
  if (!client || !blob) throw new MlsError("Photo mirroring needs MLS Grid and Blob storage.", 503, "idx_photos_not_configured");
  const recs = await readDisplayable(redis, zips);
  const live = new Set(recs.map((x) => x.key));
  let pruned = 0, mirrored = 0, photos = 0;
  const errors = [];

  // 1) delete copies of listings that are no longer displayable
  for (const key of (await redis.smembers(PH_SET)).slice(0, 5000)) {
    if (pruned >= maxPrune) break;
    if (live.has(key)) continue;
    const rec = parse(await redis.get(phKey(key)));
    try { if (rec && rec.urls) await blob.del(rec.urls); } catch (e) { errors.push(`del ${key}: ${e && e.message}`); continue; }
    await redis.del(phKey(key));
    await redis.srem(PH_SET, key);
    pruned++;
  }

  // 2) copy photos for listings that have none yet, or whose photos changed
  const todo = recs.filter((x) => (x.c.photosCount ?? 1) > 0 && (!x.photoRec || (x.c.photosTs && x.photoRec.ts !== x.c.photosTs)));
  for (const x of todo.slice(0, maxListings)) {
    try {
      const rec = await client.lookupMedia(x.c.listingId);
      if (!rec) continue;
      const urls = [];
      let i = 0;
      for (const src of pickMedia(rec.Media, maxPhotos)) {
        const img = await client.getImage(src);
        urls.push(await blob.putImage(`idx/${x.key}/${String(i++).padStart(2, "0")}.${extOf(img.contentType)}`, img.bytes, img.contentType));
      }
      const old = x.photoRec && x.photoRec.urls;
      await redis.set(phKey(x.key), JSON.stringify({ ts: rec.PhotosChangeTimestamp || x.c.photosTs || null, urls, at: nowMs }));
      await redis.sadd(PH_SET, x.key);
      if (old && old.length) { try { await blob.del(old); } catch (e) { errors.push(`del old ${x.key}: ${e && e.message}`); } }
      mirrored++; photos += urls.length;
    } catch (e) {
      if (e instanceof MlsError && e.status === 429) { errors.push(e.code); break; }   // budget/backoff: stop this run
      errors.push(`${x.c.listingId}: ${(e && e.message) || e}`.slice(0, 200));
    }
  }
  if (mirrored || pruned) clearDisplayCache();
  return { mirrored, photos, pruned, pending: Math.max(0, todo.length - mirrored), errors };
}
