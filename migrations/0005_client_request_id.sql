-- Idempotent transaction creation (the phone form
-- kept posting duplicates). The web form sends one client_request_id
-- per add-transaction form; double-taps/retries reuse it and get the
-- original row back. The Worker also creates this lazily (see
-- ensureClientRequestColumn in src/lib/api.js) so deploys do not
-- depend on this migration having run first. Additive only: old code
-- ignores the column.
ALTER TABLE transactions ADD COLUMN client_request_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_client_request
  ON transactions(created_by_user_id, client_request_id)
  WHERE client_request_id IS NOT NULL;
