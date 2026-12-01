# Head Office Branch Activation & Revocation HTTPS Contract

**Scope:** Branch-to-Head Office HTTPS integration for `HITZQMS_Universal Version`  
**Transport:** Strict HTTPS (`TLSv1.2+`, `rejectUnauthorized: true`, DNS-pinned anti-SSRF, zero redirects)  
**Authentication:** One-time activation codes (`ACT-XXXXXXXX-XXXXXXXX`) exchanged for unique, revocable installation keys (`inst_live_...`) protected via Windows DPAPI (`CurrentUser`).

---

## 1. Branch Activation Code Exchange (`POST /functions/v1/branch-activate`)

Exchanges a 24-hour single-use activation code created in Head Office Portal (`public.admin_generate_branch_activation_code`) for unique branch installation credentials.

### Request
```json
{
  "activation_code": "ACT-8D2A1C0E-F93B4711",
  "installation_code": "qms-main-server",
  "display_name": "Main Queue Server",
  "hostname": "BRANCH-QMS-01",
  "app_version": "2.0.0",
  "local_branch_uuid": "optional-local-uuid"
}
```

### Server-Side Validation
1. Compute `SHA-256(activation_code)` and atomically look up `public.branch_activation_codes` with `FOR UPDATE`.
2. Reject with HTTP `410` / `403` if status is not `'pending'` or `now() > expires_at`.
3. Generate a 256-bit cryptographically random key (`inst_live_<hex>`) and store only its `api_key_prefix` (first 16 chars) and `SHA-256(api_key)` in `public.branch_installations`.
4. Mark the activation code `'used'`, set `used_at = now()` and `used_by_installation_id = installation.id`.
5. Write an immutable audit record to `public.audit_logs`.

### Response (`200 OK`)
```json
{
  "success": true,
  "branch_id": "uuid",
  "branch_code": "BR-01",
  "branch_name": "Regional Service Center",
  "installation_id": "uuid",
  "installation_code": "qms-main-server",
  "installation_name": "Main Queue Server",
  "api_key": "inst_live_<64_hex_chars>",
  "ingest_endpoint": "https://<head-office-gateway>/functions/v1/branch-sync-ingest",
  "registered_at": "2026-11-30T10:00:00.000Z"
}
```

---

## 2. Optional Self-Revocation Notification (`POST /functions/v1/branch-revoke`)

Called best-effort with a 5-second bounded timeout when a branch administrator disconnects a workstation.

### Request
- Header: `x-branch-key: inst_live_...`
- Body:
```json
{
  "installation_id": "uuid",
  "branch_id": "uuid",
  "reason": "branch_administrator_disconnected"
}
```

### Response (`200 OK`)
```json
{
  "success": true,
  "revoked": true
}
```

---

## 3. Event Ingestion & Authenticated Heartbeat (`POST /functions/v1/branch-sync-ingest`)

Already deployed in Head Office Portal (`supabase/functions/branch-sync-ingest/index.ts`):
- Header: `x-branch-key: inst_live_...`
- Empty array `[]` acts as an authenticated heartbeat / Test Connection probe returning `200 OK` with `installation_id`, `branch_id`, `server_time`.
- Non-empty array (max 100 events, max 2 MB) returns `200 OK` with `accepted_ids`, `accepted_count`, `duplicate_count`.
- Returns `401` on invalid/rotated key, `403` on revoked/suspended installation or cross-branch spoofing, and `422` on prohibited PII fields.
