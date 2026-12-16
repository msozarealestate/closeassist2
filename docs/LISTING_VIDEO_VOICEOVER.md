# ElevenLabs AI voiceover for Listing Video

Optional AI narration voiced by ElevenLabs, added on top of the existing
voiceover flow (script drafting EN/ES, editable script, fair-housing /
no-invented-facts checks, receipts, daily cap, credits, free redo,
too-long refusal, composer muxing). Nothing about that flow is duplicated.

## Turning it on (Miguel's decisions)

All three must be true for an ElevenLabs voice to actually render:

1. `LISTING_VIDEO_VOICEOVER_ENABLED=1` (off by default; only `1`/`true` counts)
2. `AI_PROVIDERS_LIVE=1` (the existing master switch for real providers)
3. `ELEVENLABS_API_KEY` set in Vercel (server-side only; never sent to the
   browser, never logged)

With the flag off, `options` does not advertise ElevenLabs voices and the
page and API behave exactly as before. With the flag on but providers
stubbed (`AI_PROVIDERS_LIVE` off), the free silent stub still runs and no
ElevenLabs call is made. With the flag on, providers live, and no key, the
picker says "ElevenLabs voiceover is not configured" (EN/ES) and the
endpoint answers 503 `voiceover_not_configured` before the daily cap or any
charge — nothing is sent or charged. The existing Gemini voices keep
working either way.

Any live paid smoke test needs Miguel's explicit "Make it" first.

## Model and voices

- Model: `eleven_multilingual_v2` via
  `POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}?output_format=mp3_44100_128`
  with the `xi-api-key` header. ElevenLabs' docs (checked Dec 16, 2026)
  describe Multilingual v2 as their most life-like model, best for
  voiceovers, covering English and Spanish among 29 languages. The
  language is inferred from the script text: `language_code` is not
  supported on multilingual_v2, so it is deliberately not sent.
  Sources: ElevenLabs language-support doc
  (elevenlabs.docs.buildwithfern.com) and the Create speech API reference.
- Curated preset voices (classic ElevenLabs premade voices; ids
  cross-checked Dec 2026 against published premade lists — the live source
  of truth is the account's `/v2/voices` list):
  - Warm — Rachel `21m00Tcm4TlvDq8ikWAM`
  - Clear — Adam `pNInz6obpgDQGcFmaJgB`
  - Friendly — Bella `EXAVITQu4vr4xnSDxMaL`
  - Calm — Antoni `ErXwobaYiN019PkySvjV`
  Provider voice ids stay server-side; the page only sees CloseAssist ids
  (`el-warm`, `el-clear`, `el-friendly`, `el-calm`) and EN/ES labels.
- Presets only. No voice cloning, no uploaded voices. A custom voice id
  field exists behind the `CUSTOM_VOICE_ID_ENABLED` constant (off) in
  `lib/elevenlabs-tts.js`; while off, a custom id is rejected with 400
  before any provider call.

## Script, price, labels

- Scripts are drafted from the listing facts and timed to the actual video
  length the agent picked (8/15 s clips; 30/45/60 s packs use the stitched
  narration target), in English or Spanish, and stay editable before
  "Create the voiceover". All existing honesty and fair-housing checks
  apply; a flagged script is refused before any provider call or charge.
- Price unchanged: `VIDEO_PRICES.voiceover` (0.5 credits today, one free
  redo included), shown from the server. No price was changed in this PR.
- The "AI-generated narration" label (`VOICEOVER_LABEL`) and the existing
  AI disclosure stay wherever they appear today.

## Audio handling

- Narration MP3 is stored in Blob like today's WAV (`.mp3` extension by
  mime) and carried in the signed voiceover receipt; the composer lays it
  under single clips and stitched packs through the existing
  `compose_inputs.narration_url` path. ffmpeg sniffs the file content, so
  MP3 needs no composer format change.
- With the flag on, the composer levels narration to about **-16 LUFS**
  integrated, true peak no higher than **-1.5 dBTP**
  (`loudnorm=I=-16:TP=-1.5:LRA=11`), then pads with silence. A short
  narration never cuts the video and the voice is never sped up. The
  model's own sound is replaced by the narration, as today.
- Duration is measured by walking the MP3 frames (no ffprobe needed); if
  that fails, the word-count estimate is used and flagged
  `durationEstimated`. Narration longer than the video + 0.5 s is refused
  and refunded, same as today.

## Previews

When the agent made a voiceover and the flag is on:

- Stitched 30/45/60 s previews pass the narration into the stitch, so the
  draft plays with narration (leveled the same way).
- Single-clip previews are not composed, so the narration URL rides
  alongside the preview (`narration_url` + label) and the page plays it in
  sync with the draft player.
- Previews without a voiceover are unchanged. Previews stay labeled
  "Preview, 360p draft", download-blocked, and never become deliverables.
  No paid step is added.

## Errors and safety

- Timeouts (60 s) and provider errors map to clear messages; the API key,
  request headers, and raw provider error bodies are never logged,
  returned, or echoed. 401/403 from ElevenLabs reads as
  `voiceover_not_configured`; 429 as `provider_rate_limited`.
- Credits: charged once at the existing voiceover price, one free redo,
  refunded once on provider failure; owner exempt; nothing charged with
  stubs. The daily cap and spend guard apply exactly as before.
