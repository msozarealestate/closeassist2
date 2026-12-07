# CMA & Presentations (phase 1)

A standalone page, `/present.html`, plus four API routes. It lets an agent:

- **Seller · CMA**: enter a subject home and comps (sold / active / pending / expired), edit the adjustment rates, and get a suggested list range, $/sq ft stats, days on market, and sale-to-list. An AI pricing summary can be added; it may only cite numbers from the CMA.
- **Buyer consultation**: editable sections (welcome, goals, process, financing basics, the buyer agreement, next steps).
- **Buyer tour**: a list of stops (address, time, price, beds/baths, notes) that can be reordered, with a Google Maps route link.
- **Brokerage branding**: brokerage name, logo, colors, phone, website, address, and license number. Agents' own Brand profile fills in the person fields.

Each presentation can be previewed, downloaded as a PDF (pdf-lib, built in the browser), or shared as a **read-only link**. The link uses a signed token, expires after 7, 30, or 90 days, and can be revoked.

English and Spanish follow the app's `ca-lang` setting.

## Comp sources

| Mode | When | What the user sees |
|---|---|---|
| **Manual** | Always available | The agent types in comps from their own MLS search. Nothing is looked up. |
| **Sample** | Always available | Invented homes in "Exampleton, IL", each marked `(sample)`. A **"SAMPLE DATA – not real listings"** banner appears on screen, in the preview, at the top of the shared view, and on every PDF page. Switching back to Manual clears the sample rows. |
| **MRED (MLS Grid)** | Only when `MLSGRID_TOKEN` is set | Subject lookup by MLS #, and comp search over our local replica (see below). |

## The CMA math (`lib/cma.js`)

- **Comp price:** sold comps use the close price; all other statuses use the list price.
- **Adjustments:** each one is (subject − comp) × rate, for sq ft, beds, baths, garage, age (year built), and lot. Defaults:
  - $/sq ft: blank means auto, which is 40% of the median sold $/sq ft.
  - $5,000 per bed, $7,500 per bath, $7,500 per garage space, $400 per year, $1 per lot sq ft.
  - Every rate can be edited.
- **Range:**
  - Uses the 25th, 50th, and 75th percentiles of the *adjusted sold* prices.
  - With fewer than 3 solds, pendings join the basis and confidence drops.
  - The range is never narrower than ±2% of the midpoint. The agent can edit this, and 0 turns it off.
  - Prices are rounded to $1,000.
- **Confidence:** high with 5 or more solds, medium with 3 or more, low otherwise.
- **Flags:** net adjustment over 15% or gross over 25%.
- **Disclaimer:** "not an appraisal", in English and Spanish, is always part of the result, the preview, the share view, and the PDF.

## AI pricing summary (`lib/cma-narrative.js`)

- It runs server side through `/api/cma` (`action:"narrative"`) with the owner's `ANTHROPIC_API_KEY`, using the same SDK and `MODEL` env as `api/generate.js`.
- Who can use it:
  - The owner, and **active** agent accounts.
  - Guests and pending or disabled agents are refused.
- The model only receives the computed CMA JSON. The system prompt forbids invented comps, stats, features, and trends, as well as protected-class language.
- **Number guard:** every figure in the draft is checked against the numbers in the CMA. If any figure isn't there, the draft is discarded and a plain write-up built from the numbers is returned instead. That fallback is also used when there's no API key, on errors, and once the agent hits the daily cap.
- Per-agent daily cap: `CMA_NARRATIVE_DAILY_CAP` (default 20, America/Chicago days). The owner is exempt.
- Tests stub the model, so no paid calls are made.

## MRED via MLS Grid (`lib/mls-grid.js`)

MLS Grid's v2 API (https://docs.mlsgrid.com) is **replication-only**. You can't search it by city, ZIP, or radius. So:

1. The owner presses **Sync MRED now**, or calls `POST /api/mls-sync`. Each call makes at most 3 throttled requests and saves where it stopped. Press it again until the reply says "up to date".
2. The **initial import** uses:
   - `OriginatingSystemName eq 'mred' and MlgCanView eq true and PropertyType eq 'Residential' and StandardStatus in (...) and ModificationTimestamp gt <400 days ago>`
   - `$select` of the core fields, `$top=1000`, and paging that follows `@odata.nextLink`.
3. After that, **replication** uses `ModificationTimestamp gt <greatest seen>` with no MlgCanView filter. Records that arrive with `MlgCanView=false` are deleted from our copy. That is MLS Grid's required delete mechanism.
4. Only listings in `MLSGRID_SYNC_ZIPS` are stored. The keys are `mls:l:<ListingKey>` and `mls:zip:<zip>`, and the sync state lives in `mls:state`.
5. Comp search (`action:"search"`) reads that local copy. It filters on beds ±1, sq ft ±20%, and sales within 180 days.

**Rate limits.** We stay well under MLS Grid's published limits (2 requests/sec, 7,200/hour, 40,000/day, 4 GB/hour):

- at least 600 ms between requests
- Redis counters capped at 6,000 per hour and 35,000 per day
- a 429 response pauses syncing for 15 minutes

**Media.** No media is downloaded in phase 1. MLS Grid media URLs are signed and single-use, they expire after an hour, and they must not be shown directly. Photos would need to be copied into our own storage, which is phase 2 work.

**Field names.** `SELECT_FIELDS` uses standard RESO names. On the first real run, check them against `https://api.mlsgrid.com/v2/$metadata`. Drop any field MRED doesn't publish, or the request returns 400.

**Licensing.** Using MRED data for CMAs requires an MLS Grid subscription that MRED has approved for your use, plus whatever MRED license/feed type covers closed sales for agent tools. Check MRED's display and usage rules before showing data to clients.

## Setup (things Miguel does himself)

1. **MLS Grid:** create an account at mlsgrid.com, request MRED data access for the intended use, and wait for approval.
2. **Vercel:** go to Project → Settings → Environment Variables and add:
   - `MLSGRID_TOKEN`, marked **Sensitive**, for Production and Preview.
   - `MLSGRID_SYNC_ZIPS`, for example `60098,60014,60012`.
   - Optionally `MLSGRID_SYNC_START_DAYS` (default 400). How far back a *fresh* initial import starts, in days. It is only used when there is no saved cursor — it never moves a cursor that already exists, and it does not delete records.
   - Optionally `MLSGRID_SYNC_CATCHUP_AFTER` (a `YYYY-MM-DD` date or a full ISO timestamp). If the initial-import cursor is still before this date, the next sync jumps the cursor forward to it and drops a stale next-page link. Existing records are kept. Use this to skip a known historical backfill (for example a partner-association ingest) without resetting `mls:state`. Recommended now: `2026-03-01` (see PR #19).
   - Optionally `CMA_NARRATIVE_DAILY_CAP`.
   - Then redeploy.
3. Open `/present.html` → Seller → **Sync MRED now** and repeat until it's up to date. Share links, AI summaries, branding, and MLS all use the same Upstash Redis as accounts, billing, and video. Without Redis, sample and manual CMA still work; share links, branding saves, and MLS return a clear 503.
4. A Vercel Cron at `/api/mls-sync` already runs hourly (`0 * * * *` in `vercel.json`). While the replica is catching up it pulls 80 pages per run (well under MLS Grid's 2 rps / 7,200 per hour / 40,000 per day caps); once caught up it pulls 12 pages, which still beats the IDX 12-hour refresh rule.

## API summary

| Route | Who | Actions |
|---|---|---|
| `POST /api/cma` | any signed-in session for `config`, `sample`, `compute`; owner or active agent for `lookup`, `search`, `narrative` | see the header comment |
| `POST /api/present-share` | owner or active agent | `create`, `list`, `revoke` |
| `GET /api/present-share?t=` | public (read-only) | returns the stored presentation if the signature is valid and not expired |
| `POST /api/org` | anyone signed in for `get`; owner only for `set` | brokerage branding |
| `POST /api/mls-sync` | owner only | `run`, `status` |

Every POST requires `x-app-client: closeassist-web` and the signed `x-app-token`, same as the other routes. Agent (`u_`) accounts must be **active**. If Redis isn't connected, agent checks fail closed.

## Porting the tile into the app build (for Muse)

Both `app.html` and `public/app.html` received the same two tiny edits, next to the Listing Video tile:

```js
// HOME_ICONS
video:"🎥",present:"📑",
// HomeView tools list, right after the video tile's array
...,"guest"===CA_ACCT?[]:[{id:"video",...}],{id:"present",label:c?"CMA y presentaciones":"CMA & Presentations",color:C.amber,run:()=>{window.location.href="/present.html"}},{id:"buyers",...
```

In the JSX source, add the same `present` entry to `HOME_ICONS` and to the tools array after `video`. It is shown to guests as well, since guests can use sample and manual CMA but not sharing or AI. The page is standalone, so nothing else in the bundle changes. Later, `present.html` could become a React view that reuses the same `/api/*` routes unchanged.

## Tests

`npm test` now runs every suite (`node --test test/*.test.js`):

- `test/cma.test.js`: the math, validation, sample labeling, the disclaimer, and the number guard.
- `test/mls.test.js`: stubbed HTTP covering filters, nextLink paging, MlgCanView deletes, throttling, budgets, 429 backoff, 401, and the no-token mode.
- `test/present.test.js`: share tokens (tamper, expiry, revoke), auth gating for guest, pending agent, missing token, and wrong client, the stubbed narrative and cap, owner-only branding, and the MLS sync route.

