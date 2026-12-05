// Optional, per-agent Follow Up Boss two-way sync for the CloseAssist CRM.
// Off by default. Only runs when the agent turned it on in CRM settings AND
// their browser carries a FUB OAuth login (the existing HttpOnly cookies from
// /api/fub-auth → /api/fub-callback, bound to their CloseAssist account).
// Because the tokens live in the agent's browser cookies (not on the server),
// sync runs when the agent opens the CRM or taps "Sync now" — not in the
// background, and not at the moment a public intake form is submitted.
//   push: CRM people this agent owns with no fub.id → POST /v1/people (FUB merges on email/phone)
//   pull: GET /v1/people?sort=-created&limit=N → upsert into the CRM (dedupe by email/phone)
const FUB_BASE = "https://api.followupboss.com/v1";
const FUB_TOKEN_URL = "https://app.followupboss.com/oauth/token";

export function parseCookies(req) {
  const out = {};
  for (const part of String((req.headers && req.headers.cookie) || "").split(";")) {
    const i = part.indexOf("="); if (i < 1) continue;
    const k = part.slice(0, i).trim();
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

// -> { connected, bearer, refresh() } for THIS account only.
export function fubCredFrom(req, account, { env = process.env, fetchImpl = globalThis.fetch, setCookie } = {}) {
  const c = parseCookies(req);
  if (!(c.ca_fub_rt && c.ca_fub_acct && c.ca_fub_acct === account)) return { connected: false };
  const cred = { connected: true, bearer: c.ca_fub_at || null };
  cred.refresh = async () => {
    if (!env.FUB_OAUTH_CLIENT_ID || !env.FUB_OAUTH_CLIENT_SECRET) return null;
    try {
      const r = await fetchImpl(FUB_TOKEN_URL, { method: "POST", headers: { Authorization: "Basic " + Buffer.from(env.FUB_OAUTH_CLIENT_ID + ":" + env.FUB_OAUTH_CLIENT_SECRET).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.ca_fub_rt }).toString() });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || !d.access_token) return null;
      const ck = (n, v, age) => `${n}=${encodeURIComponent(v)}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
      if (setCookie) setCookie([ck("ca_fub_at", d.access_token, Number(d.expires_in) || 3600), ck("ca_fub_rt", d.refresh_token || c.ca_fub_rt, 90 * 86400), ck("ca_fub_acct", account, 90 * 86400)]);
      cred.bearer = d.access_token;
      return d.access_token;
    } catch { return null; }
  };
  return cred;
}

export function makeFubClient(cred, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const headers = (b) => ({ Authorization: "Bearer " + b, "Content-Type": "application/json", "X-System": env.FUB_SYSTEM || "CloseAssist", ...(env.FUB_SYSTEM_KEY ? { "X-System-Key": env.FUB_SYSTEM_KEY } : {}) });
  async function call(path, opts = {}) {
    if (!cred.bearer) await cred.refresh?.();
    if (!cred.bearer) return { ok: false, status: 401, data: {} };
    const go = async () => { const r = await fetchImpl(FUB_BASE + path, { ...opts, headers: headers(cred.bearer) }); const t = await r.text(); let d = {}; try { d = t ? JSON.parse(t) : {}; } catch {} return { ok: r.ok, status: r.status, data: d }; };
    let r = await go();
    if (r.status === 401 && cred.refresh && (await cred.refresh())) r = await go();
    return r;
  }
  return {
    pushPerson: (p) => call("/people", { method: "POST", body: JSON.stringify({ firstName: p.first || "", lastName: p.last || "", emails: p.emails.map((v) => ({ value: v })), phones: p.phones.map((v) => ({ value: v })), source: p.source || "CloseAssist", tags: [...new Set([...(p.tags || []), "CloseAssist"])], ...(p.stage ? { stage: p.stage } : {}) }) }),
    recentPeople: (limit = 50) => call(`/people?sort=-created&limit=${Math.min(100, limit)}&fields=id,firstName,lastName,emails,phones,source,tags,stage,created`),
  };
}

export function fubToInput(fp) {
  return {
    first: fp.firstName || "", last: fp.lastName || "",
    emails: (fp.emails || []).map((e) => e.value).filter(Boolean),
    phones: (fp.phones || []).map((e) => e.value).filter(Boolean),
    tags: [...(fp.tags || []).slice(0, 20), "From Follow Up Boss"],
  };
}
