// The whole data model. Every statement is idempotent so it can run on each cold start.
// Rule: every personal record carries user_id, and every query for personal data filters on it.
export const SCHEMA = `
-- Safe casts for agent-supplied values: bad input becomes NULL instead of an error.
CREATE OR REPLACE FUNCTION cc_num(v text) RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $f$
BEGIN RETURN v::numeric; EXCEPTION WHEN others THEN RETURN NULL; END $f$;
CREATE OR REPLACE FUNCTION cc_bool(v text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $f$
BEGIN RETURN v::boolean; EXCEPTION WHEN others THEN RETURN NULL; END $f$;
CREATE OR REPLACE FUNCTION cc_time(v text) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $f$
BEGIN RETURN v::timestamptz; EXCEPTION WHEN others THEN RETURN NULL; END $f$;

CREATE TABLE IF NOT EXISTS organizations (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  template JSONB NOT NULL DEFAULT '{}'::jsonb,      -- shared: window library, house rules, agent skills
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL REFERENCES organizations(id),
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
  password_hash TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  agent_name TEXT NOT NULL DEFAULT 'Fred',
  layout JSONB NOT NULL DEFAULT '[]'::jsonb,         -- ordered window ids
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,       -- key accounts, auto-approve rules, etc.
  public_key TEXT,                                   -- locks this person's files
  private_key_enc TEXT,                              -- unlocks them; sealed with a key from THEIR password
  key_salt TEXT,
  disabled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  key_enc TEXT,                                      -- private key sealed with the cookie token (never stored raw)
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INT NOT NULL DEFAULT 0,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Integration catalog from the Chef LMT integration plan (company-wide, not personal).
CREATE TABLE IF NOT EXISTS catalog_systems (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  brand TEXT,
  connection_path TEXT NOT NULL,
  connector_status TEXT,
  next_step TEXT,
  pilot TEXT,
  wave TEXT NOT NULL DEFAULT 'Later',
  people TEXT[] NOT NULL DEFAULT '{}',
  owner TEXT,
  status TEXT NOT NULL DEFAULT 'Not started',
  sort INT NOT NULL DEFAULT 0,
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS pilots (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  who TEXT,
  systems TEXT,
  what TEXT,
  path TEXT,
  success TEXT,
  owner TEXT,
  target_date DATE,
  status TEXT NOT NULL DEFAULT 'Not started',
  UNIQUE (org_id, name)
);

-- Shared company knowledge (price lists, house rules). Never personal data.
CREATE TABLE IF NOT EXISTS org_docs (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL REFERENCES organizations(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A connector is one personal data source for one user (e.g. "Outlook (work)").
CREATE TABLE IF NOT EXISTS connectors (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  label TEXT NOT NULL,
  system TEXT,                                       -- catalog system name, if any
  scope TEXT NOT NULL DEFAULT 'work' CHECK (scope IN ('work','personal')),
  status TEXT NOT NULL DEFAULT 'waiting',            -- waiting | healthy | error | paused
  last_push_at TIMESTAMPTZ,
  last_error TEXT,
  push_count BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);

-- Per-agent API keys: one user, a fixed set of connectors. Stored as SHA-256 hashes.
CREATE TABLE IF NOT EXISTS agent_keys (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT UNIQUE NOT NULL,
  connector_ids BIGINT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

-- Everything agents push: emails, events, contacts, meetings, metrics, inventory, deductions...
CREATE TABLE IF NOT EXISTS items (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connector_id BIGINT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'work',
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  author TEXT,
  occurred_at TIMESTAMPTZ,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  status TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,          -- raw payload as pushed
  triaged_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title,'')), 'A') ||
    setweight(to_tsvector('english', coalesce(author,'')), 'B') ||
    setweight(to_tsvector('english', left(coalesce(body,''), 200000)), 'C')
  ) STORED,
  UNIQUE (user_id, connector_id, external_id)
);
CREATE INDEX IF NOT EXISTS items_user_kind ON items (user_id, kind, occurred_at DESC);
CREATE INDEX IF NOT EXISTS items_user_starts ON items (user_id, starts_at);
CREATE INDEX IF NOT EXISTS items_search ON items USING GIN (search);

CREATE TABLE IF NOT EXISTS files (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connector_id BIGINT REFERENCES connectors(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size BIGINT NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,                         -- blob URL or local path of the ENCRYPTED bytes
  text TEXT NOT NULL DEFAULT '',
  extract_status TEXT NOT NULL DEFAULT 'pending',    -- pending | done | failed | none
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(name,'')), 'A') ||
    setweight(to_tsvector('english', left(coalesce(text,''), 400000)), 'C')
  ) STORED
);
CREATE INDEX IF NOT EXISTS files_user ON files (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS files_search ON files USING GIN (search);

-- Claude output: morning briefs, weekly reviews, sales summaries. based_on lists the source records.
CREATE TABLE IF NOT EXISTS briefs (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'morning',
  for_date DATE NOT NULL,
  spoken TEXT NOT NULL DEFAULT '',                   -- short version for voice
  content TEXT NOT NULL,                             -- markdown detail for the page
  based_on JSONB NOT NULL DEFAULT '{}'::jsonb,
  model TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind, for_date)
);

-- Priority inbox + other flags written by triage.
CREATE TABLE IF NOT EXISTS flags (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'priority',
  summary TEXT NOT NULL,
  reason TEXT,
  draft_reply TEXT,
  score INT NOT NULL DEFAULT 50,
  model TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  UNIQUE (user_id, item_id, kind)
);

CREATE TABLE IF NOT EXISTS todos (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT,
  due_at TIMESTAMPTZ,
  done_at TIMESTAMPTZ,
  source TEXT NOT NULL DEFAULT 'user',               -- user | claude | mcp | meeting | agent
  item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  scope TEXT NOT NULL DEFAULT 'work',
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS todos_user ON todos (user_id, done_at, due_at);
CREATE UNIQUE INDEX IF NOT EXISTS todos_from_item ON todos (user_id, item_id, title) WHERE item_id IS NOT NULL;

-- Approve before acting: anything outbound, or any cleanup, waits here for the person's yes.
CREATE TABLE IF NOT EXISTS approvals (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,                         -- send_email | reply_email | accept_event | decline_event | create_event | merge_contacts | archive_contacts | other
  title TEXT NOT NULL,
  detail TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  connector_id BIGINT REFERENCES connectors(id) ON DELETE SET NULL,
  requested_by TEXT NOT NULL,                        -- mcp | chat | cron | agent
  status TEXT NOT NULL DEFAULT 'pending',            -- pending | approved | rejected | done | failed
  decided_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  result TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS approvals_user ON approvals (user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS activity_log (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL,                          -- user | agent | claude | mcp | system | admin
  actor_id TEXT,
  action TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,         -- counts and ids only, never message contents
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_user ON activity_log (user_id, created_at DESC);

-- MCP auth: OAuth clients (dynamic registration), codes, and tokens (OAuth + personal tokens).
CREATE TABLE IF NOT EXISTS oauth_clients (
  id BIGSERIAL PRIMARY KEY,
  client_id TEXT UNIQUE NOT NULL,
  name TEXT,
  redirect_uris TEXT[] NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('oauth','personal')),
  client_id TEXT,
  name TEXT,
  prefix TEXT,
  token_hash TEXT UNIQUE NOT NULL,
  refresh_hash TEXT UNIQUE,
  expires_at TIMESTAMPTZ,
  refresh_expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
