import { test } from "node:test";
import assert from "node:assert/strict";
import { computeTimeline, milestoneStatus, dealSummary, addBizDays, isHoliday, DISCLAIMER, DEFAULT_MILESTONES } from "../lib/c2c-deadlines.js";
import { normalizeDeal, DealError, createDeal, getDeal, listDeals } from "../lib/c2c-store.js";
import { buildIcs, icsEscape, foldLine } from "../lib/c2c-ics.js";
import { templateEmail, checkDraft, draftEmail, findDates } from "../lib/c2c-email.js";
import { parseReview, compareReview, reviewContract } from "../lib/c2c-review.js";
import { publicStatus } from "../lib/c2c-public.js";
import { c2cCapFrom, anthropicEmail, anthropicReview, C2C_EMAIL_MAX_TOKENS, C2C_REVIEW_MAX_TOKENS } from "../lib/c2c-http.js";
import { createC2cHandler, sampleDeals } from "../api/c2c.js";
import { presentDeps, tokenFor, addAgent, call, PresentRedis } from "./present-helpers.js";

const NOW = 1_796_400_000_000; // 2026-12-04 (America/Chicago)
const TODAY = "2026-12-04";
const DEAL = {
  side: "listing",
  property: { address: "SAMPLE – 412 Example Maple Ln", city: "Woodstock", zip: "60098" },
  seller: { name: "Sample Seller", phone: "815-555-0101", email: "seller@example.com" },
  buyer: { name: "Sample Buyer" },
  otherAgent: { name: "Coop Agent", phone: "(815) 555-0199", email: "coop@example.com" },
  price: 389000, earnest: 10000,
  contractDate: "2026-11-24", closingDate: "2027-01-08",
  notes: "PRIVATE: seller wants to close fast",
};
const deal = (o = {}) => ({ ...normalizeDeal({ ...DEAL, ...o }), id: "dealid123", agent: "u_a" });
const tlOf = (d) => computeTimeline({ contractDate: d.contractDate, closingDate: d.closingDate, overrides: d.milestones });
const by = (tl, k) => tl.find((m) => m.key === k);

// ---------- deadline math ----------
test("deadlines: business days skip weekends and Thanksgiving", () => {
  // Tue Nov 24 2026 + 5 business days: Wed 25, (Thu 26 holiday), Fri 27, Mon 30, Tue Dec 1, Wed Dec 2
  assert.equal(addBizDays("2026-11-24", 5), "2026-12-02");
  assert.ok(isHoliday("2026-11-26"));
  // Fri + 1 business day = Mon
  assert.equal(addBizDays("2026-12-04", 1), "2026-12-07");
  const tl = tlOf(deal());
  assert.equal(by(tl, "attorney").date, "2026-12-02");
  assert.equal(by(tl, "inspection").date, "2026-12-02");
  assert.equal(by(tl, "earnest").date, "2026-11-30");
  assert.equal(by(tl, "appraisal").date, "2026-12-15"); // 21 calendar days
  assert.equal(by(tl, "walkthrough").date, "2027-01-07");
  assert.equal(by(tl, "closing").date, "2027-01-08");
});

test("deadlines: mortgage commitment = earlier of 45 calendar days or 5 business days before closing (skips New Year)", () => {
  assert.equal(by(tlOf(deal()), "mortgage").date, "2026-12-31"); // Jan 1 2027 is a holiday
  assert.equal(by(tlOf(deal({ closingDate: "2027-03-01" })), "mortgage").date, "2027-01-08"); // 45 days is earlier
});

test("deadlines: defaults are editable (days, unit, manual date, N/A, done) and flagged", () => {
  const d = deal({ milestones: { attorney: { days: 7 }, appraisal: { days: 10, unit: "biz" }, inspection: { date: "2026-12-05" }, earnest: { na: true }, closing: { done: true } } });
  const tl = tlOf(d);
  assert.equal(by(tl, "attorney").date, "2026-12-04");
  assert.equal(by(tl, "attorney").source, "edited");
  assert.equal(by(tl, "appraisal").date, addBizDays("2026-11-24", 10));
  assert.equal(by(tl, "inspection").source, "manual");
  assert.ok(by(tl, "inspection").flags.includes("weekend")); // Sat Dec 5
  assert.equal(by(tl, "earnest"), undefined);
  assert.equal(by(tl, "closing").done, true);
  // sorted by date
  const dates = tl.map((m) => m.date);
  assert.deepEqual(dates, [...dates].sort());
});

test("deadlines: disclaimers exist in EN and ES and every default has both labels", () => {
  assert.match(DISCLAIMER.en, /contract.*govern/i);
  assert.match(DISCLAIMER.en, /not legal advice/i);
  assert.match(DISCLAIMER.es, /no es asesoría legal/i);
  for (const m of DEFAULT_MILESTONES) assert.ok(m.label.en && m.label.es);
});

test("deadlines: status badges overdue / due this week / on track / done", () => {
  assert.equal(milestoneStatus({ date: "2026-12-01" }, TODAY), "overdue");
  assert.equal(milestoneStatus({ date: "2026-12-04" }, TODAY), "due_week");
  assert.equal(milestoneStatus({ date: "2026-12-11" }, TODAY), "due_week");
  assert.equal(milestoneStatus({ date: "2026-12-12" }, TODAY), "on_track");
  assert.equal(milestoneStatus({ date: "2026-12-01", done: true }, TODAY), "done");
  const tl = tlOf(deal());
  assert.equal(dealSummary(tl, TODAY).badge, "overdue"); // earnest/attorney passed, not done
  const allPastDone = tlOf(deal({ milestones: { earnest: { done: true }, attorney: { done: true }, inspection: { done: true } } }));
  const s = dealSummary(allPastDone, TODAY);
  assert.equal(s.badge, "on_track");
  assert.equal(s.next.key, "appraisal");
  assert.equal(dealSummary(allPastDone, TODAY, [{ status: "todo", due: "2026-12-01" }]).badge, "overdue");
});

test("deals: validation", () => {
  assert.throws(() => normalizeDeal({ contractDate: "2026-11-24" }), DealError);
  assert.throws(() => normalizeDeal({ property: { address: "1 A St" } }), DealError);
  assert.throws(() => normalizeDeal({ property: { address: "1 A St" }, contractDate: "2026-11-24", closingDate: "2026-11-01" }), DealError);
  const d = normalizeDeal({ ...DEAL, price: "$389,000", documents: [{ name: "Contract", status: "received", url: "javascript:alert(1)" }, { name: "Survey", url: "https://drive.example.com/x" }] });
  assert.equal(d.price, 389000);
  assert.equal(d.documents[0].url, "");
  assert.equal(d.documents[1].url, "https://drive.example.com/x");
  assert.equal(d.documents[1].status, "missing");
});

// ---------- API: access control ----------
async function setup(opts = {}) {
  const ctx = presentDeps({ now: NOW, ...opts });
  ctx.deps.c2cCap = () => (opts.c2cCap ?? 20);
  ctx.deps.newId = undefined;
  ctx.calls.review = 0;
  ctx.deps.review = async (p) => { ctx.calls.review++; ctx.calls.lastReview = p; return opts.review ? opts.review(p) : JSON.stringify({ contractDate: "2026-11-24", closingDate: "2027-01-08", milestones: {}, quotes: [] }); };
  await addAgent(ctx.redis, "u_a");
  await addAgent(ctx.redis, "u_b");
  await addAgent(ctx.redis, "u_off", "disabled");
  const h = createC2cHandler(ctx.deps);
  const post = (account, body) => call(h, { token: tokenFor(account), body });
  return { ...ctx, h, post };
}

test("api: only the deal's agent and the owner can see a deal", async () => {
  const { post } = await setup();
  const c = await post("u_a", { action: "create", deal: DEAL });
  assert.equal(c.statusCode, 200);
  const id = c.body.deal.id;
  assert.equal(c.body.deal.agent, "u_a");
  assert.ok(c.body.deal.tasks.length > 5, "default listing checklist");
  assert.ok(c.body.deal.documents.length > 5);
  assert.equal((await post("u_a", { action: "get", id })).statusCode, 200);
  assert.equal((await post("owner", { action: "get", id })).statusCode, 200);
  const other = await post("u_b", { action: "get", id });
  assert.equal(other.statusCode, 404);
  assert.equal((await post("u_b", { action: "update", id, deal: { price: 1 } })).statusCode, 404);
  assert.equal((await post("u_b", { action: "delete", id })).statusCode, 404);
  assert.equal((await post("u_b", { action: "share", id })).statusCode, 404);
  assert.equal((await post("u_b", { action: "draft", id })).statusCode, 404);
  assert.equal((await post("u_b", { action: "review", id, text: "Acceptance Date: November 24, 2026." })).statusCode, 404);
  assert.equal((await post("u_b", { action: "ics", id })).statusCode, 404);
  assert.equal((await post("u_b", { action: "list" })).body.deals.length, 0);
  assert.equal((await post("owner", { action: "list" })).body.deals.length, 1);
  assert.equal((await post("guest", { action: "list" })).statusCode, 403);
  assert.equal((await post("u_off", { action: "list" })).statusCode, 403);
  assert.equal((await call(createC2cHandler(presentDeps().deps), { token: null, body: { action: "list" } })).statusCode, 401);
});

test("api: update, pipeline sorted by next deadline, delete", async () => {
  const { post } = await setup();
  const a = (await post("u_a", { action: "create", deal: { ...DEAL, contractDate: "2026-12-01", closingDate: "2027-02-01" } })).body.deal;
  const b = (await post("u_a", { action: "create", deal: { ...DEAL, property: { address: "2 B St" }, contractDate: "2026-11-02", closingDate: "2026-12-10" } })).body.deal;
  const u = await post("u_a", { action: "update", id: a.id, deal: { milestones: { earnest: { done: true } }, notes: "x" } });
  assert.equal(u.statusCode, 200);
  assert.equal(u.body.deal.price, 389000, "update merges");
  assert.equal(by(u.body.timeline, "earnest").done, true);
  const list = (await post("u_a", { action: "list" })).body.deals;
  assert.equal(list[0].deal.id, b.id, "earliest next deadline first");
  assert.ok(["overdue", "due_week", "on_track"].includes(list[0].summary.badge));
  assert.equal((await post("u_a", { action: "delete", id: b.id })).statusCode, 200);
  assert.equal((await post("u_a", { action: "list" })).body.deals.length, 1);
});

test("api: samples are clearly labeled", async () => {
  const { post } = await setup();
  const r = await post("u_a", { action: "samples" });
  assert.equal(r.body.deals.length, 3);
  for (const d of r.body.deals) { assert.equal(d.deal.sample, true); assert.match(d.deal.property.address, /^SAMPLE/); }
  const badges = r.body.deals.map((d) => d.summary.badge);
  assert.ok(badges.includes("overdue") || badges.includes("due_week"));
  for (const s of sampleDeals(TODAY)) assert.match(s.notes, /SAMPLE/);
  const again = await post("u_a", { action: "samples" });
  assert.equal(again.body.existing, true);
  assert.equal((await post("u_a", { action: "list" })).body.deals.length, 3, "no duplicate samples");
});

// ---------- client update link ----------
test("share link: read-only milestones, no private data, expiring, revocable, dies with the deal", async () => {
  const { post, h, redis } = await setup();
  const id = (await post("u_a", { action: "create", deal: { ...DEAL, milestones: { earnest: { done: true } } } })).body.deal.id;
  const s = await post("u_a", { action: "share", id, lang: "es", days: 14, branding: { brokerage: "Sample Brokerage", agentName: "Sample Agent", color: "#123456", logo: "javascript:x" } });
  assert.equal(s.statusCode, 200);
  assert.match(s.body.path, /^\/deal-status\.html\?t=/);
  const g = await call(h, { method: "GET", token: null, client: null, query: { t: s.body.token } });
  assert.equal(g.statusCode, 200);
  const st = g.body.status;
  assert.equal(st.lang, "es");
  assert.equal(st.branding.brokerage, "Sample Brokerage");
  assert.equal(st.branding.logo, "");
  assert.equal(st.progress.done, 1);
  const json = JSON.stringify(g.body);
  for (const secret of ["PRIVATE", "389", "10000", "seller@example.com", "815-555-0101", "Sample Seller", "Coop Agent"]) assert.ok(!json.includes(secret), `leaked ${secret}`);
  // listed on the deal
  assert.equal((await post("u_a", { action: "get", id })).body.shares.length, 1);
  // live: reflects later edits
  await post("u_a", { action: "update", id, deal: { milestones: { earnest: { done: true }, attorney: { done: true } } } });
  assert.equal((await call(h, { method: "GET", token: null, client: null, query: { t: s.body.token } })).body.status.progress.done, 2);
  // tampered / expired
  assert.equal((await call(h, { method: "GET", token: null, query: { t: s.body.token.slice(0, -2) + "xx" } })).statusCode, 404);
  const later = createC2cHandler({ ...(await setup()).deps, makeRedis: () => redis, now: () => NOW + 15 * 86400000 });
  assert.equal((await call(later, { method: "GET", token: null, query: { t: s.body.token } })).statusCode, 410);
  // other agent can't revoke; creator can
  assert.equal((await post("u_b", { action: "revoke", id, shareId: s.body.id })).statusCode, 404);
  assert.equal((await post("u_a", { action: "revoke", id, shareId: s.body.id })).statusCode, 200);
  assert.equal((await call(h, { method: "GET", token: null, query: { t: s.body.token } })).statusCode, 404);
  assert.equal((await post("u_a", { action: "get", id })).body.shares.length, 0);
  // deleting the deal kills other links
  const s2 = await post("u_a", { action: "share", id });
  await post("u_a", { action: "delete", id });
  assert.equal((await call(h, { method: "GET", token: null, query: { t: s2.body.token } })).statusCode, 404);
});

test("share link: publicStatus never includes notes, money, documents, or contacts", () => {
  const st = publicStatus(deal({ documents: [{ name: "Inspection report", url: "https://x.example.com/a" }] }), { today: TODAY });
  assert.deepEqual(Object.keys(st).sort(), ["branding", "closingDate", "disclaimer", "kind", "lang", "milestones", "progress", "property", "sample", "updatedAt", "v"].sort());
  assert.ok(!JSON.stringify(st).includes("Inspection report"));
  assert.ok(st.milestones.every((m) => m.status !== "overdue"), "clients see 'open', not 'overdue'");
});

// ---------- .ics ----------
test("ics: valid all-day events, escaping, CRLF, folding", async () => {
  const d = deal({ property: { address: "SAMPLE – 412 Example Maple Ln, Unit 2; Rear", city: "Woodstock" } });
  const ics = buildIcs([{ deal: d, timeline: tlOf(d) }], { nowMs: NOW });
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"));
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 7);
  assert.ok(ics.includes("DTSTART;VALUE=DATE:20261202\r\nDTEND;VALUE=DATE:20261203"));
  assert.ok(ics.includes("UID:dealid123-attorney@closeassist"));
  assert.ok(ics.includes("DTSTAMP:20261204T"));
  assert.ok(ics.includes("Unit 2\\; Rear"));
  assert.ok(!/[^\r]\n/.test(ics), "only CRLF line endings");
  for (const line of ics.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, line);
  assert.equal(icsEscape("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne");
  assert.equal(foldLine("x".repeat(80)), "x".repeat(75) + "\r\n " + "x".repeat(5));
  // via API: all deals you can see
  const { post } = await setup();
  await post("u_a", { action: "samples" });
  const r = await post("u_a", { action: "ics" });
  assert.equal((r.body.ics.match(/BEGIN:VEVENT/g) || []).length, 21);
  assert.ok(r.body.ics.includes("[SAMPLE]"));
});

// ---------- status email ----------
const AGENT = { name: "Sample Agent", brokerage: "Sample Brokerage", phone: "815-555-0123" };
test("email: template uses only deal facts and passes its own check (EN + ES, client + agent)", () => {
  const d = deal({ milestones: { earnest: { done: true } } });
  const tl = tlOf(d);
  for (const lang of ["en", "es"]) for (const audience of ["client", "agent"]) {
    const t = templateEmail(d, tl, { lang, audience, today: TODAY, agent: AGENT });
    assert.deepEqual(checkDraft(`${t.subject}\n${t.body}`, d, tl, AGENT), [], `${lang}/${audience}: ${t.body}`);
    assert.ok(!t.body.includes("PRIVATE"));
  }
  assert.match(templateEmail(d, tl, { lang: "es", today: TODAY }).body, /Cierre programado/);
});

test("email: date finder reads EN, ES, numeric, and ISO dates", () => {
  const f = findDates("Dec 2, 2026 · December 15th · 12/31 · 2027-01-08 · 7 de enero de 2027 · 3 dic.");
  assert.deepEqual(f.map((x) => x.md).sort(), ["01-07", "01-08", "12-02", "12-03", "12-15", "12-31"].sort());
});

test("email: AI draft that invents a date, status, phone, amount, or link is rejected → template", async () => {
  const d = deal({ milestones: { earnest: { done: true } } });
  const tl = tlOf(d);
  const bad = [
    "Inspection is set for December 9.",
    "Great news: the loan is approved!",
    "Call the lender at 312-555-0000.",
    "The appraisal came in at $395,000.",
    "Attorney review is complete.",
    "Closing is at 10:00 AM.",
    "See https://example.com",
    "Closing is guaranteed.",
    "Cierre el 9 de enero.",
    "¡El préstamo fue aprobado!",
  ];
  for (const text of bad) {
    const r = await draftEmail(d, tl, { lang: "en", today: TODAY, agent: AGENT, generate: async () => JSON.stringify({ subject: "Update", body: text }) });
    assert.equal(r.source, "template", text);
    assert.equal(r.reason, "ai_rejected", text);
    assert.ok(r.rejected.length, text);
  }
  const good = "Hi Sample, earnest money has been received. Attorney review ends Wed, Dec 2, 2026 and closing is scheduled for January 8, 2027. Call me at 815-555-0123.";
  const ok = await draftEmail(d, tl, { lang: "en", today: TODAY, agent: AGENT, generate: async () => `{"subject":"Status update","body":${JSON.stringify(good)}}` });
  assert.equal(ok.source, "ai");
  assert.equal(ok.body, good);
  assert.equal((await draftEmail(d, tl, { generate: async () => "not json" })).reason, "ai_bad_output");
  assert.equal((await draftEmail(d, tl, { generate: async () => { throw new Error("x"); } })).reason, "ai_error");
});

test("email: AI prompt carries no private notes or prices", async () => {
  let seen;
  await draftEmail(deal(), tlOf(deal()), { today: TODAY, generate: async (p) => { seen = p; return "{}"; } });
  const all = seen.system + seen.user;
  assert.ok(!all.includes("PRIVATE"));
  assert.ok(!all.includes("389000"));
});

// ---------- caps ----------
test("caps: C2C_DAILY_CAP default 20, numeric override, 0 allowed", () => {
  assert.equal(c2cCapFrom({}), 20);
  assert.equal(c2cCapFrom({ C2C_DAILY_CAP: "5" }), 5);
  assert.equal(c2cCapFrom({ C2C_DAILY_CAP: "0" }), 0);
  assert.equal(c2cCapFrom({ C2C_DAILY_CAP: "abc" }), 20);
});

test("caps: agent capped per day with template fallback; owner uncapped; no key = template, no AI call", async () => {
  const goodAi = async () => JSON.stringify({ subject: "Status", body: "Quick update: closing is scheduled for January 8, 2027." });
  const { post, calls } = await setup({ c2cCap: 2, generate: goodAi });
  const id = (await post("u_a", { action: "create", deal: DEAL })).body.deal.id;
  assert.equal((await post("u_a", { action: "draft", id })).body.source, "ai");
  assert.equal((await post("u_a", { action: "draft", id })).body.source, "ai");
  const third = await post("u_a", { action: "draft", id });
  assert.equal(third.body.source, "template");
  assert.equal(third.body.reason, "daily_cap");
  assert.equal(calls.generate, 2);
  for (let i = 0; i < 4; i++) assert.equal((await post("owner", { action: "draft", id })).body.source, "ai");
  assert.equal(calls.generate, 6);

  const noKey = await setup({ aiKey: false });
  const id2 = (await noKey.post("u_a", { action: "create", deal: DEAL })).body.deal.id;
  const r = await noKey.post("u_a", { action: "draft", id: id2, lang: "es", audience: "agent" });
  assert.equal(r.body.source, "template");
  assert.equal(r.body.reason, "ai_not_configured");
  assert.match(r.body.subject, /Actualización/);
  assert.equal(noKey.calls.generate, 0);
});

test("api: storage missing → clear 503; preview works without storage", async () => {
  const { post } = await setup({ storageOk: false });
  // owner skips the agent-status check, so we reach the storage check
  assert.equal((await post("owner", { action: "list" })).statusCode, 503);
  const p = await post("owner", { action: "preview", deal: { contractDate: "2026-11-24", closingDate: "2027-01-08", milestones: { attorney: { days: 3 } } } });
  assert.equal(p.statusCode, 200);
  assert.equal(by(p.body.timeline, "attorney").date, addBizDays("2026-11-24", 3));
});

test("store: listDeals for owner returns all, agents only theirs", async () => {
  const redis = new PresentRedis();
  await createDeal(redis, "u_a", DEAL);
  await createDeal(redis, "u_b", DEAL);
  assert.equal((await listDeals(redis, "owner")).length, 2);
  assert.equal((await listDeals(redis, "u_a")).length, 1);
  const [d] = await listDeals(redis, "u_b");
  await assert.rejects(getDeal(redis, d.id, "u_a"), DealError);
});

// ---------- contract / deadline review (Opus) ----------
test("review: extracts valid dates, drops invented ones, and only suggests diffs", () => {
  const parsed = parseReview(JSON.stringify({
    contractDate: "2026-11-24",
    closingDate: "not-a-date",
    milestones: { attorney: { date: "2026-12-05" }, inspection: { date: "bogus" }, mystery: { date: "2026-12-01" } },
    quotes: [{ key: "attorney", quote: "Attorney Review ends December 5, 2026" }, { key: "nope", quote: "ignore" }],
  }));
  assert.equal(parsed.contractDate, "2026-11-24");
  assert.equal(parsed.closingDate, null);
  assert.deepEqual(parsed.milestones, { attorney: { date: "2026-12-05" } });
  assert.deepEqual(parsed.quotes, [{ key: "attorney", quote: "Attorney Review ends December 5, 2026" }]);
  assert.equal(parseReview("not json"), null);

  const d = deal();
  const compared = compareReview(parsed, { deal: d, timeline: tlOf(d) });
  const byKey = Object.fromEntries(compared.comparisons.map((c) => [c.key, c]));
  assert.equal(byKey.contractDate.status, "match");
  assert.equal(byKey.attorney.status, "diff");
  assert.equal(byKey.attorney.current, "2026-12-02");
  assert.equal(compared.suggestions.attorney, undefined);
  assert.deepEqual(compared.suggestions.milestones.attorney, { date: "2026-12-05" });
  assert.ok(!compared.suggestions.contractDate);
});

test("review: prompt carries no private notes or prices", async () => {
  let seen;
  const d = deal();
  await reviewContract({ text: "Acceptance Date: November 24, 2026.", deal: d, timeline: tlOf(d), today: TODAY, generateReview: async (p) => { seen = p; return "{}"; } });
  const all = seen.system + seen.user;
  assert.ok(!all.includes("PRIVATE"));
  assert.ok(!all.includes("389000"));
  assert.ok(!all.includes("seller@example.com"));
  assert.match(seen.user, /November 24, 2026/);
});

test("review: AI errors and empty text fall back without inventing dates", async () => {
  const d = deal();
  const tl = tlOf(d);
  assert.equal((await reviewContract({ text: "   ", deal: d, timeline: tl })).reason, "no_text");
  assert.equal((await reviewContract({ text: "x", deal: d, timeline: tl })).reason, "ai_not_configured");
  assert.equal((await reviewContract({ text: "x", deal: d, timeline: tl, generateReview: async () => "not json" })).reason, "ai_bad_output");
  assert.equal((await reviewContract({ text: "x", deal: d, timeline: tl, generateReview: async () => { throw new Error("x"); } })).reason, "ai_error");
});

test("api: review compares extracted dates; no key and cap skip the call; owner uncapped", async () => {
  const { post, calls } = await setup({
    c2cCap: 1,
    review: async () => JSON.stringify({ contractDate: "2026-11-20", closingDate: "2027-01-08", milestones: { earnest: { date: "2026-11-30" } }, quotes: [] }),
  });
  const id = (await post("u_a", { action: "create", deal: DEAL })).body.deal.id;
  const r = await post("u_a", { action: "review", id, text: "This Contract was accepted on November 20, 2026. Closing shall be on January 8, 2027. Earnest money is due November 30, 2026." });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.source, "ai");
  const byKey = Object.fromEntries(r.body.comparisons.map((c) => [c.key, c]));
  assert.equal(byKey.contractDate.status, "diff");
  assert.equal(byKey.contractDate.suggested, "2026-11-20");
  assert.equal(byKey.closingDate.status, "match");
  assert.equal(byKey.earnest.status, "match");
  assert.equal(r.body.suggestions.contractDate, "2026-11-20");
  assert.ok(!r.body.suggestions.closingDate);
  assert.equal(calls.review, 1);
  assert.equal(calls.generate, 0);
  assert.match(JSON.stringify(calls.lastReview), /November 20, 2026/);
  assert.ok(!JSON.stringify(calls.lastReview).includes("PRIVATE"));

  const capped = await post("u_a", { action: "review", id, text: "Acceptance Date: November 24, 2026." });
  assert.equal(capped.body.ok, false);
  assert.equal(capped.body.reason, "daily_cap");
  assert.equal(calls.review, 1, "capped review does not call the model");

  assert.equal((await post("owner", { action: "review", id, text: "Acceptance Date: November 20, 2026." })).body.ok, true);
  assert.equal(calls.review, 2);

  const empty = await post("u_a", { action: "review", id, text: "  " });
  assert.equal(empty.statusCode, 400);
  assert.equal(empty.body.code, "no_text");

  const noKey = await setup({ aiKey: false });
  const id2 = (await noKey.post("u_a", { action: "create", deal: DEAL })).body.deal.id;
  const skipped = await noKey.post("u_a", { action: "review", id: id2, text: "Acceptance Date: November 24, 2026." });
  assert.equal(skipped.body.ok, false);
  assert.equal(skipped.body.reason, "ai_not_configured");
  assert.equal(noKey.calls.review, 0);
});

test("c2c-http: status emails use the text model; review uses Opus with a higher token cap", async () => {
  const calls = [];
  const createClient = () => ({
    messages: {
      create: async (body) => {
        calls.push(body);
        return { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "ok" }] };
      },
    },
  });
  const env = { ANTHROPIC_API_KEY: "test-key" };
  assert.equal(await anthropicEmail(env, { system: "s", user: "u" }, createClient), "ok");
  assert.equal(calls[0].model, "claude-sonnet-5-5");
  assert.equal(calls[0].max_tokens, C2C_EMAIL_MAX_TOKENS);
  assert.deepEqual(calls[0].thinking, { type: "between_tools" });

  assert.equal(await anthropicReview(env, { system: "s", user: "u" }, createClient), "ok");
  assert.equal(calls[1].model, "claude-opus-5-5");
  assert.equal(calls[1].max_tokens, C2C_REVIEW_MAX_TOKENS);
  assert.deepEqual(calls[1].thinking, { type: "adaptive" });
  assert.ok(C2C_REVIEW_MAX_TOKENS > C2C_EMAIL_MAX_TOKENS);

  // C2C_MODEL override must not change the email path
  const env2 = { ANTHROPIC_API_KEY: "test-key", C2C_MODEL: "claude-sonnet-5-5", MODEL: "claude-haiku-5-5" };
  await anthropicEmail(env2, { system: "s", user: "u" }, createClient);
  await anthropicReview(env2, { system: "s", user: "u" }, createClient);
  assert.equal(calls[2].model, "claude-haiku-5-5");
  assert.deepEqual(calls[2].thinking, { type: "disabled" });
  assert.equal(calls[3].model, "claude-sonnet-5-5");
  assert.deepEqual(calls[3].thinking, { type: "between_tools" });
});
