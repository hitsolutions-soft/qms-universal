# HitzQMS IBCC Peshawar — Ticket Sequence Reset Fix Report

**Project:** HitzQMS IBCC Peshawar v1.0.24  
**Date:** 2026-11-03  
**Scope:** Sequence numbering restart blocked by historical skipped tickets  
**Operation:** A — Reset ticket numbering only (not pending clear, not destructive wipe)  
**Cloud sync:** Remains PAUSED  
**Branch 1 ports 5000 / 5433:** Untouched  
**Peshawar ports:** HTTP 5100 / PostgreSQL 5434  

---

## Exact root cause

`backend/services/sequenceResetService.js` treated **skipped** tickets as live blockers:

```js
// BEFORE (incorrect)
const active = `t.status IN ('waiting','called','serving','hold','skipped') OR EXISTS
 (SELECT 1 FROM counters c WHERE c.current_ticket_id=t.id)`;
```

Effects:

1. Departments with only skipped/completed/cancelled history failed reset with HTTP 409.
2. The Pending Tickets UI (waiting-only) could be empty while reset still failed — skipped tickets never appear there, but still blocked numbering.
3. The sequence-reset dialog disabled departments whenever `activeTickets > 0`, and that count included skipped history.

This matches the reported Equallance (`E`) case: Pending Tickets empty, skipped tickets remaining, reset refused.

---

## Previous versus corrected behavior

| Condition | Before | After |
|-----------|--------|-------|
| Historical `skipped` tickets | Blocked reset | **Do not block** |
| Historical `completed` / `cancelled` | Did not block | Still do not block |
| Live `waiting` / `called` / `serving` / `hold` | Blocked reset | Still block (safe) |
| Pending Tickets empty + skipped history | Reset failed | Reset allowed |
| Ticket rows / IDs / printed numbers | Unchanged on success | Still unchanged |
| Department prefix | Preserved | Preserved |
| Next number after reset | `prefix + 001` | `prefix + 001` |
| Audit | `TICKET_SEQUENCE_RESTARTED` | Still recorded (with `historyPreserved: true`) |

### Corrected blocker predicate

```sql
t.status IN ('waiting','called','serving','hold')
AND (department_id = $1 OR same-prefix numeric series match)
```

Historical statuses explicitly excluded: `skipped`, `completed`, `cancelled`, `transferred`.

---

## Files modified

| File | Change |
|------|--------|
| `backend/services/sequenceResetService.js` | Remove skipped from blockers; report `historicalSkippedTickets`; clarify error/audit payload |
| `frontend/public/sequence-reset-v1.js` | UI copy + preview: skipped history does not block; show skipped count as informational |
| `frontend/build/sequence-reset-v1.js` | Synced static asset |
| `tests/peshawarSequenceResetSkippedTickets.test.js` | **New** isolated Peshawar regression suite |
| `package.json` | Script `test:peshawar-sequence-reset-skipped` |

Architecture preserved:

- Sequence restart → `SequenceResetService` via `POST /api/pending-queue/sequence/reset`
- Pending clear → `PendingQueueService` (unchanged)
- Legacy destructive endpoints remain **HTTP 410** in `backend/server.js`:
  - `/api/settings/reset-all-tickets`
  - `/api/settings/reset-ticket-numbers`
  - `/api/system/reset`

---

## Database safety measures

1. **No DELETE/TRUNCATE of tickets** during sequence restart.
2. **PostgreSQL transaction** with:
   - `pg_advisory_xact_lock('qms_queue_maintenance_lock')` (serializes vs ticket issuance)
   - `LOCK TABLE counters, departments, tickets IN SHARE ROW EXCLUSIVE MODE`
   - lock / statement timeouts
3. **Idempotent request IDs** via `qms_sequence_reset_requests`.
4. **State boundary** written to `qms_sequence_reset_state.reset_at` (used by daily sequence reconciliation).
5. **Department sequence** set to `current_sequence = 0` only; prefixes and history retained.
6. **Active live tickets** still refuse reset (409) so live queue numbers are not duplicated while patients are still waiting/serving.
7. Ticket `ticket_number` has **no global UNIQUE constraint** — intentional so historical E001 and a post-reset E001 can coexist as separate IDs.

---

## Live Equallance verification (read-only preview)

Against isolated Peshawar DB `hospital_qms_peshawar_dev` @ `127.0.0.1:5434` after the fix:

```json
{
  "name": "Equallance",
  "prefix": "E",
  "current_sequence": 7,
  "activeTickets": 0,
  "historicalSkippedTickets": 3,
  "nextAfterReset": "E001",
  "statusCounts": [
    { "status": "cancelled", "c": 4 },
    { "status": "completed", "c": 1 },
    { "status": "skipped", "c": 2 }
  ]
}
```

Interpretation: skipped/completed/cancelled history remains, **activeTickets = 0**, so the administrator can select Equallance and reset numbering to `E001` without clearing history.

*(This was a preview/list check only — the live Equallance department was not reset during verification to avoid changing hospital-dev operational state unexpectedly. Fixture-based reset was executed in automated tests.)*

---

## Regression test results

### Executed: `npm run test:peshawar-sequence-reset-skipped`

**Result: 13 passed, 0 failed** (2026-11-03)

Covered against isolated Peshawar PostgreSQL 5434 with a disposable fixture department (`ZQ` prefix), cleaned up after the run:

1. Reset works with skipped tickets present  
2. Reset works with only skipped/completed historical tickets  
3. Zero waiting (empty pending concept) does not prevent reset  
4–7. Skipped/completed rows, IDs, and ticket numbers preserved after reset  
8–10. Next issued ticket is `ZQ001`; historical `ZQ1000` retained; prefix correct  
11. Concurrent generate + reset produced no duplicate **waiting** numbers  
12. Active waiting ticket still blocks reset and is not deleted/renumbered  
13. Unauthenticated HTTP reset rejected (401/403) when backend reachable  
14. `TICKET_SEQUENCE_RESTARTED` audit recorded with `historyPreserved: true`  
15. No destructive global reset introduced  

### Backend syntax checks (executed)

```text
node --check backend/services/sequenceResetService.js  → OK
node --check backend/routes/pendingQueue.js            → OK
```

### Frontend build (executed)

`npm run build:frontend` completed successfully after syncing `sequence-reset-v1.js`.

### Existing suite noted but not fully runnable here

`backend/tests/test_karachi_midnight_sequence_suppression.js` — **not passed** in this session: requires disposable PostgreSQL on port **5439** (`ECONNREFUSED`). Not claimed as green.

---

## Verification of historical ticket preservation

Fixture proof (automated):

- Inserted completed + skipped tickets including `ZQ1000`
- Ran `SequenceResetService.reset`
- Re-selected each historical row by UUID
- Asserted identical `id`, `ticket_number`, and `status`
- Asserted total ticket count for the fixture department unchanged (except intentional cleanup of post-reset waiting tickets used only for “next number” checks)

---

## Verification of next ticket numbering

After reset to `current_sequence = 0`, issuance produced **`ZQ001`** (prefix preserved, restart at 001). Numbers beyond 999 remain valid for historical rows (`ZQ1000` retained unchanged).

---

## Remaining limitations

1. **Live queue tickets** (`waiting` / `called` / `serving` / `hold`) still block reset by design — they must be completed/closed first (or use Clear Pending Tickets for waiting-only cleanup, which is a separate operation).
2. After reset, **new** tickets may reuse printed numbers that already exist in history (e.g. another `E001`). This is intentional and already documented in the reset UI; records remain distinct by UUID/timestamps.
3. Administrator must **restart or reload** the running Peshawar backend process to load the updated `sequenceResetService.js` (Node caches the module at process start). Hard-refresh the browser so `sequence-reset-v1.js` updates.
4. Karachi midnight suppression suite was not executed here (missing port 5439 fixture DB).
5. Cloud sync remains paused; remote Supabase ticket rows were not modified.

---

## FINAL OBJECTIVE — status

| Requirement | Status |
|-------------|--------|
| Reset numbering despite skipped history | **Fixed** |
| Preserve historical ticket IDs/numbers/status | **Verified by automated tests** |
| Do not use Pending Tickets as sole truth | **Fixed** (service counts live statuses only) |
| Keep SequenceReset vs PendingClear separate | **Preserved** |
| Do not re-enable destructive global reset | **Preserved (410)** |
| Auth / admin checks retained | **Preserved** |
| Audit log on reset | **Verified** |
| Branch 1 / ProgramData / cloud sync untouched | **Preserved** |

Administrators can reset department ticket numbering normally even when skipped tickets remain in PostgreSQL, without deleting or damaging historical records or disrupting active queue operations.
