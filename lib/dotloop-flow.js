// Server-side Dotloop session: trade the authorization code, refresh
// expired access tokens, and create a loop. Tokens stay inside this
// module and the encrypted store. Returned objects are safe to send
// to the browser (no access token, refresh token, client id, or secret).

import {
  REDIRECT_URI, accountCanConnect, accountKeySafe, apiRequest, buildLoopIt,
  cleanMlsCode, cleanPhone, dotloopId, dotloopReady, expiryFrom, labelFromAccount,
  matchParticipant, mlsSearchId, pickProfile, profileList, publicProfiles, publicTemplates,
  resolveIndividualProfile, revokeRequest, safeDotloopMessage, safeLoopUrl,
  tokenRequest,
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

  function mlsMeta(rec) {
    return {
      mlsAgentId: cleanMlsCode(rec && rec.mlsAgentId),
      // True only when DOTLOOP_MLS_ID is set. The id itself stays on the
      // server: the browser cannot supply a vendor id, and an unset value
      // is not a number we are willing to invent.
      mlsLookupConfigured: mlsSearchId(env) !== "",
    };
  }

  function blankChoices(extra) {
    return { profiles: [], templates: [], profileId: null, requiresTemplate: false, ...mlsMeta(null), ...(extra || {}) };
  }

  async function openConnection(account) {
    if (!dotloopReady(env)) return { fail: { configured: false, connected: false, ok: false, error: NOT_AVAILABLE } };
    if (!accountCanConnect(account)) return { fail: { configured: true, connected: false, ok: false, error: "Sign in with your own CloseAssist account to create a loop." } };
    if (!redis || !secret) return { fail: { configured: true, connected: false, ok: false, error: NOT_AVAILABLE } };
    let rec;
    try { rec = await loadConnection(redis, secret, account); }
    catch { return { fail: { configured: true, connected: false, ok: false, error: NOT_AVAILABLE } }; }
    if (!rec || !rec.refreshToken) return { fail: { configured: true, connected: false, ok: false, error: NOT_CONNECTED } };
    let remembered;
    try { remembered = await rememberProfile(account, rec); }
    catch { return { fail: { configured: true, connected: false, ok: false, error: RECONNECT } }; }
    if (remembered.reauth || !remembered.rec || !remembered.rec.refreshToken) {
      return { fail: { configured: true, connected: false, ok: false, error: RECONNECT } };
    }
    return { rec: remembered.rec };
  }

  return {
    async status(account) {
      const configured = dotloopReady(env);
      // Reading the stored record does not call Dotloop. When the feature
      // is off, a signed-in agent can still see that a connection is
      // stored so the drawer can offer disconnect.
      if (!accountCanConnect(account) || !redis || !secret) return { configured, connected: false, label: "" };
      try {
        const rec = await loadConnection(redis, secret, account);
        if (!rec || !rec.refreshToken) return { configured, connected: false, label: "" };
        return { configured, connected: true, label: typeof rec.label === "string" ? rec.label : "" };
      } catch {
        return { configured, connected: false, label: "" };
      }
    },

    async disconnect(account) {
      const configured = dotloopReady(env);
      if (!redis || !accountKeySafe(account)) return { configured, ok: true };
      try {
        const rec = secret ? await loadConnection(redis, secret, account) : null;
        if (rec) {
          let token = rec.accessToken || "";
          // Refresh uses the client credentials, so it only runs while the
          // feature is on. While it is off, revoke the access token we
          // already have (that call does not need the client secret) and
          // do not ask Dotloop for a new one.
          if (configured && rec.refreshToken && secret && (!token || !rec.expiresAt || rec.expiresAt <= now())) {
            try {
              const fresh = await refresh(account, rec);
              if (fresh && fresh.accessToken) token = fresh.accessToken;
            } catch { /* still drop the local record */ }
          }
          if (token) await revokeRequest(token, fetchImpl);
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

    // Profiles and templates for the offer screen. Individual profiles only,
    // and only id / name / requiresTemplate / transactionType go back.
    async choices(account) {
      const opened = await openConnection(account);
      if (opened.fail) return blankChoices(opened.fail);
      let rec = opened.rec;
      const listed = await call(account, rec, "GET", "/profile");
      if (listed.reauth) return blankChoices({ configured: true, connected: false, ok: false, error: RECONNECT });
      rec = listed.rec || rec;
      if (!listed.ok) {
        return blankChoices({
          configured: true, connected: true, ok: false,
          error: safeDotloopMessage(listed.data, "Couldn't load Dotloop profiles."),
          profileId: dotloopId(rec.profileId),
        });
      }
      const resolved = resolveIndividualProfile({ storedId: rec.profileId, profiles: listed.data });
      const profile = resolved.profile || null;
      let templates = [];
      if (profile) {
        const tRes = await call(account, rec, "GET", "/profile/" + encodeURIComponent(String(profile.id)) + "/loop-template");
        if (tRes && tRes.rec) rec = tRes.rec;
        if (tRes && tRes.reauth) return blankChoices({ configured: true, connected: false, ok: false, error: RECONNECT });
        if (tRes && tRes.ok) templates = publicTemplates(tRes.data);
        else if (profile.requiresTemplate === true) {
          return {
            configured: true, connected: true, ok: false,
            error: safeDotloopMessage(tRes && tRes.data, "Couldn't load Dotloop templates."),
            profiles: publicProfiles(listed.data),
            profileId: dotloopId(profile.id),
            requiresTemplate: true,
            templates: [],
            ...mlsMeta(rec),
          };
        }
      }
      const out = {
        configured: true,
        connected: true,
        ok: !resolved.error,
        profiles: publicProfiles(listed.data),
        profileId: profile ? dotloopId(profile.id) : null,
        requiresTemplate: !!(profile && profile.requiresTemplate === true),
        templates,
        ...mlsMeta(rec),
      };
      if (resolved.error) out.error = resolved.error;
      return out;
    },

    async templates(account, input) {
      const opened = await openConnection(account);
      if (opened.fail) return blankChoices(opened.fail);
      let rec = opened.rec;
      const requested = input && input.profileId;
      const hasRequest = requested != null && String(requested).trim() !== "";
      const listed = await call(account, rec, "GET", "/profile");
      if (listed.reauth) return blankChoices({ configured: true, connected: false, ok: false, error: RECONNECT });
      rec = listed.rec || rec;
      if (!listed.ok) {
        return blankChoices({ configured: true, connected: true, ok: false, error: safeDotloopMessage(listed.data, "Couldn't load Dotloop profiles.") });
      }
      const resolved = resolveIndividualProfile({
        requestedId: hasRequest ? requested : undefined,
        storedId: rec.profileId,
        profiles: listed.data,
      });
      if (resolved.error || !resolved.profile) {
        return blankChoices({ configured: true, connected: true, ok: false, error: resolved.error || "Pick one of your individual Dotloop profiles." });
      }
      const profile = resolved.profile;
      const tRes = await call(account, rec, "GET", "/profile/" + encodeURIComponent(String(profile.id)) + "/loop-template");
      if (tRes.reauth) return blankChoices({ configured: true, connected: false, ok: false, error: RECONNECT });
      if (!tRes.ok) {
        return blankChoices({
          configured: true, connected: true, ok: false,
          error: safeDotloopMessage(tRes.data, "Couldn't load Dotloop templates."),
          profileId: dotloopId(profile.id),
          requiresTemplate: profile.requiresTemplate === true,
        });
      }
      return {
        configured: true,
        connected: true,
        ok: true,
        profiles: publicProfiles(listed.data),
        templates: publicTemplates(tRes.data),
        profileId: dotloopId(profile.id),
        requiresTemplate: profile.requiresTemplate === true,
        ...mlsMeta(rec),
      };
    },

    async createLoop(account, input) {
      const opened = await openConnection(account);
      if (opened.fail) return opened.fail;
      let rec = opened.rec;
      const raw = input || {};
      const hasProfile = raw.profileId != null && String(raw.profileId).trim() !== "";
      let profileMeta = null;
      if (hasProfile) {
        const listed = await call(account, rec, "GET", "/profile");
        if (listed.reauth) return { configured: true, connected: false, ok: false, error: RECONNECT };
        rec = listed.rec || rec;
        if (!listed.ok) return { configured: true, connected: true, ok: false, error: safeDotloopMessage(listed.data, "Couldn't load Dotloop profiles.") };
        const resolved = resolveIndividualProfile({ requestedId: raw.profileId, profiles: listed.data });
        if (resolved.error || !resolved.profile) {
          return { configured: true, connected: true, ok: false, error: resolved.error || "Pick one of your individual Dotloop profiles." };
        }
        profileMeta = resolved.profile;
        const chosen = dotloopId(profileMeta.id);
        if (chosen != null && String(chosen) !== String(rec.profileId)) {
          rec = await persist(account, { ...rec, profileId: chosen });
        }
      }
      if (!rec.profileId) return { configured: true, connected: true, ok: false, error: "Dotloop didn't return a profile to create the loop in." };

      if (!profileMeta) {
        // No profile was picked on this request, so the loop goes to the
        // stored profile — and its template rule still applies. Look the
        // stored profile up instead of letting Dotloop reject the create
        // for a missing template nobody was told about. If the list call
        // itself fails, proceed as before: Dotloop's own error names the
        // problem if this profile turns out to need a template.
        const listed = await call(account, rec, "GET", "/profile");
        if (listed.reauth) return { configured: true, connected: false, ok: false, error: RECONNECT };
        rec = listed.rec || rec;
        if (listed.ok) {
          const resolved = resolveIndividualProfile({ storedId: rec.profileId, profiles: listed.data });
          if (resolved.profile) profileMeta = resolved.profile;
        }
      }

      const hasTemplate = raw.templateId != null && String(raw.templateId).trim() !== "";
      let templateId = null;
      if (hasTemplate) {
        templateId = dotloopId(raw.templateId);
        if (templateId == null) return { configured: true, connected: true, ok: false, error: "That template isn't valid." };
      }
      if (!templateId) {
        // When the profile requires a template — or has any templates at
        // all — the agent picks one; a loop is never created template-less
        // by default, and the pick is never pre-made for them.
        if (profileMeta && profileMeta.requiresTemplate === true) {
          return { configured: true, connected: true, ok: false, error: "Pick a loop template." };
        }
        const tRes = await call(account, rec, "GET", "/profile/" + encodeURIComponent(String(rec.profileId)) + "/loop-template");
        if (tRes.reauth) return { configured: true, connected: false, ok: false, error: RECONNECT };
        rec = (tRes && tRes.rec) || rec;
        if (tRes.ok && publicTemplates(tRes.data).length > 0) {
          return { configured: true, connected: true, ok: false, error: "Pick a loop template." };
        }
        // No templates came back (or the list call failed): there is
        // nothing to pick, so the create proceeds without one.
      }
      if (templateId) {
        const tRes = await call(account, rec, "GET", "/profile/" + encodeURIComponent(String(rec.profileId)) + "/loop-template");
        if (tRes.reauth) return { configured: true, connected: false, ok: false, error: RECONNECT };
        rec = (tRes && tRes.rec) || rec;
        if (!tRes.ok) return { configured: true, connected: true, ok: false, error: safeDotloopMessage(tRes.data, "Couldn't load Dotloop templates.") };
        if (!publicTemplates(tRes.data).some((t) => t.id === templateId)) {
          return { configured: true, connected: true, ok: false, error: "That template isn't on this Dotloop profile." };
        }
      }

      // The agent's own MLS id, typed on the offer screen and kept on
      // this agent's connection. Never a built-in person. mlsId comes
      // only from DOTLOOP_MLS_ID; a value on the request is ignored so
      // the browser cannot invent the vendor id.
      const suppliedAgent = cleanMlsCode(raw.mlsAgentId);
      const mlsAgentId = suppliedAgent || cleanMlsCode(rec.mlsAgentId);
      const built = buildLoopIt({
        ...raw,
        templateId: templateId || undefined,
        mlsAgentId,
        mlsId: mlsSearchId(env),
      });
      if (built.error) return { configured: true, connected: true, ok: false, error: built.error };
      if (suppliedAgent && suppliedAgent !== cleanMlsCode(rec.mlsAgentId)) {
        rec = await persist(account, { ...rec, mlsAgentId: suppliedAgent });
      }
      const profileId = rec.profileId;

      const created = await call(account, rec, "POST", "/loop-it?profile_id=" + encodeURIComponent(String(profileId)), built.body);
      if (created.reauth) return { configured: true, connected: false, ok: false, error: RECONNECT };
      const loop = created.data && created.data.data;
      if (!created.ok || !loop || loop.id == null) {
        return { configured: true, connected: true, ok: false, error: safeDotloopMessage(created.data, "Dotloop didn't create the loop.") };
      }
      let cur = created.rec || rec;
      const loopPath = "/profile/" + encodeURIComponent(String(profileId)) + "/loop/" + encodeURIComponent(String(loop.id));
      let detailSaved = true;
      if (built.detail) {
        const patched = await call(account, cur, "PATCH", loopPath + "/detail", built.detail);
        detailSaved = !!(patched && patched.ok);
        if (patched && patched.rec) cur = patched.rec;
      }

      // Phone is not on Loop-It. After the loop exists, patch the matching
      // participant with the documented `Phone` field.
      const rawPhone = raw.clientPhone != null ? raw.clientPhone : raw.phone;
      const phoneRequested = String(rawPhone == null ? "" : rawPhone).trim() !== "";
      const phone = cleanPhone(rawPhone);
      let phoneSaved;
      if (phoneRequested) {
        phoneSaved = false;
        const person = built.body.participants && built.body.participants[0];
        if (phone && person) {
          try {
            const people = await call(account, cur, "GET", loopPath + "/participant");
            if (people && people.rec) cur = people.rec;
            const match = people && people.ok ? matchParticipant(people.data, person) : null;
            const participantId = match && dotloopId(match.id);
            if (participantId != null) {
              const patched = await call(account, cur, "PATCH", loopPath + "/participant/" + encodeURIComponent(String(participantId)), { Phone: phone });
              phoneSaved = !!(patched && patched.ok);
            }
          } catch { phoneSaved = false; }
        }
      }
      return {
        configured: true,
        connected: true,
        ok: true,
        loopId: loop.id,
        loopUrl: safeLoopUrl(loop.loopUrl),
        name: typeof loop.name === "string" && loop.name ? loop.name : built.body.name,
        detailSaved,
        ...(phoneRequested ? { phoneSaved } : {}),
        ...(built.mlsNote || built.mlsLookup ? { mlsLookup: built.mlsLookup === true } : {}),
        ...(built.mlsNote ? { mlsNote: built.mlsNote } : {}),
      };
    },
  };
}
