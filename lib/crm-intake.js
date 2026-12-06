// Public lead intake for the CRM: open house sign-in, inbound webhook / email
// parse (stub for Zillow, Realtor.com, website forms). Spam floor: honeypot,
// minimum fill time, per-IP and per-form rate limits in Redis.
import { normEmail, normPhone, splitName, CrmError } from "./crm-core.js";

export const RATE = { ipPer10Min: 8, formPerDay: 300, hookPerHour: 120 };
const s = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

export function clientIp(req) {
  return String((req.headers && (req.headers["x-forwarded-for"] || req.headers["x-real-ip"])) || "").split(",")[0].trim() || (req.socket && req.socket.remoteAddress) || "unknown";
}

async function bump(redis, key, ttl) { const n = await redis.incrBy(key, 1); if (n === 1) await redis.expire(key, ttl); return n; }
// -> null when OK, else a reason string
export async function rateLimit(redis, { ip, formId, nowMs, kind = "signin" }) {
  const win = Math.floor(nowMs / 600000);
  if (kind === "hook") {
    if ((await bump(redis, `crm:rl:hook:${formId}:${Math.floor(nowMs / 3600000)}`, 7200)) > RATE.hookPerHour) return "hook_rate";
    return null;
  }
  if ((await bump(redis, `crm:rl:ip:${ip}:${win}`, 1200)) > RATE.ipPer10Min) return "ip_rate";
  if (formId && (await bump(redis, `crm:rl:form:${formId}:${new Date(nowMs).toISOString().slice(0, 10)}`, 2 * 86400)) > RATE.formPerDay) return "form_rate";
  return null;
}

// Honeypot ("website" must stay empty) + min fill time (bots submit instantly).
export function looksLikeSpam(body, nowMs) {
  if (s(body.website, 200) || s(body.company_url, 200)) return "honeypot";
  const started = Number(body.startedAt);
  if (Number.isFinite(started) && started > 0 && nowMs - started < 2500) return "too_fast";
  return null;
}

// Fair-housing-safe: only contact info, timing, agent status, and an optional comment.
export const TIMEFRAMES = ["0-3", "3-6", "6-12", "12+", "just_looking"];
export function signinToPerson(body, { address, consentText }) {
  const name = s(body.name, 120);
  const email = normEmail(body.email);
  const phone = normPhone(body.phone);
  if (!name) throw new CrmError("Please add your name.", "no_name");
  if (!email && !phone) throw new CrmError("Please add an email or phone.", "no_contact");
  const consent = body.consent === true || body.consent === "on" || body.consent === "true";
  const hasAgent = body.hasAgent === "yes" ? "yes" : body.hasAgent === "no" ? "no" : "";
  const timeframe = TIMEFRAMES.includes(body.timeframe) ? body.timeframe : "";
  const tags = ["Open House"];
  if (!consent) tags.push("No contact consent");
  if (hasAgent === "yes") tags.push("Has an agent");
  const notes = [timeframe && `Timeframe: ${timeframe}`, hasAgent && `Working with an agent: ${hasAgent}`, s(body.comments, 500) && `Comment: ${s(body.comments, 500)}`].filter(Boolean).join("\n");
  return {
    input: { ...splitName(name), emails: email ? [email] : [], phones: phone ? [phone] : [], tags, lang: body.lang === "es" ? "es" : "en", side: "buyer" },
    consent: consent ? { at: Date.now(), text: consentText, channel: "open_house" } : null,
    notes, hasAgent,
  };
}

// ── inbound webhook / email parse (stub) ──
// Accepts a generic JSON lead or { subject, text } from an email forwarder.
// Provider payload shapes are NOT verified against Zillow/Realtor.com specs yet.
export function parseInbound(body = {}, provider = "") {
  const prov = /zillow/i.test(provider) ? "Zillow" : /realtor/i.test(provider) ? "Realtor.com" : /web/i.test(provider) ? "Website" : "";
  let name = s(body.name || body.fullName || [body.firstName, body.lastName].filter(Boolean).join(" ") || (body.contact && body.contact.name), 120);
  let email = normEmail(body.email || (body.contact && body.contact.email));
  let phone = normPhone(body.phone || (body.contact && body.contact.phone));
  let message = s(body.message || body.comments, 1500);
  let address = s(body.propertyAddress || body.address || (body.property && body.property.address), 160);
  const text = String(body.text || body.body || "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").slice(0, 20000);
  if (text) {
    const grab = (re) => { const m = text.match(re); return m ? m[1].trim() : ""; };
    name = name || grab(/(?:^|\n)\s*(?:name|nombre)\s*:\s*([^\n]{2,80})/i);
    email = email || normEmail(grab(/(?:^|\n)\s*(?:e-?mail|correo)\s*:\s*([^\s\n]{5,160})/i) || (text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/) || [""])[0]);
    phone = phone || normPhone(grab(/(?:^|\n)\s*(?:phone|tel[eé]fono|mobile)\s*:\s*([^\n]{7,30})/i));
    address = address || grab(/(?:^|\n)\s*(?:property|address|listing)\s*:\s*([^\n]{5,160})/i);
    message = message || grab(/(?:^|\n)\s*(?:message|comments?)\s*:\s*([^\n]{1,800})/i);
  }
  const subject = s(body.subject, 200);
  const source = s(body.source, 60) || prov || (/zillow/i.test(subject + text) ? "Zillow" : /realtor\.com/i.test(subject + text) ? "Realtor.com" : "Website");
  if (!email && !phone) throw new CrmError("No email or phone found in the lead.", "no_contact");
  return { input: { ...splitName(name), emails: email ? [email] : [], phones: phone ? [phone] : [], address: "", tags: ["Inbound"] }, source, message, address };
}
