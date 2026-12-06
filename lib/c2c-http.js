// Deps for /api/c2c. Same auth gate + Redis as CMA/Presentations/Launch Kit,
// plus the status-email AI call (Sonnet) and the contract/deadline review
// call (Opus), each with the per-agent daily cap.
import { defaultDeps as presentDeps } from "./present-http.js";
import { textModel, c2cModel, claudeExtras, claudeClientOptions, claudeText } from "./ai-models.js";

export const DEFAULT_C2C_DAILY_CAP = 20;
// Status emails turn thinking off on Sonnet, so 800 is enough for a short draft.
// Opus 5.5 review cannot turn thinking off; those tokens count against the cap.
export const C2C_EMAIL_MAX_TOKENS = 800;
export const C2C_REVIEW_MAX_TOKENS = 4096;

export async function anthropicMessage(env, { model, max_tokens, system, user }, createClient) {
  const anthropic = createClient
    ? createClient()
    : new (await import("@anthropic-ai/sdk")).default(claudeClientOptions(env.ANTHROPIC_API_KEY, env));
  const msg = await anthropic.messages.create({
    model,
    max_tokens,
    ...claudeExtras(model, env),
    system,
    messages: [{ role: "user", content: user }],
  });
  return claudeText(msg);
}

export function anthropicEmail(env, p, createClient) {
  return anthropicMessage(env, { model: textModel(env), max_tokens: C2C_EMAIL_MAX_TOKENS, ...p }, createClient);
}

export function anthropicReview(env, p, createClient) {
  return anthropicMessage(env, { model: c2cModel(env), max_tokens: C2C_REVIEW_MAX_TOKENS, ...p }, createClient);
}

export function c2cCapFrom(env) {
  const raw = env.C2C_DAILY_CAP;
  const v = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_C2C_DAILY_CAP;
}

export function defaultDeps(env = process.env) {
  return {
    ...presentDeps(env),
    generate: (p) => anthropicEmail(env, p),
    review: (p) => anthropicReview(env, p),
    c2cCap: () => c2cCapFrom(env),
    newId: undefined,
  };
}
