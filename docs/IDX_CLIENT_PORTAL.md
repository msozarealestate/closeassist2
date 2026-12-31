# Client portal — `IDX_PORTAL_ENABLED`

Off by default. Stacked on listing alerts (`docs/IDX_ALERTS.md`, PR #26). Public search stays open to everyone: there is no login in front of it.

## What a client gets
Page: `/homes/<agent>/account` (no-store, `noindex`, same required MLS notices as the search).
- **Magic-link sign-in.** Enter an email → a one-time link arrives by email (via the dry-run-by-default adapter). Opening it shows an "Open my homes" button (a plain GET never uses the link up, so mail scanners can't burn it); the POST sets the session cookie.
- **Saved searches:** create, edit (name, filters, frequency), pause/resume, delete. Only their own.
- **Email alerts toggle:** the portal never opts anyone in silently; they tick the same explicit opt-in text and can turn it off.
- **Favorites:** "♡ Save this home" on every listing page (and "My homes" link in the header).
- **A private note per home**, on the listing page and in the portal.
- **Showing requests:** reuse `recordIdxLead` (the public "Schedule a showing"), so they create the CRM task + timeline entry and attach the home. Signed-in requests don't tag the person "No contact consent".
- A saved home that left IDX shows only "No longer listed on our site" and can still be removed.

## Sessions
- Link token: 32 random bytes, only its SHA-256 stored at `idx:pl:<hash>`, 20-minute TTL, single use.
- Session token: same, `idx:ps:<hash>`, **30-day sliding TTL** (each use refreshes it). Cookie `idx_portal`: HttpOnly, Secure, SameSite=Lax. Sign-out deletes it.
- One email = one CRM person (the CRM's own email dedupe index `crm:dx:e:<email>`); first-time emails create a person (source *Website IDX*, tag *Client portal*). The sign-in request answers identically for known and unknown emails; 3 link emails per address per hour; per-IP + spam floor reused from the other public forms.
- Portal actions need the cookie, are rate limited per person (120 / 10 min), and cross-site `Origin`s are refused.

## CRM
The contact's **Homes & listing alerts** card (from PR #26) now also lists saved homes (with the client's note), notes on other homes, showing requests, the portal-signed-in marker and last alert sent. The agent can still create/edit/pause/delete a client's saved searches.

## Compliance
Only IDX-eligible Active/Coming Soon records, via the public page's `isIdxDisplayable` + `toCard` whitelist (no remarks, original/close price, history, broker-only fields; street hidden when address display is off). Required notices on the account page. No AI, no MLS Grid request, no `MLSGRID_TOKEN`.

## Env
`IDX_PORTAL_ENABLED` (+ `IDX_PUBLIC_ENABLED`), `IDX_CANONICAL_BASE_URL` (default https://withsoza.com; used in the sign-in link), `RESEND_API_KEY` + `ALERTS_FROM_EMAIL` (sign-in emails stay dry-run, i.e. nobody can receive a link, until these exist). Redis keys: `idx:pl:*`, `idx:ps:*`, `idx:plrl:*`, `idx:prl:*`, `idx:fav:<pid>`, `idx:favs:<pid>`, `idx:notes:<pid>`.

## Email opt-in on first sign-in and opt-out (updated 2026-12-08)
- The first time a person **uses** a magic link (actually signs in), they are opted into listing alert emails with `emailOptIn = { at, source: "portal", text }`. Exceptions: the CRM tag "No contact consent", or a previous unsubscribe (`idxAlerts.unsubscribedAt`). `idxAlerts.portalFirstSignInAt` marks that it happened, so later sign-ins never re-opt anyone in. Logged on the CRM timeline.
- A person who only *requests* a link but never uses it is not opted in.
- Sign-in email footer: brokerage postal address (Keller Williams ONEChicago, 2211 N Elston Ave, Chicago, IL 60614) and "unsubscribe with one click" (same tokenized link as alerts) + `List-Unsubscribe` headers.
- No "Reply STOP": replies go to Miguel's Gmail and nothing in the app receives inbound email.
- The public search signup keeps its explicit, unchecked opt-in checkbox. SMS consent stays separate and unused.
