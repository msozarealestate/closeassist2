// Server-side Dotloop session: trade the authorization code, refresh
// expired access tokens, and create a loop. Tokens stay inside this
// module and the encrypted store. Returned objects are safe to send
// to the browser (no access token, refresh token, client id, or secret).

import {
  REDIRECT_URI, accountCanConnect, accountKeySafe, apiRequest, buildLoopIt,
  dotloopReady, expiryFrom, labelFromAccount, pickProfile, profileList,
  revokeRequest, safeDotloopMessage, safeLoopUrl, tokenRequest,
} from "./dotloop.js";
import { deleteConnection, loadConnection, saveConnection } from "./dotloop-store.js";

const NOT_AVAILABLE = "Dotloop is not available.";
const NOT_CONNECTED = "Dotloop is not connected.";
const RECONNECT = "Dotloop needs to be connected again.";

export function createDotloopFlow(deps = {}) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const now = deps.now || (() => Date.now());
  const redis = deps.redis || null;
  const secret = env.APP_SECRET || "";

  async function persist(account, rec) {
    await saveConnection(redis, secret, account, rec);
    return rec;
  }

  async function refresh(account, rec) {
    if (!rec || !rec.refreshToken) return null;
    const r = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: rec.refreshToken }, fetchImpl);
    if (!r.ok || !r.data || !r.data.access_token) return null;
    return persist(account, {
      ...rec,
      accessToken: r.data.access_token,
      refreshToken: r.data.refresh_token || rec.refreshToken,
      expiresAt: expiryFrom(r.data, now()),
      scope: typeof r.data.scope === "string" ? r.data.scope : (rec.scope || ""),
    });
  }

  async function currentAccess(account, rec) {
    if (!rec || !rec.refreshToken) return null;
    if (!rec.accessToken || !rec.expiresAt || rec.expiresAt <= now()) return refresh(account, rec);
    return rec;
  }

  async function call(account, rec, method, path, body) {
    let cur = await currentAccess(account, rec);
    if (!cur || !cur.accessToken) return { ok: false, status: 401, data: {}, reauth: true, rec: cur };
    let r = await apiRequest(cur.accessToken, method, path, body, fetchImpl);
    if (r.status === 401) {
      cur = await refresh(account, cur);
      if (!cur || !cur.accessToken) return { ok: false, status: 401, data: {}, reauth: true, rec: null };
      r = await apiRequest(cur.accessToken, method, path, body, fetchImpl);
    }
    return { ...r, rec: cur, reauth: r.status === 401 };
  }

  async function rememberProfile(account, rec) {
    if (rec.profileId) return { rec, reauth: false };
    const acct = await call(account, rec, "GET", "/account");
    if (acct.reauth) return { rec: null, reauth: true };
    let cur = acct.rec || rec;
    if (!acct.ok) return { rec: cur, reauth: false };
    const profiles = await call(account, cur, "GET", "/profile");
    if (profiles.reauth) return { rec: null, reauth: true };
    cur = profiles.rec || cur;
    const profileId = pickProfile(acct.data, profiles.ok ? profileList(profiles.data) : []);
    const label = labelFromAccount(acct.data) || cur.label || "";
    const dotloopAccountId = acct.data && acct.data.data && acct.data.data.id != null ? acct.data.data.id : cur.dotloopAccountId;
    if (profileId || label) {
      cur = await persist(account, { ...cur, profileId: profileId || cur.profileId || null, label, dotloopAccountId: dotloopAccountId ?? null });
    }
    return { rec: cur, reauth: false };
  }

  return {
    async status(account) {
      if (!dotloopReady(env)) return { configured: false, connected: false, label: "" };
      if (!accountCanConnect(account) || !redis || !secret) return { configured: true, connected: false, label: "" };
      try {
        const rec = await loadConnection(redis, secret, account);
        if (!rec || !rec.refreshToken) return { configured: true, connected: false, label: "" };
        return { configured: true, connected: true, label: typeof rec.label === "string" ? rec.label : "" };
      } catch {
        return { configured: true, connected: false, label: "" };
      }
    },

    async disconnect(account) {
      const configured = dotloopReady(env);
      if (!redis || !accountKeySafe(account)) return { configured, ok: true };
      try {
        const rec = secret ? await loadConnection(redis, secret, account) : null;
        if (rec && configured) {
          let token = rec.accessToken || "";
          if (rec.refreshToken && secret && (!token || !rec.expiresAt || rec.expiresAt <= now())) {
            try {
              const fresh = await refresh(account, rec);
              if (fresh && fresh.accessToken) token = fresh.accessToken;
            } catch { /* still drop the local record */ }
          }
          await revokeRequest(token, fetchImpl);
        }
      } catch { /* best-effort revoke */ }
      try { await deleteConnection(redis, account); } catch { /* local disconnect still attempted */ }
      return { configured, ok: true };
    },

    // Called from the OAuth callback after state has been verified.
    async completeLogin(account, code, state) {
      if (!dotloopReady(env)) return { ok: false, reason: "unavailable" };
      if (!accountCanConnect(account) || !redis || !secret) return { ok: false, reason: "error" };
      const traded = await tokenRequest(env, {
        grant_type: "authorization_code",
        code: String(code),
        redirect_uri: REDIRECT_URI,
        state: state || "",
      }, fetchImpl);
      const data = traded.data || {};
      if (!traded.ok || !data.access_token || !data.refresh_token) return { ok: false, reason: "error" };
      let rec = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: expiryFrom(data, now()),
        scope: typeof data.scope === "string" ? data.scope : "",
        label: "",
        profileId: null,
        dotloopAccountId: null,
        connectedAt: now(),
      };
      try {
        const acctRes = await apiRequest(rec.accessToken, "GET", "/account", null, fetchImpl);
        if (acctRes.ok) {
          rec.label = labelFromAccount(acctRes.data);
          const id = acctRes.data && acctRes.data.data && acctRes.data.data.id;
          rec.dotloopAccountId = id != null ? id : null;
          const profRes = await apiRequest(rec.accessToken, "GET", "/profile", null, fetchImpl);
          rec.profileId = pickProfile(acctRes.data, profRes.ok ? profileList(profRes.data) : []);
        }
      } catch { /* tokens are still worth keeping; profile is filled on the next create */ }
      await persist(account, rec);
      return { ok: true, label: rec.label };
    },

    async createLoop(account, input) {
      if (!dotloopReady(env)) return { configured: false, connected: false, ok: false, error: NOT_AVAILABLE };
      if (!accountCanConnect(account)) return { configured: true, connected: false, ok: false, error: "Sign in with your own CloseAssist account to create a loop." };
      if (!redis || !secret) return { configured: true, connected: false, ok: false, error: NOT_AVAILABLE };
      let rec;
      try { rec = await loadConnection(redis, secret, account); }
      catch { return { configured: true, connected: false, ok: false, error: NOT_AVAILABLE }; }
      if (!rec || !rec.refreshToken) return { configured: true, connected: false, ok: false, error: NOT_CONNECTED };

      let remembered;
      try { remembered = await rememberProfile(account, rec); }
      catch { return { configured: true, connected: false, ok: false, error: RECONNECT }; }
      if (remembered.reauth || !remembered.rec || !remembered.rec.refreshToken) {
        return { configured: true, connected: false, ok: false, error: RECONNECT };
      }
      rec = remembered.rec;
      if (!rec.profileId) return { configured: true, connected: true, ok: false, error: "Dotloop didn't return a profile to create the loop in." };

      const built = buildLoopIt(input || {});
      if (built.error) return { configured: true, connected: true, ok: false, error: built.error };

      const created = await call(account, rec, "POST", "/loop-it?profile_id=" + encodeURIComponent(String(rec.profileId)), built.body);
      if (created.reauth) return { configured: true, connected: false, ok: false, error: RECONNECT };
      const loop = created.data && created.data.data;
      if (!created.ok || !loop || loop.id == null) {
        return { configured: true, connected: true, ok: false, error: safeDotloopMessage(created.data, "Dotloop didn't create the loop.") };
      }
      let detailSaved = true;
      if (built.detail) {
        const path = "/profile/" + encodeURIComponent(String(rec.profileId)) + "/loop/" + encodeURIComponent(String(loop.id)) + "/detail";
        const patched = await call(account, created.rec || rec, "PATCH", path, built.detail);
        detailSaved = !!(patched && patched.ok);
      }
      return {
        configured: true,
        connected: true,
        ok: true,
        loopId: loop.id,
        loopUrl: safeLoopUrl(loop.loopUrl),
        name: typeof loop.name === "string" && loop.name ? loop.name : built.body.name,
        detailSaved,
      };
    },
  };
}
