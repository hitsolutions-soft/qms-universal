-- ============================================================================
-- CLOUD REPLICA ONLY — IBCC Peshawar Supabase
-- Schema: public | Table: users | Column: password
-- ============================================================================
-- Purpose:
--   Set existing remote users.password values to NULL after Option B schema soften.
--   Removes previously replicated bcrypt hashes from the cloud replica.
--
-- Prerequisites:
--   1) 001_users_password_nullable_cloud_replica.sql has been applied.
--   2) information_schema shows public.users.password is_nullable = 'YES'.
--   3) Explicit written authorization for remote UPDATE.
--   4) Cloud sync remains paused (QMS_DISABLE_CLOUD_SYNC=1).
--
-- Safety:
--   NEVER run against local hospital_qms / hospital_qms_peshawar_dev.
--   NEVER run against Branch 1 (5433) or Peshawar local PG (5434).
--   Does NOT rotate device tokens.
--   Does NOT modify counters/dispensers/displays (separate authorized plan).
--   Does NOT touch local authentication hashes.
--
-- DO NOT EXECUTE until authorized. This file is prepared only.
-- ============================================================================

BEGIN;

-- Guard: refuse obvious local / loopback Postgres sessions.
DO $$
DECLARE
  server_addr inet;
  server_port text;
BEGIN
  server_addr := inet_server_addr();
  server_port := current_setting('port', true);

  IF server_addr IS NOT NULL AND host(server_addr) IN ('127.0.0.1', '::1') THEN
    RAISE EXCEPTION
      'CLOUD-REPLICA-ONLY: refusing loopback PostgreSQL at %',
      server_addr;
  END IF;

  IF server_port IN ('5433', '5434') THEN
    RAISE EXCEPTION
      'CLOUD-REPLICA-ONLY: refusing local QMS port %',
      server_port;
  END IF;
END $$;

-- Fail closed if password is still NOT NULL (cleanup would be impossible / wrong order).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'users'
      AND column_name = 'password'
      AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION
      'CLOUD-REPLICA-ONLY: public.users.password is still NOT NULL — apply 001 first';
  END IF;
END $$;

-- Redact previously replicated authentication material on the replica only.
UPDATE public.users
SET password = NULL
WHERE password IS NOT NULL;

COMMIT;

-- Verification (read-only):
--   SELECT COUNT(*) AS users_with_password
--   FROM public.users
--   WHERE NULLIF(password, '') IS NOT NULL;
--   -- expect: 0
