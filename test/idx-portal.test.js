// Client portal (magic link, saved searches, favorites, notes, showing requests).
// All data made up. No network, no real email, no AI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { createIdxHandler } from "../api/idx.js";
import { createCrmHandler } from "../api/crm.js";
import { runAlerts, emailStatus, favKey, listSearchesFor, ssKey } from "../lib/idx-alerts.js";
import { applyRecords } from "../lib/mls-grid.js";
import { clearDisplayCache } from "../lib/idx-public.js";
import { IDX_AGENTS } from "../lib/idx-agents.js";
import { portalEnabled, parseCookie, sessionKey, SESSION_TTL, LINK_TTL, linkKey } from "../lib/idx-portal.js";
import { getPersonUnchecked, getActivity, upsertPerson } from "../lib/crm-store.js";
import { PresentRedis, presentDeps, tokenFor, SECRET } from "./present-helpers.js";
import { mockReq, mockRes } from "./helpers.js";

const NOW = Date.parse("2026-12-06T15:00:00Z");
const HOUR = 3600000;
const rec = (k, over = {}) => ({
  ListingKey: k, ListingId: `MRD${k}`, StandardStatus: "Active", PropertyType: "Residential", PropertySubType: "Single Family Residence",
  ListPrice: 300000, BedroomsTotal: 3, BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1800, YearBuilt: 1999,
  UnparsedAddress: `${k} Sample St, Exampleton, IL 60098`, City: "Exampleton", StateOrProvince: "IL", PostalCode: "60098",
  ModificationTimestamp: "2026-12-01T00:00:00.000Z", MlgCanView: true, MlgCanUse: ["IDX", "VOW", "BO"],
  ListOfficeName: "Sample Office Realty", PublicRemarks: "Sample remarks.", ClosePrice: 987654, OriginalListPrice: 111111,
  ...over,
});
const ENV = { IDX_PUBLIC_ENABLED: "1", IDX_ALERTS_ENABLED: "1", IDX_PORTAL_ENABLED: "1" };
async function seeded(records = [rec("1"), rec("2")]) {
  clearDisplayCache();
  const redis = new PresentRedis();
  await applyRecords(redis, records, ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - HOUR }));
  return redis;
}
function setup(redis, env = ENV) {
  const sent = [];
  const { deps } = presentDeps({ redis, env, now: NOW, mls: { ok: true, token: "t", zips: ["60098"] } });
  deps.makeEmailSender = () => ({ mode: "dry_run", async send(m) { sent.push(m); return { ok: true, mode: "dry_run" }; } });
  return { deps, sent, h: createIdxHandler(deps) };
}
async function hit(h, { method = "GET", query = {}, body, headers = {}, ip = "203.0.113.5" } = {}) {
  const res = mockRes();
  res.send = (b) => { res.body = b; return res; };
  await h(mockReq({ method, token: null, client: null, query, body, headers: { "x-forwarded-for": ip, ...headers } }), res);
  return res;
}
const post = (h, body, cookie, extra = {}) => hit(h, { method: "POST", body: { agent: "miguel-soza", ...body }, headers: { ...(cookie ? { cookie } : {}), ...extra } });
const tokenOf = (mail) => /portal_login=([A-Za-z0-9_-]+)/.exec(mail.text)[1];
// request a link, open it, return the session cookie
async function signIn(h, sent, email = "client@example.com") {
  const before = sent.length;
  const r = await post(h, { action: "portal_link", email });
  assert.equal(r.statusCode, 200);
  assert.equal(sent.length, before + 1);
  const tok = tokenOf(sent[sent.length - 1]);
  const l = await hit(h, { method: "POST", query: { portal_login: tok, agent: "miguel-soza" } });
  assert.equal(l.statusCode, 303);
  // Redirect carries a linking-only token in the fragment (proxy-safe
  // activity attribution; not portal auth — see lib/idx-tracking.js).
  assert.match(l.headers.location, /^\/homes\/miguel-soza\/account#ca-lt=lt1\.miguel-soza\./);
  const c = l.headers["set-cookie"];
  return { tok, cookie: c.split(";")[0], setCookie: c };
}

test("off by default: page, link, login and actions all 404", async () => {
  assert.equal(portalEnabled({}), false);
  const redis = await seeded();
  const { h } = setup(redis, { IDX_PUBLIC_ENABLED: "1", IDX_ALERTS_ENABLED: "1" });
  assert.equal((await hit(h, { query: { view: "page", agent: "miguel-soza", listing: "account" } })).statusCode, 404);
  assert.equal((await post(h, { action: "portal_link", email: "a@example.com" })).statusCode, 404);
  assert.equal((await hit(h, { query: { portal_login: "x".repeat(43) } })).statusCode, 404);
  const page = await hit(h, { query: { view: "page", agent: "miguel-soza" } });
  assert.ok(page.body.includes(`"portal":false`));
  assert.equal(await redis.get("crm:people:all"), null);
});

test("magic link: generic answer, one use, 30-day sliding session, one email = one CRM person", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  const bad = await post(h, { action: "portal_link", email: "not-an-email" });
  assert.equal(bad.statusCode, 400);
  const { tok, cookie, setCookie } = await signIn(h, sent);
  assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /Secure/); assert.match(setCookie, /SameSite=Lax/);
  assert.equal(sent[0].to, "client@example.com");
  assert.ok(sent[0].html.includes("https://withsoza.com/api/idx?portal_login="));
  assert.ok(!sent[0].html.includes("Sample Office"), "login email carries no listing data");
  // the token is stored only as a hash, and is single use
  assert.ok(![...redis.kv.keys()].some((k) => k.includes(tok)));
  assert.equal((await hit(h, { method: "POST", query: { portal_login: tok } })).statusCode, 400);
  // GET never consumes (link scanners)
  const r2 = await post(h, { action: "portal_link", email: "Client@Example.com" });
  assert.equal(r2.statusCode, 200);
  const t2 = tokenOf(sent[1]);
  const g = await hit(h, { query: { portal_login: t2 } });
  assert.equal(g.statusCode, 200);
  assert.ok(g.body.includes("<form method=\"post\""));
  assert.ok(await redis.get(linkKey(t2)));
  assert.equal(redis.ttl.get(linkKey(t2)), LINK_TTL);
  // exactly one person for that email
  assert.equal((await redis.smembers("crm:people:all")).length, 1);
  // session TTL is 30 days and refreshed on use
  const sessKey = [...redis.kv.keys()].find((k) => k.startsWith("idx:ps:"));
  assert.equal(redis.ttl.get(sessKey), SESSION_TTL);
  redis.ttl.set(sessKey, 5);
  await post(h, { action: "portal_me" }, cookie);
  const expires = [];
  const orig = redis.expire.bind(redis); redis.expire = async (k, s) => { expires.push([k, s]); return orig(k, s); };
  await post(h, { action: "portal_me" }, cookie);
  assert.deepEqual(expires.find(([k]) => k === sessKey), [sessKey, SESSION_TTL]);
  assert.equal(sessionKey(tok).startsWith("idx:ps:"), true);
  // signed-out calls are refused; logout kills the session
  assert.equal((await post(h, { action: "portal_me" })).statusCode, 401);
  const out = await post(h, { action: "portal_logout" }, cookie);
  assert.equal(out.statusCode, 200);
  assert.equal((await post(h, { action: "portal_me" }, cookie)).statusCode, 401);
});

test("link requests: 3 per email per hour, no way to tell if an email is in the CRM", async () => {
  const redis = await seeded();
  await upsertPerson(redis, { account: "owner", input: { first: "Known", last: "Client", emails: ["known@example.com"] }, by: "owner", nowMs: NOW });
  const { h, sent } = setup(redis);
  const a = await post(h, { action: "portal_link", email: "known@example.com" });
  const b = await post(h, { action: "portal_link", email: "new-person@example.com" });
  assert.deepEqual(a.body, b.body);
  assert.equal((await redis.smembers("crm:people:all")).length, 2, "known person reused, new person created");
  for (let i = 0; i < 4; i++) await post(h, { action: "portal_link", email: "known@example.com" }, undefined, {});
  assert.equal(sent.filter((m) => m.to === "known@example.com").length, 3);
});

test("expired link: friendly page, no session", async () => {
  const redis = await seeded();
  const { h } = setup(redis);
  const r = await hit(h, { method: "POST", query: { portal_login: "A".repeat(43), agent: "miguel-soza" } });
  assert.equal(r.statusCode, 400);
  assert.ok(r.body.includes("expired") && r.body.includes("/homes/miguel-soza/account"));
  assert.equal(r.headers["set-cookie"], undefined);
});

test("favorites: only IDX-eligible homes; CRM timeline; alerts cron reads the same favorites", async () => {
  const redis = await seeded([rec("1"), rec("2", { MlgCanUse: ["VOW"] }), rec("3", { InternetEntireListingDisplayYN: false })]);
  const { h, sent } = setup(redis);
  const { cookie } = await signIn(h, sent);
  assert.equal((await post(h, { action: "portal_fav", listing: "MRD1", on: true }, cookie)).statusCode, 200);
  for (const id of ["MRD2", "MRD3", "NOPE123"]) assert.equal((await post(h, { action: "portal_fav", listing: id, on: true }, cookie)).statusCode, 404, id);
  const st = await post(h, { action: "portal_state", listing: "MRD1" }, cookie);
  assert.deepEqual(st.body.favs, ["MRD1"]);
  assert.equal((await post(h, { action: "portal_state" })).body.signedIn, false);
  const [pid] = await redis.smembers("crm:people:all");
  assert.deepEqual(await redis.smembers(favKey(pid)), ["MRD1"]);
  const acts = await getActivity(redis, pid);
  assert.ok(acts.some((a) => a.type === "portal" && /Saved a home: MLS #MRD1/.test(a.text)));
  const me = (await post(h, { action: "portal_me" }, cookie)).body.me;
  assert.equal(me.favorites.length, 1);
  assert.equal(me.favorites[0].card.office, "Sample Office Realty");
  const raw = JSON.stringify(me);
  for (const bad of ["Sample remarks", "987654", "111111", "VOW", "MRD2"]) assert.ok(!raw.includes(bad), bad);
  // remove
  await post(h, { action: "portal_fav", listing: "MRD1", on: false }, cookie);
  assert.equal((await post(h, { action: "portal_me" }, cookie)).body.me.favorites.length, 0);
});

test("a saved home that left IDX shows only 'No longer listed on our site' and can still be removed", async () => {
  const redis = await seeded([rec("1")]);
  const { h, sent } = setup(redis);
  const { cookie } = await signIn(h, sent);
  await post(h, { action: "portal_fav", listing: "MRD1", on: true }, cookie);
  await post(h, { action: "portal_note", listing: "MRD1", text: "Love the yard" }, cookie);
  clearDisplayCache();
  await applyRecords(redis, [rec("1", { StandardStatus: "Closed", ClosePrice: 410000 })], ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW - 60000 }));
  const me = (await post(h, { action: "portal_me" }, cookie)).body.me;
  assert.equal(me.favorites[0].gone, true);
  assert.equal(me.favorites[0].card, undefined);
  assert.equal(me.favorites[0].note.text, "Love the yard");
  assert.ok(!JSON.stringify(me).includes("410"));
  assert.equal((await post(h, { action: "portal_fav", listing: "MRD1", on: false }, cookie)).statusCode, 200);
  assert.equal((await post(h, { action: "portal_me" }, cookie)).body.me.favorites.length, 0);
});

test("notes: per home, trimmed, deletable, on the CRM timeline", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  const { cookie } = await signIn(h, sent);
  const r = await post(h, { action: "portal_note", listing: "MRD1", text: "  Needs a bigger kitchen  " }, cookie);
  assert.equal(r.body.note.text, "Needs a bigger kitchen");
  assert.equal((await post(h, { action: "portal_state", listing: "MRD1" }, cookie)).body.note, "Needs a bigger kitchen");
  assert.equal((await post(h, { action: "portal_note", listing: "MRD9", text: "x" }, cookie)).statusCode, 404);
  const [pid] = await redis.smembers("crm:people:all");
  assert.ok((await getActivity(redis, pid)).some((a) => /Note on MLS #MRD1: Needs a bigger kitchen/.test(a.text)));
  await post(h, { action: "portal_note", listing: "MRD1", text: "" }, cookie);
  assert.equal((await post(h, { action: "portal_state", listing: "MRD1" }, cookie)).body.note, "");
});

test("showing request reuses the IDX showing action: CRM task + timeline, consent untouched", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  const { cookie } = await signIn(h, sent);
  await post(h, { action: "portal_alerts", optIn: true }, cookie);
  const r = await post(h, { action: "portal_showing", listing: "MRD2", date: "2026-12-10", time: "morning", message: "After 10 please" }, cookie);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.showings[0].id, "MRD2");
  const [pid] = await redis.smembers("crm:people:all");
  const p = await getPersonUnchecked(redis, pid);
  const task = p.tasks.find((t) => t.type === "showing");
  assert.match(task.title, /Showing request: 2 Sample St, Exampleton \(MLS #MRD2\), morning/);
  assert.ok(!/no marketing consent/.test(task.title));
  assert.equal(task.due, "2026-12-10");
  assert.ok(!p.tags.includes("No contact consent"), "signed-in showing doesn't flip their consent");
  assert.ok(p.tags.includes("Showing request"));
  assert.equal(emailStatus(p).ok, true);
  assert.ok((await getActivity(redis, pid)).some((a) => a.type === "intake" && /Asked to see MLS #MRD2/.test(a.text) && /After 10 please/.test(a.text)));
  assert.equal((await post(h, { action: "portal_showing", listing: "MRD404", date: "2026-12-10" }, cookie)).statusCode, 404);
});

test("saved searches: create, edit, pause, delete; only your own; email only after opt-in", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  const a = await signIn(h, sent, "a@example.com");
  const b = await signIn(h, sent, "b@example.com");
  let me = (await post(h, { action: "portal_search_save", search: { name: "Starter homes", filters: { where: "exampleton", max: "350000", beds: "3" }, frequency: "weekly" } }, a.cookie)).body.me;
  assert.equal(me.searches.length, 1);
  const id = me.searches[0].id;
  assert.equal(me.searches[0].frequency, "weekly");
  assert.equal(me.searches[0].summary, "Exampleton · up to $350k · 3+ bd");
  me = (await post(h, { action: "portal_search_save", search: { id, frequency: "paused" } }, a.cookie)).body.me;
  assert.equal(me.searches[0].frequency, "paused");
  assert.equal(me.searches[0].filters.max, 350000, "pause keeps the filters");
  me = (await post(h, { action: "portal_search_save", search: { id, name: "Bigger", filters: { where: "60098", min: "200000" }, frequency: "daily" } }, a.cookie)).body.me;
  assert.equal(me.searches[0].name, "Bigger");
  assert.equal(me.searches[0].filters.where, "60098");
  assert.equal((await post(h, { action: "portal_search_save", search: { id, frequency: "daily" } }, b.cookie)).statusCode, 404);
  assert.equal((await post(h, { action: "portal_search_delete", searchId: id }, b.cookie)).statusCode, 404);
  // first portal sign-in opted them in (Miguel, 2026-12-08)
  assert.equal(me.alerts.ok, true);
  me = (await post(h, { action: "portal_alerts", optIn: false }, a.cookie)).body.me;
  assert.equal(me.alerts.status, "unsubscribed");
  me = (await post(h, { action: "portal_alerts", optIn: true }, a.cookie)).body.me;
  assert.equal(me.alerts.ok, true);
  me = (await post(h, { action: "portal_alerts", optIn: false }, a.cookie)).body.me;
  assert.equal(me.alerts.status, "unsubscribed");
  me = (await post(h, { action: "portal_search_delete", searchId: id }, a.cookie)).body.me;
  assert.equal(me.searches.length, 0);
  assert.equal(await redis.get(ssKey(id)), null);
});

test("alerts for a portal client go out after the first sign-in opted them in (cron end to end, dry run)", async () => {
  const redis = await seeded([rec("1")]);
  const { h, sent } = setup(redis);
  const { cookie } = await signIn(h, sent);
  await post(h, { action: "portal_search_save", search: { filters: { where: "exampleton" } } }, cookie);
  const mails = [];
  const sender = { mode: "dry_run", async send(m) { mails.push(m); return { ok: true, mode: "dry_run" }; } };
  const agents = { "miguel-soza": { ...IDX_AGENTS["miguel-soza"], postalAddress: "1 Example Rd" } };
  const run = (t) => runAlerts({ redis, env: { APP_SECRET: SECRET }, zips: ["60098"], nowMs: t, sender, agents });
  await run(NOW);
  clearDisplayCache();
  await applyRecords(redis, [rec("5")], ["60098"]);
  await redis.set("mls:state", JSON.stringify({ phase: "replicate", updatedAt: NOW }));
  await run(NOW + 60000);
  assert.equal(mails.length, 1, "first sign-in opted them in");
  assert.ok(mails[0].html.includes("signed in to your saved homes page"));
  assert.ok(mails[0].html.includes("Unsubscribe with one click"));

});

test("account page is no-store, has no personal data, and shows the required listing notices", async () => {
  const redis = await seeded();
  const { h } = setup(redis);
  const p = await hit(h, { query: { view: "page", agent: "miguel-soza", listing: "account" } });
  assert.equal(p.statusCode, 200);
  assert.equal(p.headers["cache-control"], "no-store");
  assert.ok(p.body.includes("noindex"));
  assert.ok(p.body.includes("Based on information submitted to the MLS GRID"));
  assert.ok(p.body.includes("Properties displayed may be listed or sold by various participants in the MLS."));
  assert.ok(!p.body.includes("client@example.com"));
  // listing pages offer "Save this home" and a note box
  const l = await hit(h, { query: { view: "page", agent: "miguel-soza" } });
  assert.ok(l.body.includes('"portal":true'));
  assert.ok(l.body.includes("Save this home") && l.body.includes("noteForm"));
});

test("cross-site POSTs are refused; rate limit is per signed-in person", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  const { cookie } = await signIn(h, sent);
  const evil = await post(h, { action: "portal_fav", listing: "MRD1", on: true }, cookie, { origin: "https://evil.example" });
  assert.equal(evil.statusCode, 403);
  const ok = await post(h, { action: "portal_state" }, cookie, { origin: "https://withsoza.com" });
  assert.equal(ok.statusCode, 200);
  const [pid] = await redis.smembers("crm:people:all");
  await redis.set(`idx:prl:${pid}:${Math.floor(NOW / 600000)}`, "120");
  assert.equal((await post(h, { action: "portal_me" }, cookie)).statusCode, 429);
});

test("CRM Homes panel: searches, favorites, notes, showing requests, last alert", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  const { cookie } = await signIn(h, sent);
  await post(h, { action: "portal_search_save", search: { filters: { where: "exampleton" } } }, cookie);
  await post(h, { action: "portal_fav", listing: "MRD1", on: true }, cookie);
  await post(h, { action: "portal_note", listing: "MRD1", text: "Nice porch" }, cookie);
  await post(h, { action: "portal_showing", listing: "MRD2", date: "2026-12-12" }, cookie);
  const [pid] = await redis.smembers("crm:people:all");
  const call = async (env, body) => { const res = mockRes(); await createCrmHandler(presentDeps({ redis, env, now: NOW }).deps)(mockReq({ token: tokenFor("owner"), body }), res); return res; };
  assert.equal((await call({}, { action: "idxAlerts", id: pid })).statusCode, 404);
  const r = await call({ IDX_PORTAL_ENABLED: "1" }, { action: "idxAlerts", id: pid });
  assert.equal(r.statusCode, 200);
  const a = r.body.alerts;
  assert.equal(a.searches.length, 1);
  assert.equal(a.homes.favorites[0].id, "MRD1");
  assert.equal(a.homes.favorites[0].note, "Nice porch");
  assert.equal(a.homes.showings[0].id, "MRD2");
  assert.equal(a.homes.portal, true);
  assert.ok("lastSentAt" in a);
  const boot = await call({ IDX_PORTAL_ENABLED: "1" }, { action: "bootstrap" });
  assert.equal(boot.body.idxAlerts, true);
  const html = fs.readFileSync(new URL("../public/crm.html", import.meta.url), "utf8");
  assert.ok(html.includes("hmFavs") && html.includes("a.homes"));
});

test("no AI, no MLS Grid call, no token use in the portal code", () => {
  for (const f of ["../lib/idx-portal.js", "../lib/idx-portal-page.js"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!/anthropic|openai|generate\(|embedding|MLSGRID_TOKEN|makeMlsClient/i.test(src), f);
  }
  assert.equal(parseCookie("a=1; idx_portal=abc; b=2"), "abc");
  assert.ok(crypto);
});

test("first portal sign-in opts the person into email alerts (source + time); exceptions: No contact consent, previously unsubscribed", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  await signIn(h, sent, "new@example.com");
  let [pid] = await redis.smembers("crm:people:all");
  let p = await getPersonUnchecked(redis, pid);
  assert.equal(p.idxAlerts.emailOptIn.source, "portal");
  assert.equal(p.idxAlerts.emailOptIn.at, NOW);
  assert.equal(p.idxAlerts.portalFirstSignInAt, NOW);
  assert.equal(emailStatus(p).ok, true);
  assert.ok((await getActivity(redis, pid)).some((a) => /First sign-in to the client portal\. Opted in/.test(a.text)));

  // a CRM contact tagged "No contact consent"
  const nc = await upsertPerson(redis, { account: "owner", input: { first: "No", last: "Contact", emails: ["nocontact@example.com"], tags: ["No contact consent"] }, by: "owner", nowMs: NOW - 1000 });
  await signIn(h, sent, "nocontact@example.com");
  p = await getPersonUnchecked(redis, nc.person.id);
  assert.ok(!(p.idxAlerts && p.idxAlerts.emailOptIn));
  assert.equal(emailStatus(p).ok, false);
  assert.ok(p.tags.includes("No contact consent"));

  // someone who unsubscribed earlier (one-click link), never opted in
  const un = await upsertPerson(redis, { account: "owner", input: { first: "Un", last: "Sub", emails: ["unsub@example.com"] }, by: "owner", nowMs: NOW - 1000 });
  await (await import("../lib/idx-alerts.js")).unsubscribePerson(redis, un.person.id, { nowMs: NOW - 500 });
  await signIn(h, sent, "unsub@example.com");
  p = await getPersonUnchecked(redis, un.person.id);
  assert.ok(!(p.idxAlerts && p.idxAlerts.emailOptIn));

  // later sign-ins don't change anything: opt out in the portal, sign in again -> stays off
  await portalOptOut(h, sent, "new@example.com");
});
async function portalOptOut(h, sent, email) {
  const { cookie } = await signIn(h, sent, email);
  const me = (await post(h, { action: "portal_alerts", optIn: false }, cookie)).body.me;
  assert.equal(me.alerts.status, "unsubscribed");
  const again = await signIn(h, sent, email);
  const me2 = (await post(h, { action: "portal_me" }, again.cookie)).body.me;
  assert.equal(me2.alerts.status, "unsubscribed", "a later sign-in doesn't re-opt them in");
}

test("portal sign-in email: postal address + one-click unsubscribe in the footer, one-click headers, no 'Reply STOP'", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  await post(h, { action: "portal_link", email: "client@example.com" });
  const m = sent[0];
  for (const body of [m.html, m.text]) {
    assert.ok(body.includes("121 E Commercial St, Suite B, Wood Dale, IL 60191"));
    assert.ok(body.includes("unsubscribe with one click") || body.includes("Unsubscribe from listing alert emails with one click"));
    assert.ok(!/reply stop/i.test(body));
  }
  assert.ok(m.html.includes("https://withsoza.com/api/idx?unsub="));
  assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
});

test("unsubscribe from the sign-in email's one-click link stops alerts", async () => {
  const redis = await seeded();
  const { h, sent } = setup(redis);
  await post(h, { action: "portal_link", email: "client@example.com" });
  const tok = /unsub=([A-Za-z0-9_.-]+)/.exec(sent[0].html)[1];
  const r = await hit(h, { method: "POST", query: { unsub: tok }, body: "List-Unsubscribe=One-Click" });
  assert.equal(r.statusCode, 200);
  const [pid] = await redis.smembers("crm:people:all");
  const p = await getPersonUnchecked(redis, pid);
  assert.ok(p.idxAlerts.unsubscribedAt);
});
