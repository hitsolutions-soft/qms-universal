-- Forward migration. Fresh installs and upgrades both apply this once.
-- Session families and refresh-token revocation reasons.
-- Refresh rotation, logout, and lost-response checks read this table.
-- Without it, every renewal fails and a reload treats the session as expired.

ALTER TABLE user_refresh_tokens
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT;

CREATE TABLE IF NOT EXISTS revoked_session_families (
  family_id TEXT PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reason TEXT,
  expires_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_revoked_session_families_user
  ON revoked_session_families (user_id);
