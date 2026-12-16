// POST /api/video-studio { action, ... } — the two Listing Video add-ons.
//   options    -> voices, languages, rooms, styles, staging rules, labels, caps used today
//   sample     -> a clearly labeled SAMPLE listing
//   script     -> narration script from the listing facts the agent typed (template, or AI draft that is checked)
//   check      -> fair-housing + no-invented-facts flags for an edited script
//   voiceover  -> AI narration audio for a checked script (preset voice, EN/ES). Capped per agent.
//   stage      -> virtually stage ONE empty-room photo. Capped per agent. Returns the staged photo, the
//                 original's hash, the "Virtually staged" label, and a signed receipt.
//   captions / check_caption -> social captions (IG, FB, X, WhatsApp, TikTok, Snapchat), checked
//   brand_get / brand_set    -> the agent's saved branding profile (headshot, logo, colors, contact)
//   publish    -> a public, expiring client share page (video + facts + branding) via the existing share links
//   floorplan  -> "coming soon" (always 501; nothing is accepted or sent)
//   plan       -> export metadata + finishing plan for the picks so far (verifies the receipts)
//
// EVERY paid call (Claude script, TTS, staging) goes through deps.providers, which are stubs by
// default (lib/video-studio-providers.js). Same access rule as /api/video: owner only until
// VIDEO_ALLOW_AGENTS=1. Daily caps: VIDEO_VOICEOVER_DAILY_CAP / VIDEO_STAGING_DAILY_CAP (default 10, owner uncapped).
import { normalizeListing, ListingError } from "../lib/listing-facts.js";
import { SAMPLE_LISTING, SAMPLE_LABEL } from "../lib/launch-kit.js";
import { DURATIONS, DEFAULT_DURATION, addonEstimateCents, guardLimits } from "../lib/video-config.js";
import { createGuard, GuardError } from "../lib/video-guard.js";
import { pricingSummary } from "../lib/video-pricing.js";
import { billingStorageConfig, getBalanceTenths } from "../lib/billing-store.js";
import { tenthsToCredits } from "../lib/billing-config.js";
import { setCors } from "../lib/video-http.js";
import { STORAGE_NOT_CONFIGURED } from "../lib/video-store.js";
import { accountStatus } from "../lib/accounts-store.js";
import { decodeImage, ValidationError } from "../lib/video-validate.js";
import { checkScript, scriptBlocks, templateScript, writeScript, wordCount } from "../lib/video-script.js";
import {
  VOICES, LANGUAGES, ROOM_TYPES, STYLES, DEFAULT_STYLE, STAGED_LABEL, STAGED_LABEL_LONG, VOICEOVER_LABEL,
  DEFAULT_VOICE, voiceById, langOf, wordBudget, MAX_SCRIPT_CHARS,
} from "../lib/video-studio-config.js";
import { STAGING_RULES, stagingPrompt, isRoom, isStyle, verifyStagedResult, signReceipt, verifyReceipt, sha256 } from "../lib/video-staging.js";
import { buildStudioPlan, resolveStudio, PlanError } from "../lib/video-export.js";
import { defaultStudioDeps, gateVideo, takeCap, giveBackCap, capUsed } from "../lib/video-studio-http.js";
import { PLATFORMS, PLATFORM_IDS, templateCaptions, writeCaptions, checkCaption } from "../lib/video-captions.js";
import { normalizeBranding, getBranding, setBranding, publicBranding, BrandError, DEFAULT_COLORS } from "../lib/video-branding.js";
import { createShare, MAX_SHARE_BYTES } from "../lib/share-store.js";
import { loadJob } from "../lib/video-store.js";
import { isPackSeconds, narrationTarget, mainSeconds, MAX_PACK_IMAGES } from "../lib/video-pack-config.js";
import { MOTIONS, DEFAULT_MOTION, FIX_LIMITS, FIX_POLICY } from "../lib/video-studio-config.js";
import {
  voiceoverEnabled, elevenLabsConfigured, elevenLabsOptions, elevenLabsVoiceById,
  createElevenLabsTts, VoiceoverNotConfiguredError, CUSTOM_VOICE_ID_ENABLED, isValidCustomVoiceId,
} from "../lib/elevenlabs-tts.js";

export const config = { maxDuration: 120 }; // a 60-second narration takes the voice service a while

const MAX_STAGE_BYTES = 3 * 1024 * 1024; // the staged copy travels back in the JSON response

const str = (v, n) => String(v ?? "").trim().slice(0, n);
function readBody(req) {
  try { const b = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); return b && typeof b === "object" ? b : null; } catch { return null; }
}
// Narration length target in seconds. A 30/45/60 full-length video is ONE video with ONE narration across all of it
// (minus the crossfade overlaps, and leaving room so nothing is cut off), so the script targets that length.
function durationOf(v) {
  if (isPackSeconds(v)) return narrationTarget(Number(v));
  const d = v === undefined || v === null || v === "" ? DEFAULT_DURATION : Number(v);
  if (!Number.isInteger(d) || !DURATIONS.includes(d)) throw new ValidationError(`Length must be one of ${DURATIONS.join(", ")} seconds.`, "bad_duration");
  return d;
}

export function createVideoStudioHandler(deps) {
  const now = () => deps.now();
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
    const account = gateVideo(req, res, deps);
    if (!account) return;
    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "Bad request body.", code: "bad_body" });
    const action = String(body.action || "");
    const owner = account === "owner";
    const secret = deps.env.APP_SECRET;

    try {
      if (action === "sample") return res.status(200).json({ listing: SAMPLE_LISTING, label: SAMPLE_LABEL });

      // Agent accounts need storage (caps live in Redis) and an active account.
      let redis = null;
      if (!owner) {
        const cfg = deps.storageConfig();
        if (!cfg.ok) return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured" });
        redis = deps.makeRedis(cfg);
        if (account.startsWith("u_") && (await accountStatus(redis, account)) !== "active") {
          return res.status(403).json({ error: "This account is not active. Contact the owner.", code: "account_not_active" });
        }
      }
      const cap = (kind) => (kind === "voiceover" ? deps.voiceoverCap() : kind === "captions" ? deps.captionsCap() : deps.stagingCap());
      // Owner-or-agent Redis access for features that always store something (branding, share links).
      const storage = () => {
        if (redis) return redis;
        const cfg = deps.storageConfig();
        if (!cfg.ok) return null;
        redis = deps.makeRedis(cfg);
        return redis;
      };

      // ---- paid-step helpers (real providers only; the stubs cost nothing) ----
      const live = !deps.providers.stub;
      // Reserve the step's estimated dollars against the shared daily cap. -> { guard, reservation } | { fail: [status, body] }
      const reserveSpend = async (kind, opts) => {
        if (!live) return {};
        const r = storage();
        if (!r) return { fail: [503, { error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured" }] };
        const guard = createGuard(r);
        try { return { guard, reservation: await guard.reserveSpend({ estimateCents: addonEstimateCents(kind, opts), dailyCapCents: guardLimits(deps.env).dailyCapCents, now: now() }) }; }
        catch (err) { if (err instanceof GuardError) return { fail: [err.status, { error: err.message, code: err.code }] }; throw err; }
      };
      const releaseSpend = async (sp) => { if (sp && sp.guard && sp.reservation) await sp.guard.releaseSpend(sp.reservation).catch(() => {}); };

      if (action === "options") {
        const caps = { voiceover: null, staging: null, captions: null };
        if (!owner) {
          caps.captions = null;
          for (const kind of ["voiceover", "staging", "captions"]) caps[kind] = { used: await capUsed(redis, { kind, account, now: now() }), cap: cap(kind) };
        }
        const elOn = voiceoverEnabled(deps.env);
        const el = elOn ? elevenLabsOptions(deps.env) : null;
        return res.status(200).json({
          voices: [
            ...(el ? el.voices : []),
            ...VOICES.map((v) => ({ id: v.id, label: v.label })),
          ], default_voice: DEFAULT_VOICE,
          ...(el ? { elevenlabs: el } : {}),
          languages: Object.fromEntries(Object.entries(LANGUAGES).map(([k, v]) => [k, { label: v.label, bcp47: v.bcp47 }])),
          rooms: ROOM_TYPES, styles: STYLES, default_style: DEFAULT_STYLE,
          staging_rules: STAGING_RULES, labels: { staged: STAGED_LABEL, staged_long: STAGED_LABEL_LONG, voiceover: VOICEOVER_LABEL },
          max_script_chars: MAX_SCRIPT_CHARS, caps, stub: !!deps.providers.stub,
          platforms: Object.fromEntries(PLATFORM_IDS.map((id) => [id, { label: PLATFORMS[id].label, limit: PLATFORMS[id].limit }])),
          motions: Object.fromEntries(Object.entries(MOTIONS).map(([k, v]) => [k, v.label])), default_motion: DEFAULT_MOTION,
          fix_limits: FIX_LIMITS, fix_policy: FIX_POLICY, default_colors: DEFAULT_COLORS,
          live: !deps.providers.stub, pricing: pricingSummary(), owner,
          ...(!owner && billingStorageConfig(deps.env).ok ? { balance_credits: tenthsToCredits(await getBalanceTenths(redis, account)) } : {}),
        });
      }

      if (action === "script" || action === "check" || action === "voiceover") {
        const listing = normalizeListing(body.listing || {});
        const lang = langOf(body.lang);
        const duration = durationOf(body.duration);

        if (action === "script") {
          const budget = wordBudget(duration, lang);
          if (body.ai !== true) {
            const script = templateScript(listing, lang, duration);
            return res.status(200).json({ script, source: "template", flags: checkScript(script, listing, { lang, durationSeconds: duration }), word_budget: budget, words: wordCount(script) });
          }
          // AI draft: counts against the per-agent voiceover cap (script drafts and renders each counted).
          if (!owner) {
            const took = await takeCap(redis, { kind: "voiceover-script", account, cap: cap("voiceover"), now: now() });
            if (!took.ok) {
              const script = templateScript(listing, lang, duration);
              return res.status(200).json({ script, source: "template", reason: "daily_cap", flags: checkScript(script, listing, { lang, durationSeconds: duration }), word_budget: budget, words: wordCount(script) });
            }
          }
          const sp = await reserveSpend("script");
          if (sp.fail) return res.status(sp.fail[0]).json(sp.fail[1]);
          const out = await writeScript(listing, { lang, durationSeconds: duration, agent: {}, generate: (p) => deps.providers.generate({ ...p, kind: "script" }) });
          if (out.source !== "ai") await releaseSpend(sp); // the draft failed or was rejected: give the budget back
          return res.status(200).json({ ...out, word_budget: budget, words: wordCount(out.script) });
        }

        const script = str(body.script, MAX_SCRIPT_CHARS + 500);
        const flags = checkScript(script, listing, { lang, durationSeconds: duration });
        if (action === "check") return res.status(200).json({ flags, words: wordCount(script), word_budget: wordBudget(duration, lang) });

        // voiceover
        // ElevenLabs presets exist only behind LISTING_VIDEO_VOICEOVER_ENABLED.
        // A custom voice id is rejected while that option is off, before any
        // cap, charge, or provider call. No cloning, no uploaded voices.
        if (body.custom_voice_id != null && String(body.custom_voice_id).trim() !== "") {
          if (!CUSTOM_VOICE_ID_ENABLED || !isValidCustomVoiceId(body.custom_voice_id)) {
            return res.status(400).json({ error: "Pick one of the preset voices.", code: "bad_voice" });
          }
        }
        const elVoice = voiceoverEnabled(deps.env) ? elevenLabsVoiceById(body.voice || "") : null;
        const voice = elVoice || voiceById(body.voice || DEFAULT_VOICE);
        if (!voice) return res.status(400).json({ error: "Pick one of the preset voices.", code: "bad_voice" });
        // ElevenLabs runs only when the flag is on AND providers are live.
        // Live with no key: gracefully unavailable (503) before the cap or
        // any charge. Providers stubbed: the free stub runs, as today.
        const useElevenLabs = !!elVoice && live;
        if (useElevenLabs && !elevenLabsConfigured(deps.env) && !deps.elevenLabsTts) {
          const err = new VoiceoverNotConfiguredError();
          return res.status(err.status).json({ error: err.message, code: err.code });
        }
        if (scriptBlocks(flags)) {
          return res.status(422).json({ error: "The script has wording that breaks the fair-housing or no-invented-facts rules. Fix the flagged parts, then try again. Nothing was sent or charged.", code: "script_flagged", flags });
        }
        if (!owner) {
          const took = await takeCap(redis, { kind: "voiceover", account, cap: cap("voiceover"), now: now() });
          if (!took.ok) return res.status(429).json({ error: `Daily voiceover limit reached (${took.cap}). It resets at midnight Central. Nothing was sent or charged.`, code: "daily_cap", used: took.used, cap: took.cap });
        }
        const sp = await reserveSpend("voiceover", { seconds: duration });
        if (sp.fail) {
          if (!owner) await giveBackCap(redis, { kind: "voiceover", account, now: now() });
          return res.status(sp.fail[0]).json(sp.fail[1]);
        }
        const refId = deps.newId();
        // One free redo is included with a paid voiceover: the receipt of the paid one (rid) can be handed back ONCE
        // (body.redo_of) for a second try that costs no credits. The claim is released if the redo fails.
        let redoClaim = null;
        if (!owner && live && body.redo_of) {
          const prev = verifyReceipt(secret, body.redo_of);
          if (prev && prev.t === "vo" && prev.account === account && prev.rid && Number.isFinite(prev.iat) && now() - prev.iat <= 7 * 86400_000 && await redis.setNx(`vstudio:vo-redo:${prev.rid}`, "1", 8 * 86400)) redoClaim = prev.rid;
        }
        const paid = redoClaim ? { ok: true, via: "free_redo" } : await deps.credits.charge({ account, kind: "voiceover", units: 1, refId });
        if (!paid || paid.ok === false) {
          if (!owner) await giveBackCap(redis, { kind: "voiceover", account, now: now() });
          await releaseSpend(sp);
          return res.status(402).json({ error: (paid && paid.error) || "Not enough credits for a voiceover.", code: (paid && paid.code) || "insufficient_credits" });
        }
        const giveBack = async () => {
          if (!owner) await giveBackCap(redis, { kind: "voiceover", account, now: now() });
          await releaseSpend(sp);
          if (redoClaim) await redis.del(`vstudio:vo-redo:${redoClaim}`).catch(() => {}); // the free redo is not used up by a failure
          else await deps.credits.refund({ account, kind: "voiceover", units: 1, refId }).catch(() => {});
        };
        const fail = async (status, message, code) => { await giveBack(); return res.status(status).json({ error: `${message} Your daily allowance and credits were returned.`, code, refunded: true }); };
        let audio;
        try {
          audio = useElevenLabs
            ? await (deps.elevenLabsTts || createElevenLabsTts({ apiKey: deps.env.ELEVENLABS_API_KEY, fetchImpl: deps.fetchImpl }))
                .synthesize({ text: script, voice: { id: voice.id }, language: LANGUAGES[lang].bcp47 })
            : await deps.providers.synthesize({ text: script, voice: { id: voice.id, providerVoice: voice.providerVoice }, language: LANGUAGES[lang].bcp47 });
        } catch (err) {
          return fail(err && err.status ? err.status : 502, `The voice service did not finish: ${err && err.message}.`, (err && err.code) || "provider_failed");
        }
        // The narration must fit the clip it will be laid over (the real voice can run slower than the estimate).
        if (!audio.stub && audio.durationSec > duration + 0.5) {
          return fail(422, `The narration runs ${audio.durationSec}s but the video allows ${duration}s. Shorten the script or pick a longer length.`, "voiceover_too_long");
        }
        // Real narration is kept server-side so the composer can lay it under the video (the receipt is signed with its address).
        let audioUrl;
        if (!audio.stub) {
          const cfg = deps.storageConfig();
          if (!cfg.ok) return fail(503, "Storage is not connected, so the narration could not be kept.", "storage_not_configured");
          try { audioUrl = await deps.makeBlob(cfg).putAsset(`listing-video/narration/${refId}.${audio.mime === "audio/mpeg" ? "mp3" : "wav"}`, audio.bytes, audio.mime); }
          catch (err) { return fail(502, "The narration could not be saved.", "storage_error"); }
        }
        const audioHash = sha256(audio.bytes);
        const redoAvailable = !owner && live && !redoClaim && !audio.stub; // this one was paid for, so its free redo is still unused
        const receipt = signReceipt(secret, { t: "vo", account, script_sha256: sha256(Buffer.from(script)), voice: voice.id, provider: audio.provider || (audio.stub ? "stub" : "gemini"), lang, words: wordCount(script), audio_sha256: audioHash, duration_sec: audio.durationSec, ...(audioUrl ? { audio_url: audioUrl } : {}), ...(redoAvailable ? { rid: refId } : {}), iat: now() });
        return res.status(200).json({
          audio: { mime: audio.mime, base64: audio.bytes.toString("base64"), duration_sec: audio.durationSec, sha256: audioHash, stub: !!audio.stub },
          voice: voice.id, provider: audio.provider || (audio.stub ? "stub" : "gemini"), lang, words: wordCount(script), label: VOICEOVER_LABEL, receipt,
          charged: !owner && live && !redoClaim, free_redo: redoAvailable ? { available: true, redo_of: receipt } : { available: false, used: !!redoClaim },
          ...(audio.stub ? { notice: "Demo audio: the voice service is not connected yet, so this track is silent." } : {}),
        });
      }

      if (action === "stage") {
        const photo = Number(body.photo);
        if (!Number.isInteger(photo) || photo < 1 || photo > MAX_PACK_IMAGES) return res.status(400).json({ error: `Say which photo (1 to ${MAX_PACK_IMAGES}) this is.`, code: "bad_photo_number" });
        if (body.acknowledged !== true) return res.status(400).json({ error: "Please confirm what virtual staging does and doesn't change.", code: "ack_staging" });
        const room = str(body.room, 20), style = str(body.style || DEFAULT_STYLE, 20);
        if (!isRoom(room)) return res.status(400).json({ error: "Pick the room type for this photo.", code: "bad_room" });
        if (!isStyle(style)) return res.status(400).json({ error: "Pick a furniture style.", code: "bad_style" });
        const image = decodeImage(body.image, photo - 1);
        if (image.bytes.length > MAX_STAGE_BYTES) return res.status(400).json({ error: "That photo is too large to stage. Use a smaller copy (under 3 MB).", code: "image_too_large" });

        if (!owner) {
          const took = await takeCap(redis, { kind: "staging", account, cap: cap("staging"), now: now() });
          if (!took.ok) return res.status(429).json({ error: `Daily staging limit reached (${took.cap} photos). It resets at midnight Central. Nothing was sent or charged.`, code: "daily_cap", used: took.used, cap: took.cap });
        }
        const sp = await reserveSpend("staging");
        if (sp.fail) {
          if (!owner) await giveBackCap(redis, { kind: "staging", account, now: now() });
          return res.status(sp.fail[0]).json(sp.fail[1]);
        }
        const refId = deps.newId();
        const paid = await deps.credits.charge({ account, kind: "staging", units: 1, refId });
        if (!paid || paid.ok === false) {
          if (!owner) await giveBackCap(redis, { kind: "staging", account, now: now() });
          await releaseSpend(sp);
          return res.status(402).json({ error: (paid && paid.error) || "Not enough credits to stage a photo.", code: (paid && paid.code) || "insufficient_credits" });
        }
        const giveBack = async () => {
          if (!owner) await giveBackCap(redis, { kind: "staging", account, now: now() });
          await releaseSpend(sp);
          await deps.credits.refund({ account, kind: "staging", units: 1, refId }).catch(() => {});
        };
        let staged;
        try {
          staged = await deps.providers.stage({ image: { bytes: image.bytes, mime: image.mime_type }, prompt: stagingPrompt({ room, style }), room, style });
        } catch (err) {
          await giveBack();
          return res.status(err && err.status ? err.status : 502).json({ error: `The staging service did not finish: ${err && err.message}. Your daily allowance and credits were returned.`, code: (err && err.code) || "provider_failed", refunded: true });
        }
        const check = verifyStagedResult(image.bytes, staged.bytes, { mode: staged.stub ? "exact" : "aspect" });
        if (!check.ok) { await giveBack(); return res.status(502).json({ error: check.message + " Your daily allowance and credits were returned.", code: check.code, refunded: true }); }
        const originalHash = sha256(image.bytes), stagedHash = sha256(staged.bytes);
        const receipt = signReceipt(secret, { t: "stage", account, photo, original_sha256: originalHash, staged_sha256: stagedHash, room, style, iat: now() });
        return res.status(200).json({
          photo, room, style,
          staged: { mime: check.mime, base64: staged.bytes.toString("base64"), sha256: stagedHash, stub: !!staged.stub },
          original_sha256: originalHash, originals_kept: true,
          label: STAGED_LABEL, label_long: STAGED_LABEL_LONG, receipt,
          ...(staged.stub ? { notice: "Demo result: the staging service is not connected yet, so no furniture was added and this is your original photo." } : {}),
        });
      }


      if (action === "captions" || action === "check_caption") {
        const listing = normalizeListing(body.listing || {});
        const lang = langOf(body.lang);
        if (action === "check_caption") {
          if (!PLATFORMS[body.platform]) return res.status(400).json({ error: "Unknown platform.", code: "bad_platform" });
          const text = str(body.text, 6000);
          return res.status(200).json({ flags: checkCaption(body.platform, text, listing), length: text.length, limit: PLATFORMS[body.platform].limit });
        }
        const agent = { name: str(body.agent && body.agent.name, 80), phone: str(body.agent && body.agent.phone, 40) };
        if (body.ai !== true) {
          const captions = templateCaptions(listing, lang, agent);
          return res.status(200).json({ captions, source: "template", flags: Object.fromEntries(PLATFORM_IDS.map((id) => [id, checkCaption(id, captions[id], listing)])) });
        }
        if (!owner) {
          const took = await takeCap(redis, { kind: "captions", account, cap: cap("captions"), now: now() });
          if (!took.ok) {
            const captions = templateCaptions(listing, lang, agent);
            return res.status(200).json({ captions, source: "template", reason: "daily_cap", flags: Object.fromEntries(PLATFORM_IDS.map((id) => [id, checkCaption(id, captions[id], listing)])) });
          }
        }
        const sp = await reserveSpend("captions");
        if (sp.fail) return res.status(sp.fail[0]).json(sp.fail[1]);
        const refId = deps.newId();
        const paid = await deps.credits.charge({ account, kind: "captions", units: 1, refId });
        if (!paid || paid.ok === false) {
          await releaseSpend(sp);
          return res.status(402).json({ error: (paid && paid.error) || "Not enough credits for AI captions. The template captions are free.", code: (paid && paid.code) || "insufficient_credits" });
        }
        const out = await writeCaptions(listing, { lang, agent, generate: (p) => deps.providers.generate({ ...p, kind: "captions" }) });
        // Charge only on success: if no AI caption survived the checks, the credit goes back.
        if (out.source !== "ai") {
          await deps.credits.refund({ account, kind: "captions", units: 1, refId }).catch(() => {});
          await releaseSpend(sp);
          return res.status(200).json({ ...out, refunded: true });
        }
        return res.status(200).json(out);
      }

      if (action === "brand_get" || action === "brand_set") {
        const r = storage();
        if (!r) return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured" });
        if (action === "brand_get") return res.status(200).json({ branding: await getBranding(r, account), default_colors: DEFAULT_COLORS });
        const branding = normalizeBranding(body.branding || {});
        await setBranding(r, account, branding);
        return res.status(200).json({ branding });
      }

      if (action === "floorplan") {
        try { await deps.providers.walk({}); return res.status(501).json({ error: "Floor-plan walkthrough is coming soon.", code: "coming_soon" }); }
        catch (err) { return res.status(err && err.status ? err.status : 501).json({ error: (err && err.message) || "Coming soon.", code: (err && err.code) || "coming_soon" }); }
      }

      if (action === "publish") {
        const r = storage();
        if (!r) return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured" });
        const listing = normalizeListing(body.listing || {});
        const lang = langOf(body.lang);
        const hero = String(body.hero || "");
        if (hero && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(hero)) return res.status(400).json({ error: "The cover photo must be a JPEG, PNG, or WebP image.", code: "bad_photo" });
        // The video comes from the agent's own finished job, never from a URL the page sends.
        let videoUrl = "", staged = false, voiceover = false, held = false;
        if (body.job_id) {
          const job = await loadJob(r, String(body.job_id));
          if (!job || job.account !== account) return res.status(404).json({ error: "No such video job.", code: "not_found" });
          staged = !!(job.studio && job.studio.export_metadata.virtually_staged);
          voiceover = !!(job.studio && job.studio.export_metadata.ai_voiceover);
          if (job.status === "succeeded" && job.videoUrl) {
            if (staged && !job.studio.composed_url) held = true; // no burned-in label yet: don't publish the raw file
            else videoUrl = (job.studio && job.studio.composed_url) || job.videoUrl;
          }
        }
        // Staged cover photos must be flagged by the page; the share page always says so when anything is staged.
        if (body.cover_staged === true) staged = true;
        const profile = await getBranding(r, account);
        const disclosures = [lang === "es" ? "Video generado con IA." : "AI-generated video."];
        if (staged) disclosures.push(STAGED_LABEL_LONG[lang]);
        if (voiceover) disclosures.push(VOICEOVER_LABEL[lang]);
        const presentation = {
          kind: "video", v: 1, lang, created: new Date(now()).toISOString(), sample: listing.source === "sample",
          title: listing.address,
          listing: { address: listing.address, city: listing.city, state: listing.state, zip: listing.zip, price: listing.price, beds: listing.beds, baths: listing.baths, sqft: listing.sqft, features: listing.features.slice(0, 12) },
          hero, video_url: videoUrl, video_held: held, virtually_staged: staged, disclosures,
          branding: publicBranding(profile),
        };
        if (Buffer.byteLength(JSON.stringify(presentation)) > MAX_SHARE_BYTES) return res.status(413).json({ error: "Too large to publish. Use a smaller cover photo, headshot, or logo.", code: "too_large" });
        const out = await createShare(r, { secret, account, presentation, days: body.days || 30, nowMs: now(), newId: deps.newId });
        return res.status(200).json({ token: out.token, id: out.id, exp: out.exp, path: `/video-share.html?view=${encodeURIComponent(out.token)}`, video_held: held });
      }

      if (action === "plan") {
        const duration = isPackSeconds(body.duration) ? mainSeconds(Number(body.duration)) : durationOf(body.duration);
        const studio = body.studio && typeof body.studio === "object" ? body.studio : {};
        const resolved = resolveStudio({ secret, account, studio, duration, ratio: body.aspect_ratio || "16:9", now: now() });
        if (resolved) { const { compose_inputs, ...pub } = resolved; return res.status(200).json(pub); }
        return res.status(200).json(buildStudioPlan({ duration, ratio: body.aspect_ratio || "16:9", lang: studio.lang }));
      }

      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof ListingError || err instanceof ValidationError || err instanceof PlanError || err instanceof BrandError) return res.status(400).json({ error: err.message, code: err.code });
      console.error("video-studio error", err && err.message);
      return res.status(500).json({ error: "Something went wrong.", code: "error" });
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createVideoStudioHandler(defaultStudioDeps())(req, res);
  } catch (err) {
    console.error("video-studio fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
