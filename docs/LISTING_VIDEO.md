# Listing Video — Phase A private demo

**Status:** Draft for Muse to review. Do not merge until the checklist under "Before the first real render" is done.
**Scope:** Owner-only demo. A logged-in owner uploads listing photos plus a typed direction and gets a short AI clip back. No Stripe or credits yet; that's Phase B.

## What it does

1. **Home tile.** `public/app.html` shows a **Listing Video** tile ("Video del listado" in ES) next to Marketing, for the owner only. Guests don't see it. Tapping it opens `/video.html`.
2. **The page.** `public/video.html` is a standalone page with:
   - up to 6 photos (JPEG, PNG, or WebP, under 10 MB each), resized in the browser to a 1600 px long edge
   - a direction box
   - a length picker (4/5/6/8/10/15 s, default 8 s)
   - a 16:9 or 9:16 shape
   - a live cost estimate
   - required checkboxes: no property changes, AI disclosure, and written consent when a real person appears
   - status polling, a player, and a download link
   - EN/ES text
3. **`POST /api/video` (`api/video.js`).** Checks the app login token and refuses anyone but the owner (401 or 403). Fails closed if storage or the Gemini key is missing (503). Validates the request (400). Reserves the estimated cost against the spend guard (400/402/429). Starts **Gemini Omni 1.2 Flash in background mode** and saves a job record. Returns `202 { job_id }` right away; no function ever waits on a render.
4. **`GET /api/video-job?id=…` (`api/video-job.js`).** Owner only. Asks Gemini for the job status:
   - **Succeeded:** copies the MP4 to Vercel Blob and returns `video_url`.
   - **Failed or cancelled:** refunds the reservation exactly once.
   - **Still running after 30 minutes:** marked `expired` and **not** refunded, because Google may have billed it.
   - A Redis lock (`lv:lock:<id>`) stops two polls from double-uploading or double-refunding.

```
browser (video.html) ──POST /api/video──▶ validate → guard.reserve → Gemini POST /interactions (background) → Redis job
        │                                                                                          │
        └──GET /api/video-job every 8 s──▶ Gemini GET /interactions/{id} ──succeeded──▶ Blob put → job.videoUrl
                                                                     └──failed────▶ guard.release (refund)
```

## Files

| File | Purpose |
|---|---|
| `api/video.js` | Starts a job (owner only, `maxDuration` 60). |
| `api/video-job.js` | Polls a job and finishes it (owner only, `maxDuration` 120). |
| `lib/gemini-omni.js` | Omni 1.2 Flash REST client: `background: true, store: true`, start/get/download. Ported from `ai-video-tool/providers/gemini.py`. |
| `lib/video-guard.js` | Spend guard in Redis: daily cap, per-request max, hourly sliding window, America/Chicago days. Ported from `guard.py`. |
| `lib/video-config.js` | Model, 720p price ($0.07/s), durations, limits, env defaults. Ported from `catalog.py`. |
| `lib/video-validate.js` | Validation that matches the Flask app: magic-byte JPEG/PNG/WebP, 10 MB, 6 files, non-empty prompt, valid duration, 720p only, required acknowledgements. |
| `lib/video-prompt.js` | Server-side **honest-listing prefix** wrapped around every direction, plus a no-speech line. |
| `lib/video-store.js` | Upstash Redis REST client, Vercel Blob wrapper, `storageConfig()` (fail closed), and job records. |
| `lib/video-finish.js` | Applies a provider result: Blob upload on success, refund on failure. |
| `lib/video-http.js` | CORS, owner-only auth (same `x-app-token` + `x-app-client` as `api/fub.js`), and default dependencies. |
| `public/video.html` | The demo page. |
| `public/app.html`, `app.html` | Two-token hook for the home tile (see "Porting into the app build"). |
| `test/video.test.js`, `test/helpers.js` | `node:test` suite. All Gemini, Redis, and Blob calls are faked; no network. |
| `vercel.json` | `maxDuration` for the two video routes only. |
| `package.json` | Adds `@vercel/blob` and `npm test`. |
| `.env.example` | Variable names only. |

## Environment variables (set later in Vercel → Settings → Environment Variables)

| Name | Required | Notes |
|---|---|---|
| `GEMINI_API_KEY` | yes | Miguel's Google AI Studio key (paid tier). Server-side only; never sent to the browser. |
| `AI_GATEWAY_API_KEY` | only for Muse backup | Vercel AI Gateway key for `meta/muse-video-2.0`. Server-side only. Leave unset until the backup is wanted. |
| `VIDEO_BACKUP_ENABLED` | no (default off) | `1` uses Muse when Gemini cannot start a clip. Also requires `AI_PROVIDERS_LIVE=1`. |
| `VIDEO_BACKUP_MODEL` | no | Set to `meta/muse-video-2.0` to turn the same backup on. |
| `KV_REST_API_URL` + `KV_REST_API_TOKEN` | yes | Upstash Redis, set automatically by Vercel's Upstash Marketplace integration. `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` also work. |
| `BLOB_READ_WRITE_TOKEN` | yes | Set automatically when a Vercel Blob store is connected to the project. |
| `VIDEO_DAILY_SPEND_CAP_USD` | no (default `5`) | Estimated dollars per America/Chicago day. |
| `VIDEO_MAX_REQUEST_USD` | no (default `2`) | Highest allowed estimate for one clip (15 s at 720p is $1.05). |
| `VIDEO_GENERATIONS_PER_HOUR` | no (default `10`) | Sliding 60-minute window. |
| `APP_SECRET` | already set | Existing login secret; used to verify the owner token. |

If any of the Redis or Blob variables is missing, both routes return **503 "Video storage not configured…"** and nothing is sent to Google or charged. A missing `GEMINI_API_KEY` also returns 503.

## Before the first real render (in order)

1. **Muse** reviews this PR and ports the tile into the app build source (see below). Merging to `main` deploys to production.
2. **Miguel** connects storage in the Vercel dashboard for project `closeassist2`. Each is a separate yes, and Upstash may have its own plan:
   - Storage → Create → **Blob**, connected to closeassist2 (adds `BLOB_READ_WRITE_TOKEN`)
   - Marketplace → **Upstash Redis**, connected to closeassist2 (adds `KV_REST_API_*`)
3. **Miguel** adds `GEMINI_API_KEY` as a **Sensitive** variable for Production (and Preview if he wants to test there). Optionally set the three `VIDEO_*` caps. **Don't put key values in the comment field.** The existing `ANTHROPIC_API_KEY` entry has a key-looking string in its comment; clear that comment and rotate the key.
4. In Google AI Studio, set a **budget alert or spend cap** on the Gemini project as a second safety net.
5. **Verify the Omni background mode.** Confirm in the current Omni guide that `background: true` + `store: true` on `POST /v1beta/interactions` returns an id right away, and that `GET /v1beta/interactions/{id}` returns the video in `steps[].content[]`. The prototype only ever used `background: false`. If a field name differs, the only file to change is `lib/gemini-omni.js` (`buildBody` / `jobFromInteraction`).
6. Redeploy, log in as owner, open **Listing Video**, and run **one** 4–8 s test. That's a paid render (~$0.28–$0.56), so it happens only when Miguel says "Make it".

## Porting into the app build (for Muse)

The deployed `public/app.html` is a prebuilt bundle, and its source (`v10-work.html`, `build/build.js`) isn't on GitHub, so this PR changes the bundle as little as possible. Both `app.html` and `public/app.html` (still identical) get exactly two string edits:

1. In `HOME_ICONS`, after `marketing:"🎨",`, add `video:"🎥",`.
2. In `HomeView`'s tile list, right after the Marketing tile `{id:"marketing",label:c?"Mercadeo":"Marketing",color:C.amber,run:o},`, add an owner-only tile:
   ```js
   ...((()=>{try{return"guest"===window.localStorage.getItem("ca-acct")}catch(e){return!1}})()?[]:[
     {id:"video",label:c?"Video del listado":"Listing Video",color:C.amber,run:()=>{window.location.href="/video.html"}}
   ]),
   ```

**Port those two edits into the source**, then rebuild. Saved home layouts add new ids at the end, so on Miguel's device the tile may first show at the end of "All tools" until he moves it. Optional later steps:
- Add a Concierge route ("make a listing video") that calls `goVideo`.
- Move `video.html` into an in-app view (it reads `closeassist-token`, `ca-acct`, and `ca-lang` from localStorage, so it ports straight in).

Nothing else in the existing app or API changed. The new API files share no state with the existing routes.

## Tests

```
npm test        # node --test test/video.test.js — no network, no paid calls
```

They cover:
- **Auth:** no token, a forged token, a missing client header, guest rejected on start and poll, wrong method.
- **Fail closed:** missing storage, missing Gemini key.
- **Validation:** each image type, GIF and non-image rejected, over 10 MB, 7 files, empty prompt, bad duration, non-720p, bad shape, each acknowledgement.
- **Guard:** per-request max, daily cap with rollback, the hourly sliding window, refund floor, and the Chicago midnight rollover (2026-12-05 03:00 UTC still counts as Dec 4). Also the env overrides through the API.
- **Happy path:** start → running → succeeded → Blob, file-URI download, terminal results cached, lock respected.
- **Provider failures:** a start error refunds, a start that returns `failed` refunds, a later failure refunds exactly once, a transient status error doesn't refund, and a stuck job expires without a refund.
- **Request shapes:** the Omni request body and headers (fake fetch) and the Upstash REST command shape.

## Known limits / Phase B

- One owner login; guests are refused. Per-agent accounts, Stripe credits, and a server-side credits ledger come in Phase B.
- Photos go through the API as base64 JSON, resized in the browser so 6 photos fit under Vercel's ~4.5 MB request limit. Phase B can switch to Blob client uploads.
- Finished clips are public-but-unguessable Blob URLs (random suffix). Use private Blob access before any public launch.
- Costs are estimates from Google's published 720p rate ($0.07/s), not invoices. Watch the first Google bill.
- Omni can drift small details (light fixtures, counter veining, vents). The honest-listing prefix reduces this but doesn't guarantee it. The checkbox makes the agent review every clip before using it.
