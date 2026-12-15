# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev      # Start dev server at localhost:3000
npm run build    # Production build
npm run start    # Run production build
npx tsc --noEmit # Type check
```

No test runner or linter is configured — TypeScript (`strict: true`) is the primary safety net.

## Architecture

### Data Flow

The browser never calls a outreach platform directly. Two server-side routes:

```
POST /api/sync      → one client   → provider adapter → that client's MCP server
POST /api/overview  → all clients  → provider adapter per client, in parallel
POST /api/replies   → one client   → positive-reply conversations (email + LinkedIn)
GET|POST|DELETE /api/auth → restore / sign in / sign out (session cookie)
```

Both return normalized JSON. There is no LLM in this path — the adapters speak
JSON-RPC to the MCP servers themselves.

### AI assist (free open-weight models)

`src/lib/ai/llm.ts` is a provider-independent client for OpenAI-compatible
chat APIs: **Groq** (`GROQ_API_KEY`, `GROQ_MODEL`, default
`openai/gpt-oss-20b`), **OpenRouter** (`OPENROUTER_API_KEY`,
`OPENROUTER_MODEL`) and **Ollama** (`OLLAMA_BASE_URL`, `OLLAMA_MODEL`, default
`qwen2.5:3b` (no hidden reasoning, so fast on CPU); assumed at localhost only outside production, since Vercel can't
reach your machine). `AI_PROVIDERS` sets the order; a 429/5xx/timeout falls
through to the next provider. Tasks live in `src/lib/ai/tasks.ts`
(`analyzeReply`, `draftReply`) and are exposed by `POST /api/ai` (any
signed-in user, 20 requests/min each). The Positive replies drawer shows them
as **AI assist** under a thread. Lead text is passed as quoted data, never as
instructions, and nothing is ever sent automatically. Add a task by writing a
function in `tasks.ts` and a `case` in the route.

MCP URLs embed the platform API key. They are read only inside API routes, never
sent to the browser, and `redact()` in `src/lib/authorize.ts` strips *every*
configured client's URL from error messages before anything is logged or
returned.

### Providers

`src/lib/providers/` normalizes two platforms that agree on almost nothing but
the word "MCP". Before changing an adapter, know these differences:

| | Instantly | Smartlead |
|---|---|---|
| Transport | Streamable HTTP, stateless since server v2.0.0 (no `mcp-session-id`) | SSE — `GET /sse` opens a stream, server replies with a POST endpoint, responses come back on the stream matched by JSON-RPC id |
| Auth | key in URL path | key must be passed as a `smartlead_user_api_key` **argument** on every call |
| Analytics | one call returns every campaign | one call **per campaign** |
| Active | `status === 1` | `status === "ACTIVE"` |
| Counts | numbers | strings — always run through `num()` |
| Body | pure JSON | prose prefix then JSON — always run through `parseToolJson()` |
| Warmup | `stat_warmup_score` 0–100 | none; derived from inbox placement |
| Unread | yes | not exposed — `unreadCount` is undefined, and the UI shows "—" |
| Pagination | `list_campaigns` / `list_accounts` return **10 per page** by default — always page with `limit: 100` + `starting_after` | lists return everything |
| Status | 0 draft, 1 active, 2 paused, 3 completed, 4 subsequences, negatives = holds | `ACTIVE` / `PAUSED` / `COMPLETED` / `DRAFTED` / `STOPPED` |
| Daily series | `get_daily_campaign_analytics` | `get_day_wise_overall_stats` + `get_day_wise_positive_reply_stats` (last 90 days; dates are "26 Oct", mapped by position) |

`openHttpSession` never requires an `mcp-session-id`: Instantly dropped
sessions in its v2.0.0 server (Nov 2026), and requiring one broke every
Instantly sync. It echoes one back only if a server sends it. Campaigns are shown **in the platform's own order**
(the order the list endpoint returns) — `orderLikeCampaigns()` aligns analytics
to it. Never re-sort campaigns by volume or date.

**LinkedIn — HeyReach** (`heyreach.ts`, optional per client via
`CLIENT_{ID}_LINKEDIN_MCP_URL`): stateless Streamable HTTP (transport `'http'`), key in the `xMcpKey` query. `get_overall_stats`
returns lifetime `overallStats` + `byDayStats`, filterable by `campaignIds`
(one call per campaign). A HeyReach failure is reported as `linkedinError` and
never breaks the email data. `redact()` also strips the raw and decoded key.

**Rate limits and caching.** HeyReach answers short bursts with 429 (inside a
200 response, as a tool error). Three layers keep syncs clean — do not remove
them: `withRetry()` in `mcp.ts` retries transient errors (429, timeouts,
network, 5xx) with jittered backoff; `src/lib/cache.ts` `cached()` gives
single-flight + TTL + stale-on-error (email 20s TTL / 30min stale, HeyReach
5min TTL / 6h stale); and the browser keeps its last LinkedIn data if one
refresh returns `linkedinError`. HeyReach per-campaign stats run 2 at a time.

The Smartlead MCP URL may carry its key as `?smartlead_user_api_key=KEY` or as a
bare `?KEY`. `extractApiKey()` handles both; the bare form is *not* forwarded by
the server to tool calls, which is why the key is injected per call.

Adding a platform: write an adapter returning `ProviderData`, register it in
`src/lib/providers/index.ts`, and extend `ProviderId`.

### Slack alerts

`src/lib/alerts/`. Env: `SLACK_WEBHOOK_URL` (secret), `ALERTS_WEBHOOK_SECRET`,
`CRON_SECRET`.

- **Daily summary** (`/api/alerts/daily`, Vercel Cron 13:00 UTC, GET with
  `Bearer $CRON_SECRET`; admins can POST, `{preview: true}` returns it without
  posting). Yesterday (UTC) per client: sent, untouched leads (active
  campaigns), positive, out-of-office (Instantly `reply_count_automatic`,
  Smartlead "Out Of Office" category), bounces; warnings in `THRESHOLDS`.
  Smartlead's account list reports `campaign_count = 0` for every mailbox -
  sending mailboxes come from `get_campaign_email_accounts` per active campaign.
- **Positive replies in real time**: platform webhooks call
  `/api/webhooks/{instantly|smartlead|heyreach}?client=&token=`, token = HMAC of
  provider:client under `ALERTS_WEBHOOK_SECRET`. Registered by the admin
  "Connect positive-reply alerts" button (`/api/alerts/setup`), which must run
  from the live site (platforms can't reach localhost) and is idempotent by
  webhook name. Instantly subscribes to every status the dashboard counts as
  positive (interested, meeting booked/completed, closed, custom positive);
  Smartlead's webhook category list is re-synced to the current positive
  categories on every registration (`update_webhook`).
- **Claims are two-step**: a lead is claimed for 3 min (`PENDING_CLAIM_SECONDS`)
  while posting and `confirm()`ed for 180 days only after Slack accepts it, so a
  function killed mid-post never marks a lead as announced. If Slack rejects
  the blocks, `postToSlack()` sends the plain-text fallback instead; posts are
  spaced 1.1s apart. Leads with no email, profile or real name are keyed on
  their content (`anon:` hash), never on a placeholder name.
- **One message per lead**: `announcedKey()` (client + channel + lead email, or
  the linkedin.com/in/ slug for LinkedIn, name only as a last resort) is claimed in `src/lib/alerts/store.ts` before posting and
  released if Slack fails, so the platform retry can post it. The store is
  Upstash Redis over REST (`KV_REST_API_URL` / `KV_REST_API_TOKEN`) and falls
  back to process memory without it.
- **Safety net** (`/api/alerts/positive-sync`, same `CRON_SECRET` auth as the
  daily summary): reads each workspace's positive threads and posts any lead not
  yet announced. Run every 30 min by GitHub Actions
  (`.github/workflows/positive-sync.yml`, repo secret `CRON_SECRET`) because
  Vercel Hobby only allows daily crons; the daily Vercel cron calls it with
  `?register=1`, which also re-registers every client's webhooks (new clients,
  new Smartlead categories). **Requires Redis** — it refuses to run without it. The
  first run per workspace only records existing replies (no flood); replies
  older than 7 days are recorded, never posted. `APP_URL` overrides the origin
  used for webhook URLs and Slack links. `postToSlack()` retries 429/5xx.
  The sync bypasses the provider cache (`withFreshData()` in `cache.ts`), and
  reads every workspace in parallel with a 60s per-call MCP timeout
  (`withMcpTimeout()` in `mcp.ts`; pages keep 20s) because Instantly can take
  ~35s per call.
- **Plan lapsed**: when a platform refuses calls for billing reasons (402 /
  "active paid plan", `PLAN_LAPSED` in `positive.ts`) the sync posts a Slack
  warning, at most once per client and source per day (`warn:plan:*` keys).
- **AI triage in alerts**: if an AI provider is configured, each positive-reply
  alert gets a summary / intent / urgency / next step (`ai-summary.ts`, 7s
  budget, skipped on any failure). `AI_SLACK_SUMMARY=0` turns it off.
- **Alert health** (`GET /api/alerts/health`, admin): config checks, the last
  safety-net run and the last webhook registration per client, stored in Redis
  by `health.ts`; shown under the admin "Slack alerts" panel with a
  **Check now** button (POST `/api/alerts/positive-sync`).

### WhatsApp alerts

`src/lib/alerts/whatsapp.ts` sends every positive reply to WhatsApp next to
Slack, through one provider chosen by env (see `.env.example`): **CallMeBot**
(free, personal: `WHATSAPP_CALLMEBOT=number:key,…`), **Meta WhatsApp Cloud
API** (`WHATSAPP_META_*`, approved template with one `{{1}}` variable) or
**Twilio** (`TWILIO_*`). `WHATSAPP_TO` numbers get every client's alerts;
`CLIENT_{ID}_WHATSAPP_TO` (or `_WHATSAPP_CALLMEBOT`) adds a client's own.
`deliverPositive()` in `notify.ts` is the one entry point for both the
webhook route and the safety net: Slack stays primary (its failure retries the
lead); WhatsApp is best effort and sent once per lead (`wa:` + announcedKey),
or primary when Slack is not configured. Plan-lapse warnings go to the team
numbers only. Admin: **Send WhatsApp test** (`POST /api/alerts/whatsapp-test`)
and a WhatsApp line in Alert health.

### In-app alerts (bell, pop-ups, sound, desktop notifications)

The dashboard is its own alert channel, WhatsApp-Web style. `deliverPositive()`
also pushes each positive reply onto one capped Redis list (`alerts:feed`, 200
items, 30 days; `src/lib/alerts/feed.ts`), once per lead (`feed:` +
announcedKey). Plan-lapse warnings go there too, for admins only.
`GET /api/notifications` returns the newest 50 the session may see (clients:
their own positive replies; admin: everything). `src/app/notifications.tsx`
polls it (30s visible, 2 min in the background): new items pop a toast, play a
WebAudio chime (mutable), raise a desktop notification when the tab is in the
background (opt-in button), and count as unread on the bell and in the tab
title until the panel is opened (read state per user in localStorage). Needs
Redis; with only Redis configured (no Slack/WhatsApp) the feed is the primary
channel.

### Auth Model

Two roles validated against env vars only — no database:

- **Admin**: `ADMIN_USERNAME` + `ADMIN_PASSWORD` → the cross-client overview plus any single workspace
- **Client**: `CLIENT_{ID}_USERNAME` + `CLIENT_{ID}_PASSWORD` → locked to their own workspace

`getAdminCredentials()` returns `null` when the env vars are unset — there is
deliberately no default value, so a misconfigured deployment fails closed rather
than granting admin access. **Do not reintroduce a fallback.**

Sign-in is rate-limited (`src/lib/rate-limit.ts`: 5 failures per IP +
username, 25 per IP, per 15 min, in Redis) and credentials are compared in
constant time (`safeEqual`). Set `SESSION_SECRET` in production; without it
the key is derived from the credentials with scrypt. Each cookie carries a
password fingerprint (`pv`), so a password change signs that user out.

Sign-in sets a signed, httpOnly `zt_session` cookie (`src/lib/session.ts`, HMAC,
7 days); the browser never keeps the password, and a refresh restores the
session via `GET /api/auth`. The signing secret is `SESSION_SECRET` if set,
otherwise derived from every configured credential (changing a password signs
everyone out). Every data route resolves the caller from the cookie:
`authorizeClient(req, id)` pins client users to their own workspace;
`authorizeAdmin(req)` guards `/api/overview`.

### Client Configuration

Clients are discovered dynamically from env vars — zero code changes to add one:

```
CLIENT_{ID}_NAME=Display Name
CLIENT_{ID}_MCP_URL=https://mcp.instantly.ai/mcp/API_KEY
CLIENT_{ID}_USERNAME=login
CLIENT_{ID}_PASSWORD=password
CLIENT_{ID}_PROVIDER=instantly|smartlead   # optional; inferred from the host
CLIENT_{ID}_LINKEDIN_MCP_URL=https://mcp.heyreach.io/mcp?xMcpKey=KEY   # optional
```

`src/lib/clients.ts` scans `process.env` for keys matching `CLIENT_*_NAME`. The
`{ID}` segment becomes the client's internal id (lowercased). Entries missing any
required key are skipped rather than half-configured. All values are trimmed —
a stray leading space in a NAME reaches the UI otherwise.

### File Map

- `src/app/page.tsx` — all UI (`'use client'`), components co-located
- `src/app/api/auth/route.ts` — POST: validates credentials, returns role + client list
- `src/app/api/sync/route.ts` — POST: one client's workspace
- `src/app/api/overview/route.ts` — POST: admin-only, every client at once
- `src/lib/providers/mcp.ts` — both MCP transports, `parseToolJson()`, `num()`
- `src/lib/providers/{instantly,smartlead}.ts` — per-platform email adapters
- `src/lib/providers/heyreach.ts` — LinkedIn (HeyReach) adapter
- `src/lib/cache.ts` — single-flight TTL cache with stale-on-error for provider fetches
- `src/lib/session.ts` — signed session cookie
- `src/lib/providers/replies.ts` — positive-reply threads: Instantly (positive leads matched to reply emails), Smartlead (master inbox, positive categories), HeyReach (conversations auto-tagged Interested)
- `src/lib/text.ts` — email HTML to text, quoted-history stripping
- `src/app/api/replies/route.ts` — POST: one workspace's positive conversations
- `src/lib/authorize.ts` — credential checks and `redact()`
- `src/lib/clients.ts` — env-var client registry
- `src/lib/types.ts` — types shared between API routes and UI
- `src/lib/metrics.ts` — reply/bounce rate, warmup averages, sorting, `sumAnalytics()` totals

Derived metrics belong in `src/lib/metrics.ts`, not inline in a component —
`Workspace` and `AdminOverview` consume them.

One failing client must never blank the admin overview: `/api/overview` catches
per-client errors and reports them in that client's rollup.

## Design System

Matches **zutomate.com**: deep navy structure, warm pearl surfaces, orange for
action. Colors are CSS variables in `globals.css`, mirrored in
`tailwind.config.js` — always use them, never hardcode hex in new UI.

| Variable | Use |
|---|---|
| `var(--navy)` `#0d1b2e` | Top nav, hero band, login panel, client avatars |
| `var(--navy-2)` / `--navy-3` | Featured (positive-replies) stat card gradient |
| `var(--orange)` `#f26522` / `--orange-hover` | CTAs (Sign in, Try again), logo arrow, reply bars, active tab underline, live dot |
| `var(--pearl)` `#f7f5f1` | Page background (warm, as on the site) |
| `var(--surface)` / `--surface-sunken` | Cards / table headers, tracks, chips |
| `var(--ink)` / `--ink-soft` / `--ink-muted` | Navy text scale |
| `var(--on-navy*)` | Text and hairlines on navy |
| `var(--line)` / `--line-strong` | Hairlines, borders |
| `var(--green-ink)` / `--green-bright` / `--green-wash` | Positive replies, pipeline $, healthy, Active pill |
| `var(--amber-ink)` | Elevated bounce rate, below-threshold warmup |
| `var(--red-ink)` / `--red-wash` | Errors, failed sync |

Layout (modelled on StackOptimise / Northline): a navy left `Sidebar`
(logo, admin client dropdown, Workspace views — Overview / Daily activity /
Email campaigns / LinkedIn / Sending inboxes — and a Positive replies entry
that opens `RepliesDrawer`, a right slide-over with chat-style threads);
`MobileNav` replaces it below `lg`. The current client and view live in the
URL hash (`#/clientId/view`) so refresh keeps the page; each fetched workspace
is cached in state so switching back is instant, with a thin `TopProgress` bar
during refreshes and `SkeletonPage` on first load. `DailyActivity` /
`ActivityChart` are the interactive daily charts (7/30/90 days, toggleable
series, hover card, change vs previous period). No refresh button or sync timestamp — data refreshes silently every
30s. Pages open with `PageHeader`, then two `KpiRow`s: volume (sent, prospects,
replies, positive — with `Sparkline`s) and rates (reply %, positive %,
**Email:lead ratio** highlighted in orange, bounce %), each rate card carrying
a grey fraction chip. Then a `TrendChart` (bars = volume, orange line =
replies, last 30 days) and white `Panel`s. Long tables go through `TableFrame`
(12 rows + "Show all"); status filters via `FilterToggle`.

**Logo** — `Logo`: a Z whose diagonal is an orange up-right arrow,
followed by "utomate" (the construction of the zutomate.com logo, redrawn as
vectors). `tone="light"` on navy, `tone="dark"` on pearl. The favicon is
`src/app/icon.svg`. Numbers and buttons other than CTAs stay navy — orange is
for action and the brand arrow, not for figures.

**Positive replies** (Instantly opportunities / Smartlead "interested") are
always green with the `DollarBadge`; the featured stat card shows them on navy.

Fonts (same as the site): `Bricolage Grotesque` for headings and big figures
(`font-display`, weight 500–600, negative tracking), `DM Sans` for body and
labels (`--font-sans`), `DM Mono` for table numbers and emails (`--font-mono`).
Uppercase labels use DM Sans with wide letter-spacing.

## What Does Not Exist Yet

These features are planned but unbuilt — do not assume they exist:

- Add-client UI form (clients are env-var only today)
- Per-campaign drill-down or email sequence viewer
- Notifications for reply spikes or warmup score drops
- Any persistence — every sync hits the provider live, nothing is cached or stored
