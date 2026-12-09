# CloseAssist inside ChatGPT and Claude (account-aware MCP connector)

Status: **draft, behind a flag.** Everything in this document is off
unless the owner sets `MCP_ACCOUNT_CONNECTOR_ENABLED` to a truthy
value (`1`, `true`, `yes`, or `on`). With the flag off, the OAuth
endpoints and the account tools answer 404 and `/api/mcp` behaves
exactly as it did before (the original six tools, drafting tools keyed
by the caller's own Anthropic key).

## What this is

The original MCP server (`/api/mcp`) exposed CloseAssist's drafting
tools and calculators to any MCP client, with the caller's own
Anthropic key doing the writing. This connector adds **account
sign-in**: a CloseAssist agent connects their own account from Claude
or ChatGPT once (OAuth 2.1 with PKCE), and the assistant can then work
with *that agent's own* deals, deadlines, CRM contacts, and follow-ups.

For connected sessions there is no drafting inside CloseAssist at all:
the tools return the agent's data and the connecting model (ChatGPT or
Claude) writes the words. No Anthropic key is needed — or accepted —
for the account tools. The original key-based tools keep working
unchanged for existing setups.

**No MLS data is exposed.** No MRED / MLS Grid listings, comps, or
listing search are available through this connector in any tool.
CloseAssist does not have the MLS Grid AI Use Addendum yet; until it
does, MLS data stays out. (A deal's agent-entered MLS number is also
withheld from connector responses.)

## How sign-in works (OAuth 2.1 + PKCE)

Standard remote-connector flow, the way Claude custom connectors and
ChatGPT developer-mode apps expect it:

1. The client discovers the authorization server from
   `https://closeassist.app/.well-known/oauth-authorization-server`
   and the protected resource from
   `https://closeassist.app/.well-known/oauth-protected-resource`.
   (These are static files under `public/.well-known/`, generated from
   the builders in `lib/mcp-oauth.js`.)
2. The client registers itself dynamically
   (`POST /api/oauth-register`, RFC 7591) — a public client, no
   client secret; PKCE is the proof.
3. The agent's browser is sent to `GET /api/oauth-authorize`, which
   validates the client, redirect URI, and PKCE challenge, then hands
   off to the consent page at `/oauth-authorize.html`.
4. On that page the agent logs in with their **existing CloseAssist
   account** (same email/password as the app) and sees an **Allow
   access** consent screen naming the client and what it can do.
   Only **active** agent accounts can connect — pending or disabled
   accounts are refused, here and at every later token use.
5. Approval mints a one-time authorization code (10 minutes, PKCE
   S256). The client exchanges it at `POST /api/oauth-token` for a
   short-lived access token (1 hour) and a refresh token (30 days,
   rotated on every use).
6. Tool calls carry `Authorization: Bearer <access token>`. Every
   token is tied to exactly one account and one client; a tool can
   only read or change that account's data. Codes and tokens are
   stored in Redis **hashed** (SHA-256) — the raw secrets never touch
   storage, logs, or error messages.

Revoking:

- The client can revoke a token at `POST /api/oauth-revoke` (RFC 7009).
- The agent can disconnect everything at once: signed in with their
  normal CloseAssist app token, `POST /api/oauth-revoke` with
  `{ "action": "disconnect" }` kills every connector token for their
  account.
- Disabling the agent's account (owner action in CloseAssist) also
  cuts connector access immediately, because every token use
  re-checks the account status.
- **Known gap:** there is no in-app settings *button* for the
  disconnect yet — the button would live in the app source, which this
  draft deliberately does not edit. The API action above works today;
  the button is a small follow-up.

Rate limits: token endpoint — 60 requests per client per 10 minutes;
account tool calls — 600 per account per hour.

## Add it in Claude (custom connector)

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Name: `CloseAssist`. Remote MCP server URL:
   `https://closeassist.app/api/mcp`
3. Add it. Claude discovers the OAuth server from the well-known
   metadata, registers itself, and opens the CloseAssist sign-in page
   in your browser.
4. Log in with your CloseAssist agent account and tap **Allow
   access**. You are sent back to Claude, connected.
5. Ask for your own data: "What follow-ups do I have due today?",
   "Show my deals and their deadlines", "Add a note to Maria's
   contact." Claude will ask you to confirm before anything that
   changes data or spends credits.

## Add it in ChatGPT (developer mode)

1. In ChatGPT, go to **Settings → Connectors → Advanced** and turn on
   **Developer mode** (workspace admins may need to allow it).
2. **Create** a new app/connector. MCP server URL:
   `https://closeassist.app/api/mcp`. Authentication: **OAuth**
   (ChatGPT discovers the endpoints from the well-known metadata and
   registers itself dynamically).
3. ChatGPT opens the CloseAssist sign-in page; log in with your agent
   account and tap **Allow access**.
4. In a chat, enable the CloseAssist app from the tools menu. Tools
   that change data or spend credits are annotated as writes, so
   ChatGPT asks you to confirm before they run.

## Tools

Original tools (unchanged; drafting tools need the caller's
`x-anthropic-key` header, calculators need nothing):

| Tool | Kind |
| --- | --- |
| `draft_follow_up` | drafting (caller key) |
| `handle_objection` | drafting (caller key) |
| `draft_listing_description` | drafting (caller key) |
| `create_reel_hooks` | drafting (caller key) |
| `seller_net_sheet` | calculator |
| `contract_deadlines` | calculator |

Account tools (OAuth-connected sessions only):

| Tool | Kind | What it does |
| --- | --- | --- |
| `list_my_deals` | read | Your contract-to-close deals with deadline status + checklist progress |
| `get_deal` | read | One deal: full deadline timeline, task + document status |
| `followups_due_today` | read | CRM tasks due today or overdue, with the contact for each |
| `search_contacts` | read | Search your own CRM contacts |
| `add_note_to_contact` | **write** | Adds a note to a contact (client asks you to confirm) |
| `create_task` | **write** | Creates a follow-up task on a contact (client asks you to confirm) |
| `start_listing_video` | **write / spends credits** | Two-step: first call returns the exact credit cost and a confirmation step; nothing is charged until the user confirms in the chat and the tool is called again with `confirm: true` |

Write tools carry MCP annotations (`readOnlyHint: false`;
`start_listing_video` also `destructiveHint: true` because it spends
credits), and read tools carry `readOnlyHint: true` — that is what
makes Claude and ChatGPT prompt for confirmation.

Listing video notes: the price comes from the same price table as the
app (`lib/video-pricing.js`), and a confirmed charge goes through the
shared credit ledger. Paid AI stays **stubbed** unless the owner has
already turned `AI_PROVIDERS_LIVE` on — with providers off, a
confirmed call renders nothing and charges nothing. **Known gap:**
with providers on, the charge runs and is refunded if the render
hand-off refuses — the connector does not yet start the render job
itself, because a listing video needs the listing photos, which live
in the CloseAssist app. Wiring the render queue is a follow-up.

## Files

- `lib/mcp-oauth.js` — OAuth core (registration, codes, tokens,
  revocation, rate limits, metadata) + the endpoint handler factories.
- `api/oauth-register.js`, `api/oauth-authorize.js`,
  `api/oauth-token.js`, `api/oauth-revoke.js` — the endpoints.
- `public/oauth-authorize.html` — login + "Allow access" consent page.
- `public/.well-known/oauth-protected-resource.json`,
  `public/.well-known/oauth-authorization-server.json` — discovery
  metadata (static, so no routing changes are needed).
- `lib/mcp-account-tools.js` — the account tools, built on the
  existing CRM / contract-to-close / billing libraries.
- `api/mcp.js` — minimum edits: registers the account tools and the
  OAuth gate when the flag is on; untouched behavior when off.
- `test/mcp-connector.test.js` — flow, scoping, flag, annotation, and
  no-MLS tests.

**Routing note:** Vercel serves `public/` at the site root, so the
well-known files land on the standard paths without a `vercel.json`
change. If a future Vercel plan/config stops serving dot-directories
from `public/`, the fallback is two rewrites in `vercel.json` pointing
the well-known paths at API handlers that return the same JSON from
`lib/mcp-oauth.js`. Not done in this draft.

## Later: OpenAI's public app review

Developer mode is enough for agents connecting their own accounts.
Listing CloseAssist in OpenAI's public app directory is a separate
step that will need, at minimum:

- A published **privacy policy** URL covering what data the connector
  reads/writes and how OAuth tokens are handled (the site already has
  a privacy page; it needs a connector-specific section).
- A **support contact** and a named app owner/developer account.
- **Tool-by-tool review**: names, descriptions, and annotations are
  reviewed for accuracy — the write/spend tools must read exactly as
  they behave, including the two-step video confirmation.
- A **reviewer test account**: an active CloseAssist agent account
  seeded with sample deals/contacts so reviewers can run every tool
  without touching real data.
- Evidence that **confirmation prompts** appear for every write/spend
  tool in the ChatGPT UI.
- A decision on **data retention** wording: connected sessions return
  the agent's own CRM/deal data into the chat, so the listing copy
  must say plainly that data the user asks for is shown in their
  ChatGPT conversation.
- Claude's connector directory has a similar review; expect the same
  materials to be reusable.
