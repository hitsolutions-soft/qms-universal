# PESHAWAR_SUPABASE_SYNC_VERIFICATION_REPORT

**Project:** HitzQMS — IBCC Peshawar Branch 2  
**Version:** 1.0.24  
**Date:** 2026-11-02  
**Scope:** Optional Supabase cloud sync configuration + worker startup for isolated Peshawar development  

---

## 1. Root cause identified

The isolated launcher `scripts/launch-peshawar-dev.js` **always overrode** the Peshawar runtime cloud configuration when spawning Electron:

```js
QMS_DISABLE_CLOUD_SYNC: '1',
SUPABASE_URL: '',
SUPABASE_KEY: '',
SUPABASE_ANON_KEY: '',
SUPABASE_SERVICE_ROLE_KEY: '',
```

Even though `.peshawar-dev/runtime/.env` and `supabase.env` correctly contained:

- `QMS_DISABLE_CLOUD_SYNC=0`
- Valid Peshawar Supabase URL / anon / service_role keys

**Why this broke sync specifically:**

1. Electron inherited `QMS_DISABLE_CLOUD_SYNC=1` from the launcher.
2. Electron passed that flag to the Express backend child.
3. `backend/server.js` loads dotenv from the isolated runtime `.env` (`override: true`), which would restore credentials from file, **but then restores the explicit process `QMS_DISABLE_CLOUD_SYNC` value** captured before dotenv — so the launcher’s forced `1` won.
4. Startup therefore took the paused branch (`checkConnectivity` only) and **did not call `syncService.start()`**.
5. The launcher banner always printed `Cloud sync: DISABLED (default)` regardless of runtime files.

**Secondary issue fixed:** Admin HTTP configure/disconnect in `backend/routes/sync.js` could resolve env paths to `backend/.env` or `ProgramData\HospitalQMS\.env` even under `QMS_PESHAWAR_DEV=1`. It now fails closed to `.peshawar-dev/runtime/.env` only.

**Not a defect:** `syncService` lifecycle itself (start-once, pause, retry, outbox ack/fail) is sound once configuration is actually enabled.

---

## 2. Files inspected

| File | Role |
|------|------|
| `scripts/launch-peshawar-dev.js` | Child env + banner (root cause) |
| `scripts/peshawar-supabase-env.js` | Shared env parse/status helpers |
| `scripts/peshawar-supabase-connect.js` | Writes isolated `.env` + enable/pause flag |
| `scripts/peshawar-supabase-status.js` | Status cheatsheet |
| `backend/server.js` | dotenv precedence + `syncService.start()` gate |
| `backend/config/supabase.js` | Supabase client manager |
| `backend/services/syncService.js` | Outbox worker |
| `backend/routes/sync.js` | Sync status/configure/disconnect APIs |
| `backend/scripts/provision-cloud-sync.js` | Peshawar-aware provisioning path |
| `main.js` | Electron → backend child env passthrough |
| `.peshawar-dev/runtime/.env` | Summarized keys only (no secrets logged) |
| `.peshawar-dev/runtime/supabase.env` | Summarized keys only |
| `tests/peshawarDevIsolation.test.js` | Isolation suite |

---

## 3. Files modified

| File | Change type |
|------|-------------|
| `scripts/peshawar-supabase-env.js` | Added `resolveCloudLaunchEnv()` |
| `scripts/launch-peshawar-dev.js` | Propagate real cloud env; truthful banner; merge `supabase.env` into runtime `.env` |
| `backend/routes/sync.js` | Peshawar isolation for configure/disconnect env path |
| `tests/peshawarCloudSyncLaunchEnv.test.js` | **New** unit tests |
| `package.json` | Added `test:peshawar-cloud-launch` script |
| `PESHAWAR_SUPABASE_SYNC_VERIFICATION_REPORT.md` | **New** this report |

No Branch 1 / ProgramData / migration / ticket / print / voice modules were changed.

---

## 4. Exact changes made

### 4.1 `resolveCloudLaunchEnv()` (`scripts/peshawar-supabase-env.js`)

- Default remains **paused** when flag unset.
- Enable (`0`) only when real non-placeholder `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` exist.
- If enable requested without credentials → **force pause** + warning (fail closed).
- Always returns explicit string keys (empty when not provisioned) so parent-process Branch 1 secrets cannot leak into the child via `...process.env` inheritance.
- Banner labels: `NOT PROVISIONED` / `PAUSED` / `ENABLED`.

### 4.2 Launcher (`scripts/launch-peshawar-dev.js`)

- `writeIsolatedEnv()` merges cloud keys from `supabase.env` (dedicated wins) + preserves `QMS_DISABLE_CLOUD_SYNC` (default `1` on fresh installs).
- `buildPeshawarCloudChildEnv()` resolves effective cloud env after writing `.env`.
- Child Electron env now uses resolved values instead of hard-coded disable/empty keys.
- Banner prints **actual** `cloudEnv.bannerLabel` (no hard-coded DISABLED line).
- Still never reads `C:\ProgramData\HospitalQMS`.

### 4.3 Sync routes (`backend/routes/sync.js`)

- Under `QMS_PESHAWAR_DEV=1`, configure/disconnect persist only to `QMS_RUNTIME_ROOT/.env`.
- Missing `QMS_RUNTIME_ROOT` → HTTP 500, refuse ProgramData fallback.

---

## 5. Environment configuration flow (after fix)

```text
.peshawar-dev/runtime/supabase.env   (dedicated cloud keys + flag; wins)
                 |
                 v
.peshawar-dev/runtime/.env           (local PG + mirrored cloud keys/flag)
                 |
                 v
launch-peshawar-dev.js
  writeIsolatedEnv() merge
  resolveCloudLaunchEnv()
  spawn Electron with:
    QMS_DISABLE_CLOUD_SYNC = 0|1 (effective)
    SUPABASE_*               (real keys if provisioned, else '')
    DOTENV_CONFIG_PATH       = isolated runtime .env
                 |
                 v
main.js (Peshawar mode)
  passes process cloud env into Express child
  defaults disable flag to 1 only if unset
                 |
                 v
backend/server.js
  loads isolated .env (never ProgramData)
  restores explicit QMS_DISABLE_CLOUD_SYNC from process
  if flag != '1' → syncService.start()
                 |
                 v
syncService.js
  probe connectivity → supabaseManager.initialize()
  outbox loop every 5s when online and not paused
                 |
                 v
Peshawar Supabase project (replica only; local PG authoritative)
```

---

## 6. Sync worker initialization verification

### Code-level (static)

| Check | Result |
|-------|--------|
| `syncService.start()` called from `runStartupDatabaseInitialization` when flag ≠ `1` | Confirmed in `backend/server.js` |
| Paused path only probes connectivity | Confirmed |
| `start()` idempotent (`if (_syncTimer && _probeTimer) return`) | Confirmed |
| `syncOnce` returns `{status:'paused'}` when disabled | Confirmed + executed |
| Failed items stay retryable via `markOutboxFailed` | Confirmed in code |
| Successful items acknowledged via `markOutboxSynced` | Confirmed in code |
| Offline skip without crashing local ops | Confirmed in code |

### Local runtime (executed)

Short-lived isolated backend on **port 5199** (not 5000/5100), using Peshawar PG **5434** and resolved cloud env:

| Observation | Result |
|-------------|--------|
| Loaded env from `.peshawar-dev/runtime/.env` | Yes |
| Local PG connected on 5434 | Yes |
| Log line: `SyncService: Starting outbox synchronization loop` | **Yes** (worker started) |
| `/api/sync/status` → `isPaused: false`, `isProvisioned: true` | **Yes** |
| Health `cloudSync.disabled` | `false` |
| Immediate `isOnline` | `false` briefly (probe still racing at first poll) |
| Pending outbox count observed | **153** |

Process was stopped quickly afterward. **No intentional outbox drain / cloud upsert was authorized or completed as part of this verification.**

### Actual Supabase connectivity (executed, read-only)

Against project `https://gyfhbulsjpzbretqykjy.supabase.co` (keys redacted):

| Check | Result |
|-------|--------|
| HTTP GET `/rest/v1/` with service role | **PASS** HTTP 200 |
| `supabaseManager.initialize()` | **PASS** CONNECTED (~561–794 ms) |
| `syncService.checkConnectivity()` | **PASS** ONLINE |

### Successful real outbox synchronization

| Check | Result |
|-------|--------|
| Live outbox upsert/delete to Supabase | **NOT EXECUTED** (no authorization to modify live cloud records; 153 pending rows would have been pushed) |

---

## 7. Tests performed and actual results

### A. Code-level / unit (executed)

```text
npm run test:peshawar-cloud-launch
→ 8 passed, 0 failed

npm run test:peshawar-isolation
→ 14 passed, 0 failed

npm run peshawar:supabase:status
→ Cloud sync: ENABLED, Provisioned API: YES
  (Peshawar runtime only; Branch 1 never used)
```

Scenario matrix covered by unit + probes:

| Scenario | Expected | Actual |
|----------|----------|--------|
| Flag unset | Paused | PASS |
| `QMS_DISABLE_CLOUD_SYNC=1` + valid creds | Paused, credentials retained | PASS |
| `QMS_DISABLE_CLOUD_SYNC=0` + valid creds | Enabled | PASS |
| `=0` without credentials | Fail closed → paused | PASS |
| Placeholder credentials | Treated as missing | PASS |
| Missing creds connectivity | Offline / not_provisioned | PASS |
| `syncOnce` while paused | `{status:'paused'}` | PASS |
| `start()` once + idempotent + `stop()` | Timers set / reused / cleared | PASS |

### B. Local runtime verification (executed)

- Isolated backend boot with enable flag → worker start log + `isPaused:false` → **PASS**
- Application full Electron relaunch UI session after fix → **NOT re-run in this session** (port 5100 was free; user should relaunch)

### C. Actual Supabase connectivity (executed)

- REST + manager initialize + sync connectivity probe → **PASS**

### D. Successful real outbox synchronization

- **NOT EXECUTED / NOT CLAIMED PASS**

### E. Branch 1 isolation (executed after all probes)

| Port | Role | After tests |
|------|------|-------------|
| 5000 | Branch 1 HTTP | Still LISTENING |
| 5433 | Branch 1 PostgreSQL | Still LISTENING |
| 5434 | Peshawar PostgreSQL | Still LISTENING |
| 5100 | Peshawar app HTTP | free (app not running) |
| 5199 | Temporary probe | free (probe killed) |

No ProgramData writes, no Branch 1 service stop/start, no DB drop/reset, no re-migration required (schema already up to date).

---

## 8. Security and Branch 1 isolation verification

| Rule | Status |
|------|--------|
| Never modify Branch 1 services | PASS (5000/5433 remained listening) |
| Never use `C:\ProgramData\HospitalQMS` for Peshawar cloud env | PASS (runtime `.peshawar-dev` only) |
| Never delete/reset databases | PASS |
| Never reapply migrations unnecessarily | PASS (migrator reported up to date) |
| No service_role in frontend / installer packaging | Unchanged; keys only in isolated runtime env / server process |
| No secrets printed in diagnostics | PASS (masked URL / redacted lengths only) |
| Empty child `SUPABASE_*` when not provisioned clears inherited parent secrets | PASS by design in resolver |

---

## 9. Remaining risks / unverified items

1. **Full Electron `npm run dev:peshawar` session after the fix** was not visually re-validated in this session. Code + short-lived backend prove the env path; user should relaunch once.
2. **Live outbox synchronization of the existing 153 pending rows was not run** here. On next enabled launch, `syncService` will begin pushing them to the Peshawar Supabase project.
3. First `/api/sync/status` poll can briefly show `internet_unavailable` until the initial connectivity probe + `supabaseManager.initialize()` finish (observed race; recovers on next probe ~10s).
4. Admin UI `/api/sync/configure` on non-Peshawar installs still uses ProgramData/dev `.env` (unchanged production path).
5. Network partitions after enable are designed to pause delivery and retry; long multi-hour reconnect soak was not re-tested in this pass.
6. Physical multi-counter LAN load / printer / video tooling remain outside this sync fix scope.

---

## 10. Exact commands to execute next

```powershell
# 1) Confirm isolated status (no secrets printed)
npm run peshawar:supabase:status

# 2) Unit regression for the launcher fix
npm run test:peshawar-cloud-launch
npm run test:peshawar-isolation

# 3) Restart isolated Peshawar app so Electron/backend inherit the fixed env
#    Close any previous Peshawar Electron window first.
npm run dev:peshawar
```

**Expected launcher banner after fix (with your current files):**

```text
Cloud sync: ENABLED
```

**Then in the running app / API:**

```powershell
# Health should show cloud sync not disabled
Invoke-RestMethod http://127.0.0.1:5100/api/health | ConvertTo-Json -Depth 6

# Sync status (public status route)
Invoke-RestMethod http://127.0.0.1:5100/api/sync/status | ConvertTo-Json -Depth 6
```

Expect eventually:

- `isPaused: false`
- `isProvisioned: true`
- `isOnline: true` (when internet + Supabase reachable)
- `pendingCount` decreasing as outbox drains

**To pause again without deleting credentials:**

```powershell
$env:QMS_PESHAWAR_DEV='1'
$env:QMS_RUNTIME_ROOT="$PWD\.peshawar-dev\runtime"
$env:QMS_PESHAWAR_CLOUD_PROVISION='1'
npm run provision-cloud -- --disable
npm run dev:peshawar
```

**Important:** Reloading with sync enabled **will start real cloud writes** for pending outbox rows (~153 observed). That is expected after `connect --enable`. If you need a dry run without cloud mutation, keep `QMS_DISABLE_CLOUD_SYNC=1` until you explicitly authorize live sync.

---

## Summary verdict

| Layer | Verdict |
|-------|---------|
| Root cause | Confirmed and fixed (launcher hard override) |
| Code-level verification | PASS |
| Local runtime worker start | PASS (short-lived backend) |
| Actual Supabase connectivity | PASS (read-only) |
| Successful real outbox sync | **Not executed / not claimed** |
| Branch 1 isolation | PASS |

Local PostgreSQL remains authoritative. Supabase remains the optional cloud replica destination for IBCC Peshawar only.
