# Listing Video add-ons: AI voiceover + "stage empty rooms"

**Status:** Draft for Muse to review. Every paid call is a **stub**. Nothing here sends a paid request, and no Vercel env var needs to change to merge it.

## What the agent sees (`/video.html`)

**AI voiceover** (toggle)
1. Type the listing facts (address, city, price, beds, baths, sq ft, features) or press **Use the sample listing** (always labeled *SAMPLE LISTING – not a real property*).
2. Pick a **preset voice** and a **narration language** (English or Spanish).
3. **Write the script from my facts** (free, built only from the facts) or **Draft with AI (demo)**.
4. **Edit the script freely.** It is re-checked as you type by the same fair-housing and no-invented-facts checkers as the Launch Kit (`lib/fair-housing.js`, `lib/listing-facts.js`), plus: no percentages, and it must fit the clip length (about 2.3 words/second EN, 2.1 ES).
5. **Create the voiceover.** A script with any flagged wording is refused (422) before any provider call or charge.

**Stage empty rooms** (toggle, then per photo)
- A plain-words panel explains it: only movable furniture and decor; never walls, floors, windows, doors, fixtures, views, or room size; never hides a defect; always labeled; original always kept.
- The agent ticks the confirmation, ticks **Stage this room** under a photo, picks the room type, and presses **Stage**.
- Each staged photo shows a **Virtually staged** badge, can be switched back to the original, and has **Download original** and **Download staged (labeled)** (the label is drawn into the downloaded image).

## Honesty rules that are enforced in code, not just in the UI

| Rule | Where |
|---|---|
| Narration states only agent-entered facts | `lib/video-script.js` `checkScript` (+ `checkFacts`, `checkFairHousing`); server re-checks before rendering |
| Staging prompt carries the never-change rules | `lib/video-staging.js` `STAGING_RULES`, `stagingPrompt` |
| Staged picture must be a real image the **same pixel size** as the original | `verifyStagedResult` (discarded + refunded otherwise) |
| Staged photos must be the exact staged picture, proven by a signed receipt | `signReceipt` / `resolveStudio`; `/api/video` returns 400 `staged_mismatch` otherwise |
| Disclosure checkbox required when any photo is staged | `resolveStudio` (400 `ack_staging`) |
| A clip with a staged photo carries a **Virtually staged** overlay for its whole length + metadata (`virtually_staged: true`, `originals_available: true`) | `lib/video-export.js` `buildStudioPlan` / `assertLabeled` |
| The raw MP4 has no burned-in label, so the download is **held** for staged clips until a composer step stores `job.studio.composed_url` | `publicJob` (`download_blocked`, `labeled`) |
| Preset voices only: no cloning, no designed voices | `lib/video-studio-config.js` `VOICES` |

## API: `POST /api/video-studio { action }`

`options`, `sample`, `script`, `check`, `voiceover`, `stage`, `plan`. Same access rule as `/api/video` (owner only until `VIDEO_ALLOW_AGENTS=1`; agents need an active account and Redis). `/api/video` accepts an optional `studio` object (`staged[]` receipts, `voiceover_receipt`, `acknowledgements.virtual_staging`) and stores the verified plan on the job. The job view then includes `export_metadata`, `finishing_plan`, `virtually_staged`.

## Caps and credits

- `VIDEO_VOICEOVER_DAILY_CAP` and `VIDEO_STAGING_DAILY_CAP`: per agent per America/Chicago day, **default 10**, owner uncapped, `0` turns the add-on off for agents. Redis keys `vstudio:<kind>:<account>:<day>`. Voiceover renders and AI script drafts are counted separately (`voiceover`, `voiceover-script`) against the same limit; past the draft cap the template script is used. A provider failure returns the allowance and the credits.
- **Stripe credits hook:** `deps.credits.charge({account, kind, units, refId})` and `.refund(...)` in `lib/video-studio-http.js` (`noopCredits` today). Prices are intentionally not defined. Back it with `lib/billing-store.js` `debit` / `refundDebit` as `api/video.js` does.

## Provider interface (all stubs by default)

`lib/video-studio-providers.js`: `generate` (script, Claude), `synthesize` (TTS), `stage` (image edit). `AI_PROVIDERS_LIVE=1` swaps in the real providers (see docs/AI_PROVIDERS.md); without it the free stubs run. (The old `VIDEO_STUDIO_LIVE` flag is retired and does nothing.)

Suggested real wiring:
- **TTS:** Gemini 4 Live / Gemini TTS with a *prebuilt* voice: `speech_config.voice_config.prebuilt_voice_config.voice_name = voice.providerVoice`, `language_code = en-US | es-US`. (No `voice_...` replicated voices, no designed voices.) Cost to confirm on Google's pricing page before wiring.
- **Staging:** an image-edit model with the `stagingPrompt` rules. Cost per image to confirm.
- **Script:** Claude, same call shape as `lib/launch-http.js`. Cents per draft.
- **Composer:** built in `lib/video-compose.js` (ffmpeg in a Vercel Sandbox; see docs/AI_PROVIDERS.md). It lays the narration, burns in the label, adds the end slate and, for 30/45/60 s full-length videos, joins the shots into one file. It runs only with `AI_PROVIDERS_LIVE=1`; until then staged downloads stay held.

## Not done / known limits

- The demo "staging" returns the original photo unchanged; the demo narration is silent audio. Real quality and the room-integrity guarantee depend on the real model; the agent still reviews every staged photo.
- Narration is a separate audio track, not yet muxed into the MP4.
- Receipts prove a staged photo is the staged result; they cannot catch an agent who submits a staged picture without marking it staged. The agent's confirmations cover that.
