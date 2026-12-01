-- ============================================================================
-- CLOUD REPLICA ONLY — ROLLBACK
-- IBCC Peshawar Supabase — public.users.password → NOT NULL again
-- ============================================================================
-- Use only if you must restore the pre-Option-B cloud constraint.
--
-- WARNING:
--   SET NOT NULL fails while any row has password IS NULL.
--   Restoring NOT NULL after cleanup therefore requires placing a non-NULL
--   placeholder into every cloud users.password — that reintroduces a secret
--   surface and is NOT recommended. Prefer leaving the column nullable.
--
-- This rollback does NOT restore historical bcrypt hashes (those should remain
-- wiped). It only restores the NOT NULL constraint when every row already has
-- a non-NULL password value.
--
-- NEVER run against local PG (5433/5434) or Branch 1.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  server_addr inet;
  server_port text;
  null_count bigint;
BEGIN
  server_addr := inet_server_addr();
  server_port := current_setting('port', true);

  IF server_addr IS NOT NULL AND host(server_addr) IN ('127.0.0.1', '::1') THEN
    RAISE EXCEPTION 'CLOUD-REPLICA-ONLY ROLLBACK: refusing loopback PostgreSQL at %', server_addr;
  END IF;

  IF server_port IN ('5433', '5434') THEN
    RAISE EXCEPTION 'CLOUD-REPLICA-ONLY ROLLBACK: refusing local QMS port %', server_port;
  END IF;

  SELECT COUNT(*) INTO null_count
  FROM public.users
  WHERE password IS NULL;

  IF null_count > 0 THEN
    RAISE EXCEPTION
      'CLOUD-REPLICA-ONLY ROLLBACK: % user row(s) have NULL password — cannot SET NOT NULL without backfilling non-NULL values (not recommended)',
      null_count;
  END IF;

  -- Only runs when every cloud user already has a non-NULL password.
  ALTER TABLE public.users
    ALTER COLUMN password SET NOT NULL;
END $$;

COMMIT;

-- Verification:
--   SELECT is_nullable FROM information_schema.columns
--   WHERE table_schema='public' AND table_name='users' AND column_name='password';
--   -- expect after successful rollback: NO
