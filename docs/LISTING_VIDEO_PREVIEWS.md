# Cheap previews for Listing Video (360p drafts)

Behind **`LISTING_VIDEO_PREVIEWS_ENABLED`**, off by default (off unless it is
exactly `1` or `true`). Miguel decides when to turn it on. With the flag off,
`POST /api/video-preview` answers 404, `/api/video-studio` `options` does not
advertise preview prices, and the Listing Video page looks and works exactly
as before.

## What it does

Today an agent pays for the full 720p render up front; a wrong camera move,
pacing or framing means paying for another full render. With previews on, the
page shows two buttons:

1. **Preview (cheap draft)** — renders the same request (photos, direction,
   length, shape, camera moves, add-ons) at **360p**, same length, and shows
   it in a player labeled **"Preview, 360p draft"** (EN/ES).
2. The existing full-render button, unchanged, for agents who don't want a
   preview.

Under the preview: **Render final (720p)** and **Change and preview again**
(back to the form with the same photos and settings). A note says the final is
rendered fresh at 720p from the same photos and direction, so small details
can differ. The page shows a running total in credits: previews so far +
final.

The final is **never an upscale of the preview**. It reuses the photos,
direction, length, shape, motions, staged photos and add-ons stored on the
server with the approved preview (`preview_inputs` on the job record; photos
in Blob) and goes through the normal 720p pipeline, including finishing
(voiceover, "Virtually staged" label, end slate) and stitching for
30/45/60 s. `render_final` checks ownership, requires a succeeded preview,
re-checks the stored acknowledgements, and is idempotent: calling it twice
returns the same final job and never charges or starts twice.

## Model facts (checked Dec 15, 2026)

`gemini-omni-1.2-flash` outputs 360p, 720p (default), 1080p and 4K in 16:9 or
9:16, clips 3–15 s. There is no 480p. Vendor prices per second of output:
360p ≈ $0.023, 720p ≈ $0.07, 1080p ≈ $0.104, 4K ≈ $0.209. Google describes
360p as the draft resolution. Sources:
<https://ai.google.dev/gemini-api/docs/models/gemini-omni-flash>,
<https://ai.google.dev/gemini-api/docs/pricing>.

So a preview costs about a third of the final. Every rejected full render a
preview replaces saves about 67% of that render; approving the first draft
anyway costs about 33% more than rendering directly. Both credit prices are
shown on the buttons so the agent can decide. Vendor dollars are never shown
to agents.

**Before the first real preview:** 360p is sent as
`response_format.resolution: "360p"` through the existing Gemini client
(`lib/gemini-omni.js` `buildBody` already passes the resolution through).
Confirm that against the current Omni guide before any real preview render.
No paid render was run to build this; tests use mocks only. A live paid smoke
test needs Miguel's explicit "Make it" first.

## Proposed preview prices — needs Miguel's approval

In `VIDEO_PRICES.preview` (`lib/video-pricing.js`), credits per preview by
length, about a third of the final like the vendor cost. **Proposed only;
Miguel decides the real preview price, including whether previews are free.**
No existing price changed.

| Length | Preview (proposed) | Final (existing) |
|---|---|---|
| 4 s | 1 | 3 |
| 5 s | 1.5 | 3.5 |
| 6 s | 1.5 | 4 |
| 8 s | 2 | 5.5 |
| 10 s | 2.5 | 7 |
| 15 s | 3.5 | 10.5 |
| 30 s | 7 | 22 |
| 45 s | 10.5 | 32 |
| 60 s | 14 | 42 |

A preview is charged when it starts and refunded if it fails, same as videos
today. The owner is exempt. Nothing is charged while the providers are the
free stubs (`AI_PROVIDERS_LIVE` off).

## Spend guard

Previews count against the same guard as finals — daily cap
(`VIDEO_DAILY_SPEND_CAP_USD`, default $5/day), per-request max, hourly limit —
using the 360p estimate rounded **up** to whole cents (15 s = 35¢; a
full-length preview reserves per shot, 35¢ + 1¢ stitch run). Cap defaults are
unchanged. Finals keep today's 720p estimates. Note the existing warning
still applies: a 60 s final reserves $4.24 of the $5 default cap, so a
preview + final in one day can hit the cap until it is raised.

## Full-length previews (30/45/60 s)

Every shot previews at 360p with the same photo split and the same
`PACK_CHAIN_FRAMES` continuity as the final, then the shots are stitched
plainly (no narration, label or end slate on a draft; finishing belongs to
the final). If stitching isn't available or keeps failing, the preview shots
are shown in order and the page says so. No extra paid step is added.

## Previews are never deliverables

Preview jobs are marked `kind: "preview"`; the draft MP4 lives in
`previewUrl`/`previewShots`, never `videoUrl`, and the page offers no
download for it. One-Click Listing Kit `publish` with a preview job id falls
back to "Video coming soon" with the original photos. The honest-listing
prompt rules (`HONEST_LISTING_PREFIX`), the required checkboxes (no property
changes, AI disclosure, people consent when a person appears), the AI
disclosure and the burned-in "Virtually staged" label on finals all apply
exactly as before.

## Files

- `api/video-preview.js` — `preview` / `status` / `render_final` actions;
  404 while the flag is off. Default function time limit (no `vercel.json`
  change); the page polls previews through `GET /api/video-job`, which
  already has the 300 s limit stitching needs.
- `lib/video-preview.js` — flag, 360p estimate, preview start/advance,
  stored inputs, final-from-preview, public preview view.
- `lib/video-pricing.js` — `VIDEO_PRICES.preview` (proposed), `previewCredits`,
  and `pricingSummary()` includes preview prices only while the flag is on.
- `public/video.html` — Preview button, preview player label, review buttons
  and running total, only shown when the server advertises preview prices.
  Quick Slide Tour untouched.
- `api/video-job.js` — preview jobs poll/finish there (small branch).
- `api/kit-bundle.js` — publish refuses a preview job.
- `.env.example` — flag name only, no value.
- `test/video-preview.test.js` — mocks only, no network, no paid calls.
