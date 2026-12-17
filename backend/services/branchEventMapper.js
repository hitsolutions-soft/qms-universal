'use strict';

/**
 * ============================================================================
 * Branch Event Mapper — Canonical Cloud Domain Event Contract
 * ============================================================================
 *
 * Maps raw PostgreSQL table mutations captured in sync_outbox into canonical,
 * strongly-typed domain events conforming to BRANCH-SYNC-CONTRACT.md.
 *
 * SECURITY & PRIVACY:
 * Strictly purges all direct patient identifiers (patient_name, phone, CNIC)
 * and workstation secrets (passwords, operator_login_tokens, device_tokens).
 * ============================================================================
 */

const { sanitizeFeedbackText } = require('./feedbackValidator');

/**
 * Canonical prohibited PII & secret field set (47 keys).
 * Synchronized with QMS Head Office Portal Edge Function (`batchHandler.ts`)
 * and SQL validation (`private.jsonb_contains_prohibited_pii`).
 */
const PROHIBITED_FIELDS = new Set([
  // Direct patient & person identifiers (PII) — 11 keys
  'patient_name',
  'name',
  'applicant_name',
  'customer_name',
  'citizen_name',
  'respondent_name',
  'complainant_name',
  'full_name',
  'first_name',
  'last_name',
  'father_name',

  // Direct phone, national ID & email identifiers (PII) — 11 keys
  'patient_phone',
  'phone',
  'phone_number',
  'mobile',
  'mobile_number',
  'contact_number',
  'cnic',
  'national_id',
  'email',
  'email_address',
  'patient_email',

  // Authentication secrets, passwords & PINs — 9 keys
  'password',
  'encrypted_password',
  'password_hash',
  'user_password',
  'passphrase',
  'pin',
  'user_pin',
  'device_pin',
  'auth_pin',

  // Workstation, device, login, OAuth & security tokens — 10 keys
  'device_token',
  'device_login_token',
  'operator_login_token',
  'view_token',
  'session_token',
  'access_token',
  'refresh_token',
  'auth_token',
  'authentication_token',
  'bearer_token',

  // Cryptographic & API secrets — 6 keys
  'api_key',
  'secret',
  'client_secret',
  'api_secret',
  'shared_secret',
  'private_key'
]);

/**
 * Normalized lookup set for fast O(1) matching of normalized sensitive field names.
 */
const NORMALIZED_PROHIBITED_FIELDS = new Set(
  Array.from(PROHIBITED_FIELDS).map((k) => k.replace(/[-_\s]+/g, ''))
);

/**
 * Normalize an object key for sensitive field matching.
 * Handles snake_case, camelCase, PascalCase, UPPER_SNAKE_CASE, kebab-case,
 * space-separated names, and surrounding whitespace.
 *
 * Examples:
 *   'patient_name' -> 'patientname'
 *   'patientName'  -> 'patientname'
 *   'PatientName'  -> 'patientname'
 *   'PATIENT_NAME' -> 'patientname'
 *   'patient-name' -> 'patientname'
 *   'patient name' -> 'patientname'
 *
 * @param {string} key
 * @returns {string}
 */
function normalizeKey(key) {
  if (typeof key !== 'string') return '';
  return key.trim().toLowerCase().replace(/[-_\s]+/g, '');
}

/**
 * Check whether a field name matches any known prohibited sensitive field.
 *
 * @param {string} key
 * @returns {boolean}
 */
function isProhibitedField(key) {
  if (typeof key !== 'string') return false;
  const rawLower = key.trim().toLowerCase();
  if (PROHIBITED_FIELDS.has(rawLower)) return true;
  const normalized = normalizeKey(rawLower);
  return NORMALIZED_PROHIBITED_FIELDS.has(normalized);
}

/**
 * Recursive helper to sanitize an arbitrary value (object, array, date, or primitive).
 *
 * Rules:
 * 1. Null / undefined / primitives are returned safely.
 * 2. Arrays are recursively mapped to preserve order, indexing, and primitive elements.
 * 3. Dates and Buffers are cloned safely.
 * 4. Objects are sanitized recursively, omitting prohibited keys and null/undefined values.
 * 5. Input structures are never mutated.
 *
 * @param {*} val
 * @returns {*}
 */
function sanitizePayloadValue(val) {
  if (val === null || val === undefined) {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizePayloadValue(item));
  }
  if (val instanceof Date) {
    return new Date(val.getTime());
  }
  if (typeof val !== 'object' || Buffer.isBuffer(val)) {
    return val;
  }
  return sanitizePayload(val);
}

/**
 * Recursively remove prohibited PII and secrets from any payload or metadata object or array.
 *
 * Guarantees:
 * - Traverses plain objects, arrays, and arbitrarily nested combinations.
 * - Recognizes snake_case, camelCase, PascalCase, UPPER_SNAKE_CASE, kebab-case, and spaced keys.
 * - Preserves legitimate business fields (e.g. qr_token_hash, idempotency_key, counter_name).
 * - Preserves array order and primitive array elements.
 * - Pure function: never mutates input structures.
 *
 * @param {Object|Array} rawObj
 * @returns {Object|Array}
 */
function sanitizePayload(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') {
    return {};
  }
  if (Array.isArray(rawObj)) {
    return rawObj.map((item) => sanitizePayloadValue(item));
  }
  if (rawObj instanceof Date) {
    return new Date(rawObj.getTime());
  }

  const cleaned = {};
  for (const [key, val] of Object.entries(rawObj)) {
    if (isProhibitedField(key)) {
      continue;
    }
    if (val === undefined || val === null) {
      continue;
    }
    cleaned[key] = sanitizePayloadValue(val);
  }
  return cleaned;
}

/**
 * Recursively sanitize a full domain event envelope before transmission:
 * - Removes all canonical prohibited keys from `payload`, `actor`, and `metadata`.
 * - Redacts PII and recognizable credentials in feedback free-text fields:
 *   - Legacy `feedback.submitted`: `payload.comments`
 *   - V2 `feedback.submission_created`: `payload.answers[].text_value`
 * - Pure function: never mutates the input event.
 *
 * @param {Object} event
 * @returns {Object}
 */
function sanitizeDomainEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return event;
  }

  const sanitized = { ...event };
  if (sanitized.payload !== undefined && sanitized.payload !== null && typeof sanitized.payload === 'object') {
    sanitized.payload = sanitizePayload(sanitized.payload);
  }
  if (sanitized.actor !== undefined && sanitized.actor !== null && typeof sanitized.actor === 'object') {
    sanitized.actor = sanitizePayload(sanitized.actor);
  }
  if (sanitized.metadata !== undefined && sanitized.metadata !== null && typeof sanitized.metadata === 'object') {
    sanitized.metadata = sanitizePayload(sanitized.metadata);
  }

  const aggType = typeof sanitized.aggregate_type === 'string' ? sanitized.aggregate_type.trim().toLowerCase() : '';
  const evtType = typeof sanitized.event_type === 'string' ? sanitized.event_type.trim().toLowerCase() : '';

  if (sanitized.payload && typeof sanitized.payload === 'object' && !Array.isArray(sanitized.payload)) {
    if (aggType === 'feedback' && evtType === 'feedback.submitted') {
      if (typeof sanitized.payload.comments === 'string') {
        const redacted = sanitizeFeedbackText(sanitized.payload.comments, 500);
        if (redacted === null) {
          delete sanitized.payload.comments;
        } else {
          sanitized.payload.comments = redacted;
        }
      }
    } else if (aggType === 'feedback_submission' && evtType === 'feedback.submission_created') {
      if (Array.isArray(sanitized.payload.answers)) {
        sanitized.payload.answers = sanitized.payload.answers.map((ans) => {
          if (!ans || typeof ans !== 'object' || Array.isArray(ans)) return ans;
          if (typeof ans.text_value !== 'string') return ans;
          const redacted = sanitizeFeedbackText(ans.text_value, 1000);
          const nextAns = { ...ans };
          if (redacted === null) {
            delete nextAns.text_value;
          } else {
            nextAns.text_value = redacted;
          }
          return nextAns;
        });
      }
    } else if (
      aggType === 'feedback_complaint' ||
      ((aggType === 'feedback_submission' || aggType === 'feedback') && evtType.startsWith('feedback.complaint'))
    ) {
      if (typeof sanitized.payload.resolution_notes === 'string') {
        const redacted = sanitizeFeedbackText(sanitized.payload.resolution_notes, 500);
        if (redacted === null) {
          delete sanitized.payload.resolution_notes;
        } else {
          sanitized.payload.resolution_notes = redacted;
        }
      }
    }
  }

  return sanitized;
}

/**
 * Calculate duration in integer seconds between two ISO date strings or Date objects.
 */
function getDurationSeconds(start, end) {
  if (!start || !end) return 0;
  const s = new Date(start).getTime();
  const e = new Date(end).getTime();
  if (isNaN(s) || isNaN(e) || e < s) return 0;
  return Math.floor((e - s) / 1000);
}

/**
 * Compute authoritative ticket wait and service durations in integer seconds.
 *
 * Wait duration: ticket generation/creation -> called_at (or served_at if called_at missing).
 * Service duration:
 *   - Uses served_at -> completed_at when served_at strictly precedes completed_at.
 *   - When a ticket was completed directly from 'called' state (e.g. auto-complete on Call Next
 *     or direct Complete), legacy SQL stored served_at = COALESCE(served_at, NOW()) === completed_at,
 *     which collapsed (completed_at - served_at) to 0. In that case, compute from called_at -> completed_at.
 */
function computeTicketDurations(rawPayload = {}, fallbackCompletedAt = null) {
  const createdAt = rawPayload.generated_at || rawPayload.created_at || null;
  const calledAt = rawPayload.called_at || null;
  const servedAt = rawPayload.served_at || null;
  const completedAt = rawPayload.completed_at || fallbackCompletedAt || null;

  const waitEnd = calledAt || servedAt || null;
  const waitDurationSeconds = getDurationSeconds(createdAt, waitEnd);

  let serviceStart = null;
  if (servedAt && completedAt) {
    const servedMs = new Date(servedAt).getTime();
    const completedMs = new Date(completedAt).getTime();
    if (Number.isFinite(servedMs) && Number.isFinite(completedMs) && servedMs < completedMs) {
      serviceStart = servedAt;
    } else if (calledAt) {
      serviceStart = calledAt;
    } else {
      serviceStart = servedAt;
    }
  } else {
    serviceStart = servedAt || calledAt || null;
  }

  const serviceDurationSeconds = getDurationSeconds(serviceStart, completedAt);
  return {
    waitDurationSeconds,
    serviceDurationSeconds
  };
}

function lookupMapValue(mapOrObj, key) {
  if (!mapOrObj || key === undefined || key === null) return null;
  const strKey = String(key).trim();
  if (!strKey) return null;
  if (typeof mapOrObj.get === 'function') {
    return mapOrObj.get(strKey) || null;
  }
  if (typeof mapOrObj === 'object' && Object.prototype.hasOwnProperty.call(mapOrObj, strKey)) {
    return mapOrObj[strKey] || null;
  }
  return null;
}

function resolveDepartmentMetadata(rawPayload = {}, context = {}, deptIdOverride = null) {
  const deptId = deptIdOverride || rawPayload.department_id || null;
  const lookedUp = deptId ? lookupMapValue(context.departmentMetadataById, deptId) : null;
  const departmentName =
    rawPayload.department_name ||
    rawPayload.departmentName ||
    (lookedUp && (lookedUp.department_name || lookedUp.name)) ||
    null;
  const departmentCode =
    rawPayload.department_code ||
    rawPayload.departmentCode ||
    (lookedUp && (lookedUp.department_code || lookedUp.code)) ||
    null;
  const departmentPrefix =
    rawPayload.department_prefix ||
    (lookedUp && (lookedUp.department_prefix || lookedUp.prefix)) ||
    null;
  return {
    department_id: deptId,
    department_name: departmentName,
    department_code: departmentCode,
    department_prefix: departmentPrefix
  };
}

/**
 * Normalize QMS Universal counter statuses into canonical Head Office Portal
 * `branch_current_counters.status` values:
 *   - 'online' | 'active' | 'available' -> 'online' (or 'serving' when actively serving currentTicketId)
 *   - 'serving' | 'busy'                -> 'serving'
 *   - 'paused' | 'break'                -> 'paused'
 *   - 'offline' | 'disabled'            -> 'offline' (also when enabled === false or is_deleted === true)
 *   - 'closed'                          -> 'closed'
 *
 * Shared by both `counter.heartbeat` and `counter.status_changed`.
 *
 * @param {Object} rawPayload
 * @param {string|null} [currentTicketId=null]
 * @returns {'online'|'serving'|'paused'|'offline'|'closed'}
 */
function normalizeCounterStatus(rawPayload = {}, currentTicketId = null) {
  const rawStatus = typeof rawPayload.status === 'string'
    ? rawPayload.status.trim().toLowerCase()
    : '';

  if (
    rawPayload.is_deleted === true ||
    rawPayload.enabled === false ||
    rawStatus === 'offline' ||
    rawStatus === 'disabled'
  ) {
    return 'offline';
  }
  if (rawStatus === 'closed') {
    return 'closed';
  }
  if (rawStatus === 'break' || rawStatus === 'paused') {
    return 'paused';
  }
  if (rawStatus === 'serving' || rawStatus === 'busy' || Boolean(currentTicketId)) {
    return 'serving';
  }
  if (rawStatus === 'online' || rawStatus === 'active' || rawStatus === 'available') {
    return 'online';
  }
  return 'online';
}

function resolveCounterTicketNumber(rawPayload = {}, context = {}) {
  const direct =
    rawPayload.current_ticket_number ||
    rawPayload.currentTicketNumber ||
    (rawPayload.current_ticket && (rawPayload.current_ticket.ticket_number || rawPayload.current_ticket.ticketNumber)) ||
    null;
  if (direct && String(direct).trim()) {
    return String(direct).trim();
  }
  const ticketId = rawPayload.current_ticket_id || null;
  if (!ticketId) return null;
  const lookedUp = lookupMapValue(context.ticketNumberById, ticketId);
  return lookedUp ? String(lookedUp).trim() : null;
}

/**
 * Parse a strictly positive safe integer sequence number.
 *
 * @param {*} value
 * @returns {number|null}
 */
function parsePositiveSequence(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

/**
 * Resolve the authoritative strictly increasing per-aggregate sequence from an
 * outbox row (`sync_outbox.aggregate_sequence`), with deterministic fallback to
 * positive `outboxRow.id` only when an in-memory row omits `aggregate_sequence`.
 * Never derives sequence numbers from status heuristics or wall-clock timestamps.
 *
 * @param {Object} outboxRow
 * @param {number} [fallbackValue=1]
 * @returns {number}
 */
function resolveAggregateSequence(outboxRow, fallbackValue = 1) {
  if (outboxRow && outboxRow.aggregate_sequence !== undefined && outboxRow.aggregate_sequence !== null) {
    const explicitSeq = parsePositiveSequence(outboxRow.aggregate_sequence);
    if (explicitSeq === null) {
      throw new Error(`Outbox row #${outboxRow.id || 'unknown'} has invalid aggregate_sequence`);
    }
    return explicitSeq;
  }
  const outboxIdSeq = outboxRow ? parsePositiveSequence(outboxRow.id) : null;
  if (outboxIdSeq !== null) {
    return outboxIdSeq;
  }
  return fallbackValue;
}

/**
 * @deprecated Retained only for legacy compatibility imports; `mapOutboxToDomainEvent`
 * uses strictly increasing per-aggregate sequences from `sync_outbox.aggregate_sequence`.
 */
function computeTicketAggregateSequence(status, callCount = 0, isTransfer = false) {
  const baseCallSeq = Math.max(1, parseInt(callCount, 10) || 1);
  if (isTransfer) {
    return baseCallSeq + 2;
  }
  switch (status) {
    case 'waiting':
      return 1;
    case 'called':
      return 1 + baseCallSeq;
    case 'serving':
      return 2 + baseCallSeq;
    case 'resumed':
      return 2 + baseCallSeq;
    case 'completed':
    case 'skipped':
    case 'hold':
    case 'held':
    case 'cancelled':
    case 'cleared':
      return 3 + baseCallSeq;
    default:
      return 1;
  }
}

/**
 * Convert a sync_outbox record into a canonical cloud domain event.
 *
 * @param {Object} outboxRow - Row from sync_outbox table
 * @param {Object} context - { branchId, installationId, timezone }
 * @returns {Object|null} Canonical event object or null if outbox mutation is not a mapped event
 */
function mapOutboxToDomainEvent(outboxRow, context) {
  if (!outboxRow || !context) return null;

  const { branchId, installationId, timezone = 'Asia/Karachi' } = context;
  if (!branchId || !installationId) {
    throw new Error('Mapping requires branchId and installationId in context');
  }

  const entityType = String(outboxRow.entity_type || '').toLowerCase();
  const operation = String(outboxRow.operation || '').toUpperCase();
  const rawPayload = typeof outboxRow.payload === 'string'
    ? JSON.parse(outboxRow.payload)
    : (outboxRow.payload || {});

  const eventId = outboxRow.operation_id;
  if (!eventId || typeof eventId !== 'string' || !eventId.trim()) {
    throw new Error(`Outbox row #${outboxRow.id || 'unknown'} is missing original operation_id`);
  }
  const rawTimestamp = outboxRow.created_at || rawPayload.updated_at || rawPayload.created_at || Date.now();
  const occurredDate = new Date(rawTimestamp);
  if (Number.isNaN(occurredDate.getTime())) {
    throw new Error(`Outbox row #${outboxRow.id || 'unknown'} has invalid created_at timestamp`);
  }
  const occurredAt = occurredDate.toISOString();

  // -------------------------------------------------------------
  // 1. SEQUENCE RESET / SYSTEM AGGREGATE (Priority check over generic table mutations)
  // -------------------------------------------------------------
  if (
    operation === 'RESET_ALL_TICKETS' ||
    operation === 'SEQUENCE_RESET' ||
    (entityType === 'branch_reset_boundaries' && operation !== 'DELETE')
  ) {
    const isGlobal = !rawPayload.department_id;
    const eventType = isGlobal ? 'sequence.global_reset' : 'sequence.reset';
    const resetDeptMeta = !isGlobal ? resolveDepartmentMetadata(rawPayload, context, rawPayload.department_id) : null;

    const payload = {
      reset_type: isGlobal ? 'global' : 'department',
      department_id: rawPayload.department_id || null,
      department_name: resetDeptMeta ? resetDeptMeta.department_name : null,
      department_code: resetDeptMeta ? resetDeptMeta.department_code : null,
      previous_sequence: rawPayload.previous_sequence || 0,
      new_sequence: rawPayload.new_sequence || 0,
      reset_boundary_at: rawPayload.reset_boundary_at || rawPayload.resetAt || occurredAt,
      reset_reason: rawPayload.reset_reason || (isGlobal ? 'Operational queue reset' : 'Department sequence reset'),
      reset_by: rawPayload.reset_by || rawPayload.adminUsername || 'system'
    };

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'sequence_reset',
      aggregate_id: rawPayload.department_id || branchId,
      aggregate_sequence: resolveAggregateSequence(outboxRow, 1),
      event_type: eventType,
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: 'system',
        username: rawPayload.reset_by || rawPayload.adminUsername || 'system'
      },
      payload,
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  // -------------------------------------------------------------
  // 1B. DEPARTMENT AGGREGATE (Department & Department Metadata)
  // Uses `department_name` / `department_code` (never prohibited PII key `name`).
  // -------------------------------------------------------------
  if (entityType === 'department' || entityType === 'departments') {
    const departmentId = rawPayload.id || outboxRow.entity_id;
    if (!departmentId) return null;

    let eventType = null;
    if (operation === 'INSERT') {
      eventType = 'department.created';
    } else if (operation === 'UPDATE') {
      eventType = 'department.updated';
    } else if (operation === 'DELETE') {
      eventType = 'department.deleted';
    } else {
      return null;
    }

    const lookedUpDept = lookupMapValue(context.departmentMetadataById, departmentId);
    const departmentName =
      rawPayload.department_name ||
      rawPayload.name ||
      (lookedUpDept && (lookedUpDept.department_name || lookedUpDept.name)) ||
      null;
    const departmentCode =
      rawPayload.department_code ||
      rawPayload.code ||
      (lookedUpDept && (lookedUpDept.department_code || lookedUpDept.code)) ||
      null;
    const prefix =
      rawPayload.prefix ||
      (lookedUpDept && (lookedUpDept.department_prefix || lookedUpDept.prefix)) ||
      null;

    const departmentSequence = resolveAggregateSequence(outboxRow, 1);

    let payload;
    if (operation === 'DELETE') {
      payload = {
        department_id: departmentId,
        department_name: departmentName,
        department_code: departmentCode,
        code: departmentCode,
        prefix,
        active: false,
        deleted_at: occurredAt
      };
    } else {
      payload = {
        department_id: departmentId,
        department_name: departmentName,
        department_code: departmentCode,
        code: departmentCode,
        prefix,
        estimated_wait_time:
          rawPayload.estimated_wait_time !== undefined && rawPayload.estimated_wait_time !== null
            ? Number(rawPayload.estimated_wait_time)
            : null,
        active: rawPayload.active !== undefined ? Boolean(rawPayload.active) : true,
        queue_status: rawPayload.queue_status || 'active',
        current_sequence:
          rawPayload.current_sequence !== undefined && rawPayload.current_sequence !== null
            ? parseInt(rawPayload.current_sequence, 10)
            : 0,
        initial_sequence:
          rawPayload.initial_sequence !== undefined && rawPayload.initial_sequence !== null
            ? parseInt(rawPayload.initial_sequence, 10)
            : 1,
        sequence_date: rawPayload.sequence_date || null,
        display_settings:
          rawPayload.display_settings && typeof rawPayload.display_settings === 'object'
            ? rawPayload.display_settings
            : null,
        updated_at: rawPayload.updated_at || occurredAt
      };
    }

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'department',
      aggregate_id: departmentId,
      aggregate_sequence: departmentSequence,
      event_type: eventType,
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: 'admin',
        username: rawPayload.updated_by || 'admin'
      },
      payload,
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  // -------------------------------------------------------------
  // 2. TICKET AGGREGATE
  // -------------------------------------------------------------
  if (entityType === 'ticket' || entityType === 'tickets') {
    const ticketId = rawPayload.id || outboxRow.entity_id;
    const ticketNumber = rawPayload.ticket_number || 'UNKNOWN';
    const status = String(rawPayload.status || 'waiting').toLowerCase();
    const callCount = parseInt(rawPayload.call_count || 0, 10);
    const previousStatus = rawPayload.previous_status
      ? String(rawPayload.previous_status).toLowerCase()
      : null;
    const previousDeptId = rawPayload.previous_department_id || null;
    const hasTransferMarker = Boolean(rawPayload.transferred_at || rawPayload.transferred_from_id);
    const isResumeTransition =
      operation === 'UPDATE' &&
      (status === 'resumed' || (status === 'waiting' && previousStatus === 'hold'));
    const isTransferTransition =
      operation === 'UPDATE' &&
      status === 'waiting' &&
      !isResumeTransition &&
      (previousDeptId
        ? Boolean(rawPayload.department_id && String(previousDeptId) !== String(rawPayload.department_id))
        : hasTransferMarker);
    const deptMeta = resolveDepartmentMetadata(rawPayload, context);
    const ticketPriority = rawPayload.priority || 'normal';
    const ticketIssuedAt = rawPayload.generated_at || rawPayload.created_at || occurredAt;
    const ticketQrTokenHash = rawPayload.qr_token_hash || null;

    let eventType;
    let payload = {};
    const sequence = resolveAggregateSequence(outboxRow, 1);

    if (operation === 'INSERT') {
      eventType = 'ticket.created';
      payload = {
        ticket_id: ticketId,
        ticket_number: ticketNumber,
        department_id: rawPayload.department_id,
        department_name: deptMeta.department_name,
        department_code: deptMeta.department_code,
        dispenser_id: rawPayload.dispenser_id || null,
        priority: ticketPriority,
        priority_score: rawPayload.priority_score || 0,
        estimated_wait_time: rawPayload.estimated_wait_time || 0,
        qr_token_hash: ticketQrTokenHash,
        issued_at: ticketIssuedAt
      };
    } else if (operation === 'UPDATE') {
      if (isTransferTransition) {
        const fromDeptId = previousDeptId || rawPayload.from_department_id || rawPayload.transferred_from_id || null;
        const toDeptId = rawPayload.department_id || rawPayload.to_department_id || null;
        const fromDeptMeta = fromDeptId ? resolveDepartmentMetadata({}, context, fromDeptId) : null;
        const toDeptMeta = toDeptId ? resolveDepartmentMetadata(rawPayload, context, toDeptId) : null;
        eventType = 'ticket.transferred';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          transferred_from: fromDeptId,
          transferred_to: toDeptId,
          from_department_id: fromDeptId,
          from_department_name: fromDeptMeta ? fromDeptMeta.department_name : null,
          to_department_id: toDeptId,
          to_department_name: toDeptMeta ? toDeptMeta.department_name : null,
          department_id: toDeptId,
          department_name: toDeptMeta ? toDeptMeta.department_name : null,
          department_code: toDeptMeta ? toDeptMeta.department_code : null,
          from_counter_id: rawPayload.assigned_counter_id || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          transferred_at: rawPayload.transferred_at || occurredAt,
          transfer_reason: rawPayload.transfer_reason || 'Department transfer'
        };
      } else if (isResumeTransition) {
        eventType = 'ticket.resumed';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          counter_id: rawPayload.assigned_counter_id || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          resumed_at: rawPayload.resumed_at || occurredAt
        };
      } else if (status === 'called') {
        if (callCount > 1) {
          eventType = 'ticket.recalled';
          payload = {
            ticket_id: ticketId,
            ticket_number: ticketNumber,
            department_id: rawPayload.department_id || null,
            department_name: deptMeta.department_name,
            department_code: deptMeta.department_code,
            counter_id: rawPayload.assigned_counter_id || null,
            counter_number: rawPayload.assigned_counter_number || null,
            priority: ticketPriority,
            call_count: callCount,
            qr_token_hash: ticketQrTokenHash,
            issued_at: ticketIssuedAt,
            recalled_at: rawPayload.called_at || occurredAt
          };
        } else {
          eventType = 'ticket.called';
          payload = {
            ticket_id: ticketId,
            ticket_number: ticketNumber,
            department_id: rawPayload.department_id || null,
            department_name: deptMeta.department_name,
            department_code: deptMeta.department_code,
            counter_id: rawPayload.assigned_counter_id || null,
            counter_number: rawPayload.assigned_counter_number || null,
            priority: ticketPriority,
            call_count: 1,
            qr_token_hash: ticketQrTokenHash,
            issued_at: ticketIssuedAt,
            called_at: rawPayload.called_at || occurredAt
          };
        }
      } else if (status === 'serving') {
        eventType = 'ticket.serving';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          counter_id: rawPayload.assigned_counter_id || null,
          counter_number: rawPayload.assigned_counter_number || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          called_at: rawPayload.called_at || null,
          served_at: rawPayload.served_at || occurredAt
        };
      } else if (status === 'completed') {
        eventType = 'ticket.completed';
        const { waitDurationSeconds, serviceDurationSeconds } = computeTicketDurations(rawPayload, occurredAt);
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          counter_id: rawPayload.assigned_counter_id || null,
          counter_number: rawPayload.assigned_counter_number || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          called_at: rawPayload.called_at || null,
          served_at: rawPayload.served_at || null,
          completed_at: rawPayload.completed_at || occurredAt,
          wait_duration_seconds: waitDurationSeconds,
          service_duration_seconds: serviceDurationSeconds,
          is_auto_completed: Boolean(rawPayload.is_auto_completed)
        };
      } else if (status === 'skipped') {
        eventType = 'ticket.skipped';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          counter_id: rawPayload.assigned_counter_id || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          skipped_at: rawPayload.skipped_at || occurredAt
        };
      } else if (status === 'hold' || status === 'held') {
        eventType = 'ticket.held';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          counter_id: rawPayload.assigned_counter_id || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          hold_reason: rawPayload.hold_reason || 'Pending action',
          held_at: rawPayload.hold_at || occurredAt
        };
      } else if (status === 'cleared' || rawPayload.queue_closed_at) {
        eventType = 'ticket.cleared_pending';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          cleared_reason: rawPayload.queue_close_reason || 'Queue maintenance sweep',
          cleared_at: rawPayload.queue_closed_at || occurredAt
        };
      } else if (status === 'cancelled') {
        eventType = 'ticket.cancelled';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          counter_id: rawPayload.assigned_counter_id || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          cancel_reason: rawPayload.cancel_reason || 'Cancelled by operator',
          cancelled_at: rawPayload.cancelled_at || occurredAt
        };
      } else {
        // Generic ticket update
        eventType = 'ticket.updated';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          status,
          department_id: rawPayload.department_id || null,
          department_name: deptMeta.department_name,
          department_code: deptMeta.department_code,
          counter_id: rawPayload.assigned_counter_id || null,
          counter_number: rawPayload.assigned_counter_number || null,
          priority: ticketPriority,
          call_count: callCount,
          qr_token_hash: ticketQrTokenHash,
          issued_at: ticketIssuedAt,
          called_at: rawPayload.called_at || null,
          served_at: rawPayload.served_at || null,
          completed_at: rawPayload.completed_at || null
        };
      }
    }

    if (!eventType) return null;

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'ticket',
      aggregate_id: ticketId,
      aggregate_sequence: sequence,
      event_type: eventType,
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: rawPayload.assigned_counter_id ? 'user' : 'branch_device',
        id: rawPayload.assigned_counter_id || rawPayload.dispenser_id || null,
        username: rawPayload.assigned_operator || null
      },
      payload,
      metadata: {
        client_request_id: rawPayload.request_id || null,
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  // -------------------------------------------------------------
  // 3. COUNTER AGGREGATE
  // -------------------------------------------------------------
  if (entityType === 'counter' || entityType === 'counters' || entityType === 'counter_heartbeat') {
    if (operation === 'DELETE') {
      return null;
    }
    const counterId = rawPayload.id || outboxRow.entity_id;
    const counterNumber = parseInt(rawPayload.counter_number || 0, 10);
    const counterName = rawPayload.counter_name || rawPayload.name || `Counter ${counterNumber}`;
    const currentTicketId = rawPayload.current_ticket_id || null;
    const currentTicketNumber = resolveCounterTicketNumber(rawPayload, context);
    const counterDeptMeta = resolveDepartmentMetadata(rawPayload, context);

    let eventType = 'counter.status_changed';
    let payload = {};

    if (operation === 'ASSIGN_DEPARTMENT' || rawPayload.previous_department_id) {
      const prevDeptId = rawPayload.previous_department_id || null;
      const newDeptId = rawPayload.department_id || rawPayload.new_department_id || null;
      const prevDeptMeta = prevDeptId ? resolveDepartmentMetadata({}, context, prevDeptId) : null;
      const newDeptMeta = newDeptId ? resolveDepartmentMetadata(rawPayload, context, newDeptId) : null;
      eventType = 'counter.department_assigned';
      payload = {
        counter_id: counterId,
        counter_number: counterNumber,
        counter_name: counterName,
        previous_department_id: prevDeptId,
        previous_department_name: prevDeptMeta ? prevDeptMeta.department_name : null,
        new_department_id: newDeptId,
        new_department_name: newDeptMeta ? newDeptMeta.department_name : null,
        department_id: newDeptId,
        department_name: newDeptMeta ? newDeptMeta.department_name : null,
        department_code: newDeptMeta ? newDeptMeta.department_code : null,
        assigned_at: rawPayload.assigned_at || occurredAt
      };
    } else if (operation === 'HEARTBEAT' || entityType === 'counter_heartbeat' || rawPayload.heartbeat_at) {
      eventType = 'counter.heartbeat';
      payload = {
        counter_id: counterId,
        counter_number: counterNumber,
        counter_name: counterName,
        department_id: rawPayload.department_id || null,
        department_name: counterDeptMeta.department_name,
        department_code: counterDeptMeta.department_code,
        current_ticket_id: currentTicketId,
        current_ticket_number: currentTicketNumber,
        status: normalizeCounterStatus(rawPayload, currentTicketId),
        heartbeat_at: rawPayload.heartbeat_at || occurredAt
      };
    } else {
      const status = normalizeCounterStatus(rawPayload, currentTicketId);

      payload = {
        counter_id: counterId,
        counter_number: counterNumber,
        counter_name: counterName,
        department_id: rawPayload.department_id || null,
        department_name: counterDeptMeta.department_name,
        department_code: counterDeptMeta.department_code,
        operator_username: rawPayload.username || null,
        current_ticket_id: currentTicketId,
        current_ticket_number: currentTicketNumber,
        status
      };
    }

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'counter',
      aggregate_id: counterId,
      aggregate_sequence: resolveAggregateSequence(outboxRow, 1),
      event_type: eventType,
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: 'user',
        username: rawPayload.username || 'operator'
      },
      payload,
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  // -------------------------------------------------------------
  // 4. UNIVERSAL FEEDBACK AGGREGATES (v2 Submissions, Questionnaires, Complaints)
  // -------------------------------------------------------------
  if (entityType === 'feedback_submission') {
    const sub = rawPayload.submission || rawPayload;
    const answers = Array.isArray(rawPayload.answers) ? rawPayload.answers : [];
    const submissionId = sub.id || outboxRow.entity_id;

    // Never echo cloud-originated QR submissions back to Head Office
    if (sub.origin_source === 'cloud_qr') {
      return null;
    }

    const payload = {
      submission_id: submissionId,
      questionnaire_id: sub.questionnaire_id,
      questionnaire_version_id: sub.questionnaire_version_id,
      ticket_id: sub.ticket_id || null,
      ticket_number_snapshot: sub.ticket_number_snapshot || null,
      department_id: sub.department_id || null,
      department_name_snapshot: sub.department_name_snapshot || null,
      service_id: sub.service_id || null,
      service_name_snapshot: sub.service_name_snapshot || null,
      dispenser_id: sub.dispenser_id || null,
      channel: sub.channel || 'dispenser',
      origin_source: sub.origin_source || 'branch_dispenser',
      is_anonymous: Boolean(sub.is_anonymous),
      language: sub.language || 'en',
      overall_score: sub.overall_score !== undefined && sub.overall_score !== null ? Number(sub.overall_score) : null,
      rating_equivalent: sub.rating_equivalent !== undefined && sub.rating_equivalent !== null ? Number(sub.rating_equivalent) : null,
      is_complaint: Boolean(sub.is_complaint),
      complaint_reasons: Array.isArray(sub.complaint_reasons) ? sub.complaint_reasons : [],
      complaint_status: sub.complaint_status || 'none',
      idempotency_key: sub.idempotency_key || eventId,
      submitted_at: sub.submitted_at || occurredAt,
      answers: answers.map((a) => ({
        question_id: a.question_id || null,
        question_key: a.question_key,
        question_type: a.question_type,
        question_label_snapshot: a.question_label_snapshot || {},
        numeric_value: a.numeric_value !== undefined && a.numeric_value !== null ? Number(a.numeric_value) : null,
        normalized_score: a.normalized_score !== undefined && a.normalized_score !== null ? Number(a.normalized_score) : null,
        boolean_value: a.boolean_value !== undefined ? a.boolean_value : null,
        option_values: a.option_values !== undefined ? a.option_values : null,
        text_value: typeof a.text_value === 'string' ? sanitizeFeedbackText(a.text_value, 1000) : null,
        is_complaint_flag: Boolean(a.is_complaint_flag)
      }))
    };

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback_submission',
      aggregate_id: submissionId,
      aggregate_sequence: resolveAggregateSequence(outboxRow, 1),
      event_type: 'feedback.submission_created',
      schema_version: '2.0.0',
      occurred_at: sub.submitted_at || occurredAt,
      actor: {
        role: 'citizen_kiosk',
        dispenser_id: sub.dispenser_id || null
      },
      payload,
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  if (entityType === 'feedback_questionnaire') {
    const q = rawPayload.questionnaire || {};
    const v = rawPayload.version || {};
    const questionnaireId = q.id || outboxRow.entity_id;

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback_questionnaire',
      aggregate_id: questionnaireId,
      aggregate_sequence:
        outboxRow.aggregate_sequence !== undefined && outboxRow.aggregate_sequence !== null
          ? resolveAggregateSequence(outboxRow, 1)
          : (parsePositiveSequence(v.version_number) || resolveAggregateSequence(outboxRow, 1)),
      event_type: 'feedback.questionnaire_published',
      schema_version: '1.0.0',
      occurred_at: v.published_at || occurredAt,
      actor: {
        type: 'admin'
      },
      payload: {
        questionnaire: q,
        version: v,
        questions: Array.isArray(rawPayload.questions) ? rawPayload.questions : []
      },
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  if (entityType === 'feedback_complaint') {
    const submissionId = rawPayload.submission_id || outboxRow.entity_id;
    const rawIdempotencyKey =
      rawPayload.idempotency_key ||
      (rawPayload.submission && rawPayload.submission.idempotency_key) ||
      null;
    const idempotencyKey =
      typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim()
        ? rawIdempotencyKey.trim()
        : null;
    const resolutionNotes =
      typeof rawPayload.resolution_notes === 'string'
        ? sanitizeFeedbackText(rawPayload.resolution_notes, 500)
        : null;

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback_submission',
      aggregate_id: submissionId,
      aggregate_sequence: resolveAggregateSequence(outboxRow, 1),
      event_type: 'feedback.complaint_status_updated',
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: 'admin',
        username: rawPayload.updated_by_username || 'admin'
      },
      payload: {
        submission_id: submissionId,
        idempotency_key: idempotencyKey,
        complaint_status: rawPayload.complaint_status,
        resolution_notes: resolutionNotes,
        resolved_at: rawPayload.resolved_at || null
      },
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  // -------------------------------------------------------------
  // 5. LEGACY FEEDBACK AGGREGATE (Phase 06 v1 backward compatibility)
  // -------------------------------------------------------------
  if (entityType === 'feedback' || entityType === 'feedbacks') {
    const feedbackId = rawPayload.id || outboxRow.entity_id;
    const payload = {
      feedback_id: feedbackId,
      ticket_id: rawPayload.ticket_id || null,
      ticket_number_snapshot: rawPayload.ticket_number || null,
      department_id: rawPayload.department_id || null,
      rating: parseInt(rawPayload.rating, 10) || 5,
      categories: Array.isArray(rawPayload.categories)
        ? rawPayload.categories
        : (typeof rawPayload.categories === 'string' ? JSON.parse(rawPayload.categories || '[]') : []),
      comments: typeof rawPayload.comments === 'string' ? sanitizeFeedbackText(rawPayload.comments, 500) : null,
      channel: rawPayload.channel || 'dispenser_kiosk',
      idempotency_key: rawPayload.idempotency_key || eventId
    };

    return sanitizeDomainEvent({
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback',
      aggregate_id: feedbackId,
      aggregate_sequence: resolveAggregateSequence(outboxRow, 1),
      event_type: 'feedback.submitted',
      schema_version: '1.0.0',
      occurred_at: rawPayload.created_at || occurredAt,
      actor: {
        role: 'citizen_kiosk',
        dispenser_id: rawPayload.dispenser_id || null
      },
      payload,
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    });
  }

  // Other internal entity types (e.g. activities, users, displays) not part of operational event ingest
  return null;
}

module.exports = {
  mapOutboxToDomainEvent,
  sanitizePayload,
  sanitizeDomainEvent,
  resolveAggregateSequence,
  parsePositiveSequence,
  computeTicketAggregateSequence,
  computeTicketDurations,
  normalizeCounterStatus,
  PROHIBITED_FIELDS,
  NORMALIZED_PROHIBITED_FIELDS,
  normalizeKey,
  isProhibitedField
};
