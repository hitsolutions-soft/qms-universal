# IBCC Peshawar — Cloud Nullable Schema Migration Review (Option B)

**Project:** HitzQMS IBCC Peshawar v1.0.24  
**Date:** 2026-11-02  
**Remote SQL executed:** **None**  
**Cloud sync at completion:** **PAUSED** (`QMS_DISABLE_CLOUD_SYNC=1` both runtime files)  
**Device token rotation:** **Not performed**  
**Existing cloud row modifications:** **Not performed**

---

## 1. Verdict

Option B preparation is ready for **authorized** cloud apply:

1. **Schema soften only:** `backend/db/cloud-replica-only/001_users_password_nullable_cloud_replica.sql`  
   → `public.users.password` becomes **nullable** (idempotent; no row UPDATEs).
2. **Separate cleanup (prepared, not run):** `002_users_password_null_cleanup_cloud_replica.sql`  
   → sets existing cloud `users.password` to `NULL`.
3. **Rollback plan:** `001_users_password_nullable_cloud_replica_ROLLBACK.sql`  
   → restores `NOT NULL` only when no NULL passwords remain (blocked after cleanup by design).

Local shared migrations under `backend/db/migrations/` are **unchanged**. Local `users.password` remains `TEXT NOT NULL`.

---

## 2. Requirement checklist

| # | Requirement | Result |
|---|-------------|--------|
| 1 | SQL targets only Peshawar Supabase cloud replica | **Pass (by design + guards)** — lives outside shared migrator; refuses loopback and ports `5433`/`5434`; not applied by `peshawar:supabase:migrate` |
| 2 | Exact table and schema | **`public.users`** column **`password`** |
| 3 | `users.password` becomes nullable | **Yes** — `ALTER COLUMN password DROP NOT NULL` when currently `NO` |
| 4 | No local PostgreSQL migrations modified | **Confirmed** — no `ALTER COLUMN password` / `DROP NOT NULL` under `backend/db/migrations/`; `001_initial_schema.sql` still `password TEXT NOT NULL` |
| 5 | Dependencies / constraints / triggers / FKs | **See §4** — no blockers for nullability soften |
| 6 | `syncService.js` excludes password on user INSERT/UPDATE | **Yes** — whitelist omits `password`; defense-in-depth `delete cleaned.password` |
| 7 | New user INSERT works without password field | **Yes after 001 applied** — omitted column → NULL on nullable cloud column; **fails closed** if 001 not applied |
| 8 | Existing local authentication still works | **Yes** — local DDL/auth path unchanged (`dal` + bcrypt on local hashes) |
| 9 | Idempotent / safely guarded | **Yes for 001**; **002** fail-closed if still NOT NULL; both refuse local ports/loopback |
| 10 | Rollback plan prepared | **Yes** — see §7 and rollback SQL |

---

## 3. Target object (exact)

| Property | Value |
|----------|-------|
| Schema | `public` |
| Table | `users` |
| Column | `password` |
| Current cloud state (prior read-only audit) | `text`, **`is_nullable = NO`**, no column default |
| Desired cloud state after 001 | `text`, **`is_nullable = YES`** |
| Local authoritative state | `TEXT NOT NULL` (unchanged) |

Pre-apply session check (authorized operator):

```sql
SELECT current_database(), current_user, inet_server_addr(), current_setting('port');
SELECT table_schema, table_name, column_name, is_nullable, data_type
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'password';
```

Expected cloud target resembles Supabase pooler host (not `127.0.0.1`, not ports `5433`/`5434`).

---

## 4. Dependencies, constraints, triggers, foreign keys

Reviewed from shared schema + prior cloud catalog snapshot (`verification-results/cloud-secret-redaction-plan-readonly.json`).

### 4.1 Check constraints on `users`

Remote check constraints include **`users_role_check`** only (role enum).  
**No CHECK on `password`.** Softening nullability does not conflict with role checks.

### 4.2 Foreign keys

- Columns on `users` that **reference** other tables (`hospital_id`, `counter_id`, `dispenser_id`, `department_id`, …) are unrelated to `password` nullability.
- Child tables reference **`users(id)`** (`user_refresh_tokens`, activities, etc.) — **not** `users.password`.
- **No FK depends on `password` being non-NULL.**

### 4.3 Triggers (local mirror / likely present on replica if migrations applied)

| Trigger | Event | Relevance to password nullability |
|---------|-------|-----------------------------------|
| `trg_users_updated_at` | BEFORE UPDATE | Touches `updated_at` only — **no impact** on DROP NOT NULL |
| `trg_outbox_users` | AFTER INSERT/UPDATE/DELETE | Local outbox capture — **cloud apply of DDL does not fire app outbox**; no password constraint dependency |

### 4.4 Indexes

Username/role/counter/department indexes — **none on `password`**.

### 4.5 Conclusion

`ALTER … DROP NOT NULL` on `public.users.password` is **safe from FK/trigger/check conflicts**. Row cleanup is intentionally **split** into script 002.

---

## 5. Application alignment

### 5.1 `syncService.js`

- `TABLE_COLUMNS.users` does **not** include `password`.
- `_cleanPayload` always `delete cleaned.password` for `users`.
- INSERT and UPDATE both upsert cleaned payloads **without** password.
- Deprecated sentinel constant is **not injected**.

### 5.2 New cloud user INSERT without password

After 001:

- PostgREST/Supabase upsert omitting `password` stores **NULL** (no column default).
- Satisfies Option B: identity sync without auth secrets.

Before 001:

- Same omit → remote **NOT NULL violation** (fail-closed; sync remains paused until authorized apply).

### 5.3 Local authentication

- Login uses `dal` / local PostgreSQL + `bcrypt.compare` against local `users.password`.
- Local schema still `password TEXT NOT NULL`.
- Cloud nullability does **not** change hospital login.

---

## 6. Complete SQL — schema migration (001)

Path: `backend/db/cloud-replica-only/001_users_password_nullable_cloud_replica.sql`

```sql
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
```

**Idempotency:** Re-run skips ALTER when `is_nullable` is already `YES`. Guards still execute.

---

## 7. Rollback strategy

Path: `backend/db/cloud-replica-only/001_users_password_nullable_cloud_replica_ROLLBACK.sql`

### 7.1 Preferred operational stance

**Do not roll back** after cleanup. Nullable cloud `password` is the intended steady state. Re-imposing `NOT NULL` fights Option B.

### 7.2 When rollback is still requested

1. Rollback **refuses** if any `public.users.password IS NULL`.
2. Therefore rollback is only possible **before** running 002, or after an explicit (discouraged) non-NULL backfill.
3. Rollback **does not** restore historical bcrypt hashes.
4. Same loopback / `5433`/`5434` refuse guards apply.

Complete rollback SQL:

```sql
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
```

---

## 8. Cleanup SQL (prepared — NOT executed)

Path: `backend/db/cloud-replica-only/002_users_password_null_cleanup_cloud_replica.sql`

Sets existing cloud `users.password` values to `NULL` only. Does **not** rotate device tokens. Does **not** touch counters/dispensers/displays.

```sql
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
```

Prior audit residue (for planning only): ~4 cloud users with bcrypt passwords still present until 002 runs.

---

## 9. Authorized apply order (future)

1. Confirm sync paused: `npm run peshawar:supabase:status` → PAUSED.  
2. Connect to **Supabase** DB URL only (not 5433/5434).  
3. Apply **001** → verify `is_nullable = YES`.  
4. Apply **002** (separate authorization) → verify password residue count `0`.  
5. Keep sync disabled until broader secret redaction / RLS / token plan is approved.  
6. **Do not** run these via `npm run peshawar:supabase:migrate`.

---

## 10. Test results (this pass)

### 10.1 Regression suites

```text
npm run test:peshawar-cloud-redaction
→ 10 passed, 0 failed
  - whitelist excludes password/tokens/PII
  - user UPDATE omits password
  - user INSERT omits password (Option B)
  - deprecated sentinel never injected
  - counters/dispensers/displays/tickets redaction
  - syncOnce paused when QMS_DISABLE_CLOUD_SYNC=1

npm run test:peshawar-cloud-status
→ 8 passed, 0 failed

npm run test:peshawar-cloud-launch
→ 8 passed, 0 failed
```

### 10.2 `node --check`

| File | Result |
|------|--------|
| `backend/services/syncService.js` | OK |
| `tests/peshawarCloudSyncPayloadRedaction.test.js` | OK |
| `tests/peshawarCloudSyncStatusFlag.test.js` | OK |
| `tests/peshawarCloudSyncLaunchEnv.test.js` | OK |

### 10.3 Sync remains disabled

```text
npm run provision-cloud -- --disable
→ Cloud synchronization paused (QMS_DISABLE_CLOUD_SYNC=1).

npm run peshawar:supabase:status
→ Flag in .env: 1
→ Flag in supabase.env: 1
→ Effective flag: 1 (fail_closed_pause)
→ Status summary: PAUSED
→ HTTP worker port 5100: not listening
```

---

## 11. Files in `backend/db/cloud-replica-only/`

| File | Role | Executed? |
|------|------|-----------|
| `README.md` | Safety / order of operations | N/A |
| `001_users_password_nullable_cloud_replica.sql` | Schema soften (nullable) | **No** |
| `002_users_password_null_cleanup_cloud_replica.sql` | `UPDATE … SET password = NULL` | **No** |
| `001_users_password_nullable_cloud_replica_ROLLBACK.sql` | Restore NOT NULL (guarded) | **No** |

---

## 12. Remaining risks

| Risk | Notes |
|------|-------|
| Historical hashes remain until 002 | Expected; cleanup prepared but not run |
| Other cloud secrets (counter/dispenser/display) | Outside this users-password migration; prior remediation plan |
| Guards are not a substitute for operator discipline | Always verify host/database before apply |
| Re-enable before 001 | User INSERT upserts fail NOT NULL — keep sync paused |
| Rollback after 002 | Intentionally blocked while NULLs exist |

---

## 13. Explicit non-actions this pass

- No remote DDL/DML  
- No sync enablement  
- No device token rotation  
- No Branch 1 / ProgramData changes  
- No edits to `backend/db/migrations/*`
