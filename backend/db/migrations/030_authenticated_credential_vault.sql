-- ============================================================================
-- Migration 030: Authenticated Credential Vault
-- Reversible credentials must use authenticated encryption (AES-256-GCM) with
-- a protected server-side key. Never store plaintext.
-- Existing hash-only passwords remain unchanged (cannot be retrieved).
-- ============================================================================

-- Ensure users table has encrypted_password column for reversible encrypted secrets
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS encrypted_password TEXT;

-- Ensure counters table has password column for encrypted secrets
ALTER TABLE counters
  ADD COLUMN IF NOT EXISTS password TEXT;

-- Ensure dispensers table has password column
ALTER TABLE dispensers
  ADD COLUMN IF NOT EXISTS password TEXT;

-- Indexes for efficient lookup of associated user accounts
CREATE INDEX IF NOT EXISTS idx_users_dispenser_id_active
  ON users (dispenser_id)
  WHERE is_deleted = FALSE AND dispenser_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_counter_id_active
  ON users (counter_id)
  WHERE is_deleted = FALSE AND counter_id IS NOT NULL;
