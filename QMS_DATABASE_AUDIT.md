# QMS UNIVERSAL — DATABASE & DATA INTEGRITY AUDIT

**Document ID**: AUDIT-DB-2026-V1  
**Target Database**: Local PostgreSQL (Ports 5433 / 5435) & Schema Migrations  
**Classification**: Data Architecture, Integrity & Concurrency Review  
**Status**: Authoritative

---

## 1. Database Architecture Overview

QMS Universal uses **Local PostgreSQL** as the authoritative source of truth for all clinical, administrative, and queue data. The database operates in an ACID-compliant local-first posture.

### Core Metrics
- **Active Migrations**: 43 migrations (`001_initial_schema.sql` through `043_qr_tracking_and_feedback.sql`).
- **Connection Manager**: [backend/config/localPgPool.js](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/backend/config/localPgPool.js) via `pg.Pool`.
- **Default Connection Pool Sizing**: Maximum 20 connections, 30s idle timeout, 10s connection timeout.
- **Port Strategy**: Isolated ports: 5433 (Peshawar / default) and 5435 (Lahore) with active fallback scans to prevent conflict with local enterprise databases.

---

## 2. Relational Schema & Entity Map

```
+--------------------+        +--------------------+        +--------------------+
|    departments     | 1    * |      tickets       | *    1 |      counters      |
|--------------------|<-------|--------------------|------->|--------------------|
| id (PK, UUID)      |        | id (PK, UUID)      |        | id (PK, UUID)      |
| name, code, prefix |        | ticket_number      |        | counter_number     |
| current_sequence   |        | status             |        | department_id (FK) |
| queue_status       |        | department_id (FK) |        | current_ticket_id  |
+--------------------+        | assigned_counter_id|        | status, enabled    |
                              | priority_score     |        +--------------------+
                              | created_at         |                  | 1
                              +--------------------+                  |
                                        | 1                           | *
                                        |                       +--------------------+
                                        |                       |       users        |
                                        |                       |--------------------|
                                        | *                     | id (PK, UUID)      |
                              +--------------------+            | username, role     |
                              |     activities     |            | password_hash      |
                              |--------------------|            | counter_id (FK)    |
                              | id (PK, UUID)      |            +--------------------+
                              | ticket_id (FK)     |
                              | user_id (FK)       |
                              | action, timestamp  |
                              +--------------------+
```

### Key Supporting Tables
- `sync_outbox`: Transactional outbox storing all local mutations (`entity_type`, `entity_id`, `operation`, `payload`, `created_at`, `status`, `synced_at`, `next_retry_at`).
- `head_office_sync_delivery`: Audit delivery journal tracking individual destination acknowledgement from cloud ingestion (`outbox_id`, `delivered_at`, `accepted_id`, `status`).
- `feedback`: Patient feedback records linked to completed tickets.
- `login_lockouts` & `session_revocations`: Security audit and brute-force mitigation tables.

---

## 3. Database Audit Findings

### FINDING DB-01: Race Conditions in Concurrent Ticket Number Issuance under Heavy Load
- **Severity**: **High**
- **Evidence**:
  - `backend/routes/tickets.js`: Lines 45-120 and `backend/config/localDAL.js`: `getNextTicketSequence`.
  - Sequential calculation involves reading `current_sequence` from `departments`, incrementing in memory, and updating `departments.current_sequence`.
  - While Express uses an in-memory `ticketGenerateLock()` middleware, this lock is process-local and does NOT protect against multiple server processes or multi-worker clusters.
- **Business Impact**: Two patients touching two separate kiosk dispensers simultaneously could receive duplicate ticket numbers in high-traffic hospital departments.
- **Recommended Correction**: Leverage PostgreSQL sequence generators or enforce `SELECT current_sequence FROM departments WHERE id = $1 FOR UPDATE` within an explicit `BEGIN ... COMMIT` database transaction to guarantee strict atomic serialization.
- **Dependencies**: Migration 006 (`006_idempotency.sql`).
- **Testing Requirements**: Concurrency stress test simulating 20 simultaneous ticket generation requests across 2 independent database connections.

### FINDING DB-02: `sync_outbox` Table Unbounded Growth Without Automated Pruning
- **Severity**: **High**
- **Evidence**:
  - `backend/db/migrations/007_sync_outbox.sql` & `042_head_office_sync_outbox_delivery.sql`.
  - `localDAL.js`: Lines 5957-6005 mark outbox rows as `synced` or `reconciled`, but no partition policy or scheduled retention purges delivered records.
- **Business Impact**: Over months of high-volume clinic operations (1,000–3,000 tickets/day), the outbox table accumulates hundreds of thousands of rows, degrading query performance on index scans for pending sync items.
- **Recommended Correction**: Implement an automated weekly retention job purging `synced` and `delivered` rows older than 30 days while preserving records in `head_office_sync_delivery` or archiving them to an outbox history table.
- **Dependencies**: PostgreSQL pg_cron or backend periodic maintenance worker.
- **Testing Requirements**: Verify prune query against test dataset with historical outbox rows.

### FINDING DB-03: Missing Foreign Key Index on `activities.ticket_id` and `tickets.assigned_counter_id`
- **Severity**: **Medium**
- **Evidence**:
  - `backend/db/migrations/002_indexes_constraints.sql` & `020_ticket_reset_and_maintenance.sql`.
  - `tickets.assigned_counter_id` is queried frequently during counter operations (`WHERE assigned_counter_id = $1 AND status IN ('called', 'serving')`), but index coverage is partial or composite.
  - Foreign key constraints without supporting indexes cause table locks and sequential scans during cascade operations.
- **Business Impact**: Query latency spikes on counter action requests during busy clinic shifts.
- **Recommended Correction**: Add explicit partial indexes:
  `CREATE INDEX IF NOT EXISTS idx_tickets_active_counter ON tickets (assigned_counter_id, status) WHERE status IN ('called', 'serving');`
- **Dependencies**: Migration 044 (new migration).
- **Testing Requirements**: `EXPLAIN ANALYZE` on counter active ticket lookup before and after indexing.

### FINDING DB-04: Non-Atomic Maintenance Sequence Resets in Distributed Workstations
- **Severity**: **Medium**
- **Evidence**:
  - `backend/services/sequenceResetService.js` and `backend/routes/settings.js`.
  - Resetting sequences clears pending tickets, deletes active records, resets department current sequences, and clears outbox rows in multiple separate queries rather than a single atomic transaction block.
- **Business Impact**: If the application crashes or network power fails halfway through a daily reset, the database is left in a corrupted state where some department sequences are zeroed while active tickets remain in queues.
- **Recommended Correction**: Wrap all sequence reset statements inside an explicit single database transaction (`BEGIN ... COMMIT`) with transaction isolation level `SERIALIZABLE`.
- **Dependencies**: `backend/services/sequenceResetService.js`.
- **Testing Requirements**: Run `tests/peshawarSequenceResetSkippedTickets.test.js` under simulated connection failure.

---

## 4. Backup & Disaster Recovery Assessment

### Assessment of Existing Procedures
- **Pre-Upgrade Backup**: [installer/postgresql/backup-before-upgrade.ps1](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/installer/postgresql/backup-before-upgrade.ps1) executes `pg_dump.exe -F c -b -v` to `%ProgramData%\HospitalQMS\backups`.
- **Runtime Application Backup**: [backend/routes/backup.js](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/backend/routes/backup.js) exposes an admin endpoint that generates timestamped `.sql` / `.dump` files.
- **Integrity Verification**: Backups are created as binary custom format (`-F c`), preserving table blobs, constraints, and sequences.
- **Recovery Gap**: No automated backup restoration validation script exists to periodically verify that `.dump` files can be restored without errors on a clean PostgreSQL instance.
