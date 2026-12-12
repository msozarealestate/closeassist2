# One-Click Listing Kit

One page where an agent uploads listing photos **once** and gets, in one
flow: (1) the Launch Kit copy (MLS description, Instagram/Facebook/LinkedIn
posts, sphere email), (2) a Listing Video, and (3) a public, expiring share
page that shows the video next to the **original** photos with a clear
AI-media disclosure.

Pages: `/one-click-kit.html` (agent, EN/ES) · `/kit-share.html?view=<token>`
(public, read-only). Home tile: "One-Click Kit" / "Kit en un clic", next to
Launch Kit.

## Flow

```
agent uploads ≤10 photos once (JPEG/PNG/WebP)
  │  browser resize: 2048 px originals · 1600 px video input
  ▼
[Make my kit] ──┬─ POST /api/launch-kit {action:"generate"}
                │    checked copy; template fallback if no AI key / daily cap
                ├─ POST /api/kit-bundle {action:"store_originals"} ×N
                │    one photo per request (Vercel ~4.5 MB body limit)
                │    → Vercel Blob public-but-unguessable URLs
                └─ POST /api/video (15 s clip default, 30 s pack option)
                     first 6 photos in the agent's order; poll
                     GET /api/video-job every 8 s
  ▼
[Publish share page]
  POST /api/kit-bundle {action:"publish"} → createShare (signed, expiring)
  → /kit-share.html?view=<token>
       AI-disclosure banner → video (or "Video coming soon")
       → facts + MLS description → ORIGINAL PHOTOS (full-size links)
       → agent card → expiry note
  revoke: POST /api/present-share {action:"revoke", id}
```

Each step fails independently: a failed/expired render never blocks the
copy or the original-photos share page, and missing video confirmations
skip only the video.

## Reuse (nothing existing was modified except the two edits below)

| Piece | Existing endpoint/lib |
|---|---|
| Copy + fair-housing/facts checks | `api/launch-kit.js` (`generate`/`template`/`check`/`sample`), `lib/launch-kit.js`, `lib/listing-facts.js`, `lib/fair-housing.js` |
| Listing entry modes | manual / sample / MRED by MLS # via `POST /api/cma` (same as Launch Kit) |
| Video | `api/video.js` (30/45/60 = stitched pack via `isPackSeconds`), `GET api/video-job` poll 8 s |
| Credit price | `POST /api/video-studio {action:"options"}` → `pricing.video` (never hardcoded) |
| Share links | `lib/share-store.js` `createShare`/`readShare`, `GET api/present-share.js` (its GET has no kind allowlist, so `kind:"kit-bundle"` needed no change there) |
| Auth | `x-app-token` (localStorage `closeassist-token`), `x-app-client: closeassist-web`, `ca-lang`; `lib/present-http.js` `gate()` — member-only for AI/publish/store |
| Brand profile | `lib/video-branding.js` `getBranding`/`publicBranding` (agent card) |

## New files

- `public/one-click-kit.html` — the one-click page (vanilla JS, EN/ES).
- `public/kit-share.html` — public share page; all shared fields rendered
  with `textContent`, never `innerHTML`.
- `api/kit-bundle.js` — `store_originals` + `publish`, member-gated,
  fail-closed 503 when storage isn't configured.
- `lib/kit-bundle.js` — pure helpers: photo/originals validation, EN/ES
  disclosure text, presentation builder, social/MLS disclosure lines.
- `test/kit-bundle.test.js` — node:test, no network/paid calls.
- `docs/ONE_CLICK_KIT.md` — this file.

Edits to existing files (only these two, plus the regenerated bundles):

1. `v10-work.html` — one home tile next to Launch Kit; `app.html` +
   `public/app.html` regenerated with `node build/build.js`.
2. `vercel.json` — `"api/kit-bundle.js": {"maxDuration": 60}` under
   `functions`.

## Disclosure rules

- Banner (top of every share page, EN/ES): *"This video was generated with
  AI from the listing photos and may not exactly match the property. See
  the original photos below."*
- Social line (copy button, returned by `publish`):
  `AI-generated video. Original photos: <share link>`
- MLS remarks line: offered as a **separate** copy-button line. The MLS
  description itself is never altered.
- Both lines are run through `checkField` (fair-housing + no-invented-facts)
  before being returned.
- A virtually staged clip without its burned-in label is held from the
  share page (same rule as `/api/video-studio` publish).
- Required before the video starts (same as `/video.html`): no property
  changes, "I will label this as AI-generated", and written consent if a
  person appears.

## Security notes

- The published `video_url` comes **only** from the caller's own finished
  job record (`loadJob`, `job.account === caller`,
  `job.studio.composed_url || job.videoUrl`). Client-sent video URLs are
  ignored; another account's job id is a 404.
- Published originals must be URLs this API stored
  (`*.public.blob.vercel-storage.com` from `store_originals`) — arbitrary
  client URLs are rejected, so the "original photos" really are the
  agent's uploads. Photo type is decided by magic bytes, not the declared
  MIME type.
- Guests can make template copy but cannot store photos, generate AI copy,
  start a video, or publish.

## Env vars

**None new.** Reuses `APP_SECRET`, the Redis pair
(`KV_REST_API_URL`/`KV_REST_API_TOKEN` or Upstash equivalents),
`BLOB_READ_WRITE_TOKEN`, `ANTHROPIC_API_KEY` (copy; template fallback
without it), `GEMINI_API_KEY` + the existing video switches
(`VIDEO_ALLOW_AGENTS`, spend guard, credit billing).

## Costs

- Default run: one 15 s Omni clip ≈ **$1.05 vendor cost**; the owner is
  exempt from credits, agents pay the credit price shown from
  `/api/video-studio` options (charged on start, refunded on failure by
  the existing video flow). 30 s pack costs its listed credit price.
- Copy: one Launch Kit AI generation (per-agent daily cap
  `LAUNCH_KIT_DAILY_CAP`, owner uncapped); templates are free.
- Originals: ≤10 Blob objects per kit (public-but-unguessable URLs).

## Limits

- Photos: ≤10 uploaded; video uses the first 6 in the agent's order
  (15 s and 30 s alike). Originals resized to 2048 px long edge
  (≤3 MB stored each), video input to 1600 px.
- Share page: default 30 days, max 90; revocable; presentation capped at
  `MAX_SHARE_BYTES` (400 KB — originals are URLs, not embedded data).
- Publishing before the render finishes shows "Video coming soon";
  republish after it finishes to include the video (new link).
- Job records expire with the existing video TTL — publish while the job
  record still exists to attach the video.
