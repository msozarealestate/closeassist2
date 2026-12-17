// Cheap 360p previews for Listing Video (flag LISTING_VIDEO_PREVIEWS_ENABLED,
// off by default; Miguel decides when to turn it on).
//
// The agent renders the SAME request (photos, direction, length, shape,
// camera moves, add-ons) at 360p first, watches the draft, then either
// renders the final fresh at 720p from the inputs stored with the preview,
// or changes something and previews again. The final is NEVER an upscale of
// the preview. Each preview costs about a third of a full render, so a
// rejected draft saves about 67% of a rejected full render; approving the
// first draft anyway costs about 33% more than rendering directly. Both
// prices are shown on the page, in credits, from VIDEO_PRICES.
//
// Previews are review-only, never deliverables: a preview job is marked
// kind:"preview", its MP4 lives in previewUrl (never videoUrl), and the
// One-Click Listing Kit refuses to publish it. The honest-listing prompt
// rules and the required acknowledgements apply to previews and finals
// exactly as they do to a direct render.
//
// NOTE: 360p is sent as response_format.resolution "360p" through the
// existing Gemini client (lib/gemini-omni.js buildBody already passes the
// resolution through). That must be confirmed against the current Omni
// guide before the first real preview render.
import { estimateCents, guardLimits, JOB_TTL_SECONDS, JOB_EXPIRE_MS, addonEstimateCents, MAX_IMAGES } from "./video-config.js";
import { videoModel } from "./ai-models.js";
import { validateVideoRequest, ValidationError } from "./video-validate.js";
import { resolveStudio, PlanError } from "./video-export.js";
import { getBranding } from "./video-branding.js";
import { buildPrompt } from "./video-prompt.js";
import { providerPublicFields, recordClipProvider, recordJobProvider } from "./video-generation.js";
import { createGuard, GuardError } from "./video-guard.js";
import { saveJob, loadJob } from "./video-store.js";
import { billingStorageConfig, getBalanceTenths, debit, refundDebit } from "./billing-store.js";
import { creditsToTenths, tenthsToCredits } from "./billing-config.js";
import { accountStatus } from "./accounts-store.js";
import { chargeVideo, refundVideo, videoCredits, previewCredits } from "./video-pricing.js";
import { providersLive } from "./video-studio-providers.js";
import { stagedPhotosOf } from "./video-pack-job.js";
import { MAX_COMPOSE_ATTEMPTS } from "./video-finish.js";
import { voiceoverEnabled } from "./elevenlabs-tts.js";
import { VOICEOVER_LABEL } from "./video-studio-config.js";
import {
  CLIP_SECONDS, MAX_PACK_IMAGES, FRAME_TRIES, PACK_EXPIRE_MS,
  clipCount, mainSeconds, chainFramesOn, splitPhotos, shotPrompt, isPackSeconds,
} from "./video-pack-config.js";

export const FLAG = "LISTING_VIDEO_PREVIEWS_ENABLED";
// Off unless exactly "1" or "true" (same reading as AI_PROVIDERS_LIVE).
export const previewsEnabled = (env = process.env) => /^(1|true)$/i.test(String((env && env[FLAG]) || "").trim());

export const PREVIEW_RESOLUTION = "360p";
// Google's published 360p rate (checked Dec 15, 2026): about $0.023/second,
// roughly a third of the 720p rate. Server-side spend-guard estimate only;
// agents see credits, never vendor dollars.
export const PREVIEW_PRICE_PER_SECOND_USD = 0.023;

const E = (status, error, code, extra = {}) => ({ status, body: { error, code, ...extra } });
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const https = (u) => typeof u === "string" && /^https:\/\//.test(u);
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

// Whole cents, rounded UP, so the daily cap errs on the safe side. A
// full-length preview reserves per shot, like the final: one 360p clip plus
// one small Sandbox stitch run.
export function previewEstimateCents(seconds) {
  const d = Number(seconds);
  if (isPackSeconds(d)) return clipCount(d) * previewPerClipCents();
  return Math.max(1, Math.ceil(PREVIEW_PRICE_PER_SECOND_USD * d * 100 - 1e-9));
}
const previewPerClipCents = () =>
  Math.max(1, Math.ceil(PREVIEW_PRICE_PER_SECOND_USD * CLIP_SECONDS * 100 - 1e-9)) + addonEstimateCents("compose");
const finalPerClipCents = () => estimateCents(CLIP_SECONDS) + addonEstimateCents("compose");

// What the agent is quoted, in credits, before previewing: the preview, the
// final if approved, and the two together. Prices come from VIDEO_PRICES.
export function previewQuote(seconds) {
  const preview = previewCredits(seconds), final = videoCredits(seconds);
  return { preview_credits: preview, final_credits: final, total_if_approved: Math.round((preview + final) * 10) / 10 };
}

// What the page may see of a preview job. video_url is always null and the
// download is always blocked: a preview is a draft to review, not a file to
// share. The draft itself is preview_url (stitched) or preview_shots (the
// shots in order, when stitching is not available).
export function publicPreview(job, opts = {}) {
  const view = {
    job_id: job.id,
    kind: "preview",
    preview: true,
    status: job.status,
    preview_url: job.previewUrl || null,
    preview_shots: job.previewShots || null,
    stitched: !!job.previewStitched,
    video_url: null,
    download_blocked: "preview_not_deliverable",
    error: job.error || null,
    refunded: !!job.refunded,
    credits: previewCredits(job.duration),
    credits_charged: job.billing ? previewCredits(job.duration) : 0,
    final_credits: videoCredits(job.duration),
    final_job_id: job.final_job_id || null,
    total_credits: Math.round(((job.billing && !job.creditsRefunded ? previewCredits(job.duration) : 0) + (job.final_credits_charged || 0)) * 10) / 10,
    duration: job.duration,
    aspect_ratio: job.ratio,
    resolution: PREVIEW_RESOLUTION,
    created_at: job.createdAt,
  };
  if (job.pack) {
    const p = job.pack;
    view.pack_video = true;
    view.progress = { shots_total: p.n, shots_done: p.clips.filter((c) => c.status === "succeeded").length, stage: p.stage || "shots", main_seconds: p.main };
  }
  // Single-clip previews are not composed, so when the voiceover flag is on
  // the narration rides alongside for the page to play together with the
  // draft. Stitched previews carry it inside the stitch instead. The URL is
  // the agent's own narration from their signed receipt; the preview stays
  // labeled and download-blocked either way.
  const narrationUrl = job.studio && job.studio.compose_inputs && job.studio.compose_inputs.narration_url;
  if (voiceoverEnabled(opts.env || process.env) && https(narrationUrl) && !job.previewStitched) {
    view.narration_url = narrationUrl;
    view.narration_label = VOICEOVER_LABEL;
  }
  if (opts.owner) view.cost_usd = job.estimateCents / 100;
  Object.assign(view, providerPublicFields(job));
  return view;
}

// ---- shared start pieces ---------------------------------------------------

// Validate exactly like a direct render (a client-sent non-720p resolution
// is still rejected; 360p is chosen here, on the server), and resolve the
// studio add-ons from their receipts while they are fresh.
async function validateAndResolve({ body, deps, redis, account, seconds, pack }) {
  const input = validateVideoRequest(
    pack ? { ...body, duration: CLIP_SECONDS } : body,
    pack ? { maxImages: MAX_PACK_IMAGES } : {},
  );
  const brand = body.studio && body.studio.end_slate === true ? await getBranding(redis, account) : null;
  const studio = resolveStudio({
    secret: deps.env.APP_SECRET, account, studio: body.studio,
    images: input.images, motions: input.motions, branding: brand,
    duration: pack ? mainSeconds(seconds) : input.duration, ratio: input.ratio, now: deps.now(),
  });
  return { input, studio };
}

function packSplitOrError(images, seconds, chain) {
  const n = clipCount(seconds);
  const split = splitPhotos(images.length, n, chain);
  if (split.some((own, k) => own.length + (chain && k > 0 ? 1 : 0) > MAX_IMAGES)) {
    return { error: E(400, `That is too many photos for ${n} shots (about ${(MAX_IMAGES - (chain ? 1 : 0)) * n} at most). Remove a few.`, "too_many_images") };
  }
  return { n, split };
}

// Agent accounts pay credits (the owner is exempt). Previews are not charged
// while the providers are the free stubs (AI_PROVIDERS_LIVE off), matching
// the add-ons: nothing real was made by a stub.
async function chargePreview(redis, { account, duration, id, now, deps }) {
  if (account === "owner" || !providersLive(deps.env)) return { billing: null };
  if (!billingStorageConfig(deps.env).ok) return { error: E(503, "Billing storage is not connected yet. Nothing was charged.", "billing_not_configured") };
  if (account.startsWith("u_") && (await accountStatus(redis, account)) !== "active") {
    return { error: E(403, "This account is not active. Contact the owner.", "account_not_active") };
  }
  const tenths = creditsToTenths(previewCredits(duration));
  const paid = await debit(redis, account, tenths, "preview", id, now);
  if (!paid.ok) {
    const balance = await getBalanceTenths(redis, account);
    return { error: E(402, `Not enough credits for a ${duration}s preview — it costs ${previewCredits(duration)} credits and your balance is ${tenthsToCredits(balance)}. Buy a credit pack to keep going.`, "insufficient_credits", { balanceCredits: tenthsToCredits(balance), neededCredits: previewCredits(duration) }) };
  }
  return { billing: { account, tenths } };
}

async function refundPreview(redis, job, now) {
  if (job.billing && !job.creditsRefunded) {
    await refundDebit(redis, job.billing.account, job.id, now).catch(() => {});
    job.creditsRefunded = true;
  }
}

// Reserve against the same spend guard as finals: same daily cap, same
// per-request max, same hourly limit. Returns the reservations or an error.
async function reserveAll(redis, { account, id, centsEach, count, deps, now }) {
  const guard = createGuard(redis), reservations = [];
  try {
    for (let i = 0; i < count; i++) {
      reservations.push(await guard.reserve({
        account, member: count > 1 ? `${id}-c${i}` : id,
        estimateCents: centsEach, now, ...guardLimits(deps.env),
      }));
    }
  } catch (err) {
    for (const r of reservations) await guard.release(r).catch(() => {});
    if (err instanceof GuardError) return { error: E(err.status, err.message, err.code) };
    return { error: E(503, "Video storage is unreachable right now. Nothing was sent or charged.", "storage_error") };
  }
  return { reservations };
}

// Start one shot/clip of a preview or of a final-from-preview. images are
// the decoded photos for this shot (plus the carried frame first, if any).
async function startShot({ job, i, deps, images, resolution }) {
  const p = job.pack;
  if (!p) {
    const started = await deps.makeProvider().startJob({
      prompt: buildPrompt(job.preview_inputs.prompt, images.length, {
        stagedPhotos: stagedPhotosOf(job.studio), motions: job.motions,
      }),
      images, duration: job.duration, ratio: job.ratio, resolution,
    });
    if (started.status === "failed" || started.status === "cancelled") throw new Error(started.error || "Gemini refused the request.");
    job.providerId = started.id;
    recordJobProvider(job, started);
    return started;
  }
  const c = p.clips[i];
  let frame = null;
  const prev = p.clips[i - 1];
  if (p.chain && prev && prev.frameUrl) frame = { bytes: await deps.fetchBytes(prev.frameUrl), mime_type: "image/jpeg" };
  const own = images || await Promise.all(c.photos.map(async (ph) => ({ bytes: await deps.fetchBytes(ph.url), mime_type: ph.mime })));
  const frameStaged = p.clips.slice(0, i).some((k) => k.own.some((g) => p.staged.includes(g + 1)));
  const prompt = shotPrompt({ direction: p.direction, index: i, total: p.n, own: c.own, hasFrame: !!frame, staged: p.staged, motions: job.motions, frameStaged });
  const started = await deps.makeProvider().startJob({
    prompt, images: [...(frame ? [frame] : []), ...own],
    duration: CLIP_SECONDS, ratio: job.ratio, resolution,
  });
  if (started.status === "failed" || started.status === "cancelled") throw new Error(started.error || "Gemini refused the request.");
  c.providerId = started.id; c.status = "running"; c.startedAt = deps.now(); c.withFrame = !!frame;
  recordClipProvider(job, c, started);
  return started;
}

function baseJob({ id, account, billing, deps, now, seconds, input, studio, estimateCents }) {
  return {
    id, account, ...(billing ? { billing } : {}), model: videoModel(deps.env),
    providerId: null, status: "running",
    duration: seconds, ratio: input.ratio,
    hasPeople: input.hasPeople, acknowledgements: input.acknowledgements,
    prompt: input.prompt.slice(0, 2000), imageCount: input.images.length,
    motions: input.motions,
    ...(studio ? { studio } : {}),
    estimateCents, reservation: null, refunded: false, createdAt: now, updatedAt: now,
  };
}

function packRecord({ seconds, n, chain, split, reservations, direction, studio, photoUrls }) {
  return {
    seconds, n, chain, main: mainSeconds(seconds), direction,
    staged: stagedPhotosOf(studio), compose_attempts: 0,
    clips: split.map((own, i) => ({
      i, status: "pending", own,
      photos: own.map((g) => photoUrls[g]),
      reservation: reservations[i],
    })),
  };
}

// ---- start a preview --------------------------------------------------------
// Returns { job } or { status, body }. Nothing is charged unless a job is
// returned. The preview's inputs (photos in Blob, direction, length, shape,
// motions, resolved add-ons, acknowledgements) are stored on the job so
// render_final can reuse them without trusting the browser again.
export async function startPreview({ body, deps, cfg, account }) {
  const seconds = Number(body && body.duration), pack = isPackSeconds(seconds);
  const redis = deps.makeRedis(cfg), now = deps.now(), id = deps.newId();
  let input, studio;
  try {
    ({ input, studio } = await validateAndResolve({ body, deps, redis, account, seconds, pack }));
  } catch (err) {
    if (err instanceof ValidationError || err instanceof PlanError) return E(400, err.message, err.code);
    return E(400, "Bad request body.", "bad_body");
  }
  const chain = chainFramesOn(deps.env);
  let n = 1, split = null;
  if (pack) {
    const r = packSplitOrError(input.images, seconds, chain);
    if (r.error) return r.error;
    ({ n, split } = r);
  }

  const charged = await chargePreview(redis, { account, duration: seconds, id, now, deps });
  if (charged.error) return charged.error;
  const billing = charged.billing;
  const undo = async (reservations = []) => {
    const guard = createGuard(redis);
    for (const r of reservations) await guard.release(r).catch(() => {});
    if (billing) await refundDebit(redis, billing.account, id, now).catch(() => {});
  };

  const centsEach = pack ? previewPerClipCents() : previewEstimateCents(seconds);
  const reserved = await reserveAll(redis, { account, id, centsEach, count: n, deps, now });
  if (reserved.error) { await undo(); return reserved.error; }
  const reservations = reserved.reservations;

  // Park every input photo in Blob: render_final loads them from here.
  const blob = deps.makeBlob(cfg), photoUrls = [];
  try {
    for (let g = 0; g < input.images.length; g++) {
      const img = input.images[g];
      photoUrls.push({ url: await blob.putAsset(`listing-video/${id}-input-p${g + 1}.${EXT[img.mime_type]}`, img.bytes, img.mime_type), mime: img.mime_type });
    }
  } catch (err) {
    await undo(reservations);
    return E(503, "The photos could not be saved for the preview. Nothing was sent or charged.", "storage_error");
  }

  const job = {
    ...baseJob({ id, account, billing, deps, now, seconds, input, studio, estimateCents: centsEach * n }),
    kind: "preview", resolution: PREVIEW_RESOLUTION,
    preview_inputs: {
      photos: photoUrls, prompt: input.prompt, duration: seconds, ratio: input.ratio,
      motions: input.motions, hasPeople: input.hasPeople,
      acknowledgements: input.acknowledgements, studio: clone(studio),
    },
    ...(pack
      ? { pack: packRecord({ seconds, n, chain, split, reservations, direction: input.prompt, studio, photoUrls }) }
      : { reservation: reservations[0] }),
  };
  let started;
  try {
    started = await startShot({
      job, i: 0, deps, resolution: PREVIEW_RESOLUTION,
      images: pack ? split[0].map((g) => input.images[g]) : input.images,
    });
  } catch (err) {
    await undo(reservations);
    return E(502, `The video service did not start the preview: ${err.message}. ${billing ? "Your credits were refunded." : "Your daily budget was refunded."}`, "provider_failed", { refunded: true });
  }
  try {
    await saveJob(redis, job, JOB_TTL_SECONDS);
    if (started.status === "succeeded") await advancePreviewJob({ job, redis, deps, cfg, firstResult: started });
  } catch (err) {
    return E(500, `The preview started but could not be saved: ${err.message}`, "storage_error", { job_id: id });
  }
  return { job };
}

// ---- advance / finish a preview (poll) --------------------------------------
// Mirrors the pack advance for full-length previews (same photo split, same
// chain continuity, every shot at 360p), then stitches plainly — no
// narration, label or end slate on a draft; finishing belongs to the final.
// If stitching is unavailable or keeps failing, the shots are shown in
// order instead of failing the preview.
export async function advancePreviewJob({ job, redis, deps, cfg, firstResult = null }) {
  if (["succeeded", "failed", "cancelled", "expired"].includes(job.status)) return job;
  const now = deps.now();
  if (job.pack && now - job.createdAt > PACK_EXPIRE_MS) {
    return failPreview({ job, redis, deps, status: "expired", message: "The preview took too long and was abandoned." });
  }
  if (!job.pack && now - job.createdAt > JOB_EXPIRE_MS) {
    // Not refunded: Google may already have billed a render that never reported back.
    job.status = "expired";
    job.error = "The preview took too long and was abandoned. It was not refunded in case Google billed it.";
    job.updatedAt = now;
    await saveJob(redis, job, JOB_TTL_SECONDS);
    return job;
  }
  return job.pack
    ? advancePreviewPack({ job, redis, deps, cfg, firstResult })
    : advancePreviewClip({ job, redis, deps, cfg, firstResult });
}

async function advancePreviewClip({ job, redis, deps, cfg, firstResult }) {
  let result = firstResult;
  if (!result) {
    try { result = await deps.makeProvider().getJob(job.providerId); }
    catch { return job; } // transient lookup error: the page polls again
  }
  if (result.status === "running") return job;
  const now = deps.now();
  if (result.status === "succeeded") {
    let bytes = result.videoBytes;
    if (!bytes && result.outputUri) bytes = await deps.makeProvider().download(result.outputUri);
    if (!bytes || !bytes.length) throw new Error("Gemini reported success but no video came back.");
    job.previewUrl = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}-preview.mp4`, bytes);
    job.previewStitched = false;
    job.status = "succeeded";
  } else {
    job.status = result.status === "cancelled" ? "cancelled" : "failed";
    job.error = result.error || "The video service did not return a preview.";
    if (!job.refunded && job.reservation) {
      await createGuard(redis).release(job.reservation).catch(() => {});
      job.refunded = true;
    }
    await refundPreview(redis, job, now);
    if (job.creditsRefunded) job.error = `${job.error} Your preview credits were refunded.`;
  }
  job.updatedAt = now;
  await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}

export async function failPreview({ job, redis, deps, message, status = "failed" }) {
  const now = deps.now();
  job.status = status;
  if (job.pack) job.pack.stage = "failed";
  job.error = message;
  const guard = createGuard(redis);
  if (job.pack) {
    // Shots that never started are not spent; finished/running shots may be billed.
    for (const c of job.pack.clips) {
      if (c.status === "succeeded" || c.status === "running") continue;
      if (c.reservation && !c.released) { await guard.release(c.reservation).catch(() => {}); c.released = true; }
    }
  } else if (job.reservation && !job.refunded) {
    await guard.release(job.reservation).catch(() => {});
  }
  job.refunded = true;
  await refundPreview(redis, job, now);
  if (job.creditsRefunded) job.error = `${message} Your preview credits were refunded.`;
  job.updatedAt = now;
  await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}

async function previewClipFinished({ job, c, result, deps, cfg }) {
  let bytes = result.videoBytes;
  if (!bytes && result.outputUri) bytes = await deps.makeProvider().download(result.outputUri);
  if (!bytes || !bytes.length) throw new Error("Gemini reported success but no video came back.");
  c.url = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}-preview-clip${c.i + 1}.mp4`, bytes);
  c.status = "succeeded";
  return bytes;
}

async function ensurePreviewFrame({ job, c, bytes = null, deps, cfg }) {
  const p = job.pack;
  if (!p.chain || c.i >= p.n - 1 || c.frameUrl || c.frameSkipped) return;
  if (!deps.composer || !deps.composer.live) { c.frameSkipped = true; return; } // prompt-only continuity
  try {
    const video = bytes || (await deps.fetchBytes(c.url));
    const jpg = await deps.composer.lastFrame({ video });
    c.frameUrl = await deps.makeBlob(cfg).putAsset(`listing-video/${job.id}-preview-frame${c.i + 1}.jpg`, jpg, "image/jpeg");
  } catch (err) {
    c.frameTries = (c.frameTries || 0) + 1;
    if (c.frameTries >= FRAME_TRIES) c.frameSkipped = true;
  }
}

async function advancePreviewPack({ job, redis, deps, cfg, firstResult }) {
  const p = job.pack;
  const save = () => { job.updatedAt = deps.now(); return saveJob(redis, job, JOB_TTL_SECONDS); };
  const fail = (message) => failPreview({ job, redis, deps, message });
  const provider = deps.makeProvider();

  const touched = new Set();
  for (const c of p.clips.filter((k) => k.status === "running")) {
    let result = firstResult && c.i === 0 ? firstResult : null;
    if (!result) {
      try { result = await provider.getJob(c.providerId); } catch { continue; }
    }
    if (result.status === "running") continue;
    if (result.status !== "succeeded") {
      c.status = "failed";
      return fail(`Preview shot ${c.i + 1} of ${p.n} failed: ${result.error || "the video service did not return a clip"}.`);
    }
    const bytes = await previewClipFinished({ job, c, result, deps, cfg });
    await ensurePreviewFrame({ job, c, bytes, deps, cfg });
    touched.add(c.i);
    await save();
  }
  for (const c of p.clips) {
    if (c.status !== "succeeded" || touched.has(c.i) || !p.clips[c.i + 1] || p.clips[c.i + 1].status !== "pending") continue;
    const had = !!(c.frameUrl || c.frameSkipped);
    await ensurePreviewFrame({ job, c, deps, cfg });
    if (!had && (c.frameUrl || c.frameSkipped)) await save();
  }
  const pending = p.clips.filter((k) => k.status === "pending");
  let toStart = pending;
  if (p.chain) {
    const next = pending[0], prev = next && p.clips[next.i - 1];
    toStart = next && !p.clips.some((k) => k.status === "running") && prev && prev.status === "succeeded" && (prev.frameUrl || prev.frameSkipped) ? [next] : [];
  }
  for (const c of toStart) {
    try {
      const started = await startShot({ job, i: c.i, deps, resolution: PREVIEW_RESOLUTION });
      await save();
      if (started.status === "succeeded") {
        const bytes = await previewClipFinished({ job, c, result: started, deps, cfg });
        await ensurePreviewFrame({ job, c, bytes, deps, cfg });
        await save();
      }
    } catch (err) {
      return fail(`Preview shot ${c.i + 1} of ${p.n} could not start: ${String((err && err.message) || err).slice(0, 200)}.`);
    }
  }
  if (p.clips.every((c) => c.status === "succeeded")) return stitchPreview({ job, redis, deps, cfg });
  await save();
  return job;
}

async function stitchPreview({ job, redis, deps, cfg }) {
  const p = job.pack;
  const shots = p.clips.map((c) => c.url);
  const finishWithShots = async (note) => {
    job.previewShots = shots;
    job.previewStitched = false;
    job.previewNote = note;
    job.status = "succeeded";
    p.stage = "done";
    job.updatedAt = deps.now();
    await saveJob(redis, job, JOB_TTL_SECONDS);
    return job;
  };
  if (!deps.composer || !deps.composer.live || !shots.every(https)) {
    return finishWithShots("Stitching is not available, so the preview shots are shown in order.");
  }
  if (p.compose_attempts >= MAX_COMPOSE_ATTEMPTS) {
    return finishWithShots("Joining the preview shots did not work, so they are shown in order.");
  }
  p.compose_attempts += 1; p.stage = "finishing";
  try {
    const clips = await Promise.all(shots.map((u) => deps.fetchBytes(u)));
    // Plain stitch: the staged label and end slate are finishing steps of
    // the final, not of the draft. The narration is the exception when the
    // voiceover flag is on, so the agent hears it on the preview too.
    let narration = null;
    const narrationUrl = job.studio && job.studio.compose_inputs && job.studio.compose_inputs.narration_url;
    if (voiceoverEnabled(deps.env) && https(narrationUrl)) {
      narration = await deps.fetchBytes(narrationUrl).catch(() => null);
    }
    const out = await deps.composer.compose({ clips, narration, label: null, slate: null });
    job.previewUrl = await deps.makeBlob(cfg).putVideo(`listing-video/${job.id}-preview.mp4`, out);
    job.previewStitched = true;
    job.status = "succeeded";
    p.stage = "done";
    delete p.compose_error;
  } catch (err) {
    p.compose_error = String((err && err.message) || "The finishing step failed.").slice(0, 300);
    if (p.compose_attempts >= MAX_COMPOSE_ATTEMPTS) {
      return finishWithShots("Joining the preview shots did not work, so they are shown in order.");
    }
  }
  job.updatedAt = deps.now();
  await saveJob(redis, job, JOB_TTL_SECONDS);
  return job;
}

// ---- render the final from an approved preview ------------------------------
// Loads the preview's stored inputs by id, checks ownership and the stored
// acknowledgements, and starts the normal 720p pipeline (fresh render, not
// an upscale). Idempotent: a second call returns the same final job and
// never charges or starts twice.
export async function renderFinal({ previewId, deps, cfg, account }) {
  const redis = deps.makeRedis(cfg), now = deps.now();
  const preview = await loadJob(redis, String(previewId || ""));
  if (!preview || preview.account !== account || preview.kind !== "preview") {
    return E(404, "No such preview.", "not_found");
  }
  if (preview.final_job_id) {
    const existing = await loadJob(redis, preview.final_job_id);
    if (existing) return { job: existing, preview, existing: true };
  }
  if (preview.status !== "succeeded") {
    return E(409, preview.status === "running"
      ? "That preview is still rendering. Wait for it to finish, then render the final."
      : "That preview did not finish, so there is nothing to approve. Preview again first.", "preview_not_ready");
  }
  const inputs = preview.preview_inputs || {};
  const ack = inputs.acknowledgements || {};
  if (ack.no_property_changes !== true || ack.ai_disclosure !== true || (inputs.hasPeople && ack.people_consent !== true)) {
    return E(400, "The confirmations for this preview are missing. Preview again and tick them.", "ack_missing");
  }
  if (!Array.isArray(inputs.photos) || !inputs.photos.length || !inputs.prompt) {
    return E(409, "That preview's photos are no longer stored. Preview again first.", "preview_inputs_gone");
  }
  const lockKey = `lv:preview-final:${preview.id}`;
  if (!(await redis.setNx(lockKey, "1", 300))) {
    const again = await loadJob(redis, preview.id);
    if (again && again.final_job_id) {
      const existing = await loadJob(redis, again.final_job_id);
      if (existing) return { job: existing, preview: again, existing: true };
    }
    return E(409, "The final for this preview is already starting.", "final_starting");
  }
  try {
    return await startFinal({ preview, inputs, deps, cfg, account, redis, now });
  } finally {
    await redis.del(lockKey).catch(() => {});
  }
}

async function startFinal({ preview, inputs, deps, cfg, account, redis, now }) {
  const seconds = Number(inputs.duration), pack = isPackSeconds(seconds);
  const chain = chainFramesOn(deps.env);
  let images;
  try {
    images = await Promise.all(inputs.photos.map(async (ph) => ({ bytes: await deps.fetchBytes(ph.url), mime_type: ph.mime })));
  } catch (err) {
    return E(503, "The preview's photos could not be loaded. Nothing was sent or charged.", "storage_error");
  }
  const input = {
    prompt: inputs.prompt, duration: seconds, ratio: inputs.ratio, images,
    motions: inputs.motions || [], hasPeople: !!inputs.hasPeople,
    acknowledgements: inputs.acknowledgements,
  };
  const studio = clone(inputs.studio || null);
  let n = 1, split = null;
  if (pack) {
    const r = packSplitOrError(images, seconds, chain);
    if (r.error) return r.error;
    ({ n, split } = r);
    if (!deps.composer || !deps.composer.live) {
      return E(503, "A full-length video needs the finishing step (it joins the shots), and that is not switched on yet. Nothing was sent or charged.", "compose_not_live");
    }
  }

  // The final is charged like a direct render: normal price, owner exempt,
  // refunded by the existing pipeline if it fails.
  const id = deps.newId();
  let billing = null;
  if (account !== "owner") {
    if (!billingStorageConfig(deps.env).ok) return E(503, "Billing storage is not connected yet. Nothing was charged.", "billing_not_configured");
    if (account.startsWith("u_") && (await accountStatus(redis, account)) !== "active") {
      return E(403, "This account is not active. Contact the owner.", "account_not_active");
    }
    billing = await chargeVideo(redis, { account, duration: seconds, id, now });
    if (!billing) {
      const balance = await getBalanceTenths(redis, account);
      return E(402, `Not enough credits for the ${seconds}s final — it costs ${videoCredits(seconds)} credits and your balance is ${tenthsToCredits(balance)}. Buy a credit pack to keep going.`, "insufficient_credits", { balanceCredits: tenthsToCredits(balance), neededCredits: videoCredits(seconds) });
    }
  }
  const undo = async (reservations = []) => {
    const guard = createGuard(redis);
    for (const r of reservations) await guard.release(r).catch(() => {});
    await refundVideo(redis, billing, id, now).catch(() => {});
  };

  const centsEach = pack ? finalPerClipCents() : estimateCents(seconds);
  const reserved = await reserveAll(redis, { account, id, centsEach, count: n, deps, now });
  if (reserved.error) { await undo(); return reserved.error; }
  const reservations = reserved.reservations;

  const job = {
    ...baseJob({ id, account, billing, deps, now, seconds, input, studio, estimateCents: centsEach * n }),
    kind: "final", preview_id: preview.id, resolution: "720p",
    // startShot reads the direction from preview_inputs; the final carries
    // the same stored inputs so its shots are worded identically.
    preview_inputs: clone(inputs),
    ...(pack
      ? { pack: packRecord({ seconds, n, chain, split, reservations, direction: inputs.prompt, studio, photoUrls: inputs.photos }) }
      : { reservation: reservations[0] }),
  };
  let started;
  try {
    started = await startShot({
      job, i: 0, deps, resolution: "720p",
      images: pack ? split[0].map((g) => images[g]) : images,
    });
  } catch (err) {
    await undo(reservations);
    return E(502, `The video service did not start the final: ${err.message}. ${billing ? "Your credits were refunded." : "Your daily budget was refunded."}`, "provider_failed", { refunded: true });
  }
  try {
    await saveJob(redis, job, JOB_TTL_SECONDS);
    preview.final_job_id = id;
    preview.final_credits_charged = billing ? videoCredits(seconds) : 0;
    preview.updatedAt = deps.now();
    await saveJob(redis, preview, JOB_TTL_SECONDS);
  } catch (err) {
    return E(500, `The final started but could not be saved: ${err.message}`, "storage_error", { job_id: id });
  }
  return { job, preview };
}
