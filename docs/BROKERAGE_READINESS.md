# Brokerage readiness: gap plan

Goal: CloseAssist good enough to sell to brokerages as their agent platform, matching and beating what large franchises give agents. Coldwell Banker's CB Desk, built on MoxiWorks tools, is the reference. Everything here is in our own words and our own design. We don't copy anyone's screens, wording, templates, or branding.

Status key: ✅ have it · 🟡 partial · ⬜ not yet

## Where we stand vs. a franchise agent desk

The descriptions of the franchise column are general, from public product pages. Verify the details before using this table in sales material.

| Capability | Franchise desk (CB Desk / MoxiWorks, general) | CloseAssist today | Plan |
|---|---|---|---|
| Contact manager / CRM | Full CRM with follow-up plans | ✅ phase 4: server CloseAssist CRM. People, timeline, smart lists, tasks/Today, action plans (drafts only), owner routing, open house QR sign-in, website form intake, webhook stub, CSV, capped AI follow-ups; FUB optional sync | Built-in texting/email, round robin, reporting (see §12) |
| CMA & listing presentation | Presentation builder with MLS comps | ✅ phase 1: CMA engine, editable adjustments, AI summary limited to real numbers, seller/buyer/tour decks, PDF, signed share links, brokerage branding. MRED data waits on the token | Photos (own copies), more templates, view tracking on share links |
| Marketing / listing launch kit | Branded flyers, social, email, ads | ✅ phase 2: Listing Launch Kit. MLS description, social set, sphere email, open house invite, flyer and postcard PDFs, QR to a single-property page, EN/ES, brokerage branding, fair-housing and no-invented-facts checks on all copy | MLS photos (own copies), print ordering, direct posting, lead capture |
| AI writing tools | Some | ✅ broad (follow-ups, objections, listings, content) | Per-agent caps, brokerage style/compliance rules |
| Transaction tools | Usually a separate vendor | ✅ net sheet, deadlines, commission, contract tools | E-sign / TMS integrations |
| Brokerage branding | Franchise brand everywhere | ✅ phase 1: one brokerage brand (name, logo, colors), agent overrides | Multi-brokerage (white label) |
| Office / team hierarchy, admin roles | Yes | ⬜ owner + agents only | See §1 |
| Broker dashboard | Yes | ⬜ | See §2 |
| Per-seat billing | Enterprise contract | 🟡 Stripe credits for add-ons | See §4 |
| SSO | Yes | ⬜ | See §6 |
| Audit log | Yes | ⬜ | See §7 |
| MLS data per brokerage | Yes | 🟡 MRED adapter (one feed per deployment) | See §8 |
| Fair-housing checks | Varies | 🟡 deterministic EN/ES checker on all Launch Kit copy (inline flags) plus prompt rules; not yet on other AI tools | See §9 |
| Bilingual (EN/ES) | Limited | ✅ throughout | Keep this as a selling point |

**Where we can win:** speed and price, full EN/ES, AI that can't make up numbers (the number guard), transaction tools in the same app, a listing video add-on, and one login for everything.

## 1. Brokerage → office → team → agent, with admin roles

- **Data model:**
  - `org:brokerage:<id>`: the brand; phase 1 already writes this as `default`.
  - `org:office:<id>` and `org:team:<id>`.
  - On each account record, add `brokerageId`, `officeId`, `teamId`, and `role`.
- **Roles:**
  - `owner`: platform.
  - `broker_admin`: the brokerage's settings, billing, and users.
  - `office_manager`: their office.
  - `team_lead`: their team's dashboard.
  - `agent`.
- **Code:** replace the `"owner"` checks with a `can(account, action, resource)` helper in `lib/`, and give it tests.
- **Migration:** existing `u_` agents go into the default brokerage as `agent`.

## 2. Broker dashboard

- Seats used and invited, agent status (active, pending, disabled), and last active.
- Usage by agent: AI runs, CMAs, presentations shared, videos, and credit spend.
- Activity for compliance: shared links (who, what, when), with revoke.
- Exports to CSV.
- Data comes from the audit log (§7) and daily counters in Redis. Use Postgres if volume grows.

## 3. White-label branding

- Phase 1 has one brand per deployment.
- Next, a brokerage per subdomain or custom domain (`brand.closesist.app`) that picks the brokerage record.
- Brokerage logo and colors appear across the app, PDFs, share pages, and emails.
- An "Agent can override colors" switch already exists.
- Optional removal of the "CloseAssist" name for top-tier plans.

## 4. Per-seat billing

- Stripe subscriptions with quantity = seats, plus metered add-ons (video credits, extra AI) on the existing credit ledger.
- Brokerage-paid or agent-paid modes. Proration when seats change, and an invoice for the broker.
- Grace period and read-only mode on failed payment. No data deletion without notice.

## 5. Per-agent AI caps

- CMA summaries already have a daily cap (`CMA_NARRATIVE_DAILY_CAP`). Listing Video has its own spend guard.
- Next: one cap service shared by every AI route (`/api/generate`, `/api/analyze`, CMA, concierge), with:
  - a brokerage default and per-agent overrides set by broker admins
  - an owner-level global ceiling
- Miguel is already sending Muse a note on daily caps. This doc aligns with that and doesn't replace it.

## 6. SSO

- Google Workspace and Microsoft Entra ID (OIDC) first, then SAML for large brokerages.
- Map SSO users to accounts by verified email domain per brokerage, with just-in-time provisioning set to `pending` or auto-`active` based on the broker setting.
- Keep password login for small offices.

## 7. Audit log

- Append-only events: logins, role changes, seat changes, share links created and revoked, MLS syncs, branding changes, and billing events.
- Each event records the actor, action, target, time, IP, and user agent.
- Redis list for recent events, plus a daily export to durable storage (Postgres or Blob). Retention: 2 years by default.

## 8. MLS data and licensing per brokerage

- Each brokerage brings its own MLS approval. MLS Grid tokens and other feeds are stored per brokerage, encrypted, and never shown back.
- One replica per brokerage and feed, and sync limits per token.
- Display rules per MLS: attribution, required disclaimers, and what clients may see.
- More adapters after MRED: other MLS Grid MLSs (same code, different `OriginatingSystemName`), then Bridge and Trestle where MLS Grid isn't used.

## 9. Fair-housing checks
- **Done in phase 2:** `lib/fair-housing.js`, a deterministic EN/ES checker for familial status, religion, race, color, and national origin, sex, disability, and Illinois age and marital status (red), plus steering and school claims (amber). It runs on every Launch Kit field, with inline explanations, and rejects AI drafts that trip it.
- **Next:** run the same checker on every AI and agent-written marketing tool (Listing Writer, social and content tools, Concierge drafts), and let the brokerage compliance contact review and extend the rules list per brokerage.

## 10. Uptime, backups, and security

- Status page and uptime checks on `/api/*`, plus error alerting.
- Redis: daily export or backups (Upstash backups on a paid plan), and a documented restore.
- Moving durable records (accounts, brokerages, audit) to Postgres before multi-brokerage launch.
- Security review: rotate keys, sensitive env vars only, dependency updates, a written incident process, and a DPA template for brokerages.

## 11. Listing Launch Kit (phase 2, built)
Shipped in the phase 2 PR (see `docs/LAUNCH_KIT.md`). From one listing (entered by hand, loaded by MLS # via MRED, or the labeled sample), the kit produces:
- the MLS description
- an Instagram, Facebook, and LinkedIn just-listed set with hashtags
- a sphere email and an open house invite
- a flyer PDF and a postcard PDF
- a QR code to a signed single-property page
- a link to Listing Video

It's all brokerage branded, in EN/ES, with fair-housing and no-invented-facts checks inline, a template fallback, and a per-agent daily AI cap (`LAUNCH_KIT_DAILY_CAP`).

Still to do for brokerages:
- MLS photos (copy MLS Grid media into our storage)
- brokerage-approved templates and layouts per office
- print-vendor ordering and direct social posting
- a lead form on the property page that feeds the CRM (the CRM intake now exists — §12)
- kit history saved server side and shown on the broker dashboard

## 12. CloseAssist CRM + Open House sign-in (phase 4, built)
Shipped in the phase 4 PR (see `docs/CRM.md`). Leads go to CloseAssist's own CRM, not FUB:
- website lead form → owner queue → broker assigns to agents; agents see only their own people
- open house QR sign-in per listing (EN/ES, branded, fair-housing-safe, consent, spam guard)
- smart lists, tasks and a Today view, action plans that create tasks + drafts (never auto-send)
- CSV import/export, dedupe by email/phone, delete removes all of a person's data
- optional per-agent FUB two-way sync (off by default; for agents already on FUB / Zillow Flex)

Still to do for brokerages:
- real sending (texts/email) with consent records and 10DLC registration
- round robin / rules routing and lead ponds
- verified Zillow / Realtor.com intake formats
- speed-to-lead and conversion reporting on the broker dashboard (§2)
- background FUB sync (server-side encrypted tokens)
- link people to Contract-to-Close deals once PR #4 lands

## Suggested order

1. Roles and hierarchy (§1), audit log (§7), and shared AI caps (§5). These are the foundations, and everything else depends on them.
2. Broker dashboard (§2) and per-seat billing (§4). These are what make it sellable.
3. SSO (§6) and white label (§3).
4. MLS per brokerage (§8), and the fair-housing checker extended to every tool (§9). The Launch Kit (§11) is done; next is MLS photos and lead capture.
5. Ongoing: uptime and backups (§10).

