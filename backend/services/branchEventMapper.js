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

const PROHIBITED_FIELDS = new Set([
  // Direct patient identifiers (PII)
  'patient_name',
  'name',
  'patient_phone',
  'phone',
  'phone_number',
  'mobile_number',
  'cnic',
  'national_id',
  'email',
  'patient_email',

  // Authentication secrets, passwords & PINs
  'password',
  'encrypted_password',
  'user_password',
  'passphrase',
  'pin',
  'user_pin',
  'device_pin',
  'auth_pin',

  // Workstation, device & login tokens
  'operator_login_token',
  'device_token',
  'device_login_token',
  'view_token',
  'session_token',

  // OAuth / API / Security tokens
  'access_token',
  'refresh_token',
  'auth_token',
  'authentication_token',
  'bearer_token',

  // Cryptographic secrets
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
 * Determine aggregate sequence number for ticket state transitions.
 * Guarantees monotonic progression: created (1) -> called (2) -> serving (3) -> completed (4).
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
      return 1 + baseCallSeq; // callCount 1 -> seq 2, callCount 2 -> seq 3 (recall)
    case 'serving':
      return 2 + baseCallSeq;
    case 'resumed':
      return 2 + baseCallSeq;
    case 'completed':
    case 'skipped':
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
  const occurredAt = new Date(outboxRow.created_at || Date.now()).toISOString();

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

    const payload = {
      reset_type: isGlobal ? 'global' : 'department',
      department_id: rawPayload.department_id || null,
      previous_sequence: rawPayload.previous_sequence || 0,
      new_sequence: rawPayload.new_sequence || 0,
      reset_boundary_at: rawPayload.reset_boundary_at || rawPayload.resetAt || occurredAt,
      reset_reason: rawPayload.reset_reason || (isGlobal ? 'Operational queue reset' : 'Department sequence reset'),
      reset_by: rawPayload.reset_by || rawPayload.adminUsername || 'system'
    };

    return {
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'sequence_reset',
      aggregate_id: rawPayload.department_id || branchId,
      aggregate_sequence: 1,
      event_type: eventType,
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: 'system',
        username: rawPayload.reset_by || rawPayload.adminUsername || 'system'
      },
      payload: sanitizePayload(payload),
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    };
  }

  // -------------------------------------------------------------
  // 2. TICKET AGGREGATE
  // -------------------------------------------------------------
  if (entityType === 'ticket' || entityType === 'tickets') {
    const ticketId = rawPayload.id || outboxRow.entity_id;
    const ticketNumber = rawPayload.ticket_number || 'UNKNOWN';
    const status = String(rawPayload.status || 'waiting').toLowerCase();
    const callCount = parseInt(rawPayload.call_count || 0, 10);
    const isTransfer = Boolean(rawPayload.transferred_at || rawPayload.transferred_from_id);

    let eventType;
    let payload = {};
    const sequence = computeTicketAggregateSequence(status, callCount, isTransfer);

    if (operation === 'INSERT') {
      eventType = 'ticket.created';
      payload = {
        ticket_id: ticketId,
        ticket_number: ticketNumber,
        department_id: rawPayload.department_id,
        dispenser_id: rawPayload.dispenser_id || null,
        priority: rawPayload.priority || 'normal',
        priority_score: rawPayload.priority_score || 0,
        estimated_wait_time: rawPayload.estimated_wait_time || 0,
        qr_token_hash: rawPayload.qr_token_hash || null,
        issued_at: rawPayload.created_at || occurredAt
      };
    } else if (operation === 'UPDATE') {
      if (isTransfer && status === 'waiting') {
        eventType = 'ticket.transferred';
        payload = {
          ticket_id: ticketId,
          ticket_number: ticketNumber,
          transferred_from: rawPayload.transferred_from_id || rawPayload.from_department_id || null,
          transferred_to: rawPayload.department_id || rawPayload.to_department_id,
          from_department_id: rawPayload.transferred_from_id || rawPayload.from_department_id || null,
          to_department_id: rawPayload.department_id || rawPayload.to_department_id,
          from_counter_id: rawPayload.assigned_counter_id || null,
          transferred_at: rawPayload.transferred_at || occurredAt,
          transfer_reason: rawPayload.transfer_reason || 'Department transfer'
        };
      } else if (status === 'called') {
        if (callCount > 1) {
          eventType = 'ticket.recalled';
          payload = {
            ticket_id: ticketId,
            ticket_number: ticketNumber,
            counter_id: rawPayload.assigned_counter_id || null,
            counter_number: rawPayload.assigned_counter_number || null,
            call_count: callCount,
            recalled_at: rawPayload.called_at || occurredAt
          };
        } else {
          eventType = 'ticket.called';
          payload = {
            ticket_id: ticketId,
            ticket_number: ticketNumber,
            counter_id: rawPayload.assigned_counter_id || null,
            counter_number: rawPayload.assigned_counter_number || null,
            call_count: 1,
            called_at: rawPayload.called_at || occurredAt
          };
        }
      } else if (status === 'serving') {
        eventType = 'ticket.serving';
        payload = {
          ticket_id: ticketId,
          counter_id: rawPayload.assigned_counter_id || null,
          served_at: rawPayload.served_at || occurredAt
        };
      } else if (status === 'completed') {
        eventType = 'ticket.completed';
        const waitSec = getDurationSeconds(rawPayload.created_at, rawPayload.called_at || rawPayload.served_at);
        const servSec = getDurationSeconds(rawPayload.served_at || rawPayload.called_at, rawPayload.completed_at);
        payload = {
          ticket_id: ticketId,
          counter_id: rawPayload.assigned_counter_id || null,
          completed_at: rawPayload.completed_at || occurredAt,
          wait_duration_seconds: waitSec,
          service_duration_seconds: servSec,
          is_auto_completed: Boolean(rawPayload.is_auto_completed)
        };
      } else if (status === 'skipped') {
        eventType = 'ticket.skipped';
        payload = {
          ticket_id: ticketId,
          counter_id: rawPayload.assigned_counter_id || null,
          skipped_at: rawPayload.skipped_at || occurredAt
        };
      } else if (status === 'held') {
        eventType = 'ticket.held';
        payload = {
          ticket_id: ticketId,
          counter_id: rawPayload.assigned_counter_id || null,
          hold_reason: rawPayload.hold_reason || 'Pending action',
          held_at: rawPayload.hold_at || occurredAt
        };
      } else if (status === 'resumed') {
        eventType = 'ticket.resumed';
        payload = {
          ticket_id: ticketId,
          counter_id: rawPayload.assigned_counter_id || null,
          resumed_at: rawPayload.resumed_at || occurredAt
        };
      } else if (status === 'cancelled') {
        eventType = 'ticket.cancelled';
        payload = {
          ticket_id: ticketId,
          counter_id: rawPayload.assigned_counter_id || null,
          cancel_reason: rawPayload.cancel_reason || 'Cancelled by operator',
          cancelled_at: rawPayload.cancelled_at || occurredAt
        };
      } else if (status === 'cleared' || rawPayload.queue_closed_at) {
        eventType = 'ticket.cleared_pending';
        payload = {
          ticket_id: ticketId,
          cleared_reason: rawPayload.queue_close_reason || 'Queue maintenance sweep',
          cleared_at: rawPayload.queue_closed_at || occurredAt
        };
      } else {
        // Generic ticket update
        eventType = 'ticket.updated';
        payload = {
          ticket_id: ticketId,
          status,
          department_id: rawPayload.department_id
        };
      }
    }

    if (!eventType) return null;

    return {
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
      payload: sanitizePayload(payload),
      metadata: {
        client_request_id: rawPayload.request_id || null,
        timezone,
        source_outbox_id: outboxRow.id
      }
    };
  }

  // -------------------------------------------------------------
  // 2. COUNTER AGGREGATE
  // -------------------------------------------------------------
  if (entityType === 'counter' || entityType === 'counters' || entityType === 'counter_heartbeat') {
    const counterId = rawPayload.id || outboxRow.entity_id;
    const counterNumber = parseInt(rawPayload.counter_number || 0, 10);
    const counterName = rawPayload.name || `Counter ${counterNumber}`;

    let eventType = 'counter.status_changed';
    let payload = {};

    if (operation === 'ASSIGN_DEPARTMENT' || rawPayload.previous_department_id) {
      eventType = 'counter.department_assigned';
      payload = {
        counter_id: counterId,
        counter_number: counterNumber,
        previous_department_id: rawPayload.previous_department_id || null,
        new_department_id: rawPayload.department_id || rawPayload.new_department_id || null,
        assigned_at: rawPayload.assigned_at || occurredAt
      };
    } else if (operation === 'HEARTBEAT' || entityType === 'counter_heartbeat' || rawPayload.heartbeat_at) {
      eventType = 'counter.heartbeat';
      payload = {
        counter_id: counterId,
        counter_number: counterNumber,
        status: rawPayload.status || 'online',
        heartbeat_at: rawPayload.heartbeat_at || occurredAt
      };
    } else {
      let status = 'online';
      if (rawPayload.status === 'offline' || rawPayload.enabled === false || rawPayload.is_deleted === true) {
        status = 'offline';
      } else if (rawPayload.status === 'serving' || rawPayload.current_ticket_id) {
        status = 'serving';
      } else if (rawPayload.status === 'paused') {
        status = 'paused';
      }

      payload = {
        counter_id: counterId,
        counter_number: counterNumber,
        counter_name: counterName,
        department_id: rawPayload.department_id || null,
        operator_username: rawPayload.username || null,
        current_ticket_id: rawPayload.current_ticket_id || null,
        status
      };
    }

    return {
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'counter',
      aggregate_id: counterId,
      aggregate_sequence: Math.floor(new Date(occurredAt).getTime() / 1000),
      event_type: eventType,
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: 'user',
        username: rawPayload.username || 'operator'
      },
      payload: sanitizePayload(payload),
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    };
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
        text_value: typeof a.text_value === 'string' ? a.text_value.slice(0, 1000) : null,
        is_complaint_flag: Boolean(a.is_complaint_flag)
      }))
    };

    return {
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback_submission',
      aggregate_id: submissionId,
      aggregate_sequence: 1,
      event_type: 'feedback.submission_created',
      schema_version: '2.0.0',
      occurred_at: sub.submitted_at || occurredAt,
      actor: {
        role: 'citizen_kiosk',
        dispenser_id: sub.dispenser_id || null
      },
      payload: sanitizePayload(payload),
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    };
  }

  if (entityType === 'feedback_questionnaire') {
    const q = rawPayload.questionnaire || {};
    const v = rawPayload.version || {};
    const questionnaireId = q.id || outboxRow.entity_id;

    return {
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback_questionnaire',
      aggregate_id: questionnaireId,
      aggregate_sequence: parseInt(v.version_number, 10) || 1,
      event_type: 'feedback.questionnaire_published',
      schema_version: '1.0.0',
      occurred_at: v.published_at || occurredAt,
      actor: {
        type: 'admin'
      },
      payload: sanitizePayload({
        questionnaire: q,
        version: v,
        questions: Array.isArray(rawPayload.questions) ? rawPayload.questions : []
      }),
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    };
  }

  if (entityType === 'feedback_complaint') {
    const submissionId = rawPayload.submission_id || outboxRow.entity_id;
    return {
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback_submission',
      aggregate_id: submissionId,
      aggregate_sequence: Math.floor(new Date(occurredAt).getTime() / 1000),
      event_type: 'feedback.complaint_status_updated',
      schema_version: '1.0.0',
      occurred_at: occurredAt,
      actor: {
        type: 'admin',
        username: rawPayload.updated_by_username || 'admin'
      },
      payload: sanitizePayload({
        submission_id: submissionId,
        complaint_status: rawPayload.complaint_status,
        resolution_notes: rawPayload.resolution_notes || null,
        resolved_at: rawPayload.resolved_at || null
      }),
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    };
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
      comments: typeof rawPayload.comments === 'string' ? rawPayload.comments.slice(0, 500) : null,
      channel: rawPayload.channel || 'dispenser_kiosk',
      idempotency_key: rawPayload.idempotency_key || eventId
    };

    return {
      event_id: eventId,
      branch_id: branchId,
      installation_id: installationId,
      aggregate_type: 'feedback',
      aggregate_id: feedbackId,
      aggregate_sequence: 1,
      event_type: 'feedback.submitted',
      schema_version: '1.0.0',
      occurred_at: rawPayload.created_at || occurredAt,
      actor: {
        role: 'citizen_kiosk',
        dispenser_id: rawPayload.dispenser_id || null
      },
      payload: sanitizePayload(payload),
      metadata: {
        timezone,
        source_outbox_id: outboxRow.id
      }
    };
  }

  // Other internal entity types (e.g. activities, users, displays) not part of operational event ingest
  return null;
}

module.exports = {
  mapOutboxToDomainEvent,
  sanitizePayload,
  computeTicketAggregateSequence,
  PROHIBITED_FIELDS,
  NORMALIZED_PROHIBITED_FIELDS,
  normalizeKey,
  isProhibitedField
};
