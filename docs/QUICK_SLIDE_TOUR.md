# Quick Slide Tour

A ~$0.01-per-video Ken Burns photo tour inside the Listing Video workspace
(`/video.html` → **Quick Slide Tour** tab). 3–12 listing photos become one
smooth, silent, 1080p / 30 fps MP4. No AI video model is called — the motion
is rendered frame by frame in a Vercel Sandbox.

## How it works

```
video.html (Quick Slide Tour tab)
  │  photos resized in-browser to 1600 px JPEG, order = tour order
  ▼
POST /api/slide-tour          member-gated (x-app-token / x-app-client,
  │                           same gate as /api/video; guests rejected)
  ├─ validate: 3–12 photos, JPEG/PNG/WebP by magic bytes, size caps;
  │  URL photos only from our own *.public.blob.vercel-storage.com (no SSRF)
  ├─ lib/slide-tour.js planSlideTour() — pure planner: alternating
  │  push-in / pan L→R / pull-out / pan R→L, cosine ease-in-out,
  │  2.8 s per photo, 0.35 s cross-dissolves, 0.3 s fade-in, 0.4 s fade-out,
  │  optional 3 s branded end slate (lib/video-branding.js profile)
  ├─ Vercel Sandbox: Python + Pillow renders subpixel-smooth float frames
  │  (Image.transform AFFINE, bilinear) piped to
  │  ffmpeg -an -c:v libx264 -preset veryfast -crf 19 -pix_fmt yuv420p
  │  -movflags +faststart. Raw 1x ffmpeg zoompan is NOT used (integer
  │  pixel-stepping jitter). Photos are cover-cropped: zero black bars.
  └─ MP4 stored in Vercel Blob (createBlobStore().putAsset);
     returns { url, durationSeconds, width, height, fps, photoCount,
     estimatedCostUsd }
```

Durations at the default 2.8 s/photo: 6 photos ≈ 15.1 s, 12 photos ≈ 29.8 s
(crossfades overlap, so `n × 2.8 − (n − 1) × 0.35`, plus 3 s with the slate).
Shapes: `16:9` = 1920×1080, `9:16` = 1080×1920, both 30 fps, silent (`-an`).

## Cost

Estimated **~$0.01 per video** in Vercel Sandbox compute (2 vCPUs for well
under a minute) plus a few MB of Blob storage. Zero AI video API calls, no
credits are debited by this endpoint.

## Switches / env

No new env vars are required to deploy, and the feature fails closed:

- `SLIDE_TOUR_SANDBOX_LIVE=1` turns the Sandbox renderer on (or it follows
  `AI_PROVIDERS_LIVE=1`). Until then the API returns
  `503 slide_tour_off` and nothing renders.
- Blob + Redis storage must be configured (same as Listing Video), else
  `503 storage_not_configured`.
- `COMPOSE_SNAPSHOT_ID` (existing, optional) is reused for the Sandbox image
  when set; otherwise the runner installs `ffmpeg` + `python3-pil` on first
  use inside the throwaway Sandbox.

## Speed notes

- Bilinear affine sampling measured ~2.5× faster per frame than bicubic at
  1080p; at cover-fit scale it stays smooth and keeps a 12-photo tour well
  inside the 120 s function limit.
- Photos are downscaled to 1600 px in the browser before upload, which also
  keeps the request under Vercel's ~4.5 MB body limit (server caps: 2 MB per
  photo, 3.2 MB total).
- A Sandbox snapshot with ffmpeg + Pillow preinstalled (`COMPOSE_SNAPSHOT_ID`)
  skips the apt install step.

## Files

New:

- `lib/slide-tour.js` — pure planner, Python renderer script, Sandbox runner,
  live guard.
- `api/slide-tour.js` — member-gated POST endpoint.
- `test/slide-tour.test.js` — planner, fake-Sandbox/fake-Blob handler tests,
  plus one free local render check when Pillow + ffmpeg exist.
- `docs/QUICK_SLIDE_TOUR.md` — this file.

Edited:

- `public/video.html` — "Quick Slide Tour (~$0.01)" tab + pane (EN/ES):
  upload 3–12 photos, reorder, pick 16:9 / 9:16, toggle the 3 s branded end
  slate, render, preview, download. Existing AI Listing Video flows untouched.
- `vercel.json` — `api/slide-tour.js`: `maxDuration: 120` plus
  `includeFiles: lib/assets/**` (the slate font, same as `api/video-job.js`).

## Manual test plan

1. Set `SLIDE_TOUR_SANDBOX_LIVE=1` (owner action) and deploy the branch.
2. Sign in, open `/video.html`, switch to **Quick Slide Tour**.
3. Upload 6 photos, leave 16:9, slate off → **Make my slide tour**.
   Expect a silent 1920×1080 MP4, ~15 s, smooth push/pan motion with
   cross-dissolves, preview + download working.
4. Repeat with 9:16 and the end slate on (save a brand first in **My brand**):
   expect 1080×1920 and a 3 s branded slate at the end.
5. Try 2 photos and 13 photos: both are refused with a plain message.
6. Confirm the regular **Video** tab still renders exactly as before.
