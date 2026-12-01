# QMS UNIVERSAL — HEAD OFFICE PORTAL COMPATIBILITY AUDIT

**Document ID**: AUDIT-PORTAL-2026-V1  
**Target Gateway**: Central Supabase Cloud Project (`unygusdidjexyehptagy`) & Head Office Ingestion API  
**Classification**: Cloud Gateway & Contract Compliance Review  
**Status**: Authoritative

---

## 1. Cloud Ingestion Architecture & Contract Overview

The Head Office Portal serves as the centralized executive monitoring, reporting, and management plane for all hospital branches. The intended communication path from branch to cloud is:

```
[Branch Operational DB]
        │
  (PostgreSQL)
        ▼
[sync_outbox Table] ──▶ [HeadOfficeSyncPublisher] ──▶ [Windows DPAPI Vault]
                              │                        (Hardware-Bound Token)
                              │ HTTPS POST
                              │ (Batch Domain Events)
                              ▼
        [Supabase Edge Function: branch-sync-ingest]
                              │
                    (Validates Signature & Token)
                              ▼
            [Central Cloud Event Journal & Read Models]
                              │
                    (Realtime / Views / RLS)
                              ▼
                [QMS Head Office Web Portal]
```

---

## 2. Verified Ingestion Contract Specification

### 2.1 Endpoint & Headers
- **Gateway Endpoint**: `POST https://<supabase-project-ref>.supabase.co/functions/v1/branch-sync-ingest`
- **Authentication Header**: `Authorization: Bearer inst_live_<token>` (Cryptographic Installation Token retrieved from Windows DPAPI store `branchVault.js`).
- **Required Headers**:
  - `Content-Type: application/json`
  - `X-Installation-Id: <uuid>`
  - `X-Branch-Key: <string>` (e.g., `ibcc-lahore`, `ibcc-peshawar`)
  - `X-Payload-Signature: <hmac-sha256>` (HMAC computed over request body using shared vault secret)

### 2.2 Event Envelope Structure (`branchEventMapper.js`)
The branch translates raw SQL table changes into strongly-typed domain events conforming to this canonical structure:

```json
{
  "installation_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "branch_key": "ibcc-lahore",
  "batch_timestamp": "2026-11-24T12:00:00.000Z",
  "events": [
    {
      "event_id": "018f7d9a-1234-7a9b-8cde-0123456789ab",
      "event_type": "ticket.created",
      "aggregate_type": "ticket",
      "aggregate_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "aggregate_sequence": 1,
      "occurred_at": "2026-11-24T11:59:58.120Z",
      "payload": {
        "ticket_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "ticket_number": "MED-042",
        "department_id": "d1d2d3d4-0000-0000-0000-000000000001",
        "dispenser_id": "kiosk-01",
        "priority": "normal",
        "priority_score": 0,
        "estimated_wait_time": 12,
        "issued_at": "2026-11-24T11:59:58.000Z"
      },
      "metadata": {
        "timezone": "Asia/Karachi",
        "outbox_id": 4012,
        "schema_version": "1.0.0"
      }
    }
  ]
}
```

### 2.3 Strict Privacy & PII Redaction
Conforming to healthcare privacy requirements, `branchEventMapper.js` enforces strict sanitization, stripping:
- `patient_name`, `patient_phone`, `cnic`, `national_id`, `email`.
- Workstation and operator secrets: `password`, `operator_login_token`, `device_token`.

### 2.4 Ingestion Response & Two-Way Acknowledgment
The Edge Function processes events idempotently and returns an acknowledgement payload:
```json
{
  "success": true,
  "processed_count": 1,
  "accepted_ids": [
    "018f7d9a-1234-7a9b-8cde-0123456789ab"
  ],
  "rejected_ids": []
}
```
`HeadOfficeSyncPublisher` only writes to `head_office_sync_delivery` with status `delivered` for IDs explicitly present in `accepted_ids`.

---

## 3. Compatibility Findings & Gaps

### FINDING PORTAL-01: Coexistence of Direct Supabase PostgREST Client (`syncService.js`)
- **Severity**: **Critical**
- **Evidence**:
  - `backend/services/syncService.js` directly calls `@supabase/supabase-js` to perform direct SQL table upserts on `tickets`, `departments`, `counters`, `dispensers`, `displays`, `users`.
  - `backend/config/supabase.js` configures `@supabase/supabase-js` client directly against `SUPABASE_URL` and `SUPABASE_KEY`.
- **Business Impact**:
  - Direct database coupling bypasses the Central Ingestion Gateway logic, validation rules, event journals, and projection triggers in Supabase.
  - Requires distributing high-privilege API keys or schema write tokens to individual edge branch workstations, creating severe credential exposure risks.
- **Recommended Correction**:
  - Formally disable and decommission `syncService.js` and direct `supabaseManager` client calls from operational branch code.
  - Channel all branch replication exclusively through `HeadOfficeSyncPublisher` and the Edge Function gateway.
- **Dependencies**: `backend/server.js`, `backend/services/headOfficeSyncPublisher.js`.
- **Testing Requirements**: Verify all branch queue activity synchronizes to the cloud with zero direct Supabase table calls.

### FINDING PORTAL-02: Competing Credential Stores for Cloud Synchronization
- **Severity**: **High**
- **Evidence**:
  - `backend/services/branchVault.js` maintains encrypted installation credentials in Windows DPAPI (`branch_installation.dpapi`).
  - `backend/services/headOfficeWorker.js` manages plain JSON credentials in `head_office_credentials.json`.
- **Business Impact**: Operator confusion in System Settings. A branch can appear "Connected" in the Head Office settings tab while the `HeadOfficeSyncPublisher` is unauthenticated or revoked.
- **Recommended Correction**: Unify credential management into `branchVault.js`. Deprecate `head_office_credentials.json` and ensure the administrative UI queries `branchVault.hasCredentials()` and `headOfficeSyncPublisher.isOnline`.
- **Dependencies**: `backend/routes/headOffice.js`, `backend/services/branchVault.js`.
- **Testing Requirements**: End-to-end pairing test verifying that credentials write exclusively to the DPAPI vault.

### FINDING PORTAL-03: External Head Office Portal Codebase Boundary
- **Severity**: **Informational**
- **Evidence**:
  - The source code for the Head Office Web Portal and the Supabase Edge Function (`branch-sync-ingest`) is maintained in an external central repository.
  - Only client migration schemas (`supabase/migrations/`) and reference documents (`supabase/.temp/linked-project.json`) are present in this repository.
- **Business Impact**: Local engineering teams cannot directly modify the cloud ingestion contract; branch development must strictly adapt to the existing published contract.
- **Recommended Action**: Do not invent new cloud schemas or alter existing table contracts. Rely strictly on the established event contract documented in `branchEventMapper.js`.
