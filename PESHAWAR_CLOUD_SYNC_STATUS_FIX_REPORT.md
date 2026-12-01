# PESHAWAR_CLOUD_SYNC_STATUS_FIX_REPORT

**Project:** HitzQMS — IBCC Peshawar Branch 2 (v1.0.24)  
**Date:** 2026-11-02  
**Outcome:** Status reporting fixed; dual-file pause persistence hardened; launcher fail-closed; users INSERT sentinel for NOT NULL cloud `password`. **Cloud sync remains PAUSED. Not re-enabled.**

---

## 1. Root cause of ENABLED vs paused inconsistency

Two independent facts were previously conflated:

1. **Credentials provisioned** (`SUPABASE_URL` + service role present)  
2. **Synchronization enabled** (`QMS_DISABLE_CLOUD_SYNC=0`)

### What went wrong

| Mechanism | Behavior |
|-----------|----------|
| `npm run provision-cloud -- --disable` | Wrote `QMS_DISABLE_CLOUD_SYNC=1` primarily to `.peshawar-dev/runtime/.env` |
| `npm run peshawar:supabase:status` | Loaded env via `loadSupabaseEnv()` where **`supabase.env` overwrote `.env`** for all keys including the sync flag |
| If `supabase.env` still had `QMS_DISABLE_CLOUD_SYNC=0` | Status printed **Cloud sync: ENABLED** even though `.env` was paused |
| Launcher `writeIsolatedEnv` | Preferred dedicated `supabase.env` flag alone, so a stale `0` could silently re-enable the child process |

“Provisioned API: YES” was easy to misread as “sync enabled.” Port 5100 not listening meant **no sync worker was running** regardless of the flag text.

### Current verification (after this fix)

```text
Flag in .env             : 1
Flag in supabase.env     : 1
Effective flag           : 1 (fail_closed_pause)
Cloud sync worker flag   : PAUSED
Status summary           : PAUSED
HTTP worker port 5100    : not listening
```

---

## 2. Independent states (now reported separately)

| State | Meaning | How status shows it |
|-------|---------|---------------------|
| Credentials provisioned | Real URL + service role present | `Credentials provisioned: YES/NO` |
| Sync destination configured | Same as provisioned for this architecture | `Sync destination configured` |
| Flag in each file | Raw values | `Flag in .env` / `Flag in supabase.env` |
| Effective flag | Fail-closed merge | `Effective flag` |
| Cloud sync paused/enabled | Effective worker policy | `Cloud sync worker flag: PAUSED/ENABLED` |
| API reachable | Optional; not required for flag status | Reserved (`apiReachable`) |
| Sync worker running | Port listen + live `/api/sync/status` says not paused | `HTTP worker port` + `Live sync worker` / `Live /api/sync/status` |

**ENABLED requires credentials + effective flag 0.**  
**Worker running** additionally requires the Express process on 5100 (or configured port) with live status `isPaused=false`.

---

## 3. Files modified

| File | Change |
|------|--------|
| `scripts/peshawar-supabase-env.js` | `resolveEffectiveCloudSyncFlag` (fail-closed); `setPeshawarCloudSyncPaused`; richer `statusSummary`; launcher options for dual-file resolve |
| `scripts/peshawar-supabase-status.js` | Multi-state CLI; probes port 5100 + `/api/sync/status` when listening |
| `scripts/launch-peshawar-dev.js` | Fail-closed flag when rewriting `.env` and building child env |
| `backend/scripts/provision-cloud-sync.js` | `--disable` / `--enable` use `setPeshawarCloudSyncPaused` for both files; provision-without-enable defaults pause |
| `scripts/peshawar-supabase-connect.js` | Uses `setPeshawarCloudSyncPaused` for both files |
| `backend/services/syncService.js` | Users INSERT injects unusable bcrypt sentinel for cloud NOT NULL `password`; UPDATE omits password |
| `tests/peshawarCloudSyncStatusFlag.test.js` | **New** |
| `tests/peshawarCloudSyncPayloadRedaction.test.js` | Extended INSERT sentinel assertion |
| `package.json` | `test:peshawar-cloud-status` |
| `PESHAWAR_CLOUD_SYNC_STATUS_FIX_REPORT.md` | This report |

---

## 4. Exact behavioral fixes

### 4.1 Fail-closed flag merge

Synchronization is **enabled only if every explicit flag is `0`**.  
If either `.env` or `supabase.env` is `1`, unset, or they disagree → **PAUSED**.

### 4.2 `--disable` writes both isolated files

`setPeshawarCloudSyncPaused(true)` updates:

- `.peshawar-dev/runtime/.env`
- `.peshawar-dev/runtime/supabase.env`

Never ProgramData / Branch 1.

### 4.3 Launcher cannot silently re-enable

`writeIsolatedEnv` and `buildPeshawarCloudChildEnv` both use fail-closed resolution. A stale `supabase.env=0` cannot override `.env=1`.

### 4.4 Status CLI clarity

No longer a single ambiguous “ENABLED” line when only credentials exist. Shows provisioned vs paused vs worker.

---

## 5. `users.password` NOT NULL — secure INSERT solution

### Problem

Remote `users.password` is **NOT NULL**. Omitting `password` on cloud **INSERT** can fail PostgREST/Postgres constraints. Omitting on **UPDATE** is fine (column unchanged).

### Implemented solution (local code only; no cloud writes in this pass)

| Operation | Cloud payload password |
|-----------|------------------------|
| `users` UPDATE | **Omitted** (never sends local bcrypt) |
| `users` INSERT | Sets `CLOUD_USER_PASSWORD_SENTINEL` — a bcrypt hash whose plaintext was generated once and **discarded** (not in repo) |

Properties:

- Satisfies NOT NULL without replicating the real local hash.
- Sentinel is **not** used by local auth (local PG remains authoritative).
- Cloud must not be treated as a login authority.
- Existing cloud rows that already contain real hashes still need the **authorized redaction plan** from the prior remediation report (not executed here).

Alternative (proposed, not applied): `ALTER TABLE users ALTER COLUMN password DROP NOT NULL` then NULL secrets — requires explicit remote authorization.

---

## 6. Tests performed

```text
npm run test:peshawar-cloud-status
→ 8 passed, 0 failed
  - disagreeing flags => PAUSED
  - both 0 => ENABLED effective
  - unset => PAUSED
  - launcher fail-closed
  - statusSummary fields
  - setPeshawarCloudSyncPaused writes both files
  - restart persistence leaves both at 1

npm run test:peshawar-cloud-redaction
→ 9 passed, 0 failed
  - UPDATE omits real password
  - INSERT uses sentinel ≠ local hash
  - syncOnce paused when disabled

npm run provision-cloud -- --disable
→ paused message

npm run peshawar:supabase:status
→ Status summary: PAUSED; both flags 1; port 5100 not listening
```

**No Supabase INSERT/UPDATE/DELETE** were performed. Outbox #51/#52 untouched. Branch 1 untouched.

---

## 7. Remaining risks

1. Historical cloud user rows may still hold real bcrypt hashes until authorized redaction.
2. Local `sync_outbox` payloads may still contain full row snapshots including secrets at rest.
3. Sentinel INSERT satisfies schema but is useless for cloud-side login (intentional).
4. If someone manually sets only one file to `0` and the other to `0`, sync can enable — both must be intentional.
5. Status “worker running” detection requires app up on 5100; correctly reports not running when port is free.

---

## 8. Verification commands

```powershell
# Should show PAUSED + both flags 1
npm run peshawar:supabase:status

# Disable both files explicitly
$env:QMS_PESHAWAR_DEV='1'
$env:QMS_RUNTIME_ROOT="$PWD\.peshawar-dev\runtime"
$env:QMS_PESHAWAR_CLOUD_PROVISION='1'
npm run provision-cloud -- --disable
npm run peshawar:supabase:status

# Regression
npm run test:peshawar-cloud-status
npm run test:peshawar-cloud-redaction

# Confirm files (no secrets printed)
Select-String -Path .peshawar-dev\runtime\.env,.peshawar-dev\runtime\supabase.env -Pattern 'QMS_DISABLE_CLOUD_SYNC'
```

Expected:

```text
Cloud sync worker flag   : PAUSED
Status summary           : PAUSED
QMS_DISABLE_CLOUD_SYNC=1  (both files)
```

---

## 9. Completion state

| Item | State |
|------|-------|
| Sync disabled | **Yes** |
| Status accurate | **Yes** |
| Dual-file disable | **Yes** |
| Launcher fail-closed | **Yes** |
| User INSERT sentinel | **Implemented in code** |
| Cloud data modified | **No** |
| Tokens rotated | **No** |
| Outbox #51/#52 | **Untouched** |
| Branch 1 | **Untouched** |
| Sync re-enabled | **No** |
