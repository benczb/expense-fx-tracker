-- Brute-force guard for the site lock (EXPENSE_LOCK_SECRET):
-- 3 wrong unlock passwords from one IP locks that IP for 1 hour.
-- Keyed by a hash of the IP, no raw IPs stored. The Worker also
-- creates this table lazily (CREATE TABLE IF NOT EXISTS) so the
-- lock works before this migration is applied remotely.
CREATE TABLE IF NOT EXISTS lock_attempts (
  ip_hash TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
