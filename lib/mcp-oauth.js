// OAuth 2.1 (PKCE) for the CloseAssist MCP account connector — lets an
// agent connect their OWN CloseAssist account from Claude (custom
// connector) or ChatGPT (developer mode / apps) and use account-scoped
// MCP tools. See docs/MCP_CONNECTOR.md.
//
// Everything here is behind MCP_ACCOUNT_CONNECTOR_ENABLED (off by
// default): when the flag is off, every handler in this module answers
// 404 and api/mcp.js behaves exactly as it always has.
//
// Design notes:
// - Public clients only (token_endpoint_auth_method "none") with PKCE
//   S256 required — the flow Claude and ChatGPT remote connectors use.
// - Authorization codes, access tokens, and refresh tokens are random
//   bearer secrets; only their SHA-256 hashes are stored in Redis.
// - Every token record names exactly one account + one client. An
//   agent account must be ACTIVE at authorize time AND at every token
//   use — pending/disabled accounts are refused, and disabling an
//   account kills its connector access immediately. The owner login
//   (identity "owner" in lib/auth.js — not a u_ record, no status)
//   may also connect, as itself.
// - No secret (code, token, verifier) is ever logged or returned in an
//   error message.

import crypto from "node:crypto";
import { accountOf } from "./auth.js";
import { getRecordById } from "./accounts-store.js";
import { presentStorageConfig, createPresentRedis } from "./present-redis.js";

export const ISSUER = "https://closeassist.app";
// The account connector has its OWN MCP endpoint. It demands a bearer
// token up front (401 + WWW-Authenticate on anything unauthenticated),
// which is what makes Claude/ChatGPT start the OAuth flow. The legacy
// /api/mcp endpoint keeps its key-based behavior, untouched.
export const MCP_RESOURCE = "https://closeassist.app/api/mcp-account";
export const RESOURCE_METADATA_URL = `${ISSUER}/.well-known/oauth-protected-resource/api/mcp-account`;
export const CONNECTOR_SCOPE = "closeassist";

export const wwwAuthenticateHeader = () =>
  `Bearer resource_metadata="${RESOURCE_METADATA_URL}", scope="${CONNECTOR_SCOPE}"`;

const CODE_TTL_MS = 10 * 60 * 1000; // authorization codes: 10 minutes
const ACCESS_TTL_MS = 60 * 60 * 1000; // access tokens: 1 hour
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // refresh tokens: 30 days
const CLIENT_TTL_MS = 90 * 24 * 60 * 60 * 1000; // registered clients: 90 days
export const REGISTER_IP_RATE_LIMIT = { limit: 20, windowSeconds: 3600 }; // per IP, per hour

const clientKey = (id) => `mcpoauth:client:${id}`;
const codeKey = (hash) => `mcpoauth:code:${hash}`;
const accessKey = (hash) => `mcpoauth:access:${hash}`;
const refreshKey = (hash) => `mcpoauth:refresh:${hash}`;
const accountIndexKey = (account) => `mcpoauth:account:${account}`; // set of token hashes (both kinds)
const rlKey = (name, id) => `mcpoauth:rl:${name}:${id}`;

export function connectorEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.MCP_ACCOUNT_CONNECTOR_ENABLED || "").trim());
}

export const hashSecret = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
export const pkceChallenge = (verifier) => crypto.createHash("sha256").update(String(verifier)).digest("base64url");

// ---------- metadata (served by api/oauth-metadata.js via vercel.json rewrites) ----------

export function protectedResourceMetadata() {
  return {
    resource: MCP_RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: [CONNECTOR_SCOPE],
    bearer_methods_supported: ["header"],
    resource_documentation: "https://closeassist.app/docs/MCP_CONNECTOR.md",
  };
}

export function authorizationServerMetadata() {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/api/oauth-authorize`,
    token_endpoint: `${ISSUER}/api/oauth-token`,
    registration_endpoint: `${ISSUER}/api/oauth-register`,
    revocation_endpoint: `${ISSUER}/api/oauth-revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [CONNECTOR_SCOPE],
  };
}

// ---------- rate limiting (simple fixed-window Redis counter) ----------

// Returns true when the call is allowed, false when the limit is hit.
export async function hitRateLimit(redis, name, id, { limit, windowSeconds, now = Date.now() }) {
  const key = rlKey(name, `${id}:${Math.floor(now / (windowSeconds * 1000))}`);
  const n = await redis.incrBy(key, 1);
  if (n === 1) await redis.expire(key, windowSeconds);
  return n <= limit;
}

// ---------- dynamic client registration (RFC 7591) ----------

function validRedirectUri(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:") return true;
    // Loopback redirects are allowed for desktop/native clients.
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
  } catch { return false; }
}

export async function registerClient(redis, body = {}, now = Date.now()) {
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map((u) => String(u)) : [];
  if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(validRedirectUri)) {
    return { ok: false, status: 400, error: "invalid_redirect_uri", error_description: "redirect_uris must be 1–10 https (or loopback http) URIs." };
  }
  const clientId = "cac_" + randomToken(18);
  const rec = {
    client_id: clientId,
    client_name: String(body.client_name || "MCP client").slice(0, 80),
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: CONNECTOR_SCOPE,
    createdAt: now,
    // Registrations expire after 90 days (CLIENT_TTL_MS): the record
    // carries its own expiry AND the Redis key gets the same TTL, so a
    // stale client registration cannot be used forever.
    exp: now + CLIENT_TTL_MS,
    client_id_issued_at: Math.floor(now / 1000),
    client_id_expires_at: Math.floor((now + CLIENT_TTL_MS) / 1000),
  };
  await redis.set(clientKey(clientId), JSON.stringify(rec), Math.ceil(CLIENT_TTL_MS / 1000));
  return { ok: true, status: 201, client: rec };
}

export async function getClient(redis, clientId, now = Date.now()) {
  if (!/^cac_[A-Za-z0-9_-]{10,}$/.test(String(clientId || ""))) return null;
  const raw = await redis.get(clientKey(clientId));
  if (!raw) return null;
  let rec; try { rec = JSON.parse(raw); } catch { return null; }
  if (rec.exp && rec.exp <= now) return null; // registration expired (90 days)
  return rec;
}

// ---------- authorization codes + tokens ----------

// Who may hold a connector session, and — when they may not — why, in
// plain words the authorize page can show. Agent accounts must be
// ACTIVE u_ records; pending/disabled are refused (unchanged). The
// owner login is not a u_ record: its identity is the literal "owner"
// (lib/auth.js), it carries no status, and the signed app token is
// the proof — so the owner connects as "owner", scoped to the owner's
// own identity in the stores. The shared "guest" login never connects.
export async function eligibilityOf(redis, account) {
  if (!account) return { eligible: false, reason: "Please log in first." };
  if (account === "owner") return { eligible: true, account, owner: true };
  if (account === "guest") return { eligible: false, reason: "The shared guest login can't connect an account. Log in with your own CloseAssist account instead." };
  if (String(account).startsWith("u_")) {
    const rec = await getRecordById(redis, account);
    if (!rec) return { eligible: false, reason: "We couldn't find that account. Try logging in again." };
    if (rec.status === "active") return { eligible: true, account, owner: false };
    if (rec.status === "pending") return { eligible: false, reason: "Your account is still waiting for approval. Once the owner approves it in CloseAssist, you can connect." };
    if (rec.status === "disabled") return { eligible: false, reason: "Your account has been disabled, so it can't connect. Talk to the CloseAssist owner if you think this is a mistake." };
    return { eligible: false, reason: "This account can't connect right now." };
  }
  return { eligible: false, reason: "That login can't connect an account. Log in with your own CloseAssist account instead." };
}

const accountEligible = async (redis, account) => (await eligibilityOf(redis, account)).eligible;

export async function createAuthCode(redis, { clientId, account, redirectUri, codeChallenge, scope }, now = Date.now()) {
  const code = randomToken(32);
  const rec = {
    clientId, account, redirectUri: redirectUri || "", codeChallenge,
    scope: scope || CONNECTOR_SCOPE, exp: now + CODE_TTL_MS,
  };
  await redis.set(codeKey(hashSecret(code)), JSON.stringify(rec), Math.ceil(CODE_TTL_MS / 1000));
  return code;
}

async function issueTokens(redis, { account, clientId, scope }, now = Date.now()) {
  const accessToken = "ca_at_" + randomToken(32);
  const refreshToken = "ca_rt_" + randomToken(32);
  const atHash = hashSecret(accessToken);
  const rtHash = hashSecret(refreshToken);
  await redis.set(accessKey(atHash), JSON.stringify({ account, clientId, scope: scope || CONNECTOR_SCOPE, exp: now + ACCESS_TTL_MS }), Math.ceil(ACCESS_TTL_MS / 1000));
  await redis.set(refreshKey(rtHash), JSON.stringify({ account, clientId, scope: scope || CONNECTOR_SCOPE, exp: now + REFRESH_TTL_MS }), Math.ceil(REFRESH_TTL_MS / 1000));
  await redis.sadd(accountIndexKey(account), atHash);
  await redis.sadd(accountIndexKey(account), rtHash);
  return { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: Math.floor(ACCESS_TTL_MS / 1000), scope: scope || CONNECTOR_SCOPE };
}

export async function exchangeCode(redis, { code, codeVerifier, clientId, redirectUri }, now = Date.now()) {
  const fail = (error_description) => ({ ok: false, status: 400, error: "invalid_grant", error_description });
  if (!code || !codeVerifier) return fail("code and code_verifier are required.");
  const key = codeKey(hashSecret(code));
  const raw = await redis.get(key);
  if (!raw) return fail("This authorization code is invalid or has expired.");
  await redis.del(key); // single use, whatever happens next
  let rec; try { rec = JSON.parse(raw); } catch { return fail("This authorization code is invalid or has expired."); }
  if (rec.exp <= now) return fail("This authorization code is invalid or has expired.");
  if (rec.clientId !== clientId) return fail("client_id does not match this code.");
  if ((rec.redirectUri || "") !== (redirectUri || "")) return fail("redirect_uri does not match this code.");
  if (pkceChallenge(codeVerifier) !== rec.codeChallenge) return fail("PKCE verification failed.");
  if (!(await accountEligible(redis, rec.account))) return { ok: false, status: 403, error: "access_denied", error_description: "Only active CloseAssist accounts can connect; pending or disabled accounts are refused." };
  const tokens = await issueTokens(redis, { account: rec.account, clientId: rec.clientId, scope: rec.scope }, now);
  return { ok: true, status: 200, tokens };
}

export async function refreshTokens(redis, { refreshToken, clientId }, now = Date.now()) {
  const fail = (error_description) => ({ ok: false, status: 400, error: "invalid_grant", error_description });
  if (!refreshToken) return fail("refresh_token is required.");
  const key = refreshKey(hashSecret(refreshToken));
  const raw = await redis.get(key);
  if (!raw) return fail("This refresh token is invalid or has been revoked.");
  let rec; try { rec = JSON.parse(raw); } catch { return fail("This refresh token is invalid or has been revoked."); }
  if (rec.exp <= now) { await redis.del(key); return fail("This refresh token is invalid or has been revoked."); }
  if (clientId && rec.clientId !== clientId) return fail("client_id does not match this token.");
  if (!(await accountEligible(redis, rec.account))) return { ok: false, status: 403, error: "access_denied", error_description: "Only active CloseAssist accounts can connect; pending or disabled accounts are refused." };
  // Rotate: the presented refresh token dies, a fresh pair is issued.
  await redis.del(key);
  await redis.srem(accountIndexKey(rec.account), hashSecret(refreshToken));
  const tokens = await issueTokens(redis, { account: rec.account, clientId: rec.clientId, scope: rec.scope }, now);
  return { ok: true, status: 200, tokens };
}

// Resolve a bearer access token to its session, or null. Checks the
// token record, its expiry, and that the account is STILL eligible
// (an agent account disabled after connecting loses access at once;
// the owner identity has no status to lose).
export async function authenticate(redis, accessToken, now = Date.now()) {
  if (!accessToken || !String(accessToken).startsWith("ca_at_")) return null;
  const raw = await redis.get(accessKey(hashSecret(accessToken)));
  if (!raw) return null;
  let rec; try { rec = JSON.parse(raw); } catch { return null; }
  if (rec.exp <= now) return null;
  if (!(await accountEligible(redis, rec.account))) return null;
  return { account: rec.account, clientId: rec.clientId, scope: rec.scope };
}

// RFC 7009: revoke one token (access or refresh). Always succeeds
// silently for unknown tokens, per spec.
export async function revokeToken(redis, { token, tokenTypeHint }) {
  if (!token) return;
  const h = hashSecret(token);
  const kinds = tokenTypeHint === "refresh_token" ? ["refresh", "access"] : ["access", "refresh"];
  for (const kind of kinds) {
    const key = kind === "access" ? accessKey(h) : refreshKey(h);
    const raw = await redis.get(key);
    if (raw) {
      await redis.del(key);
      try { const rec = JSON.parse(raw); if (rec.account) await redis.srem(accountIndexKey(rec.account), h); } catch { /* ignore */ }
      return;
    }
  }
}

// Account-side disconnect: kill every connector token for the account.
export async function disconnectAccount(redis, account) {
  const hashes = (await redis.smembers(accountIndexKey(account))) || [];
  for (const h of hashes) {
    await redis.del(accessKey(h));
    await redis.del(refreshKey(h));
    await redis.srem(accountIndexKey(account), h);
  }
  return hashes.length;
}

// ---------- HTTP handlers (injectable deps, repo style) ----------

export function defaultDeps(env = process.env) {
  return {
    env,
    storageConfig: () => presentStorageConfig(env),
    makeRedis: (cfg) => createPresentRedis({ url: cfg.redisUrl, token: cfg.redisToken }),
    now: () => Date.now(),
  };
}

function readParams(req) {
  const body = req.body || {};
  if (typeof body === "string") return Object.fromEntries(new URLSearchParams(body));
  return body;
}

// Best-effort caller IP for rate limiting (Vercel sets x-forwarded-for).
function clientIp(req) {
  const headers = req.headers || {};
  const fwd = String(headers["x-forwarded-for"] || "").split(",")[0].trim();
  if (fwd) return fwd;
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function notFound(res) {
  return res.status(404).json({ error: "Not found.", code: "not_found" });
}

function oauthCors(res) {
  // Public OAuth endpoints: any origin may read them (no cookies or
  // ambient credentials are involved; every call carries its own
  // secret or none). This is the CORS the OAuth/MCP specs expect.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
}

async function storage(deps, res) {
  const cfg = deps.storageConfig();
  if (!cfg.ok) {
    res.status(503).json({ error: "Connector storage is not connected yet.", code: "not_configured" });
    return null;
  }
  return deps.makeRedis(cfg);
}

export function createRegisterHandler(deps = defaultDeps()) {
  return async function handler(req, res) {
    if (!connectorEnabled(deps.env)) return notFound(res);
    oauthCors(res);
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "POST") return res.status(405).json({ error: "invalid_request", error_description: "POST only." });
    const redis = await storage(deps, res);
    if (!redis) return;
    // Registration is unauthenticated by design (RFC 7591), so it is
    // rate-limited per caller IP: 20 registrations per IP per hour.
    const ipOk = await hitRateLimit(redis, "register-ip", clientIp(req), { ...REGISTER_IP_RATE_LIMIT, now: deps.now() });
    if (!ipOk) return res.status(429).json({ error: "temporarily_unavailable", error_description: "Too many client registrations from this network. Try again later." });
    const out = await registerClient(redis, readParams(req), deps.now());
    if (!out.ok) return res.status(out.status).json({ error: out.error, error_description: out.error_description });
    return res.status(201).json(out.client);
  };
}

export function createAuthorizeHandler(deps = defaultDeps()) {
  return async function handler(req, res) {
    if (!connectorEnabled(deps.env)) return notFound(res);
    const redis = await storage(deps, res);
    if (!redis) return;

    // GET: the client (Claude/ChatGPT) sends the agent's browser here.
    // Validate the client + redirect, then hand off to the static
    // authorize page, which handles login + consent.
    if (req.method === "GET") {
      const q = req.query || {};
      const client = await getClient(redis, q.client_id, deps.now());
      if (!client) return res.status(400).json({ error: "invalid_client", error_description: "Unknown client_id." });
      if (q.response_type !== "code") return res.status(400).json({ error: "unsupported_response_type", error_description: "Only response_type=code is supported." });
      if (!client.redirect_uris.includes(String(q.redirect_uri || ""))) {
        return res.status(400).json({ error: "invalid_redirect_uri", error_description: "redirect_uri is not registered for this client." });
      }
      if (!q.code_challenge || q.code_challenge_method !== "S256") {
        return res.status(400).json({ error: "invalid_request", error_description: "PKCE with code_challenge_method=S256 is required." });
      }
      const page = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: String(q.redirect_uri),
        state: String(q.state || ""),
        code_challenge: String(q.code_challenge),
        code_challenge_method: "S256",
        scope: String(q.scope || CONNECTOR_SCOPE),
      });
      res.setHeader("Location", `/oauth-authorize.html?${page.toString()}`);
      return res.status(302).end();
    }

    if (req.method !== "POST") return res.status(405).json({ error: "invalid_request", error_description: "GET or POST only." });
    const body = readParams(req);

    // The authorize page asks who is asking, to render the consent screen.
    if (body.action === "client") {
      const client = await getClient(redis, body.client_id, deps.now());
      if (!client) return res.status(404).json({ error: "invalid_client", error_description: "Unknown client_id." });
      return res.status(200).json({ client_id: client.client_id, client_name: client.client_name, scope: client.scope });
    }

    // The authorize page asks whether the signed-in account may
    // connect BEFORE showing the consent screen, so an ineligible
    // account gets a plain-words explanation (and the page offers a
    // "Use a different account" switch) instead of a dead end.
    if (body.action === "eligibility") {
      if (!deps.env.APP_SECRET) return res.status(500).json({ error: "server_error", error_description: "Server missing APP_SECRET." });
      const account = accountOf(deps.env.APP_SECRET, req.headers["x-app-token"]);
      if (!account) return res.status(401).json({ error: "access_denied", error_description: "Please log in first." });
      const who = await eligibilityOf(redis, account);
      if (!who.eligible) return res.status(200).json({ eligible: false, message: who.reason });
      return res.status(200).json({ eligible: true, account: who.account, owner: !!who.owner });
    }

    if (body.action === "approve") {
      // The agent logged in on the authorize page with their existing
      // CloseAssist account; the page sends the app's signed token.
      if (!deps.env.APP_SECRET) return res.status(500).json({ error: "server_error", error_description: "Server missing APP_SECRET." });
      const account = accountOf(deps.env.APP_SECRET, req.headers["x-app-token"]);
      if (!account) return res.status(401).json({ error: "access_denied", error_description: "Please log in first." });
      const who = await eligibilityOf(redis, account);
      if (!who.eligible) return res.status(403).json({ error: "access_denied", error_description: who.reason });
      const client = await getClient(redis, body.client_id, deps.now());
      if (!client) return res.status(400).json({ error: "invalid_client", error_description: "Unknown client_id." });
      if (!client.redirect_uris.includes(String(body.redirect_uri || ""))) {
        return res.status(400).json({ error: "invalid_redirect_uri", error_description: "redirect_uri is not registered for this client." });
      }
      if (!body.code_challenge) return res.status(400).json({ error: "invalid_request", error_description: "code_challenge is required." });
      const code = await createAuthCode(redis, {
        clientId: client.client_id, account,
        redirectUri: String(body.redirect_uri),
        codeChallenge: String(body.code_challenge),
        scope: String(body.scope || CONNECTOR_SCOPE),
      }, deps.now());
      const back = new URL(String(body.redirect_uri));
      back.searchParams.set("code", code);
      if (body.state) back.searchParams.set("state", String(body.state));
      return res.status(200).json({ redirect: back.toString() });
    }

    return res.status(400).json({ error: "invalid_request", error_description: "Unknown action." });
  };
}

export function createTokenHandler(deps = defaultDeps()) {
  return async function handler(req, res) {
    if (!connectorEnabled(deps.env)) return notFound(res);
    oauthCors(res);
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "POST") return res.status(405).json({ error: "invalid_request", error_description: "POST only." });
    const redis = await storage(deps, res);
    if (!redis) return;
    const body = readParams(req);
    const clientId = String(body.client_id || "");
    const allowed = await hitRateLimit(redis, "token", clientId || "anon", { limit: 60, windowSeconds: 600, now: deps.now() });
    if (!allowed) return res.status(429).json({ error: "temporarily_unavailable", error_description: "Too many token requests. Try again shortly." });

    if (body.grant_type === "authorization_code") {
      const out = await exchangeCode(redis, {
        code: String(body.code || ""), codeVerifier: String(body.code_verifier || ""),
        clientId, redirectUri: String(body.redirect_uri || ""),
      }, deps.now());
      if (!out.ok) return res.status(out.status).json({ error: out.error, error_description: out.error_description });
      return res.status(200).json(out.tokens);
    }
    if (body.grant_type === "refresh_token") {
      const out = await refreshTokens(redis, { refreshToken: String(body.refresh_token || ""), clientId }, deps.now());
      if (!out.ok) return res.status(out.status).json({ error: out.error, error_description: out.error_description });
      return res.status(200).json(out.tokens);
    }
    return res.status(400).json({ error: "unsupported_grant_type", error_description: "Use authorization_code or refresh_token." });
  };
}

export function createRevokeHandler(deps = defaultDeps()) {
  return async function handler(req, res) {
    if (!connectorEnabled(deps.env)) return notFound(res);
    oauthCors(res);
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "POST") return res.status(405).json({ error: "invalid_request", error_description: "POST only." });
    const redis = await storage(deps, res);
    if (!redis) return;
    const body = readParams(req);

    // Account-side disconnect: the signed-in agent kills every
    // connector token for their own account.
    if (body.action === "disconnect") {
      if (!deps.env.APP_SECRET) return res.status(500).json({ error: "Server missing APP_SECRET.", code: "server_config" });
      const account = accountOf(deps.env.APP_SECRET, req.headers["x-app-token"]);
      if (!account) return res.status(401).json({ error: "Session expired — please log in again.", code: "auth_required" });
      const revoked = await disconnectAccount(redis, account);
      return res.status(200).json({ ok: true, revoked });
    }

    // RFC 7009: revoke one token. Always 200, even for unknown tokens.
    await revokeToken(redis, { token: String(body.token || ""), tokenTypeHint: body.token_type_hint ? String(body.token_type_hint) : undefined });
    return res.status(200).json({ ok: true });
  };
}

// Discovery metadata, served from an API handler (api/oauth-metadata.js)
// through the vercel.json rewrites for the four well-known paths — NOT
// static files. Which document is returned is chosen by ?doc=, which
// the rewrites set: protected-resource | auth-server | openid. The
// openid-configuration document returns the same authorization-server
// metadata: this is an OAuth-only server (no OpenID Connect id tokens),
// and answering there is the standard pragmatic move because some
// clients probe that path first.
export function createMetadataHandler(deps = defaultDeps()) {
  return async function handler(req, res) {
    if (!connectorEnabled(deps.env)) return notFound(res);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "GET") return res.status(405).json({ error: "invalid_request", error_description: "GET only." });
    const doc = String((req.query || {}).doc || "protected-resource");
    if (doc === "protected-resource") return res.status(200).json(protectedResourceMetadata());
    if (doc === "auth-server" || doc === "openid") return res.status(200).json(authorizationServerMetadata());
    return notFound(res);
  };
}
