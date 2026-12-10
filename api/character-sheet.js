// Character Sheet endpoint — standalone page backend (public/character-sheet.html).
// OFF unless CHARACTER_SHEET_ENABLED is on: every route answers 404 until
// then, like the tour planner. App-authenticated with the same signed
// x-app-token + x-app-client check as billing/tours; accounts come from
// the existing accounts system (login happens at /api/accounts — new
// accounts there still wait for owner approval; nothing here loosens
// that, opens public self-serve signup, or changes CORS).
//
//   POST /api/character-sheet { action: "create", consent: true,
//                               outfitLabel, photos: { front, face,
//                               leftProfile?, rightProfile?, outfit? } }
//   POST /api/character-sheet { action: "list" }
//   POST /api/character-sheet { action: "download", id }
//
// Photos arrive as base64 JSON ({ data } items), the same shape Listing
// Video accepts. All actions are scoped to the caller's account.
import { accountOf } from "../lib/auth.js";
import { setCors, APP_CLIENT } from "../lib/video-http.js";
import { accountStatus } from "../lib/accounts-store.js";
import { storageConfig, createUpstashRedis, createBlobStore, STORAGE_NOT_CONFIGURED } from "../lib/video-store.js";
import { freeSheetUsed, getBalanceTenths } from "../lib/billing-store.js";
import { tenthsToCredits } from "../lib/billing-config.js";
import {
  characterSheetEnabled, createSheetGenerator, createSheet, listSheets, getSheet,
} from "../lib/character-sheet.js";

export const config = { maxDuration: 60 };

function readBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return req.body;
}

export function defaultDeps(env = process.env) {
  return {
    env,
    storageConfig: () => storageConfig(env),
    makeRedis: (cfg) => createUpstashRedis({ url: cfg.redisUrl, token: cfg.redisToken }),
    makeBlob: (cfg) => createBlobStore({ token: cfg.blobToken }),
    makeGenerator: () => createSheetGenerator(env),
    now: () => Date.now(),
    newId: () => `cs_${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`,
  };
}

// Same caller check as lib/billing-http.js requireAccount.
function requireAccount(req, res, env) {
  if (req.headers["x-app-client"] !== APP_CLIENT) {
    res.status(403).json({ error: "This endpoint only accepts requests from the Character Sheet page.", code: "bad_client" });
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
  return account;
}

export function createCharacterSheetHandler(deps) {
  return async function handler(req, res) {
    setCors(req, res, "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "POST") return res.status(405).json({ error: "POST only." });

    const env = deps.env || process.env;
    res.setHeader("Cache-Control", "no-store");
    if (!characterSheetEnabled(env)) return res.status(404).json({ error: "Not found.", code: "not_found" });

    const account = requireAccount(req, res, env);
    if (!account) return;

    const body = readBody(req);
    if (!body) return res.status(400).json({ error: "That request was not valid JSON.", code: "bad_json" });
    const action = body.action || "";

    const cfg = deps.storageConfig();
    if (!cfg.ok) return res.status(503).json({ error: STORAGE_NOT_CONFIGURED, code: "storage_not_configured" });
    const redis = deps.makeRedis(cfg);

    try {
      if (action === "create") {
        // A disabled agent account's old token must not spend credits
        // (same rule as billing checkout).
        if (account.startsWith("u_") && (await accountStatus(redis, account)) !== "active") {
          return res.status(403).json({ error: "This account is not active. Contact the owner.", code: "account_not_active" });
        }
        const out = await createSheet({
          redis,
          blob: deps.makeBlob(cfg),
          generator: deps.makeGenerator(),
          account,
          body,
          now: deps.now(),
          newId: deps.newId,
        });
        return res.status(200).json({
          ok: true,
          sheet: out.sheet,
          free: out.free,
          balanceCredits: tenthsToCredits(out.balanceTenths),
        });
      }

      if (action === "list") {
        const sheets = await listSheets(redis, account);
        return res.status(200).json({
          ok: true,
          sheets,
          balanceCredits: tenthsToCredits(await getBalanceTenths(redis, account)),
          freeSheetAvailable: !(await freeSheetUsed(redis, account)),
        });
      }

      if (action === "download") {
        const rec = await getSheet(redis, account, String(body.id || ""));
        if (!rec) return res.status(404).json({ error: "That sheet was not found.", code: "not_found" });
        return res.status(200).json({ ok: true, sheet: { id: rec.id, outfit: rec.outfit, url: rec.url, mime: rec.mime, createdAt: rec.createdAt } });
      }

      return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
    } catch (e) {
      const status = e && Number.isInteger(e.status) ? e.status : 500;
      const code = (e && e.code) || "error";
      if (status >= 500) console.error("character-sheet error", e && e.message);
      return res.status(status).json({ error: (e && e.message) || "Something went wrong.", code });
    }
  };
}

export default async function handler(req, res) {
  try {
    return await createCharacterSheetHandler(defaultDeps())(req, res);
  } catch (err) {
    console.error("character-sheet fatal", err && err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong.", code: "error" });
  }
}
