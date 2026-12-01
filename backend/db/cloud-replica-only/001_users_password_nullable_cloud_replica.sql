-- ============================================================================
-- CLOUD REPLICA ONLY — IBCC Peshawar Supabase
-- Schema: public | Table: users | Column: password
-- ============================================================================
-- Purpose:
--   Soften remote users.password from NOT NULL → NULLABLE so cloud sync can
--   upsert user identity rows WITHOUT replicating authentication secrets.
--   Local PostgreSQL (backend/db/migrations/001_initial_schema.sql) keeps
--   users.password TEXT NOT NULL. Do NOT copy this into shared migrations.
--
-- Safety:
--   NEVER run against local hospital_qms / hospital_qms_peshawar_dev.
--   NEVER run against Branch 1 ProgramData databases (port 5433).
--   NEVER run against Peshawar local PG (port 5434).
--   Requires explicit authorization. Prefer a maintenance window.
--   Keep QMS_DISABLE_CLOUD_SYNC=1 until this + cleanup SQL are verified.
--
-- This file intentionally does NOT UPDATE row data.
-- Historical hash redaction is a separate script:
--   002_users_password_null_cleanup_cloud_replica.sql
--
-- Idempotent: safe to re-run; ALTER only when column is still NOT NULL.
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
      'CLOUD-REPLICA-ONLY: refusing loopback PostgreSQL at % — this script targets Peshawar Supabase only',
      server_addr;
  END IF;

  IF server_port IN ('5433', '5434') THEN
    RAISE EXCEPTION
      'CLOUD-REPLICA-ONLY: refusing local QMS port % — Branch 1 uses 5433; Peshawar local uses 5434',
      server_port;
  END IF;
END $$;

-- Soften cloud-only nullability (idempotent).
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
    ALTER TABLE public.users
      ALTER COLUMN password DROP NOT NULL;
  END IF;
END $$;

COMMIT;

-- Verification (read-only; run after apply — do not skip):
--   SELECT current_database(), current_user, inet_server_addr(), current_setting('port');
--   SELECT table_schema, table_name, column_name, is_nullable, data_type
--   FROM information_schema.columns
--   WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'password';
--   -- expect: is_nullable = 'YES'
