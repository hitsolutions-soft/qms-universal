# PESHAWAR_SUPABASE_SECURITY_REMEDIATION_REPORT

**Project:** HitzQMS — IBCC Peshawar Branch 2 (v1.0.24)  
**Date:** 2026-11-02  
**Mode:** Remediation implemented locally; **cloud sync remains PAUSED**; no new cloud writes authorized or performed by remediation tests.

---

## 1. Summary

| Area | Status |
|------|--------|
| Sync payload whitelist hardened | **Implemented** |
| Patient name/phone excluded from cloud upserts | **Implemented** |
| Regression tests | **8/8 PASS** |
| Cloud sync paused | **Yes** (`.env` + `supabase.env` = `QMS_DISABLE_CLOUD_SYNC=1`) |
| Outbox #51 / #52 | **Preserved** (no force retry / no DELETE execution) |
| Existing cloud secret redaction SQL | **Prepared only — NOT executed** |
| RLS policy apply | **Proposed only — NOT applied** |
| Sync re-enabled | **No** |

Local PostgreSQL remains the authoritative database. Branch 1 (5000/5433) was not modified.

---

## 2. Files modified (implemented)

| File | Change |
|------|--------|
| `backend/services/syncService.js` | Removed sensitive columns from `TABLE_COLUMNS`; documented exclusions; exported helpers for tests |
| `backend/scripts/provision-cloud-sync.js` | On Peshawar enable/disable, mirror `QMS_DISABLE_CLOUD_SYNC` into `supabase.env` to prevent flag drift |
| `.peshawar-dev/runtime/supabase.env` | Set `QMS_DISABLE_CLOUD_SYNC=1` (aligned with runtime `.env`) |
| `tests/peshawarCloudSyncPayloadRedaction.test.js` | **New** regression suite |
| `package.json` | Added `test:peshawar-cloud-redaction` |
| `PESHAWAR_SUPABASE_SECURITY_REMEDIATION_REPORT.md` | This report |

Read-only support artifacts (no writes to outbox/cloud data):

- `verification-results/cloud-secret-redaction-plan-readonly.json`
- `scratch/cloud-secret-redaction-plan-readonly.js`
- `scratch/local-auth-smoke-readonly.js`

---

## 3. Fields excluded from cloud replication

From `TABLE_COLUMNS` / upsert cleaning in `syncService.js`:

| Table | Excluded fields |
|-------|-----------------|
| `users` | `password` |
| `counters` | `password` |
| `dispensers` | `password`, `device_token`, `device_login_token` |
| `displays` | `view_token` |
| `tickets` | `patient_name`, `patient_phone` |

**Patient PII policy chosen:** exclude `patient_name` and `patient_phone` from cloud replication. No documented remote/HO requirement for free-text patient demographics was found for this Peshawar replica. Operational cloud analytics can still use `ticket_number`, `status`, timestamps, and optional `patient_id` UUID without names/phones.

**Unchanged locally:** authentication, device tokens, view tokens, ticket workflows, printing, voice, and queue logic continue to use full local rows in PostgreSQL.

**Note:** Outbox **capture triggers** still store full `to_jsonb(NEW)` snapshots locally in `sync_outbox.payload`. This remediation strips secrets at **push** time. Capture-time redaction remains a follow-up (see Remaining risks).

---

## 4. Regression test results

```text
npm run test:peshawar-cloud-redaction
→ 8 passed, 0 failed

Coverage:
1. User password hashes excluded
2. Counter passwords excluded
3. Dispenser passwords + device tokens excluded
4. Display view tokens excluded
5. patient_name / patient_phone excluded
6. Normal ticket + department fields still present
7. QMS_DISABLE_CLOUD_SYNC=1 → syncOnce() returns { status: 'paused' } (no push)
8. Whitelist membership assertions

Also re-run:
npm run test:peshawar-cloud-launch → 8 passed, 0 failed
```

**No live Supabase upserts** were performed by these tests.

---

## 5. Local functionality verification

| Check | Result |
|-------|--------|
| Local users still bcrypt-shaped | PASS (3 active users sampled; 1 admin) |
| bcrypt module accepts hashes | PASS (compare against wrong password returns false; hashes parse) |
| Outbox #51 preserved blocked | PASS (`tickets` INSERT, status=blocked, attempts=10) |
| Outbox #52 preserved pending DELETE | PASS (untouched) |
| Cloud sync status | **PAUSED** |
| Branch 1 HTTP 5000 / PG 5433 | Still listening / untouched |

Local login was verified at the **credential-store shape** layer (bcrypt hashes present and usable by `bcryptjs`). A full Electron UI login session was not required for this remediation pass.

---

## 6. Existing cloud secret remediation plan (**PROPOSED — not executed**)

### 6.1 Current cloud residue (read-only counts)

| Table | Rows | Sensitive residue |
|-------|-----:|-------------------|
| `users` | 4 | 4 with bcrypt password hashes |
| `counters` | 1 | 1 with vault ciphertext password |
| `dispensers` | 2 | 2 passwords (vault), 2 `device_token`, 1 `device_login_token` |
| `displays` | 1 | 0 `view_token` currently |
| `tickets` | 0 | no patient PII currently resident |

### 6.2 Nullability / constraints (read-only)

| Column | Nullable? | Implication |
|--------|-----------|-------------|
| `users.password` | **NOT NULL** | Cannot `SET password = NULL` without schema change or sentinel |
| `counters.password` | YES | Can NULL |
| `dispensers.password` | YES | Can NULL |
| `dispensers.device_token` | YES | Can NULL (preferred + rotate locally) |
| `dispensers.device_login_token` | YES | Can NULL (has DB default generator) |
| `displays.view_token` | YES | Can NULL |
| `tickets.patient_name` / `patient_phone` | YES | Can NULL if rows appear later |

### 6.3 What to rotate vs redact

| Secret class | Cloud action (proposed) | Local action | Reset user passwords? |
|--------------|-------------------------|--------------|------------------------|
| User bcrypt hashes | Replace with **non-usable sentinel bcrypt** of a random 32+ byte secret **or** `ALTER … DROP NOT NULL` then NULL | **Keep local hashes** — do **not** force hospital user password resets solely because cloud had copies | **No blind resets** — only if you believe local DB was also exposed |
| Counter/dispenser vault ciphertext | `UPDATE … SET password = NULL` | Keep local vault envelopes | N/A |
| Dispenser `device_token` / `device_login_token` | NULL in cloud | **Rotate on local dispensers** (regenerate tokens in admin UI / DAL) because tokens are bearer secrets that already left the building | N/A |
| Display `view_token` | NULL if present | Rotate locally if displays are used with token URLs | N/A |
| Patient name/phone | NULL if present | Keep local ticket PII | N/A |

### 6.4 Proposed remote SQL (DO NOT RUN until explicitly authorized)

```sql
-- RUN ONLY after written authorization. Prefer a maintenance window.
-- 1) Clear nullable device/credential fields
UPDATE dispensers
SET password = NULL,
    device_token = NULL,
    device_login_token = NULL
WHERE password IS NOT NULL
   OR device_token IS NOT NULL
   OR device_login_token IS NOT NULL;

UPDATE counters
SET password = NULL
WHERE password IS NOT NULL;

UPDATE displays
SET view_token = NULL
WHERE view_token IS NOT NULL;

UPDATE tickets
SET patient_name = NULL,
    patient_phone = NULL
WHERE patient_name IS NOT NULL
   OR patient_phone IS NOT NULL;

-- 2a) Preferred for users.password NOT NULL:
-- Replace with a unique unusable bcrypt per row (generate offline; do not reuse one hash for all rows if avoidable).
-- UPDATE users SET password = '<bcrypt-of-random-unguessable-secret>' WHERE id = '...';

-- 2b) Alternative schema softening (requires migration review):
-- ALTER TABLE users ALTER COLUMN password DROP NOT NULL;
-- UPDATE users SET password = NULL;
```

**Authorization gate:** none of the above was executed in this remediation.

After cloud token NULLing, **rotate local dispenser/device tokens** so stolen cloud copies become useless.

---

## 7. RLS recommendations (**PROPOSED — not applied**)

### Current remote state (from prior audit + this pass)

- RLS **enabled** on core replicated tables.
- Almost **no table policies** except `branch_reset_boundaries`.
- Broad **GRANTs** to `anon` / `authenticated` (including write/truncate) exist on sensitive tables.
- Sync uses **service_role**, which bypasses RLS.

### Least-privilege target plan

1. **Revoke** dangerous grants from `anon` / `authenticated` on `users`, `dispensers`, `counters`, `displays`, `system_settings`, `activities` (especially DELETE/TRUNCATE/UPDATE).
2. Add **explicit** policies only where product needs them, for example:
   - `service_role`: full access for server sync (or rely on bypass + revoke anon writes).
   - `anon`/`authenticated`: deny by default; allow narrow SELECT on non-sensitive queue display fields if a public waiting board is served from Supabase (this Peshawar architecture serves displays from **local** Express — so cloud anon read may be unnecessary).
3. **Do not** apply historical `anon_insert_tickets` / wide `USING (true)` write policies without a security review specific to Peshawar.
4. Prefer column-level exposure via views for any future HO dashboards rather than selecting `users.password`.

Draft policy work should be a separate authorized change set, reviewed against whether any client actually queries Supabase directly (today: Electron/Express use local PG).

---

## 8. Pending ticket / outbox handling

| ID | State | Action taken | Recommendation |
|----|-------|--------------|----------------|
| **#51** | blocked ticket INSERT; FK `tickets_department_id_fkey`; 10 attempts | **Preserved** | Investigate department existence/order; do **not** force retry |
| **#52** | pending ticket DELETE | **Preserved** | Do **not** execute / acknowledge without authorization |

Historical outbox rows (including already-synced secret-bearing payloads) were **not deleted**.

### Local outbox capture review

`fn_capture_sync_outbox()` still records full row JSON, so local `sync_outbox` can retain passwords/tokens even though cloud upserts now strip them. Recommended follow-up (not implemented): redact at capture or add a scrubbing job for pending payloads before re-enable.

---

## 9. Remaining security risks

1. **Cloud already holds bcrypt hashes + vault secrets + device tokens** until authorized redaction/rotation runs.
2. **Local outbox payloads** may still contain historical secrets.
3. **RLS without dedicated policies + broad GRANTs** is fragile; service_role remains powerful.
4. Re-enabling sync **before** cloud redaction allows **new** non-secret rows to sync (good) but does **not** remove old cloud secrets by itself.
5. `users.password` NOT NULL complicates clean cloud NULLing.
6. If `supabase.env` and `.env` flags diverge again, launcher/status can disagree — mitigated by provision-cloud mirror fix, but operators should still verify both.

---

## 10. Exact steps for safely re-enabling synchronization later

**Do not run these now.** Sync stays paused at end of this remediation.

1. Confirm whitelist deploy is in the running backend build (restart app after code pull).
2. Authorize and execute **cloud redaction SQL** (section 6.4) + verify residue counts = 0 for tokens/passwords where nullable.
3. **Rotate local dispenser device tokens** (and display view tokens if used).
4. Decide disposition for outbox **#51** / **#52** (investigate / leave blocked / authorized delete sync).
5. Optionally scrub or ignore historical secret keys inside local outbox payloads (push path already strips them).
6. Apply reviewed RLS/GRANT hardening.
7. Keep a short window with sync paused and verify:
   ```powershell
   npm run test:peshawar-cloud-redaction
   npm run peshawar:supabase:status   # expect PAUSED
   ```
8. Only then enable:
   ```powershell
   $env:QMS_PESHAWAR_DEV='1'
   $env:QMS_RUNTIME_ROOT="$PWD\.peshawar-dev\runtime"
   $env:QMS_PESHAWAR_CLOUD_PROVISION='1'
   npm run provision-cloud -- --enable
   npm run peshawar:supabase:status   # expect ENABLED
   npm run dev:peshawar
   ```
9. Watch `/api/sync/status` for `isPaused:false`, declining `pendingCount`, and confirm upserts no longer contain excluded fields (log/proxy inspection).

---

## 11. Implemented vs proposed (clear separation)

### Implemented now

- Payload redaction in `syncService.js`
- Regression tests
- Sync kept/paused (`QMS_DISABLE_CLOUD_SYNC=1` in both runtime env files)
- Provision-cloud flag mirroring for Peshawar `supabase.env`
- Read-only cloud nullability / residue inspection
- Outbox #51/#52 left untouched

### Proposed only (needs explicit authorization)

- Remote `UPDATE`/`ALTER` redaction of existing cloud secrets
- Local device-token rotation campaigns
- RLS/GRANT least-privilege migration apply
- Capture-time outbox secret scrubbing
- Re-enable cloud sync

---

## Bottom line

Future cloud upserts will no longer send passwords, device/view tokens, or patient name/phone.  
**Existing cloud copies are still sensitive until an authorized redaction + token rotation is performed.**  
**Cloud synchronization remains paused and was not re-enabled.**
