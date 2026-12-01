# PESHAWAR_OUTBOX_PRE_SYNC_AUDIT

**Project:** HitzQMS — IBCC Peshawar Branch 2 (v1.0.24)  
**Audit mode:** READ-ONLY  
**Audited at:** 2026-11-02 (UTC)  
**Local DB:** `127.0.0.1:5434` / `hospital_qms_peshawar_dev`  
**Cloud project (masked):** `https://gyfhbulsjpzbretqykjy.supabase.co`  
**Branch 1:** ports 5000 / 5433 left untouched  

**Explicit non-actions:** no `syncOnce()`, no cloud writes from this audit, no local outbox updates/deletes, no migration changes, no secrets printed.

Supporting raw (redacted) artifacts:

- `verification-results/outbox-pre-sync-audit.json`
- `verification-results/outbox-pre-sync-audit-extended.json`
- `verification-results/outbox-remote-rls-readonly.json`

---

## Executive finding (critical)

**Live outbox synchronization has already occurred.**

| Metric | Count |
|--------|------:|
| Total outbox rows | **155** |
| Already synced (`synced_at` set) | **153** |
| Still pending (`synced_at` NULL) | **2** |

`sync_progress` showed `last_synced_outbox_id ≈ 157`, `sync_state = idle`, last sync around audit time.

Therefore this audit cannot truthfully frame the dataset as “pre-first-sync.” It is a **post-facto security review of what already replicated**, plus assessment of the **2 remaining pending** rows.

Connection success alone does **not** make the replicated data “safe.”

---

## 1. Total pending record count

- **Pending now:** **2**
- **Previously reported ~153 pending:** those rows are now marked **synced** (likely after `npm run dev:peshawar` with cloud sync enabled).

Pending detail (no payload values):

| Outbox ID | Entity | Op | Status | Attempts | Notes |
|----------:|--------|----|--------|---------:|-------|
| 51 | tickets | INSERT | **blocked** | 10 | FK error: `tickets_department_id_fkey` |
| 52 | tickets | DELETE | pending | 0 | Minimal delete payload; no password/token keys |

---

## 2. Records grouped by entity and operation

### Currently pending

| Entity | Operation | Count |
|--------|-----------|------:|
| tickets | INSERT | 1 |
| tickets | DELETE | 1 |

### Already synchronized (153)

| Entity | INSERT | UPDATE | DELETE | Total |
|--------|-------:|-------:|-------:|------:|
| users | 10 | 55 | 6 | **71** |
| departments | 7 | 10 | 6 | **23** |
| counters | 3 | 16 | 2 | **21** |
| tickets | 6 | 6 | 6 | **18** |
| activities | 10 | 0 | 0 | **10** |
| system_settings | 0 | 6 | 0 | **6** |
| dispensers | 2 | 2 | 0 | **4** |

Cloud row counts observed (read-only): hospitals 1, departments 1, counters 1, dispensers 2, users 4, system_settings 2, activities 10, tickets **0**, patients 0, displays 0.

Ticket cloud count 0 while local ticket outbox events synced is consistent with later DELETEs / failed inserts / ordering — not proof that ticket PII never touched cloud upsert paths.

---

## 3. Distinct payload columns (pending tickets)

Pending payloads expose these keys (names only):

`assigned_counter_id`, `assigned_counter_number`, `branch_uuid`, `call_count`, `called_at`, `cancelled_at`, `completed_at`, `created_at`, `department_id`, `dispenser_id`, `estimated_wait_time`, `generated_at`, `hold_at`, `hospital_id`, `id`, `original_ticket_id`, `patient_id`, `patient_name`, `patient_phone`, `priority`, `priority_score`, `queue_close_reason`, `queue_closed_at`, `request_id`, `served_at`, `skipped_at`, `status`, `ticket_number`, `transferred_at`, `transferred_from_id`, `updated_at`

(DELETE pending row typically carries only `id`.)

---

## 4. Sensitive column exposure findings

### 4.1 Auth / secret fields already present in synced outbox history

| Field | Synced rows with key | Non-empty | Entities |
|-------|---------------------:|----------:|----------|
| `password` | 88 | 75 | users 65, dispensers 4, counters 6 (non-empty) |
| `device_token` | 4 | 4 | dispensers |
| `device_login_token` | 4 | 2 | dispensers |
| `view_token` | 0 | 0 | — |
| `username` | 88 | 75 | users / dispensers / counters |
| `permissions` | 65 | 65 | users |
| `session_expiry` | 65 | 44 | users |

**No `session_token` / `refresh_token` / JWT secrets** were found as outbox payload keys in this audit.

### 4.2 Patient information

| Field | Pending non-empty | Synced non-empty |
|-------|------------------:|-----------------:|
| `patient_name` | 1 | 12 |
| `patient_phone` | 0 | 0 |
| `patient_id` | 0 (key may exist empty) | — |

### 4.3 Password hashing assessment (values never printed)

| Source | Classification |
|--------|----------------|
| Synced `users.password` in outbox (65) | **All bcrypt** (`$2a$` / `$2b$` / `$2y$` pattern) |
| Synced `dispensers.password` (4) | **Vault/envelope ciphertext** (not bcrypt; matches credential-vault style) |
| Synced `counters.password` (6) | **Vault/envelope ciphertext** |
| Live local `users` table | 4/4 bcrypt |
| Live local `counters` / `dispensers` | Non-bcrypt present (consistent with vault envelopes) |
| Pending outbox passwords | **None** |

**Conclusion:** No plaintext password material was detected in outbox password fields.  
**Still sensitive:** bcrypt hashes and device tokens are credential material; replicating them to cloud expands the blast radius if the Supabase project, service_role key, or DB dump is compromised.

### 4.4 Whitelist review (`backend/services/syncService.js`)

Current `TABLE_COLUMNS` **explicitly allows** cloud replication of:

- `users.password`
- `counters.password`, `counters.username`
- `dispensers.password`, `dispensers.device_token`, `dispensers.device_login_token`
- `displays.view_token`
- ticket `patient_name`, `patient_phone`

Because `_cleanPayload()` only keeps whitelisted keys, **these fields are intentionally eligible for upsert**.

---

## 5. Branch / hospital identity verification

Local identity (read-only):

| Field | Value |
|-------|-------|
| `hospitals.name` / `code` | **IBCC Peshawar Branch** / **IBCC-PESHAWAR** |
| `system_settings.hospital_name` | `IBCC` (display name drift vs hospitals row) |
| `system_settings.hospital_id` | `00000000-0000-0000-0000-000000000001` |
| `system_settings.branch_uuid` | `b93426e3-8977-41ba-822d-3bce43bec8c5` |

Pending payload consistency:

- **branch_uuid mismatches vs settings:** 0  
- **hospital_id mismatches vs settings:** 0  
- Pending tickets with **missing `hospital_id`:** 2  
- Pending tickets with **missing `branch_uuid`:** 1 (the DELETE)

Intended Supabase project:

- Runtime `supabase.env` project ref: **`gyfhbulsjpzbretqykjy`**
- `QMS_DISABLE_CLOUD_SYNC=0`
- API probe GET `/rest/v1/` → HTTP 200
- Matches the isolated Peshawar connect target (not Branch 1 ProgramData)

Hospital naming is Peshawar-branded in `hospitals`; settings tagline/name still says short `IBCC`. Identity UUID/code are consistent with a Peshawar install, not Branch 1 schema naming in this isolated DB.

---

## 6. Existing synchronization status

| Item | Result |
|------|--------|
| Synced outbox rows | **153** |
| Pending | **2** |
| Blocked | **1** (id 51, FK `tickets_department_id_fkey`, 10 attempts) |
| Failed status rows beyond blocked | none sampled beyond the blocked INSERT |
| Cloud already contains users/dispensers/counters/settings/activities | **Yes** |
| Remaining pending INSERT | **Not safe to force** until department FK dependency exists in cloud |
| Remaining pending DELETE | Low sensitivity (id-only style); operationally may delete a cloud ticket if one exists |

---

## 7. RLS findings (remote Supabase, read-only)

### Observed

- **RLS enabled** on core tables (`users`, `tickets`, `counters`, `dispensers`, `displays`, `system_settings`, `activities`, …) and many operational tables.
- **Policies present:** only **2**, both on `branch_reset_boundaries`.
- **No** `service_role_full_access` / `anon_read_*` policies from `supabase/migrations/20260824000005_rls_and_realtime.sql` were found applied.
- Table **privileges** for `anon` / `authenticated` include broad SELECT/INSERT/UPDATE/DELETE/TRUNCATE on sensitive tables (`users`, `tickets`, `dispensers`, …).

### Security interpretation

1. With **RLS ON and no per-table policies**, non-bypass roles are generally **denied** by Postgres RLS even if GRANTs exist. That currently acts as an accidental lock for `anon`/`authenticated` on most tables.
2. Supabase **`service_role` bypasses RLS**, and sync uses the service role — so sync writes succeed regardless of missing policies.
3. The intended policy pack in `supabase/migrations/...rls_and_realtime.sql` was **not** part of the applied `backend/db/migrations/001–035` push. Relying on “RLS enabled + zero policies” is fragile: adding a permissive policy later (or disabling RLS) would immediately expose tables that already hold password hashes and device tokens.
4. Sensitive columns (`password`, `device_token`, `device_login_token`, `patient_name`, `patient_phone`) **exist in the cloud schema**.

**RLS is not a substitute for excluding secrets from replication.**

---

## 8. Recommended corrections

### A. Immediate operational (no code change)

1. **Treat cloud as already containing credential material** (bcrypt user hashes + vaulted device/counter secrets + device tokens). Rotate dispenser/device tokens and consider user password resets if this project’s exposure is unacceptable.
2. **Do not clear/retry blocked outbox id 51** until the referenced department exists in cloud or the stale event is intentionally abandoned by an approved maintenance procedure.
3. **Pause sync** if further secret replication must stop:
   ```powershell
   $env:QMS_PESHAWAR_DEV='1'
   $env:QMS_RUNTIME_ROOT="$PWD\.peshawar-dev\runtime"
   $env:QMS_PESHAWAR_CLOUD_PROVISION='1'
   npm run provision-cloud -- --disable
   ```
4. Apply / review dedicated Supabase RLS policies for Peshawar (do **not** blindly apply anon write policies from the historical SQL without review).

### B. Smallest safe code changes (PROPOSED — not applied)

**File:** `backend/services/syncService.js` → `TABLE_COLUMNS`

Remove from whitelist:

| Table | Remove |
|-------|--------|
| `users` | `password` (consider also omitting `session_expiry` if unused in cloud analytics) |
| `counters` | `password` |
| `dispensers` | `password`, `device_token`, `device_login_token` |
| `displays` | `view_token` |

Optional privacy tightening:

| Table | Consider removing |
|-------|-------------------|
| `tickets` | `patient_phone` (and/or `patient_name` if cloud reports do not require them) |

**Impact if applied:**

- Future outbox upserts **stop sending** auth secrets/tokens to Supabase.
- Cloud replicas **will not** receive password/token updates; cloud cannot be used as an auth credential store (usually desirable).
- Existing cloud rows **retain already-synced secrets** until manually redacted/rotated in Supabase (separate authorized maintenance).
- Local authoritative auth **unchanged**.
- Head-office / reporting features that assumed cloud password parity would break (none required for local QMS operation).

**Suggested regression tests (not written/applied in this audit):**

1. Unit: `_cleanPayload('users', {password:'x', username:'a', id:'…'})` → no `password` key.
2. Unit: dispenser payload strips `device_token` / `device_login_token`.
3. Integration (isolated mock cloud): sync INSERT user does not include password field in outbound upsert body.
4. Negative: with whitelist change, local login still works from local PG only.

**No code was changed in this audit**, per instruction to explain impact before applying.

### C. Capture-path hardening (larger, optional later)

Outbox triggers currently store `to_jsonb(NEW)` full row snapshots locally. Even if sync whitelist strips secrets at push time, **local `sync_outbox.payload` still retains them**. A stronger design redacts at capture time. That is a larger change than the whitelist trim and needs a separate design review.

---

## 9. Are the records safe to synchronize?

### Remaining pending (2)

| Record | Safe to sync now? | Reason |
|--------|-------------------|--------|
| tickets INSERT #51 (blocked) | **No** | Repeated FK failure; will keep failing / noise; may indicate orphaned historical event |
| tickets DELETE #52 | **Low risk / conditionally yes** | No password/token keys; only operational delete. Still a live cloud mutation — authorize explicitly |

### Already synced (153)

| Class | Safe? | Reason |
|-------|-------|--------|
| users / counters / dispensers with password & device tokens | **Not “safe” from a secrets perspective** | Credential material already replicated (hashed/vaulted, but still sensitive) |
| tickets with `patient_name` | **Privacy-sensitive** | PII already eligible/present in sync history |
| departments / activities / settings | Generally operationally expected | Still subject to RLS/policy gaps |

### Overall verdict

- **Not safe to describe as a clean pre-sync state.**
- **Not safe to claim data is harmless because Supabase is reachable.**
- **Further unrestricted sync is not recommended** until:
  1. whitelist excludes auth secrets (proposed above), and/or sync is paused;
  2. cloud secret residue is handled (rotate/redact);
  3. RLS policy pack for Peshawar is deliberately applied and reviewed;
  4. blocked ticket #51 is dispositioned.

---

## 10. Audit method & isolation checklist

| Check | Result |
|-------|--------|
| Local queries | `BEGIN READ ONLY` / `ROLLBACK` on 5434 only |
| Remote queries | READ ONLY policy/count/schema inspection only |
| `syncOnce()` | Not called by audit scripts |
| Outbox mutations | None |
| Branch 1 5000/5433 | Still listening after audit |
| Secrets in report | None (patterns/counts/masked URLs only) |

---

## Bottom line

1. **153/155 outbox rows already synced** to the Peshawar Supabase project.  
2. **Synced history includes bcrypt user passwords, vaulted counter/dispenser secrets, and device tokens**, plus some patient names.  
3. **2 rows remain pending**; one is **blocked** on a department FK and should not be blindly retried.  
4. **RLS is enabled but almost policy-less** on replicated tables; service_role sync bypasses RLS.  
5. **Recommended:** pause or harden whitelist before treating ongoing sync as acceptable; rotate exposed device tokens; do not equate connectivity with data safety.

*End of read-only audit.*
