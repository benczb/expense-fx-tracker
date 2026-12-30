-- API tokens for agent access. Idempotent: safe on a DB that already
-- has the table (fresh installs get it from 0001_init.sql too).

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
