# Contract-to-Close Tracker (phase 3)

A per-deal tracker for the listing agent's side of an Illinois (MRED) transaction, from accepted offer to closing. It's our own design and wording. No vendor screens, names, or text were copied.

> **Defaults are examples. The signed contract governs. This is not legal advice.** The app says this on the tracker page, on the client page, and in every calendar event.

## Where it lives

| Piece | Path |
|---|---|
| Home tile | `v10-work.html` catalog, after `launchkit`: id `c2c`, 📅, "Contract-to-Close" / "Del contrato al cierre". Hidden for the shared guest login because deals are stored per account. Built into `app.html` and `public/app.html` with `node build/build.js` |
| Tracker page (pipeline + deal detail, EN/ES) | `public/c2c.html` (standalone page, like `present.html` and `launch-kit.html`) |
| Client update page (read-only) | `public/deal-status.html?t=<signed token>` |
| API | `api/c2c.js` (one serverless function) |
| Deadline engine | `lib/c2c-deadlines.js` (business days and holidays come from `api/_calcs.js`, the generated copy of `shared/calcs.js`, so they match the app's existing Deadlines tool) |
| Deal store and access | `lib/c2c-store.js` |
| Calendar export | `lib/c2c-ics.js` |
| Status email (template, AI prompt, fact guard) | `lib/c2c-email.js` |
| Contract/deadline review (extract dates, compare, suggestions only) | `lib/c2c-review.js` |
| Client page data (milestones only) | `lib/c2c-public.js` |
| AI deps and cap | `lib/c2c-http.js` |
| Tests | `test/c2c.test.js` |

## Deals

A deal is created by hand from an accepted offer:
- the side we represent (seller, buyer, or both)
- property (address, city, ZIP, MLS #)
- price and earnest money
- contract (acceptance) date and closing date
- contacts: buyer, seller, other agent, lender, title company, the seller's attorney, the buyer's attorney (name, company, phone, email)
- private notes

New deals get a starter checklist for each side we represent and a starter document list. The agent can edit, add, or remove items.

**Offer-analysis prefill: not included.** The app's offer analysis keeps its results in the in-app tool state, not on the server, so there's no clean hook from a standalone page. It can be added later by having the analysis tool pass the accepted offer to `/c2c.html` (for example through `sessionStorage`) and having the page prefill the new-deal form.

### Storage and access
Upstash Redis, the same instance and client as CMA, Presentations, and Launch Kit:
- `c2c:deal:<id>`: the deal JSON, including `agent` (the account that created it)
- `c2c:deals:<account>`: set of that agent's deal ids
- `c2c:all`: every deal id (the owner's pipeline)
- `c2c:shares:<dealId>`: recent client links for the deal
- `c2c:ai:<account>:<YYYY-MM-DD>`: daily AI counter (America/Chicago day, 2-day TTL)

Access uses the existing `gate()` with the "member" level: the owner or an **active** agent account, with a signed `x-app-token` and `x-app-client`. Guests and disabled or pending agents are refused. A deal can be read or changed **only by its agent and by the owner**. Anyone else gets the same "not found" as a missing id, so ids can't be probed. There are 200 deals per agent at most.

## Deadline timeline

Calculated from the contract date (and closing date). Business days skip Saturdays, Sundays, and US federal holidays, using the observed-day rule in `shared/calcs.js`. Whether the contract's business-day definition follows observed days is still pending Miguel's broker/attorney confirmation. If it doesn't, that one function changes.

| Milestone | Default (example) | Basis |
|---|---|---|
| Earnest money due | 3 business days after contract | Common practice; the contract states the actual period |
| Attorney review ends | 5 business days after contract | Multi-Board 8.0 attorney review (para 13) |
| Inspection notice due | 5 business days after contract | Typical inspection period (para 15) |
| Appraisal expected | 21 calendar days after contract | Planning placeholder only; the lender sets this |
| Mortgage commitment due | 45 calendar days after contract, or 5 business days before closing if that's earlier | Same rule as the app's Deadlines tool (para 8) |
| Final walkthrough | 1 calendar day before closing | Planning placeholder |
| Closing | Closing date | From the contract |

**Defaults to confirm:** the earnest money, appraisal, and walkthrough defaults are planning placeholders. Miguel should confirm or change them with his managing broker or attorney before agents rely on them.

Per deal, the agent can:
- change the number of days
- switch between business and calendar days
- set a date by hand
- mark a milestone done or N/A (closing can't be N/A)
- reset an edited milestone to its default

Results that land on a weekend or holiday are flagged (⚠). They aren't moved, because the contract decides that.

**Status per milestone:** overdue (date passed and not done), due this week (within 7 days), on track, or done. A deal's badge is the worst status among its open milestones. An overdue checklist task also makes the deal overdue. The pipeline is sorted by each deal's next open deadline.

## Checklist, documents, contacts
- **Tasks:** a side (listing or buyer), title, owner (free text), due date, and status (to do, in progress, done). A task past its due date is highlighted.
- **Documents:** a name, received or missing, and an optional **https link only**. No files are stored. `javascript:` and other schemes are dropped.
- **Contacts:** stored on the deal. They're never shown on the client page.

## Calendar (.ics)
`POST /api/c2c {action:"ics", id?}` returns an RFC 5545 calendar file: one deal, or every deal the caller can see. Each milestone is an all-day event with a stable UID (`<dealId>-<key>@closeassist`), so re-importing updates events instead of duplicating them. Text is escaped and lines are folded at 75 octets with CRLF endings. Sample deals are prefixed `[SAMPLE]`. Every description carries the "contract governs" note.

## Client update link
- **Create:** `POST /api/c2c {action:"share", id, lang, days, branding}`. This reuses `lib/share-store.js`: a signed, expiring token (14, 30, 60, or 90 days) with a record of kind `"c2c"` holding only the deal id, language, and sanitized branding.
- **Read:** `GET /api/c2c?t=<token>` is public. It verifies the token, loads the deal live (so later edits show up), and returns **milestones only**: property address and city, closing date, milestone labels, dates and done state, progress, brokerage branding, the agent's own name, phone, and email from their profile, and the disclaimer.
  - It never returns price, earnest money, notes, documents, tasks, or other contacts.
  - Overdue milestones show to the client as "open", not "overdue".
- **Revoke:** `POST /api/c2c {action:"revoke", id, shareId}` is allowed for the creator or the owner. Deleting the deal also kills its links.
- **Page:** `/deal-status.html` uses brokerage colors and logo, has EN/ES with a toggle, is noindex with no referrer, and shows a SAMPLE banner for sample deals.

## Status update email (optional AI)
`POST /api/c2c {action:"draft", id, audience:"client"|"agent", lang:"en"|"es", ai, agent}`
- **Template:** always available, with no AI. It lists completed milestones, the next four open ones with dates, and the closing date.
- **AI:** signed-in members only (the gate). One call per draft. Counted against `C2C_DAILY_CAP` per agent per day (default 20; `0` means templates only). The owner is uncapped. With no `ANTHROPIC_API_KEY`, the template is used.
- **Prompt:** contains the address, recipient name, milestone names, dates and done/open state, closing date, and the agent's signature. No price, notes, or other contacts.
- **Fact guard (`checkDraft`):** the AI draft is **rejected and replaced by the template** if it contains any of these:
  - a date (EN, ES, numeric, or ISO) that isn't one of the deal's dates
  - a time
  - a number or dollar amount not in the deal
  - a phone number or email not in the deal contacts
  - any link
  - a status claim (loan approved, clear to close, appraisal came in, inspection done, attorney review complete, earnest received, closed) for a milestone that isn't marked done
  - a guarantee
  - fair-housing wording
- The UI shows why a draft was replaced.
- **Copy to clipboard only.** Nothing is sent from the app.


## Contract and deadline review (optional AI)
`POST /api/c2c {action:"review", id?, deal?, text}`
- Paste text from the signed contract. The call extracts the contract date, closing date, and any milestone dates clearly written in that text, then compares them to the deal's current timeline.
- **Suggestions only.** Nothing is written to the deal until the agent applies a suggestion and saves. Dates that aren't clearly stated are omitted; the parser drops anything that isn't a valid `YYYY-MM-DD` date, so a model cannot invent a date the code will apply.
- Uses `C2C_MODEL` (default `claude-opus-5-5`). Status-email writing stays on `MODEL` (Sonnet 5.5).
- Same gate and daily cap as drafts (`C2C_DAILY_CAP`; owner uncapped). With no `ANTHROPIC_API_KEY`, the call returns `ai_not_configured` and does not extract dates.
- **Prompt:** current deal dates plus the pasted contract text. No price, notes, or contacts.
- The signed contract still governs. This is not legal advice.

## Sample deals
"Add sample deals" creates three deals once per account. They're labeled `SAMPLE – …` in the address, carry `sample: true` (SAMPLE badges and banners in the tracker, on the client page, and in .ics), and use made-up names like "Sample Seller A". Dates are relative to today, so the badges show overdue, due this week, and on track. Delete them like any deal.

## Env
`C2C_DAILY_CAP`: name only, in `.env.example`. It uses the existing `APP_SECRET`, Redis (`KV_REST_API_*` / `UPSTASH_REDIS_REST_*`), and `ANTHROPIC_API_KEY`. Status-email drafts use `MODEL` (default `claude-sonnet-5-5`). Contract and deadline review uses `C2C_MODEL` (default `claude-opus-5-5`). Review is suggestions only: paste contract text, compare extracted dates to the timeline, and apply nothing until the agent accepts and saves.

## Tests
`test/c2c.test.js` covers:
- business days across weekends, Thanksgiving, and New Year
- the mortgage "earlier of" rule
- editable defaults, N/A, done, and weekend flags
- status badges
- validation
- access control (agent, other agent, owner, guest, disabled agent, no token)
- update merge and pipeline order
- samples (labeled, no duplicates)
- the share link: no private data, live updates, tampered, expired, revoked, and dies with the deal
- .ics format (CRLF, folding, escaping, all-day events, UIDs)
- the template passing its own guard in EN/ES for client and agent
- date parsing
- AI rejection of ten kinds of invented facts
- the prompt carrying no private data
- contract review: extraction, comparison, no invented dates, no private notes in the prompt, caps shared with drafts, other agents blocked
- caps (default, override, 0, agent capped, owner uncapped, no key)
- storage missing

No network or paid calls; AI is stubbed.

## Screenshots
Local harness: `/workspace/closesist-video/uitest-c2c/` (`server.mjs` serves `public/` with the real handlers on in-memory Redis and stubbed AI; `shots.mjs` drives Chrome). Sample deals only.
