# IBCC Peshawar — Final Cloud Auth Replication Review

**Project:** HitzQMS IBCC Peshawar v1.0.24  
**Role:** Senior PostgreSQL Security Architect review  
**Date:** 2026-11-02  
**Cloud sync at completion:** **PAUSED** (`QMS_DISABLE_CLOUD_SYNC=1` in both isolated runtime files)  
**Remote writes executed:** **None** (no INSERT/UPDATE/DELETE; no token rotation; outbox #51/#52 untouched)

---

## 1. Executive verdict

**Selected architecture: Option B** — make `users.password` **nullable only on the Supabase cloud replica**, and **omit `password` from all cloud user payloads** (INSERT and UPDATE).

Option A (reusable unusable bcrypt sentinel) is **rejected as the steady-state design**. It is retained only as a deprecated constant for regression assertions that it is never injected.

Local PostgreSQL authentication schema is **unchanged** (`users.password TEXT NOT NULL`). Branch 1 / ProgramData were not touched.

---

## 2. Inspection of Option A (sentinel) as previously implemented

### 2.1 Location and usage

| Item | Finding |
|------|---------|
| Constant | `CLOUD_USER_PASSWORD_SENTINEL` in `backend/services/syncService.js` |
| Value | Fixed string `$2a$10$iv7kIepanXbpug3/1AuAk.vMZdX1ANKrni0tHkw7XJSc7xh2x98gS` |
| Prior behavior | Injected on `users` **INSERT** after deleting any real password; omitted on **UPDATE** |
| Call path | `_cleanPayload(..., operation)` → `.upsert(cleaned, { onConflict: 'id' })` for both INSERT and UPDATE |

### 2.2 Sentinel properties (verified in this review)

| Property | Result |
|----------|--------|
| Fixed / reusable across users | **Yes** — one shared constant for every cloud INSERT |
| Valid bcrypt format | **Yes** — length 60, prefix `$2a$10$` |
| Matches common sample passwords | **No** for `''`, `password`, `admin`, `sentinel`, `changeme`, `Peshawar@123`, `qwerty`, `123456` |
| Could authenticate a user (in theory) | **Yes, if** plaintext were recovered and compared with `bcrypt.compare` against this hash |
| Plaintext in repo | **No** (claimed discarded; not present in source) |
| Used by local login | **No** — `backend/routes/auth.js` + `loginLockoutService` authenticate against **local** `users.password` via `localDAL` |
| Overwrites existing cloud credentials on UPDATE | **No** under prior design (UPDATE omitted password). Upsert of an INSERT that collides on `id` would still send the sentinel and could **overwrite** a prior real cloud hash — a real risk of Option A |
| Affects cloud sync | Only when sync is enabled and a `users` INSERT is upserted |

### 2.3 Why Option A is inferior for this architecture

1. **Looks like a real credential** in the replica (valid bcrypt), inviting mistaken trust that cloud can authenticate operators.
2. **Shared hash fingerprint** across all new cloud users.
3. **Upsert overwrite hazard** if an INSERT path re-upserts an existing id.
4. Still leaves historical real hashes in place until a separate redaction.
5. Local auth never needed cloud passwords; the column exists only because the replica mirrored local DDL (`NOT NULL`).

---

## 3. Option B vs Option A comparison

| Criterion | Option A — sentinel | Option B — cloud-nullable + omit |
|-----------|---------------------|----------------------------------|
| Security | Unusable but still a bcrypt secret surface; shared fingerprint | No password material on new syncs; clear “auth not in cloud” signal |
| Data integrity | Satisfies NOT NULL with a fake hash | Replica stores `NULL` = “not an auth authority” |
| Compatibility | Works against today’s remote NOT NULL without DDL | Requires **one authorized cloud-only DDL** before re-enabling user INSERT sync |
| Maintainability | Special-case INSERT vs UPDATE forever | Uniform omit for all operations |
| Local auth | Preserved | Preserved (local DDL untouched) |
| Shared migrations | No local change | **Must not** alter `backend/db/migrations/*` |

**Preference:** Option B — supported by schema facts:

- Remote `users.password` is currently **NOT NULL** (verified earlier read-only audit).
- Remote `counters.password`, `dispensers.password`, device tokens, `displays.view_token` are already **nullable**.
- App auth authority is **local PG**; cloud `users` rows are identity/ops metadata for HO reporting, not login.
- `supabaseDAL` strips `password` from normal user reads; login path for Peshawar uses local DAL + bcrypt against local hashes.

---

## 4. Implementation changes (this pass)

### 4.1 Code — omit password always

**File:** `backend/services/syncService.js`

- `_cleanPayload` **always deletes** `password` for `users` (INSERT and UPDATE).
- Sentinel is **no longer injected**.
- Constant kept `@deprecated` and exported only so tests assert non-injection.
- `TABLE_COLUMNS.users` still excludes `password`; counters/dispensers/displays still exclude secrets; tickets exclude patient name/phone.

### 4.2 Cloud-only SQL artifact (not executed)

**Directory:** `backend/db/cloud-replica-only/` (outside `backend/db/migrations/`)

| File | Purpose |
|------|---------|
| `README.md` | Hard rules: never local, never Branch 1, not auto-applied by migrator |
| `001_users_password_nullable_cloud_replica.sql` | `ALTER … DROP NOT NULL` + `UPDATE users SET password = NULL` |

`npm run peshawar:supabase:migrate` only reads `backend/db/migrations` — these files will **not** be applied accidentally by that tool.

**Local migrations:** no change to `users.password NOT NULL` in `001_initial_schema.sql` or any numbered migration.

### 4.3 Tests

**File:** `tests/peshawarCloudSyncPayloadRedaction.test.js`

- INSERT omits password (Option B).
- Deprecated sentinel never injected for any operation.
- Existing UPDATE / counter / dispenser / display / ticket redaction cases retained.

---

## 5. Redaction verification (payloads)

| Entity / op | Local password/token in cleaned payload? |
|-------------|------------------------------------------|
| `users` INSERT | **No** |
| `users` UPDATE | **No** |
| `counters` | **No** (`password` not in whitelist) |
| `dispensers` | **No** (`password`, `device_token`, `device_login_token` excluded) |
| `displays` | **No** (`view_token` excluded) |
| Tickets | Patient name/phone excluded |

**Local authentication:** unchanged — bcrypt compare still against local `users.password`; vault envelopes remain local. Device tokens remain local columns. No local schema alteration.

**Prerequisite before re-enable:** apply cloud-only DDL; otherwise new `users` INSERT upserts that omit `password` will fail remote NOT NULL (fail-closed — preferred over secret replication).

---

## 6. Plan for existing cloud records (DO NOT EXECUTE yet)

Authorized maintenance only. Keep sync paused until complete.

### 6.1 Schema soften + user hash wipe (Option B)

Use `backend/db/cloud-replica-only/001_users_password_nullable_cloud_replica.sql`:

```sql
ALTER TABLE public.users ALTER COLUMN password DROP NOT NULL;
UPDATE public.users SET password = NULL WHERE password IS NOT NULL;
```

### 6.2 Other already-nullable secrets (from prior remediation plan)

```sql
UPDATE dispensers
SET password = NULL, device_token = NULL, device_login_token = NULL
WHERE password IS NOT NULL OR device_token IS NOT NULL OR device_login_token IS NOT NULL;

UPDATE counters SET password = NULL WHERE password IS NOT NULL;

UPDATE displays SET view_token = NULL WHERE view_token IS NOT NULL;

UPDATE tickets
SET patient_name = NULL, patient_phone = NULL
WHERE patient_name IS NOT NULL OR patient_phone IS NOT NULL;
```

### 6.3 Post-apply verification (read-only)

- `users.password` `is_nullable = YES`
- Counts of non-null passwords/tokens = 0 on listed tables
- Local PG still `users.password` NOT NULL with intact hashes

### 6.4 Local rotation (after cloud NULLs)

- Rotate dispenser `device_token` / `device_login_token` locally (cloud copies may have been exposed).
- Rotate display `view_token` if used.
- **Do not** force mass hospital user password resets solely because cloud held bcrypt copies, unless local compromise is also suspected.
- Token rotation and service-role key rotation remain **separate authorized steps** (not done here).

### 6.5 Explicitly out of scope this pass

- No remote DML/DDL executed
- No outbox #51 / #52 retry
- No `syncOnce()` live push
- No Branch 1 changes

---

## 7. Code integrity checks

### 7.1 `node --check` (all relevant modified / status JS)

| File | Result |
|------|--------|
| `backend/services/syncService.js` | OK |
| `tests/peshawarCloudSyncPayloadRedaction.test.js` | OK |
| `tests/peshawarCloudSyncStatusFlag.test.js` | OK |
| `tests/peshawarCloudSyncLaunchEnv.test.js` | OK |
| `scripts/peshawar-supabase-status.js` | OK |
| `scripts/peshawar-supabase-env.js` | OK |
| `scripts/peshawar-supabase-connect.js` | OK |
| `scripts/launch-peshawar-dev.js` | OK |
| `backend/scripts/provision-cloud-sync.js` | OK |

### 7.2 Static integrity notes

- No duplicate `const` for sentinel; single deprecated constant + export.
- No sentinel assignment left in `_cleanPayload`.
- Dual-file fail-closed flag precedence unchanged (status still reports PAUSED).
- `operation` retained on `_cleanPayload` signature for call compatibility; unused intentionally.

### 7.3 Regression tests

| Suite | Result |
|-------|--------|
| `npm run test:peshawar-cloud-redaction` | **10/10 PASS** |
| `npm run test:peshawar-cloud-status` | **8/8 PASS** |
| `npm run test:peshawar-cloud-launch` | **8/8 PASS** |

### 7.4 Runtime confirmation (post-change)

```text
npm run provision-cloud -- --disable
→ Cloud synchronization paused (QMS_DISABLE_CLOUD_SYNC=1).

npm run peshawar:supabase:status
→ Flag in .env: 1
→ Flag in supabase.env: 1
→ Effective flag: 1 (fail_closed_pause)
→ Cloud sync worker flag: PAUSED
→ HTTP worker port 5100: not listening
→ Status summary: PAUSED
```

---

## 8. Outstanding actions (require explicit authorization)

1. Apply `backend/db/cloud-replica-only/001_users_password_nullable_cloud_replica.sql` on Supabase only.
2. Apply section 6.2 redaction UPDATEs for device/vault/PII columns.
3. Verify residue counts = 0; confirm local auth still healthy.
4. Rotate exposed device/view tokens locally; plan service-role key rotation separately.
5. Harden RLS / revoke broad `anon`/`authenticated` grants (prior report).
6. Only then consider re-enabling cloud sync — **not done in this review**.
7. Disposition outbox #51 / #52 under a separate change control.

---

## 9. Verification commands (safe / read-only)

```powershell
npm run peshawar:supabase:status
npm run test:peshawar-cloud-redaction
npm run test:peshawar-cloud-status
npm run test:peshawar-cloud-launch
npm run provision-cloud -- --disable
```

Do **not** run `syncOnce`, live migrate of cloud-replica-only SQL, or token rotation without written authorization.

---

## 10. Remaining risks

| Risk | Severity | Mitigation |
|------|----------|------------|
| Historical bcrypt hashes still on Supabase until authorized redaction | High | Section 6 plan; sync stays paused |
| Re-enable before cloud DROP NOT NULL → user INSERT upsert failures | Medium | Gate re-enable on verified nullable + residue checks |
| `service_role` bypasses RLS; broad grants remain | High | Separate RLS remediation |
| Deprecated sentinel string still in source | Low | Never injected; remove in a later cleanup if desired |
| Device tokens previously synced remain valid until local rotation | High | Rotate after cloud NULL |

---

## 11. Files changed / added

| Path | Change |
|------|--------|
| `backend/services/syncService.js` | Option B: never send `users.password`; deprecate sentinel injection |
| `tests/peshawarCloudSyncPayloadRedaction.test.js` | Assert omit-on-INSERT + no sentinel injection |
| `backend/db/cloud-replica-only/README.md` | **Added** — safety rules |
| `backend/db/cloud-replica-only/001_users_password_nullable_cloud_replica.sql` | **Added** — authorized-later cloud DDL+redact |
| `scratch/analyze-sentinel-bcrypt.js` | **Added** — local sentinel format/compare probe (no network) |
| `PESHAWAR_FINAL_CLOUD_AUTH_REPLICATION_REVIEW.md` | **This report** |

**Not changed:** shared `backend/db/migrations/*`, Branch 1, local auth schema, live Supabase data, sync enablement.
