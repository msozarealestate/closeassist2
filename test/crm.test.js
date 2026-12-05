import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizePerson, matches, sortPeople, planTasks, DEFAULT_PLANS, csvToPeople, peopleToCsv, parseCsv, CrmError, normalizePlan } from "../lib/crm-core.js";
import { parseInbound, looksLikeSpam, RATE } from "../lib/crm-intake.js";
import { checkFollowUp, draftFollowUp, templateFollowUp } from "../lib/crm-ai.js";
import { crmCapFrom } from "../lib/crm-http.js";
import { fubCredFrom, makeFubClient } from "../lib/crm-fub.js";
import { createCrmHandler } from "../api/crm.js";
import fubAuth, { signState } from "../api/fub-auth.js";
import fubCallback from "../api/fub-callback.js";
import { presentDeps, tokenFor, addAgent, call, SECRET, mockReq, mockRes } from "./present-helpers.js";

const NOW = 1_796_400_000_000; // 2026-12-04 Chicago
const TODAY = "2026-12-04";
const DAY = 86400000;

async function setup(opts = {}) {
  const ctx = presentDeps({ now: NOW, ...opts });
  ctx.deps.crmCap = () => (opts.crmCap ?? 30);
  ctx.fubCalls = [];
  ctx.deps.fub = opts.fub || (() => ({ connected: false }));
  for (const [id, st] of [["u_a", "active"], ["u_b", "active"], ["u_off", "disabled"]]) { await addAgent(ctx.redis, id, st); await ctx.redis.lpush("accounts:all", id); }
  const h = createCrmHandler(ctx.deps);
  const post = (account, body, extra = {}) => call(h, { token: tokenFor(account), body, ...extra });
  const pub = (body, extra = {}) => call(h, { token: null, client: null, body, ...extra });
  return { ...ctx, h, post, pub };
}
const PERSON = { first: "Sample", last: "Buyer", emails: ["sample.buyer@example.com"], phones: ["(815) 555-0142"], source: "Zillow", tags: ["SAMPLE"] };

// ---------- core ----------
test("people: normalize, phones/emails cleaned, validation", () => {
  const p = normalizePerson({ name: "Ana María López", phones: ["+1 (815) 555-0101", "bad"], emails: ["ANA@Example.com", "nope"], priceMin: "300k", priceMax: "$425,000", areas: "Woodstock, Crystal Lake", tags: "SAMPLE; buyer" });
  assert.equal(p.first, "Ana"); assert.equal(p.last, "María López");
  assert.deepEqual(p.phones, ["8155550101"]); assert.deepEqual(p.emails, ["ana@example.com"]);
  assert.equal(p.priceMin, 300000); assert.equal(p.priceMax, 425000);
  assert.deepEqual(p.areas, ["Woodstock", "Crystal Lake"]); assert.deepEqual(p.tags, ["SAMPLE", "buyer"]);
  assert.equal(p.stage, "Lead");
  assert.throws(() => normalizePerson({}), CrmError);
  assert.throws(() => normalizePerson({ first: "A", priceMin: 5, priceMax: 1 }), CrmError);
});

test("smart lists: new, no contact in X days, stage, tag, source, search, overdue; sorting", () => {
  const mk = (o) => ({ ...normalizePerson({ first: "P", ...o }), id: o.id, owner: "u_a", createdAt: o.createdAt ?? NOW, lastContactAt: o.lastContactAt ?? null });
  const ppl = [
    mk({ id: "a", first: "Ann", createdAt: NOW - 2 * DAY, source: "Zillow", tags: ["hot"] }),
    mk({ id: "b", first: "Bob", createdAt: NOW - 40 * DAY, lastContactAt: NOW - 35 * DAY, stage: "Active", phones: ["8155550199"] }),
    mk({ id: "c", first: "Cy", createdAt: NOW - 3 * DAY, lastContactAt: NOW - DAY, source: "Open House – 1 Elm", tasks: [{ title: "Call", due: "2026-12-01" }] }),
    mk({ id: "d", first: "Dee", stage: "Trash" }),
  ];
  const ids = (f) => ppl.filter((p) => matches(p, f, { nowMs: NOW })).map((p) => p.id);
  assert.deepEqual(ids({ newDays: 7 }), ["a"]);
  assert.deepEqual(ids({ noContactDays: 30 }), ["a", "b"]); // never contacted counts as stale
  assert.deepEqual(ids({ stage: "Active" }), ["b"]);
  assert.deepEqual(ids({ tag: "HOT" }), ["a"]);
  assert.deepEqual(ids({ source: "Open House" }), ["c"]);
  assert.deepEqual(ids({ q: "0199" }), ["b"]);
  assert.deepEqual(ids({ q: "cy" }), ["c"]);
  assert.deepEqual(ids({ hasOverdue: true }), ["c"]);
  assert.deepEqual(ids({}), ["a", "b", "c"], "Trash hidden unless asked");
  assert.deepEqual(ids({ stage: "Trash" }), ["d"]);
  assert.deepEqual(sortPeople(ppl, "name").map((p) => p.id), ["a", "b", "c", "d"]);
  assert.equal(sortPeople(ppl, "recent")[0].id, "d");
  assert.equal(sortPeople(ppl, "nextTask")[0].id, "c");
});

test("action plans: tasks on day 0/1/3/7..., drafts filled in the person's language, nothing sent", () => {
  const plan = DEFAULT_PLANS.find((p) => p.id === "new-buyer");
  const t = planTasks(plan, normalizePerson({ first: "Lucía", lang: "es" }), { start: TODAY, agentName: "Sample Agent" });
  assert.deepEqual(t.map((x) => x.due), ["2026-12-04", "2026-12-04", "2026-12-05", "2026-12-07", "2026-12-11", "2026-12-18"]);
  assert.deepEqual(t.map((x) => x.type), ["call", "text", "email", "call", "text", "email"]);
  assert.match(t[1].draft, /^Hola Lucía, soy Sample Agent/);
  assert.ok(t.every((x) => !x.done && x.planId === "new-buyer"));
  const custom = normalizePlan({ name: "Mine", steps: [{ day: 7, type: "call", title: "Later" }, { day: 0, type: "text", title: "Now", template: "Hi {first}" }] });
  assert.deepEqual(custom.steps.map((s) => s.day), [0, 7]);
  assert.throws(() => normalizePlan({ steps: [] }), CrmError);
});

test("csv: import maps common headers, skips empty rows, export escapes and blocks formula injection", () => {
  const csv = 'First Name,Last Name,Email,Phone,Stage,Source,Tags,Notes\r\n"Sam","O\'Neil",sam@example.com,815-555-0111,Hot,Zillow,"SAMPLE, buyer","Likes ""big"" yards"\nx,,,,,,,\n,,,,,,,\nNo,Contact,,,,,,\n';
  const { people, skipped } = csvToPeople(csv);
  assert.equal(people.length, 3); // "x" and "No Contact" have names, so they count
  assert.equal(people[0].stage, "Active");
  assert.deepEqual(people[0].tags, ["SAMPLE", "buyer"]);
  assert.equal(people[0].background, 'Likes "big" yards');
  assert.equal(skipped.length, 0);
  const out = peopleToCsv([{ ...people[0], first: "=HYPERLINK(1)", owner: "u_a" }], { agentNames: { u_a: "Agent A" } });
  assert.ok(out.includes("'=HYPERLINK(1)"));
  assert.ok(out.includes('"Likes ""big"" yards"'));
  const back = parseCsv(out);
  assert.equal(back[1][13], "Agent A");
});

// ---------- access control + routing ----------
test("access: agent sees only their people; owner sees all and assigns; agents can't assign", async () => {
  const { post } = await setup();
  const a = (await post("u_a", { action: "create", person: PERSON })).body.person;
  const b = (await post("u_b", { action: "create", person: { first: "Other", emails: ["other@example.com"] } })).body.person;
  assert.equal(a.owner, "u_a");
  assert.equal((await post("u_a", { action: "get", id: a.id })).statusCode, 200);
  for (const act of ["get", "update", "delete", "log", "task", "applyPlan", "draft"]) assert.equal((await post("u_b", { action: act, id: a.id, person: { stage: "Active" }, type: "call", task: { title: "x" }, planId: "new-buyer" })).statusCode, 404, act);
  assert.deepEqual((await post("u_a", { action: "list" })).body.people.map((p) => p.id), [a.id]);
  assert.equal((await post("owner", { action: "list" })).body.people.length, 2);
  assert.equal((await post("u_a", { action: "assign", id: a.id, to: "u_b" })).statusCode, 403);
  assert.equal((await post("owner", { action: "assign", id: a.id, to: "u_off" })).statusCode, 400, "disabled agent can't receive leads");
  assert.equal((await post("owner", { action: "assign", ids: [a.id], to: "u_b" })).statusCode, 200);
  assert.equal((await post("u_a", { action: "get", id: a.id })).statusCode, 404);
  assert.equal((await post("u_b", { action: "list" })).body.people.length, 2);
  const act = (await post("u_b", { action: "get", id: a.id })).body.activity;
  assert.ok(act.some((x) => x.type === "assign"));
  assert.equal((await post("guest", { action: "list" })).statusCode, 403);
  assert.equal((await post("u_off", { action: "list" })).statusCode, 403);
  const boot = await post("owner", { action: "bootstrap" });
  assert.deepEqual(boot.body.agents.map((x) => x.id).sort(), ["owner", "u_a", "u_b"]);
  assert.equal(boot.body.settings.hookHash, undefined);
  void b;
});

test("dedupe: same email or phone merges; another agent's person isn't leaked or merged by hand", async () => {
  const { post } = await setup();
  const a = (await post("u_a", { action: "create", person: PERSON })).body.person;
  const again = await post("u_a", { action: "create", person: { first: "S", phones: ["815.555.0142"], emails: ["new@example.com"], tags: ["buyer"] } });
  assert.equal(again.body.merged, true);
  assert.equal(again.body.person.id, a.id);
  assert.deepEqual(again.body.person.emails.sort(), ["new@example.com", "sample.buyer@example.com"]);
  assert.equal(again.body.person.first, "Sample", "existing name kept");
  const other = await post("u_b", { action: "create", person: { first: "X", emails: ["SAMPLE.BUYER@example.com"] } });
  assert.equal(other.statusCode, 409);
  assert.ok(!JSON.stringify(other.body).includes("Sample"));
  const c = (await post("u_a", { action: "create", person: { first: "C", emails: ["c@example.com"] } })).body.person;
  assert.equal((await post("u_a", { action: "update", id: c.id, person: { emails: ["new@example.com"] } })).statusCode, 409);
  assert.equal((await post("u_a", { action: "list" })).body.people.length, 2);
});

test("delete removes the person, timeline, and dedupe index", async () => {
  const { post, redis } = await setup();
  const a = (await post("u_a", { action: "create", person: PERSON })).body.person;
  await post("u_a", { action: "log", id: a.id, type: "call", text: "Left voicemail" });
  assert.equal((await post("u_a", { action: "delete", id: a.id })).statusCode, 200);
  assert.equal(await redis.get(`crm:p:${a.id}`), null);
  assert.equal((await redis.lrange(`crm:act:${a.id}`, 0, 10)).length, 0);
  assert.equal(await redis.get("crm:dx:e:sample.buyer@example.com"), null);
  assert.equal(await redis.get("crm:dx:p:8155550142"), null);
  assert.equal((await post("owner", { action: "list" })).body.all, 0);
});

test("log, tasks, today view, plans via API", async () => {
  const { post } = await setup();
  const a = (await post("u_a", { action: "create", person: PERSON })).body.person;
  const t = await post("u_a", { action: "task", id: a.id, task: { title: "Call back", type: "call", due: "2026-12-02" } });
  const taskId = t.body.person.tasks[0].id;
  await post("u_a", { action: "applyPlan", id: a.id, planId: "new-buyer", agentName: "Sample Agent" });
  const today = (await post("u_a", { action: "today" })).body;
  assert.equal(today.tasks[0].task.id, taskId);
  assert.equal(today.tasks[0].overdue, true);
  assert.equal(today.counts.call, 2); assert.equal(today.counts.text, 1);
  const l = await post("u_a", { action: "log", id: a.id, type: "call", outcome: "talked", text: "Wants 3 beds", taskId });
  assert.equal(l.body.person.lastContactAt, NOW);
  assert.equal(l.body.person.tasks.find((x) => x.id === taskId).done, true);
  const g = (await post("u_a", { action: "get", id: a.id })).body;
  const types = g.activity.map((x) => x.type);
  for (const k of ["created", "task", "plan", "call"]) assert.ok(types.includes(k), k);
  assert.equal((await post("owner", { action: "today" })).body.tasks.length, 0, "owner's own queue");
  assert.ok((await post("owner", { action: "today", all: true })).body.tasks.length > 0);
  const lst = await post("u_a", { action: "list", listId: "due" });
  assert.equal(lst.body.total, 1);
  assert.ok(lst.body.listCounts.new >= 0);
});

test("settings: custom stages per account, saved smart lists, FUB sync is off by default", async () => {
  const { post } = await setup();
  let s = (await post("u_a", { action: "bootstrap" })).body;
  assert.equal(s.settings.fubSync, false);
  assert.deepEqual(s.settings.stages.slice(0, 2), ["Lead", "Active"]);
  await post("u_a", { action: "settings", settings: { stages: ["New", "Hot", "Closed"], lists: [{ name: "Hot Zillow", filter: { source: "Zillow", stage: "Hot" } }] } });
  s = (await post("u_a", { action: "bootstrap" })).body;
  assert.deepEqual(s.settings.stages, ["New", "Hot", "Closed"]);
  const p = (await post("u_a", { action: "create", person: { ...PERSON, stage: "Hot" } })).body.person;
  assert.equal(p.stage, "Hot");
  const list = await post("u_a", { action: "list", listId: s.settings.lists[0].id });
  assert.equal(list.body.total, 1);
  assert.equal((await post("u_a", { action: "settings", settings: { stages: ["Only"] } })).statusCode, 400);
  assert.deepEqual((await post("u_b", { action: "bootstrap" })).body.settings.stages[0], "Lead", "per account");
});

// ---------- intake ----------
async function makeForm(post, account = "u_a") {
  const r = await post(account, { action: "ohCreate", address: "SAMPLE – 412 Example Maple Ln", city: "Woodstock", date: TODAY, sample: true, branding: { brokerage: "Sample Brokerage", logo: "javascript:alert(1)" } });
  assert.equal(r.statusCode, 200);
  return r.body;
}
const visitor = (o = {}) => ({ action: "signin", name: "Sample Visitor", email: "visitor@example.com", phone: "815-555-0177", consent: true, timeframe: "3-6", hasAgent: "no", startedAt: NOW - 30000, website: "", ...o });

test("open house: sign-in creates the person for the form's agent with source + follow-up tasks", async () => {
  const { post, pub, h } = await setup();
  const f = await makeForm(post);
  assert.match(f.path, /^\/open-house\.html\?t=/);
  const g = await call(h, { method: "GET", token: null, client: null, query: { oh: f.token } });
  assert.equal(g.body.form.address, "SAMPLE – 412 Example Maple Ln");
  assert.equal(g.body.form.branding.logo, "");
  assert.ok(g.body.consent.es);
  const r = await pub({ ...visitor(), t: f.token });
  assert.equal(r.statusCode, 200);
  const list = (await post("u_a", { action: "list" })).body.people;
  assert.equal(list.length, 1);
  assert.equal(list[0].source, "Open House – SAMPLE – 412 Example Maple Ln");
  const p = (await post("u_a", { action: "get", id: list[0].id })).body;
  assert.ok(p.person.consent && p.person.consent.text);
  assert.ok(p.person.tasks.length >= 1);
  assert.equal(p.person.tasks[0].planId, "open-house");
  assert.ok(p.activity.some((a) => a.type === "intake" && /Timeframe: 3-6/.test(a.text)));
  assert.equal((await post("u_b", { action: "list" })).body.people.length, 0);
  // same visitor again → merged, not duplicated
  await pub({ ...visitor({ phone: "" }), t: f.token, startedAt: NOW - 9000 });
  assert.equal((await post("u_a", { action: "list" })).body.people.length, 1);
});

test("open house: no consent → saved and tagged, but no follow-up tasks", async () => {
  const { post, pub } = await setup();
  const f = await makeForm(post);
  await pub({ ...visitor({ consent: false }), t: f.token });
  const p = (await post("u_a", { action: "list" })).body.people[0];
  assert.ok(p.tags.includes("No contact consent"));
  const full = (await post("u_a", { action: "get", id: p.id })).body;
  assert.equal(full.person.tasks.length, 0);
  assert.ok((await post("u_a", { action: "today" })).body.tasks.length === 0);
});

test("open house: honeypot and too-fast submissions are dropped silently; rate limit per IP", async () => {
  const { post, pub } = await setup();
  const f = await makeForm(post);
  assert.equal((await pub({ ...visitor({ website: "http://spam.example" }), t: f.token })).statusCode, 200);
  assert.equal((await pub({ ...visitor({ startedAt: NOW - 500, email: "fast@example.com" }), t: f.token })).statusCode, 200);
  assert.equal((await post("u_a", { action: "list" })).body.people.length, 0);
  assert.equal(looksLikeSpam({ website: "" , startedAt: NOW - 10000 }, NOW), null);
  let last;
  for (let i = 0; i < RATE.ipPer10Min + 1; i++) last = await pub({ ...visitor({ email: `v${i}@example.com`, phone: "" }), t: f.token });
  assert.equal(last.statusCode, 429);
  assert.equal((await post("u_a", { action: "list" })).body.people.length, RATE.ipPer10Min);
  // revoked form stops accepting
  assert.equal((await post("u_a", { action: "ohRevoke", formId: f.id })).statusCode, 200);
  assert.equal((await pub({ ...visitor({ email: "late@example.com" }), t: f.token }, { })).statusCode, 429); // still rate limited on this IP
});

test("open house: invalid/expired token rejected; missing name/contact rejected", async () => {
  const { post, pub, deps, redis } = await setup();
  const f = await makeForm(post);
  assert.equal((await pub({ ...visitor(), t: f.token.slice(0, -3) + "abc" })).statusCode, 404);
  const later = createCrmHandler({ ...deps, makeRedis: () => redis, now: () => NOW + 30 * DAY });
  assert.equal((await call(later, { token: null, client: null, body: { ...visitor(), t: f.token } })).statusCode, 410);
  assert.equal((await pub({ ...visitor({ name: "" }), t: f.token })).statusCode, 400);
  assert.equal((await pub({ ...visitor({ email: "", phone: "" }), t: f.token })).statusCode, 400);
});

test("website lead form → owner's CRM by default (for routing), with honeypot", async () => {
  const { post, pub } = await setup();
  const r = await pub({ action: "lead", name: "Sample Seller", email: "seller@example.com", propertyAddress: "1 Example St", consent: true, startedAt: NOW - 20000 });
  assert.equal(r.statusCode, 200);
  const all = (await post("owner", { action: "list" })).body.people;
  assert.equal(all.length, 1);
  assert.equal(all[0].owner, "owner");
  assert.equal(all[0].source, "Website – home value page");
  assert.equal(all[0].dueToday, 1);
  await pub({ action: "lead", name: "Bot", email: "bot@example.com", website: "x" });
  assert.equal((await post("owner", { action: "list" })).body.people.length, 1);
});

test("inbound webhook stub: per-account secret, JSON and email-text parsing, unknown key rejected", async () => {
  const { post, pub, redis } = await setup();
  const k = (await post("u_a", { action: "hook" })).body;
  assert.match(k.secret, /^cah_/);
  const stored = JSON.stringify([...redis.kv.entries()]);
  assert.ok(!stored.includes(k.secret), "only a hash is stored");
  const r1 = await pub({ firstName: "Zed", lastName: "Sample", email: "zed@example.com", message: "Interested in 412 Example" }, { query: { hook: k.secret, provider: "zillow" } });
  assert.equal(r1.statusCode, 200);
  const r2 = await pub({ subject: "New Realtor.com lead", text: "Name: Rae Sample\nEmail: rae@example.com\nPhone: (815) 555-0190\nProperty: 9 Example Ct\nMessage: Is it available?" }, { query: { hook: k.secret } });
  assert.equal(r2.body.created, true);
  const ppl = (await post("u_a", { action: "list" })).body.people;
  assert.deepEqual(ppl.map((p) => p.source).sort(), ["Realtor.com", "Zillow"]);
  assert.equal((await pub({ email: "x@example.com" }, { query: { hook: "cah_wrongwrongwrongwrongwrong" } })).statusCode, 401);
  const old = k.secret; await post("u_a", { action: "hook" });
  assert.equal((await pub({ email: "y@example.com" }, { query: { hook: old } })).statusCode, 401, "rotated key stops working");
  const pi = parseInbound({ text: "Lead from Zillow\nName: A B\nPhone: 815 555 0100" });
  assert.equal(pi.source, "Zillow");
  assert.throws(() => parseInbound({ text: "hello" }), CrmError);
});

// ---------- csv via API ----------
test("csv import/export via API with dedupe and conflicts", async () => {
  const { post } = await setup();
  await post("u_b", { action: "create", person: { first: "Taken", emails: ["taken@example.com"] } });
  const csv = "Name,Email,Phone,Stage,Tags\nSample One,one@example.com,8155550001,Lead,SAMPLE\nSample One Again,ONE@example.com,,Lead,\nTaken Person,taken@example.com,,,\n";
  const r = await post("u_a", { action: "import", csv });
  assert.deepEqual({ created: r.body.created, merged: r.body.merged, conflicts: r.body.conflicts }, { created: 1, merged: 1, conflicts: 1 });
  const ex = await post("u_a", { action: "export" });
  const rows = parseCsv(ex.body.csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][2], "one@example.com");
  assert.equal((await post("owner", { action: "export" })).body.count, 2);
});

test("device import moves on-device CRM contacts with notes and tasks", async () => {
  const { post } = await setup();
  const r = await post("u_a", { action: "deviceImport", contacts: [{ firstName: "Old", lastName: "Contact", phone: "815-555-0123", email: "", stage: "Qualified", source: "Sphere", tags: ["SAMPLE"], notes: [{ ts: "2026-11-01T12:00:00Z", text: "Met at school event" }], tasks: [{ title: "Send CMA", due: "2026-12-10", done: false }] }] });
  assert.equal(r.body.created, 1);
  const p = (await post("u_a", { action: "list" })).body.people[0];
  assert.equal(p.stage, "Active");
  const g = (await post("u_a", { action: "get", id: p.id })).body;
  assert.equal(g.person.tasks[0].title, "Send CMA");
  assert.ok(g.activity.some((a) => a.type === "note" && /school event/.test(a.text)));
});

// ---------- FUB sync (mocked) ----------
test("FUB sync: off by default; on + connected pushes CRM leads and pulls FUB leads (deduped)", async () => {
  const pushed = [];
  const client = {
    pushPerson: async (p) => { pushed.push(p.emails[0] || p.phones[0]); return { ok: true, data: { id: 1000 + pushed.length } }; },
    recentPeople: async () => ({ ok: true, data: { people: [
      { id: 77, firstName: "Flex", lastName: "Lead", emails: [{ value: "flex@example.com" }], phones: [], source: "Zillow Flex", tags: ["Zillow"] },
      { id: 78, firstName: "Sample", lastName: "Buyer", emails: [{ value: "sample.buyer@example.com" }], phones: [] },
    ] } }),
  };
  const { post } = await setup({ fub: (req, res, account) => (account === "u_a" ? { connected: true, client } : { connected: false }) });
  await post("u_a", { action: "create", person: PERSON });
  assert.equal((await post("u_a", { action: "fubSync" })).body.reason, "sync_off");
  assert.equal(pushed.length, 0);
  await post("u_a", { action: "settings", settings: { fubSync: true } });
  const r = (await post("u_a", { action: "fubSync" })).body;
  assert.deepEqual({ pushed: r.pushed, pulled: r.pulled, merged: r.merged }, { pushed: 1, pulled: 1, merged: 1 });
  const ppl = (await post("u_a", { action: "list" })).body.people;
  assert.equal(ppl.length, 2);
  assert.ok(ppl.some((p) => p.source === "FUB – Zillow Flex"));
  assert.equal((await post("u_a", { action: "fubSync" })).body.pushed, 0, "already-synced people aren't re-pushed");
  await post("u_b", { action: "settings", settings: { fubSync: true } });
  assert.equal((await post("u_b", { action: "fubSync" })).body.reason, "not_connected");
  assert.equal((await post("u_a", { action: "bootstrap" })).body.fub.connected, true);
});

test("FUB credentials are bound to the CloseAssist account in the cookie; client uses Bearer", async () => {
  const req = { headers: { cookie: "ca_fub_at=AT1; ca_fub_rt=RT1; ca_fub_acct=u_a" } };
  assert.equal(fubCredFrom(req, "u_b").connected, false);
  const cred = fubCredFrom(req, "u_a");
  assert.equal(cred.connected, true);
  const seen = [];
  const fetchImpl = async (url, opts) => { seen.push({ url, auth: opts.headers.Authorization }); return { ok: true, status: 200, text: async () => JSON.stringify({ id: 5 }) }; };
  const r = await makeFubClient(cred, { env: {}, fetchImpl }).pushPerson(normalizePerson(PERSON));
  assert.equal(r.data.id, 5);
  assert.equal(seen[0].url, "https://api.followupboss.com/v1/people");
  assert.equal(seen[0].auth, "Bearer AT1");
});

// ---------- AI ----------
test("AI follow-up: invented facts rejected → template; caps; owner uncapped; no key = template", async () => {
  const p = normalizePerson({ first: "Sample", areas: ["Woodstock"], priceMax: 400000, source: "Open House – 412 Example Maple Ln" });
  for (const bad of ["Just listed: a great home for $389,000!", "Open house this Saturday at 2pm", "Call me at 312-555-0000", "See https://x.example", "Rates are dropping fast!", "Perfect for families like yours"]) {
    const r = await draftFollowUp(p, { generate: async () => JSON.stringify({ body: bad }) });
    assert.equal(r.source, "template", bad); assert.equal(r.reason, "ai_rejected", bad);
  }
  const ok = await draftFollowUp(p, { agent: { name: "Sample Agent" }, generate: async () => JSON.stringify({ body: "Hi Sample, thanks for visiting 412 Example Maple Ln. Still looking in Woodstock under $400,000?" }) });
  assert.equal(ok.source, "ai");
  assert.deepEqual(checkFollowUp(templateFollowUp(p, { channel: "email", agent: { name: "A", phone: "815-555-0123" } }).body, p, { phone: "815-555-0123" }), []);
  assert.equal(crmCapFrom({}), 30); assert.equal(crmCapFrom({ CRM_AI_DAILY_CAP: "2" }), 2); assert.equal(crmCapFrom({ CRM_AI_DAILY_CAP: "0" }), 0);

  const { post, calls } = await setup({ crmCap: 2, generate: async () => JSON.stringify({ body: "Hi Sample, what's a good time to talk?" }) });
  const a = (await post("u_a", { action: "create", person: PERSON })).body.person;
  assert.equal((await post("u_a", { action: "draft", id: a.id })).body.source, "ai");
  assert.equal((await post("u_a", { action: "draft", id: a.id })).body.source, "ai");
  const third = (await post("u_a", { action: "draft", id: a.id })).body;
  assert.equal(third.reason, "daily_cap"); assert.equal(third.source, "template");
  for (let i = 0; i < 3; i++) assert.equal((await post("owner", { action: "draft", id: a.id })).body.source, "ai");
  assert.equal(calls.generate, 5);
  const nk = await setup({ aiKey: false });
  const b = (await nk.post("u_a", { action: "create", person: PERSON })).body.person;
  const r = (await nk.post("u_a", { action: "draft", id: b.id, channel: "email" })).body;
  assert.equal(r.reason, "ai_not_configured"); assert.ok(r.subject);
  assert.equal(nk.calls.generate, 0);
});

// ---------- review follow-ups (Vercel review on PR #5) ----------
test("create: form-style string emails and phones do not 500 and still dedupe", async () => {
  const { post } = await setup();
  const r = await post("u_a", { action: "create", person: { first: "Form", emails: "form.lead@example.com", phones: "(815) 555-0190" } });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.created, true);
  assert.deepEqual(r.body.person.emails, ["form.lead@example.com"]);
  assert.deepEqual(r.body.person.phones, ["8155550190"]);
  const again = await post("u_a", { action: "create", person: { first: "Form", emails: "form.lead@example.com, other@example.com", phones: "815-555-0190" } });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.merged, true);
  assert.equal(again.body.person.id, r.body.person.id);
  assert.ok(again.body.person.emails.includes("other@example.com"));
});

test("FUB OAuth binds ca_fub_acct to the agent account, not owner", async () => {
  const state = signState(SECRET, "u_a");
  const payload = JSON.parse(Buffer.from(state.split(".")[0], "base64url").toString("utf8"));
  assert.equal(payload.acct, "u_a");
  assert.equal(JSON.parse(Buffer.from(signState(SECRET, "owner").split(".")[0], "base64url").toString("utf8")).acct, "owner");
  assert.equal(JSON.parse(Buffer.from(signState(SECRET, "guest").split(".")[0], "base64url").toString("utf8")).acct, "guest");

  const prev = { APP_SECRET: process.env.APP_SECRET, FUB_OAUTH_CLIENT_ID: process.env.FUB_OAUTH_CLIENT_ID, FUB_OAUTH_CLIENT_SECRET: process.env.FUB_OAUTH_CLIENT_SECRET };
  const prevFetch = globalThis.fetch;
  process.env.APP_SECRET = SECRET;
  process.env.FUB_OAUTH_CLIENT_ID = "cid-test";
  process.env.FUB_OAUTH_CLIENT_SECRET = "csecret-test";
  try {
    const auth = mockRes();
    await fubAuth(mockReq({ token: tokenFor("u_a"), body: {} }), auth);
    assert.equal(auth.statusCode, 200);
    const url = new URL(auth.body.url);
    const st = url.searchParams.get("state");
    assert.equal(JSON.parse(Buffer.from(st.split(".")[0], "base64url").toString("utf8")).acct, "u_a");

    globalThis.fetch = async () => ({ ok: true, json: async () => ({ access_token: "AT-agent", refresh_token: "RT-agent", expires_in: 3600 }) });
    const cb = mockRes();
    await fubCallback({ method: "GET", headers: { host: "closeassist.app" }, query: { response: "approved", code: "one-time", state: st } }, cb);
    assert.equal(cb.statusCode, 302);
    const set = [].concat(cb.headers["set-cookie"] || []);
    const header = set.map((c) => c.split(";")[0]).join("; ");
    assert.match(header, /ca_fub_acct=u_a/);
    assert.ok(!header.split("; ").includes("ca_fub_acct=owner"), header);
    assert.equal(fubCredFrom({ headers: { cookie: header } }, "u_a").connected, true);
    assert.equal(fubCredFrom({ headers: { cookie: header } }, "owner").connected, false);
    assert.equal(fubCredFrom({ headers: { cookie: header } }, "u_b").connected, false);
  } finally {
    globalThis.fetch = prevFetch;
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("dedupe: agent can't take over another agent's contact by merging emails", async () => {
  const { post, redis } = await setup();
  const a = (await post("u_a", { action: "create", person: PERSON })).body.person;
  const b = (await post("u_b", { action: "create", person: { first: "Bee", emails: ["bee@example.com"] } })).body.person;
  const steal = await post("u_b", { action: "create", person: { first: "Bee", emails: ["bee@example.com", "sample.buyer@example.com"] } });
  assert.equal(steal.statusCode, 409);
  assert.equal(steal.body.code, "duplicate_other_agent");
  assert.ok(!JSON.stringify(steal.body).includes("Sample"));
  assert.equal(await redis.get("crm:dx:e:sample.buyer@example.com"), a.id);
  assert.equal(await redis.get("crm:dx:e:bee@example.com"), b.id);
  const mine = (await post("u_b", { action: "get", id: b.id })).body.person;
  assert.deepEqual(mine.emails, ["bee@example.com"]);
  // Owner/broker may merge into the existing person; assignment stays with A.
  const ownerMerge = await post("owner", { action: "create", person: { first: "Extra", emails: ["sample.buyer@example.com", "extra@example.com"] } });
  assert.equal(ownerMerge.statusCode, 200);
  assert.equal(ownerMerge.body.merged, true);
  assert.equal(ownerMerge.body.person.id, a.id);
  assert.equal(ownerMerge.body.person.owner, "u_a");
  assert.equal(await redis.get("crm:dx:e:sample.buyer@example.com"), a.id);
  assert.equal((await post("u_b", { action: "get", id: a.id })).statusCode, 404);
});
