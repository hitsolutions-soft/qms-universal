-- ============================================================================
-- Local Migration: 016_counter_operator_login_link.sql
-- Description: Permanent opaque operator-login link identifiers mapped to counter UUID
-- ============================================================================

-- Opaque, rotatable login-link identifier (not the counter UUID).
-- The link identifies the counter for bound operator login; credentials still required.
ALTER TABLE counters
  ADD COLUMN IF NOT EXISTS operator_login_token TEXT;

-- Backfill existing counters with cryptographically random opaque tokens.
-- Uses gen_random_uuid() hex (32 chars) — unique and stable until admin resets.
UPDATE counters
SET operator_login_token = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
WHERE operator_login_token IS NULL
   OR btrim(operator_login_token) = '';

-- Enforce presence going forward for active (non-deleted) counters
ALTER TABLE counters
  ALTER COLUMN operator_login_token SET DEFAULT replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

-- Unique among non-deleted counters so a reset token cannot collide with another desk
CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_operator_login_token_active
  ON counters (operator_login_token)
  WHERE is_deleted = FALSE AND operator_login_token IS NOT NULL;
