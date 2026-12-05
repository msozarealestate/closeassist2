// POST /api/video-studio { action, ... } — the two Listing Video add-ons.
//   options    -> voices, languages, rooms, styles, staging rules, labels, caps used today
//   sample     -> a clearly labeled SAMPLE listing
//   script     -> narration script from the listing facts the agent typed (template, or AI draft that is checked)
//   check      -> fair-housing + no-invented-facts flags for an edited script
//   voiceover  -> AI narration audio for a checked script (preset voice, EN/ES). Capped per agent.
//   stage      -> virtually stage ONE empty-room photo. Capped per agent. Returns the staged photo, the
//                 original's hash, the "Virtually staged" label, and a signed receipt.
//   plan       -> export metadata + finishing plan for the picks so far (verifies the receipts)
//
// EVERY paid call (Claude script, TTS, staging) goes through deps.providers, which are stubs by
// default (lib/video-studio-providers.js). Same access rule as /api/video: owner only until
// VIDEO_ALLOW_AGENTS=1. Daily caps: VIDEO_VOICEOVER_DAILY_CAP / VIDEO_STAGING_DAILY_CAP (default 10, owner uncapped).
import { normalizeListing, ListingError } from "../lib/listing-facts.js";
import { SAMPLE_LISTING, SAMPLE_LABEL } from "../lib/launch-kit.js";
import { DURATIONS, DEFAULT_DURATION } from "../lib/video-config.js";
import { setCors } from "../lib/video-http.js";
import { STORAGE_NOT_CONFIGURED } from "../lib/video-store.js";
import { accountStatus } from "../lib/accounts-store.js";
import { decodeImage, ValidationError } from "../lib/video-validate.js";
import { checkScript, scriptBlocks, templateScript, writeScript, wordCount } from "../lib/video-script.js";
import {
  VOICES, LANGUAGES, ROOM_TYPES, STYLES, DEFAULT_STYLE, STAGED_LABEL, STAGED_LABEL_LONG, VOICEOVER_LABEL,
  DEFAULT_VOICE, voiceById, langOf, wordBudget, MAX_SCRIPT_CHARS,
} from "../lib/video-studio-config.js";
import { STAGING_RULES, stagingPrompt, isRoom, isStyle, verifyStagedResult, signReceipt, sha256 } from "../lib/video-staging.js";
import { buildStudioPlan, resolveStudio, PlanError } from "../lib/video-export.js";
import { defaultStudioDeps, gateVideo, takeCap, giveBackCap, capUsed } from "../lib/video-studio-http.js";

export const config = { maxDuration: 60 };

const MAX_STAGE_BYTES = 3 * 1024 * 1024; // the staged copy travels back in the JSON response

const str = (v, n) => String(v ?? "").trim().slice(0, n);
function readBody(req) {
  try { const b = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); return b && typeof b === "object" ? b : null; } catch { return null; }
}
function durationOf(v) {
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
      const cap = (kind) => (kind === "voiceover" ? deps.voiceoverCap() : deps.stagingCap());

      if (action === "options") {
        const caps = { voiceover: null, staging: null };
        if (!owner) {
          for (const kind of ["voiceover", "staging"]) caps[kind] = { used: await capUsed(redis, { kind, account, now: now() }), cap: cap(kind) };
        }
        return res.status(200).json({
          voices: VOICES.map((v) => ({ id: v.id, label: v.label })), default_voice: DEFAULT_VOICE,
          languages: Object.fromEntries(Object.entries(LANGUAGES).map(([k, v]) => [k, { label: v.label, bcp47: v.bcp47 }])),
          rooms: ROOM_TYPES, styles: STYLES, default_style: DEFAULT_STYLE,
          staging_rules: STAGING_RULES, labels: { staged: STAGED_LABEL, staged_long: STAGED_LABEL_LONG, voiceover: VOICEOVER_LABEL },
          max_script_chars: MAX_SCRIPT_CHARS, caps, stub: !!deps.providers.stub,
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
          const out = await writeScript(listing, { lang, durationSeconds: duration, agent: {}, generate: (p) => deps.providers.generate(p) });
          return res.status(200).json({ ...out, word_budget: budget, words: wordCount(out.script) });
        }

        const script = str(body.script, MAX_SCRIPT_CHARS + 500);
        const flags = checkScript(script, listing, { lang, durationSeconds: duration });
        if (action === "check") return res.status(200).json({ flags, words: wordCount(script), word_budget: wordBudget(duration, lang) });

        // voiceover
        const voice = voiceById(body.voice || DEFAULT_VOICE);
        if (!voice) return res.status(400).json({ error: "Pick one of the preset voices.", code: "bad_voice" });
        if (scriptBlocks(flags)) {
          return res.status(422).json({ error: "The script has wording that breaks the fair-housing or no-invented-facts rules. Fix the flagged parts, then try again. Nothing was sent or charged.", code: "script_flagged", flags });
        }
        if (!owner) {
          const took = await takeCap(redis, { kind: "voiceover", account, cap: cap("voiceover"), now: now() });
          if (!took.ok) return res.status(429).json({ error: `Daily voiceover limit reached (${took.cap}). It resets at midnight Central. Nothing was sent or charged.`, code: "daily_cap", used: took.used, cap: took.cap });
        }
        const refId = deps.newId();
        const paid = await deps.credits.charge({ account, kind: "voiceover", units: 1, refId });
        if (!paid || paid.ok === false) {
          if (!owner) await giveBackCap(redis, { kind: "voiceover", account, now: now() });
          return res.status(402).json({ error: (paid && paid.error) || "Not enough credits for a voiceover.", code: "insufficient_credits" });
        }
        let audio;
        try {
          audio = await deps.providers.synthesize({ text: script, voice: { id: voice.id, providerVoice: voice.providerVoice }, language: LANGUAGES[lang].bcp47 });
        } catch (err) {
          if (!owner) await giveBackCap(redis, { kind: "voiceover", account, now: now() });
          await deps.credits.refund({ account, kind: "voiceover", units: 1, refId }).catch(() => {});
          return res.status(err && err.status ? err.status : 502).json({ error: `The voice service did not finish: ${err && err.message}. Your daily allowance and credits were returned.`, code: (err && err.code) || "provider_failed", refunded: true });
        }
        const audioHash = sha256(audio.bytes);
        const receipt = signReceipt(secret, { t: "vo", account, script_sha256: sha256(Buffer.from(script)), voice: voice.id, lang, words: wordCount(script), audio_sha256: audioHash, duration_sec: audio.durationSec, iat: now() });
        return res.status(200).json({
          audio: { mime: audio.mime, base64: audio.bytes.toString("base64"), duration_sec: audio.durationSec, sha256: audioHash, stub: !!audio.stub },
          voice: voice.id, lang, words: wordCount(script), label: VOICEOVER_LABEL, receipt,
          ...(audio.stub ? { notice: "Demo audio: the voice service is not connected yet, so this track is silent." } : {}),
        });
      }

      if (action === "stage") {
        const photo = Number(body.photo);
        if (!Number.isInteger(photo) || photo < 1 || photo > 6) return res.status(400).json({ error: "Say which photo (1 to 6) this is.", code: "bad_photo_number" });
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
        const refId = deps.newId();
        const paid = await deps.credits.charge({ account, kind: "staging", units: 1, refId });
        if (!paid || paid.ok === false) {
          if (!owner) await giveBackCap(redis, { kind: "staging", account, now: now() });
          return res.status(402).json({ error: (paid && paid.error) || "Not enough credits to stage a photo.", code: "insufficient_credits" });
        }
        const giveBack = async () => {
          if (!owner) await giveBackCap(redis, { kind: "staging", account, now: now() });
          await deps.credits.refund({ account, kind: "staging", units: 1, refId }).catch(() => {});
        };
        let staged;
        try {
          staged = await deps.providers.stage({ image: { bytes: image.bytes, mime: image.mime_type }, prompt: stagingPrompt({ room, style }), room, style });
        } catch (err) {
          await giveBack();
          return res.status(err && err.status ? err.status : 502).json({ error: `The staging service did not finish: ${err && err.message}. Your daily allowance and credits were returned.`, code: (err && err.code) || "provider_failed", refunded: true });
        }
        const check = verifyStagedResult(image.bytes, staged.bytes);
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

      if (action === "plan") {
        const duration = durationOf(body.duration);
        const studio = body.studio && typeof body.studio === "object" ? body.studio : {};
        const resolved = resolveStudio({ secret, account, studio, duration, ratio: body.aspect_ratio || "16:9", now: now() });
        return res.status(200).json(resolved || buildStudioPlan({ duration, ratio: body.aspect_ratio || "16:9", lang: studio.lang }));
      }

      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (err) {
      if (err instanceof ListingError || err instanceof ValidationError || err instanceof PlanError) return res.status(400).json({ error: err.message, code: err.code });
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
