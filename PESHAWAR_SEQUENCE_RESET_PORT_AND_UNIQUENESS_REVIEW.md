# Peshawar Sequence Reset — Port 5439 & Ticket Uniqueness Review

**Date:** 2026-11-03  
**Mode:** Read-only investigation (no ticket/DB mutations performed for this review)  
**Cloud sync:** Confirmed paused (`QMS_DISABLE_CLOUD_SYNC=1`)  
**Branch 1:** Untouched  

---

## 1. Every meaningful reference to port 5439

Port **5439** is an intentional **disposable/local test PostgreSQL** convention used by older backend isolation suites. It is **not** the Peshawar development database.

### Project source (intentional disposable-test usage)

| File | Role |
|------|------|
| `backend/tests/test_karachi_midnight_sequence_suppression.js` | Hardcodes `port: 5439`, DB `hospital_qms_test` |
| `backend/tests/test_windows_reboot_recovery.js` | Defaults `TEST_PG_PORT` to `5439` |
| `backend/tests/setup_disposable_supabase_dest.js` | Disposable dest on `5439` |
| `backend/tests/test_elapsed_30min_outage.js` | Disposable PG on `5439` |
| `backend/tests/test_disposable_supabase_sync.js` | Defaults `LOCAL_PG_PORT` fallback to `5439` |
| `backend/tests/verify_ticket_absent_before_present_after.js` | Hardcodes `LOCAL_PG_PORT = 5439` |
| `backend/tests/test_sync_edge_cases.js` | `TEST_PORT = 5439` |
| `backend/tests/test_child_process_abrupt_crash.js` | Disposable PG on `5439` |
| `backend/tests/test_real_postgrest_sync_suite.js` | Disposable local PG on `5439` |
| `backend/tests/test_postgres_process_crash_recovery.js` | Disposable source on `5439` |
| `backend/tests/test_real_pg_offline_suite.js` | Asserts isolated disposable port `5439` |
| `scripts/test_postgres_persistence_rpc_suite.js` | Docker example mapping `-p 5439:5432` |

### Documentation only

| File | Note |
|------|------|
| `PESHAWAR_TICKET_SEQUENCE_RESET_FIX_REPORT.md` | Records that the Karachi midnight suite was skipped due to `ECONNREFUSED` on 5439 |

### Not relevant

- `frontend/node_modules/**`, packed installer `node_modules`, brotli/caniuse numeric noise — not PostgreSQL ports.

**No Peshawar runtime config** (`.peshawar-dev/runtime/.env`, `qmsRuntimePaths.js`, `launch-peshawar-dev.js`) points to 5439.

---

## 2. Which script caused the ECONNREFUSED

During sequence-reset verification, this command was run as an “existing sequence test” side check:

```text
node backend/tests/test_karachi_midnight_sequence_suppression.js
```

That script opens a Pool to:

```js
{ host: '127.0.0.1', port: 5439, database: 'hospital_qms_test', user: 'postgres', ... }
```

and fails immediately at Step 0 with:

```text
Fatal test error: Error: connect ECONNREFUSED 127.0.0.1:5439
```

Live listen probe at review time:

| Port | Listening | Meaning |
|------|-----------|---------|
| **5434** | Yes | Peshawar isolated PostgreSQL |
| **5439** | **No** | Disposable test instance not started |
| 5433 | Yes | Branch 1 PG present on machine (not used by this review) |
| 5100 | Yes | Peshawar HTTP |

---

## 3. Intentional temporary DB vs misconfiguration

**Verdict: intentional temporary/disposable test database, not a Peshawar misconfiguration.**

- Designed as a separate `hospital_qms_test` (or similar) instance on **5439** for crash/midnight/sync isolation suites.
- Requires an operator-started disposable Postgres (often Docker on `5439:5432`).
- Unrelated to Peshawar launcher env (`LOCAL_PG_PORT=5434`).
- Failure mode when that disposable instance is absent: `ECONNREFUSED` — expected, not a bug in sequence-reset logic.

---

## 4. Actual Peshawar development database

Confirmed from `.peshawar-dev/runtime/.env` and a live read-only connect:

| Setting | Value |
|---------|-------|
| Host | `127.0.0.1` |
| Port | **5434** |
| Database | **`hospital_qms_peshawar_dev`** |
| Cloud sync | `QMS_DISABLE_CLOUD_SYNC=1` (paused) |

Canonical defaults in `backend/config/qmsRuntimePaths.js`:

- `PESHAWAR_DEFAULT_DB_PORT = 5434`
- `PESHAWAR_DB_NAME = hospital_qms_peshawar_dev`
- Branch 1 remains `5000` / `5433` / `HospitalQMS` ProgramData (untouched)

Connected session reported: `{ db: 'hospital_qms_peshawar_dev', port: 5434 }`.

---

## 5. Did sequence-reset regression tests exercise the intended logic?

**Yes.** The suite that validates the skipped-ticket fix is:

```text
tests/peshawarSequenceResetSkippedTickets.test.js
npm run test:peshawar-sequence-reset-skipped
```

It:

1. Loads credentials only from `.peshawar-dev/runtime` (5434 / `hospital_qms_peshawar_dev`).
2. Asserts port === `PESHAWAR_DEFAULT_DB_PORT` (5434) and rejects Branch 1 port 5433.
3. Calls **`SequenceResetService`** directly (the production reset path used by `/api/pending-queue/sequence/reset`).
4. Inserts fixture skipped/completed history under a disposable prefix, proves reset succeeds with `activeTickets === 0`, preserves IDs/numbers, issues next `…001`, blocks when a live `waiting` ticket exists, and checks audit + concurrency serialization.

Previously recorded result: **13 passed, 0 failed**.

The **5439** Karachi midnight script was a separate, unrelated optional suite and **does not** invalidate those results.

---

## 6. `ticket_number` uniqueness — can reset to E001 conflict with history?

**No unique constraint on `ticket_number`.** Live catalog on `hospital_qms_peshawar_dev` (read-only):

| Index / constraint | Unique? | Notes |
|--------------------|---------|-------|
| `tickets_pkey` (`id`) | Yes | Row identity |
| `idx_tickets_request_id` | Yes | Idempotent issuance only (`request_id IS NOT NULL`) |
| `idx_tickets_ticket_number` | **No** | Non-unique btree lookup index |
| Other ticket indexes | No | status, department queue, timestamps, FKs |

Schema source agrees (`001_initial_schema.sql`: `ticket_number TEXT NOT NULL` with no UNIQUE; `002_indexes_constraints.sql`: non-unique `idx_tickets_ticket_number`).

**Implication:** After sequence reset, issuing a new **E001** while historical E001 (skipped/completed/cancelled) remains is **allowed**. Records stay distinct by UUID / timestamps. This is by design for history-preserving numbering restart, not a collision failure.

---

## 7. Active tickets remain protected during concurrent reset

Confirmed in current `sequenceResetService.js` and issuance functions:

1. **Blockers** count only live statuses: `waiting`, `called`, `serving`, `hold` (skipped/completed/cancelled excluded).
2. Reset refuses with **409** if any live blockers exist — no silent delete/renumber of active tickets.
3. Reset takes **exclusive** `pg_advisory_xact_lock(hashtext('qms_queue_maintenance_lock'))` plus table locks.
4. `fn_generate_ticket` takes the **shared** form of the same advisory lock, so issuance waits for / serializes with reset instead of racing into an inconsistent sequence.
5. Regression test **#11/#12** covered concurrent generate+reset (no duplicate waiting numbers) and active-waiting refusal.

---

## 8–10. Safety posture for this review

| Requirement | Status |
|-------------|--------|
| No DB/ticket mutations during this investigation | Observed (catalog/port probes + source review only) |
| Cloud sync paused | Confirmed `QMS_DISABLE_CLOUD_SYNC=1` |
| Branch 1 untouched | No Branch 1 config/data changes; 5433 listen presence noted only |

---

## Bottom line

- **`ECONNREFUSED 127.0.0.1:5439`** came from `backend/tests/test_karachi_midnight_sequence_suppression.js` expecting a disposable test Postgres that is **not running**.
- It is **not** evidence that Peshawar sequence reset is miswired.
- Peshawar remains **`hospital_qms_peshawar_dev` on 5434**.
- Sequence-reset skipped-ticket regression tests did hit the intended service logic on that DB.
- Historical **E001 reuse after reset cannot fail on a UNIQUE(`ticket_number`)** because none exists; active live tickets remain blocked from reset and are serialized via the shared maintenance advisory lock.
