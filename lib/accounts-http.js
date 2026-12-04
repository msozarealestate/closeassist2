// HTTP handlers for CloseAssist agent accounts (api/accounts.js).
// Public: signup + login (approval-gated). Signed-in: me. Owner-only:
// roster list, approve / disable / enable, password reset. Mirrors the
// billing/FUB/QBO handler style: deps are injectable for tests.

import { sign, accountOf } from "./auth.js";
import {
  accountsStorageConfig, createAccountsRedis, isValidEmail, normalizeEmail,
  createAccount, getRecordByEmail, getRecordById, setStatus, setPassword,
  listAccounts, publicAccount, verifyPassword,
  loginAttempts, noteLoginFailure, clearLoginFailures, MAX_LOGIN_ATTEMPTS,
} from "./accounts-store.js";

export const APP_CLIENT = "closeassist-web";
const MIN_PASSWORD = 8;

function corsOrigin(req) {
  if (process.env.ALLOWED_ORIGIN) return process.env.ALLOWED_ORIGIN;
  const o = req.headers.origin;
  if (!o) return "*";
  try { return new URL(o).host === req.headers.host ? o : "https://" + req.headers.host; } catch { return "*"; }
}

export function setCors(req, res, methods) {
  res.setHeader("Access-Control-Allow-Origin", corsOrigin(req));
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token, x-app-client");
  res.setHeader("Access-Control-Allow-Methods", methods);
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
}

export function defaultDeps(env = process.env) {
  return {
    accountsCfg: () => accountsStorageConfig(env),
    makeRedis: (cfg) => createAccountsRedis({ url: cfg.redisUrl, token: cfg.redisToken }),
    now: () => Date.now(),
    env,
  };
}

function badClient(req, res) {
  if (req.headers["x-app-client"] === APP_CLIENT) return false;
  res.status(403).json({ error: "This endpoint only accepts requests from the CloseAssist app.", code: "bad_client" });
  return true;
}

function callerAccount(req, res, env) {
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

export async function handleAccounts(req, res, deps = defaultDeps()) {
  setCors(req, res, "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only." });
  if (badClient(req, res)) return;

  const cfg = deps.accountsCfg();
  if (!cfg.ok) {
    return res.status(200).json({ configured: false, error: "Accounts are not connected yet.", code: "not_configured" });
  }
  const redis = deps.makeRedis(cfg);
  const body = req.body || {};
  const action = body.action || "";
  const now = deps.now();

  if (action === "signup") {
    const name = String(body.name || "").trim();
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    if (name.length < 1) return res.status(400).json({ error: "Enter your name.", code: "bad_name" });
    if (!isValidEmail(email)) return res.status(400).json({ error: "Enter a valid email address.", code: "bad_email" });
    if (password.length < MIN_PASSWORD) return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD} characters.`, code: "bad_password" });
    const created = await createAccount(redis, { name, email, password }, now);
    if (!created.ok) {
      return res.status(409).json({
        error: "That email already has an account. If you just signed up, it may be waiting for approval — otherwise try logging in.",
        code: "email_taken",
      });
    }
    return res.status(200).json({ ok: true, status: "pending" });
  }

  if (action === "login") {
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    if (!isValidEmail(email) || !password) {
      return res.status(401).json({ error: "Incorrect email or password.", code: "bad_credentials" });
    }
    if ((await loginAttempts(redis, email)) >= MAX_LOGIN_ATTEMPTS) {
      return res.status(429).json({ error: "Too many failed attempts. Try again in an hour.", code: "throttled" });
    }
    const rec = await getRecordByEmail(redis, email);
    const passOk = rec ? await verifyPassword(password, rec.pass) : false;
    if (!rec || !passOk) {
      await noteLoginFailure(redis, email);
      return res.status(401).json({ error: "Incorrect email or password.", code: "bad_credentials" });
    }
    if (rec.status === "pending") {
      return res.status(403).json({ error: "Your account is waiting for the owner's approval. You'll be able to log in as soon as it's approved.", code: "account_pending" });
    }
    if (rec.status !== "active") {
      return res.status(403).json({ error: "This account is disabled. Contact the owner to restore access.", code: "account_disabled" });
    }
    await clearLoginFailures(redis, email);
    if (!deps.env.APP_SECRET) return res.status(500).json({ error: "Server missing APP_SECRET.", code: "server_config" });
    const token = sign(deps.env.APP_SECRET, undefined, rec.id);
    return res.status(200).json({ token, account: rec.id, name: rec.name });
  }

  // Everything below needs a signed-in caller.
  const account = callerAccount(req, res, deps.env);
  if (!account) return;

  if (action === "me") {
    if (account === "owner" || account === "guest") {
      return res.status(200).json({ account, name: account === "owner" ? "Owner" : "Guest", status: "active" });
    }
    const rec = await getRecordById(redis, account);
    if (!rec) return res.status(404).json({ error: "Account not found.", code: "not_found" });
    return res.status(200).json(publicAccount(rec));
  }

  // Owner-only administration.
  if (account !== "owner") {
    return res.status(403).json({ error: "Only the owner can manage accounts.", code: "owner_only" });
  }

  if (action === "list") {
    const rows = await listAccounts(redis);
    return res.status(200).json({ accounts: rows.map(publicAccount) });
  }

  if (action === "approve" || action === "disable" || action === "enable") {
    const target = String(body.accountId || "");
    if (!target.startsWith("u_")) return res.status(400).json({ error: "Bad account id.", code: "bad_id" });
    const status = action === "approve" ? "active" : action === "disable" ? "disabled" : "active";
    const rec = await setStatus(redis, target, status, now);
    if (!rec) return res.status(404).json({ error: "Account not found.", code: "not_found" });
    return res.status(200).json({ ok: true, account: publicAccount(rec) });
  }

  if (action === "reset_password") {
    const target = String(body.accountId || "");
    const password = String(body.password || "");
    if (!target.startsWith("u_")) return res.status(400).json({ error: "Bad account id.", code: "bad_id" });
    if (password.length < MIN_PASSWORD) return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD} characters.`, code: "bad_password" });
    const rec = await setPassword(redis, target, password);
    if (!rec) return res.status(404).json({ error: "Account not found.", code: "not_found" });
    return res.status(200).json({ ok: true });
  }

  return res.status(400).json({ error: "Unknown action.", code: "bad_action" });
}
