// Small provider-agnostic email adapter for listing alerts and portal sign-in
// links. Resend first. Everything runs in DRY-RUN (log only, nothing leaves the
// server) unless a provider is fully configured:
//   resend: RESEND_API_KEY + ALERTS_FROM_EMAIL
//   ses:    SES_REGION + SES_ACCESS_KEY_ID + SES_SECRET_ACCESS_KEY + ALERTS_FROM_EMAIL
//           (detected, but not implemented yet -> stays dry-run with a reason)
// Callers can also force dry-run (e.g. the agent's postal address is missing).
// Dry-run never logs a full address or the message body.

export const OUTBOX_KEY = "idx:mail:outbox";
export const OUTBOX_CAP = 50;
const RESEND_URL = "https://api.resend.com/emails";

export function maskEmail(e) {
  const s = String(e || "");
  const at = s.indexOf("@");
  if (at < 1) return "***";
  return s[0] + "***" + s.slice(at);
}

// -> { mode: "resend" | "dry_run", reason? }
export function emailMode(env = {}) {
  const from = String(env.ALERTS_FROM_EMAIL || "").trim();
  if (String(env.RESEND_API_KEY || "").trim()) {
    return from ? { mode: "resend" } : { mode: "dry_run", reason: "ALERTS_FROM_EMAIL not set" };
  }
  if (env.SES_REGION && env.SES_ACCESS_KEY_ID && env.SES_SECRET_ACCESS_KEY) {
    return { mode: "dry_run", reason: "SES adapter not implemented yet" };
  }
  return { mode: "dry_run", reason: "no email provider configured" };
}

const clean = (s, n) => String(s ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, n);

export function createEmailSender({ env = {}, fetchImpl = globalThis.fetch, redis = null, log = console.log, nowMs = () => Date.now() } = {}) {
  const base = emailMode(env);
  return {
    mode: base.mode,
    reason: base.reason || "",
    // msg: { to, subject, html, text, headers?, tag?, forceDryRun?, dryRunReason? }
    async send(msg) {
      const to = clean(msg.to, 160);
      const subject = clean(msg.subject, 200);
      if (!to || !subject || !msg.html) return { ok: false, mode: "none", error: "bad_message" };
      const dry = base.mode !== "resend" || msg.forceDryRun;
      if (dry) {
        const reason = msg.forceDryRun ? (msg.dryRunReason || "forced") : base.reason;
        const entry = { at: nowMs(), to: maskEmail(to), subject, tag: clean(msg.tag, 40), bytes: String(msg.html).length, reason };
        log("email dry-run", JSON.stringify(entry));
        if (redis) {
          try { await redis.lpush(OUTBOX_KEY, JSON.stringify(entry)); await redis.ltrim(OUTBOX_KEY, 0, OUTBOX_CAP - 1); } catch { /* best effort */ }
        }
        return { ok: true, mode: "dry_run", reason };
      }
      const payload = {
        from: clean(env.ALERTS_FROM_EMAIL, 200),
        to: [to],
        subject,
        html: String(msg.html),
        ...(msg.text ? { text: String(msg.text) } : {}),
        ...(env.ALERTS_REPLY_TO || msg.replyTo ? { reply_to: clean(msg.replyTo || env.ALERTS_REPLY_TO, 200) } : {}),
        ...(msg.headers ? { headers: msg.headers } : {}),
        ...(msg.tag ? { tags: [{ name: "kind", value: clean(msg.tag, 40).replace(/[^\w-]/g, "_") }] } : {}),
      };
      const r = await fetchImpl(RESEND_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, mode: "resend", status: r.status, error: clean(j && (j.message || j.name), 200) || "send_failed" };
      return { ok: true, mode: "resend", id: j && j.id };
    },
  };
}
