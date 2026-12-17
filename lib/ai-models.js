// One place for every AI model ID and the request settings each one needs.
// Every ID is overridable by an env var; the defaults are the models Miguel
// approved on 2026-12-05 (prices and retirement dates read from the vendors'
// pages that day; see docs/AI_PROVIDERS.md).
//
//   MODEL                 text writing (analyze, generate, concierge, MCP, CMA, launch kit, presentations, scripts, C2C status emails)
//   C2C_MODEL             Contract-to-Close contract and deadline review / extraction only
//   CAPTIONS_MODEL        social captions (short, checked drafts)
//   VIDEO_MODEL           Gemini Omni video model (or meta/muse-video-2.0 to select Muse; see lib/video-generation.js)
//   VOICEOVER_MODEL       Gemini TTS model (preset voices only)
//   STAGING_MODEL         Gemini image-edit model for virtual staging
//   STAGING_IMAGE_SIZE    1K | 2K | 4K  (default 2K)

export const DEFAULT_TEXT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_CAPTIONS_MODEL = "claude-haiku-5-5";
export const DEFAULT_C2C_MODEL = "claude-opus-5-5";
export const DEFAULT_VIDEO_MODEL = "gemini-omni-1.2-flash";
// Meta Muse Video 2.0 on Vercel AI Gateway. Not the Gemini default. Selected
// only when VIDEO_MODEL is this id AND AI_PROVIDERS_LIVE is on (lib/video-generation.js).
export const MUSE_VIDEO_MODEL = "meta/muse-video-2.0";
export const DEFAULT_VOICEOVER_MODEL = "gemini-3.8-flash-tts";
export const DEFAULT_STAGING_MODEL = "gemini-nano-banana-2.1";
export const DEFAULT_STAGING_IMAGE_SIZE = "2K";

const clean = (v) => String(v ?? "").trim();
const pick = (env, name, dflt) => clean(env && env[name]) || dflt;

export const textModel = (env = process.env) => pick(env, "MODEL", DEFAULT_TEXT_MODEL);
export const captionsModel = (env = process.env) => pick(env, "CAPTIONS_MODEL", DEFAULT_CAPTIONS_MODEL);
export const c2cModel = (env = process.env) => pick(env, "C2C_MODEL", DEFAULT_C2C_MODEL);
export const videoModel = (env = process.env) => pick(env, "VIDEO_MODEL", DEFAULT_VIDEO_MODEL);
// Gemini Omni requests must not be sent the Muse slug. When VIDEO_MODEL names
// Muse, the Gemini body keeps the Omni default; the gateway adapter is chosen
// separately, and only while AI_PROVIDERS_LIVE is on.
export function geminiVideoModel(env = process.env) {
  const m = videoModel(env);
  return m === MUSE_VIDEO_MODEL ? DEFAULT_VIDEO_MODEL : m;
}
export const voiceoverModel = (env = process.env) => pick(env, "VOICEOVER_MODEL", DEFAULT_VOICEOVER_MODEL);
export const stagingModel = (env = process.env) => pick(env, "STAGING_MODEL", DEFAULT_STAGING_MODEL);
export function stagingImageSize(env = process.env) {
  const v = clean(env && env.STAGING_IMAGE_SIZE).toUpperCase();
  return ["1K", "2K", "4K"].includes(v) ? v : DEFAULT_STAGING_IMAGE_SIZE;
}

// ---- Claude request settings -------------------------------------------------
// Claude Sonnet 5.5 and Haiku 5.5 think by default ("adaptive"). Thinking tokens
// are billed as OUTPUT tokens and count against max_tokens, so a short cap
// (600 to 3000 here) could run out before any text. Writing jobs never needed
// up-front thinking, so we turn it off, exactly like the old models behaved:
//   claude-sonnet-5-5  thinking {type:"between_tools"}  (it rejects "disabled")
//   claude-haiku-5-5   thinking {type:"disabled"}
//   claude-sonnet-5    thinking {type:"disabled"}
//   claude-opus-5-5    thinking {type:"adaptive"}
//     Official Anthropic docs (Opus 5.5 "What's new" and the Thinking table,
//     read 2026-12-06): thinking is always on. Omit the field, or send
//     {type:"adaptive"} — they are equivalent. type "disabled", "between_tools",
//     and "enabled" all return HTTP 400. C2C review therefore sends "adaptive"
//     and uses a higher max_tokens cap so thinking plus the JSON answer can fit.
// Any other model ID (an older one set through MODEL / C2C_MODEL) gets no extra
// fields, so an override can never 400 on a field it does not know.
// TEXT_THINKING=adaptive turns default thinking back on for the writing models
// (then raise their max_tokens caps too). For Opus 5.5 that returns no field,
// which the API treats the same as "adaptive".
export const ANTHROPIC_VERSION_DEFAULT = "2026-10-21";
export const anthropicVersion = (env = process.env) => pick(env, "ANTHROPIC_VERSION", ANTHROPIC_VERSION_DEFAULT);

export function claudeExtras(model, env = process.env) {
  if (clean(env && env.TEXT_THINKING).toLowerCase() === "adaptive") return {};
  const m = clean(model);
  if (/^claude-sonnet-5-5(-|$)/.test(m)) return { thinking: { type: "between_tools" } };
  if (/^claude-opus-5-5(-|$)/.test(m)) return { thinking: { type: "adaptive" } };
  if (/^claude-(haiku-5-5|sonnet-5)(-|$)/.test(m)) return { thinking: { type: "disabled" } };
  return {};
}

// Anthropic SDK client options (the version header the new request fields are documented against).
export function claudeClientOptions(apiKey, env = process.env) {
  return { apiKey, defaultHeaders: { "anthropic-version": anthropicVersion(env) } };
}

// Text of a Messages response: ignores thinking / progress blocks, joins text blocks.
export function claudeText(msg) {
  return ((msg && msg.content) || []).filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim();
}
