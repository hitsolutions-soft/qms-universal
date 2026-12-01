-- Forward migration. Fresh installs and upgrades both apply this once.
-- Hash of the client proof for the refresh attempt that rotated this token.
-- Lost-response recovery compares the presented proof with this hash.
-- The raw proof is never stored.

ALTER TABLE user_refresh_tokens
  ADD COLUMN IF NOT EXISTS rotation_proof_hash TEXT;
