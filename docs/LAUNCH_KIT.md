# Listing Launch Kit (phase 2)

`/launch-kit.html` turns one listing into a full launch-day kit, in English and/or Spanish:

| Piece | Where it shows up |
|---|---|
| MLS description (public remarks) | Editable text, copy button |
| Just-listed posts: Instagram, Facebook, LinkedIn (with hashtags) | Editable text, copy buttons |
| Email blast to the agent's sphere (subject and body) | Editable text, copy buttons |
| Open house invite | Only when an open house date is set |
| **Flyer PDF** (letter) | Brokerage header, photo, price, fact tiles, text, features, open house bar, agent block, QR code, office line, "verify" note, Equal Housing Opportunity |
| **Postcard PDF** (6 × 4.25 in, two pages) | Front: photo with headline and price. Back: details, agent, QR, postage box, address lines |
| QR code | Points to the property page (below) or to any https link the agent pastes. It also downloads as SVG |
| Single-property page `/listing.html?view=<token>` | Read-only, signed, expires in 60 days, and the creator can revoke it with `/api/present-share` `revoke`. It has call and email buttons |
| Listing video | A link to the existing `/video.html` tool. No render is started from here |

Every PDF and page uses **brokerage branding** from `/api/org` (name, tagline, logo, colors, phone, license), plus the agent's **Brand profile** (name, team, phone, email).

## Where the listing comes from
- **By hand**: the default.
- **Sample listing**: "200 Example Lane (sample), Exampleton, IL". It's labeled **"SAMPLE LISTING – not a real property"** on screen, on every PDF, and on the property page. Leaving sample mode clears it.
- **MRED by MLS #**: reuses `POST /api/cma {action:"lookup"}` from phase 1. It's only enabled when `MLSGRID_TOKEN` is set, and only for the owner or active agents. MRED fills in the facts (address, price, beds, baths, sq ft, lot, year, garage). The agent adds features and highlights.

## The honesty and fair-housing checks
Every field is checked the same way, whether it came from the AI, a template, or the agent's own edits. Edits are re-checked about 0.6 s after typing stops, and changing the listing re-checks the whole kit.

1. **Fair housing** (`lib/fair-housing.js`), English and Spanish.
   - **Red flags** (protected classes): familial status ("perfect for families", "great for kids", "adults only", "ideal para familias"), religion (places of worship as a selling point, "Christian neighborhood"), race, color, or national origin, sex ("man cave"), disability, and Illinois age and marital status ("perfect for retirees").
   - **Amber flags** (steering or unverifiable): "exclusive", "safe", "quiet", or "desirable" neighborhood ("barrio exclusivo", "zona segura"), and school-quality claims.
   - It doesn't flag property words like "family room".
2. **No invented facts** (`lib/listing-facts.js`).
   - Room counts, garage spaces, and "built in" years must match the listing exactly ("5-bedroom" when the listing says 4 is red).
   - Every other number must be one of the listing's numbers. Prices are accepted as `$389,000` or `$389K`. Phone numbers, times, URLs, and the open house date are ignored.
   - Features: about 45 common features (pool, granite, hardwood, view, "updated", "move-in ready", and so on) have English and Spanish wording. Copy may only mention a feature that appears in the agent's own features list or highlights, in either language. Place names like "Crystal Lake" don't count as features.
   - The **MLS description** also gets amber flags when it leaves out a listed feature or the bed or bath count. The AI must not drop features.
   - Promises like "won't last", "best value", or "guaranteed" are amber.
3. **Length**: amber when a field passes its soft limit. The MLS description limit is 1,000 characters; check what MRED allows.

Flags show **inline under each field**, with the offending words highlighted and an explanation in the agent's language. A summary at the top counts the red and amber flags. The agent can edit any field. PDFs ask for confirmation if the flyer or postcard text still has red flags.

## AI
- `POST /api/launch-kit {action:"generate"}` runs server side with the existing `ANTHROPIC_API_KEY` and `MODEL` (same SDK pattern as `api/generate.js`). It makes one call per language.
- The system prompt says to use only the listing's facts, gives the fair-housing rules, and asks for strict JSON.
- **Field by field**: an AI field with any fair-housing flag or a red facts flag is replaced with the template version. The UI says "AI draft replaced because of: …".
- Who can use it: the owner and **active** agents. Guests and pending agents can't; templates still work for any signed-in session.
- **Cap**: `LAUNCH_KIT_DAILY_CAP` per agent per day (default 20; each language counts as 1; America/Chicago days; Redis key `kit:ai:<account>:<day>`). The **owner is uncapped**. Past the cap, the kit falls back to templates.
- **Fallback**: with no API key, an AI error, or unreadable output, the kit is built from templates (`templateKit`), using only the listing data. The tests assert that the templates pass every check.
- No paid calls in tests. The model is stubbed.

## Files
| File | What |
|---|---|
| `public/launch-kit.html` | The tool (vanilla JS, EN/ES, standalone like `/present.html`) |
| `public/listing.html` | The public single-property page |
| `public/js/kit-pdf.mjs` | Flyer and postcard builders (pdf-lib). The same module runs in the browser and in tests |
| `public/js/kit-qr.mjs` | QR matrix and SVG (qrcode-generator) |
| `lib/fair-housing.js` | Fair-housing checker |
| `lib/listing-facts.js` | Listing model and no-invented-facts checker |
| `lib/launch-kit.js` | Templates, AI prompt, field-by-field merge, sample listing |
| `lib/launch-http.js` | Deps: the AI call and `LAUNCH_KIT_DAILY_CAP` |
| `api/launch-kit.js` | `sample`, `template`, `check`, `generate`, `publish` |
| `test/launch-kit.test.js` | 25 tests |

In the browser, pdf-lib 1.17.1 and qrcode-generator 1.4.4 load from cdnjs, the same way the app already loads pdf-lib. The tests use the same versions as **devDependencies** (`npm install` before `npm test`).

## Reused from phase 1 (PR #2)
This branch is **stacked on `feature/cma-presentations`**. It uses:
- the auth gate and Redis client (`lib/present-http.js`, `lib/present-redis.js`)
- signed share links (`lib/share-store.js`), whose `GET /api/present-share` also serves property pages
- brokerage branding (`/api/org`)
- MRED lookup (`/api/cma`)
- test fakes (`test/present-helpers.js`)

Merge PR #2 first; then this PR's diff is only the phase 2 files.

## App home tile

The **Listing Launch Kit** tile is already in both `app.html` and `public/app.html`, immediately after the CMA & Presentations tile:

```js
HOME_ICONS: present:"📑",launchkit:"🚀",
tools:      {id:"present",...},{id:"launchkit",label:c?"Kit de lanzamiento":"Listing Launch Kit",color:C.amber,run:()=>{window.location.href="/launch-kit.html"}},
```

`docs/LISTING_VIDEO.md` notes that the real build source (`v10-work.html`, `build/build.js`) is not in this public repo. PR #2's `dc443f5` says the CMA tile was ported into that source and `app.html` was rebuilt, but that commit does not change `app.html` or add `v10-work.html` (it is typo and trailing-newline fixes). This branch is merged on top of `dc443f5` and keeps the Launch Kit tile as the same two-string edit in both bundle copies.

**Before the next rebuild from `v10-work.html`**, add those same two `launchkit` edits to the source, next to the CMA (`present`) tile, then copy the rebuilt bundle to both `app.html` files. Otherwise a rebuild will drop this tile.

## Not in phase 2
- Photos from MLS media: MLS Grid media must be copied into our own storage first.
- Direct posting to social networks, email sending, and print-shop ordering.
- Lead capture on the property page.
- Saving kits server side (kits live in the browser's localStorage per account).
