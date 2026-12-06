// Deps for /api/c2c. Same auth gate + Redis as CMA/Presentations/Launch Kit,
// plus the status-email AI call and its per-agent daily cap.
import { defaultDeps as presentDeps } from "./present-http.js";
import { textModel, claudeExtras, claudeClientOptions } from "./ai-models.js";

export const DEFAULT_C2C_DAILY_CAP = 20;

async function anthropicEmail(env, { system, user }) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const anthropic = new Anthropic(claudeClientOptions(env.ANTHROPIC_API_KEY, env));
  const model = textModel(env);
  const msg = await anthropic.messages.create({ model, max_tokens: 800, ...claudeExtras(model, env), system, messages: [{ role: "user", content: user }] });
  return msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
}

export function c2cCapFrom(env) {
  const raw = env.C2C_DAILY_CAP;
  const v = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_C2C_DAILY_CAP;
}

export function defaultDeps(env = process.env) {
  return { ...presentDeps(env), generate: (p) => anthropicEmail(env, p), c2cCap: () => c2cCapFrom(env), newId: undefined };
}
