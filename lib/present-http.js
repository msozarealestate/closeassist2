// Shared plumbing for the CMA / Presentations / MLS / brokerage routes.
// Same signed x-app-token + x-app-client check as the other routes.
import { accountOf } from "./auth.js";
import { setCors, APP_CLIENT } from "./video-http.js";
import { accountStatus } from "./accounts-store.js";
import { presentStorageConfig, createPresentRedis } from "./present-redis.js";
import { mlsConfig, createMlsClient } from "./mls-grid.js";
import { textModel, claudeExtras, claudeClientOptions, claudeText } from "./ai-models.js";

export { setCors };

export const DEFAULT_NARRATIVE_DAILY_CAP = 20;

export function readBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return req.body;
}

// level: "any" (owner, guest, any signed-in agent that is active),
//        "member" (owner or ACTIVE u_ agent; not guest),
//        "owner".
// Returns the account string, or null after sending the rejection.
export async function gate(req, res, deps, level = "any") {
  const env = deps.env || process.env;
  if (req.headers["x-app-client"] !== APP_CLIENT) {
    res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app.", code: "bad_client" });
    return null;
  }
  if (!env.APP_SECRET) {
    res.status(500).json({ error: "Server missing APP_SECRET.", code: "server_config" });
    return null;
  }
  const account = accountOf(env.APP_SECRET, req.headers["x-app-token"]);
  if (!account) {
    res.status(401).json({ error: "Session expired — please log in again.", code: "auth_required" });
    return null;
  }
  if (level === "owner" && account !== "owner") {
    res.status(403).json({ error: "Only the account owner can do this.", code: "owner_only" });
    return null;
  }
  if (level === "member" && account === "guest") {
    res.status(403).json({ error: "Guest sessions can't use this. Sign in with an agent account.", code: "guest_not_allowed" });
    return null;
  }
  if (account.startsWith("u_")) {
    const cfg = deps.storageConfig();
    if (!cfg.ok) {
      res.status(503).json({ error: "Account storage isn't connected, so agent accounts can't be checked.", code: "storage_not_configured" });
      return null;
    }
    const status = await accountStatus(deps.makeRedis(cfg), account);
    if (status !== "active") {
      res.status(403).json({ error: "This account is not active. Contact the owner.", code: "account_not_active" });
      return null;
    }
  }
  return account;
}

async function anthropicGenerate(env, { system, user }) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const anthropic = new Anthropic(claudeClientOptions(env.ANTHROPIC_API_KEY, env));
  const model = textModel(env);
  const msg = await anthropic.messages.create({
    model,
    max_tokens: 900,
    ...claudeExtras(model, env),
    system,
    messages: [{ role: "user", content: user }],
  });
  return claudeText(msg);
}

// Real dependencies; tests pass their own (no network, no paid calls).
export function defaultDeps(env = process.env) {
  return {
    env,
    storageConfig: () => presentStorageConfig(env),
    makeRedis: (cfg) => createPresentRedis({ url: cfg.redisUrl, token: cfg.redisToken }),
    mlsConfig: () => mlsConfig(env),
    makeMlsClient: (cfg, redis) => createMlsClient({
      token: cfg.token,
      counter: redis ? {
        get: (k) => redis.get(k),
        set: (k, v, ttl) => redis.set(k, v, ttl),
        incr: async (k, ttl) => { const n = await redis.incrBy(k, 1); if (n === 1) await redis.expire(k, ttl); return n; },
      } : null,
    }),
    hasAiKey: () => !!env.ANTHROPIC_API_KEY,
    generate: (prompts) => anthropicGenerate(env, prompts),
    narrativeCap: () => Math.max(0, Number(env.CMA_NARRATIVE_DAILY_CAP || DEFAULT_NARRATIVE_DAILY_CAP)),
    now: () => Date.now(),
  };
}

// America/Chicago calendar day, same as the other daily caps.
export function chicagoDay(ms) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(ms));
}

