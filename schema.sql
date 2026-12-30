-- Expense FX Tracker: full current schema for a FRESH D1 database.
-- Either apply this file once, OR apply migrations/0001..0006 in
-- order. Do not apply both (migration 0005 would duplicate a column).
-- Apply with:  wrangler d1 execute expense-fx-tracker --remote --file=schema.sql
-- Money is always integer cents; the sign lives in transactions.type.
-- EVERY data row belongs to a user_id; the API scopes every query to the
-- session user. Default wallet/categories are seeded per user at sign-up
-- (see seedDefaults in src/lib/api.js), not here.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,               -- stored lowercased
  -- PBKDF2-SHA256, per-user random salt, both base64. Never plaintext.
  password_hash TEXT NOT NULL,
  salt          TEXT NOT NULL,
  iterations    INTEGER NOT NULL DEFAULT 100000,
  -- The first registered user becomes admin (see README).
  is_admin      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Server-side sessions. The cookie holds a random 32-byte token; only its
-- SHA-256 hash is stored here, so a database leak does not leak usable
-- sessions. Logout deletes the row (real revocation, no secret needed).
CREATE TABLE IF NOT EXISTS sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,                -- sha256 hex of cookie token
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at   TEXT NOT NULL,                       -- ISO 8601 UTC
  last_seen_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Invite codes gate sign-up after the first (admin) account exists.
-- Only the SHA-256 hash of the normalised code is stored; the code itself
-- is shown once, when the admin creates it. Single-use: used_by/used_at
-- are set atomically when redeemed.
CREATE TABLE IF NOT EXISTS invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash  TEXT NOT NULL UNIQUE,                  -- sha256 hex of normalised code
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,                         -- ISO 8601 UTC
  used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  used_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_invites_pending ON invites(used_by, expires_at);

CREATE TABLE IF NOT EXISTS wallets (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'SGD',
  color         TEXT NOT NULL DEFAULT '#2fbf71',
  icon          TEXT NOT NULL DEFAULT 'wallet',
  -- Opening balance in cents, so imported history + this = real balance.
  initial_balance_cents INTEGER NOT NULL DEFAULT 0,
  archived      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS categories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  -- 'expense', 'income', or 'both'
  kind       TEXT NOT NULL DEFAULT 'expense' CHECK (kind IN ('expense','income','both')),
  color      TEXT NOT NULL DEFAULT '#8a94a6',
  icon       TEXT NOT NULL DEFAULT 'tag',
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived   INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS labels (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name    TEXT NOT NULL,
  color   TEXT NOT NULL DEFAULT '#8a94a6',
  UNIQUE (user_id, name)
);


-- Shared household wallets: wallets.user_id is the OWNER. Extra people get
-- a row here (editor = read/write transactions, viewer = read-only).
-- The owner also gets a member row (role 'owner') when a wallet is created
-- through the API, but access checks treat owner OR member as access, so
-- wallets created by the import scripts (owner only, no member row) work
-- unchanged.
CREATE TABLE IF NOT EXISTS wallet_members (
  wallet_id  INTEGER NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner','editor','viewer')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (wallet_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_wallet_members_user ON wallet_members(user_id);

CREATE TABLE IF NOT EXISTS transactions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date         TEXT NOT NULL,                       -- YYYY-MM-DD
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency     TEXT NOT NULL DEFAULT 'SGD',
  type         TEXT NOT NULL CHECK (type IN ('expense','income','transfer')),
  category_id  INTEGER REFERENCES categories(id),
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  -- For transfers: the other wallet. Balance effect is applied to both.
  transfer_wallet_id INTEGER REFERENCES wallets(id),
  note         TEXT NOT NULL DEFAULT '',
  payee        TEXT NOT NULL DEFAULT '',
  -- Who actually added it (household members see this). user_id stays
  -- the wallet owner's id; NULL for imported rows (fall back to user_id).
  created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- Set when this row was posted by the scheduler; with the unique index
  -- below it makes double-posting impossible even if cron runs twice.
  scheduled_id     INTEGER REFERENCES scheduled_transactions(id),
  scheduled_due_date TEXT,
  -- sha256 of the source row for imported data; makes re-import a no-op.
  import_hash  TEXT,
  -- One id per add-transaction form (migration 0005); with the unique
  -- index below, a double-tap/retry returns the original row instead
  -- of posting a duplicate.
  client_request_id TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_user_date ON transactions(user_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_tx_wallet_date ON transactions(wallet_id, date DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_import_hash
  ON transactions(user_id, import_hash) WHERE import_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_scheduled_once
  ON transactions(scheduled_id, scheduled_due_date)
  WHERE scheduled_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_client_request
  ON transactions(created_by_user_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS transaction_labels (
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  label_id       INTEGER NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  PRIMARY KEY (transaction_id, label_id)
);

CREATE TABLE IF NOT EXISTS scheduled_transactions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency     TEXT NOT NULL DEFAULT 'SGD',
  type         TEXT NOT NULL DEFAULT 'expense' CHECK (type IN ('expense','income','transfer')),
  category_id  INTEGER REFERENCES categories(id),
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id),
  transfer_wallet_id INTEGER REFERENCES wallets(id),
  note         TEXT NOT NULL DEFAULT '',
  payee        TEXT NOT NULL DEFAULT '',
  frequency    TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly','yearly')),
  interval_count INTEGER NOT NULL DEFAULT 1 CHECK (interval_count >= 1),
  start_date   TEXT NOT NULL,                       -- YYYY-MM-DD, first occurrence
  next_due     TEXT,                                -- YYYY-MM-DD, NULL when finished
  end_date     TEXT,                                -- YYYY-MM-DD or NULL = forever
  -- Day-of-month the schedule is anchored to (e.g. 31), so a monthly
  -- item clamped to Feb 28 returns to Mar 31. See src/lib/recurrence.js.
  anchor_day   INTEGER,
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sched_due
  ON scheduled_transactions(active, next_due);
CREATE INDEX IF NOT EXISTS idx_sched_user
  ON scheduled_transactions(user_id, active, next_due);

-- Audit + idempotency log: one row per posted occurrence, ever.
CREATE TABLE IF NOT EXISTS scheduled_posting_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  scheduled_id   INTEGER NOT NULL REFERENCES scheduled_transactions(id),
  due_date       TEXT NOT NULL,
  transaction_id INTEGER REFERENCES transactions(id),
  posted_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (scheduled_id, due_date)
);

-- Per-user API tokens for agents/scripts (Bearer auth, scope read|write).
-- Raw token shown once at creation; only its SHA-256 hash is stored.
-- A token acts as its user with identical isolation/shared-wallet rules.
CREATE TABLE IF NOT EXISTS api_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL DEFAULT 'API token',
  scope        TEXT NOT NULL DEFAULT 'read' CHECK (scope IN ('read','write')),
  token_hash   TEXT NOT NULL UNIQUE,                -- sha256 hex of raw token
  token_prefix TEXT NOT NULL DEFAULT '',            -- display only, e.g. st_AbCd1234
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

-- Recovery codes: shown once, only SHA-256 hash stored, single-use.
CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT
);

CREATE TABLE IF NOT EXISTS backup_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_date TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Site-lock brute-force guard (hashed IP, no raw IPs stored).
CREATE TABLE IF NOT EXISTS lock_attempts (
  ip_hash TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
