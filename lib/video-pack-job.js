// Full-length listing pack: ONE finished 30 / 45 / 60 second video.
//
//   start   POST /api/video (duration 30|45|60) validates, takes the pack's video, reserves each clip's cost
//           against the spend guard, saves the job and starts shot 1. Photos for the later shots are parked in
//           Blob so a later poll can start them.
//   advance GET /api/video-job (every poll) checks the running clip, copies finished clips to Blob, pulls the
//           last frame of a finished clip to open the next shot (so the shots flow), starts the next shot, and
//           when every clip is done runs the finishing step ONCE: crossfades + one narration + label on the
//           whole video + end slate (lib/video-compose.js).
//   fail    any clip failing, the finishing step failing after its retries, or the job running out of time:
//           the WHOLE pack is refunded, the unused spend is released, and nothing is ever released to the page.
//
// The job's video address (video_url) is set ONLY when the stitched, labeled final file exists. The
// individual clip addresses live in the server-side job record and are never sent to the page.
import { estimateCents, guardLimits, JOB_TTL_SECONDS, addonEstimateCents } from "./video-config.js";
import { videoModel } from "./ai-models.js";
import { validateVideoRequest, ValidationError } from "./video-validate.js";
import { resolveStudio, PlanError } from "./video-export.js";
import { getBranding } from "./video-branding.js";
import { createGuard, GuardError } from "./video-guard.js";
import { saveJob } from "./video-store.js";
import { billingStorageConfig } from "./billing-store.js";
import { accountStatus } from "./accounts-store.js";
import { chargePackVideo, releasePackVideo, refundWholePack, packStatus, PackError } from "./video-pricing.js";
import { gatherFinishInputs, MAX_COMPOSE_ATTEMPTS } from "./video-finish.js";
import { MAX_IMAGES } from "./video-config.js";
import { CLIP_SECONDS, MAX_PACK_IMAGES, FRAME_TRIES, clipCount, mainSeconds, chainFramesOn, splitPhotos, shotPrompt } from "./video-pack-config.js";

const E = (status, error, code, extra = {}) => ({ status, body: { error, code, ...extra } });
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const https = (u) => typeof u === "string" && /^https:\/\//.test(u);
const perClipCents = () => estimateCents(CLIP_SECONDS) + addonEstimateCents("compose"); // one Omni clip + one small Sandbox run

export const stagedPhotosOf = (studio) => (studio ? ((studio.export_metadata.virtual_staging && studio.export_metadata.virtual_staging.staged_photos) || []).map((p) => p.photo) : []);

// ---- start ----------------------------------------------------------------------------
// Returns { job } or { status, body } (an error to send). Nothing is charged unless a job is returned.
export async function startPack({ body, deps, cfg, account }) {
  const seconds = Number(body.duration), n = clipCount(seconds), chain = chainFramesOn(deps.env);
  if (!deps.composer || !deps.composer.live) {
    return E(503, "A full-length video needs the finishing step (it joins the shots), and that is not switched on yet. Nothing was sent or charged.", "compose_not_live");
  }
  const redis = deps.makeRedis(cfg), now = deps.now(), id = deps.newId();
  const packId = body.pack_id ? String(body.pack_id).slice(0, 64) : "";

  let input, studio;
  try {
    input = validateVideoRequest({ ...body, duration: CLIP_SECONDS }, { maxImages: MAX_PACK_IMAGES });
    const brand = body.studio && body.studio.end_slate === true ? await getBranding(redis, account) : null;
    studio = resolveStudio({ secret: deps.env.APP_SECRET, account, studio: body.studio, images: input.images, motions: input.motions, branding: brand, duration: mainSeconds(seconds), ratio: input.ratio, now });
  } catch (err) {
    if (err instanceof ValidationError || err instanceof PlanError) return E(400, err.message, err.code);
    return E(400, "Bad request body.", "bad_body");
  }
  const split = splitPhotos(input.images.length, n, chain);
  if (split.some((own, k) => own.length + (chain && k > 0 ? 1 : 0) > MAX_IMAGES)) {
    return E(400, `That is too many photos for ${n} shots (about ${(MAX_IMAGES - (chain ? 1 : 0)) * n} at most). Remove a few.`, "too_many_images");
  }

  // Agent accounts pay with a listing pack (the owner is exempt). A pack makes one video; the pack's
  // video seconds are taken now and the WHOLE pack is refunded if the video later fails.
  let billing = null;
  if (account !== "owner") {
    if (!billingStorageConfig(deps.env).ok) return E(503, "Billing storage is not connected yet. Nothing was charged.", "billing_not_configured");
    if (account.startsWith("u_") && (await accountStatus(redis, account)) !== "active") return E(403, "This account is not active. Contact the owner.", "account_not_active");
    if (!packId) return E(402, `A ${seconds}-second video comes from the ${seconds}-second listing pack. Buy the pack first.`, "pack_required");
    const ps = await packStatus(redis, account, packId, now);
    if (!ps) return E(404, "That pack was not found.", "pack_not_found");
    if (ps.void) return E(410, "That pack was refunded and can't be used.", "pack_refunded");
    if (ps.expired) return E(410, "That pack has expired.", "pack_expired");
    if (ps.seconds !== seconds) return E(400, `That pack makes a ${ps.seconds}-second video. Pick ${ps.seconds} seconds, or buy the ${seconds}-second pack.`, "pack_length");
    try { billing = await chargePackVideo(redis, { account, packId, seconds, now }); }
    catch (err) { if (err instanceof PackError) return E(err.status, err.code === "pack_exhausted" ? "This pack's video was already made." : err.message, err.code); throw err; }
  }
  const undo = async (reservations = []) => {
    const guard = createGuard(redis);
    for (const r of reservations) await guard.release(r).catch(() => {});
    await releasePackVideo(redis, billing).catch(() => {});
  };

  // Reserve every clip's cost up front: a pack never starts unless the whole video fits the daily cap.
  const guard = createGuard(redis), reservations = [];
  try {
    for (let i = 0; i < n; i++) reservations.push(await guard.reserve({ account, member: `${id}-c${i}`, estimateCents: perClipCents(), now, ...guardLimits(deps.env) }));
  } catch (err) {
    await undo(reservations);
    if (err instanceof GuardError) return E(err.status, err.message, err.code);
    return E(503, "Video storage is unreachable right now. Nothing was sent or charged.", "storage_error");
  }

  // Park the photos of shots 2..n so a later poll can start them.
  const blob = deps.makeBlob(cfg);
  const clips = split.map((own, i) => ({ i, status: "pending", own, photos: [], reservation: reservations[i] }));
  try {
    for (const c of clips.slice(1)) {
      for (const g of c.own) {
        const img = input.images[g];
        c.photos.push({ url: await blob.putAsset(`listing-video/${id}-s${c.i + 1}-p${g + 1}.${EXT[img.mime_type]}`, img.bytes, img.mime_type), mime: img.mime_type });
      }
    }
  } catch (err) {
    await undo(reservations);
    return E(503, "The photos could not be saved for rendering. Nothing was sent or charged.", "storage_error");
  }

  const job = {
    id, account, ...(billing ? { billing } : {}), model: videoModel(deps.env), providerId: null, status: "running",
    duration: seconds, ratio: input.ratio, resolution: input.resolution,
    hasPeople: input.hasPeople, acknowledgements: input.acknowledgements,
    prompt: input.prompt.slice(0, 2000), imageCount: input.images.length, motions: input.motions,
    ...(studio ? { studio } : {}),
    estimateCents: perClipCents() * n, reservation: null, refunded: false, createdAt: now, updatedAt: now,
    pack: { seconds, n, chain, main: mainSeconds(seconds), direction: input.prompt, staged: stagedPhotosOf(studio), clips, compose_attempts: 0 },
  };
  try {
    await startClip({ job, i: 0, deps, images: input.images });
  } catch (err) {
    await undo(reservations);
    return E(502, `The video service did not start the first shot: ${err.message}. ${billing ? "Your pack was not used." : "Your daily budget was refunded."}`, "provider_failed", { refunded: true });
  }
  try { await saveJob(redis, job, JOB_TTL_SECONDS); }
  catch (err) { return E(500, `The video started but could not be saved: ${err.message}`, "storage_error", { job_id: id }); }
  return { job };
}

// Start one shot. images: the pack's decoded photos (first shot, at request time); otherwise they are fetched from Blob.
async function startClip({ job, i, deps, images = null }) {
  const p = job.pack, c = p.clips[i];
  let frame = null;
  const prev = p.clips[i - 1];
  if (p.chain && prev && prev.frameUrl) frame = { bytes: await deps.fetchBytes(prev.frameUrl), mime_type: "image/jpeg" };
  const own = images
    ? c.own.map((g) => images[g])
    : await Promise.all(c.photos.map(async (ph) => ({ bytes: await deps.fetchBytes(ph.url), mime_type: ph.mime })));
  const frameStaged = p.clips.slice(0, i).some((k) => k.own.some((g) => p.staged.includes(g + 1)));
  const prompt = shotPrompt({ direction: p.direction, index: i, total: p.n, own: c.own, hasFrame: !!frame, staged: p.staged, motions: job.motions, frameStaged });
  const started = await deps.makeProvider().startJob({ prompt, images: [...(frame ? [frame] : []), ...own], duration: CLIP_SECONDS, ratio: job.ratio, resolution: job.resolution });
  if (started.status === "failed" || started.status === "cancelled") throw new Error(started.error || "Gemini refused the request.");
  c.providerId = started.id; c.status = "running"; c.startedAt = deps.now(); c.withFrame = !!frame;
  return started;
}

// ---- advance --------------------------------------------------------------------------
async function clipFinished({ job, c, result, deps, cfg }) {
  let bytes = result.videoBytes;
  if (!bytes && result.outputUri) bytes = await deps.makeProvider().download(result.outputUri);
  if (!bytes || !bytes.length) throw new Error("Gemini reported success but no video came back.");
  c.url = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}-clip${c.i + 1}.mp4`, bytes);
  c.status = "succeeded";
  return bytes;
}

// The last frame of a finished shot opens the next one. A frame that can't be read twice is skipped:
// the next shot then continues from the prompt alone instead of failing the whole video.
async function ensureFrame({ job, c, bytes = null, deps, cfg }) {
  const p = job.pack;
  if (!p.chain || c.i >= p.n - 1 || c.frameUrl || c.frameSkipped) return;
  try {
    const video = bytes || (await deps.fetchBytes(c.url));
    const jpg = await deps.composer.lastFrame({ video });
    c.frameUrl = await deps.makeBlob(cfg).putAsset(`listing-video/${job.id}-frame${c.i + 1}.jpg`, jpg, "image/jpeg");
  } catch (err) {
    c.frameTries = (c.frameTries || 0) + 1;
    if (c.frameTries >= FRAME_TRIES) c.frameSkipped = true;
  }
}

export async function failPack({ job, redis, deps, message, status = "failed" }) {
  const p = job.pack, now = deps.now();
  job.status = status; p.stage = "failed";
  job.error = message;
  const guard = createGuard(redis);
  // Shots that never started are not spent: release them. A shot that finished, or is still running, may be billed, so it stays reserved.
  for (const c of p.clips) {
    if (c.status === "succeeded" || c.status === "running") continue;
    if (c.reservation && !c.released) { await guard.release(c.reservation).catch(() => {}); c.released = true; }
  }
  job.refunded = true;
  if (job.billing && job.billing.pack && !job.creditsRefunded) {
    await refundWholePack(redis, { account: job.account, packId: job.billing.pack.id, now });
    job.creditsRefunded = true;
    job.error = `${message} Your pack was refunded.`;
  }
  job.updatedAt = now;
  await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}

export async function advancePack({ job, redis, deps, cfg }) {
  const p = job.pack, save = () => { job.updatedAt = deps.now(); return saveJob(redis, job, JOB_TTL_SECONDS); };
  const provider = deps.makeProvider();
  const fail = (message) => failPack({ job, redis, deps, message });

  // 1) running shots
  const touched = new Set();
  for (const c of p.clips.filter((k) => k.status === "running")) {
    let result;
    try { result = await provider.getJob(c.providerId); } catch { continue; } // transient lookup error: the page polls again
    if (result.status === "running") continue;
    if (result.status !== "succeeded") { c.status = "failed"; return fail(`Shot ${c.i + 1} of ${p.n} failed: ${result.error || "the video service did not return a clip"}.`); }
    const bytes = await clipFinished({ job, c, result, deps, cfg });
    await ensureFrame({ job, c, bytes, deps, cfg });
    touched.add(c.i);
    await save();
  }
  // 2) a finished shot whose frame wasn't read yet, while the next shot is still waiting for it
  for (const c of p.clips) {
    if (c.status !== "succeeded" || touched.has(c.i) || !p.clips[c.i + 1] || p.clips[c.i + 1].status !== "pending") continue;
    const had = !!(c.frameUrl || c.frameSkipped);
    await ensureFrame({ job, c, deps, cfg });
    if (!had && (c.frameUrl || c.frameSkipped)) await save();
  }
  // 3) start the next shot (chain: one at a time, once the frame is ready) or all the waiting shots (chain off)
  const pending = p.clips.filter((k) => k.status === "pending");
  let toStart = pending;
  if (p.chain) {
    const next = pending[0], prev = next && p.clips[next.i - 1];
    toStart = next && !p.clips.some((k) => k.status === "running") && prev && prev.status === "succeeded" && (prev.frameUrl || prev.frameSkipped) ? [next] : [];
  }
  for (const c of toStart) {
    try {
      const started = await startClip({ job, i: c.i, deps });
      await save();
      if (started.status === "succeeded") { await clipFinished({ job, c, result: started, deps, cfg }); await ensureFrame({ job, c, deps, cfg }); await save(); }
    } catch (err) {
      return fail(`Shot ${c.i + 1} of ${p.n} could not start: ${String((err && err.message) || err).slice(0, 200)}.`);
    }
  }
  // 4) every shot is done: stitch ONCE
  if (p.clips.every((c) => c.status === "succeeded")) return stitchPack({ job, redis, deps, cfg });
  await save();
  return job;
}

async function stitchPack({ job, redis, deps, cfg }) {
  const p = job.pack, s = job.studio;
  if (p.compose_attempts >= MAX_COMPOSE_ATTEMPTS) {
    return failPack({ job, redis, deps, message: `Joining the shots failed${p.compose_error ? ": " + p.compose_error : ""}.` });
  }
  p.compose_attempts += 1; p.stage = "finishing";
  try {
    if (!deps.composer || !deps.composer.live) throw new Error("The finishing step is not switched on.");
    if (!p.clips.every((c) => https(c.url))) throw new Error("A shot has no address to join.");
    const clips = await Promise.all(p.clips.map((c) => deps.fetchBytes(c.url)));
    const { narration, label, slate, plan } = await gatherFinishInputs({ job, redis, deps });
    const out = await deps.composer.compose({ clips, narration, label, slate });
    const url = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}-final.mp4`, out);
    // Only now does the job get a video address: the stitched file, with the label burned in when anything was staged.
    if (s) { plan.composer = { status: "composed", at: deps.now(), steps: ["stitch", narration ? "narration" : null, label ? "label" : null, slate ? "end_slate" : null].filter(Boolean) }; s.finishing_plan = plan; s.composed_url = url; }
    job.videoUrl = url; job.status = "succeeded"; p.stage = "done"; delete p.compose_error;
  } catch (err) {
    p.compose_error = String((err && err.message) || "The finishing step failed.").slice(0, 300);
    if (p.compose_attempts >= MAX_COMPOSE_ATTEMPTS) return failPack({ job, redis, deps, message: `Joining the shots failed: ${p.compose_error}.` });
  }
  job.updatedAt = deps.now();
  await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}

// What the page may see of a pack job: how far along it is. Never an address of a single shot.
export function packProgress(job) {
  const p = job.pack;
  return { shots_total: p.n, shots_done: p.clips.filter((c) => c.status === "succeeded").length, stage: p.stage || "shots", main_seconds: p.main };
}
