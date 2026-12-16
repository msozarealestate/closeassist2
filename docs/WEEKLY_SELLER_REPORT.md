# Weekly Seller Report — `WEEKLY_SELLER_REPORT_ENABLED`

Off by default (off unless the env var is `1`, `true`, `yes`, or `on`). The
flag is **not set anywhere**; turning it on is Miguel's decision. With it
off, `POST /api/seller-report` answers 404, the cron `GET` returns
`{ skipped: "seller_report_off" }`, the page says the feature is off, and
nothing else in CloseAssist changes.

Page: **`/seller-report.html`** (standalone, same `closeassist-token` login
as the other tool pages, owner-only). No home-page link was added:
`public/app.html` is a generated/minified bundle, so bolting a flag-gated
link onto it was awkward; the URL above is the way in until Miguel wants a
tile.

## What it does

Every Tuesday, for each listing in Miguel's hand-managed **"My seller
listings"** list, CloseAssist builds a **draft** market update with five
sections:

1. **New competition** — comparable nearby listings that are new, changed
   price, or went pending since last week's report.
2. **Recent sales** — comparable closed sales with close price, close date,
   days on market, and $/sqft.
3. **Seller concessions** — "Concessions: not in our MLS data" for each
   sale, unless Miguel typed a concession he confirmed. The replica has no
   concession field and none is guessed or added.
4. **Miguel's fix notes** — free text Miguel writes himself. CloseAssist
   never writes these.
5. **Pricing check** — "Are we priced to sell your house, or your
   neighbors'?" List price and $/sqft against the median/range of comparable
   actives and solds, where the listing sits, and the CMA range from
   `lib/cma.js` `runCma` when there are enough comps (with the CMA
   disclaimer). No sqft on the listing → prices only, and the report says
   why.

**Miguel reviews and approves every report. Nothing goes to a seller
automatically, ever.** Export and Send refuse a draft; any edit to an
approved report returns it to draft; Send only happens on Miguel's explicit
Send click (with a confirm step on the page), to the seller email saved on
the listing, through `lib/email-send.js` — which stays in **dry-run (log
only)** until `RESEND_API_KEY` + `ALERTS_FROM_EMAIL` are configured. A
dry-run send is recorded as `Sent (dry-run)` and may be sent again for real
later; a real send cannot be repeated, and a sent report can't be edited.

Reports render from fixed EN/ES templates (`lib/seller-report-render.js`);
the language is per listing. **No MLS data goes to any AI model and this
feature makes no MLS Grid request** — it reads only our local replica
(`mls:l:*` records, `mls:zip:*` sets, `idx:geo:*` coordinates), the same
replication-only rule as the alerts feature.

## Data gaps, handled honestly

- **Which listings are Miguel's:** the replica stores no listing-agent
  field, so Miguel adds each listing by MLS #. Lookup is replica-only:
  direct `mls:l:<key>` tries (raw / `MRD`-prefixed / digits), then a scan
  of the ZIP sets he supplied (listing ZIP + extra ZIPs) for a matching
  `listingId`. An unknown number is rejected with a message saying so. He
  can pause or remove a listing; past reports are kept if he re-adds it.
- **"New since last week":** the replica has no list date, so each report
  compares this week's comparable nearby actives/pendings with a compact
  snapshot saved at the previous report (`wsr:snap:<listingId>`, same idea
  as `idx:prev:*` in `lib/idx-alerts.js`). The **first report** has no
  snapshot, so its section is labeled **"Current competition"** and lists
  the current comparable actives instead of calling them new. Regenerating
  inside the same week diffs against the same base the first build that
  week used, so the section doesn't empty itself on a rebuild. The subject
  listing is never its own competition.
- **Concessions:** not in our MLS data (see above).
- **Radius:** distance is used only when both listings have usable
  coordinates (their own, or `idx:geo:<ListingKey>`); otherwise the
  searched ZIPs (subject ZIP + Miguel's extra ZIPs) are the area. The
  report always states which area was used. Radius applies inside the
  searched ZIPs, so a listing near a ZIP border may want the neighboring
  ZIP added as an extra ZIP.

## Defaults (proposals — Miguel to confirm, changeable per listing)

Named constants at the top of `lib/seller-report.js`:

| Setting | Default |
| --- | --- |
| Area | Same ZIP plus any extra ZIPs Miguel adds |
| Radius | 1 mile when coordinates exist (`DEFAULT_RADIUS_MILES`) |
| Sold window | Last 90 days (`DEFAULT_SOLD_WINDOW_DAYS`) |
| Comp beds | Within ±1 bed (`DEFAULT_BED_TOLERANCE`) |
| Comp size | Within ±25% sqft (`DEFAULT_SQFT_TOLERANCE_PCT`) |

A comp filter is skipped when either side is missing that fact (same as
`searchComps`). Competition, sales, and the pricing check all use the same
comparable set. Shown lists are capped (25 competition items per group, 15
sales, 40 CMA comps per `lib/cma.js`); medians/counts use the full
comparable set.

## Endpoint

`POST /api/seller-report { action }`, owner-only through
`gate(..., "owner")`:

- `config` — flag state, email mode, replica freshness (`getSyncState`),
  defaults.
- `listings` / `add_listing` / `update_listing` / `remove_listing` — manage
  "My seller listings" (MLS #, seller first name, seller email, language,
  extra ZIPs, radius, sold window, comp filters, paused).
- `generate` — build this week's draft for one listing (`listingId`) or all
  unpaused listings. Preserves notes/typed concessions/wording on a draft
  rebuild; refuses to overwrite an approved/sent report.
- `get` / `list` — read one report (latest week by default) or report
  summaries.
- `preview` — owner-only rendered HTML/text of any status (export/send
  still require approval).
- `save_notes` — Miguel's fix notes, typed concessions, intro wording,
  language. Editing an approved report returns it to draft.
- `approve` — mark approved.
- `export` — approved report as printable HTML (save as PDF) + plain text
  (copy). Refuses a draft.
- `send` — approved report only, explicit click only, seller email saved on
  the listing. Records `sentAt`, mode, and whether it was dry-run. There is
  no automatic send path.
- `status` — last scheduled run state (`wsr:state`).
- `video_plan` — phase 2 stub plan for an approved report (see below).

The report week is the Tuesday (America/Chicago) of the current week, so a
report generated any day that week lands under the same week key.

### Scheduled draft run (cron added, Miguel approved)

`GET /api/seller-report` with the `CRON_SECRET` bearer (same
`cronAuthorized` check as `/api/mls-sync`) builds **drafts only**, only on a
Tuesday in America/Chicago, skipping listings that already have that week's
report. It never approves and never sends (that path has no email sender),
and it only runs when `WEEKLY_SELLER_REPORT_ENABLED` is on. Miguel approved
the scheduled draft run, and the cron entry is now in `vercel.json` (after
`/api/idx-alerts`, with a 60-second `maxDuration` for
`api/seller-report.js`, matching `api/idx-alerts.js`):

```json
{ "path": "/api/seller-report", "schedule": "0 13 * * 2" }
```

That is 7:00 AM CT while Central is on standard time (CST, UTC−6); during
daylight time (CDT, UTC−5) the same UTC schedule fires at 8:00 AM CT — the
usual Vercel Cron daylight-saving shift. The "Generate this week's
reports" button on the page does the same job manually.

## Storage (new `wsr:` keys only)

- `wsr:listings` — JSON array of managed seller listings + settings.
- `wsr:report:<listingId>:<week>` — one report JSON (draft → approved →
  sent).
- `wsr:snap:<listingId>` — compact comparable-set snapshot + the base it
  was diffed against.
- `wsr:weeks:<listingId>` — report weeks, newest first (capped at 104).
- `wsr:state` — last scheduled run.

No existing keys, sync fields, or replica records are changed.

## MLS data in a private seller report — broker approved

The report includes closed sales, close prices, and days on market from the
replica — fields the public IDX pages deliberately leave out under the
public IDX rules. This feature does **not** assume the IDX rules/notices
apply to a private report for Miguel's own seller, and invents no rules
either. It carries the repo's existing source line — "Listings courtesy of
Midwest Real Estate Data LLC (MRED) as distributed by MLS GRID." — plus the
replica's "data last updated" time, and shows no broker-only fields (the
replica doesn't hold any; report records are whitelisted in `compView`).

**Broker approval recorded:** Miguel's broker approved showing sold prices
and days on market in a private weekly report to his own seller. The
MRED/MLS GRID source line stays on every report.

## Phase 2: narrated screen-style video (stub only)

Miguel doesn't like being on camera, so later each approved report could
become a narrated video that scrolls through the report like a screen
recording. `lib/seller-report-video.js` `planReportVideo(report)` turns an
approved report into an ordered slide list (title, competition, sales,
concessions, Miguel's notes, pricing, closing/source) plus a narration
script built from the same fixed templates, with a rough duration estimate.
It calls no TTS, Sandbox, or video provider. The page has a disabled
**"Make video — Coming in phase 2"** button.

Phase 2 wiring would need Miguel's go-ahead plus: slide rendering (the Ken
Burns renderer in `lib/slide-tour.js` is the closest existing piece), TTS
narration (`lib/video-studio-providers.js`, script shape like
`lib/video-script.js`), laying narration under video
(`lib/video-compose.js`), credit pricing/spend guard like Listing Video,
and a delivery path (download/link/email) — starting only from an approved
report after Miguel clicks Make video.

## Env

Only one new name: `WEEKLY_SELLER_REPORT_ENABLED` (off by default, not set
anywhere, `.env.example` untouched). Everything else already exists:
`APP_SECRET`, the Upstash Redis pair, `CRON_SECRET` (for the Tuesday cron),
and the email pair (`RESEND_API_KEY`, `ALERTS_FROM_EMAIL`) that
decides dry-run vs real send.

## Open questions for Miguel

1. Which listings count as "active" for a weekly report — only Active, or
   also Coming Soon / pending-under-contract listings he still wants to
   update sellers on? (Today: whatever he adds; paused listings are
   skipped.)
2. Comp area: are the proposed defaults right (same ZIP + extras, 1-mile
   radius, 90-day solds, ±1 bed, ±25% sqft)?
3. How should reports reach sellers — export/PDF, copy/paste, or email
   (email needs the provider configured; today it is dry-run)?
4. Should the narrated video be phase 2, and is a screen-scroll style with
   a synthetic voice acceptable to sellers?

## Tests

`test/seller-report.test.js` (mocks only: `PresentRedis`, fake sender, no
network/MLS Grid/email/AI/render) covers the flag-off behavior, owner-only
gate + cron bearer, add/pause/remove, first vs second report change
detection, radius vs ZIP area, sold window + concessions, pricing vs
`runCma`, approval/export/send rules, Tuesday-only scheduled drafts,
rendering (source line, data-updated, escaped notes, no broker-only
fields, ES), and the phase 2 stub.
