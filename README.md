# Communication Central

One front door for each person's work and personal life at Chef LMT Foods (with Bran-Zan and Valley Food Storage), and the data home for their AI agent. Steven's agent is **Fred**.

**How it fits together**

1. **Agents** (Grok Bot agents, or anything else) sign in to Steven's accounts, pull his email, texts, calendars, contacts, meetings, files and business data, and **push it into the portal** with an agent key. They keep it updated.
2. **The portal** stores it per person and shows it: Messages, Calendar, Contacts, Priority inbox, To-dos, Family & personal, Files, Key accounts, metrics, the integration-plan pilots, and an approvals queue.
3. **Claude** connects through the **MCP server** as Steven's agent. It can see everything in his portal, and it writes its work back: the morning brief, priority flags with draft replies, and to-dos. The app itself never calls an AI API and needs no Anthropic key.
4. **Approve before acting:** anything sent, accepted, declined or archived under Steven's name waits for his OK on the dashboard. The agent that owns that account then carries it out.

**Encryption:** each person has their own key pair. Their private key is sealed with **their password**, so only their password opens their files. Files are locked with the person's public key, so agents can add files while the person is away, but nobody can open them without that password: not admins, not the database host, not the storage host. Changing the password re-seals the key, and files stay readable.

Built in from the *Chef LMT — Claude Systems Integration Plan*: 75 systems, 9 people, waves 0–2 and the 3 pilots (cold-storage inventory, deductions, weekly retail sales), as the shared catalog and the **Claude rollout plan** window.

---

## Deploy on Vercel (no command line needed)

1. Put this folder in a GitHub repository (on github.com: **New repository → uploading an existing file**, then drag everything in).
2. On vercel.com: **Add New → Project →** import the repo. Framework preset: **Other**. No build command.
3. In the project: **Storage → Create → Neon** (Postgres) and **Storage → Create → Blob**. These add `DATABASE_URL` and `BLOB_READ_WRITE_TOKEN` automatically.
4. Deploy, then open the site. On first start it creates the database, the integration-plan catalog and the first two accounts:
   - **`josh`** (admin)
   - **`steven`** (Steven, with Fred and his sources: Outlook, Teams, SharePoint, Gmail, Yahoo, Google Calendar, iCloud Calendar, Apple Contacts, Claude Meetings, Fulfil)

   Their passwords were given out privately; the code holds only one-way hashes (`src/bootstrap.js`). Each person's encryption keys are made from their password the first time they sign in, and they can change it any time in **Settings → Password**.
5. Optional: add `CRON_SECRET` (any long random string) under **Settings → Environment Variables** to turn on the daily housekeeping job.

## Run locally (needs Node 20+)

```powershell
npm install
copy .env.example .env
```

Set `DATABASE_URL=pglite:./.data/db` in `.env`, then:

```powershell
npm run dev
```

Open http://localhost:3000. `npm test` runs the full test suite.

---

## Adding a person

**Admin → Add a person:** username or email, name, agent name, timezone and a one-time password. They start from the company template (default windows, house rules, routines) with nobody else's data. Then they sign in, name their agent, pick their windows (**Customize**), add their sources and agent keys (**Settings → Sources & agents**), connect Claude (**Settings → Connect Claude**), and schedule their routines (**Settings → Routines**). About 30 minutes.

## Adding a source and an agent

1. **Settings → Sources & agents → Add a source.** Pick from the personal sources or any system in the integration plan, or make a custom one. Each has a short id (e.g. `outlook-work`, `imessage`) and is marked work or personal.
2. **Agent keys:** name the agent and tick which sources it may write to. The `cc_ak_…` key is shown once. Give it to the agent. Revoke it any time.
3. The agent pushes and keeps things updated (re-sending the same `external_id` updates instead of duplicating):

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
| `email` | Messages, Priority inbox, Waiting on | `title`, `author`, `body`, `occurred_at`; `data.direction` (`in`/`out`), `unread`, `thread_id`, `from_email`, `to` |
| `message` | Messages | texts, iMessage, Teams, WhatsApp: `author`, `body`, `occurred_at`; `data.channel` (e.g. `iMessage`), `unread`, `direction` |
| `voicemail` | Messages | `author`, `body` (transcript), `occurred_at` |
| `event` | Calendar, Family & personal | `title`, `starts_at`, `ends_at`, `status`; `data.location`, `all_day`, `family_member` |
| `meeting` | Meetings follow-up, Calendar | `title`, `starts_at`, `body`; `data.action_items: [{title, owner, due}]` |
| `contact` | Contacts | `title` (name); `data.email`, `phone`, `company`, `tags`, `last_interaction_at` |
| `travel`, `reminder`, `home`, `note` | Family & personal (when `scope` is `personal`) | `title`, `starts_at`/`occurred_at` |
| `metric` | Dashboard Central | `occurred_at`; `data.name`, `value`, `unit`, `group` |
| `account` | Key accounts | `title`, `status`, `body`; `data.account` |
| `inventory` | Cold storage inventory (Pilot 1) | `data.sku`, `location`, `on_hand`, `unit`, `reorder_point`, `oldest_lot_date` |
| `deduction` | Deductions (Pilot 2) | `status`; `data.retailer`, `amount`, `invoice`, `reason_code`, `recommendation` |
| `sales` | Weekly retail sales (Pilot 3) | POS / syndicated figures in `data` |

`scope` (`work`/`personal`) defaults to the source's. Up to 500 items per request. Every push is logged.

Other agent endpoints: `GET /api/agent/whoami` · `POST /api/agent/files` (raw body, headers `X-Filename` + `X-Connector`, ≤ 4 MB) · `POST /api/agent/status` (`{connector, status:"error", message}`) · `GET /api/agent/actions` (approved actions to carry out) · `POST /api/agent/actions/:id/result` (`{ok, detail}`) · `POST /api/agent/approvals` (propose something for the person to approve) · `POST /api/agent/briefs` (save a summary).

**Credentials:** the portal never stores anyone's email or portal passwords. Agents hold their own access (prefer official APIs with OAuth: Microsoft Graph, Gmail, Google Calendar). Yahoo is easiest forwarded into Gmail.

## Connecting Claude (MCP)

The endpoint is `https://<your-site>/mcp`. Each person connects their own; Claude only ever sees that person's data.

- **Claude apps (web, desktop, phone):** Settings → Connectors → **Add custom connector** → name it *Fred* → paste the URL → **Connect**, then sign in to the portal and click **Allow**.
- **Claude Code / other clients:** in the portal, **Settings → Connect Claude → Create token**, then:

```powershell
claude mcp add --transport http fred https://<your-site>/mcp --header "Authorization: Bearer cc_pt_…"
```

**What Claude can do.** Reading: `search`, `get_item`, `list_messages`, `list_calendar`, `list_contacts`, `personal_and_family`, `priority_inbox`, `list_todos`, `meetings_follow_up`, `waiting_on`, `key_accounts`, `business_metrics`, `list_files`, `read_file`, `get_brief`, `today_at_a_glance`, `list_approvals`, `list_untriaged_email`. Writing back to the portal: `save_brief`, `flag_email`, `mark_triaged`, `add_todo`, `complete_todo`. Asking for approval (nothing happens until the person says yes): `draft_reply`, `propose_calendar_action`, `propose_contact_cleanup`.

**Routines.** The morning brief, inbox triage, Friday review and contact cleanup are prompts each person schedules in Claude (scheduled tasks, with the connector on). Copy them from **Settings → Routines**. The "Talk to Fred" box on the dashboard opens Claude with the question filled in.

## Daily job

`/api/cron/daily` (09:00 UTC, works on Vercel's free plan; needs `CRON_SECRET`) turns meeting action items into to-dos, proposes duplicate-contact merges and archiving of contacts inactive for 3+ years (archive, never delete), and marks sources that have gone quiet for 48 hours.

## Privacy and security

- Every personal record belongs to one user and every query filters on it. Admins see source health and activity counts, never messages or files. Only the company template and integration-plan catalog are shared.
- Files: per-person RSA-3072 + AES-256-GCM, private key sealed with the person's password (scrypt). Type checked by extension and contents, 4 MB max.
- Passwords: scrypt. Sessions: hashed tokens, HttpOnly + Secure + SameSite cookies, CSRF token on every change, sign-in rate limits.
- Agent keys, MCP tokens and OAuth tokens are stored hashed and are revocable. OAuth uses PKCE; refresh tokens rotate.
- Activity log of every agent push, Claude action, approval and sign-in.

## Known limits

- **Forgotten passwords:** if someone forgets their password, their stored files can't be recovered. That's the point of password-based encryption. An admin can still give them a new account, and everything else (messages, calendar and so on) is re-synced by the agents.
- **Searchable text isn't encrypted:** emails, events and the like, plus the searchable text pulled from files, are stored in the database so search and Claude can work. Neon encrypts its disks, but only the file contents themselves are sealed with the password.
- **Search coverage:** scanned PDFs and images are found by file name only.
- **Upload size:** 4 MB per upload (Vercel's request limit).
