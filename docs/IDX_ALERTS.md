# Listing alerts (saved searches) — `IDX_ALERTS_ENABLED`

Off by default. Builds on the public IDX search (`docs/IDX_PUBLIC_SEARCH.md`).

## What it does
- **Saved searches** at `idx:ss:<id>`: the public search filters (city/ZIP, price, beds, baths, type, status) plus `channels` (email; SMS stored only) and `frequency` (`daily` default, `weekly` on Mondays, `paused`). Each belongs to one CRM person (`crm:p:<id>`).
- **Public signup** on `/homes/<agent>`: "Email me new matches" → "Save this search". Creates or merges a CRM person (source *Website IDX*), records an explicit, unchecked-by-default email opt-in, and stores a separate, unchecked SMS consent (not used yet). Adds a "Welcome" email task for the agent.
- **CRM**: a "Homes & listing alerts" card on the contact record. The agent can create, re-schedule, pause or delete a client's saved search. Email only goes out once the client has opted in themselves.
- **Cron** `GET /api/idx-alerts` at :20 past each hour (its own function, 60s budget — never the sync's 270s), `Authorization: Bearer <CRON_SECRET>` like `/api/mls-sync`. Owners can `POST {action:"status"}` to see state and the dry-run outbox.

## Events
A compact prior snapshot `idx:prev:<ListingKey>` (`{p: price, s: status, o: office, c: city, id}`) is compared with the replica's IDX-displayable records:
`new` · `new_price` · `status` (Active ↔ Coming Soon) · `back_on_market` · `left` (no longer IDX-displayable).
The first run only writes snapshots (no flood of "new"). Matching uses the public page's `isIdxDisplayable` + `toCard` + `matchesQuery`. "Left" goes only to people who were already sent that home (or saved it as a favorite).

Dedupe: `idx:sent:<personId>:<MLS#>:<kind>:<fingerprint>` with a 30-day TTL. Daily digest ≤ 10 homes (+ "see N more" link). Optional instant email for favorites only (per client, off by default). Quiet hours 9 p.m.–8 a.m. America/Chicago: nothing is sent; events wait in the queue.

## Compliance (MLS Grid IDX Rules, MRED)
- Only IDX-eligible Active/Coming Soon records, same field whitelist as the public page; street hidden when `InternetAddressDisplayYN` is false. No remarks, seller/broker-only fields, original price, close price, DOM or history.
- Price change: "New price: $X" (current price only, never "was").
- Left IDX: "No longer listed on our site" + MLS # + city + office — no status, no close price.
- Every home: MLS # and listing office. Every email: MRED/MLS GRID source line, "Based on information submitted to the MLS GRID as of …", "Properties displayed may be listed or sold by various participants in the MLS.", the personal-use notice, agent + brokerage + postal address.
- No AI/LLM anywhere (MLS Grid AI Use Addendum): fixed templates only.
- Email requires the explicit opt-in; honors the CRM tag "No contact consent"; one-click unsubscribe (`List-Unsubscribe` + `List-Unsubscribe-Post`, RFC 8058) at `<base>/api/idx?unsub=<HMAC token>` — works even with every flag off. GET shows a confirm button; POST unsubscribes.

## Contact details and opt-out (updated 2026-12-08)
- `lib/idx-agents.js` for miguel-soza: phone `(773) 954-4604`, DMCA `msozarealestate@gmail.com`, postal address `2211 N Elston Ave, Chicago, IL 60614` (Keller Williams ONEChicago) (the address published in `privacy.html`). The postal address is in the alert email footer, so the CAN-SPAM dry-run block no longer applies to Miguel; sending still needs the email provider (`RESEND_API_KEY` + `ALERTS_FROM_EMAIL`).
- Footer line: "You're getting this because … . **Unsubscribe with one click**." (link + `List-Unsubscribe` / `List-Unsubscribe-Post` headers).
- No "Reply STOP" line: replies go to Miguel's Gmail (`reply_to` = agent email) and nothing in this app receives inbound email, so a STOP reply could only be honored by hand. See the PR / report for the inbound setup that would be needed.

## Email
`lib/email-send.js` — provider-agnostic, Resend first. **Dry-run (log only)** unless `RESEND_API_KEY` **and** `ALERTS_FROM_EMAIL` are set. SES env is detected but not implemented (stays dry-run). Alerts also stay dry-run while the agent's `postalAddress` in `lib/idx-agents.js` is blank (CAN-SPAM). Dry-run logs mask addresses and keep the last 50 entries (meta only) in `idx:mail:outbox`.

## Env
`IDX_ALERTS_ENABLED`, `IDX_CANONICAL_BASE_URL` (default `https://withsoza.com`), `RESEND_API_KEY`, `ALERTS_FROM_EMAIL`, `ALERTS_REPLY_TO` (optional; defaults to the agent's email per message), plus existing `CRON_SECRET`, `APP_SECRET`, `MLSGRID_SYNC_ZIPS`, `IDX_PUBLIC_ENABLED`.
