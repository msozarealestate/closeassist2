# CloseAssist CRM + Open House sign-in (phase 4)

Leads now land in **CloseAssist's own CRM**: stored on the server, shared across devices, with the owner/broker able to route them. Follow Up Boss (FUB) is an **optional** two-way sync for agents who already use it (for example, Zillow Flex agents). It's off by default.

The feature set follows what agents expect from a lead CRM like FUB. Screens, wording, and design are our own.

- UI: `public/crm.html` (tiles **📇 CloseAssist CRM** and **📝 Open House sign-in**; guests don't see them)
- Public sign-in page: `public/open-house.html?t=<signed token>`
- API: `api/crm.js` (one function: public intake + signed-in member actions)
- Logic: `lib/crm-core.js` (pure), `lib/crm-store.js` (Redis), `lib/crm-intake.js`, `lib/crm-ai.js`, `lib/crm-fub.js`, `lib/crm-http.js`
- Tests: `test/crm.test.js`

---

## 1. Audit: what existed before this PR (main @ 6ad279b)

| Area | What we found |
|---|---|
| Built-in CRM | Yes, but **on-device only**. `v10-work.html` (~lines 3366–4027): `CRMStore` in localStorage key `ca_crm_v1` (+ account suffix). Fixed stages (New, Contacted, Qualified, Showing, Under Contract, Closed, Past Client, Lost), sources, buyer/seller side, notes and tasks per contact, a "Today" view (due/overdue tasks + "going quiet" after 14 days), a contacts list with stage/side filter and search, a pipeline view, CSV import (FUB/OpCity headers, dedupe by phone/email) and export. Tiles: `crm`, `buyers`, `sellers`. The concierge (`api/concierge.js`) can open `crm` / `crm-today` and find or add contacts on the device. |
| What it couldn't do | No server storage, nothing shared between phone and laptop, no broker visibility, no routing, no intake from forms. Clearing the browser loses the data. |
| Where leads went | `public/lead.html` (home-value landing page) posted to **`/api/fub` action `lead`**, a public endpoint that sent the lead to FUB `/events` with the **server `FUB_API_KEY`** — i.e. the CloseAssist FUB account, not the agent's. Leads never reached the built-in CRM. |
| FUB inside the app | "Send to FUB" buttons for a note (~line 586), deadline tasks (~990), and a deal with stages (~2160–2220). Credentials: OAuth cookie → agent's own key (`x-fub-key`, localStorage `ca-fub-key`) → server `FUB_API_KEY`. Drawer section ~3100–3250. `api/fub.js`: status, disconnect, stages, lead (public), deal, note, task; in-memory rate limits. OAuth (`api/fub-auth.js`, `api/fub-callback.js`) keeps tokens in HttpOnly cookies `ca_fub_at` / `ca_fub_rt` / `ca_fub_acct`, bound to the CloseAssist account. |
| Redis keys | `accounts:*`, `billing:*`, `topup:*`, `cma:ai:*`, `kit:ai:*`, `lv:*`, `mls:*`, `org:brokerage:*`, `pres:share(s):*`, `scrypt:`. **No CRM keys.** |
| Other | `api/mcp.js` has a follow-up writer tool (lead_name, situation). |

## 2. What changed

- `public/lead.html` now posts to **`/api/crm` action `lead`** (consent checkbox, unchecked by default; honeypot; time check). Leads go to the owner's queue for routing, or straight to an agent when the page carries that agent's open-house token. `/api/fub` action `lead` still exists but nothing in the repo calls it now.
- New tiles 📇 / 📝 open `/crm.html` and `/crm.html#openhouse`. The old on-device **CRM tile is unchanged**. `crm.html` → Settings has **"Import on-device CRM contacts"** (moves contacts, stages, notes, tasks). Suggest Muse later points the old tile at `/crm.html` or retires it.
- The app drawer's FUB section is now titled **"Connect Follow Up Boss (optional — for Zillow Flex agents)"** and says leads go to the CloseAssist CRM. The existing OAuth flow is unchanged.

## 3. Data model and Redis keys

Person (`crm:p:<id>`, JSON): first, last, phones[] (last 10 digits), emails[] (lowercase), address, source, stage, tags[], owner (assigned agent account id, or `owner`), priceMin/priceMax, areas[], background, lang (en/es), side (buyer/seller/both/renter), tasks[] (id, title, type call/text/email/todo/showing, due YYYY-MM-DD, done, draft, plan), lastContactAt, createdAt, updatedAt, fubId.

| Key | Type | Purpose |
|---|---|---|
| `crm:p:<id>` | string | person record |
| `crm:people:<account>` / `crm:people:all` | set | ids per agent / all ids (owner view) |
| `crm:act:<id>` | list (cap 500) | timeline: call/text/email/note/stage/assign/plan/intake/task events |
| `crm:dx:e:<email>` / `crm:dx:p:<phone10>` | string | dedupe index → person id |
| `crm:settings:<account>` | string | stages, saved smart lists, custom plans, FUB sync toggle, auto-plan toggle, webhook secret hash |
| `crm:hook:<sha256(secret)>` | string | webhook secret → account (only the hash is stored) |
| `crm:rl:*` | counters with TTL | intake rate limits |
| `crm:ai:<account>:<day>` | counter | AI draft cap |
| `pres:share:*` (kind `openhouse`) | existing share store | signed, revocable open-house links |

Limits: 5,000 people per account, 200 tasks per person, 2,000 rows per CSV import.

## 4. Access and routing

Uses the existing `gate()` / account token and roster (`accounts:all`).
- **Owner/broker** sees everyone, can filter by agent, and assigns or reassigns (one or bulk) to any **active** roster agent or back to the owner queue. "Lead routing" tab: unassigned queue + load per agent (people, new in 7 days, overdue tasks).
- **Agent** sees and edits only people where `owner === their account`. Any other id returns 404 (no leak). Agents can't assign.
- Guests (shared demo login) can't use the CRM.
- **Dedupe** is by email or phone across the deployment (one brokerage). Public intake merges into the existing person, whoever owns them, and keeps the owner, stage, and source. When an agent adds someone who belongs to another agent, they get `409 duplicate_other_agent` with no details.

## 5. Features

- **People**: all fields above; per-account custom stages (default Lead, Active, Under Contract, Closed, Past Client, Nurture, Trash; Spanish labels for defaults). Trash is hidden from lists unless you filter by it. Delete removes the record, timeline, dedupe keys, and set memberships.
- **Smart lists**: built-in (New leads 7 days not contacted, Tasks due today/overdue, No contact 7+ days (Lead/Active), No contact 30+ days, Open house sign-ins, Nurture, Past clients) + filter by stage/tag/source/agent + search + sort; "Save as smart list" stores your own.
- **Tasks + Today**: per-person tasks; Today groups calls/texts/emails due today or overdue with a one-tap tel:/sms:/mailto: link (draft prefilled) and "Done + log". Owner can switch to "Whole team".
- **Action plans**: New buyer lead (days 0,0,1,3,7,14), Open house follow-up (0,1,3,7), Long-term nurture (0,30,60,90), EN/ES templates. Starting a plan creates dated tasks with message drafts. **Nothing auto-sends.**
- **Logging**: Log a call / text / email (with outcome) or note → timeline + "last contact". Real sending is a later phase.
- **AI "Draft a follow-up"** (optional): signed-in only; `CRM_AI_DAILY_CAP` per agent per day (default 30, owner uncapped). Output is checked against the person's facts: links, contact details not on file, dates or times, numbers not on file, listing or rate claims, guarantees, and fair-housing wording are all rejected, and the template is used instead. Copy only; no key → template.
- **CSV import/export**: common headers (FUB/Zillow/OpCity style), dedupe, conflict count; export escapes cells against spreadsheet formula injection.

## 6. Intake

**(a) Open house QR sign-in.** Open houses tab → address, city, date, page language, how long the link works (3/14/30/90 days) → signed link + QR (SVG download). Brokerage name/colors/logo from `/api/org`, agent name from the Brand profile. The page (`/open-house.html`) is mobile-first, EN/ES toggle, and fair-housing-safe: it asks only name, email/phone, move timeframe, whether they have an agent, and an optional comment. Nothing about family, religion, origin, age, disability, etc. It includes:
- a consent checkbox (unchecked) with the TCPA-style text shown on the form
- a hidden honeypot and a minimum fill time (bots get a fake 200)
- rate limits: 8 per IP per 10 minutes, 300 per form per day
- a signed, revocable token (expired → 410)

Result: the person is created/merged for that agent with source `Open House – <address>`, tag `Open House` (and `Has an agent` / `No contact consent` when relevant). With consent: the Open house plan (or one call task if auto-plan is off). Without consent: no tasks.

**(b) Webhook / email-parse stub (not yet wired to any provider).** Settings → "Create / rotate intake URL" gives `POST /api/crm?hook=<secret>` (secret shown once; only its SHA-256 is stored; rotate any time). It accepts:
- JSON: `name` | `firstName`+`lastName`, `email`, `phone`, `message`, `propertyAddress`, `source`, or `contact{name,email,phone}`
- email-forward style: `{subject, text}`, where text has `Name: … / Email: … / Phone: … / Property: … / Message: …` lines

Provider is detected from `?provider=zillow|realtor|website`, the source field, or the text. 120 per hour per account. New people get a "Call new <source> lead" task. **Real Zillow / Realtor.com payload formats are not verified.** Map them once a sample payload or an email-to-webhook service (e.g. a mail parser) is chosen.

**(c) CSV** import/export as above, plus "Import on-device CRM contacts".

## 7. Optional Follow Up Boss sync

Shown as **"Connect Follow Up Boss (optional — for Zillow Flex agents)"**. Per agent, **off by default**.
- Connect: the existing OAuth flow (app drawer). Tokens stay in HttpOnly cookies bound to the CloseAssist account; `lib/crm-fub.js` refreshes them with `FUB_OAUTH_CLIENT_ID`/`_SECRET`.
- Sync runs **when the agent opens the CRM or taps "Sync now"**, because the tokens live in that browser's cookies. It can't run at intake time. Push: up to 50 CRM people without a FUB id → `POST /people`. Pull: the 50 newest FUB people → dedupe into the CRM with source FUB.
- Not yet: background sync (needs server-side token storage, encrypted), stage/tag/note round-trip, and FUB webhooks.
- The app's existing "Send to FUB" buttons are unchanged (explicit actions). **Recommend removing the server `FUB_API_KEY` fallback** so nothing goes to the CloseAssist FUB account by accident.

## 8. Contract-to-Close link

PR #4 (contract-to-close) isn't merged, so there's no code link yet. Once it lands: add `dealId` on the person (and `personId` on the deal), a "Start Contract-to-Close" button when the stage moves to Under Contract, and the deal's milestones on the person timeline.

## 9. Privacy

- No lead data in client logs (`crm.html` and `open-house.html` never `console.log` people). The CRM keeps nothing in localStorage except UI language/token, which were already there.
- Public routes never return people data. Webhook secrets are stored hashed. CSV export is member-only and scoped.
- Delete removes the person's record, timeline, dedupe keys, and set memberships.
- Sample data shows a **SAMPLE** tag/banner.

## 10. Env

Names only (see `.env.example`):
- `CRM_AI_DAILY_CAP` (optional; default 30)
- existing: `ANTHROPIC_API_KEY` (AI drafts), `FUB_OAUTH_CLIENT_ID`, `FUB_OAUTH_CLIENT_SECRET`, Upstash Redis vars, `APP_SECRET`

## 11. FUB parity

✅ done in this PR · 🟡 v1 / partial · ⏭ later

| FUB-style capability | Status | Notes |
|---|---|---|
| People with contact info, source, stage, tags, assigned agent | ✅ | custom stages per account |
| Price range, areas, background notes | ✅ | |
| Activity timeline | ✅ | calls, texts, emails, notes, stage/assign, plans, intake |
| Smart lists + filters + search + sort | ✅ | built-in + saved |
| Tasks, reminders, Today view | ✅ | |
| Action plans (drips) | 🟡 | create tasks + drafts; no auto-send; 3 built-in plans, custom plans in settings JSON only |
| Click-to-call/text/email | 🟡 | tel:/sms:/mailto: + manual logging |
| Built-in calling/texting/email sending and tracking | ⏭ | needs Twilio/email provider + 10DLC / compliance |
| Lead routing (owner assigns) | ✅ | manual + bulk |
| Round robin / rules-based routing, ponds | ⏭ | |
| Open house sign-in | ✅ | QR, EN/ES, consent, spam guard |
| Lead source integrations (Zillow, Realtor.com, website) | 🟡 | website form live; webhook/email stub, provider formats unverified |
| CSV import/export, dedupe | ✅ | |
| AI follow-up drafts | ✅ | capped, fact-checked, copy only |
| Team reporting (speed to lead, conversion) | 🟡 | per-agent load table only |
| Mobile app | 🟡 | responsive web |
| Email/calendar sync, IDX website, marketing emails | ⏭ | |
| Deal pipeline | 🟡 | stages here; full deals in Contract-to-Close (PR #4) |
| Property snapshot per lead (value, history, next step) | ✅ | stacked PR: `docs/LEAD_SNAPSHOT.md`; MLS data waits on the MRED token |
| Two-way FUB sync | 🟡 | opt-in, on open / Sync now |
| Audit log of who changed what | 🟡 | timeline per person; no global audit log |
