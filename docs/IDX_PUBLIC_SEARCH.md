# Public listing search (IDX) — `/homes/<agent-slug>`

**Status: OFF by default.** Every `/homes/*` page and `/api/idx` call answers
404 until `IDX_PUBLIC_ENABLED=1` is set in Vercel. Do not set it until the
MRED / MLS Grid notice of intent has been sent and acknowledged.

## What it is
- `closeassist.app/homes/miguel-soza` — search Active + Coming Soon MRED
  listings (city/ZIP, price, beds, baths, home type, status, sort), list/grid
  results, and a listing page at `/homes/miguel-soza/<MLS #>`.
- "Ask about this home" and "Schedule a showing" create or update a person in
  the built-in CRM (same dedupe as every other intake), source **Website IDX**,
  tag **Website IDX** (+ **Showing request**), the listing attached under
  `person.listings`, a reply/showing task, and an activity entry with the
  message. Leads go to the agent's CRM account (`lib/idx-agents.js`; Miguel →
  owner). Honeypot + minimum fill time + per-IP/per-page rate limits.
- Agents are configured in `lib/idx-agents.js` (slug, name, brokerage,
  public email/phone, DMCA email, CRM account).

## Where the data comes from
- Listings: the MRED replica in Redis that `/api/mls-sync` fills
  (`mls:l:<ListingKey>`, `mls:zip:<zip>`). No MLS Grid call happens on a
  visitor request. The sync now also selects `ListOfficeName`, `PublicRemarks`,
  `MlgCanUse`, `InternetEntireListingDisplayYN`, `InternetAddressDisplayYN`,
  `PhotosCount`, `PhotosChangeTimestamp`.
- Photos: copied into Vercel Blob (`idx/<ListingKey>/NN.jpg`) by the sync
  (`lib/idx-photos.js`) — never hot-linked MLS Grid MediaURLs (signed, ~1 h).
  Copies are deleted when a listing leaves the IDX set or its photos change.
  Mirroring runs on the cron when `IDX_PHOTO_SYNC=1` or `IDX_PUBLIC_ENABLED=1`;
  the owner can also POST `/api/mls-sync {action:"photos"}`.
- Existing replica records predate the new fields and stay hidden until they
  are re-synced. Owner: POST `/api/mls-sync {action:"reimport"}` restarts the
  import (records are overwritten in place over the next cron runs).
- Cron is now every 12 hours (`0 0,12 * * *`, IDX Rule 11). If the last sync
  is older than 24 hours the page shows no listings.

## Before turning it on
1. Send MRED / MLS Grid the notice of intent for this site (IDX Rule 4) and get
   your managing broker's OK (the IDX display is under the participant's control).
2. Confirm in `lib/idx-agents.js`: public phone (blank now), DMCA email.
3. Add the MLS GRID-approved IDX icon to `public/img/` and set
   `MLSGRID_LOGO_URL` in `lib/idx-page.js` (a text badge holds the slot now).
4. Set `IDX_PHOTO_SYNC=1`, run `reimport`, let a few cron runs fill fields and
   photos, then set `IDX_PUBLIC_ENABLED=1`.
