// Deps for /api/launch-kit. Builds on the CMA/Presentations plumbing
// (same auth gate, Redis, MLS config) and adds the kit's own AI call + cap.
import { defaultDeps as presentDeps } from "./present-http.js";

export const DEFAULT_KIT_DAILY_CAP = 20;

async function anthropicKit(env, { system, user }) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const msg = await anthropic.messages.create({
    model: env.MODEL || "claude-sonnet-4-6",
    max_tokens: 3000,
    system,
    messages: [{ role: "user", content: user }],
  });
  return msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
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
