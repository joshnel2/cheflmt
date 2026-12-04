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
- **Adapts to the instance:** fields the instance doesn't have are found on the first run and skipped; optional models it doesn't have are marked unavailable. **Admin → Valley sync** shows progress and problems, never figures.

**Privacy**
- Credentials live only in Vercel environment variables. The database connection always uses verified TLS (plaintext is allowed only to localhost).
- Customer and supplier names, customer PO references, line descriptions, journal memos and budget payloads are encrypted (AES-256-GCM, `FINANCE_ENCRYPTION_KEY`) before they reach the database. Amounts, dates and ids are stored in the clear so they can be totalled.
- Every Valley route and MCP tool requires a signed-in account with Valley access: admins, people granted it (**Admin → Valley data → Grant**; Steven has it), or a read-only agent account. Agent accounts get the MCP tools only, not the web pages. Cron routes need `CRON_SECRET` and return no figures.
- Nothing from Fulfil is written to the repo or printed in logs; stored and logged errors are stripped of quoted values. Page responses are `Cache-Control: no-store`.

**Pages** (`/valley`, top bar → **Valley**): Overview, Receivables, Sales, Margin & COGS, Payables, Cash & 13-week forecast, Inventory, Purchasing, Budget vs actual, Ledger (income statement, balance sheet, reconciliation checks). One period filter (this month, 3 or 5 months, all history, custom); every chart has a hover tooltip and a **Table** view. Data comes from `GET /api/valley/:section` (`src/finance/pages.js`).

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
5. For Valley data: add the **Neon** integration (Vercel → Storage / Marketplace → Neon → connect it to this project; it sets `DATABASE_URL`), then add `FINANCE_ENCRYPTION_KEY`, `FULFIL_SUBDOMAIN`, `FULFIL_API_KEY` and `CRON_SECRET` (see `.env.example`) and redeploy. The `valley` schema is created or upgraded on every deploy by the build step (`vercel-build` → `scripts/migrate-on-deploy.js`; the build log shows "Valley schema: up to date"). If a Build Command override is set in Vercel → Settings → Build and Deployment, clear it so this step runs; the cron sync and the first Valley page load also create the schema.

Pushes to the `data` branch don't trigger deployments (`vercel.json`).

## Adding a person

**Admin → Add a person:** username, name, agent name, timezone and a one-time password. They start from the company template with nobody else's data. Then they:
1. sign in,
2. pick their windows (**Customize**),
3. add their sources and agent keys (**Settings → Sources & agents**),
4. connect Claude (**Settings → Connect Claude**),
5. and schedule their routines (**Settings → Routines**).

## Adding a source and an agent

1. **Settings → Sources & agents → Add a source** (e.g. `outlook-work`, `gmail`, `imessage`), marked work or personal.
2. **Agent keys:** name the agent, tick the sources it may write to, and give it the `cc_ak_…` key (shown once; revocable).
3. The agent pushes. Re-sending the same `external_id` updates instead of duplicating:

```http
POST /api/agent/items
Authorization: Bearer cc_ak_…
Content-Type: application/json

{ "connector": "outlook-work",
  "items": [ { "kind": "email", "external_id": "AAMkAGI2…", "title": "Q1 promo calendar", "author": "Dana Ruiz",
               "occurred_at": "2026-11-30T13:05:00Z", "body": "plain text…",
               "data": { "direction": "in", "unread": true, "thread_id": "…", "from_email": "dana@…" } } ] }
```

| `kind` | Shows in | Useful fields |
|---|---|---|
| `email` | Messages, Priority inbox, Waiting on | `data.direction` (`in`/`out`), `unread`, `thread_id`, `from_email`, `to` |
| `message` | Messages | texts, iMessage, Teams: `author`, `body`; `data.channel`, `unread` |
| `voicemail` | Messages | `author`, `body` (transcript) |
| `event` | Calendar, Family & personal | `starts_at`, `ends_at`; `data.location`, `all_day`, `family_member` |
| `meeting` | Meetings follow-up, Calendar | `starts_at`, `body`; `data.action_items: [{title, owner, due}]` |
| `contact` | Contacts | `title` (name); `data.email`, `phone`, `company`, `tags` |
| `travel`, `reminder`, `home`, `note` | Family & personal (when `scope` is `personal`) | `title`, `starts_at` |
| `metric` | Dashboard Central | `data.name`, `value`, `unit`, `group` |
| `account` | Key accounts | `status`, `body`; `data.account` |
| `inventory` | Cold storage inventory (Pilot 1) | `data.sku`, `location`, `on_hand`, `reorder_point`, `oldest_lot_date` |
| `deduction` | Deductions (Pilot 2) | `data.retailer`, `amount`, `invoice`, `recommendation` |

Other agent endpoints:
- `GET /api/agent/whoami`: which person and sources this key can write to.
- `POST /api/agent/files`: send a file as the raw body, with headers `X-Filename` and `X-Connector` (up to 4 MB).
- `POST /api/agent/status`: report trouble with a source.
- `GET /api/agent/actions`: approved actions waiting for this agent to carry out.
- `POST /api/agent/actions/:id/result`: report that an action is done (`{ok, detail}`).
- `POST /api/agent/approvals`: propose something for the person to approve.
- `POST /api/agent/briefs`: save a summary to their dashboard.

The dashboard never stores anyone's email or portal passwords; agents hold their own access.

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
