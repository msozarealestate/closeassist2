# Real AI providers, models, and pricing (off by default)

Everything here is behind **`AI_PROVIDERS_LIVE`**. Unset or `0`, the add-ons stay the free stubs from the earlier PRs: no paid call, no credits charged, no Sandbox. Set it to `1` only after the keys below exist.

## Models (all overridable by env; defaults shown)

| Job | Env var | Default |
| --- | --- | --- |
| Writing (analyze, generate, concierge, MCP, CMA, launch kit, presentations, AI scripts, C2C status emails) | `MODEL` | `claude-sonnet-5-5` |
| Contract-to-Close contract and deadline review / extraction | `C2C_MODEL` | `claude-opus-5-5` |
| AI captions | `CAPTIONS_MODEL` | `claude-haiku-5-5` |
| Video (720p) | `VIDEO_MODEL` | `gemini-omni-1.2-flash` |
| Video backup (720p, only when `AI_PROVIDERS_LIVE=1` and the backup is enabled) | `VIDEO_BACKUP_ENABLED`, `VIDEO_BACKUP_MODEL`, `AI_GATEWAY_API_KEY` | off; model `meta/muse-video-2.0` |
| Voiceover (preset voices only) | `VOICEOVER_MODEL` | `gemini-3.8-flash-tts` |
| Virtual staging (2K) | `STAGING_MODEL`, `STAGING_IMAGE_SIZE` | `gemini-nano-banana-2.1`, `2K` |

One helper owns the IDs and the Claude request settings: `lib/ai-models.js`. The in-browser "Muse" path in `v10-work.html` uses the same default (override on one device with localStorage `ca-claude-model`).

### Claude 5.5 thinking (cost caution)
`claude-sonnet-5-5` and `claude-haiku-5-5` think by default. Thinking tokens are **billed as output** and **count against `max_tokens`**, so a 600 to 3000 token cap can be spent before any text appears. Writing jobs never needed up-front thinking, so the code sends it off, like the old models behaved:
- Sonnet 5.5 rejects `thinking:{type:"disabled"}` (400), so it gets `thinking:{type:"between_tools"}`.
- Haiku 5.5 gets `thinking:{type:"disabled"}`.
- Opus 5.5 (C2C review only) cannot turn thinking off. Official Anthropic docs (read 2026-12-06: [What's new in Claude Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/whats-new-opus-5-5) and the [Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking) table) say omit the field or send `thinking:{type:"adaptive"}` — they are equivalent. `disabled`, `between_tools`, and `enabled` all return 400. The review path sends `adaptive` and uses a 4096 `max_tokens` cap so thinking plus the JSON answer can fit. Status-email writing stays on Sonnet at 800 tokens.
- Any other model ID in `MODEL` or `C2C_MODEL` gets no `thinking` field (it could 400).
- `TEXT_THINKING=adaptive` turns the default thinking back on for the writing models. If you do, raise the `max_tokens` caps too, and expect higher output cost. For Opus 5.5 this just omits the field, which the API treats the same as `adaptive`.
- Responses are read by block type, so a leading thinking block can never be mistaken for the answer, and a reply that stops at the cap with no text is an error (the add-on charge is refunded), not an empty draft.
- Requests send `anthropic-version: 2026-10-21` (`ANTHROPIC_VERSION` overrides). No `temperature`, `top_p`, `top_k`, prefill, or thinking budget is sent (all rejected by these models).

Prices read on 2026-12-05 from vendor price trackers: Sonnet 5.5 $2 / $10 per million tokens, Haiku 5.5 $0.10 / $0.50, Opus 5.5 $4 / $20 (twice Sonnet), `claude-sonnet-4-6` $3 / $15 (still active, not retiring before Feb 17, 2027).

### Retired model IDs (do not pin these)
- Anthropic shut down Claude Sonnet 4.5 (`claude-sonnet-4-5`) on November 30, 2026. A call to that ID now fails. The replacement is `claude-sonnet-5-5` (already the default for `MODEL`).
- Google now sends Gemini Omni 1.1 Flash (`gemini-omni-1.1-flash`) requests to Omni 1.2 Flash and bills the 1.2 rate. The default for `VIDEO_MODEL` is already `gemini-omni-1.2-flash`.
- A repo-wide search on 2026-12-06 found **no production fallback or hardcoded default** still using those retired IDs. Defaults live in `lib/ai-models.js`. If a Vercel env var is pinned to a retired ID, that pin still wins over the default; leave the var unset (or set it to the current ID) so calls do not fail.

## Video backup: Meta Muse Video 2.0

Listing Video still starts on Gemini Omni. Muse is a backup, not a new default.

`lib/muse-video.js` calls Vercel AI Gateway (`POST /v4/ai/video-model/start` and `/status`) for `meta/muse-video-2.0`. It does not add the AI SDK. The key is `AI_GATEWAY_API_KEY`, sent only as `Authorization: Bearer`. The adapter accepts the same prompt, reference photos, duration, and aspect ratio the listing pipeline already sends. Clips are 720p (16:9 → 1280x720, 9:16 → 720x1280), 4–30 seconds. Gateway list price read 2026-12-17 is **$0.08 per second**. The spend guard still estimates Gemini at $0.07/s, so a fallback clip can cost about one cent more per second than the reservation.

Reference photos that would push the async start over AI Gateway's 300 KiB cap are stored in Blob first and sent as URLs. Muse only renders 720p, so a 360p preview is never sent to it (as primary or as backup).

The backup runs only when **all** of these are true:

- `AI_PROVIDERS_LIVE=1`
- `VIDEO_BACKUP_ENABLED=1` (or `VIDEO_BACKUP_MODEL=meta/muse-video-2.0`)
- the Gemini start failed because of a timeout, HTTP 429, HTTP 5xx, or another provider error (a local validation 400 is not retried)
- `AI_GATEWAY_API_KEY` is set

If the key is missing, the backup does not call the gateway. The request fails with a message that names `AI_GATEWAY_API_KEY` and does not include a key value. While `AI_PROVIDERS_LIVE` is off, Muse is never called, even if the backup flag, `VIDEO_MODEL`, and the gateway key are all set. Studio voiceover, staging, and scripts stay on their free stubs.

Set `VIDEO_MODEL=meta/muse-video-2.0` (with the live switch and the gateway key) to make Muse the primary model instead of a backup. That does nothing until the live switch is on; Gemini requests never send the Muse model id.

The job record stores `videoProvider` (`gemini`, `muse`, or `mixed`) and `model`. The public response gains `provider`, `model`, and `fallback: true` only when the clip did not come from the normal Gemini path, so existing Gemini responses stay the same shape. Leave the backup flag on until an in-flight Muse clip has been polled to completion; the poll uses the same provider that started it.

## Voiceover: Gemini TTS
`POST https://generativelanguage.googleapis.com/v1beta/interactions` (Interactions API), key in the `x-goog-api-key` header only. Preset voice names only (`lib/video-studio-config.js`). The reply is a 24 kHz mono WAV; its length is read from the header. Language is detected from the text. The narration must fit the clip (checked; refunded if it does not). The WAV is kept in Blob so the composer can lay it under the video; its address is inside the signed receipt, never sent to the page. TTS price is $9 per million audio tokens through 2026-12-31 and doubles on 2027-01-01 (25 audio tokens per second).

## Staging: Gemini image edit
Same API, photo plus the furniture-only rules, `image_size: "2K"`, and the photo's own aspect ratio. The model returns fixed pixel sizes per ratio (for example 3:2 at 2K is 2528x1696), so a staged picture cannot be the original's exact pixels. The **same-size check therefore becomes a same-shape check** for the real model (within 3%: nothing cropped, padded or stretched); photos whose shape it cannot keep are refused before any request and the charge is returned. The free stub keeps the strict same-pixel-size check. Receipts, the "Virtually staged" label, and "originals kept" are unchanged. About $0.05 per 2K picture.

## Finishing step (Vercel Sandbox + ffmpeg)
`lib/video-compose.js`. After a render succeeds, a throwaway Sandbox (2 vCPU, `persistent:false`, always stopped) runs ffmpeg to: lay the narration under the clip, burn the "Virtually staged" label into every frame when anything was staged, and add the 3 second branded end slate (text from files, never from the command line; headshot and logo only if they match the hashes in the plan). The result is stored as `composed_url`.
- A staged video's download stays **held until `composed_url` exists**. A failed finish never releases the raw file; it is recorded on the job and retried on the next poll (3 tries).
- `api/video-job.js` now allows 300 seconds because the finish runs inside a poll. The first run installs ffmpeg with apt (about 30 to 60 seconds); set `COMPOSE_SNAPSHOT_ID` to a Sandbox snapshot that already has ffmpeg to skip that.
- `@vercel/sandbox` needs Node 22.19 or newer. On Vercel it signs in with the project's OIDC token automatically (no key). Cost is about half a cent per finish.
- The label font (DejaVu Sans Bold, free license) ships in `lib/assets/`.

## Pricing: build your own (credits; the $1 credit packs are unchanged)
Nothing is bundled. The agent ticks only what they want, sees a live itemized total, and is charged only for that. **Every price lives in one place: `VIDEO_PRICES` in `lib/video-pricing.js`.** Change a number there and the server's charges, the prices and totals on the page (it reads them from `/api/video-studio` `options`), and the tests that read the config all follow. Nothing else hardcodes a price (the page has none). $1 = 1 credit.

| Item | Credits | Real cost (worst case) |
| --- | --- | --- |
| Short video, 4 / 5 / 6 / 8 / 10 / 15 s, 720p | 3 / 3.5 / 4 / 5.5 / 7 / 10.5 | about $0.28 to $1.05 |
| Full-length video, **video only**, 30 s | 22 | about $2.12 |
| Full-length video, **video only**, 45 s | 32 | about $3.17 |
| Full-length video, **video only**, 60 s | 42 | about $4.24 |
| AI voiceover (includes one free redo) | 0.5 | about 1 to 2 cents |
| Staged photo | 0.5 each (the agent picks how many) | about 5 cents |
| AI captions | 0.5 | about 1 cent |
| Story cards, ZIP download, share page, template captions, script drafts | free | none |

### Price vs. vendor cost (audit, 2026-12-06)

Omni 1.2 Flash is estimated at **$0.07 per second at 720p** (Google's published paid-tier rate; the spend cap uses this figure, in `PRICE_PER_SECOND_USD`). $1 = 1 credit. Customer-facing prices were **not** changed in this audit. 1080p is not offered, and no 1080p vendor rate is stored in the code — do not invent one.

Long videos list two cost figures: **raw** vendor dollars (Omni + $0.006 Sandbox compose per 15 s shot) and the **spend-guard reservation**, which rounds each compose run up to a whole cent.

| Offering | Resolution | Vendor cost | Price (credits) | Margin | Markup |
| --- | --- | ---: | ---: | ---: | ---: |
| 4 s clip | 720p | $0.28 | 3.00 | $2.72 | 10.7× |
| 5 s clip | 720p | $0.35 | 3.50 | $3.15 | 10.0× |
| 6 s clip | 720p | $0.42 | 4.00 | $3.58 | 9.5× |
| 8 s clip | 720p | $0.56 | 5.50 | $4.94 | 9.8× |
| 10 s clip | 720p | $0.70 | 7.00 | $6.30 | 10.0× |
| 15 s clip | 720p | $1.05 | 10.50 | $9.45 | 10.0× |
| 30 s video (2 shots) | 720p | $2.11 raw / $2.12 reserved | 22.00 | $19.89 | 10.4× |
| 45 s video (3 shots) | 720p | $3.17 raw / $3.18 reserved | 32.00 | $28.83 | 10.1× |
| 60 s video (4 shots) | 720p | $4.22 raw / $4.24 reserved | 42.00 | $37.78 | 9.9× |
| AI voiceover (60 s + one free redo) | — | about $0.05 | 0.50 | ~$0.45 | ~9×+ |
| Staged photo | 2K | $0.0504 | 0.50 | $0.45 | 9.9× |
| AI captions | — | about $0.01 | 0.50 | ~$0.49 | well above 9× |

**Recommendation:** leave customer prices as they are. Every offered length and add-on already covers Omni 1.2 cost with about a 9.5–10.7× markup, which matches the "about 10×" design from the a-la-carte pricing work. The daily spend cap already estimates at $0.07/s. The default `$5` cap still fits one 60 s video (about $4.24 reserved) with little room for add-ons; raise `VIDEO_DAILY_SPEND_CAP_USD` before selling many 45 or 60 second videos. Revisit prices only if a later Google invoice is higher than $0.07/s, or if you decide to offer 1080p after Google publishes a rate.

- **A video is one choice** (none, a short clip, or a 30 / 45 / 60 s full-length video), and it is the video only. **Each add-on is its own checkbox and can go on any video or be bought with no video at all.** With no video the page hides the clip-only cards (direction, shape, people, end slate) and shows the add-ons on their own (the voiceover then asks how long the narration should be).
- **"Full listing" preset (optional):** one button that just ticks 30 s video + voiceover + 5 staged photos + AI captions. Its price is computed from the same table, so it is exactly the sum of its parts (22 + 0.5 + 2.5 + 0.5 = 25.5), with no discount and no hidden markup. The agent can untick anything after.
- **The old forced 25 / 35 / 45 bundle is gone**: no `pack_buy`, no allowances, no pack ids in Redis (`pack_id` in a request is ignored). The pack store never shipped (it only existed in #10 with the providers off), so there is nothing to migrate.
- **How charging works** (all through `lib/billing-store.js` `debit` / `refundDebit`, so the ledger and the idempotent refund are the existing ones):
  - A **video** is debited when it starts and refunded if it fails (a short render as before; a full-length video through `lib/video-pack-job.js`).
  - Each **add-on** is debited as it is made: voiceover 0.5, each staged photo 0.5, each AI captions run 0.5. A failed one is refunded. **One that was already delivered stays delivered and paid**, even if a later video fails.
  - **Voiceover free redo:** a paid voiceover's receipt carries a one-time `rid`; the response says `free_redo.available` and hands the receipt back. Sending it as `redo_of` makes the next voiceover (any script or voice) free. The claim is a single-use Redis marker (`vstudio:vo-redo:<rid>`) that expires in 8 days, is released if the redo itself fails, belongs to the account that paid, and a redo's own receipt carries no further redo.
  - **Owner exempt.** **Nothing is charged while the providers are stubs** (`AI_PROVIDERS_LIVE` off): the page then shows a "Demo mode" note with the prices as they will be.
  - **Spend caps are unchanged:** the daily dollar cap `VIDEO_DAILY_SPEND_CAP_USD` and the per-agent add-on caps still apply on top of credits.
- Template captions and AI script drafts stay free (script drafts are still capped per day). The AI captions checkbox only unlocks the "Draft with AI" button on the Captions tab; each AI run is charged by the server.
![the order card: Full listing preset ticked, itemized total 25.5 credits](img/pricing-order-preset.png)
![no video: voiceover + 3 staged photos + AI captions on their own, 2.5 credits](img/pricing-order-no-video.png)

- The page's staged-photo count is also a limit: only that many photos can be marked for staging, so the total shown is what the agent can actually be charged (staging the same photo again is a new 0.5). Staged photo numbers go up to 10 (a full-length video takes up to 10 photos).

## Full-length video (one stitched file, bought on its own)
`lib/video-pack-job.js`, `lib/video-pack-config.js`, `lib/video-compose.js`.

1. **Shots.** 30 / 45 / 60 s = 2 / 3 / 4 Omni clips of 15 s each. Photos are split in order across the shots. Each shot after the first opens from the **last frame of the previous shot** (read with ffmpeg in a Sandbox and sent as that shot's first image), and its prompt says to continue that view, so the shots flow. If a frame can't be read twice, that shot continues from the prompt alone. `PACK_CHAIN_FRAMES=0` turns continuity off: every shot uses only its own photos and all shots render at once (faster, less continuous).
2. **Finish (one Sandbox run).** The clips are normalized (size of the first clip, 30 fps, yuv420p, H.264), joined in order with 0.4 s crossfades, ONE narration track is laid under the whole video (or silence), the **"Virtually staged" label is burned into every frame of the whole video when any photo was staged** (the stricter option; never just a segment), then the branded end slate is added once. The stitched video is 29.6 / 44.2 / 58.8 s plus the 3 s slate.
3. **Narration length.** The script and voiceover target the video (word budget for 29 / 43 / 58 s), and a real narration is refused if it would be cut off.
4. **Money.** The video's credits (22 / 32 / 42) are debited when the job starts, and nothing else is bundled in. If any shot fails, the job runs out of time (90 min), or the finish fails 3 times, **the video is refunded** (credits returned once; add-ons already delivered, such as a narration or staged pictures, stay delivered and valid for their normal window), unused spend reservations are released, and **nothing is released**. The job's `video_url` exists only when the stitched, labeled file does; single-shot addresses live only in the server-side job record. If the first shot can't start, nothing happened: the credits are returned right away. A balance that can't cover it gets a 402 with the price before anything is rendered.
5. **Spend guard.** Each shot reserves one Omni clip (15 s x $0.07) plus 1 cent for its Sandbox run up front, so a full-length video only starts if the whole video fits the daily cap. A 60 s video reserves about $4.24 against `VIDEO_DAILY_SPEND_CAP_USD` (default $5), so with the default cap one 60 s video fits per day and add-ons then compete with it: raise that cap before selling 45 and 60 second videos.

![frames from a local ffmpeg run: shot 1, mid-crossfade, shot 2, mid-crossfade, a 4:3 clip fitted to 16:9, the end slate](img/pack-stitch-frames.png)

Spend guard (real dollars, server-side only): staging 6 cents, voiceover 1 cent, script 1 cent, captions 1 cent per call (rounded up), video $0.07 per second; they share the daily dollar cap `VIDEO_DAILY_SPEND_CAP_USD`.

## Env vars to set before turning it on (names only)
Already in use: `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `KV_REST_API_URL`, `KV_REST_API_TOKEN` (or the `UPSTASH_REDIS_REST_*` pair), `BLOB_READ_WRITE_TOKEN`, `APP_SECRET`, `VIDEO_ALLOW_AGENTS`.
New: `AI_PROVIDERS_LIVE` (the switch). Optional: `MODEL`, `C2C_MODEL`, `CAPTIONS_MODEL`, `VIDEO_MODEL`, `VOICEOVER_MODEL`, `STAGING_MODEL`, `STAGING_IMAGE_SIZE`, `COMPOSE_SNAPSHOT_ID`, `PACK_CHAIN_FRAMES`, `TEXT_THINKING`, `ANTHROPIC_VERSION`.
Listing Video backup (off unless the live switch is on): `AI_GATEWAY_API_KEY`, `VIDEO_BACKUP_ENABLED`, `VIDEO_BACKUP_MODEL`. Set `VIDEO_MODEL=meta/muse-video-2.0` only to make Muse the primary video model. Do not put key values in this repo or in Vercel comments.
If `MODEL` is already pinned to an old or retired model in Vercel (for example Sonnet 4.5, shut down November 30, 2026), that pin wins over the new default and those calls will fail; remove it to get `claude-sonnet-5-5`. The same applies to `VIDEO_MODEL` if it still names Omni 1.1 Flash: set it to `gemini-omni-1.2-flash` or leave it unset.

## First live smoke test
The Gemini TTS and image **request** shapes follow the docs; the raw REST **response** shapes for audio and image output are not shown there, so the parsers accept the documented SDK shape and fail with a plain message otherwise. Do one cheap test of each (a one-sentence voiceover, one photo, one finish) before opening it to agents.
