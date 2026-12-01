# Peshawar Department Sequence Maintenance Review

**Product:** HitzQMS IBCC Peshawar (isolated Branch 2 development)  
**Date:** 2026-11-03  
**Database:** `hospital_qms_peshawar_dev` @ `127.0.0.1:5434`  
**Cloud sync:** remained **PAUSED** (`QMS_DISABLE_CLOUD_SYNC=1`)  
**Branch 1 / ProgramData:** not accessed  
**Investigation posture:** read-only DB inspection first; code defect fixed after root cause was evidenced

---

## 1. Exact root cause (established)

The post-cleanup drop of `current_sequence` from **5/4 → 0/0** was **not** caused by the cleanup SQL itself.

### Timeline (PKT / Asia/Karachi)

| Time | Event |
|------|--------|
| ~15:49 | Pre-cleanup `pg_dump` backup |
| ~15:50 | Cleanup `COMMIT` — tickets deleted; verification still showed sequences **A=5, E=4** |
| **15:56:22–15:56:25** | Backend **startup** ran `performDailyQueueReset()` then recovery |
| **15:56:25.480839+05** | Both departments `updated_at` stamped; sequences set to **0** |

### Log evidence (`.peshawar-dev/electron-user-data/backend.log`)

```text
🧹 LocalDAL: Running Daily Queue Maintenance (Today Start: 2026-11-02T19:00:00.000Z)...
🔄 LocalDAL: Department sequence reset to 0 for new day: Attestation
🔄 LocalDAL: Department sequence reset to 0 for new day: Equallance
✅ Essential data check completed
🏥 [QMS RECOVERY] Starting Server Restart Recovery (2026-11-03T10:56:22.502Z)...
🏢 [QMS RECOVERY] Department "Attestation" (A) current sequence: 0
🏢 [QMS RECOVERY] Department "Equallance" (E) current sequence: 0
```

`2026-11-03T10:56:22.502Z` = **15:56:22 PKT**.

### Defect mechanism

In `LocalDAL.performDailyQueueReset()` the new-day gate was:

```js
maxTodaySeq === 0 && sequenceDay !== todayKarachi
```

After cleanup, `maxTodaySeq` became **0** (no remaining tickets for today).

`sequence_date` was already Karachi **2026-11-03**, but node-pg returns PostgreSQL `DATE` as a JS `Date` at **local midnight**. On this UTC+5 host that is:

| PostgreSQL DATE | JS Date (ISO) | buggy `toISOString().slice(0,10)` | correct Karachi day |
|-----------------|---------------|-----------------------------------|---------------------|
| `2026-11-03` | `2026-11-02T19:00:00.000Z` | **`2026-11-02`** | **`2026-11-03`** |

So the code falsely concluded “new day” and executed:

```sql
UPDATE departments SET current_sequence = 0, sequence_date = ((NOW() AT TIME ZONE 'Asia/Karachi')::DATE), ...
```

**Reproduced read-only** via `scratch/universal_wat_cleanup/repro-sequence-day-bug.js`:

- `buggyWouldResetNewDay: true`
- `correctWouldResetNewDay: false`

**Not midnight maintenance.** Same Karachi calendar day; triggered by **server restart ~6 minutes after cleanup**, which always calls `performDailyQueueReset()` during essential-data init (`backend/server.js`).

**Not** admin `sequenceResetService` at that time: last `TICKET_SEQUENCE_RESTARTED` activities are **12:04:09** (earlier intentional numbering restart).

---

## 2. All code paths that update `departments.current_sequence`

| Path | Location | Behavior |
|------|----------|----------|
| Ticket issuance | `fn_generate_ticket` (migrations 003/014/020/021) | If `sequence_date` &lt; Karachi today → set to **1**; else **increment by 1** |
| Daily / startup maintenance | `LocalDAL.performDailyQueueReset()` | If no today’s tickets **and** sequence day ≠ today → set **0**; else raise to `maxTodaySeq` if higher |
| Periodic timer | `server.js` `setInterval` every 30 min | Calls `performDailyQueueReset()` |
| Startup essential data | `server.js` after setup check | Calls `performDailyQueueReset()` |
| Admin numbering restart | `sequenceResetService.reset()` | Sets selected departments to **0** + writes `TICKET_SEQUENCE_RESTARTED` |
| Admin reset-all-tickets | `LocalDAL` destructive reset path | Sets **all** departments to **0** + audit `RESET_ALL_TICKETS` |
| Generic department update | `LocalDAL.updateDepartment` | Can set `current_sequence` if caller supplies it |
| Cloud DAL daily reset | `supabaseDAL.performDailyQueueReset()` | Different rule: if today ticket count=0 and sequence&gt;0 → set 0 (**not used** while Peshawar local DAL + sync paused) |
| Tests / scripts | various isolated tests | Fixture updates only |

PostgreSQL department triggers observed: `trg_departments_updated_at`, `trg_outbox_departments` — **do not** rewrite `current_sequence`.

---

## 3. Was daily maintenance responsible?

**Yes — specifically `performDailyQueueReset()` on backend restart**, not a Karachi midnight rollover.

- Same-day `Today Start: 2026-11-02T19:00:00.000Z` (start of 2026-11-03 PKT)
- False “new day” due to DATE→UTC string bug after tickets were emptied
- 30-minute interval alone is not required to explain this event; startup path matches the log + `updated_at`

---

## 4. Is resetting to zero intended?

| Scenario | Intended? |
|----------|-----------|
| True new Karachi day, no tickets yet today | **Yes** — start fresh; next issue becomes `…001` |
| Same Karachi day, tickets deleted, `sequence_date` still today | **No** — sequence counter should remain (here 5/4) so numbering does not silently rewind |
| Explicit admin “RESET NUMBERING” | **Yes** — sets 0 by design and audits `TICKET_SEQUENCE_RESTARTED` |
| Admin “Reset All Tickets” | **Yes** — sets 0 by design and audits `RESET_ALL_TICKETS` |

The observed 15:56 reset matched the **first** branch incorrectly.

---

## 5. Actual database values (read-only verification)

| Department | prefix | `current_sequence` | `sequence_date` | `updated_at` |
|------------|--------|--------------------|-----------------|--------------|
| Attestation | A | **0** | 2026-11-03 | 2026-11-03 15:56:25.480839+05 |
| Equallance | E | **0** | 2026-11-03 | 2026-11-03 15:56:25.480839+05 |

`queue_maintenance_state.is_maintenance_active` = **false**  
`qms_sequence_reset_state` last admin reset: **2026-11-03 12:04:09** (both departments)

---

## 6. Ticket history integrity

| Check | Result |
|-------|--------|
| `tickets` row count | **0** (unchanged since cleanup; this review did not delete/modify tickets) |
| `activities` row count | **62** (unchanged; not modified) |
| Ticket-related activities | **47** preserved as audit history |
| Outbox | **not cleared/modified** in this review |
| Manual `current_sequence` UPDATE | **not performed** |

Activities diagnostic quoting (fixed for investigation): column is `"timestamp"` (reserved word). Correct form:

```sql
SELECT action, details, "user",
       ("timestamp" AT TIME ZONE 'Asia/Karachi')::text AS ts_pkt
FROM activities
ORDER BY "timestamp" DESC;
```

---

## 7. Expected next newly issued ticket numbers

`fn_generate_ticket` rules with `sequence_date = today` and `current_sequence = 0`:

- Else branch: `current_sequence = current_sequence + 1` → **1**
- Number: `prefix || LPAD(...)` → **`A001`**, **`E001`**

Predicted via read-only SQL (no `fn_generate_ticket` execution / no insert):

| Department | Predicted next |
|------------|----------------|
| Attestation | **A001** |
| Equallance | **E001** |

**Note:** Had the bug not fired, continuity after cleanup would have been **A006** / **E005**. Sequences were **not** manually restored (safety rule). After the already-applied zeroing, **A001/E001** is what issuance will produce until further tickets advance the counters.

---

## 8. Tests performed

| Test | Result |
|------|--------|
| Read-only DB timeline / activities / departments | Completed |
| Log correlation to 15:56 startup | Completed |
| `repro-sequence-day-bug.js` DATE mismatch | Confirmed buggy vs correct |
| `node tests/peshawarKarachiSequenceDayComparison.test.js` | **6 passed, 0 failed** |
| Live ticket issuance smoke | **Not executed** (would mutate tickets/sequences; prediction used instead) |

---

## 9. Changes made

| Change | Purpose |
|--------|---------|
| `backend/config/localDAL.js` — add `toKarachiDateString()` / `getTodayKarachiDateString()` | Compare calendar days in Asia/Karachi without UTC `toISOString` shift |
| `performDailyQueueReset()` uses those helpers | Prevent same-day false “new day” sequence zeroing |
| `tests/peshawarKarachiSequenceDayComparison.test.js` | Regression for the DATE comparison defect |
| Investigation scratch SQL/JS under `scratch/universal_wat_cleanup/` | Repro + readonly diagnostics |

**Not changed:** tickets, activities, outbox, migrations, cloud sync flag, Branch 1, manual sequence values.

---

## 10. Remaining risks

1. **Current counters are already 0/0** for today; next tickets will be A001/E001 even though earlier same-day numbers existed in deleted ticket rows / activity text. Acceptable after wipe + accidental zero; restoring 5/4 would require an explicit, approved sequence repair (not done here).
2. **`supabaseDAL.performDailyQueueReset()`** still uses a broader “no tickets today ⇒ zero sequence” rule without the Karachi DATE guard. Irrelevant while Peshawar uses local DAL and sync is paused; relevant if cloud DAL is used later.
3. Backend must be **restarted** (or wait for next load of `localDAL`) to pick up the fix in the running Electron/dev process.
4. Historical log noise shows Equallance repeatedly “reset for new day” on prior same-day startups — consistent with the same bug whenever that department had `maxTodaySeq === 0`.

---

## 11. Diagnostic SQL lesson

The earlier failure (`unterminated quoted identifier`) came from shell escaping of `"timestamp"`. The activities column name is **`timestamp`** and must be referenced as **`"timestamp"`** in PostgreSQL. Prefer SQL files over inline PowerShell quoting for such identifiers.

---

## Conclusion

**Confirmed cause:** after Universal WAT ticket cleanup emptied today’s tickets, a **backend restart at 15:56 PKT** ran `LocalDAL.performDailyQueueReset()`, which **incorrectly treated Karachi “today” as yesterday** because `sequence_date` was converted with `Date#toISOString().slice(0,10)` on a UTC+5 host. That zeroed both department sequences.

**Fix applied in code** so same-day maintenance/startup no longer false-triggers. **No DB sequence/ticket/activity/outbox mutations** were performed during this review beyond the prior cleanup already documented.
