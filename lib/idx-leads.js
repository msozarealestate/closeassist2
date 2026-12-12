// "Ask about this home" / "Schedule a showing" from the public IDX page ->
// the built-in CRM. Same validation, dedupe and spam floor as the other
// public intake forms (lib/crm-intake.js + upsertPerson). The lead is tagged
// "Website IDX", the listing is attached to the person, and a reply task is
// created. Nothing is sent to the visitor automatically.
import { signinToPerson } from "./crm-intake.js";
import { upsertPerson, savePersonRaw, logActivity } from "./crm-store.js";
import { linkVisitorToContact } from "./idx-tracking.js";
import { normalizeTasks, isIso, CrmError } from "./crm-core.js";

export const IDX_SOURCE = "Website IDX";
export const IDX_TAG = "Website IDX";
export const MAX_ATTACHED = 25;
const WHEN = { morning: "morning", afternoon: "afternoon", evening: "evening", any: "any time" };
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").trim().slice(0, n);

export function listingRef(card, agentSlug) {
  const where = card.addressHidden ? `${card.city} (address withheld)` : [card.street, card.city].filter(Boolean).join(", ");
  return { listingId: card.id, address: where, price: card.price ?? null, status: card.status, office: card.office, url: `/homes/${agentSlug}/${encodeURIComponent(card.id)}` };
}

// -> { person, created }
// signedIn: the visitor is a known client signed in to the portal (magic link).
// They keep whatever consent they already gave: no "No contact consent" tag is
// added and the task isn't marked "reply only".
export async function recordIdxLead(redis, { agent, card, body, kind, consentText, nowMs, today, signedIn = false }) {
  if (kind !== "ask" && kind !== "showing") throw new CrmError("Unknown request.", "bad_kind");
  const s = signinToPerson({ name: body.name, email: body.email, phone: body.phone, consent: body.consent, lang: body.lang }, { consentText });
  const tags = s.input.tags.filter((t) => t !== "Open House" && !(signedIn && t === "No contact consent")).concat([IDX_TAG], kind === "showing" ? ["Showing request"] : []);
  const ref = listingRef(card, agent.slug);
  const input = { ...s.input, tags, consent: s.consent || undefined };
  const activity = `${IDX_SOURCE} — ${kind === "showing" ? "showing request" : "question"} about MLS #${ref.listingId} (${ref.address}).`;
  let r;
  try {
    r = await upsertPerson(redis, { account: agent.account, input, by: "website-idx", source: IDX_SOURCE, nowMs, activity });
  } catch (e) {
    // The visitor is already a person assigned to another agent: merge into
    // that record through the owner/broker (keeps their assigned agent)
    // instead of dropping the inquiry.
    if (e instanceof CrmError && e.code === "duplicate_other_agent") r = await upsertPerson(redis, { account: "owner", input, by: "website-idx", source: IDX_SOURCE, nowMs, activity });
    else throw e;
  }
  const p = r.person;
  // attach the listing (newest first, de-duplicated by MLS #)
  const prev = Array.isArray(p.listings) ? p.listings.filter((l) => l && l.listingId !== ref.listingId) : [];
  p.listings = [{ ...ref, kind, at: nowMs }, ...prev].slice(0, MAX_ATTACHED);
  // reply task (they asked us something — answer it even without marketing consent)
  const date = isIso(body.date) && body.date >= today ? body.date : today;
  const when = WHEN[body.time] || "";
  const noConsent = s.consent || signedIn ? "" : " — reply to this request only (no marketing consent)";
  const task = kind === "showing"
    ? { type: "showing", title: `Showing request: ${ref.address} (MLS #${ref.listingId})${when ? `, ${when}` : ""}${noConsent}`.slice(0, 200), due: date }
    : { type: "call", title: `Answer question: ${ref.address} (MLS #${ref.listingId})${noConsent}`.slice(0, 200), due: today };
  p.tasks = normalizeTasks([...(p.tasks || []), task]);
  p.updatedAt = nowMs;
  await savePersonRaw(redis, p);
  const msg = str(body.message, 1000);
  const lines = [
    kind === "showing" ? `Asked to see MLS #${ref.listingId} — ${ref.address}.` : `Asked about MLS #${ref.listingId} — ${ref.address}.`,
    ref.price != null ? `List price shown: $${Number(ref.price).toLocaleString("en-US")} (${ref.status === "coming_soon" ? "Coming Soon" : "Active"}). Listed by ${ref.office}.` : `Listed by ${ref.office}.`,
    kind === "showing" ? `Preferred: ${date}${when ? `, ${when}` : ""}.` : "",
    msg ? `Message: ${msg}` : "",
    s.consent || signedIn ? "" : "Did NOT consent to marketing contact.",
    signedIn ? "Sent from the client's signed-in page." : "",
  ].filter(Boolean);
  await logActivity(redis, p.id, { ts: nowMs, type: "intake", by: "website-idx", text: lines.join("\n"), meta: { listingId: ref.listingId, kind } });
  // Attach this browser's anonymous site activity (searches / viewed homes)
  // to the contact, past and future. Best-effort; never fails the lead.
  if (body.visitorId) await linkVisitorToContact(redis, { agentSlug: agent.slug, visitorId: body.visitorId, contactId: p.id, nowMs });
  return { person: p, created: r.created };
}
