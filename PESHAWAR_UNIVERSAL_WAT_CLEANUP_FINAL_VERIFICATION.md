# Peshawar Universal WAT Cleanup — Final Integrity Verification

**Product:** HitzQMS IBCC Peshawar (isolated Branch 2 development)  
**Version:** 1.0.24  
**Verification date:** 2026-11-03  
**Database:** `hospital_qms_peshawar_dev` @ `127.0.0.1:5434` only  
**HTTP:** port `5100`  
**Cloud sync:** `QMS_DISABLE_CLOUD_SYNC=1` (PAUSED) — unchanged  
**Branch 1 / `C:\ProgramData\HospitalQMS`:** not accessed  
**This verification pass:** **read-only** (no additional database mutations)

---

## Executive verdict

| Area | Status |
|------|--------|
| Ticket cleanup transaction | **Completed and COMMITTED** |
| Pre-cleanup backup | **Exists and readable** |
| Remaining ticket rows | **0** (no dummy tickets left in `tickets`) |
| Activities audit rows | **62 preserved** (legitimate history; not deleted) |
| Ticket outbox rows now | **0** (the observed “18” were transient post-DELETE captures, later removed) |
| Org config / admin / devices | **Intact** |
| Patient-facing Universal WAT UI | **No dev banner, no fake tickets, professional empty states** |
| Frontend build + cleanup tests (re-run) | **Build OK · 8/8 PASS** |
| Source video watermark (`clideo.com`) | **Still present in uploaded media** (not removable in-app) |
| Department `current_sequence` vs cleanup log | **Diverged after cleanup** — see Unverified |

---

## 1. Exact SQL cleanup operations that were executed and committed

### 1.1 Primary transaction (logged in `scratch/universal_wat_cleanup/db-cleanup-result.txt`)

Executed against **only** `hospital_qms_peshawar_dev` on port **5434**, then **`COMMIT`**:

1. `BEGIN`
2. `CREATE TEMP TABLE wat_cleanup_tickets AS SELECT … FROM tickets` → **18 candidate rows**
3. Inventory `SELECT`s (status breakdown + ticket numbers; patient names were empty/`(none)`)
4. `DELETE FROM sync_outbox WHERE entity_type = 'tickets'` → **`DELETE 81`**
5. `DELETE FROM tickets` → **`DELETE 18`**
6. `UPDATE counters SET current_ticket_id = NULL, status = 'active' … WHERE …` → **`UPDATE 0`** (no busy counters)
7. Post-delete verification `SELECT`s (remaining tickets = 0; departments/counters/displays/users/activities/settings/sequences preserved)
8. **`COMMIT`**

**Not executed in that transaction:**

- No `DELETE`/`TRUNCATE` on `activities`, `departments`, `counters`, `dispensers`, `displays`, `users`, `system_settings`, `media_files`
- No sequence-reset SQL (`current_sequence` was **not** updated by this script)
- No Branch 1 / port 5433 access
- No cloud-sync enablement

### 1.2 Follow-up outbox cleanup (separate statement after COMMIT)

After the committed delete of tickets, `trg_outbox_tickets` had inserted **18 new** `sync_outbox` rows (`entity_type = 'tickets'`, DELETE operations). A **second** statement then ran:

```sql
DELETE FROM sync_outbox WHERE entity_type = 'tickets';  -- DELETE 18
```

**Current state:** `entity_type = 'tickets'` outbox count = **0**.

### 1.3 This verification pass

**No additional database writes.** Only `SELECT` / `pg_restore -l` inspection.

---

## 2. Pre-cleanup database backup

| Item | Value |
|------|--------|
| Path | `scratch/universal_wat_cleanup/hospital_qms_peshawar_dev_BEFORE_ticket_cleanup_20261103_154937.dump` |
| Format | PostgreSQL custom (`pg_dump -F c`) |
| Size | 260,949 bytes |
| Created | 2026-11-03 15:49:38 |
| `pg_restore -l` | Readable; TOC entries **285**; dump version 1.14; source DB **15.19**; includes `public.tickets` |

Backup was taken **before** the cleanup `BEGIN`/`COMMIT`.

---

## 3. Before-and-after counts

Sources: pre-cleanup live queries + committed cleanup log + post-cleanup read-only queries.

| Table / entity | Before cleanup | After cleanup (now) | Notes |
|----------------|----------------|---------------------|--------|
| **tickets** | **18** | **0** | All removed; classified as Peshawar-dev test issuance |
| **activities** | **62** | **62** | Preserved (audit). All `ticket_id` now **NULL** via `ON DELETE SET NULL` |
| **departments** | **2** | **2** | Attestation, Equallance |
| **counters** | **2** | **2** | Equallance #1, Attestation #2; both `active`, no current ticket |
| **dispensers** | **2** | **2** | DISP-01 online, DISP-02 offline |
| **displays** | **4** | **4** | WAIT-01…04; WAIT-03 remains `universal` |
| **users** | **5** | **5** | Includes active `admin` |
| **sync_outbox (tickets)** | **81** then briefly **18** after DELETE | **0** | See §7–§8 |
| **sync_outbox (all)** | ~856 before first ticket-outbox wipe | **786** (637 pending / 149 synced at verification) | Non-ticket entities remain; cloud sync still paused |

### Ticket candidates removed (no patient PII)

All 18 had **empty patient names**. Status mix: cancelled 5, completed 5, skipped 3, waiting 5. Numbers observed (dev test prefixes only): `A001`–`A005`, `E001`–`E007` (including re-used numbers across cancelled/completed cycles). **No remaining ticket rows** to inspect now.

---

## 4. Activities (62) — legitimate audit vs demo content

### Trigger fact

`activities` has **`trg_outbox_activities AFTER INSERT`** only (not AFTER DELETE/UPDATE). Deleting tickets did **not** insert new activity rows; it only nullified `activities.ticket_id`.

### Classification

| Class | Count | Treatment |
|-------|------:|-----------|
| Ticket-lifecycle audit (`TICKET_*`, `PENDING_TICKET_CLOSED`, etc.) | **47** | **Legitimate historical audit** of prior operations (including the removed test tickets). **Preserved by design.** |
| Configuration / device audit (`DISPLAY_*`, `COUNTER_CREATED`, `DISPENSER_*`, `create_department`, etc.) | **15** | **Legitimate org/device history.** Preserved. |
| Rows with `ticket_id` still set | **0** | FK cleared when tickets deleted |

**Important distinction:** These 62 rows are **not “live queue dummy data”** shown on Universal WAT. They are **audit history**. They must not be confused with fake on-screen tickets. Per retention/integrity requirements they were **not deleted**.

---

## 5. Remaining ticket records / confirmed dummy status

| Check | Result |
|-------|--------|
| `SELECT COUNT(*) FROM tickets` | **0** |
| Confirmed dummy/demo tickets still in DB | **None remaining** |
| Confirmed dummy tickets that **were** removed | **All 18** listed in the cleanup log (empty patient fields; rapid same-day issuance/cancel/skip/complete patterns) |

No patient information is printed in this report beyond noting that patient_name was empty for every removed row.

---

## 6. The “18 OUTBOX_TICKETS_LEFT” observation explained

### What those 18 rows were

At the end of the **committed** cleanup transaction, verification reported:

```text
OUTBOX_TICKETS_LEFT | 18
```

**Cause:** table trigger

```text
trg_outbox_tickets
  AFTER INSERT OR DELETE OR UPDATE ON public.tickets
  → fn_capture_sync_outbox()
```

Deleting 18 tickets **created 18 new outbox DELETE events** for `entity_type = 'tickets'`.

They were **not** leftover pre-cleanup pending ticket payloads (those 81 were deleted earlier in the same transaction). They were **fresh capture-of-delete** rows created by the trigger during cleanup.

### Status then vs now

| Moment | Ticket outbox rows | Meaning |
|--------|-------------------:|---------|
| Mid-transaction after `DELETE tickets` | 18 | Newly captured DELETE ops; with sync paused they would sit **pending** if left alone |
| After follow-up `DELETE FROM sync_outbox WHERE entity_type='tickets'` | 0 | Those 18 removed from local outbox |
| Verification now | **0** | No pending/synced/blocked ticket outbox rows |

**Blocked?** No special “blocked” status observed in outbox (`status` values in use: `pending` / `synced` only). Cloud worker remains **paused** via env, so even non-ticket pending rows are **not being actively pushed**.

### Did cleanup trigger additional outbox events?

| Source | Fired? | Effect |
|--------|--------|--------|
| `trg_outbox_tickets` on `DELETE FROM tickets` | **Yes** | +18 ticket DELETE outbox rows (later removed) |
| `trg_outbox_activities` | **No new activity inserts** from ticket delete | Activities unchanged at 62; only `ticket_id` nulled |
| Non-ticket outbox after cleanup | Ongoing app/UI updates | e.g. latest outbox timestamp `2026-11-03 15:56:42+05` (post-cleanup, non-ticket); pending count drifted slightly during normal use |

---

## 7. Organization configuration & administrator integrity

| Asset | Status |
|-------|--------|
| `system_settings.hospital_name` | `Inter Boards Coordination Commission (IBCC)` |
| Setup complete | `true` |
| Departments | Attestation (`A`), Equallance (`E`) — both active |
| Counters | 2 configured, active, no current ticket |
| Dispensers | 2 preserved |
| Displays | WAIT-01…04 preserved; WAIT-03 = universal + media assignment retained |
| Media files | 1 preserved (WAIT-03 advertisement) |
| Admin user | `admin` / role `admin` / `is_active = true` |
| Cloud sync flag | `QMS_DISABLE_CLOUD_SYNC=1` still set |

---

## 8. Frontend code inspection (duplicates / unreachable / CSS)

### `UniversalDisplayLayout.js`

| Finding | Assessment |
|---------|------------|
| Duplicate `import` lines | **None** (single import block per module) |
| Duplicate `export default` | **None** (one export) |
| Multiple `return` statements | **16** — normal for hooks (`return () => cleanup`), early exits, `useMemo`, and the single JSX return. **No unreachable second component return.** |
| Unused prop | `audioActivationSuccess` is accepted but unused (minor lint smell; not a duplicate return) |
| Fake/hardcoded tickets | **None** |
| Empty-state copy | `Waiting for tickets` / `No tickets waiting` / `No recent calls` |

### `App.js` banner

- `isPatientFacingDisplayPath()` hides `PeshawarDevBanner` on `/waiting`, `/waiting-area`, `/display`, `/reception`, `/department`.
- Banner **still available** on admin/operator routes (diagnostics preserved; does not falsely claim sync is enabled).

### `UniversalDisplay.css` redundant declarations

Cascade layering (not identical dead copies of whole files):

| Selector | Rule occurrences | Notes |
|----------|------------------:|-------|
| `.universal-card-ticket-number` | **4** | Base size + `@media 1600` + `@media 1366` + later `clamp(…) !important` (v1.0.14 block wins) |
| `.universal-ticket-card` | **4** | Base + media queries + `min-width/flex-shrink` additive block |
| `.universal-queue-list` | **2** | Base `overflow:hidden` then later `overflow-y:auto; min-height:0` |
| `.universal-video-branding` | **2** | Base + `@media max-width 1366` tweak |

**Impact:** cosmetic/cascade debt only; does not inject dummy data or banners. Safe to consolidate in a later polish pass; **not** a functional integrity failure.

Also present at bottom of the same CSS file: `.qc-org-brand` / `.counter-patient-screen` rules (shared leftovers unrelated to Universal WAT layout). Non-blocking.

---

## 9. Live Universal WAT verification (WAIT-03)

Runtime checks after rebuild:

| Check | Result |
|-------|--------|
| Dev banner element (`data-qms-dev-banner`) | **Absent** |
| Text: Development / v1.0.24 / Cloud sync disabled | **Absent** on patient display |
| Fake ticket numbers on screen | **Absent** |
| Empty states | Present as designed |
| Org branding | Logo + `INTER BOARDS COORDINATION COMMISSION (IBCC)` one line |
| LIVE indicator + clock/date + fullscreen | Present in header |
| Video playback | Active; **source watermark `clideo.com` still visible** (replace media with licensed clean asset) |

Screenshot artifacts:

- Before (prior session): `scratch/universal_wat_cleanup/universal-wat-BEFORE-1920x1080.png`
- After verification: `scratch/universal_wat_cleanup/universal-wat-AFTER-cleanup-1920.png`

---

## 10. Regression re-run (this verification)

| Suite | Result |
|-------|--------|
| `node tests/peshawarUniversalWatCleanup.test.js` | **8 passed, 0 failed** |
| `npm run build:frontend` | **Succeeded** (`main.640b9185.js`, `main.f1c8cbe0.css`) |

Cloud sync remained paused. No Branch 1 access.

---

## 11. Clear status buckets

### Completed cleanup

- Removed **18** synthetic/dev ticket rows from isolated Peshawar DB
- Removed ticket `sync_outbox` rows (81 pre-existing + 18 DELETE-triggered)
- Patient-facing banner suppressed on Universal WAT / public displays
- Header/empty-state UI cleanup shipped and rebuilt
- Config entities preserved; activities count unchanged at 62

### Remaining dummy / sample concerns

- **No dummy tickets remain in `tickets`**
- **Uploaded advertisement video still contains external `clideo.com` watermark** (content issue, not DB/UI fake queue data)
- Activities still contain **historical ticket-lifecycle audit** of those test tickets (by design — not live UI data)

### Legitimate historical / configuration data (preserve)

- 62 `activities` rows  
- Departments, counters, dispensers, displays, users, settings, media  
- Non-ticket `sync_outbox` history (pending while sync paused)

### Unverified / residual notes

1. **`departments.current_sequence`:** cleanup log at COMMIT showed Attestation **5** / Equallance **4**; read-only verification later showed both **0**. Cleanup SQL did **not** update sequences. `TICKET_SEQUENCE_RESTARTED` activities are timestamped **12:04** (before cleanup). **Cause of post-cleanup sequence drift is unverified** in this pass (possible later admin/UI action). Not re-mutated here.
2. Non-ticket outbox pending volume remains large while sync is paused — expected; **not** ticket dummies.
3. CSS selector redeclarations remain as cascade debt only.
4. Exact pixel-perfect 1366/1600/2560/3840 matrix was not re-measured in this integrity pass; 1920-class live WAIT-03 screenshot confirms empty professional state.

---

## 12. Safety confirmation

| Rule | Observed |
|------|----------|
| Isolated Peshawar DB only (`5434`) | Yes |
| No Branch 1 / ProgramData access | Yes |
| No additional deletes during verification | Yes |
| Cloud sync left paused | Yes (`QMS_DISABLE_CLOUD_SYNC=1`) |
| Ticket history audit (`activities`) preserved | Yes (62) |
| Credentials / patient PII not exposed | Yes |

---

## Conclusion

The Universal WAT cleanup **did commit**: all **18** identified demo/test tickets are gone, configuration and the **admin** account remain intact, **activities (62)** remain as legitimate audit history, and the previously observed **18 ticket outbox rows** were **trigger-generated DELETE captures**, subsequently cleared — **current ticket outbox = 0**. The patient-facing Universal WAT no longer shows the development banner or fake queue records; it shows accurate empty states against a live empty `tickets` table. Remaining product limitation: replace the advertisement source video to remove the third-party `clideo.com` watermark.
