// Dotloop OAuth helpers (authorization-code grant).
//
// Verified against https://dotloop.github.io/public-api/ section 1.2 and the
// Loop-It / account / profile sections:
//   authorize  https://auth.dotloop.com/oauth/authorize
//   token      https://auth.dotloop.com/oauth/token   (HTTP Basic client auth)
//   revoke     https://auth.dotloop.com/oauth/token/revoke
//   API        https://api-gateway.dotloop.com/public/v2
// The registered redirect is exact — Dotloop rejects any other value.
// Access tokens last about 12 hours; refresh tokens are long-lived.
// Nothing in this file reads or writes tokens. Callers pass them in.

import crypto from "crypto";

export const AUTHORIZE_URL = "https://auth.dotloop.com/oauth/authorize";
export const TOKEN_URL = "https://auth.dotloop.com/oauth/token";
export const REVOKE_URL = "https://auth.dotloop.com/oauth/token/revoke";
export const API_BASE = "https://api-gateway.dotloop.com/public/v2";
export const REDIRECT_URI = "https://closeassist.app/api/dotloop-callback";

const STATE_TTL_MS = 15 * 60 * 1000;
const SEAL_AAD_PREFIX = "closeassist-dotloop-token-v1";

const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sept: 9, sep: 9, october: 10, oct: 10, november: 11, nov: 11,
  december: 12, dec: 12,
};

// Purchase / Listing / Lease are the labels already on the offer screen.
// Values on the right are Dotloop's transaction type + the matching starting status.
const TEMPLATE_TX = new Set([
  "PURCHASE_OFFER", "LISTING_FOR_SALE", "LISTING_FOR_LEASE",
  "LEASE_OFFER", "REAL_ESTATE_OTHER", "OTHER",
]);
const TX_MAP = {
  Purchase: ["PURCHASE_OFFER", "PRE_OFFER"],
  Listing: ["LISTING_FOR_SALE", "PRE_LISTING"],
  Lease: ["LEASE_OFFER", "PRE_OFFER"],
};

export function flagOn(env = {}) {
  return /^(1|true|yes|on)$/i.test(String(env.DOTLOOP_ENABLED || "").trim());
}

// Both the flag (default off) and both credentials are required.
export function dotloopReady(env = {}) {
  if (!flagOn(env)) return false;
  const id = String(env.DOTLOOP_CLIENT_ID || "").trim();
  const secret = String(env.DOTLOOP_CLIENT_SECRET || "").trim();
  return !!(id && secret);
}

// owner and real agent ids (u_…) may connect. The shared guest login may not:
// one Dotloop connection would be visible to everyone using that password.
export function accountCanConnect(acct) {
  return acct === "owner" || /^u_[A-Za-z0-9_-]{1,64}$/.test(String(acct || ""));
}

export function accountKeySafe(acct) {
  return accountCanConnect(acct) || acct === "guest";
}

export function signState(secret, acct, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({
    n: crypto.randomBytes(16).toString("hex"),
    acct: acct || "",
    exp: now + STATE_TTL_MS,
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return payload + "." + sig;
}

export function verifyState(secret, state, now = Date.now()) {
  if (!secret || !state || typeof state !== "string" || !state.includes(".")) return null;
  const [payload, sig] = state.split(".");
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  const a = Buffer.from(sig || "");
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data || !data.exp || now > data.exp) return null;
    if (!accountCanConnect(data.acct)) return null;
    return data;
  } catch {
    return null;
  }
}

function encryptionKey(secret) {
  return crypto.createHmac("sha256", String(secret)).update(SEAL_AAD_PREFIX).digest();
}

// AES-256-GCM. The CloseAssist account id is bound as additional
// authenticated data, so a ciphertext copied under another agent's key
// does not decrypt.
export function seal(secret, account, obj) {
  const key = encryptionKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(String(account), "utf8"));
  const pt = JSON.stringify({ ...obj, acct: account });
  const ct = Buffer.concat([cipher.update(pt, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64url"),
    tag: tag.toString("base64url"),
    ct: ct.toString("base64url"),
  });
}

export function open(secret, account, packed) {
  try {
    if (!secret || packed == null || packed === "") return null;
    const wrap = typeof packed === "string" ? JSON.parse(packed) : packed;
    if (!wrap || wrap.v !== 1 || !wrap.iv || !wrap.tag || !wrap.ct) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(secret), Buffer.from(wrap.iv, "base64url"));
    decipher.setAAD(Buffer.from(String(account), "utf8"));
    decipher.setAuthTag(Buffer.from(wrap.tag, "base64url"));
    const pt = Buffer.concat([decipher.update(Buffer.from(wrap.ct, "base64url")), decipher.final()]);
    const obj = JSON.parse(pt.toString("utf8"));
    if (!obj || obj.acct !== account) return null;
    return obj;
  } catch {
    return null;
  }
}

export function authorizeUrl(clientId, state) {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", REDIRECT_URI);
  u.searchParams.set("state", state);
  u.searchParams.set("redirect_on_deny", "true");
  return u.toString();
}

export function basicHeader(clientId, clientSecret) {
  return "Basic " + Buffer.from(String(clientId) + ":" + String(clientSecret)).toString("base64");
}

// Public guide (1.2.2 / 1.2.3) puts grant parameters on the token URL and
// authenticates the client with HTTP Basic. Client id and secret stay in
// the header, not the query.
export async function tokenRequest(env, params, fetchImpl) {
  const url = new URL(TOKEN_URL);
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await fetchImpl(url.toString(), {
    method: "POST",
    headers: {
      Authorization: basicHeader(env.DOTLOOP_CLIENT_ID, env.DOTLOOP_CLIENT_SECRET),
      Accept: "application/json",
    },
  });
  const data = await readJson(res);
  return { ok: res.ok, status: res.status, data };
}

export async function revokeRequest(accessToken, fetchImpl) {
  if (!accessToken) return;
  const url = new URL(REVOKE_URL);
  url.searchParams.set("token", accessToken);
  try {
    await fetchImpl(url.toString(), { method: "POST", headers: { Accept: "application/json" } });
  } catch {
    /* revocation is best-effort */
  }
}

export async function apiRequest(accessToken, method, path, body, fetchImpl) {
  const res = await fetchImpl(API_BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + accessToken,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await readJson(res);
  return { ok: res.ok, status: res.status, data };
}

async function readJson(res) {
  const text = await res.text();
  try { return text ? JSON.parse(text) : {}; } catch { return {}; }
}

export function expiryFrom(data, now) {
  const sec = Number(data && data.expires_in);
  const life = Number.isFinite(sec) && sec > 30 ? sec : 12 * 3600;
  // Refresh a minute early so a request doesn't fail on the expiry boundary.
  return now + (life - 60) * 1000;
}

export function labelFromAccount(payload) {
  const d = payload && payload.data ? payload.data : payload;
  if (!d || typeof d !== "object") return "";
  const name = [d.firstName, d.lastName].filter((p) => typeof p === "string" && p.trim()).join(" ").trim();
  const email = typeof d.email === "string" ? d.email.trim() : "";
  return (name || email).slice(0, 120);
}

export function profileList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.data)) return payload.data;
  return [];
}

// Loop-It only creates loops in an INDIVIDUAL profile. Prefer the account's
// default when it is one of those; otherwise the first individual profile.
export function pickProfile(accountPayload, profiles) {
  const d = accountPayload && accountPayload.data ? accountPayload.data : accountPayload;
  const preferred = d && d.defaultProfileId != null ? String(d.defaultProfileId) : "";
  const individuals = individualProfiles(profiles);
  const match = individuals.find((p) => String(p.id) === preferred);
  if (match) return match.id;
  if (individuals[0]) return individuals[0].id;
  if (preferred) return d.defaultProfileId;
  return null;
}

// Positive integer ids only. Profile, template, and participant ids go
// into URL paths, so anything else is rejected before it is sent.
export function dotloopId(v) {
  if (typeof v === "number") {
    if (!Number.isInteger(v) || v <= 0 || !Number.isSafeInteger(v)) return null;
    return v;
  }
  const s = String(v == null ? "" : v).trim();
  if (!/^[1-9]\d{0,15}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Active individual profiles. Office, company, and deactivated profiles
// cannot own a loop (public guide, section 4 and the Loop-It note).
export function individualProfiles(payload) {
  return profileList(payload).filter((p) => p && p.type === "INDIVIDUAL" && dotloopId(p.id) != null && p.deactivated !== true);
}

function plainName(v, max) {
  if (typeof v !== "string") return "";
  return clip(v.replace(/[\u0000-\u001f\u007f]/g, ""), max);
}

// Fields safe to send to the browser. Profile phone, address, and fax
// stay on the server response from Dotloop and are not forwarded.
export function publicProfile(p) {
  const id = dotloopId(p && p.id);
  if (id == null) return null;
  return { id, name: plainName(p.name, 120), requiresTemplate: p.requiresTemplate === true };
}

export function publicProfiles(payload) {
  return individualProfiles(payload).map(publicProfile).filter(Boolean);
}

export function publicTemplate(t) {
  const id = dotloopId(t && t.id);
  if (id == null) return null;
  const transactionType = TEMPLATE_TX.has(t.transactionType) ? t.transactionType : "";
  return { id, name: plainName(t.name, 160), transactionType };
}

export function publicTemplates(payload) {
  return profileList(payload).map(publicTemplate).filter(Boolean);
}

// requestedId, when present, must be one of this account's individual
// profiles. Otherwise keep a stored individual id, else the same default
// pickProfile already uses.
export function resolveIndividualProfile({ requestedId, storedId, profiles, accountPayload } = {}) {
  const individuals = individualProfiles(profiles);
  const hasRequest = requestedId != null && String(requestedId).trim() !== "";
  if (hasRequest) {
    const requested = dotloopId(requestedId);
    const match = requested != null ? individuals.find((p) => dotloopId(p.id) === requested) : null;
    if (!match) return { error: "Pick one of your individual Dotloop profiles." };
    return { profile: match };
  }
  const stored = dotloopId(storedId);
  const storedMatch = stored != null ? individuals.find((p) => dotloopId(p.id) === stored) : null;
  if (storedMatch) return { profile: storedMatch };
  const picked = dotloopId(pickProfile(accountPayload, profiles));
  const pickedMatch = picked != null ? individuals.find((p) => dotloopId(p.id) === picked) : null;
  if (pickedMatch) return { profile: pickedMatch };
  return { error: "Dotloop didn't return a profile to create the loop in." };
}

// The participant list can include more than the person we just added.
// Match one row, or none — never patch an ambiguous row.
export function matchParticipant(payload, wanted = {}) {
  const people = profileList(payload).filter((p) => p && dotloopId(p.id) != null);
  const email = String(wanted.email || "").trim().toLowerCase();
  const role = String(wanted.role || "").trim();
  const name = String(wanted.fullName || "").trim();
  if (email) {
    const byEmail = people.filter((p) => String(p.email || "").trim().toLowerCase() === email);
    if (byEmail.length === 1) return byEmail[0];
    const byRole = role ? byEmail.filter((p) => p.role === role) : [];
    if (byRole.length === 1) return byRole[0];
  }
  if (name) {
    const byName = people.filter((p) => String(p.fullName || "").trim() === name && (!role || p.role === role));
    if (byName.length === 1) return byName[0];
  }
  return null;
}

// Loop-It does not document a participant phone. The participant API does,
// as `Phone`. Keep a short human-entered number and drop anything else.
export function cleanPhone(v) {
  const s = clip(v, 40);
  if (!s || !/^[0-9+().\-\s]+$/.test(s)) return "";
  const digits = s.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return "";
  return s;
}

export function safeLoopUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "https:") return "";
    if (!/(^|\.)dotloop\.com$/i.test(url.hostname)) return "";
    return url.toString();
  } catch {
    return "";
  }
}

export function safeDotloopMessage(data, fallback) {
  // Dotloop's documented error body is an errors array whose detail
  // carries the explanation ({ errors: [{ detail, ... }] }). Read that
  // first; the older message / error_description / error fields stay as
  // the next source, and the caller's fallback is used only when
  // Dotloop sent no usable reason at all.
  let fromErrors = "";
  if (data && Array.isArray(data.errors)) {
    for (const entry of data.errors) {
      const detail = entry && typeof entry.detail === "string" ? entry.detail : "";
      if (detail.trim()) { fromErrors = detail; break; }
    }
  }
  const msg = fromErrors || (data && (data.message || data.error_description || (typeof data.error === "string" ? data.error : "")));
  if (typeof msg !== "string") return fallback;
  const trimmed = msg.trim();
  if (!trimmed || trimmed.length > 180) return fallback;
  if (/token|secret|bearer|client_?/i.test(trimmed)) return fallback;
  return trimmed;
}

function clip(v, max) {
  const s = String(v == null ? "" : v).trim();
  return s ? s.slice(0, max) : "";
}

// Short MLS codes: an agent's own MLS id, or the MLS id Dotloop uses to
// search a listing. Letters and digits only, so a listing address or a
// sentence cannot be forwarded as one of those fields.
export function cleanMlsCode(v) {
  const s = clip(v, 40);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(s) ? s : "";
}

// Loop-It field mlsId ("MLS Id required to search listing"). Dotloop's
// live error calls this mlsVendorId. The public guide's example value is
// the placeholder "789"; it does not publish an MRED or MLS Grid id, and
// this repo does not have one either. Unset means "do not search."
export function mlsSearchId(env = {}) {
  return cleanMlsCode(env.DOTLOOP_MLS_ID);
}

function cleanState(v) {
  const s = clip(v, 2).toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : "";
}

function cleanZip(v) {
  const s = clip(v, 10);
  return /^\d{5}(-\d{4})?$/.test(s) ? s : "";
}

function cleanEmail(v) {
  const s = clip(v, 120);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : "";
}

export function moneyOrNull(v) {
  const s = String(v == null ? "" : v).trim();
  if (!s || /%/.test(s)) return null;
  const n = s.replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(n)) return null;
  if (Number(n) <= 0) return null;
  return n;
}

export function dotloopDate(v) {
  const s = String(v == null ? "" : v).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return validDate(+m[2], +m[3], +m[1]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()];
    if (!mon) return null;
    return validDate(mon, +m[2], +m[3]);
  }
  return null;
}

function validDate(month, day, year) {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return String(month).padStart(2, "0") + "/" + String(day).padStart(2, "0") + "/" + year;
}

// "123 Oak St, Naperville IL 60540" → street number/name, city, state, zip.
// Also handles the standard two-comma form "330 Lake Avenue, Woodstock,
// IL 60098", ZIP+4, and a trailing ", US" / ", USA".
export function parseAddress(raw) {
  const out = { streetNumber: "", streetName: "", city: "", state: "", zip: "" };
  const a = String(raw || "").trim().replace(/,\s*(?:US|USA)\s*$/i, "");
  if (!a) return out;
  let street = a;
  const m =
    a.match(/^(.*?),\s*([^,]+?),\s*([A-Za-z]{2})\s*(\d{5}(?:-\d{4})?)?\s*$/) ||
    a.match(/^(.*?),\s*([^,]+?)\s+([A-Za-z]{2})\s*(\d{5}(?:-\d{4})?)?\s*$/);
  if (m) {
    street = m[1].trim();
    out.city = m[2].trim();
    out.state = m[3].toUpperCase();
    out.zip = m[4] || "";
  }
  const sm = street.match(/^(\d+[A-Za-z]?)\s+(.+)$/);
  if (sm) { out.streetNumber = sm[1]; out.streetName = sm[2]; }
  else out.streetName = street;
  return out;
}

export function buildLoopIt(input = {}) {
  const name = clip(input.loopName || input.name, 200);
  if (!name) return { error: "Give the loop a name — usually the property address." };
  const kind = TX_MAP[input.transactionType] || TX_MAP[input.txType];
  if (!kind) return { error: "Pick a transaction type: Purchase, Listing, or Lease." };
  const [transactionType, status] = kind;
  const addr = parseAddress(input.address || "");
  const streetNumber = clip(input.streetNumber || addr.streetNumber, 20);
  const streetName = clip(input.streetName || addr.streetName, 120);
  const city = clip(input.city || addr.city, 80);
  const state = cleanState(input.state || addr.state);
  const zipCode = cleanZip(input.zip || input.zipCode || addr.zip);
  const body = { name, transactionType, status };
  if (streetNumber) body.streetNumber = streetNumber;
  if (streetName) body.streetName = streetName;
  if (city) body.city = city;
  if (state) body.state = state;
  if (zipCode) body.zipCode = zipCode;
  if (streetNumber || streetName || city || state || zipCode) body.country = "US";
  const mls = clip(input.mls || input.mlsPropertyId, 64);
  // Public guide §2.1 pairs a listing search with three fields:
  //   mlsPropertyId  the listing number (what the offer screen calls MLS #)
  //   mlsAgentId     the agent's own MLS id. Dotloop's listing search
  //                  calls this agentCode. The guide names it mlsAgentId.
  //   mlsId          "MLS Id required to search listing." The same search
  //                  calls this mlsVendorId. It is not the listing number.
  // The guide never uses the names agentCode or mlsVendorId. Sending the
  // listing number without the other two is what the live API rejects
  // with "agentCode and mlsVendorId are necessary," and that rejection
  // creates no loop. Send the documented names, and only send the listing
  // number when both companions are present. The number still goes on the
  // loop detail either way.
  const mlsAgentId = cleanMlsCode(input.mlsAgentId);
  const mlsId = cleanMlsCode(input.mlsId);
  let mlsLookup = false;
  let mlsNote = "";
  if (mls && mlsAgentId && mlsId) {
    body.mlsPropertyId = mls;
    body.mlsAgentId = mlsAgentId;
    body.mlsId = mlsId;
    mlsLookup = true;
  } else if (mls && !mlsAgentId && !mlsId) {
    mlsNote = "The MLS number is on the loop. Dotloop did not look the listing up, because that needs your MLS agent id and the MLS id used to search listings.";
  } else if (mls && !mlsAgentId) {
    mlsNote = "The MLS number is on the loop. Dotloop did not look the listing up, because that needs your MLS agent id.";
  } else if (mls && !mlsId) {
    mlsNote = "The MLS number is on the loop. Dotloop did not look the listing up, because the MLS id used to search listings is not set up yet.";
  }
  // Loop-It documents templateId. Phone is not a Loop-It field (it is
  // patched later on the participant). Financing type is not a documented
  // loop-detail field, so it is not copied onto the body or the detail.
  const templateId = dotloopId(input.templateId);
  if (templateId) body.templateId = templateId;

  const asked = input.clientRole === "SELLER" || input.clientRole === "BUYER" ? input.clientRole : "";
  const role = asked || (transactionType.startsWith("LISTING_") ? "SELLER" : "BUYER");
  const fullName = clip(input.clientName, 120);
  const email = cleanEmail(input.clientEmail);
  if (fullName) {
    const participant = { fullName, role };
    if (email) participant.email = email;
    body.participants = [participant];
  }

  const detail = {};
  const prop = {};
  // When Dotloop pulls the property from the MLS itself (mlsLookup), the
  // listing brings MRED's official address fields with it — the parsed
  // address must not overwrite them on the detail PATCH, so only the MLS
  // Number goes on the detail in that case. Without a lookup, the parsed
  // address is the only address the loop gets, so it all goes on.
  if (!mlsLookup) {
    if (streetNumber) prop["Street Number"] = streetNumber;
    if (streetName) prop["Street Name"] = streetName;
    if (city) prop.City = city;
    if (state) prop["State/Prov"] = state;
    if (zipCode) prop["Zip/Postal Code"] = zipCode;
  }
  if (mls) prop["MLS Number"] = mls;
  if (Object.keys(prop).length) {
    if (!mlsLookup) prop.Country = "USA";
    detail["Property Address"] = prop;
  }
  const fin = {};
  const price = moneyOrNull(input.offerPrice) || moneyOrNull(input.listPrice);
  if (price) fin["Purchase/Sale Price"] = price;
  const earnest = moneyOrNull(input.earnest);
  if (earnest) fin["Earnest Money Amount"] = earnest;
  if (Object.keys(fin).length) detail.Financials = fin;
  if (transactionType === "LISTING_FOR_SALE" || transactionType === "LISTING_FOR_LEASE") {
    const list = moneyOrNull(input.listPrice);
    if (list) detail["Listing Information"] = { "Current Price": list };
  }
  const closing = dotloopDate(input.closingDate);
  if (closing) detail["Contract Dates"] = { "Closing Date": closing };
  return {
    body,
    detail: Object.keys(detail).length ? detail : null,
    mlsLookup,
    ...(mlsNote ? { mlsNote } : {}),
  };
}
