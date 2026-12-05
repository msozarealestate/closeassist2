# Real AI providers, models, and pricing (off by default)

Everything here is behind **`AI_PROVIDERS_LIVE`**. Unset or `0`, the add-ons stay the free stubs from the earlier PRs: no paid call, no credits charged, no Sandbox. Set it to `1` only after the keys below exist.

## Models (all overridable by env; defaults shown)

| Job | Env var | Default |
| --- | --- | --- |
| Writing (analyze, generate, concierge, MCP, CMA, launch kit, presentations, AI scripts) | `MODEL` | `claude-sonnet-5-5` |
| AI captions | `CAPTIONS_MODEL` | `claude-haiku-5-5` |
| Video (720p) | `VIDEO_MODEL` | `gemini-omni-1.2-flash` |
| Voiceover (preset voices only) | `VOICEOVER_MODEL` | `gemini-3.8-flash-tts` |
| Virtual staging (2K) | `STAGING_MODEL`, `STAGING_IMAGE_SIZE` | `gemini-nano-banana-2.1`, `2K` |

One helper owns the IDs and the Claude request settings: `lib/ai-models.js`. The in-browser "Muse" path in `v10-work.html` uses the same default (override on one device with localStorage `ca-claude-model`).

### Claude 5.5 thinking (cost caution)
`claude-sonnet-5-5` and `claude-haiku-5-5` think by default. Thinking tokens are **billed as output** and **count against `max_tokens`**, so a 600 to 3000 token cap can be spent before any text appears. These writing jobs never needed up-front thinking, so the code sends it off, like the old models behaved:
- Sonnet 5.5 rejects `thinking:{type:"disabled"}` (400), so it gets `thinking:{type:"between_tools"}`.
- Haiku 5.5 gets `thinking:{type:"disabled"}`.
- Any other model ID in `MODEL` gets no `thinking` field (it could 400).
- `TEXT_THINKING=adaptive` turns the default thinking back on. If you do, raise the `max_tokens` caps too, and expect higher output cost.
- Responses are read by block type, so a leading thinking block can never be mistaken for the answer, and a reply that stops at the cap with no text is an error (the add-on charge is refunded), not an empty draft.
- Requests send `anthropic-version: 2026-10-21` (`ANTHROPIC_VERSION` overrides). No `temperature`, `top_p`, `top_k`, prefill, or thinking budget is sent (all rejected by these models).

Prices read on 2026-12-05: Sonnet 5.5 $2 / $10 per million tokens, Haiku 5.5 $0.10 / $0.50, `claude-sonnet-4-6` $3 / $15 (still active, not retiring before Feb 17, 2027).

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

## Pricing (credits; the $1 packs are unchanged)
| | Credits |
| --- | --- |
| Full listing pack, 30 / 45 / 60 seconds, 720p | 25 / 35 / 45 |
| Video a la carte | the existing ladder (4s = 3 ... 15s = 10.5) |
| AI voiceover | 0.5 |
| Staged photo | 0.5 each |
| AI captions | 0.5 |
| Story cards, ZIP, share page | free |

A pack includes ONE finished video of its length (30 / 45 / 60 seconds), AI voiceover (one narration for the whole video, plus one redo), 5 staged photos, 1 AI captions run, and the free extras, for 30 days. A pack makes exactly one video, so a 30 / 45 / 60 second video is only sold as a pack (a la carte videos stop at 15 seconds). Pack allowances are counters in Redis (`lib/video-pricing.js`). Rules: debit first, charge only on success (a failed add-on step returns the credit or the pack unit; **a failed pack video refunds the whole pack**, see below), owner exempt, nothing charged while the providers are stubs. Template captions and AI script drafts stay free (script drafts are still capped per day).

## Full-length pack video (one stitched file)
`lib/video-pack-job.js`, `lib/video-pack-config.js`, `lib/video-compose.js`.

1. **Shots.** 30 / 45 / 60 s = 2 / 3 / 4 Omni clips of 15 s each. Photos are split in order across the shots. Each shot after the first opens from the **last frame of the previous shot** (read with ffmpeg in a Sandbox and sent as that shot's first image), and its prompt says to continue that view, so the shots flow. If a frame can't be read twice, that shot continues from the prompt alone. `PACK_CHAIN_FRAMES=0` turns continuity off: every shot uses only its own photos and all shots render at once (faster, less continuous).
2. **Finish (one Sandbox run).** The clips are normalized (size of the first clip, 30 fps, yuv420p, H.264), joined in order with 0.4 s crossfades, ONE narration track is laid under the whole video (or silence), the **"Virtually staged" label is burned into every frame of the whole video when any photo was staged** (the stricter option; never just a segment), then the branded end slate is added once. The stitched video is 29.6 / 44.2 / 58.8 s plus the 3 s slate.
3. **Narration length.** The script and voiceover target the video (word budget for 29 / 43 / 58 s), and a real narration is refused if it would be cut off.
4. **Money.** The pack's video seconds are taken when the job starts. If any shot fails, the job runs out of time (90 min), or the finish fails 3 times, the **whole pack is refunded** (credits returned, pack voided; the narration and staged pictures already made stay valid for their normal window), unused spend reservations are released, and **nothing is released**. The job's `video_url` exists only when the stitched, labeled file does; single-shot addresses live only in the server-side job record. If the first shot can't start, nothing happened: the pack is untouched.
5. **Spend guard.** Each shot reserves one Omni clip (15 s x $0.07) plus 1 cent for its Sandbox run up front, so a pack only starts if the whole video fits the daily cap. A 60 s pack reserves about $4.24 against `VIDEO_DAILY_SPEND_CAP_USD` (default $5): raise that cap before selling 45 and 60 second packs.

![frames from a local ffmpeg run: shot 1, mid-crossfade, shot 2, mid-crossfade, a 4:3 clip fitted to 16:9, the end slate](img/pack-stitch-frames.png)

Spend guard (real dollars, server-side only): staging 6 cents, voiceover 1 cent, script 1 cent, captions 1 cent per call (rounded up), video $0.07 per second; they share the daily dollar cap `VIDEO_DAILY_SPEND_CAP_USD`.

## Env vars to set before turning it on (names only)
Already in use: `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `KV_REST_API_URL`, `KV_REST_API_TOKEN` (or the `UPSTASH_REDIS_REST_*` pair), `BLOB_READ_WRITE_TOKEN`, `APP_SECRET`, `VIDEO_ALLOW_AGENTS`.
New: `AI_PROVIDERS_LIVE` (the switch). Optional: `MODEL`, `CAPTIONS_MODEL`, `VIDEO_MODEL`, `VOICEOVER_MODEL`, `STAGING_MODEL`, `STAGING_IMAGE_SIZE`, `COMPOSE_SNAPSHOT_ID`, `PACK_CHAIN_FRAMES`, `TEXT_THINKING`, `ANTHROPIC_VERSION`.
If `MODEL` is already pinned to an old model in Vercel, that pin wins over the new default; remove it to get `claude-sonnet-5-5`.

## First live smoke test
The Gemini TTS and image **request** shapes follow the docs; the raw REST **response** shapes for audio and image output are not shown there, so the parsers accept the documented SDK shape and fail with a plain message otherwise. Do one cheap test of each (a one-sentence voiceover, one photo, one finish) before opening it to agents.
