// One-Click Listing Kit bundle tests. No network, no paid calls: in-memory
// Redis + fake Blob, same fakes as the other suites.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createKitBundleHandler } from "../api/kit-bundle.js";
import { createShareHandler } from "../api/present-share.js";
import {
  DISCLOSURE, disclosureLines, validateOriginalPhoto, validateOriginals,
  isStoredOriginalUrl, clampBundleDays, buildBundlePresentation, KitBundleError,
} from "../lib/kit-bundle.js";
import { normalizeListing } from "../lib/listing-facts.js";
import { SAMPLE_LISTING, templateKit } from "../lib/launch-kit.js";
import { saveJob } from "../lib/video-store.js";
import { presentDeps, tokenFor, addAgent, call } from "./present-helpers.js";
import { JPEG, PNG, WEBP, GIF, guestToken, ownerToken } from "./helpers.js";

const BLOB = (n) => `https://store123.public.blob.vercel-storage.com/kit-originals/owner/photo${n}-abc.jpg`;
const listing = () => normalizeListing(SAMPLE_LISTING);

function kitDeps({ storageOk = true, blobOk = true } = {}) {
  const { deps, redis } = presentDeps({ storageOk });
  const uploads = [];
  deps.blobConfig = () => (blobOk
    ? { ok: true, missing: [], redisUrl: "x", redisToken: "x", blobToken: "x" }
    : { ok: false, missing: ["BLOB_READ_WRITE_TOKEN"] });
  deps.makeBlob = () => ({
    putAsset: async (pathname, bytes, contentType) => {
      uploads.push({ pathname, bytes, contentType });
      return `https://store123.public.blob.vercel-storage.com/${pathname}`;
    },
  });
  let n = 0;
  deps.newId = () => `id${String(++n).padStart(14, "0")}`;
  return { deps, redis, uploads, handler: createKitBundleHandler(deps) };
}
const publishBody = (over = {}) => ({
  action: "publish", listing: SAMPLE_LISTING, lang: "en",
  kit: templateKit(listing(), "en"), originals: [BLOB(1), BLOB(2)], days: 30, ...over,
});

// ---------- pure helpers ----------
test("disclosure text EN + ES, social + MLS lines pass the checkers", () => {
  assert.match(DISCLOSURE.en.banner, /generated with AI from the listing photos/);
  assert.match(DISCLOSURE.en.banner, /original photos below/);
  assert.match(DISCLOSURE.es.banner, /generado con IA/);
  assert.match(DISCLOSURE.es.banner, /fotos originales/);
  for (const lang of ["en", "es"]) {
    const lines = disclosureLines(lang, "https://closeassist.app/kit-share.html?view=abc.def.ghi", listing());
    assert.match(lines.social, lang === "es" ? /^Video generado con IA\. Fotos originales: https:/ : /^AI-generated video\. Original photos: https:/);
    assert.deepEqual(lines.flags.social, [], lang);
    assert.deepEqual(lines.flags.mls, [], lang);
  }
});

test("photo validation: magic bytes decide, size capped", () => {
  assert.equal(validateOriginalPhoto(JPEG.toString("base64")).mime, "image/jpeg");
  assert.equal(validateOriginalPhoto("data:image/png;base64," + PNG.toString("base64")).ext, "png");
  assert.equal(validateOriginalPhoto(WEBP.toString("base64")).mime, "image/webp");
  // Declared JPEG but really a GIF: rejected.
  assert.throws(() => validateOriginalPhoto("data:image/jpeg;base64," + GIF.toString("base64")),
    (e) => e instanceof KitBundleError && e.code === "bad_photo_type");
  assert.throws(() => validateOriginalPhoto(""), (e) => e.code === "bad_photo");
  assert.throws(() => validateOriginalPhoto("!!!not-base64!!!"), (e) => e.code === "bad_photo");
  const big = Buffer.concat([JPEG, Buffer.alloc(3 * 1024 * 1024, 1)]);
  assert.throws(() => validateOriginalPhoto(big.toString("base64")), (e) => e.code === "photo_too_large");
});

test("originals validation: non-empty, max 10, stored URLs only, deduped in order", () => {
  assert.throws(() => validateOriginals([]), (e) => e.code === "no_originals");
  assert.throws(() => validateOriginals(undefined), (e) => e.code === "no_originals");
  assert.throws(() => validateOriginals(Array.from({ length: 11 }, (_, i) => BLOB(i))), (e) => e.code === "too_many_originals");
  assert.throws(() => validateOriginals(["https://evil.example/photo.jpg"]), (e) => e.code === "bad_original_url");
  assert.throws(() => validateOriginals(["http://store123.public.blob.vercel-storage.com/x.jpg"]), (e) => e.code === "bad_original_url");
  assert.deepEqual(validateOriginals([BLOB(2), BLOB(1), BLOB(2)]), [BLOB(2), BLOB(1)]);
  assert.equal(isStoredOriginalUrl(BLOB(1)), true);
  assert.equal(isStoredOriginalUrl("javascript:alert(1)"), false);
});

test("days clamp: default 30, max 90", () => {
  assert.equal(clampBundleDays(undefined), 30);
  assert.equal(clampBundleDays(0), 30);
  assert.equal(clampBundleDays(7), 7);
  assert.equal(clampBundleDays(365), 90);
});

test("presentation builder: MLS description unaltered, disclosure + originals carried", () => {
  const kit = templateKit(listing(), "es");
  const p = buildBundlePresentation({
    listing: listing(), kit, lang: "es", originals: [BLOB(1)], videoUrl: "", videoStatus: "running", nowMs: 0,
  });
  assert.equal(p.kind, "kit-bundle");
  assert.equal(p.description, kit.mls);
  assert.equal(p.disclosure, DISCLOSURE.es.banner);
  assert.deepEqual(p.originals, [BLOB(1)]);
  assert.equal(p.video_url, "");
  assert.equal(p.video_status, "running");
});

// ---------- store_originals ----------
test("store_originals: member stores one photo, gets a Blob URL", async () => {
  const { handler, uploads } = kitDeps();
  const res = await call(handler, { body: { action: "store_originals", index: 0, photo: "data:image/jpeg;base64," + JPEG.toString("base64") } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body.url, /^https:\/\/store123\.public\.blob\.vercel-storage\.com\/kit-originals\/owner\//);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].contentType, "image/jpeg");
});

test("store_originals: guest and no-token are refused, nothing stored", async () => {
  const { handler, uploads } = kitDeps();
  const body = { action: "store_originals", photo: JPEG.toString("base64") };
  assert.equal((await call(handler, { token: guestToken(), body })).statusCode, 403);
  assert.equal((await call(handler, { token: null, body })).statusCode, 401);
  assert.equal(uploads.length, 0);
});

test("store_originals: fails closed 503 without Blob storage; bad photo 400", async () => {
  const off = kitDeps({ blobOk: false });
  const res = await call(off.handler, { body: { action: "store_originals", photo: JPEG.toString("base64") } });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "storage_not_configured");
  const { handler } = kitDeps();
  const bad = await call(handler, { body: { action: "store_originals", photo: GIF.toString("base64") } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, "bad_photo_type");
});

// ---------- publish ----------
test("publish: guest refused; 503 fail-closed without Redis", async () => {
  const { handler } = kitDeps();
  assert.equal((await call(handler, { token: guestToken(), body: publishBody() })).statusCode, 403);
  const off = kitDeps({ storageOk: false });
  const res = await call(off.handler, { body: publishBody() });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "storage_not_configured");
});

test("publish: empty / foreign originals rejected", async () => {
  const { handler } = kitDeps();
  assert.equal((await call(handler, { body: publishBody({ originals: [] }) })).body.code, "no_originals");
  assert.equal((await call(handler, { body: publishBody({ originals: ["https://example.com/x.jpg"] }) })).body.code, "bad_original_url");
});

test("publish: unfinished or missing video never blocks the originals page", async () => {
  const { handler, redis } = kitDeps();
  await saveJob(redis, { id: "job-running-1", account: "owner", status: "running" }, 3600);
  const res = await call(handler, { body: publishBody({ job_id: "job-running-1" }) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.video_url, "");
  assert.equal(res.body.video_status, "running");
  assert.match(res.body.path, /^\/kit-share\.html\?view=/);
  // No job at all (render failed to start) publishes too.
  const res2 = await call(handler, { body: publishBody() });
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.video_status, "");
});

test("publish: video URL comes from the job record, never from the client", async () => {
  const { handler, redis } = kitDeps();
  await saveJob(redis, {
    id: "job-done-0001", account: "owner", status: "succeeded",
    videoUrl: "https://store123.public.blob.vercel-storage.com/lv/real.mp4",
    studio: { composed_url: "https://store123.public.blob.vercel-storage.com/lv/labeled.mp4", export_metadata: {} },
  }, 3600);
  const res = await call(handler, {
    body: publishBody({ job_id: "job-done-0001", video_url: "https://evil.example/fake.mp4", videoUrl: "https://evil.example/fake2.mp4" }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.video_url, "https://store123.public.blob.vercel-storage.com/lv/labeled.mp4");
  // Client URL with no job: ignored, page shows coming-soon.
  const res2 = await call(handler, { body: publishBody({ video_url: "https://evil.example/fake.mp4" }) });
  assert.equal(res2.body.video_url, "");
});

test("publish: another account's job is a 404; staged-unlabeled clip is held", async () => {
  const { handler, redis } = kitDeps();
  await saveJob(redis, { id: "job-theirs-01", account: "u_someone", status: "succeeded", videoUrl: "https://x/y.mp4" }, 3600);
  const res = await call(handler, { body: publishBody({ job_id: "job-theirs-01" }) });
  assert.equal(res.statusCode, 404);
  await saveJob(redis, {
    id: "job-staged-01", account: "owner", status: "succeeded", videoUrl: "https://store123.public.blob.vercel-storage.com/lv/raw.mp4",
    studio: { export_metadata: { virtually_staged: true } },
  }, 3600);
  const held = await call(handler, { body: publishBody({ job_id: "job-staged-01" }) });
  assert.equal(held.statusCode, 200);
  assert.equal(held.body.video_url, "");
  assert.equal(held.body.video_held, true);
});

test("publish: active agent can publish; expiry clamps to 90 days; disclosure lines returned", async () => {
  const { handler, redis } = kitDeps();
  await addAgent(redis, "u_agent1");
  const res = await call(handler, { token: tokenFor("u_agent1"), body: publishBody({ days: 365 }) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.days, 90);
  assert.match(res.body.disclosure.social, /^AI-generated video\. Original photos: https:\/\/closeassist\.app\/kit-share\.html\?view=/);
  assert.deepEqual(res.body.disclosure.flags.social, []);
  assert.deepEqual(res.body.disclosure.flags.mls, []);
  const es = await call(handler, { body: publishBody({ lang: "es", kit: templateKit(listing(), "es") }) });
  assert.match(es.body.disclosure.banner, /generado con IA/);
  assert.match(es.body.disclosure.social, /^Video generado con IA\./);
});

test("published bundle reads back via present-share GET and revokes", async () => {
  const { deps, handler } = kitDeps();
  const pub = await call(handler, { body: publishBody() });
  assert.equal(pub.statusCode, 200);
  const share = createShareHandler(deps);
  const got = await call(share, { method: "GET", token: null, client: null, query: { t: pub.body.token } });
  assert.equal(got.statusCode, 200);
  assert.equal(got.body.presentation.kind, "kit-bundle");
  assert.deepEqual(got.body.presentation.originals, [BLOB(1), BLOB(2)]);
  assert.equal(got.body.presentation.disclosure, DISCLOSURE.en.banner);
  assert.equal(got.body.presentation.description, templateKit(listing(), "en").mls);
  const revoked = await call(share, { token: ownerToken(), body: { action: "revoke", id: pub.body.id } });
  assert.equal(revoked.statusCode, 200);
  const gone = await call(share, { method: "GET", token: null, client: null, query: { t: pub.body.token } });
  assert.equal(gone.statusCode, 404);
});
