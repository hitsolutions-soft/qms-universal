# Head Office Portal & Supabase Edge Functions — Feedback Integration Contract

This document defines the exact HTTPS contracts between the **Branch Software** (`HITZQMS_Universal Version`) and the **Head Office Portal / Supabase Cloud Backend** without introducing any `@supabase/supabase-js` dependencies or service-role keys into branch software.

---

## 1. Outbound Push Extension: `POST /functions/v1/branch-sync-ingest`

Authentication: `x-branch-key: inst_live_...` (verified via SHA-256 hash against `branch_installations`; `branch_id` strictly bound to installation).

### New Canonical Event Types Emitted by `branchEventMapper.js`

#### A. `feedback.submission_created` (`schema_version: "2.0.0"`)
```json
{
  "event_id": "uuid",
  "branch_id": "uuid",
  "installation_id": "uuid",
  "aggregate_type": "feedback_submission",
  "aggregate_id": "submission_uuid",
  "aggregate_sequence": 1,
  "event_type": "feedback.submission_created",
  "schema_version": "2.0.0",
  "occurred_at": "2026-11-30T10:15:00.000Z",
  "actor": { "role": "citizen_kiosk", "dispenser_id": "uuid|null" },
  "payload": {
    "submission_id": "uuid",
    "questionnaire_id": "uuid",
    "questionnaire_version_id": "uuid",
    "ticket_id": "uuid|null",
    "ticket_number_snapshot": "A042",
    "department_id": "uuid|null",
    "department_name_snapshot": "Cardiology",
    "service_id": "uuid|null",
    "service_name_snapshot": "ECG",
    "dispenser_id": "uuid|null",
    "channel": "dispenser",
    "origin_source": "branch_dispenser",
    "is_anonymous": false,
    "language": "ur",
    "overall_score": 87.5,
    "rating_equivalent": 4.5,
    "is_complaint": false,
    "complaint_reasons": [],
    "complaint_status": "none",
    "idempotency_key": "uuid",
    "submitted_at": "2026-11-30T10:15:00.000Z",
    "answers": [
      {
        "question_id": "uuid",
        "question_key": "overall_experience",
        "question_type": "emoji",
        "question_label_snapshot": { "en": "How satisfied...", "ur": "..." },
        "numeric_value": 5,
        "normalized_score": 100,
        "boolean_value": null,
        "option_values": ["emoji_5_5"],
        "text_value": null,
        "is_complaint_flag": false
      }
    ]
  }
}
```
- **Ingestion Rule:** Idempotent insert on `idempotency_key`; updates `feedback_daily_summaries`; returns `event_id` in `accepted_ids`. Rejects with HTTP `422` if any prohibited PII field is present.

#### B. `feedback.questionnaire_published` (`schema_version: "1.0.0"`)
- Replicates branch questionnaire metadata, published version snapshot, and questions so Head Office consolidated reports display branch forms and version history accurately.

#### C. `feedback.complaint_status_updated` (`schema_version: "1.0.0"`)
- Updates `complaint_status`, `resolution_notes`, and `resolved_at` on `public.feedback_submissions` scoped strictly to `branch_id`.

---

## 2. Inbound Pull Endpoint: `GET /functions/v1/branch-feedback-sync`

Called periodically by `backend/services/headOfficeFeedbackSyncWorker.js` using `x-branch-key` from Windows DPAPI vault via `requestJsonWithSecurity()`.

- **Query Parameters:** `templates_since=<ISO>`, `qr_since=<ISO>`, `limit=50`
- **Authorization:** Validate `x-branch-key` → derive `branch_id` server-side. Never allow cross-branch reads.
- **Response (`200 OK`):**
```json
{
  "success": true,
  "globalTemplates": [
    {
      "id": "uuid",
      "code": "ho-national-standard",
      "allowBranchCustomization": true,
      "isMandatory": false,
      "isDefault": true,
      "isActive": true,
      "isDeleted": false,
      "organizationProfile": "universal",
      "defaultLanguage": "en",
      "supportedLanguages": ["en", "ur"],
      "title": { "en": "National Service Feedback", "ur": "..." },
      "description": { "en": "...", "ur": "..." },
      "channels": ["qr", "dispenser"],
      "updatedAt": "2026-11-30T09:00:00.000Z",
      "versions": [
        {
          "id": "uuid",
          "versionNumber": 1,
          "status": "published",
          "title": { "en": "...", "ur": "..." },
          "welcomeText": { "en": "...", "ur": "..." },
          "thankYouText": { "en": "...", "ur": "..." },
          "submissionRules": { "...": "..." },
          "schemaSnapshot": { "...": "..." },
          "schemaChecksum": "sha256",
          "publishedAt": "2026-11-30T09:00:00.000Z",
          "questions": []
        }
      ]
    }
  ],
  "qrSubmissions": [
    {
      "id": "uuid",
      "branchId": "uuid",
      "questionnaireId": "uuid",
      "questionnaireVersionId": "uuid",
      "ticketId": "uuid|null",
      "ticketNumberSnapshot": "A042",
      "departmentId": "uuid|null",
      "departmentNameSnapshot": "Cardiology",
      "serviceId": "uuid|null",
      "serviceNameSnapshot": null,
      "isAnonymous": false,
      "language": "en",
      "overallScore": 75,
      "ratingEquivalent": 4.0,
      "isComplaint": false,
      "complaintReasons": [],
      "complaintStatus": "none",
      "idempotencyKey": "uuid",
      "submittedAt": "2026-11-30T10:20:00.000Z",
      "answers": []
    }
  ],
  "templatesCursor": "2026-11-30T09:00:00.000Z",
  "qrCursor": "2026-11-30T10:20:00.000Z"
}
```

---

## 3. Public Smartphone QR Endpoints (Internet-Accessible HTTPS)

### A. `GET /functions/v1/public-feedback-resolve?t=<opaque_token>`
- **Rate Limit:** 30 req/min/IP.
- **Logic:**
  1. Compute `tokenHash = SHA-256(t)`.
  2. Look up `branch_current_tickets` by `qr_token_hash = tokenHash`.
  3. If not found (e.g., branch temporarily offline when ticket printed): return `404` with `{ code: "TICKET_SYNC_PENDING", allowAnonymousFallback: <branch_setting> }`.
  4. Resolve highest-priority active published questionnaire for `(branch_id, department_id, service_id, channel='qr')`.
  5. Check whether feedback was already submitted for `(ticket_id, questionnaire_id)` when `allowMultiplePerTicket = false`.
- **Response (`200 OK`, ZERO Applicant PII):**
```json
{
  "success": true,
  "branchName": "IBCC Lahore Regional Office",
  "departmentName": "Attestation",
  "serviceName": null,
  "ticketNumber": "A042",
  "ticketStatus": "completed",
  "alreadySubmitted": false,
  "questionnaire": { "...published version + questions..." }
}
```

### B. `POST /functions/v1/public-feedback-submit`
- **Rate Limit:** 10 req/min/IP; max body 32 KB.
- **Request Body:** `{ qrToken?, branchSlug?, questionnaireVersionId, departmentId?, serviceId?, language, idempotencyKey, answers }`
- **Logic:**
  1. Re-verify `qrToken` via SHA-256 hash (or validate `branchSlug` if anonymous branch QR is enabled).
  2. Run identical canonical validation & scoring rules (`feedbackValidator.js` contract).
  3. Scrub CNIC, phone numbers, and emails from `free_text` answers.
  4. Enforce `allowMultiplePerTicket` and `idempotency_key` atomically.
  5. Insert into `public.feedback_submissions` (`origin_source = 'cloud_qr'`, `channel = 'qr'`) + `public.feedback_answers`, and increment `public.feedback_daily_summaries`.
