# Chef LMT Dashboard

A personal and business dashboard for each person at Chef LMT Foods (with Bran-Zan and Valley Food Storage), and the data home for their AI agent. Steven's agent is **Fred**. Personal comes first; business windows are already in.

**Personal data has no database.** It lives in this GitHub repo, on a separate **`data`** branch, encrypted.
**Valley Food Storage's business data** (Fulfil is Valley's system of record) is synced into Postgres (Neon). See *Valley data* below. Chef LMT corporate finance stays in QuickBooks.

## How it works

1. **Agents** sign in to Steven's accounts (Outlook, Gmail, Yahoo, texts, calendars, contacts, Fulfil…) and push what they find to the dashboard with an agent key, keeping it updated.
2. **The dashboard** shows it: Messages, Calendar, Contacts, Family & personal, Priority inbox, To-dos, Files, Key accounts, metrics, the integration-plan pilots, and an approvals queue.
3. **Claude** connects through the **MCP server** as Steven's agent. It can read everything on his dashboard, and it writes its work back: the morning brief, priority flags with draft replies, and to-dos.
4. **Approve before acting:** anything sent, accepted, declined or archived under Steven's name waits for his OK. Then the agent that owns that account carries it out.

### Encryption: Steven's password unlocks Steven's data

- **One locked file per person:** each person's data is one encrypted file, `users/<name>/data.enc` on the `data` branch, locked with that person's own key.
- **The password guards the key:** that key is sealed with the person's password. Without the password, the repo holds only scrambled bytes. That includes admins and GitHub.
- **Agents can drop off, not read:** they lock new data with the person's *public* key into `users/<name>/inbox/`. They can add data but never read it. The inbox is merged in the next time the person, or Claude on their behalf, opens their data.
- **Signed in:** while someone is signed in, their key is kept sealed with their browser cookie.
- **Claude:** when they connect Claude, the key is sealed with Claude's token, so scheduled routines work while they're away.
- **Changing the password** re-seals the same key, so everything stays readable.
- **A lost password can't be recovered.** That's the trade-off of this design.

## The first two accounts

On first start the site creates **`steven`** (with Fred and his sources: Outlook, Teams, SharePoint, Gmail, Yahoo, Google Calendar, iCloud Calendar, Apple Contacts, Claude Meetings, Fulfil; key accounts Nathan's, Smithfield, Monogram and Fillo Factory; access to Valley data) and **`josh`** (admin). Their passwords were handed over privately. The code holds only one-way hashes (`src/accounts.js`). Each person's encryption keys are made from their password the first time they sign in, so **agents can only send Steven data after he has signed in once.**

## Valley data (Fulfil → Postgres)

The server syncs Valley's Fulfil data into a Postgres schema called `valley` (`src/finance/`):
- **What:** sales orders and lines, customer shipments and returns, receipts, stock moves, purchase orders and lines, customer and supplier invoices and lines, payments, bank statements, journal entries and items, accounts, periods, budgets, products, locations and parties (`src/finance/models.js`). Addresses, emails and phone numbers are **not** fetched.
- **History:** from `FULFIL_BACKFILL_FROM` (default 2026-07-01), plus every still-open order, invoice, PO and shipment regardless of date, plus opening account balances the day before.
- **Schedule (Vercel Cron, `vercel.json`):** `fulfil-sync` every 10 minutes (changes since the last run; the first runs are the backfill, checkpointed page by page), `fulfil-nightly` at 07:00 UTC (account balances, inventory on hand and value, AR/AP aging), `fulfil-weekly` Sundays 08:30 UTC (removes records deleted in Fulfil in the last 45 days).
- **Adapts to the instance:** a field is skipped only when Fulfil answers 400/404 naming it (any other error leaves the field list alone), and every field is re-checked after the nightly job; a field that starts working is fetched again for all records. Optional models the instance doesn't have are marked unavailable. **Admin → Valley sync** shows progress and problems, never figures.
- **One company:** the Fulfil instance holds several companies (Holdings, FFS, VFS, AS, HRL, ND, CFH). Every page, tool and balance counts only Valley's invoices, orders, POs, accounts and journal items: the company set in `VALLEY_COMPANY_ID`, else the one named "Valley Food Storage" (`src/finance/company.js`). If neither works, pages say the figures combine every company. Rows Fulfil gives no company (journal items here, older rows) are placed from their account's chart (VFS-named accounts, or ids in the optional `VALLEY_ACCOUNT_IDS`), their journal entry, or their invoice lines; rows that still can't be placed are left out and the pages say how many. This runs on deploy and after each sync.
- **Open amounts:** open receivables and payables use Fulfil's amount to pay (or residual); else the invoice's unreconciled receivable/payable journal lines; else, for posted invoices from the last 12 months only, the full total, marked "estimate". Older posted invoices with none of these are not counted; they show separately as "unverified older balances". Open invoices are read again nightly so a stale state (paid long ago) is corrected. Due dates fall back to the journal entry's maturity date, then the invoice date.
- **History reload:** when the requested field list changes (a new code version), the next 10-minute sync re-checks fields and refetches history once. Admin → Valley sync → "Re-sync history now" does it immediately. A field Fulfil rejects mid-sync (`Fulfil said 400: <field>`) is skipped and the run carries on.
- **Balances:** Fulfil ignores the date and fiscal-year context on balance reads, so only today's balances are read (nightly). Any earlier date is rolled back from them with the synced journal items (balance at D = today's balance − items dated after D). Dates before the synced history have no data.
- **Unclosed years:** Fulfil's fiscal years 2022-2025 were never closed, so their profit never moved to retained earnings and the raw balances don't balance. The balance sheet shows that difference as "Prior-year earnings not closed to retained earnings (from Fulfil)" under equity, with a note; it drops to $0 once the accountant closes the years.
- **Stock scope:** Fulfil returns the same company-wide stock for every warehouse, so inventory at cost is labelled "All companies in Fulfil (not Valley-only)".
- **Models Fulfil won't serve** (account.journal, account.statement(.line), account.payment on this instance) are marked "not available from Fulfil" in Admin → Valley sync, checked once a day, and not counted as sync failures. Cash is tagged as possibly stale because bank activity isn't available.
- **Inventory check:** the ledger page flags a gap of over 25% (and $25,000) between the inventory accounts and stock on hand at cost, instead of passing the ledger figure off as an asset value.
- **Journal coverage:** Fulfil's journal has invoice, stock and Amazon entries only. Bank activity, payroll and bill payments aren't posted there, so cash movement, operating expenses and net income are incomplete (the cash and ledger pages say so).

**Privacy**
- Credentials live only in Vercel environment variables. The database connection always uses verified TLS (plaintext is allowed only to localhost).
- Customer and supplier names, customer PO references, line descriptions, journal memos and budget payloads are encrypted (AES-256-GCM, `FINANCE_ENCRYPTION_KEY`) before they reach the database. Amounts, dates and ids are stored in the clear so they can be totalled.
- Every Valley route and MCP tool requires a signed-in account with Valley access: admins, people granted it (**Admin → Valley data → Grant**; Steven has it), or a read-only agent account. Agent accounts get the MCP tools only, not the web pages. Cron routes need `CRON_SECRET` and return no figures.
- Nothing from Fulfil is written to the repo or printed in logs; stored and logged errors are stripped of quoted values. Page responses are `Cache-Control: no-store`.

**Pages** (`/valley`, top bar → **Valley**): Overview, Receivables, Sales, Margin & COGS, Payables, Cash & 13-week forecast, Inventory, Purchasing, Budget vs actual, Ledger (income statement, balance sheet, reconciliation checks). One period filter (this month, 3, 5 or 12 months, all history, custom) that every period figure follows: headline sales, orders and purchases (against the same days a month or months earlier), what was invoiced or billed in the period and how much is still open, cash in and out, purchasing totals, the income statement and the balance sheet (as of the period end, with current-year earnings). Figures that only exist for today (open receivables and payables and their aging, cash today, open orders, inventory on hand) sit under an "as of today" heading; every chart has a hover tooltip and a **Table** view. Data comes from `GET /api/valley/:section` (`src/finance/pages.js`).

**My dashboard** (`/my`): headline numbers (meetings, priority mail, reminders, approvals, plus Valley revenue, cash, receivables and bills due for finance users), a card per key account (Steven: Nathan's, Smithfield, Monogram, Fillo Factory) with the latest account note and recent mentions, "Needs <name>" (the Valley exceptions in `src/finance/exceptions.js`, thresholds at the top of that file), the 13-week cash outlook and Valley's last five months. Key-account financials are in QuickBooks (Chef LMT), so a card shows Valley figures only when a Valley customer's name matches.

**Account categories:** the statements, cash, COGS and forecast need to know which ledger accounts are cash, AR, revenue, COGS and so on. Until someone sets them in **Admin → Valley accounts**, each account is guessed from its Fulfil kind/type, name and number. While any account in use is still a guess, the cash, balance-sheet, ledger, margin/net-income, cash-forecast and month-end AR/AP figures are labelled **Estimate - account mapping not confirmed** on `/valley`, `/my`, the dashboard and in every MCP answer (`account_mapping`). Invoice-based figures (sales, open invoices, aging) don't depend on the mapping.

**Inventory** is counted once for the company. The nightly snapshot asks Fulfil for each warehouse; when every warehouse comes back with identical stock (Fulfil ignoring the location filter), the per-warehouse breakdown is shown as not available instead of being added up (`per_warehouse` in the API, views `valley.v_inventory_company` and `valley.v_inventory_status`).

**Budget vs actual** shows "No budget entered in Fulfil yet" until a budget with amounts covers today.

**MCP tools** (read-only): `valley_overview`, `valley_sales`, `valley_open_orders`, `valley_receivables`, `valley_payables`, `valley_purchasing`, `valley_inventory`, `valley_customers`, `valley_customer`, `valley_ledger`, `valley_margin`, `valley_cash_forecast`, `valley_budget`, `valley_statements`, `valley_needs_attention`, `valley_data_status`, plus records: `valley_orders`, `valley_invoices` (customer or supplier side), `valley_purchase_orders`, `valley_suppliers` (a number returns the document with its lines), and `valley_dashboard_page` (everything a `/valley` page shows).

### Read-only agents (Fred, Valley Agent)

An agent account is a login for an assistant. Over MCP it sees **only** the read-only Valley tools: no personal data, no write tools, no sources or agent keys. Create one in **Admin → Add a person** with **Account type: Read-only agent** (name `Fred`, username `fred`; name `Valley Agent`, username `valley-agent`) and a one-time password. Then connect it either way:
- **Claude apps (web, desktop, phone):** Settings → Connectors → **Add custom connector** → URL `https://<your-site>/mcp` → **Connect**, sign in **as the agent account**, click **Allow**.
- **Claude Code or an API agent:** sign in to the site as the agent account → **Settings → Connect Claude → Create token**, then
  `claude mcp add --transport http valley https://<your-site>/mcp --header "Authorization: Bearer cc_pt_…"`

Revoke a token in the agent's Settings, or cut the agent off entirely with **Admin → Disable**.

### Operator commands

With the same variables in a local `.env` (never committed): `npm run db:migrate`, `npm run fulfil:probe` (checks the token and which models/fields the instance has, with record counts), `npm run fulfil:backfill` (runs the sync until the backfill is done, then the nightly job), `npm run fulfil:status`.

## Deploy on Vercel

1. Import this repo in Vercel. Framework preset: **Other**. No build command.
2. Create a GitHub token so the site can save to the repo:
   - github.com → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
   - **Repository access:** Only select repositories → `cheflmt`
   - **Permissions:** Repository permissions → **Contents: Read and write**
3. In Vercel: **Settings → Environment Variables →** add `GITHUB_TOKEN` with that token, then **Deployments → Redeploy**.
4. Open `https://<your-site>/api/health`. It should say `"ok": true`. Then sign in.
5. For Connect a source and the news job: add `SOURCE_CREDENTIALS_KEY` (32 random bytes: `openssl rand -hex 32`) and, when ready, the Google/Microsoft OAuth app settings and `SOURCE_FORWARDING_ADDRESS` (see `.env.example`). `CRON_SECRET` (below) also runs the news job.
6. For Valley data: add the **Neon** integration (Vercel → Storage / Marketplace → Neon → connect it to this project; it sets `DATABASE_URL`), then add `FINANCE_ENCRYPTION_KEY`, `FULFIL_SUBDOMAIN`, `FULFIL_API_KEY` and `CRON_SECRET` (see `.env.example`) and redeploy. The `valley` schema is created or upgraded on every deploy by the build step (`vercel-build` → `scripts/migrate-on-deploy.js`; the build log shows "Valley schema: up to date"). If a Build Command override is set in Vercel → Settings → Build and Deployment, clear it so this step runs; the cron sync and the first Valley page load also create the schema.

Pushes to the `data` branch don't trigger deployments (`vercel.json`).

## Adding a person

**Admin → Add a person:** username, name, agent name, timezone and a one-time password. They start from the company template with nobody else's data. Then they:
1. sign in,
2. pick their windows (**Customize**),
3. add their sources and agent keys (**Settings → Sources & agents**),
4. connect Claude (**Settings → Connect Claude**),
5. and schedule their routines (**Settings → Routines**).

## Adding a source and an agent

The live site is **https://cheflmt-j2y9.vercel.app** (agents push to `https://cheflmt-j2y9.vercel.app/api/agent/...`).

1. **Settings → Sources & agents → Add a source**, marked work or personal. Every person seeded from the template already has these (new ones are added by slug, never renamed):

| Slug | Source | Scope | Usually pushes |
|---|---|---|---|
| `outlook-work` | Microsoft 365 / Outlook (work) | work | `email`, `contact` |
| `outlook-calendar` | Outlook calendar (work) | work | `event` |
| `teams` | Teams | work | `message`, `meeting` |
| `sharepoint` | SharePoint files | work | `doc`, files |
| `gmail` | Gmail (personal) | personal | `email`, `contact` |
| `yahoo` | Yahoo Mail (personal) | personal | `email` |
| `google-calendar` | Google Calendar | personal | `event` |
| `icloud-calendar` | iCloud / Apple Calendar | personal | `event`, `reminder` |
| `marlowe-family-calendar` | Marlowe Family calendar | personal | `event` (`data.calendar_name`) |
| `apple-contacts` | Apple Contacts | personal | `contact` |
| `imessage` | Messages (iMessage and SMS) | personal | `message` |
| `voicemail` | Voicemail transcripts | work | `voicemail` |
| `linkedin` | LinkedIn notification emails | work | `linkedin` |
| `mac-files` | Files from the Mac | personal | files |
| `news` | Industry and commodity news | work | `news` |
| `claude-meetings` | Claude Meetings | work | `meeting` |
| `fulfil` | Fulfil ERP (Valley Food Storage) | work | `metric` |

   **Yahoo rule:** Yahoo mail is always saved with `"connector": "yahoo"`, including mail Yahoo forwards into Gmail (Claude's sync routine files those under `yahoo`, not `gmail`), so it stays labeled as Yahoo.

2. **Agent keys:** name the agent, tick the sources it may write to (one is fine, e.g. only `imessage` for the Mac helper), and give it the `cc_ak_…` key (shown once; revocable). A key can't write to a source it wasn't given (403). For the Mac Messages helper, **Connect → Messages on a Mac** makes an `imessage`-only key per Mac.
3. The agent pushes. Re-sending the same `external_id` updates instead of duplicating; `"archived": true` archives the row (it is kept, never deleted):

```http
POST https://cheflmt-j2y9.vercel.app/api/agent/items
Authorization: Bearer cc_ak_…
Content-Type: application/json

{ "connector": "imessage",
  "cursor": "chat.db rowid 120345",
  "items": [ { "kind": "message", "external_id": "p:+15555550101/8F2C…", "title": "Text", "author": "Emma",
               "occurred_at": "2026-12-04T13:05:00Z", "body": "Pickup at 5?",
               "data": { "direction": "in", "thread_id": "chat-7", "from_handle": "+15555550101", "is_group": false, "service": "iMessage" } } ] }
```

`cursor` (optional, up to 500 characters) is where the agent got to in its source: a sync token, a last-seen id or date. It is stored with the source so the agent can resume after a restart (`GET /api/agent/whoami` returns it). **Never put a password, key or token in it**; values that look like one are refused. `POST /api/agent/status` takes a `cursor` too.

| `kind` | Shows in | Recommended fields (checked lightly; other fields are kept as sent) |
|---|---|---|
| `email` | Messages, Priority inbox, Waiting on | `data.direction` (`in`/`out`), `unread`, `thread_id`, `from_email`, `to` |
| `message` | Messages | iMessage, SMS, Teams: `author`, `body`; `data.direction`, `thread_id`, `from_handle`, `is_group`, `service`, `unread` |
| `voicemail` | Messages | `author`, `body` (transcript) |
| `linkedin` | Messages | LinkedIn notification emails: `title`, `body` |
| `event` | Calendar, Family & personal | `starts_at`, `ends_at`; `data.calendar_name`, `location`, `attendees` (list), `all_day`, `family_member` |
| `meeting` | Meetings follow-up, Calendar | `starts_at`, `body`; `data.action_items: [{title, owner, due}]` |
| `contact` | Contacts | `title` (name); `data.emails` (list), `phones` (list), `company`, `group`, `tags` |
| `reminder` | To-dos (one list; each reminder becomes one to-do) | `title`, `starts_at` (due); `status: "completed"` closes it |
| `news` | Industry news | `title`, `body` (summary); `data.topic`, `url`; `external_id` = the url |
| `travel`, `home`, `note` | Family & personal (when `scope` is `personal`) | `title`, `starts_at` |
| `metric` | Dashboard Central | `data.name`, `value`, `unit`, `group` |
| `account` | Key accounts | `status`, `body`; `data.account` |
| `inventory` | Cold storage inventory (Pilot 1) | `data.sku`, `location`, `on_hand`, `reorder_point`, `oldest_lot_date` |
| `deduction` | Deductions (Pilot 2) | `data.retailer`, `amount`, `invoice`, `recommendation` |

Other agent endpoints:
- `GET /api/agent/whoami`: the person and the sources this key can write to, each with `status`, `last_push_at`, `push_count` and `cursor`.
- `POST /api/agent/files`: send a file as the raw body, with headers `X-Filename` and `X-Connector` (up to 4 MB).
- `POST /api/agent/status`: report a source's health (`{connector, status: healthy|error|paused, message, cursor}`).
- `GET /api/agent/actions`: approved actions waiting for this agent to carry out.
- `POST /api/agent/actions/:id/result`: report that an action is done (`{ok, detail}`).
- `POST /api/agent/approvals`: propose something for the person to approve.
- `POST /api/agent/briefs`: save a summary to their dashboard.

Agents never hold anyone's password: what they push is sealed to the person's public key and dropped in `users/<name>/inbox/`. There is no hard-delete path for items, contacts, messages, files or to-dos: "remove" archives.

### To-dos

Communication Central is the to-do list of record. The To-dos window adds, completes and re-dates to-dos inline and shows work or personal on each. Reminders pushed by sources (`kind: "reminder"`) are mirrored onto the same list, one to-do per reminder; a later change at the source carries over, and the person's own edits stay until the source changes that field again.

### Industry news (weekday mornings)

`/api/cron/news` runs on weekdays at `30 11 * * 1-5` (Vercel Cron is UTC: 6:30am Eastern in winter, 7:30am in summer). It needs `CRON_SECRET`, like the Fulfil jobs. It reads the public RSS feeds listed in `NEWS_FEEDS` in `src/news.js` (pork and beef markets, USDA releases, food-industry news and the watch list: Nathan's, Smithfield, Monogram, Fillo Factory; edit the list there), keeps 5 to 10 headlines (watch-list hits first) and files them as `kind: "news"` with `external_id` = the url for every person with a `news` source who has signed in once. A feed that fails is skipped and named in the source's status; the job only reports an error when every feed fails. No paid news API is used. Claude's news routine saves to the same source with the same `external_id`, so stories don't duplicate.

### Connect a source (`/connect`)

Signed-in people link accounts on **Connect** (read-only agent logins can't open it):

- **Apple iCloud** (calendar, Marlowe Family calendar, contacts) and **Yahoo**: email + an app-specific password. **Test connection** runs one CalDAV `PROPFIND` against `caldav.icloud.com` (Apple) or an IMAP login/logout (Yahoo) and reports only success or failure.
- **Gmail + Google Calendar** and **Microsoft 365** (Outlook, Teams, SharePoint): **Sign in with…** using read-only scopes. Shown as "Coming soon" until the OAuth app is registered (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`/`MICROSOFT_CLIENT_SECRET`). Redirect URIs to register: `https://cheflmt-j2y9.vercel.app/api/connect/google/callback` and `…/api/connect/microsoft/callback`.
- **Voicemail and LinkedIn**: shows the forwarding address (`SOURCE_FORWARDING_ADDRESS`), or "Setup needed".
- **Messages on a Mac**: one `imessage`-only key per Mac, shown once.

Passwords and refresh tokens are encrypted with AES-256-GCM under a key derived from `SOURCE_CREDENTIALS_KEY` (bound to the person and provider) and stored only as ciphertext (`users/<name>/sources/<provider>.enc`). They are never returned to the browser, logged, or shown to Claude or agents; those see connection status only (MCP `list_source_status`). Without a valid `SOURCE_CREDENTIALS_KEY` the page says "Setup needed" and refuses to save. Every connect, replace and disconnect is written to the person's connection history (who, source, when; no secret).

## Connecting Claude (MCP)

The endpoint is `https://<your-site>/mcp`.
- **Claude apps (web, desktop, phone):** Settings → Connectors → **Add custom connector** → name it *Fred* → paste the URL → **Connect**, then sign in and click **Allow**.
- **Claude Code:** in the dashboard, **Settings → Connect Claude → Create token**, then run the `claude mcp add …` command shown there.

**What Claude can do:**
- **Fill the dashboard from his other accounts:** `save_items`. Claude reads Outlook, Teams, Gmail (plus Yahoo forwarded into it), Google Calendar, Claude Meetings, Fulfil and, on the Mac, Calendar/iCloud, Messages, Contacts and files, then saves what it finds. Saving the same item again updates it, so nothing is duplicated.
- **Read:** search, messages, calendar, contacts, personal & family, priority inbox, to-dos, meetings, waiting-on, key accounts, projects, news, Company Pulse, business metrics, files, brief, approvals.
- **Write back:** `save_brief` (morning brief, meeting prep, Company Pulse, weekly review), `flag_email`, `mark_triaged`, `add_todo`, `complete_todo`, `set_vip`, `set_windows` ("replace Valley with Key accounts").
- **Ask for approval** (nothing happens until the person says yes): `draft_reply`, `draft_text`, `propose_calendar_action` (book, move, cancel, accept, decline), `propose_inbox_action` (junk, unsubscribe), `propose_contact_cleanup`.
- **Carry out what was approved:** `take_approved_actions`, then `report_action_result`, using Claude's own connectors. Agents can pick up the same approved actions instead.

**Routines.** Each person schedules these in Claude; copy them from **Settings → Routines**:
- Sync my accounts (hourly)
- Morning brief (6am)
- Meeting prep (7am)
- Industry news
- Company Pulse (4:30pm)
- Friday weekly review
- Monthly contact cleanup

## Running locally

Requires Node 20+. Run `npm install`, then `npm run dev` and open http://localhost:3000. Without `GITHUB_TOKEN`, data is kept in `./.data/repo`. `npm test` runs the end-to-end tests in memory; the Valley tests also need a throwaway Postgres (`TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npm test`, which creates and drops its own database) and are skipped without one.

**Status:** the end-to-end tests pass on Node 22 (personal dashboard in memory; Valley sync against a local Postgres and a stand-in Fulfil). The Fulfil client has not yet been run against the real instance: run `npm run fulfil:probe` first.
