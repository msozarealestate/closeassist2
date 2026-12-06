# Lead snapshot card (stacked on the CRM, PR #5)

When a CRM person has a property address, their page shows a **Lead snapshot** card and the people list shows a compact badge:
- **Value**: an estimate or range, only from real data (below).
- **Price & listing history**: from the MLS replica, plus anything the agent typed.
- **Suggested next step**: a short instruction for the agent plus a message they could send. Copy only. **Nothing is ever sent.**

The card can be regenerated on demand ("Regenerate"), and "Template wording" switches off the AI text.

## Where the address comes from
- `person.address` (manual add, website form `propertyAddress`, CSV `Address` column, webhook/email `Property:`). The card says "Their home".
- Otherwise the open house address from the source (`Open House – <address>`). The card says "Open house they visited".
- No address = no card and no badge.

Cards are built (template wording, no AI, no cost) when a person arrives by open house sign-in, website form, webhook, CSV import (first 100 rows of an import; the rest build the first time you open the person), manual add, and when the address is edited.

## Data rules (no invented numbers)
1. **MLS replica** (`lib/mls-grid.js`, Redis `mls:l:*` / `mls:zip:*`). Empty until `MLSGRID_TOKEN` + `MLSGRID_SYNC_ZIPS` are set and a sync has run. The card never calls MLS Grid; it reads our own copy. A street-address match (`addressKey`) gives the listing history for that home:
   status, original and current list price, close price and date, days on market, and the "as of" time of the record.
   *Limits:* the replica keeps the latest record per listing and only the last ~13 months (`initialSinceDays`), and we don't select the listing date, so history lines show prices and the sale date, never invented dates.
2. **Comp-based estimate** (`lib/cma.js`, `runCma`): needs the home's living area (from the MLS record or the agent), at least 3 nearby sold/pending comps in the same ZIP (±20% size, ±1 bed, sold in the last 180 days, the home itself excluded). Labeled "Comp-based estimate · not an appraisal", with the comp count and confidence.
3. **Agent-entered** ("Add what you know about this home"): sq ft, beds, baths, year, your value range, last sold price/date. Labeled **You**. These never count as MLS data.

No data → the card says **"No MLS data yet"** with the reason (MRED not connected / address not in the synced data / no ZIP / ZIP not synced), shows no value or history, and still gives a next step.

## Next step wording
- Template (EN/ES, uses the person's language): built only from the facts above.
- Optional AI (Claude): only when signed in, a key exists, the person gave contact consent, and the agent is under their cap. It sees facts only (no email/phone). Its answer must pass `checkFollowUp` (extra allowed numbers = this card's facts): no other numbers, dates, links, phones/emails, listing claims ("price drop", "just listed"), promises, or fair-housing wording. The text to the lead may contain no numbers except the street address. Anything rejected falls back to the template (`reason: ai_rejected`).
- No consent (`No contact consent` tag): no AI call; the card says to hold outreach.
- *Known limit:* the checker verifies that figures exist in the data, not which source a figure came from. The prompt labels each figure's source and the agent reviews before copying.

## Cap and env
`LEAD_SNAPSHOT_DAILY_CAP` (default 30 AI regenerations per agent per day; owner uncapped). Names only in `.env.example`; no Vercel env was set. Data refreshes still work when the cap is hit (the next step falls back to the template). Redis counter `crm:sai:<account>:<day>`.

## API (`/api/crm`, signed in; agents only reach their own people, others return 404)
- `snapshot {id}`: returns the stored card, building it if missing or the address changed.
- `snapshotRefresh {id, ai?, property?, agent?}`: rebuilds facts; saves `property` when sent; AI wording unless `ai:false`.
- Storage: `crm:snap:<personId>` (card), `person.snap` (badge only), `person.property` (agent-entered). Deleting a person removes the card.
- List rows carry `snap` and `hasAddress` for the badge.

## Later
- Listing date and full price-change history (select `ListingContractDate` and the price-change fields from MLS Grid).
- Public-records / AVM source for values (needs a paid data provider; not in this PR).
- Show the card on the Contract-to-Close deal once PR #4 lands.
