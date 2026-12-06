// Deps for /api/crm. Same auth gate + Redis as the other phase routes, plus
// the follow-up AI call, its per-agent cap, and the (mockable) FUB client.
import { defaultDeps as presentDeps } from "./present-http.js";
import { fubCredFrom, makeFubClient } from "./crm-fub.js";
import { textModel, claudeExtras, claudeClientOptions } from "./ai-models.js";

export const DEFAULT_CRM_AI_DAILY_CAP = 30;
export const DEFAULT_LEAD_SNAPSHOT_DAILY_CAP = 30;

async function anthropicDraft(env, { system, user }) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const anthropic = new Anthropic(claudeClientOptions(env.ANTHROPIC_API_KEY, env));
  const model = textModel(env);
  const msg = await anthropic.messages.create({ model, max_tokens: 600, ...claudeExtras(model, env), system, messages: [{ role: "user", content: user }] });
  return msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
}

export function crmCapFrom(env) {
  const raw = env.CRM_AI_DAILY_CAP; const v = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_CRM_AI_DAILY_CAP;
}

// Per-agent daily cap on AI-written snapshot next steps (owner exempt).
export function snapshotCapFrom(env) {
  const raw = env.LEAD_SNAPSHOT_DAILY_CAP; const v = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_LEAD_SNAPSHOT_DAILY_CAP;
}

export function defaultDeps(env = process.env) {
  return {
    ...presentDeps(env),
    generate: (p) => anthropicDraft(env, p),
    crmCap: () => crmCapFrom(env),
    snapshotCap: () => snapshotCapFrom(env),
    // -> { connected, client } for this request's account (cookie-bound OAuth login)
    fub: (req, res, account) => {
      const cred = fubCredFrom(req, account, { env, setCookie: (c) => res.setHeader("Set-Cookie", c) });
      return cred.connected ? { connected: true, client: makeFubClient(cred, { env }) } : { connected: false };
    },
    newId: undefined,
  };
}
