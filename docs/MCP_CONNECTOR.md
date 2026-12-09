# CloseAssist inside ChatGPT and Claude (account-aware MCP connector)

Status: **draft, behind a flag.** Everything in this document is off
unless the owner sets `MCP_ACCOUNT_CONNECTOR_ENABLED` to a truthy
value (`1`, `true`, `yes`, or `on`). With the flag off, the OAuth
endpoints, the metadata handler, and the account endpoint answer 404
and `/api/mcp` behaves exactly as it did before (the original six
tools, drafting tools keyed by the caller's own Anthropic key).

**The connector URL is `https://closeassist.app/api/mcp-account`** —
the account connector's own endpoint. It is OAuth-first: any request
without a valid bearer token (including `initialize` and
`tools/list`) answers `401` with a `WWW-Authenticate` header pointing
at the resource metadata, which is what makes Claude/ChatGPT start
sign-in. The legacy `/api/mcp` endpoint is unchanged and keeps
serving the key-based tools; it is no longer the URL to give out for
account connections.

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
   `https://closeassist.app/.well-known/oauth-protected-resource/api/mcp-account`
   (the bare `/oauth-protected-resource` path answers too). These are
   **not static files**: `vercel.json` rewrites the well-known paths
   to `api/oauth-metadata.js`, which returns the JSON built by
   `lib/mcp-oauth.js` with `Content-Type: application/json` and
   `Access-Control-Allow-Origin: *` (404 when the flag is off). The
   protected-resource document names
   `https://closeassist.app/api/mcp-account` as the resource.
   `/.well-known/openid-configuration` returns the same
   authorization-server metadata — this is an OAuth-only server (no
   OpenID Connect ID tokens), and some clients probe that path first.
2. The client registers itself dynamically
   (`POST /api/oauth-register`, RFC 7591) — a public client, no
   client secret; PKCE is the proof. Registrations are rate-limited
   per IP (20/hour) and **expire after 90 days**; an expired client
   is refused at authorize and token time and must re-register.
3. The agent's browser is sent to `GET /api/oauth-authorize`, which
   validates the client, redirect URI, and PKCE challenge, then hands
   off to the consent page at `/oauth-authorize.html`.
4. On that page the agent logs in with their **existing CloseAssist
   account** (same email/password as the app) and sees an **Allow
   access** consent screen naming the client, what it can do, and —
   prominently — the **host of the redirect URI** they will be sent
   back to. Only **active** agent accounts can connect — pending or
   disabled accounts are refused, here and at every later token use;
   the page checks eligibility before showing consent and, for an
   ineligible account, shows the reason in plain words with a **Use a
   different account** button. The **owner** account can also connect,
   as itself. The shared guest login cannot.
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

Rate limits: registration — 20 per IP per hour; token endpoint — 60
requests per client per 10 minutes; account tool calls — 600 per
account per hour. Registered clients expire after 90 days.

## Add it in Claude (custom connector)

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Name: `CloseAssist`. Remote MCP server URL:
   `https://closeassist.app/api/mcp-account`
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
   `https://closeassist.app/api/mcp-account`. Authentication: **OAuth**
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

- `api/mcp-account.js` — the account connector's own MCP endpoint
  (OAuth-first; 401 + `WWW-Authenticate` before anything else; serves
  only the account tools). This is the URL for Claude/ChatGPT.
- `lib/mcp-oauth.js` — OAuth core (registration, codes, tokens,
  revocation, rate limits, metadata) + the endpoint handler factories.
- `api/oauth-register.js`, `api/oauth-authorize.js`,
  `api/oauth-token.js`, `api/oauth-revoke.js` — the endpoints.
- `api/oauth-metadata.js` — discovery metadata handler; `vercel.json`
  rewrites the four well-known paths to it (`?doc=` selects the
  document). There are no static `.well-known` files.
- `public/oauth-authorize.html` — login + "Allow access" consent page.
  Served with `X-Frame-Options: DENY` and
  `Content-Security-Policy: frame-ancestors 'none'` via the `headers`
  block in `vercel.json`, so it cannot be framed/clickjacked.
- `lib/mcp-account-tools.js` — the account tools, built on the
  existing CRM / contract-to-close / billing libraries.
- `api/mcp.js` — the legacy endpoint: registers the account tools and
  the OAuth gate when the flag is on; untouched behavior when off.
  Its account-tool 401 uses the same `WWW-Authenticate` value as
  `/api/mcp-account`.
- `test/mcp-connector.test.js` — flow, scoping, flag, annotation, and
  no-MLS tests. `test/mcp-connector-fixes.test.js` — the endpoint,
  discovery, owner, hardening, and video-length tests.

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
