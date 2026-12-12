# Home Search & Buyer Activity Tracking (`/homes`)

Tracks searches and listing views on the public IDX pages and surfaces them in
the CRM: a **Site Activity** tab (7d/30d totals, top searched towns/ZIPs,
price ranges, most-viewed homes, traffic sources, recent feed with named
leads vs. anonymous visitors) and a **Home Search Activity** section on each
CRM contact (homes viewed with view counts + recent searches).

## Why localStorage, not cookies (the withsoza.com proxy)

`withsoza.com` proxies `/homes`, `/homes/*`, and `/api/idx` to CloseAssist and
strips `cookie` / `set-cookie` headers. Cookie-based tracking would silently
break for every visitor who arrives through the public site. Instead the
`/homes` page generates an anonymous `visitorId` (UUID) in `localStorage`
(key `ca-idx-visitor`) and sends it in the JSON payload of each
`POST /api/idx` call. Relative `/api/idx` URLs mean the same code works on
`closeassist.app` and through the `withsoza.com` proxy — **zero changes to
withsoza.com are required**. First-touch `utm_source` / external referrer
host are kept in `localStorage` (`ca-idx-src`) so later internal navigation
doesn't overwrite attribution.

## Events

`POST /api/idx { action: "track", agent, visitorId, event, utmSource, referrerHost, ... }`
always returns `200 { ok: true }` and never blocks search or lead forms.

| Event | Fields |
|---|---|
| `search` | `where`, `minPrice`, `maxPrice`, `beds`, `baths`, `homeType`, `resultCount` |
| `listing_view` | `listingId` only from the client — address/city/price/listing office are filled in server-side from the displayable MLS replica |

Listing views are only recorded for listings that are currently IDX-displayable
(Active / Coming Soon, IDX-eligible). Expired/withdrawn/unknown MLS numbers are
dropped, and client-supplied address/price are ignored, so the CRM surfaces can
never show a stale or fabricated listing. Listing office attribution is stored
with each view and shown in the CRM.

Search events are debounced (800 ms) and de-duplicated by filter signature;
the landing search counts once. Listing views fire once per detail render.

## Linking a visitor to a CRM contact

The anonymous `visitorId` rides along with identity-establishing actions, and
the server links it to the CRM contact (`idx:trk:link:<slug>:<visitorHash>`):

- tour/question form submission (`ask` / `showing`, incl. signed-in portal
  showing requests) — linked in `lib/idx-leads.js`;
- saved-search signup (`save_search`);
- any signed-in client-portal action (magic-link session identifies the
  contact; the browser's `visitorId` is attached on the next portal call);
- a **link token** in any `track` / lead / portal payload (below) — this is
  what makes portal linking work through the withsoza.com proxy.

Linking is retroactive: the visitor's retained searches/views immediately
appear on the contact card, and future events keep attaching. Unsubscribe
clicks deliberately do **not** link a visitor.

## Link tokens (portal identity through the proxy)

The client-portal session cookie is stripped by the withsoza.com proxy, so a
signed-in client also carries a purpose-scoped **link token** in
`localStorage` (`ca-idx-link-<slug>`), sent as `linkToken` in `POST /api/idx`
payloads alongside `visitorId`. The server verifies it and links the visitor
to that contact before recording the event, so searches/views through
`withsoza.com/homes` attach to the contact exactly as on `closeassist.app`.

- Format `lt1.<agentSlug>.<contactId>.<expiryBase36>.<hmac32>`, HMAC-SHA256
  keyed by `APP_SECRET` over a purpose string (`idx-link-v1:…`), verified in
  constant time. Bound to one agent slug + one contact; wrong-agent,
  expired, or forged tokens link nothing.
- **Linking only.** A link token is never accepted as portal authentication:
  `portal_me` / favorites / notes / showing requests still require the
  magic-link session cookie. A stolen token can at worst misattribute
  searches/views to that contact — it cannot open their saved homes.
- Expiry 90 days (matches tracking retention), refreshed in every
  authenticated portal response. Never stored server-side; the raw token
  appears in no Redis key or event.
- Issued three ways, all fragment-carried so it is never sent to a server or
  logged: portal magic-link sign-in redirects to
  `/homes/<slug>/account#ca-lt=<token>`; listing-alert email links append
  `#ca-lt=<token>`; authenticated portal responses return a fresh
  `linkToken`. The page moves it to `localStorage` and strips it from the
  URL (`history.replaceState`). Signing out clears it.
- If `APP_SECRET` is unset, no token is issued and linking falls back to
  forms / saved-search signup / the session cookie.
- Scope note: the portal *UI* itself (saved homes, notes) remains
  cookie-session-bound, so through the proxy it still asks for a sign-in
  link; only activity linking crosses the proxy. (localStorage is also
  per-origin: a token stored on `closeassist.app` does not appear on
  `withsoza.com` until the client arrives there via an alert-email or
  sign-in link, or submits a form there.)

## Storage, retention, privacy

Same Upstash Redis as the CRM (`lib/idx-tracking.js`); if Redis is not
configured, tracking is a silent no-op and summaries are empty.

| Key | Contents | Bound |
|---|---|---|
| `idx:trk:feed:<slug>` | recent events, newest first | capped 2,000, 90-day TTL |
| `idx:trk:day:<slug>:<yyyymmdd>:<type>` | per-day counters (accurate 7d/30d totals) | 95-day TTL |
| `idx:trk:v:<slug>:<visitorHash>` | one visitor's events | capped 200, 90-day TTL |
| `idx:trk:link:<slug>:<visitorHash>` | visitor → contact id | 90-day TTL |
| `idx:trk:cv:<slug>:<contactId>` | visitor hashes linked to a contact | max 20, 90-day TTL |
| `idx:trk:rl:<hash>:<window>` | track-endpoint rate counter | 240 / 10 min per visitor+IP |

- The raw `visitorId` is never stored — only its SHA-256 hash.
- Raw IPs are never stored (the rate limiter hashes IP + visitorId).
- No user-agent strings, full referrer URLs (host only), emails, or form
  contents are stored in tracking events. All strings are validated/truncated.
- Obvious bots/crawlers/headless clients are filtered by `User-Agent`
  (missing UA is dropped too).
- Breakdowns (top towns/listings/sources) come from the capped feed, so at
  very high volume they are a recent sample; the 7d/30d totals come from the
  day counters and stay exact.
- The `/homes` footer carries a plain-English privacy note (basic search and
  listing activity saved to help the agent follow up; anonymous browser ID,
  not advertising cookies; deleted after 90 days).

## CRM access

`POST /api/crm { action: "idxActivity" }` and
`{ action: "idxContactActivity", id }` sit behind the same member gate as all
CRM reads — guests are refused (403). An agent sees only their own `/homes`
page; the owner sees every configured page. Contact activity additionally
requires the contact to be visible to the requester (owner or assigned agent).
The Site Activity tab and contact section appear when public IDX is enabled
(`idxTracking` in the CRM bootstrap) and render all visitor/listing strings
with `textContent`, never `innerHTML` (EN/ES labels included).

## Manual test steps

1. Open `https://withsoza.com/homes` (and/or `closeassist.app/homes/miguel-soza`)
   in a fresh browser profile. Search a town, change price/beds, open a listing.
2. In CloseAssist → CRM → **Site Activity**: the searches/views appear in the
   totals, top towns, most-viewed homes, and recent feed as "Anonymous visitor"
   (check the source shows your `utm_source` if you added `?utm_source=test`).
3. On a listing, submit the tour/question form with a test name/email.
4. Open that contact in the CRM: **Home Search Activity** shows the homes you
   viewed (including views from before the form) and your recent searches.
   The Site Activity recent feed now names the lead instead of "Anonymous".
5. Browse more listings, reload the contact — new views keep attaching.
6. Confirm the privacy note is visible in the `/homes` footer.
7. Portal-through-proxy: request a portal sign-in link, open it (it lands on
   `withsoza.com/homes/<slug>/account#ca-lt=…`, fragment stripped on load),
   then browse listings on `withsoza.com/homes` — the views appear on the
   contact's **Home Search Activity**. Same check from a listing-alert email
   link. Confirm the account page itself still requires the sign-in link
   (the link token alone never signs anyone in).
