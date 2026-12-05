// Deps for /api/launch-kit. Builds on the CMA/Presentations plumbing
// (same auth gate, Redis, MLS config) and adds the kit's own AI call + cap.
import { defaultDeps as presentDeps } from "./present-http.js";
import { textModel, claudeExtras, claudeClientOptions, claudeText } from "./ai-models.js";

export const DEFAULT_KIT_DAILY_CAP = 20;

async function anthropicKit(env, { system, user }) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const anthropic = new Anthropic(claudeClientOptions(env.ANTHROPIC_API_KEY, env));
  const model = textModel(env);
  const msg = await anthropic.messages.create({
    model,
    max_tokens: 3000,
    ...claudeExtras(model, env),
    system,
    messages: [{ role: "user", content: user }],
  });
  return claudeText(msg);
}

export function kitCapFrom(env) {
  const v = Number(env.LAUNCH_KIT_DAILY_CAP);
  return Number.isFinite(v) && v >= 0 && env.LAUNCH_KIT_DAILY_CAP !== "" && env.LAUNCH_KIT_DAILY_CAP !== undefined ? Math.floor(v) : DEFAULT_KIT_DAILY_CAP;
}

export function defaultDeps(env = process.env) {
  const base = presentDeps(env);
  return {
    ...base,
    generate: (prompts) => anthropicKit(env, prompts),
    kitCap: () => kitCapFrom(env),
    newId: undefined,
  };
}
