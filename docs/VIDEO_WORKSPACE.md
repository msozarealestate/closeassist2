# Listing Video workspace (part 2)

Stacked on the voiceover + virtual staging PR (#8). Everything paid is stubbed behind the provider interface in `lib/video-studio-providers.js`; nothing here calls a paid service, changes Vercel settings, or implements billing.

## What's in it
| Feature | Where | Notes |
|---|---|---|
| Big workspace | `public/video.html` | Tabs: Listing, Video, Captions, Story cards, My brand, Export & share. Up to 1400 px panel on desktop with a Full screen button; full-screen on phones (<=700 px). |
| Social captions | `lib/video-captions.js`, `api/video-studio.js` (`captions`, `check_caption`) | Instagram, Facebook, X, WhatsApp, TikTok, Snapchat. Editable; every edit is checked live by the fair-housing and no-invented-facts checkers (+ a percent rule + per-platform length). AI drafts are stubbed, counted against `VIDEO_CAPTIONS_DAILY_CAP` (default 20, owner uncapped). |
| Story cards | `public/js/story-cards.mjs` | 1080x1920 Just Listed / Open House / Price Improved / Sold, drawn on a client canvas and saved as PNG. Wording comes only from listing facts. A card on a staged photo carries "Virtually staged". Sample listings carry a SAMPLE tag. |
| Branding profile | `lib/video-branding.js` (`brand_get`, `brand_set`) | Headshot, logo, two colors, contact. Saved once per agent (Redis `vbrand:<account>`), used on the cards and the video end slate. Falls back to localStorage if storage is not configured. |
| Camera moves | `MOTIONS` in `lib/video-studio-config.js`, `lib/video-prompt.js` | Per photo: auto, push-in, pan, orbit. Prompt text for the existing Gemini Omni path only. Auto leaves the prompt unchanged. |
| Honest photo fixes | `public/js/photo-fixes.mjs`, `lib/video-export.js` | Brightness +-30, exposure +-1 stop, straighten +-5 deg, sky color (off by default; only recolors pixels that are already sky-colored, needs an explicit acknowledgement). Never adds, removes, or alters anything. Original always kept; fixes are recorded in the export metadata. |
| Export pack | `public/js/zip.mjs` | Client-side ZIP: MLS-size photos (2048 px long edge), originals, captions, cards, end slate, voiceover + script, export info, README with disclosures, video when it is releasable. |
| Client share page | `public/video-share.html`, `publish` action | Public, expiring (30 days) link via the existing share store. Shows cover, facts, features, agent card, and AI / staged / narration disclosures. The video URL is read from the agent's own job server-side. A staged job without a composed (labeled) video is not published. |
| Floor-plan walkthrough | `floorplan` action | Upload slot + provider interface only. Always returns 501 `coming_soon`. |

## Honesty guarantees (code, not just UI)
- Staged clip: the raw MP4 stays held until a composer stores a labeled file. Same for share.
- Fixes: tone/level math only; `sky_color` needs `acknowledgements.sky_color`.
- `end_slate` requires a saved branding profile (`no_branding`).
- Captions/script/cards use only listing facts the agent typed.

## Phase 2 (not built)
- AI presenter / digital twin: needs the person's recorded consent and voice.
- Direct posting and scheduling to Instagram, Facebook, TikTok, YouTube: needs approved developer apps.
- Zillow / Realtor.com link import: use MLS Grid data instead.
- Build Reveal time-lapse.
- Brokerage allowances and approvals (Muse owns brokerage admin).
- Composer that muxes narration and burns the staged label + end slate into the MP4 (needs ffmpeg in a Sandbox or worker).
- Real providers: TTS (Gemini 4 Live prebuilt voices), staging (image-edit model), script/captions (Claude), floor-plan walkthrough. Confirm per-unit costs on vendor pricing pages before wiring.
- Stripe credits: hook only (`deps.credits.charge/refund`), prices undecided.
