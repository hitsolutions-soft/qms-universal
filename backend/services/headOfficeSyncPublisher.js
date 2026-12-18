'use strict';

/**
 * ============================================================================
 * Head Office Sync Publisher — Secure Cloud Ingestion Service
 * ============================================================================
 *
 * Target: Hospital-QMS IBCC Lahore Installation
 * Gateway: Supabase Edge Function `branch-sync-ingest`
 *
 * ARCHITECTURAL REQUIREMENTS:
 * 1. Independent Destination Tracking:
 *    Maintains its own delivery log in `head_office_sync_delivery` without
 *    overwriting or interfering with `sync_outbox.synced_at` used by legacy sync.
 * 2. Canonical Domain Events:
 *    Transforms raw mutations via `branchEventMapper.js` into strictly typed
 *    business events with zero PII or workstation credentials.
 * 3. Two-Way Delivery Commitment:
 *    Only marks rows delivered when their `operation_id` is explicitly returned
 *    in the cloud's `accepted_ids` response array.
 * 4. Offline Resilience & Bounded Backoff:
 *    Network outages do not stop local clinics. Retries use bounded exponential
 *    backoff with random jitter.
 * 5. Hardware-Protected Authentication:
 *    Credentials retrieved dynamically from `branchVault.js` via Windows DPAPI.
 * ============================================================================
 */

const EventEmitter = require('events');
const branchVault = require('./branchVault');
const { mapOutboxToDomainEvent, sanitizePayload, sanitizeDomainEvent } = require('./branchEventMapper');
const {
  requestJsonWithSecurity,
  redactSensitiveError
} = require('../utils/headOfficeUrlValidator');

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_INTERVAL_MS = 5000;
// Authenticated branch heartbeat cadence (Head Office Portal contract: 5 s).
// The loop is fixed-rate but non-overlapping: the next heartbeat is scheduled
// only after the previous one settles.
const DEFAULT_PROBE_INTERVAL_MS = 5000;
// Minimum gap between heartbeats when a slow heartbeat exceeds the interval.
const MIN_PROBE_GAP_MS = 250;
// Heartbeat request timeout, kept below the interval so a stalled request can
// never delay or stack subsequent heartbeats. Event batches keep their own timeout.
const HEARTBEAT_TIMEOUT_MS = 4000;
const MAX_BACKOFF_MS = 300000;

/** Dispenser UI activity snapshot for heartbeats; never blocks or fails a heartbeat. */
function getUiActivitySnapshotSafe() {
  try {
    return require('./uiPresenceTracker').getUiActivitySnapshot();
  } catch (_) {
    return null;
  }
}

/**
 * Wave 2.5B — Head Office installation lifecycle classification.
 *
 * The Portal answers every branch-authenticated endpoint (ingest, watermarks,
 * feedback-sync, rotate-key) with a structured `{ success:false, code, error }`.
 * Lifecycle states are decided from `code` first; the free-text fallback only
 * exists for older Portals that did not send codes. Any OTHER structured 403
 * (cross-branch, installation mismatch, protocol downgrade) is NOT a lifecycle
 * state and keeps its existing handling.
 *
 *   INSTALLATION_REVOKED   -> permanent: the credential is never accepted again
 *   INSTALLATION_SUSPENDED -> temporary: credentials + outbox preserved, auto-recover
 *   INSTALLATION_INACTIVE  -> temporary (installation disabled)
 *   BRANCH_INACTIVE        -> temporary (branch disabled)
 */
function classifyHeadOfficeLifecycleResponse(statusCode, body) {
  if (Number(statusCode) !== 403) return null;
  const code = String((body && body.code) || '').trim().toUpperCase();
  if (code === 'INSTALLATION_REVOKED') return { state: 'revoked', code, permanent: true };
  if (code === 'INSTALLATION_SUSPENDED') return { state: 'suspended', code, permanent: false };
  if (code === 'INSTALLATION_INACTIVE' || code === 'BRANCH_INACTIVE') {
    return { state: 'inactive', code, permanent: false };
  }
  if (code) return null;
  const text = String((body && body.error) || '').toLowerCase();
  if (text.includes('suspended')) return { state: 'suspended', code: null, permanent: false };
  if (text.includes('revoked')) return { state: 'revoked', code: null, permanent: true };
  return null;
}

function lifecycleHoldMessage(lifecycle, style = 'short') {
  const verb = style === 'long' ? 'has been ' : '';
  if (lifecycle.state === 'suspended') return `Installation ${verb}suspended by Head Office Administrator`;
  if (lifecycle.state === 'inactive') {
    return lifecycle.code === 'BRANCH_INACTIVE'
      ? 'Branch is inactive at Head Office; synchronization resumes automatically when it is reactivated'
      : 'Installation is inactive at Head Office; synchronization resumes automatically when it is reactivated';
  }
  return `Installation ${verb}revoked by Head Office Administrator`;
}

// Linear-time trailing-slash trim. The regex /\/+$/ backtracks polynomially on inputs with many
// '/' followed by another character (CodeQL js/polynomial-redos), and endpoint URLs come from
// Head Office-provided credentials.
function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

// In-memory equality fingerprint for an API key (never persisted or sent anywhere), computed only
// while a revoked key is being tracked. scrypt with a random per-process salt, so a leaked
// fingerprint cannot be brute-forced offline (CodeQL js/insufficient-password-hash).
const CREDENTIAL_FINGERPRINT_SALT = require('crypto').randomBytes(16);
function credentialFingerprint(apiKey) {
  if (!apiKey) return null;
  return require('crypto').scryptSync(String(apiKey), CREDENTIAL_FINGERPRINT_SALT, 32).toString('hex');
}
const MAX_TIMER_DELAY_MS = 2147483647;
const MAX_VALID_RETRY_AT_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const HTTP_DATE_MONTHS = Object.freeze({
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
});
const IMF_FIXDATE_REGEX = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+(?:GMT|UTC)$/i;
const RFC850_DATE_REGEX = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+(\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\s+(?:GMT|UTC)$/i;
const ASCTIME_DATE_REGEX = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/i;
const PROLONGED_RETRY_WARNING_THRESHOLD = 10;
const MAX_UNMAPPED_SKIP_PAGES = 20;
const MAX_STALE_RECOVERY_RETRIES = 2;
const PORTAL_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes (Portal branch-sync-ingest MAX_PAYLOAD_BYTES)
const DEFAULT_MAX_REQUEST_BYTES = 1536 * 1024; // 1,572,864 bytes (1.5 MiB configurable pre-send soft limit < 2 MB)
const PORTAL_MAX_BATCH_EVENTS = 100; // Portal branch-sync-ingest max events per batch
const PORTAL_MAX_EVENT_BYTES = 64 * 1024; // 65,536 bytes (64 KiB per-event validation limit where applicable)
const PORTAL_MAX_EVENT_KEYS = 500; // 500-key per-event validation limit where applicable
const MAX_RECENT_OVERSIZED_DIAGNOSTICS = 20;
const OVERSIZED_REJECTION_CODES = new Set([
  'PAYLOAD_TOO_LARGE',
  'QMS_PAYLOAD_TOO_LARGE',
  'EVENT_TOO_LARGE',
  'EVENT_PAYLOAD_TOO_LARGE',
  'TOO_MANY_KEYS',
  'EVENT_KEY_LIMIT_EXCEEDED',
  'PAYLOAD_KEY_LIMIT_EXCEEDED'
]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_NEGATIVE_BIGINT_REGEX = /^\d{1,19}$/;
const MAX_PG_BIGINT = 9223372036854775807n;

function parseOptionalPositiveLimit(raw, fallback) {
  if (raw === null || raw === false) return null;
  if (raw === Infinity) return Infinity;
  if (raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.trunc(num);
}

function isOversizedRejectionCode(code) {
  if (!code) return false;
  return OVERSIZED_REJECTION_CODES.has(String(code).trim().toUpperCase());
}

function countJsonKeys(root, limit = Infinity) {
  if (!root || typeof root !== 'object') return 0;
  const stack = [root];
  const seen = new Set();
  let count = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) {
        const item = current[i];
        if (item && typeof item === 'object') {
          stack.push(item);
        }
      }
    } else {
      const keys = Object.keys(current);
      count += keys.length;
      if (count > limit) return count;
      for (let i = 0; i < keys.length; i++) {
        const val = current[keys[i]];
        if (val && typeof val === 'object') {
          stack.push(val);
        }
      }
    }
  }
  return count;
}

function inspectEventSize(event) {
  const sanitized = sanitizeDomainEvent(event);
  const serialized = JSON.stringify(sanitized);
  const eventBytes = Buffer.byteLength(serialized, 'utf8');
  const singleBatchBytes = eventBytes + 2; // Exact JSON array framing: `[` + event + `]`
  const payloadObj = sanitized && sanitized.payload && typeof sanitized.payload === 'object' ? sanitized.payload : null;
  const metadataObj = sanitized && sanitized.metadata && typeof sanitized.metadata === 'object' ? sanitized.metadata : null;
  const actorObj = sanitized && sanitized.actor && typeof sanitized.actor === 'object' ? sanitized.actor : null;
  const payloadBytes = payloadObj ? Buffer.byteLength(JSON.stringify(payloadObj), 'utf8') : 0;
  const payloadKeyCount = payloadObj ? countJsonKeys(payloadObj) : 0;
  const metadataKeyCount = metadataObj ? countJsonKeys(metadataObj) : 0;
  const actorKeyCount = actorObj ? countJsonKeys(actorObj) : 0;
  const totalKeyCount = countJsonKeys(sanitized);
  return {
    eventBytes,
    singleBatchBytes,
    payloadBytes,
    payloadKeyCount,
    metadataKeyCount,
    actorKeyCount,
    totalKeyCount
  };
}

function measureSerializedBatchBytes(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return 2; // `[]`
  }
  let totalBytes = 2 + Math.max(0, events.length - 1); // `[` + `]` + `,` separators
  for (let i = 0; i < events.length; i++) {
    const sanitized = sanitizeDomainEvent(events[i]);
    totalBytes += Buffer.byteLength(JSON.stringify(sanitized), 'utf8');
  }
  return totalBytes;
}

function evaluateEventLimitViolation(sizeInfo, { maxPayloadBytes, maxEventBytes, maxEventKeys } = {}) {
  if (!sizeInfo) return { exceeded: false };
  if (Number.isFinite(maxPayloadBytes) && sizeInfo.singleBatchBytes > maxPayloadBytes) {
    return {
      exceeded: true,
      code: 'PAYLOAD_TOO_LARGE',
      limitBytes: maxPayloadBytes,
      limitKeys: null,
      reason: `Serialized event (${sizeInfo.singleBatchBytes} UTF-8 bytes including JSON array framing) exceeds Portal maximum payload limit (${maxPayloadBytes} bytes).`
    };
  }
  if (Number.isFinite(maxEventBytes) && sizeInfo.eventBytes > maxEventBytes) {
    return {
      exceeded: true,
      code: 'EVENT_PAYLOAD_TOO_LARGE',
      limitBytes: maxEventBytes,
      limitKeys: null,
      reason: `Serialized event (${sizeInfo.eventBytes} UTF-8 bytes) exceeds per-event size limit (${maxEventBytes} bytes).`
    };
  }
  if (Number.isFinite(maxEventKeys)) {
    const maxSectionKeys = Math.max(sizeInfo.payloadKeyCount, sizeInfo.metadataKeyCount, sizeInfo.actorKeyCount);
    if (maxSectionKeys > maxEventKeys) {
      return {
        exceeded: true,
        code: 'EVENT_KEY_LIMIT_EXCEEDED',
        limitBytes: null,
        limitKeys: maxEventKeys,
        reason: `Event JSON key count (${maxSectionKeys}) exceeds per-event validation limit (${maxEventKeys} keys).`
      };
    }
  }
  return { exceeded: false };
}

function isTimeoutError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  if (code === 'QMS_REQUEST_TIMEOUT' || code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ABORT_ERR') {
    return true;
  }
  return /timed?\s*out/i.test(String(err.message || ''));
}

function isCloudSyncDisabled(env = process.env) {
  return String(env.QMS_DISABLE_CLOUD_SYNC || '').trim() === '1';
}

// Immutable capture of OS/service emergency kill-switch independently of mutable process.env.
// Updated ONLY by server startup provenance capture (setEnvProvenance) before dotenv loads,
// or explicitly reset in isolated unit tests (resetEnvProvenance).
const envProvenance = {
  initialized: false,
  osDisableFlag: undefined,
  dotenvDisableFlag: undefined,
  envPath: null
};

function normalizeFlagValue(val) {
  if (val === undefined || val === null) return undefined;
  const trimmed = String(val).trim();
  return trimmed === '' ? undefined : trimmed;
}

function setEnvProvenance({ osDisableFlag, dotenvDisableFlag, envPath } = {}) {
  envProvenance.initialized = true;
  envProvenance.osDisableFlag = normalizeFlagValue(osDisableFlag);
  envProvenance.dotenvDisableFlag = normalizeFlagValue(dotenvDisableFlag);
  envProvenance.envPath = envPath || null;
}

function updateDotenvDisableFlag(val) {
  // Never mutates osDisableFlag — only updates persisted dotenv mirror.
  envProvenance.dotenvDisableFlag = normalizeFlagValue(val);
}

function isOsKillSwitchActive() {
  return envProvenance.osDisableFlag === '1';
}

function getEnvProvenance() {
  return { ...envProvenance };
}

function resetEnvProvenance() {
  envProvenance.initialized = false;
  envProvenance.osDisableFlag = undefined;
  envProvenance.dotenvDisableFlag = undefined;
  envProvenance.envPath = null;
}

/**
 * Single authoritative evaluation for cloud synchronization startup & paused state.
 *
 * Authoritative Precedence (Phase 1A-R2):
 *  1. Valid DPAPI installation credentials are mandatory — unregistered branches never sync.
 *  2. Immutable OS/service QMS_DISABLE_CLOUD_SYNC=1 always disables publishing (cannot be bypassed by mutable process.env or enable routes).
 *  3. Active durable fail-closed pause intent (e.g. pause/disconnect/compensation failure during DB outage) fails closed until reconciled.
 *  4. PostgreSQL configuration read errors fail closed — never assume enabled.
 *  5. A branch explicitly paused in PostgreSQL (registered with enabled=false OR
 *     auto_sync_enabled=false) remains paused; neither dotenv=0 nor OS=0 force-enables it.
 *  6. Persisted .env QMS_DISABLE_CLOUD_SYNC=1 is respected as a legacy fail-safe disable.
 *  7. Missing environment variables or a missing config row (distinct from a DB read error)
 *     do not accidentally disable an otherwise validly registered and enabled branch.
 */
function evaluateCloudSyncStartupPolicy(options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const {
    env = process.env,
    osDisableFlag,
    dotenvDisableFlag,
    headOfficeConfig = null,
    headOfficeConfigError = null,
    hasCredentials = false,
    durablePauseIntent
  } = safeOptions;

  const hasExplicitProvenance =
    Object.prototype.hasOwnProperty.call(safeOptions, 'osDisableFlag') ||
    Object.prototype.hasOwnProperty.call(safeOptions, 'dotenvDisableFlag');
  const hasExplicitPauseIntent = Object.prototype.hasOwnProperty.call(safeOptions, 'durablePauseIntent');
  const effectivePauseIntent = hasExplicitPauseIntent
    ? durablePauseIntent
    : (typeof branchVault.readDurablePauseIntent === 'function' ? branchVault.readDurablePauseIntent() : null);
  const durablePauseActive = Boolean(effectivePauseIntent && effectivePauseIntent.active);

  const hasExplicitSecurityState = Object.prototype.hasOwnProperty.call(safeOptions, 'securityState');
  const effectiveSecurityState = hasExplicitSecurityState
    ? safeOptions.securityState
    : (typeof branchVault.inspectSecurityStateForWorkers === 'function'
      ? branchVault.inspectSecurityStateForWorkers(env)
      : { blocked: false, reason: null, errorCode: null, diagnostic: null });
  const securityStateBlocked = Boolean(effectiveSecurityState && effectiveSecurityState.blocked);

  let effectiveOsFlag;
  let effectiveDotenvFlag;

  if (hasExplicitProvenance) {
    effectiveOsFlag = normalizeFlagValue(osDisableFlag);
    effectiveDotenvFlag = normalizeFlagValue(dotenvDisableFlag);
  } else if (envProvenance.initialized && env === process.env) {
    effectiveOsFlag = envProvenance.osDisableFlag;
    const liveVal = normalizeFlagValue(env && env.QMS_DISABLE_CLOUD_SYNC);
    if (effectiveOsFlag === '1') {
      effectiveDotenvFlag = envProvenance.dotenvDisableFlag;
    } else if (liveVal === '1') {
      effectiveDotenvFlag = '1';
    } else if (envProvenance.dotenvDisableFlag === '1' && liveVal === '0' && effectiveOsFlag === '0') {
      // OS QMS_DISABLE_CLOUD_SYNC=0 means OS has not disabled sync; it must not force-enable over .env=1
      effectiveDotenvFlag = '1';
    } else {
      effectiveDotenvFlag = liveVal !== undefined ? liveVal : envProvenance.dotenvDisableFlag;
    }
  } else {
    effectiveOsFlag = undefined;
    effectiveDotenvFlag = normalizeFlagValue(env && env.QMS_DISABLE_CLOUD_SYNC);
  }

  const isOsDisabled = effectiveOsFlag === '1';
  const isDotenvDisabled = effectiveDotenvFlag === '1';
  const provenance = {
    osDisableFlag: effectiveOsFlag !== undefined ? effectiveOsFlag : null,
    dotenvDisableFlag: effectiveDotenvFlag !== undefined ? effectiveDotenvFlag : null
  };

  if (!hasCredentials) {
    return {
      shouldStart: false,
      isPaused: isOsDisabled || durablePauseActive || isDotenvDisabled,
      pauseReason: isOsDisabled
        ? 'os_disabled'
        : (durablePauseActive
          ? 'pending_pause_reconciliation'
          : (isDotenvDisabled ? 'env_disabled' : 'unconfigured')),
      durablePauseActive,
      durablePauseIntent: durablePauseActive ? effectivePauseIntent : null,
      osKillSwitchActive: isOsDisabled,
      conflictWarning: null,
      configRowMissing: false,
      configReadError: null,
      provenance
    };
  }

  if (isOsDisabled) {
    return {
      shouldStart: false,
      isPaused: true,
      pauseReason: 'os_disabled',
      durablePauseActive,
      durablePauseIntent: durablePauseActive ? effectivePauseIntent : null,
      osKillSwitchActive: true,
      conflictWarning: null,
      configRowMissing: false,
      configReadError: null,
      provenance
    };
  }

  if (durablePauseActive) {
    const pauseReason = effectivePauseIntent.indeterminate
      ? 'pause_intent_indeterminate'
      : (effectivePauseIntent.corrupted ? 'corrupted_pause_intent' : 'pending_pause_reconciliation');
    return {
      shouldStart: false,
      isPaused: true,
      pauseReason,
      durablePauseActive: true,
      durablePauseIntent: effectivePauseIntent,
      pauseIntentDiagnostic: effectivePauseIntent.diagnostic || null,
      pauseIntentErrorCode: effectivePauseIntent.errorCode || null,
      osKillSwitchActive: false,
      conflictWarning: effectivePauseIntent.diagnostic || 'Durable local fail-closed pause intent is active pending PostgreSQL reconciliation.',
      configRowMissing: false,
      configReadError: null,
      provenance
    };
  }

  if (securityStateBlocked) {
    return {
      shouldStart: false,
      isPaused: true,
      pauseReason: effectiveSecurityState.reason || 'migration_anchor_indeterminate',
      durablePauseActive: false,
      durablePauseIntent: null,
      securityStateBlocked: true,
      securityStateErrorCode: effectiveSecurityState.errorCode || null,
      securityStateDiagnostic: effectiveSecurityState.diagnostic || null,
      osKillSwitchActive: false,
      conflictWarning: effectiveSecurityState.diagnostic || 'Independent migration security state is missing, inaccessible, malformed, or contradictory; publishing blocked fail-closed.',
      configRowMissing: false,
      configReadError: null,
      provenance
    };
  }

  if (headOfficeConfigError) {
    const safeErr = redactSensitiveError(
      String(headOfficeConfigError?.message || headOfficeConfigError || 'Failed to read head_office_config')
    );
    return {
      shouldStart: false,
      isPaused: isDotenvDisabled,
      pauseReason: isDotenvDisabled ? 'env_disabled' : 'db_config_error',
      durablePauseActive: false,
      durablePauseIntent: null,
      osKillSwitchActive: false,
      conflictWarning: null,
      configRowMissing: false,
      configReadError: safeErr,
      provenance
    };
  }

  const configRowMissing = headOfficeConfig === null || headOfficeConfig === undefined;
  const pairingStatus = String(headOfficeConfig?.pairingStatus || headOfficeConfig?.pairing_status || '')
    .trim()
    .toLowerCase();
  const isDbRegistered = pairingStatus === 'registered';
  const dbEnabled = headOfficeConfig?.enabled;
  const dbAutoSync = headOfficeConfig?.autoSyncEnabled !== undefined
    ? headOfficeConfig.autoSyncEnabled
    : headOfficeConfig?.auto_sync_enabled;
  const isDbExplicitlyPaused = Boolean(
    !configRowMissing && (
      (isDbRegistered && (dbEnabled === false || dbAutoSync === false)) ||
      dbAutoSync === false
    )
  );

  if (isDbExplicitlyPaused) {
    const conflictWarning = (effectiveDotenvFlag === '0' || effectiveOsFlag === '0')
      ? 'PostgreSQL head_office_config marks synchronization paused (enabled/auto_sync_enabled=false); QMS_DISABLE_CLOUD_SYNC=0 does not override administrator pause.'
      : null;
    return {
      shouldStart: false,
      isPaused: true,
      pauseReason: 'db_paused',
      durablePauseActive: false,
      durablePauseIntent: null,
      osKillSwitchActive: false,
      conflictWarning,
      configRowMissing: false,
      configReadError: null,
      provenance
    };
  }

  if (isDotenvDisabled) {
    const conflictWarning = effectiveOsFlag === '0'
      ? 'Persisted .env QMS_DISABLE_CLOUD_SYNC=1 respected as legacy fail-safe disable (OS QMS_DISABLE_CLOUD_SYNC=0 does not force-enable).'
      : null;
    return {
      shouldStart: false,
      isPaused: true,
      pauseReason: 'env_disabled',
      durablePauseActive: false,
      durablePauseIntent: null,
      osKillSwitchActive: false,
      conflictWarning,
      configRowMissing,
      configReadError: null,
      provenance
    };
  }

  return {
    shouldStart: true,
    isPaused: false,
    pauseReason: null,
    durablePauseActive: false,
    durablePauseIntent: null,
    osKillSwitchActive: false,
    conflictWarning: null,
    configRowMissing,
    configReadError: null,
    provenance
  };
}

// Non-retryable client contract / validation / quarantine HTTP statuses
// (excluding 401/403 auth/protocol-downgrade, 408/429 transient, and 409 stale-sequence conflict)
const PERMANENT_CLIENT_ERROR_STATUSES = new Set([400, 404, 405, 406, 410, 411, 412, 413, 414, 415, 416, 417, 422, 426, 428, 431, 451]);

const WATERMARK_CATEGORY_TO_AGGREGATE_TYPE = Object.freeze({
  counters: 'counter',
  counter: 'counter',
  departments: 'department',
  department: 'department',
  tickets: 'ticket',
  ticket: 'ticket',
  questionnaires: 'feedback_questionnaire',
  feedback_questionnaires: 'feedback_questionnaire',
  feedback_questionnaire: 'feedback_questionnaire',
  feedback_complaints: 'feedback_submission',
  feedback_complaint: 'feedback_submission',
  feedback_submissions: 'feedback_submission',
  feedback_submission: 'feedback_submission',
  feedback: 'feedback',
  feedbacks: 'feedback',
  sequence_reset: 'sequence_reset',
  sequence_resets: 'sequence_reset'
});

function parseNonNegativeBigInt(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'bigint') {
    return value >= 0n && value <= MAX_PG_BIGINT ? value : null;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!NON_NEGATIVE_BIGINT_REGEX.test(trimmed)) return null;
    try {
      const parsed = BigInt(trimmed);
      return parsed >= 0n && parsed <= MAX_PG_BIGINT ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

function normalizeWatermarkAggregateType(rawType) {
  const normalized = String(rawType || '').trim().toLowerCase();
  if (!normalized) return null;
  return WATERMARK_CATEGORY_TO_AGGREGATE_TYPE[normalized] || canonicalizeEntityType(normalized);
}

/**
 * Normalize Portal `watermarks` object (`{ counters, departments, tickets, questionnaires, feedback_complaints }`)
 * merged with any optional `extraWatermarks` (e.g. from `stale_events`) into a deduplicated canonical array
 * of `{ aggregate_type, aggregate_id, watermark }` entries taking the maximum BigInt per aggregate.
 */
function normalizeWatermarkPayload(watermarksObj = {}, extraWatermarks = []) {
  const maxByKey = new Map();

  const record = (rawType, rawId, rawSeq) => {
    const aggType = normalizeWatermarkAggregateType(rawType);
    const aggId = typeof rawId === 'string' ? rawId.trim().toLowerCase() : '';
    if (!aggType || !UUID_REGEX.test(aggId)) return;
    const seq = parseNonNegativeBigInt(rawSeq);
    if (seq === null) return;
    const key = `${aggType}:${aggId}`;
    const prev = maxByKey.get(key);
    if (!prev || seq > prev.seq) {
      maxByKey.set(key, { aggregate_type: aggType, aggregate_id: aggId, seq });
    }
  };

  if (watermarksObj && typeof watermarksObj === 'object' && !Array.isArray(watermarksObj)) {
    for (const [category, mapVal] of Object.entries(watermarksObj)) {
      if (!mapVal || typeof mapVal !== 'object' || Array.isArray(mapVal)) continue;
      for (const [aggId, seqVal] of Object.entries(mapVal)) {
        record(category, aggId, seqVal);
      }
    }
  } else if (Array.isArray(watermarksObj)) {
    for (const item of watermarksObj) {
      if (!item || typeof item !== 'object') continue;
      record(item.aggregate_type, item.aggregate_id, item.watermark ?? item.current_watermark);
    }
  }

  if (Array.isArray(extraWatermarks)) {
    for (const item of extraWatermarks) {
      if (!item || typeof item !== 'object') continue;
      record(item.aggregate_type, item.aggregate_id, item.watermark ?? item.current_watermark);
    }
  }

  return Array.from(maxByKey.values())
    .sort((a, b) => (a.aggregate_type === b.aggregate_type
      ? a.aggregate_id.localeCompare(b.aggregate_id)
      : a.aggregate_type.localeCompare(b.aggregate_type)))
    .map((entry) => ({
      aggregate_type: entry.aggregate_type,
      aggregate_id: entry.aggregate_id,
      watermark: entry.seq.toString()
    }));
}

function extractWatermarksFromStaleEvents(staleEvents) {
  if (!Array.isArray(staleEvents) || staleEvents.length === 0) return [];
  const entries = [];
  for (const ev of staleEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const aggType = normalizeWatermarkAggregateType(ev.aggregate_type);
    const aggId = typeof ev.aggregate_id === 'string' ? ev.aggregate_id.trim().toLowerCase() : '';
    if (!aggType || !UUID_REGEX.test(aggId)) continue;
    const wm = parseNonNegativeBigInt(ev.current_watermark);
    const reqMin = parseNonNegativeBigInt(ev.required_min_sequence);
    const fromReqMin = reqMin !== null && reqMin > 0n ? reqMin - 1n : null;
    let effective = wm;
    if (fromReqMin !== null && (effective === null || fromReqMin > effective)) {
      effective = fromReqMin;
    }
    if (effective !== null) {
      entries.push({
        aggregate_type: aggType,
        aggregate_id: aggId,
        watermark: effective.toString()
      });
    }
  }
  return entries;
}

const CANONICAL_ENTITY_MAP = Object.freeze({
  ticket: 'ticket',
  tickets: 'ticket',
  counter: 'counter',
  counters: 'counter',
  counter_heartbeat: 'counter',
  feedback: 'feedback',
  feedbacks: 'feedback',
  feedback_submission: 'feedback_submission',
  feedback_complaint: 'feedback_submission',
  feedback_questionnaire: 'feedback_questionnaire',
  department: 'department',
  departments: 'department',
  user: 'user',
  users: 'user',
  dispenser: 'dispenser',
  dispensers: 'dispenser',
  display: 'display',
  displays: 'display'
});

function canonicalizeEntityType(entityType, operation = null) {
  const normalized = String(entityType || '').trim().toLowerCase();
  const op = String(operation || '').trim().toUpperCase();
  if (
    op === 'RESET_ALL_TICKETS' ||
    op === 'SEQUENCE_RESET' ||
    (normalized === 'branch_reset_boundaries' && op !== 'DELETE')
  ) {
    return 'sequence_reset';
  }
  return CANONICAL_ENTITY_MAP[normalized] || normalized;
}

function getAggregateKey(row) {
  if (!row) return 'unknown:null';
  const entity = canonicalizeEntityType(row.entity_type, row.operation);
  const entityId = row.entity_id == null ? 'null' : String(row.entity_id).trim();
  return `${entity}:${entityId}`;
}

function canonicalEntitySqlExpr(alias) {
  return `
    CASE
      WHEN UPPER(TRIM(COALESCE(${alias}.operation, ''))) IN ('RESET_ALL_TICKETS', 'SEQUENCE_RESET')
           OR (LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) = 'branch_reset_boundaries'
               AND UPPER(TRIM(COALESCE(${alias}.operation, ''))) <> 'DELETE') THEN 'sequence_reset'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('ticket', 'tickets') THEN 'ticket'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('counter', 'counters', 'counter_heartbeat') THEN 'counter'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('feedback', 'feedbacks') THEN 'feedback'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('feedback_submission', 'feedback_complaint') THEN 'feedback_submission'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) = 'feedback_questionnaire' THEN 'feedback_questionnaire'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('department', 'departments') THEN 'department'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('user', 'users') THEN 'user'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('dispenser', 'dispensers') THEN 'dispenser'
      WHEN LOWER(TRIM(COALESCE(${alias}.entity_type, ''))) IN ('display', 'displays') THEN 'display'
      ELSE LOWER(TRIM(COALESCE(${alias}.entity_type, '')))
    END
  `;
}

class HeadOfficeSyncPublisher extends EventEmitter {
  /**
   * @param {Object} options
   * @param {import('pg').Pool} options.pool - Local PostgreSQL connection pool
   */
  constructor(options = {}) {
    super();
    this._pool = options.pool || null;
    this._isOnline = false;
    this._isSyncing = false;
    this._isRevoked = false;
    this._isSuspended = false;
    this._isPermanentlyRevoked = false;
    this._revokedKeyFingerprint = null;
    this._lifecycleState = 'active';
    this._lifecycleCode = null;
    this._lifecycleChangedAt = null;
    this._isAuthError = false;
    this._protocolUpgradeRequired = false;
    this._requiredProtocolVersion = null;
    this._watermarksReconciledAt = null;
    this._watermarksReconciledBranchId = null;
    this._watermarksReconciledInstallationId = null;
    this._activeProtocolVersion = 1;
    this._inFlightWatermarkReconcile = null;
    this._isStopping = false;
    this._isShuttingDown = false;
    this._lifecycleEpoch = 0;
    this._lastError = null;
    this._lastSyncAttemptAt = null;
    this._lastSuccessfulSyncAt = null;
    this._lastHeartbeatAt = null;
    this._lastServerTime = null;
    this._clockSkewSeconds = null;
    this._clockSkewWarning = false;
    this._lastPruneAtMs = 0;
    this._cachedTimezone = null;
    this._syncTimer = null;
    this._probeTimer = null;
    this._immediateTimer = null;
    this._immediateInFlight = null;
    this._inFlightSyncPromise = null;
    this._inFlightConnectivityPromise = null;
    this._shutdownPromise = null;
    this._intervalMs = DEFAULT_INTERVAL_MS;
    this._consecutiveErrors = 0;
    this._lastErrorAt = null;
    this._lastFailureKind = null;
    this._backoffDelayMs = 0;
    this._nextRetryAttemptAt = null;
    this._prolongedRetryWarning = false;
    this._prolongedRetrySince = null;
    this._maxObservedAttempts = 0;
    this._lastProlongedWarnAttempts = 0;
    this._policyBlocked = false;
    this._policyPauseReason = null;
    this._maxPayloadBytes = parseOptionalPositiveLimit(
      options.maxPayloadBytes !== undefined ? options.maxPayloadBytes : process.env.QMS_SYNC_MAX_PAYLOAD_BYTES,
      PORTAL_MAX_PAYLOAD_BYTES
    );
    this._maxRequestBytes = parseOptionalPositiveLimit(
      options.maxRequestBytes !== undefined ? options.maxRequestBytes : process.env.QMS_SYNC_MAX_REQUEST_BYTES,
      DEFAULT_MAX_REQUEST_BYTES
    );
    this._maxEventBytes = parseOptionalPositiveLimit(
      options.maxEventBytes !== undefined ? options.maxEventBytes : process.env.QMS_SYNC_MAX_EVENT_BYTES,
      null
    );
    this._maxEventKeys = parseOptionalPositiveLimit(
      options.maxEventKeys !== undefined ? options.maxEventKeys : process.env.QMS_SYNC_MAX_EVENT_KEYS,
      null
    );
    this._recentOversizedQuarantines = [];
  }

  setPolicyBlocked(blocked, reason = null) {
    if (!blocked && isOsKillSwitchActive()) {
      // Immutable OS emergency kill-switch cannot be unblocked at runtime
      this._policyBlocked = true;
      this._policyPauseReason = 'os_disabled';
      return;
    }
    this._policyBlocked = Boolean(blocked);
    this._policyPauseReason = blocked ? (reason || 'policy_blocked') : null;
  }

  isPolicyBlocked() {
    return Boolean(this._policyBlocked || isOsKillSwitchActive());
  }

  get isRunning() {
    return Boolean(this._probeTimer || this._syncTimer);
  }

  _getExecutionBlockReason() {
    if (isOsKillSwitchActive()) return 'os_disabled';
    if (typeof branchVault.readDurablePauseIntent === 'function') {
      const intent = branchVault.readDurablePauseIntent();
      if (intent && intent.active) {
        return intent.indeterminate
          ? 'pause_intent_indeterminate'
          : (intent.corrupted ? 'corrupted_pause_intent' : 'pending_pause_reconciliation');
      }
    }
    if (typeof branchVault.inspectSecurityStateForWorkers === 'function') {
      const secState = branchVault.inspectSecurityStateForWorkers();
      if (secState && secState.blocked) {
        return secState.reason || 'migration_anchor_indeterminate';
      }
    }
    if (this._policyBlocked) return this._policyPauseReason || 'policy_blocked';
    if (isCloudSyncDisabled()) return 'env_disabled';
    return null;
  }

  _isExecutionBlocked() {
    return Boolean(this._getExecutionBlockReason());
  }

  setPool(pool) {
    this._pool = pool;
  }

  _ensurePool() {
    if (!this._pool) {
      try {
        const localPgPool = require('../config/localPgPool');
        if (localPgPool && typeof localPgPool.getPool === 'function') {
          this._pool = localPgPool.getPool();
        }
      } catch (_) { }
    }
    return this._pool;
  }

  get isOnline() {
    return this._isOnline;
  }

  get isSyncing() {
    return this._isSyncing;
  }

  get isRevoked() {
    return this._isRevoked;
  }

  get isSuspended() {
    return this._isSuspended;
  }

  get isAuthError() {
    return this._isAuthError;
  }

  get isProtocolUpgradeRequired() {
    return this._protocolUpgradeRequired;
  }

  get requiredProtocolVersion() {
    return this._requiredProtocolVersion;
  }

  get activeProtocolVersion() {
    return this._activeProtocolVersion;
  }

  get watermarksReconciledAt() {
    return this._watermarksReconciledAt;
  }

  _updateClockSkew(serverTimeRaw) {
    if (!serverTimeRaw) return;
    const serverMs = Date.parse(String(serverTimeRaw));
    if (!Number.isFinite(serverMs)) return;
    const skewSec = Math.round((Date.now() - serverMs) / 1000);
    this._clockSkewSeconds = skewSec;
    this._clockSkewWarning = Math.abs(skewSec) > 60;
    if (this._clockSkewWarning) {
      console.warn(`⚠️ HeadOfficePublisher: Detected local-vs-Head-Office clock skew of ${skewSec}s.`);
    }
  }

  async _persistSyncState(syncState, extra = {}) {
    this._ensurePool();
    if (!this._pool) return;
    const allowed = new Set(['idle', 'syncing', 'error', 'revoked', 'unconfigured', 'upgrade_required']);
    if (!allowed.has(syncState)) return;
    try {
      await this._pool.query('INSERT INTO head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
      if (Object.prototype.hasOwnProperty.call(extra, 'requiredProtocolVersion')) {
        try {
          await this._pool.query(
            `UPDATE head_office_sync_progress
             SET sync_state = $1,
                 required_protocol_version = $2,
                 updated_at = NOW()
             WHERE id = 1`,
            [syncState, extra.requiredProtocolVersion]
          );
          return;
        } catch (_) {
          // Fall back cleanly on pre-055 schemas without required_protocol_version
        }
      }
      await this._pool.query(
        'UPDATE head_office_sync_progress SET sync_state = $1, updated_at = NOW() WHERE id = 1',
        [syncState]
      );
    } catch (_) {}
  }

  /**
   * Mark unmapped internal outbox rows as completed locally without inflating
   * `total_delivered_events` (since zero events were transmitted to Head Office).
   */
  async markUnmappedEventsSkipped(rowsToSkip) {
    this._ensurePool();
    if (!rowsToSkip || rowsToSkip.length === 0 || !this._pool) return 0;
    const client = await this._pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
      let maxOutboxId = 0;
      for (const item of rowsToSkip) {
        const outboxId = Number(item.outbox_id);
        if (!Number.isSafeInteger(outboxId) || outboxId <= 0) continue;
        if (outboxId > maxOutboxId) maxOutboxId = outboxId;
        await client.query(
          `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, delivered_at, last_error)
           VALUES ($1, $2, 'delivered', NOW(), NULL)
           ON CONFLICT (outbox_id) DO UPDATE
           SET status = 'delivered',
               delivered_at = COALESCE(head_office_sync_delivery.delivered_at, NOW()),
               next_retry_at = NULL,
               last_error = NULL,
               updated_at = NOW()
           WHERE head_office_sync_delivery.status IS DISTINCT FROM 'delivered'`,
          [outboxId, item.operation_id]
        );
      }
      if (maxOutboxId > 0) {
        await client.query(
          `UPDATE head_office_sync_progress
           SET last_delivered_outbox_id = GREATEST(last_delivered_outbox_id, $1),
               updated_at = NOW()
           WHERE id = 1`,
          [maxOutboxId]
        );
      }
      await client.query('COMMIT');
      return rowsToSkip.length;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Bounded retention pruning for delivered outbox rows so local PostgreSQL disk
   * never grows unboundedly. Never touches pending, failed, or blocked rows.
   */
  async pruneDeliveredOutbox({ retentionDays = 7, maxDeleteBatch = 500 } = {}) {
    this._ensurePool();
    if (!this._pool) return 0;
    const safeDays = Math.max(1, Math.min(365, parseInt(retentionDays, 10) || 7));
    const safeLimit = Math.max(10, Math.min(5000, parseInt(maxDeleteBatch, 10) || 500));
    try {
      const { rows } = await this._pool.query(
        `WITH eligible AS (
           SELECT o.id
           FROM sync_outbox o
           INNER JOIN head_office_sync_delivery d ON d.outbox_id = o.id
           WHERE d.status = 'delivered'
             AND d.delivered_at < NOW() - ($1::int || ' days')::INTERVAL
             AND o.id <= COALESCE((SELECT last_delivered_outbox_id FROM head_office_sync_progress WHERE id = 1), 0)
           ORDER BY o.id ASC
           LIMIT $2
         )
         DELETE FROM sync_outbox
         WHERE id IN (SELECT id FROM eligible)
         RETURNING id`,
        [safeDays, safeLimit]
      );
      this._lastPruneAtMs = Date.now();
      return rows.length;
    } catch (_) {
      return 0;
    }
  }

  /**
   * Enter a Head Office lifecycle hold (suspended / inactive / revoked).
   * - Never touches DPAPI credentials or outbox rows: pending events stay pending.
   * - Temporary holds keep the 5 s authenticated heartbeat running so that a
   *   Portal reactivation is detected and synchronization resumes automatically.
   * - Permanent revocation halts both loops and refuses (locally, without network)
   *   every further use of the revoked credential until new credentials are issued.
   */
  async _enterLifecycleHold(lifecycle, { style = 'short', persist = true, emitConnectivity = false } = {}) {
    const prevOnline = this._isOnline;
    const permanent = Boolean(lifecycle.permanent);
    const alreadyHeld = this._isRevoked && this._lifecycleState === lifecycle.state;
    this._isOnline = false;
    this._isRevoked = true;
    this._isSuspended = !permanent;
    this._isAuthError = false;
    this._lifecycleState = lifecycle.state;
    this._lifecycleCode = lifecycle.code || null;
    if (!alreadyHeld) this._lifecycleChangedAt = new Date().toISOString();
    this._lastError = lifecycleHoldMessage(lifecycle, style);
    this._lastErrorAt = new Date().toISOString();
    if (permanent) {
      this._isPermanentlyRevoked = true;
      try {
        const creds = branchVault.hasCredentials() ? branchVault.getCredentials() : null;
        this._revokedKeyFingerprint = credentialFingerprint(creds && creds.apiKey) || this._revokedKeyFingerprint;
      } catch (_) {}
    }
    if (persist) await this._persistSyncState('revoked');
    this.emit('revocation', this._lastError);
    if (!alreadyHeld) {
      this.emit('lifecycleChange', {
        state: lifecycle.state,
        code: lifecycle.code || null,
        permanent,
        reason: this._lastError,
        at: this._lifecycleChangedAt
      });
    }
    if (emitConnectivity && prevOnline) this.emit('connectivityChange', false);
    if (permanent) this._haltForPermanentRevocation();
    return this._lastError;
  }

  /** Stop both background loops after a permanent revocation (no further use of the key). */
  _haltForPermanentRevocation() {
    if (this._probeTimer) {
      clearTimeout(this._probeTimer);
      this._probeTimer = null;
    }
    if (typeof this._clearSyncTimer === 'function') this._clearSyncTimer();
    else if (this._syncTimer) {
      clearTimeout(this._syncTimer);
      this._syncTimer = null;
    }
  }

  /** True when `creds` is the exact credential Head Office permanently revoked. */
  _isRevokedCredential(creds) {
    if (!this._revokedKeyFingerprint) return false;
    const fp = credentialFingerprint(creds && creds.apiKey);
    if (fp && fp !== this._revokedKeyFingerprint) {
      // New credentials (re-activation) supersede the revoked ones.
      this._isPermanentlyRevoked = false;
      this._revokedKeyFingerprint = null;
      return false;
    }
    return true;
  }

  /** Called on an authenticated HTTP 200 while a temporary hold was active. */
  async _noteLifecycleRecovered() {
    const recoveredFrom = this._lifecycleState;
    if (!recoveredFrom || recoveredFrom === 'active' || this._isPermanentlyRevoked) {
      this._lifecycleState = 'active';
      this._lifecycleCode = null;
      return false;
    }
    this._lifecycleState = 'active';
    this._lifecycleCode = null;
    this._lifecycleChangedAt = new Date().toISOString();
    await this._persistSyncState('idle');
    const ev = { state: 'active', recoveredFrom, at: this._lifecycleChangedAt };
    this.emit('lifecycleChange', ev);
    this.emit('reactivated', ev);
    return true;
  }

  get lifecycleState() {
    return this._lifecycleState;
  }

  get isPermanentlyRevoked() {
    return this._isPermanentlyRevoked;
  }

  clearRevocationState() {
    this._isRevoked = false;
    this._isSuspended = false;
    this._isPermanentlyRevoked = false;
    // _revokedKeyFingerprint is intentionally kept: re-saving the same revoked key is
    // still refused locally; any different key clears it in _isRevokedCredential().
    this._lifecycleState = 'active';
    this._lifecycleCode = null;
    this._isAuthError = false;
    this._protocolUpgradeRequired = false;
    this._requiredProtocolVersion = null;
    this._lastError = null;
    this._lastErrorAt = null;
    this._lastFailureKind = null;
    this._consecutiveErrors = 0;
    this._backoffDelayMs = 0;
    this._nextRetryAttemptAt = null;
    this._prolongedRetryWarning = false;
    this._prolongedRetrySince = null;
    this._maxObservedAttempts = 0;
    this._lastProlongedWarnAttempts = 0;
  }

  /**
   * Reset watermark reconciliation state (e.g. on Head Office disconnect or URL change)
   * so a subsequent registration to a new branch/installation bootstraps watermarks freshly.
   */
  async resetWatermarkReconciliationState({ clearPersisted = false } = {}) {
    this._watermarksReconciledAt = null;
    this._watermarksReconciledBranchId = null;
    this._watermarksReconciledInstallationId = null;
    this._activeProtocolVersion = 1;
    this._protocolUpgradeRequired = false;
    this._requiredProtocolVersion = null;

    if (clearPersisted) {
      this._ensurePool();
      if (this._pool) {
        try {
          await this._pool.query(
            `UPDATE head_office_sync_progress
             SET watermarks_reconciled_at = NULL,
                 watermarks_reconciled_branch_id = NULL,
                 watermarks_reconciled_installation_id = NULL,
                 sync_protocol_version = 1,
                 required_protocol_version = NULL,
                 sync_state = CASE WHEN sync_state = 'upgrade_required' THEN 'idle' ELSE sync_state END,
                 updated_at = NOW()
             WHERE id = 1`
          );
        } catch (_) {
          // Best-effort on pre-055 schemas
        }
      }
    }
  }

  _isProtocolDowngradeResponse(statusCode, body) {
    if (Number(statusCode) !== 403 || !body || typeof body !== 'object') {
      return false;
    }
    const code = String(body.code || '').trim().toUpperCase();
    const errText = String(body.error || '').toUpperCase();
    if (code === 'SYNC_PROTOCOL_DOWNGRADE_REJECTED' || errText.includes('SYNC_PROTOCOL_DOWNGRADE_REJECTED')) {
      return true;
    }
    if (body.credentials_revoked === false && Number(body.required_protocol_version) > 0) {
      return true;
    }
    return false;
  }

  async _handleProtocolDowngrade(responseBody, { isActiveVault = true, persist = true } = {}) {
    const requiredVersion = Number(responseBody?.required_protocol_version) || 2;
    const receivedVersion = Number(responseBody?.received_protocol_version) || this._activeProtocolVersion || 1;
    const serverMsg = responseBody?.error ? redactSensitiveError(String(responseBody.error)) : null;
    const msg = serverMsg || (
      `Head Office requires sync protocol v${requiredVersion} (branch sent v${receivedVersion}). ` +
      'Local pending events are preserved and credentials remain valid; upgrade QMS Universal or complete watermark reconciliation to resume synchronization.'
    );

    if (isActiveVault) {
      const prevOnline = this._isOnline;
      this._protocolUpgradeRequired = true;
      this._requiredProtocolVersion = requiredVersion;
      this._isRevoked = false;
      this._isSuspended = false;
      this._isAuthError = false;
      this._isOnline = false;
      this._lastFailureKind = 'protocol_upgrade_required';
      this._setLastError(msg);
      this._lastErrorAt = new Date().toISOString();
      this._consecutiveErrors++;
      const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
      this._backoffDelayMs = backoffMs;
      this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
      if (persist) {
        await this._persistSyncState('upgrade_required', { requiredProtocolVersion: requiredVersion });
      }
      this.emit('protocolUpgradeRequired', {
        requiredProtocolVersion: requiredVersion,
        receivedProtocolVersion: receivedVersion,
        credentialsRevoked: false,
        message: msg
      });
      if (prevOnline) {
        this.emit('connectivityChange', false);
      }
    }

    return {
      status: 'upgrade_required',
      classification: 'protocol_downgrade_rejected',
      code: 'SYNC_PROTOCOL_DOWNGRADE_REJECTED',
      httpStatus: 403,
      retryable: true,
      credentialsRevoked: false,
      upgradeRequired: true,
      requiredProtocolVersion: requiredVersion,
      receivedProtocolVersion: receivedVersion,
      error: msg,
      backoffDelayMs: this._backoffDelayMs,
      nextRetryAttemptAt: this._nextRetryAttemptAt
    };
  }

  /**
   * Authoritatively inspect PostgreSQL catalog to classify the local sync schema:
   *  - 'pre_054': Genuine legacy schema (none of Migration 054/055 objects exist).
   *  - 'post_055': Both Migration 054 and Migration 055 objects are completely present.
   *  - 'post_054_incomplete': Partial, missing, or inconsistent Migration 054/055 state.
   *  - 'unknown': Required sync tables (e.g. sync_outbox) are missing.
   *
   * NEVER catches database errors or interprets a DB error as 'pre_054'.
   */
  async _inspectSyncSchema() {
    this._ensurePool();
    if (!this._pool || typeof this._pool.query !== 'function') {
      throw new Error('Database pool not configured on publisher');
    }

    const { rows } = await this._pool.query(`
      WITH oids AS (
        SELECT
          'public'::regnamespace AS pub_nsp,
          to_regclass('public.sync_outbox') AS outbox_oid,
          to_regclass('public.head_office_sync_progress') AS progress_oid,
          to_regclass('public.sync_aggregate_sequences') AS agg_seq_oid,
          to_regclass('public.sync_outbox_sequence_backfill_state') AS backfill_state_oid
      )
      SELECT
        (o.outbox_oid IS NOT NULL) AS has_sync_outbox,
        (o.progress_oid IS NOT NULL) AS has_sync_progress,
        (o.outbox_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = o.outbox_oid AND a.attname = 'aggregate_sequence' AND a.attnum > 0 AND NOT a.attisdropped
        )) AS has_outbox_agg_seq,
        (o.outbox_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = o.outbox_oid AND a.attname = 'aggregate_sequence' AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull
        )) AS outbox_agg_seq_not_null,
        (o.outbox_oid IS NOT NULL AND EXISTS (
          SELECT 1
          FROM pg_index i
          JOIN pg_class ic ON ic.oid = i.indexrelid
          WHERE i.indrelid = o.outbox_oid
            AND ic.relnamespace = o.pub_nsp
            AND ic.relname = 'uq_sync_outbox_aggregate_sequence'
            AND i.indisvalid
            AND i.indisready
            AND i.indisunique
        )) AS has_valid_agg_seq_unique_index,
        (o.backfill_state_oid IS NOT NULL) AS has_backfill_state_table,
        (o.agg_seq_oid IS NOT NULL) AS has_agg_seq_table,
        EXISTS (
          SELECT 1 FROM pg_proc p
          WHERE p.pronamespace = o.pub_nsp AND p.proname = 'fn_canonical_outbox_aggregate_type'
        ) AS has_canonical_fn,
        EXISTS (
          SELECT 1 FROM pg_proc p
          WHERE p.pronamespace = o.pub_nsp AND p.proname = 'fn_assign_sync_outbox_aggregate_sequence'
        ) AS has_assign_seq_fn,
        (o.outbox_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_trigger t
          WHERE t.tgrelid = o.outbox_oid AND t.tgname = 'trg_sync_outbox_assign_aggregate_sequence' AND NOT t.tgisinternal
        )) AS has_assign_seq_trigger,
        (o.progress_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = o.progress_oid AND a.attname = 'watermarks_reconciled_at' AND a.attnum > 0 AND NOT a.attisdropped
        )) AS has_wm_reconciled_at,
        (o.progress_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = o.progress_oid AND a.attname = 'watermarks_reconciled_branch_id' AND a.attnum > 0 AND NOT a.attisdropped
        )) AS has_wm_branch_id,
        (o.progress_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = o.progress_oid AND a.attname = 'watermarks_reconciled_installation_id' AND a.attnum > 0 AND NOT a.attisdropped
        )) AS has_wm_install_id,
        (o.progress_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = o.progress_oid AND a.attname = 'sync_protocol_version' AND a.attnum > 0 AND NOT a.attisdropped
        )) AS has_sync_protocol_version,
        (o.progress_oid IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = o.progress_oid AND a.attname = 'required_protocol_version' AND a.attnum > 0 AND NOT a.attisdropped
        )) AS has_required_protocol_version,
        EXISTS (
          SELECT 1 FROM pg_proc p
          WHERE p.pronamespace = o.pub_nsp AND p.proname = 'fn_reconcile_sync_watermarks'
        ) AS has_reconcile_fn
      FROM oids o
    `);

    const r = rows && rows[0];
    if (!r || !r.has_sync_outbox) {
      return {
        schemaState: 'unknown',
        hasAggregateSequence: false,
        objects: r || null
      };
    }

    let backfillStatus = null;
    let backfillComplete = true;
    if (r.has_backfill_state_table) {
      const bfRes = await this._pool.query(
        'SELECT status FROM public.sync_outbox_sequence_backfill_state WHERE id = 1'
      );
      backfillStatus = bfRes.rows && bfRes.rows[0] ? String(bfRes.rows[0].status) : null;
      backfillComplete = backfillStatus === 'complete';
    }
    r.backfill_status = backfillStatus;

    const m054PresenceObjects = [
      Boolean(r.has_outbox_agg_seq),
      Boolean(r.has_agg_seq_table),
      Boolean(r.has_canonical_fn),
      Boolean(r.has_assign_seq_fn),
      Boolean(r.has_assign_seq_trigger),
      Boolean(r.has_backfill_state_table)
    ];
    const m054CompleteObjects = [
      Boolean(r.has_outbox_agg_seq),
      Boolean(r.outbox_agg_seq_not_null),
      Boolean(r.has_valid_agg_seq_unique_index),
      Boolean(r.has_agg_seq_table),
      Boolean(r.has_canonical_fn),
      Boolean(r.has_assign_seq_fn),
      Boolean(r.has_assign_seq_trigger),
      backfillComplete
    ];
    const m055SpecificObjects = [
      Boolean(r.has_wm_reconciled_at),
      Boolean(r.has_wm_branch_id),
      Boolean(r.has_wm_install_id),
      Boolean(r.has_sync_protocol_version),
      Boolean(r.has_required_protocol_version),
      Boolean(r.has_reconcile_fn)
    ];

    const any054 = m054PresenceObjects.some(Boolean);
    const all054 = m054CompleteObjects.every(Boolean);
    const any055 = m055SpecificObjects.some(Boolean);
    const all055 = Boolean(r.has_sync_progress) && m055SpecificObjects.every(Boolean);

    if (!any054 && !any055) {
      return {
        schemaState: 'pre_054',
        hasAggregateSequence: false,
        objects: r
      };
    }

    if (all054 && all055) {
      return {
        schemaState: 'post_055',
        hasAggregateSequence: true,
        objects: r
      };
    }

    return {
      schemaState: 'post_054_incomplete',
      hasAggregateSequence: Boolean(r.has_outbox_agg_seq),
      objects: r
    };
  }

  /**
   * Read authoritative schema classification and durable watermark reconciliation status
   * from PostgreSQL. Returns `reconciled: true` ONLY on a complete `post_055` schema when
   * `watermarks_reconciled_at` is durably persisted AND non-null `watermarks_reconciled_branch_id`
   * and `watermarks_reconciled_installation_id` match the active credentials exactly.
   *
   * Unknown schemas, partial migrations (`post_054_incomplete`), and transient DB errors
   * fail closed — NEVER misclassified as `pre_054`.
   */
  async _getWatermarkReconciliationState(creds = null) {
    let schemaInfo;
    try {
      schemaInfo = await this._inspectSyncSchema();
    } catch (err) {
      return {
        schemaState: 'error',
        schemaSupported: false,
        hasAggregateSequence: false,
        reconciled: false,
        watermarksReconciledAt: null,
        protocolVersion: this._activeProtocolVersion || 1,
        requiredProtocolVersion: this._requiredProtocolVersion,
        syncState: 'error',
        error: redactSensitiveError(String(err?.message || 'Failed to inspect local sync schema'))
      };
    }

    if (schemaInfo.schemaState === 'pre_054') {
      this._watermarksReconciledAt = null;
      this._watermarksReconciledBranchId = null;
      this._watermarksReconciledInstallationId = null;
      this._activeProtocolVersion = 1;
      return {
        schemaState: 'pre_054',
        schemaSupported: false,
        hasAggregateSequence: false,
        reconciled: false,
        watermarksReconciledAt: null,
        protocolVersion: 1,
        requiredProtocolVersion: this._requiredProtocolVersion,
        syncState: 'idle'
      };
    }

    if (schemaInfo.schemaState !== 'post_055') {
      return {
        schemaState: schemaInfo.schemaState,
        schemaSupported: false,
        hasAggregateSequence: Boolean(schemaInfo.hasAggregateSequence),
        reconciled: false,
        watermarksReconciledAt: null,
        protocolVersion: this._activeProtocolVersion || 1,
        requiredProtocolVersion: this._requiredProtocolVersion,
        syncState: 'error',
        error: schemaInfo.schemaState === 'post_054_incomplete'
          ? 'Local database has incomplete or inconsistent Migration 054/055 objects; operational cloud sync is paused until migrations complete.'
          : 'Local database sync schema is unknown or incomplete; operational cloud sync is paused.'
      };
    }

    try {
      const { rows } = await this._pool.query(
        `SELECT watermarks_reconciled_at,
                watermarks_reconciled_branch_id,
                watermarks_reconciled_installation_id,
                sync_protocol_version,
                required_protocol_version,
                sync_state
         FROM head_office_sync_progress
         WHERE id = 1`
      );
      const row = rows && rows[0] ? rows[0] : null;
      const hasMarker = Boolean(row && row.watermarks_reconciled_at);
      const rowBranchId = row && row.watermarks_reconciled_branch_id
        ? String(row.watermarks_reconciled_branch_id).trim()
        : '';
      const rowInstallId = row && row.watermarks_reconciled_installation_id
        ? String(row.watermarks_reconciled_installation_id).trim()
        : '';
      const credBranchId = creds && creds.branchId ? String(creds.branchId).trim() : '';
      const credInstallId = creds && creds.installationId ? String(creds.installationId).trim() : '';

      const branchMatches = Boolean(
        rowBranchId && credBranchId && rowBranchId.toLowerCase() === credBranchId.toLowerCase()
      );
      const installMatches = Boolean(
        rowInstallId && credInstallId && rowInstallId.toLowerCase() === credInstallId.toLowerCase()
      );
      const reconciled = Boolean(hasMarker && branchMatches && installMatches);
      const reconciledAtIso = reconciled ? new Date(row.watermarks_reconciled_at).toISOString() : null;

      this._watermarksReconciledAt = reconciledAtIso;
      this._watermarksReconciledBranchId = reconciled ? rowBranchId : null;
      this._watermarksReconciledInstallationId = reconciled ? rowInstallId : null;
      this._activeProtocolVersion = reconciled ? 2 : 1;

      const persistedRequired = row?.required_protocol_version != null
        ? Number(row.required_protocol_version)
        : null;
      if (row?.sync_state === 'upgrade_required' && persistedRequired && persistedRequired > this._activeProtocolVersion) {
        this._protocolUpgradeRequired = true;
        this._requiredProtocolVersion = persistedRequired;
      }

      return {
        schemaState: 'post_055',
        schemaSupported: true,
        hasAggregateSequence: true,
        reconciled,
        watermarksReconciledAt: reconciledAtIso,
        protocolVersion: reconciled ? 2 : 1,
        requiredProtocolVersion: persistedRequired,
        syncState: row?.sync_state || 'idle'
      };
    } catch (err) {
      return {
        schemaState: 'error',
        schemaSupported: false,
        hasAggregateSequence: true,
        reconciled: false,
        watermarksReconciledAt: null,
        protocolVersion: this._activeProtocolVersion || 1,
        requiredProtocolVersion: this._requiredProtocolVersion,
        syncState: 'error',
        error: redactSensitiveError(String(err?.message || 'Failed to read watermark reconciliation state'))
      };
    }
  }

  _resolveWatermarksEndpoint(creds) {
    if (!creds || typeof creds !== 'object') {
      throw new Error('Installation credentials are required to resolve branch-sync-watermarks endpoint');
    }
    if (typeof creds.watermarksEndpoint === 'string' && creds.watermarksEndpoint.trim()) {
      return trimTrailingSlashes(creds.watermarksEndpoint.trim());
    }
    const rawEndpoint = typeof creds.endpoint === 'string' ? trimTrailingSlashes(creds.endpoint.trim()) : '';
    if (rawEndpoint) {
      if (rawEndpoint.endsWith('/branch-sync-ingest')) {
        return rawEndpoint.replace(/\/branch-sync-ingest$/, '/branch-sync-watermarks');
      }
      if (rawEndpoint.endsWith('/branch-sync-watermarks')) {
        return rawEndpoint;
      }
      if (rawEndpoint.endsWith('/functions/v1')) {
        return `${rawEndpoint}/branch-sync-watermarks`;
      }
      try {
        const parsed = new URL(rawEndpoint);
        return `${parsed.origin}/functions/v1/branch-sync-watermarks`;
      } catch (_) {
        return `${rawEndpoint}/branch-sync-watermarks`;
      }
    }
    const rawPortal = typeof creds.portalUrl === 'string' ? trimTrailingSlashes(creds.portalUrl.trim()) : '';
    if (rawPortal) {
      if (rawPortal.endsWith('/functions/v1')) {
        return `${rawPortal}/branch-sync-watermarks`;
      }
      return `${rawPortal}/functions/v1/branch-sync-watermarks`;
    }
    throw new Error('Head Office endpoint is not configured for watermark reconciliation');
  }

  /**
   * Internal HTTPS GET dispatcher for `branch-sync-watermarks` hardened with
   * SSRF, DNS-rebinding, TLS 1.2+, and redirect protections. Never connects directly to Supabase.
   */
  _fetchWatermarksFromEndpoint(creds, requestOptions = {}) {
    const watermarksUrl = this._resolveWatermarksEndpoint(creds);
    return requestJsonWithSecurity(watermarksUrl, {
      method: 'GET',
      headers: {
        'x-branch-key': creds.apiKey
      },
      timeoutMs: requestOptions.timeoutMs || 15000,
      lookup: requestOptions.lookup,
      ca: requestOptions.ca,
      allowTestLoopback: requestOptions.allowTestLoopback,
      allowDiscoveredSupabaseHost: Boolean(creds.discoveredViaPortal || requestOptions.allowDiscoveredSupabaseHost),
      forceProduction: requestOptions.forceProduction
    });
  }

  /**
   * Atomically reconcile local `sync_aggregate_sequences`, resequence any outstanding
   * `sync_outbox` rows at or below authoritative cloud watermarks, and durably mark
   * `head_office_sync_progress.watermarks_reconciled_at` in a single ACID transaction.
   */
  async _applyWatermarksAtomically(normalizedEntries, creds, { markReconciled = true, protocolVersion = 2 } = {}) {
    this._ensurePool();
    if (!this._pool || typeof this._pool.connect !== 'function') {
      throw new Error('Database pool not configured on publisher');
    }

    const client = await this._pool.connect();
    try {
      await client.query('BEGIN');
      const branchUuid = creds?.branchId && UUID_REGEX.test(String(creds.branchId)) ? String(creds.branchId) : null;
      const installUuid = creds?.installationId && UUID_REGEX.test(String(creds.installationId)) ? String(creds.installationId) : null;
      const { rows } = await client.query(
        `SELECT public.fn_reconcile_sync_watermarks($1::jsonb, $2::uuid, $3::uuid, $4::boolean, $5::int) AS result`,
        [JSON.stringify(normalizedEntries), branchUuid, installUuid, Boolean(markReconciled), Number(protocolVersion) === 2 ? 2 : 1]
      );
      await client.query('COMMIT');
      return (rows && rows[0] && rows[0].result) || {};
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Fetch authoritative cloud watermarks via `GET branch-sync-watermarks` using DPAPI credentials
   * and `requestJsonWithSecurity()`, then atomically reconcile local sequences and outbox rows.
   */
  async reconcileWatermarks(credsOverride = null, options = {}) {
    if (this._isShuttingDown) {
      return { ok: false, status: 'shutting_down', protocolVersion: this._activeProtocolVersion };
    }
    if (this._isRevoked) {
      return { ok: false, status: this._isSuspended ? 'suspended' : 'revoked', error: this._lastError, protocolVersion: this._activeProtocolVersion };
    }

    let creds = credsOverride;
    if (!creds) {
      if (!this.isConfigured()) {
        return { ok: false, status: 'unconfigured', protocolVersion: 1 };
      }
      try {
        creds = branchVault.getCredentials();
      } catch (vaultErr) {
        this._setLastError(vaultErr.message);
        return { ok: false, status: 'error', error: this._lastError, protocolVersion: 1 };
      }
    }

    const previousProtocolVersion = this._activeProtocolVersion || 1;
    const extraWatermarks = Array.isArray(options.extraWatermarks) ? options.extraWatermarks : [];
    const requestOptions = (options && options.requestOptions) || {};

    if (this._inFlightWatermarkReconcile && !options.force && extraWatermarks.length === 0) {
      return this._inFlightWatermarkReconcile;
    }

    const runPromise = (async () => {
      let response;
      try {
        response = await this._fetchWatermarksFromEndpoint(creds, requestOptions);
      } catch (netErr) {
        const prevOnline = this._isOnline;
        const isTimeout = isTimeoutError(netErr);
        const errorMsg = redactSensitiveError(String(netErr?.message || (isTimeout ? 'Watermark bootstrap timed out' : 'Network unreachable during watermark bootstrap')));
        this._consecutiveErrors++;
        this._lastFailureKind = 'network';
        this._setLastError(errorMsg);
        this._lastErrorAt = new Date().toISOString();
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        this._isOnline = false;
        if (prevOnline) {
          this.emit('connectivityChange', false);
        }
        return {
          ok: false,
          status: 'network_error',
          classification: 'transient_network_error',
          isTimeout,
          retryable: true,
          error: this._lastError,
          backoffDelayMs: this._backoffDelayMs,
          nextRetryAttemptAt: this._nextRetryAttemptAt,
          protocolVersion: previousProtocolVersion
        };
      }

      const statusCode = Number(response && response.statusCode);
      const body = response && response.body && typeof response.body === 'object' ? response.body : {};

      if (body.server_time) {
        this._lastServerTime = body.server_time;
        this._updateClockSkew(body.server_time);
      }

      if (statusCode === 200 && body.success !== false && body.watermarks && typeof body.watermarks === 'object' && !Array.isArray(body.watermarks)) {
        const remoteBranchId = body.branch_id ? String(body.branch_id).trim() : null;
        const remoteInstallId = body.installation_id ? String(body.installation_id).trim() : null;
        if (remoteBranchId && creds.branchId && remoteBranchId.toLowerCase() !== String(creds.branchId).toLowerCase()) {
          const mismatchMsg = 'Head Office watermarks response returned a different branch identity than stored in local DPAPI vault.';
          this._isOnline = false;
          this._isAuthError = true;
          this._lastFailureKind = 'auth';
          this._setLastError(mismatchMsg);
          this._lastErrorAt = new Date().toISOString();
          await this._persistSyncState('error');
          return {
            ok: false,
            status: 'auth_error',
            classification: 'auth_error',
            retryable: false,
            httpStatus: 403,
            branchMismatch: true,
            error: this._lastError,
            protocolVersion: previousProtocolVersion
          };
        }
        if (remoteInstallId && creds.installationId && remoteInstallId.toLowerCase() !== String(creds.installationId).toLowerCase()) {
          const mismatchMsg = 'Head Office watermarks response returned a different installation identity than stored in local DPAPI vault.';
          this._isOnline = false;
          this._isAuthError = true;
          this._lastFailureKind = 'auth';
          this._setLastError(mismatchMsg);
          this._lastErrorAt = new Date().toISOString();
          await this._persistSyncState('error');
          return {
            ok: false,
            status: 'auth_error',
            classification: 'auth_error',
            retryable: false,
            httpStatus: 403,
            installationMismatch: true,
            error: this._lastError,
            protocolVersion: previousProtocolVersion
          };
        }

        const normalizedEntries = normalizeWatermarkPayload(body.watermarks, extraWatermarks);
        let dbResult;
        try {
          dbResult = await this._applyWatermarksAtomically(normalizedEntries, creds, {
            markReconciled: true,
            protocolVersion: 2
          });
        } catch (dbErr) {
          const safeDbErr = redactSensitiveError(String(dbErr?.message || 'Failed to apply reconciled watermarks atomically'));
          this._setLastError(safeDbErr);
          this._lastErrorAt = new Date().toISOString();
          this._consecutiveErrors++;
          const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
          this._backoffDelayMs = backoffMs;
          this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
          return {
            ok: false,
            status: 'error',
            classification: 'watermark_db_error',
            retryable: true,
            error: this._lastError,
            backoffDelayMs: this._backoffDelayMs,
            nextRetryAttemptAt: this._nextRetryAttemptAt,
            protocolVersion: previousProtocolVersion
          };
        }

        const reconciledAtIso = dbResult?.watermarks_reconciled_at
          ? new Date(dbResult.watermarks_reconciled_at).toISOString()
          : new Date().toISOString();
        this._watermarksReconciledAt = reconciledAtIso;
        this._watermarksReconciledBranchId = creds.branchId || null;
        this._watermarksReconciledInstallationId = creds.installationId || null;
        this._activeProtocolVersion = 2;
        this._isAuthError = false;
        const higherUpgradeStillRequired = Boolean(
          this._protocolUpgradeRequired &&
          Number(this._requiredProtocolVersion) > 2
        );
        if (!higherUpgradeStillRequired) {
          this._protocolUpgradeRequired = false;
          this._requiredProtocolVersion = null;
          this._isOnline = true;
          this._consecutiveErrors = 0;
          this._backoffDelayMs = 0;
          this._nextRetryAttemptAt = null;
          this._lastFailureKind = null;
          this._lastError = null;
          this._lastErrorAt = null;
        }

        const summary = {
          ok: true,
          status: 'reconciled',
          protocolVersion: 2,
          cloudSyncProtocolVersion: Number(body.sync_protocol_version || 1),
          watermarksReconciledAt: reconciledAtIso,
          watermarksProcessed: Number(dbResult?.watermarks_processed || normalizedEntries.length),
          countersAdvanced: Number(dbResult?.counters_advanced || 0),
          aggregatesResequenced: Number(dbResult?.aggregates_resequenced || 0),
          eventsResequenced: Number(dbResult?.events_resequenced || 0)
        };
        this.emit('watermarksReconciled', summary);
        return summary;
      }

      // Post-054 installations MUST NOT silently fall back to v1 when branch-sync-watermarks
      // returns HTTP 404/405/501. Fail closed, preserve pending events, schedule retry backoff,
      // and NEVER downgrade an already-reconciled v2 installation back to v1.
      if (statusCode === 404 || statusCode === 405 || statusCode === 501) {
        const prevOnline = this._isOnline;
        this._consecutiveErrors++;
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        this._lastFailureKind = 'watermarks_endpoint_unavailable';
        const errMsg = redactSensitiveError(
          String(
            body.error ||
            `Head Office Portal does not expose branch-sync-watermarks (HTTP ${statusCode}). ` +
            'Watermark reconciliation is required before publishing operational events; local events remain safely pending.'
          )
        );
        this._setLastError(errMsg);
        this._lastErrorAt = new Date().toISOString();
        this._isOnline = false;
        await this._persistSyncState('error');
        if (prevOnline) {
          this.emit('connectivityChange', false);
        }
        return {
          ok: false,
          status: 'watermarks_endpoint_unavailable',
          classification: 'watermarks_endpoint_unavailable',
          httpStatus: statusCode,
          retryable: true,
          bootstrapFailed: true,
          watermarksReconciled: false,
          error: this._lastError,
          backoffDelayMs: this._backoffDelayMs,
          nextRetryAttemptAt: this._nextRetryAttemptAt,
          protocolVersion: previousProtocolVersion
        };
      }

      const wmLifecycle = classifyHeadOfficeLifecycleResponse(statusCode, body);
      if (wmLifecycle) {
        await this._enterLifecycleHold(wmLifecycle, { style: 'short', persist: true });
        return {
          ok: false,
          status: wmLifecycle.permanent ? 'revoked' : 'suspended',
          lifecycleState: wmLifecycle.state,
          code: wmLifecycle.code,
          httpStatus: 403,
          error: this._lastError,
          protocolVersion: previousProtocolVersion
        };
      }

      if (statusCode === 401 || statusCode === 403) {
        const prevOnline = this._isOnline;
        const authErrMsg = redactSensitiveError(
          String(body.error || (statusCode === 401
            ? 'Invalid or rotated branch installation credentials (HTTP 401).'
            : 'Head Office denied watermark reconciliation request (HTTP 403).'))
        );
        this._isAuthError = true;
        this._isOnline = false;
        this._lastFailureKind = 'auth';
        this._setLastError(authErrMsg);
        this._lastErrorAt = new Date().toISOString();
        this._consecutiveErrors++;
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        await this._persistSyncState('error');
        if (prevOnline) this.emit('connectivityChange', false);
        return {
          ok: false,
          status: 'auth_error',
          classification: 'auth_error',
          retryable: false,
          httpStatus: statusCode,
          error: this._lastError,
          backoffDelayMs: this._backoffDelayMs,
          nextRetryAttemptAt: this._nextRetryAttemptAt,
          protocolVersion: previousProtocolVersion
        };
      }

      // Transient HTTP error (5xx, 429, 408) or malformed 200 payload
      const retryAfterMs = this._parseRetryAfterMs(response && response.headers);
      this._consecutiveErrors++;
      const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors, retryAfterMs);
      this._backoffDelayMs = backoffMs;
      this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
      this._lastFailureKind = 'http_transient';
      const errMsg = redactSensitiveError(
        String(body.error || (statusCode === 200
          ? 'Head Office returned an invalid watermarks payload.'
          : `Head Office watermarks endpoint returned HTTP ${statusCode}`))
      );
      this._setLastError(errMsg);
      this._lastErrorAt = new Date().toISOString();
      await this._persistSyncState('error');
      return {
        ok: false,
        status: 'error',
        classification: 'transient_http_error',
        retryable: true,
        httpStatus: statusCode,
        retryAfterMs,
        error: this._lastError,
        backoffDelayMs: this._backoffDelayMs,
        nextRetryAttemptAt: this._nextRetryAttemptAt,
        protocolVersion: previousProtocolVersion
      };
    })();

    this._inFlightWatermarkReconcile = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._inFlightWatermarkReconcile === runPromise) {
        this._inFlightWatermarkReconcile = null;
      }
    }
  }

  async _resolveBranchTimezone() {
    if (this._cachedTimezone) return this._cachedTimezone;
    this._ensurePool();
    if (this._pool) {
      try {
        const { rows } = await this._pool.query('SELECT timezone FROM system_settings LIMIT 1');
        const tz = rows[0]?.timezone && String(rows[0].timezone).trim();
        if (tz) {
          this._cachedTimezone = tz;
          return tz;
        }
      } catch (_) {}
    }
    return 'Asia/Karachi';
  }

  _computeBackoffDelayMs(attempts, minFloorMs = 0) {
    const exp = Math.min(Math.max(1, Number(attempts) || 1), 8);
    const baseMs = Math.min(MAX_BACKOFF_MS, Math.pow(2, exp) * 1000);
    const jittered = Math.floor(baseMs * (1.0 + Math.random() * 0.25));
    const localBackoffMs = Math.min(MAX_BACKOFF_MS, jittered);
    const parsedFloor = (minFloorMs !== undefined && minFloorMs !== null && minFloorMs !== '')
      ? Number(minFloorMs)
      : 0;
    let safeFloor = 0;
    if (Number.isFinite(parsedFloor) && parsedFloor > 0) {
      const ceilFloor = Math.ceil(parsedFloor);
      const targetMs = Date.now() + ceilFloor;
      if (Number.isSafeInteger(ceilFloor) && Number.isFinite(targetMs) && targetMs <= MAX_VALID_RETRY_AT_MS) {
        safeFloor = ceilFloor;
      }
    }
    return Math.max(safeFloor, localBackoffMs);
  }

  _parseHttpDateMs(value, nowMs) {
    let year;
    let monthIdx;
    let day;
    let hour;
    let minute;
    let second;

    let match = IMF_FIXDATE_REGEX.exec(value);
    if (match) {
      day = Number(match[1]);
      monthIdx = HTTP_DATE_MONTHS[match[2].toLowerCase()];
      year = Number(match[3]);
      hour = Number(match[4]);
      minute = Number(match[5]);
      second = Number(match[6]);
    } else if ((match = RFC850_DATE_REGEX.exec(value))) {
      day = Number(match[1]);
      monthIdx = HTTP_DATE_MONTHS[match[2].toLowerCase()];
      const twoDigitYear = Number(match[3]);
      const currentYear = new Date(nowMs).getUTCFullYear();
      const century = Math.floor(currentYear / 100) * 100;
      year = century + twoDigitYear;
      if (year > currentYear + 50) {
        year -= 100;
      } else if (year < currentYear - 50) {
        year += 100;
      }
      hour = Number(match[4]);
      minute = Number(match[5]);
      second = Number(match[6]);
    } else if ((match = ASCTIME_DATE_REGEX.exec(value))) {
      monthIdx = HTTP_DATE_MONTHS[match[1].toLowerCase()];
      day = Number(match[2]);
      hour = Number(match[3]);
      minute = Number(match[4]);
      second = Number(match[5]);
      year = Number(match[6]);
    } else {
      return null;
    }

    if (
      monthIdx === undefined ||
      !Number.isInteger(year) || year < 1970 || year > 9999 ||
      !Number.isInteger(day) || day < 1 || day > 31 ||
      !Number.isInteger(hour) || hour < 0 || hour > 23 ||
      !Number.isInteger(minute) || minute < 0 || minute > 59 ||
      !Number.isInteger(second) || second < 0 || second > 59
    ) {
      return null;
    }

    const parsedMs = Date.UTC(year, monthIdx, day, hour, minute, second);
    if (!Number.isFinite(parsedMs) || parsedMs > MAX_VALID_RETRY_AT_MS) {
      return null;
    }

    const check = new Date(parsedMs);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== monthIdx ||
      check.getUTCDate() !== day ||
      check.getUTCHours() !== hour ||
      check.getUTCMinutes() !== minute ||
      check.getUTCSeconds() !== second
    ) {
      return null;
    }

    return parsedMs;
  }

  _parseRetryAfterMs(headers) {
    if (!headers || typeof headers !== 'object') return 0;
    let raw;
    try {
      if (typeof headers.get === 'function') {
        raw = headers.get('retry-after');
      } else if (Object.prototype.hasOwnProperty.call(headers, 'retry-after')) {
        raw = headers['retry-after'];
      } else if (Object.prototype.hasOwnProperty.call(headers, 'Retry-After')) {
        raw = headers['Retry-After'];
      } else {
        const key = Object.keys(headers).find((k) => k.toLowerCase() === 'retry-after');
        raw = key ? headers[key] : undefined;
      }
    } catch (_) {
      return 0;
    }
    if (Array.isArray(raw)) {
      raw = raw[0];
    }
    if (raw === undefined || raw === null) return 0;
    if (typeof raw !== 'string' && typeof raw !== 'number') return 0;
    if (typeof raw === 'number' && (!Number.isFinite(raw) || raw <= 0 || !Number.isInteger(raw))) {
      return 0;
    }
    const trimmed = String(raw).trim();
    if (!trimmed) return 0;

    const nowMs = Date.now();
    if (/^\d+$/.test(trimmed)) {
      const asSeconds = Number(trimmed);
      if (!Number.isSafeInteger(asSeconds) || asSeconds <= 0) {
        return 0;
      }
      const delayMs = asSeconds * 1000;
      const targetMs = nowMs + delayMs;
      if (!Number.isSafeInteger(delayMs) || !Number.isFinite(targetMs) || targetMs > MAX_VALID_RETRY_AT_MS) {
        return 0;
      }
      return delayMs;
    }

    const parsedDateMs = this._parseHttpDateMs(trimmed, nowMs);
    if (parsedDateMs !== null && parsedDateMs > nowMs) {
      return parsedDateMs - nowMs;
    }
    return 0;
  }

  _recordProlongedRetryObservation(info = {}) {
    const attempts = Math.max(PROLONGED_RETRY_WARNING_THRESHOLD, Number(info.attempts || 0));
    const nowIso = new Date().toISOString();
    const firstObserved = !this._prolongedRetryWarning;
    this._prolongedRetryWarning = true;
    if (!this._prolongedRetrySince) {
      this._prolongedRetrySince = nowIso;
    }
    if (attempts > this._maxObservedAttempts) {
      this._maxObservedAttempts = attempts;
    }

    if (info.suppressEmit) return;

    const payload = {
      threshold: PROLONGED_RETRY_WARNING_THRESHOLD,
      attempts,
      consecutiveErrors: this._consecutiveErrors,
      outboxId: info.outboxId || null,
      operationId: info.operationId || null,
      affectedOutboxIds: Array.isArray(info.affectedOutboxIds) ? info.affectedOutboxIds : (info.outboxId ? [info.outboxId] : []),
      failureKind: info.failureKind || this._lastFailureKind || 'transient',
      httpStatus: info.httpStatus || null,
      backoffDelayMs: this._backoffDelayMs || 0,
      nextRetryAt: info.nextRetryAt || this._nextRetryAttemptAt || null,
      prolongedRetrySince: this._prolongedRetrySince,
      lastError: info.error ? redactSensitiveError(String(info.error)) : this._lastError
    };

    const shouldLog =
      firstObserved ||
      attempts === PROLONGED_RETRY_WARNING_THRESHOLD ||
      (attempts >= this._lastProlongedWarnAttempts + PROLONGED_RETRY_WARNING_THRESHOLD);
    if (shouldLog) {
      this._lastProlongedWarnAttempts = attempts;
      console.warn(
        `⚠️ HeadOfficePublisher: Prolonged transient retry condition ` +
        `(attempts=${attempts}, consecutiveErrors=${this._consecutiveErrors}, failureKind=${payload.failureKind}, ` +
        `httpStatus=${payload.httpStatus || 'n/a'}, nextRetryAt=${payload.nextRetryAt || 'scheduled'}). ` +
        `Events remain pending in outbox (zero events discarded or permanently blocked).`
      );
    }

    this.emit('prolongedRetry', payload);
  }

  async _getPersistedBackoffSummary(specificOutboxIds = null) {
    this._ensurePool();
    if (!this._pool) return null;
    try {
      const hasSpecific = Array.isArray(specificOutboxIds) && specificOutboxIds.length > 0;
      const sql = hasSpecific
        ? `SELECT COUNT(*)::int AS backed_off_count,
                  MIN(d.next_retry_at) AS earliest_next_retry_at,
                  CEIL(EXTRACT(EPOCH FROM (MIN(d.next_retry_at) - NOW())) * 1000)::bigint AS retry_after_ms
           FROM sync_outbox o
           INNER JOIN head_office_sync_delivery d ON d.outbox_id = o.id
           WHERE o.id = ANY($1::bigint[])
             AND d.status = 'pending'
             AND d.next_retry_at IS NOT NULL
             AND d.next_retry_at > NOW()`
        : `SELECT COUNT(*)::int AS backed_off_count,
                  MIN(d.next_retry_at) AS earliest_next_retry_at,
                  CEIL(EXTRACT(EPOCH FROM (MIN(d.next_retry_at) - NOW())) * 1000)::bigint AS retry_after_ms
           FROM sync_outbox o
           INNER JOIN head_office_sync_delivery d ON d.outbox_id = o.id
           WHERE d.status = 'pending'
             AND d.next_retry_at IS NOT NULL
             AND d.next_retry_at > NOW()`;
      const { rows } = await this._pool.query(sql, hasSpecific ? [specificOutboxIds] : []);
      const row = rows && rows[0];
      const count = Number(row?.backed_off_count || 0);
      if (count <= 0 || !row?.earliest_next_retry_at) return null;
      return {
        pendingBackedOffCount: count,
        nextRetryAttemptAt: new Date(row.earliest_next_retry_at).toISOString(),
        retryAfterMs: Math.max(0, Number(row.retry_after_ms || 0))
      };
    } catch (_) {
      return null;
    }
  }

  async _getEarliestRetryDelayMs() {
    const now = Date.now();
    if (this._nextRetryAttemptAt) {
      const retryAtMs = Date.parse(this._nextRetryAttemptAt);
      if (Number.isFinite(retryAtMs) && retryAtMs > now) {
        return Math.max(50, Math.ceil(retryAtMs - now));
      }
    }

    this._ensurePool();
    if (!this._pool) {
      return this._intervalMs;
    }

    try {
      const schemaInfo = await this._inspectSyncSchema();
      const earlierOrderPredicate = schemaInfo.hasAggregateSequence
        ? '(earlier.aggregate_sequence, earlier.id) < (o.aggregate_sequence, o.id)'
        : 'earlier.id < o.id';
      const { rows } = await this._pool.query(`
        SELECT
          EXISTS (
            SELECT 1
            FROM sync_outbox o
            LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
            WHERE (d.status IS NULL OR (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= NOW())))
              AND (d.status IS NULL OR d.status NOT IN ('blocked', 'failed', 'delivered'))
              AND NOT EXISTS (
                SELECT 1
                FROM sync_outbox earlier
                LEFT JOIN head_office_sync_delivery ed ON ed.outbox_id = earlier.id
                WHERE ${earlierOrderPredicate}
                  AND ${canonicalEntitySqlExpr('earlier')} = ${canonicalEntitySqlExpr('o')}
                  AND earlier.entity_id IS NOT DISTINCT FROM o.entity_id
                  AND COALESCE(ed.status, 'pending') != 'delivered'
                  AND (
                    ed.status IN ('blocked', 'failed')
                    OR (ed.next_retry_at IS NOT NULL AND ed.next_retry_at > NOW())
                  )
              )
          ) AS has_immediately_eligible,
          (
            SELECT CEIL(EXTRACT(EPOCH FROM (MIN(d.next_retry_at) - NOW())) * 1000)::bigint
            FROM head_office_sync_delivery d
            WHERE d.status = 'pending' AND d.next_retry_at > NOW()
          ) AS earliest_retry_ms
      `);
      const row = rows[0];
      if (!row || row.has_immediately_eligible) {
        return this._intervalMs;
      }
      const earliestMs = Number(row.earliest_retry_ms);
      if (Number.isFinite(earliestMs) && earliestMs > 0) {
        return Math.max(50, Math.ceil(earliestMs));
      }
    } catch (_) { }

    return this._intervalMs;
  }

  _clearSyncTimer() {
    if (this._syncTimer) {
      clearTimeout(this._syncTimer);
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
  }

  _scheduleNextSync(runEpoch, explicitDelayMs = null) {
    if (
      runEpoch !== this._lifecycleEpoch ||
      this._isStopping ||
      this._isShuttingDown ||
      this._isRevoked ||
      this._isExecutionBlocked()
    ) {
      return null;
    }

    this._clearSyncTimer();

    let delayMs = explicitDelayMs !== null && Number.isFinite(Number(explicitDelayMs))
      ? Math.max(0, Number(explicitDelayMs))
      : Math.max(50, Number(this._intervalMs) || DEFAULT_INTERVAL_MS);

    if (explicitDelayMs === null && this._nextRetryAttemptAt) {
      const retryAtMs = Date.parse(this._nextRetryAttemptAt);
      if (Number.isFinite(retryAtMs) && retryAtMs > Date.now()) {
        delayMs = Math.max(50, Math.ceil(retryAtMs - Date.now()));
      }
    }

    const timerDelayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, Math.ceil(delayMs)));

    this._syncTimer = setTimeout(async () => {
      if (
        runEpoch !== this._lifecycleEpoch ||
        this._isStopping ||
        this._isShuttingDown ||
        this._isExecutionBlocked()
      ) {
        return;
      }

      try {
        const canAttemptProtocolRecoverySync = Boolean(
          this._protocolUpgradeRequired &&
          Number(this._requiredProtocolVersion || 2) <= 2
        );
        if ((this._isOnline || canAttemptProtocolRecoverySync) && !this._isSyncing && !this._isRevoked) {
          await this.syncOnce().catch((err) => {
            this._setLastError(err.message);
          });
        }
      } finally {
        if (
          runEpoch === this._lifecycleEpoch &&
          !this._isStopping &&
          !this._isShuttingDown &&
          !this._isRevoked &&
          !this._isExecutionBlocked() &&
          this._probeTimer !== null
        ) {
          const nextDelay = await this._getEarliestRetryDelayMs();
          if (
            runEpoch === this._lifecycleEpoch &&
            !this._isStopping &&
            !this._isShuttingDown &&
            !this._isRevoked &&
            !this._isExecutionBlocked() &&
            this._probeTimer !== null
          ) {
            this._scheduleNextSync(runEpoch, nextDelay);
          }
        }
      }
    }, timerDelayMs);

    return this._syncTimer;
  }

  _setLastError(msg) {
    this._lastError = msg ? redactSensitiveError(String(msg)) : null;
  }

  isConfigured() {
    return branchVault.hasCredentials();
  }

  /**
   * Start periodic synchronization and connectivity probe
   */
  start(intervalMs = DEFAULT_INTERVAL_MS, options = {}) {
    if (this._isExecutionBlocked()) {
      return;
    }
    if (this._isShuttingDown) {
      return;
    }
    if (this._syncTimer && this._probeTimer) return;

    this._intervalMs = intervalMs;
    this._isStopping = false;
    const runEpoch = this._lifecycleEpoch;

    console.log(`📡 HeadOfficePublisher: Starting background cloud synchronization loop (${this._intervalMs}ms)`);

    // Initial probe and flush (skipped when triggered by coalescing requestImmediateSync)
    if (!options || !options.skipInitialSync) {
      this.checkConnectivity().then((online) => {
        if (
          runEpoch !== this._lifecycleEpoch ||
          this._isStopping ||
          this._isShuttingDown ||
          this._isExecutionBlocked()
        ) {
          return;
        }
        const canAttemptProtocolRecoverySync = Boolean(
          this._protocolUpgradeRequired &&
          Number(this._requiredProtocolVersion || 2) <= 2
        );
        if ((online || canAttemptProtocolRecoverySync) && !this._isRevoked && !this._isSyncing) {
          this.syncOnce().then((res) => {
            if (
              runEpoch === this._lifecycleEpoch &&
              !this._isStopping &&
              !this._isShuttingDown &&
              this._probeTimer !== null &&
              (this._nextRetryAttemptAt || (res && res.status === 'backoff_active' && Number.isFinite(res.retryAfterMs)))
            ) {
              const delayOverride = this._nextRetryAttemptAt
                ? null
                : Math.max(50, Math.ceil(res.retryAfterMs));
              this._scheduleNextSync(runEpoch, delayOverride);
            }
          }).catch((err) => {
            this._setLastError(err.message);
          });

          // Controlled, idempotent historical department reconciliation on startup (non-blocking)
          this.reconcileHistoricalDepartments().then((rec) => {
            if (
              rec &&
              (rec.requeued > 0 || rec.enqueued > 0) &&
              runEpoch === this._lifecycleEpoch &&
              !this._isStopping &&
              !this._isShuttingDown &&
              !this._isRevoked &&
              !this._isExecutionBlocked()
            ) {
              this.requestImmediateSync();
            }
          }).catch(() => {});
        }
      }).catch((err) => {
        this._setLastError(err.message);
      });
    }

    // Periodic authenticated heartbeat (independent of the event sync loop)
    if (this._probeTimer) clearTimeout(this._probeTimer);
    this._scheduleNextProbe(runEpoch, DEFAULT_PROBE_INTERVAL_MS);

    // Periodic sync loop honoring retry backoff windows
    this._scheduleNextSync(runEpoch);
  }

  /**
   * Schedule the next heartbeat. Fixed-rate (every DEFAULT_PROBE_INTERVAL_MS) but
   * strictly non-overlapping: the following heartbeat is armed only after the
   * current one settles. `_probeTimer` keeps the last handle while a heartbeat is
   * in flight so the loop still counts as running and start() stays idempotent.
   */
  _scheduleNextProbe(runEpoch, delayMs = DEFAULT_PROBE_INTERVAL_MS) {
    const isCurrentRun = () => (
      runEpoch === this._lifecycleEpoch &&
      !this._isStopping &&
      !this._isShuttingDown &&
      this._probeTimer !== null
    );

    const handle = setTimeout(async () => {
      if (!isCurrentRun() || this._probeTimer !== handle) {
        return;
      }

      const startedAt = Date.now();
      try {
        if (this._isExecutionBlocked()) {
          return;
        }

        const wasOnline = this._isOnline;
        const isNowOnline = await this.checkConnectivity().catch(() => false);
        // The fail-closed execution-block check (vault / migration anchor / pause
        // intent / policy) already ran for this heartbeat above, and the outbox
        // drain below re-validates it itself (`_scheduleNextSync()` and
        // `syncOnce()`). Repeating the synchronous security inspection here would
        // block the branch event loop a second time on every 5 s heartbeat.
        if (!isCurrentRun()) {
          return;
        }

        if (!wasOnline && isNowOnline && !this._isRevoked) {
          console.log('🔄 HeadOfficePublisher: Connectivity restored. Draining pending outbox...');
          if (this._lastFailureKind === 'network') {
            this._consecutiveErrors = 0;
            this._backoffDelayMs = 0;
            this._nextRetryAttemptAt = null;
            this._lastFailureKind = null;
          }
          this._scheduleNextSync(runEpoch, 0);
        }
      } finally {
        if (isCurrentRun() && this._probeTimer === handle) {
          const elapsed = Math.max(0, Date.now() - startedAt);
          this._scheduleNextProbe(
            runEpoch,
            Math.max(MIN_PROBE_GAP_MS, DEFAULT_PROBE_INTERVAL_MS - elapsed)
          );
        }
      }
    }, Math.max(0, Number(delayMs) || 0));

    this._probeTimer = handle;
    return handle;
  }

  /**
   * Stop background synchronization and invalidate all in-flight timers/callbacks
   */
  stop() {
    this._isStopping = true;
    this._lifecycleEpoch += 1;

    if (this._immediateTimer) {
      clearTimeout(this._immediateTimer);
      this._immediateTimer = null;
    }
    this._clearSyncTimer();
    if (this._probeTimer) {
      clearTimeout(this._probeTimer);
      this._probeTimer = null;
    }
    console.log('🛑 HeadOfficePublisher: Synchronization loop stopped');
  }

  /**
   * Gracefully shut down the publisher: stop future scheduling and drain bounded in-flight work.
   * Safe and idempotent across repeated calls; supports subsequent restart via start().
   */
  shutdown(options = {}) {
    if (this._shutdownPromise) {
      return this._shutdownPromise;
    }

    const parsedTimeout = Number(options && options.drainTimeoutMs);
    const drainTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 0
      ? parsedTimeout
      : 5000;

    this._isShuttingDown = true;
    this.stop();

    const pendingWork = [];
    if (this._inFlightConnectivityPromise) {
      pendingWork.push(this._inFlightConnectivityPromise.catch(() => { }));
    }
    if (this._immediateInFlight) {
      pendingWork.push(this._immediateInFlight.catch(() => { }));
    }
    if (this._inFlightSyncPromise) {
      pendingWork.push(this._inFlightSyncPromise.catch(() => { }));
    }

    this._shutdownPromise = (async () => {
      let drained = true;
      if (pendingWork.length > 0) {
        const allWork = Promise.allSettled(pendingWork).then(() => true);
        if (drainTimeoutMs === 0) {
          drained = false;
        } else {
          let timeoutHandle = null;
          const timeoutPromise = new Promise((resolve) => {
            timeoutHandle = setTimeout(() => resolve(false), drainTimeoutMs);
          });
          try {
            drained = await Promise.race([allWork, timeoutPromise]);
          } finally {
            if (timeoutHandle) clearTimeout(timeoutHandle);
          }
        }
      }

      // Defensive re-clear before reopening for future start() calls
      this.stop();
      this._isShuttingDown = false;
      this._shutdownPromise = null;
      return { status: drained ? 'drained' : 'timed_out', drained };
    })();

    return this._shutdownPromise;
  }

  /**
   * Coalesced immediate synchronization request after a local operational commit.
   * Debounces burst triggers within a 40ms window and triggers syncOnce() asynchronously.
   * Never blocks calling request handlers or ticket transactions.
   * Safe when offline, revoked, unconfigured, shutting down, paused, or already syncing.
   *
   * @param {string} [reason='local_commit']
   */
  requestImmediateSync(reason = 'local_commit') {
    if (this._isExecutionBlocked()) return;
    if (this._isRevoked || this._isShuttingDown) return;

    const runEpoch = this._lifecycleEpoch;
    if (this._immediateTimer) return; // Coalesce within 40ms window

    this._immediateTimer = setTimeout(() => {
      this._immediateTimer = null;
      if (
        runEpoch !== this._lifecycleEpoch ||
        this._isStopping ||
        this._isShuttingDown ||
        this._isExecutionBlocked()
      ) {
        return;
      }

      // Check vault configuration off the request handler turn so local ticket generation is never delayed
      if (!this.isConfigured()) return;

      if (!this._syncTimer && !this._probeTimer) {
        this.start(this._intervalMs, { skipInitialSync: true });
      }

      const run = async () => {
        if (
          runEpoch !== this._lifecycleEpoch ||
          this._isStopping ||
          this._isShuttingDown ||
          this._isExecutionBlocked()
        ) {
          return { status: 'stopped', reason };
        }
        const online = this._isOnline || (await this.checkConnectivity());
        if (
          runEpoch !== this._lifecycleEpoch ||
          this._isStopping ||
          this._isShuttingDown ||
          this._isExecutionBlocked()
        ) {
          return { status: 'stopped', reason };
        }
        if (!online) return { status: 'offline', reason };
        if (this._isSyncing) return { status: 'already_syncing', reason };
        const res = await this.syncOnce();
        if (
          runEpoch === this._lifecycleEpoch &&
          !this._isStopping &&
          !this._isShuttingDown &&
          this._probeTimer !== null &&
          (this._nextRetryAttemptAt || (res && res.status === 'backoff_active' && Number.isFinite(res.retryAfterMs)))
        ) {
          const delayOverride = this._nextRetryAttemptAt
            ? null
            : Math.max(50, Math.ceil(res.retryAfterMs));
          this._scheduleNextSync(runEpoch, delayOverride);
        }
        return res;
      };

      this._immediateInFlight = run()
        .catch((err) => {
          this._setLastError(err.message);
          return { status: 'error', error: this._lastError };
        })
        .finally(() => {
          this._immediateInFlight = null;
        });
    }, 40);
  }

  /**
   * Probe cloud ingestion endpoint with heartbeat ping (empty batch)
   */
  async checkConnectivity() {
    if (this._inFlightConnectivityPromise) {
      return this._inFlightConnectivityPromise;
    }

    const probePromise = this._executeConnectivityCheck();
    this._inFlightConnectivityPromise = probePromise;
    try {
      return await probePromise;
    } finally {
      if (this._inFlightConnectivityPromise === probePromise) {
        this._inFlightConnectivityPromise = null;
      }
    }
  }

  /**
   * Perform an authenticated diagnostic heartbeat probe against the Head Office gateway.
   * When credsOverride is omitted, uses active DPAPI credentials and refreshes live state.
   */
  async probeConnection(credsOverride = null, requestOptions = {}) {
    const startTime = Date.now();
    const isActiveVaultProbe = !credsOverride;
    let creds = credsOverride;

    if (!creds) {
      if (!this.isConfigured()) {
        return {
          success: false,
          configured: false,
          authenticated: false,
          latencyMs: Date.now() - startTime,
          message: 'Branch installation credentials are not configured.'
        };
      }
      try {
        creds = branchVault.getCredentials();
      } catch (vaultErr) {
        const safeErr = redactSensitiveError(vaultErr.message);
        return {
          success: false,
          configured: false,
          authenticated: false,
          code: vaultErr.code || 'VAULT_READ_FAILED',
          latencyMs: Date.now() - startTime,
          message: safeErr
        };
      }
    }

    try {
      let protocolVersion = 1;
      if (isActiveVaultProbe) {
        const wmState = await this._getWatermarkReconciliationState(creds);
        if (wmState.schemaState === 'post_055' && wmState.reconciled) {
          protocolVersion = 2;
        }
      }

      const response = await this._postBatchToEndpoint(creds, [], {
        timeoutMs: requestOptions.timeoutMs || 8000,
        ...requestOptions,
        protocolVersion
      });
      const latencyMs = Date.now() - startTime;
      const errText = String(response.body?.error || '').toLowerCase();

      if (response.statusCode === 200) {
        const remoteBranchId = response.body?.branch_id || null;
        const remoteInstallId = response.body?.installation_id || null;
        const branchMismatch = Boolean(remoteBranchId && creds.branchId && remoteBranchId !== creds.branchId);

        if (branchMismatch) {
          const mismatchMsg = 'Head Office responded with a different branch identity than stored in local DPAPI vault.';
          if (isActiveVaultProbe) {
            this._isOnline = false;
            this._isAuthError = true;
            this._setLastError(mismatchMsg);
          }
          return {
            success: false,
            authenticated: false,
            statusCode: 403,
            latencyMs,
            branchMismatch: true,
            message: mismatchMsg
          };
        }

        const nowIso = new Date().toISOString();
        if (isActiveVaultProbe) {
          const prevOnline = this._isOnline;
          const wasHeld = this._isRevoked && !this._isPermanentlyRevoked;
          this._isOnline = true;
          this._isRevoked = false;
          this._isSuspended = false;
          if (wasHeld) await this._noteLifecycleRecovered();
          this._isAuthError = false;
          this._protocolUpgradeRequired = false;
          this._requiredProtocolVersion = null;
          this._lastError = null;
          this._lastHeartbeatAt = nowIso;
          this._lastServerTime = response.body?.server_time || nowIso;
          this._updateClockSkew(response.body?.server_time);
          if (!prevOnline) {
            this.emit('connectivityChange', true);
          }
        }

        return {
          success: true,
          authenticated: true,
          statusCode: response.statusCode,
          latencyMs,
          protocolVersion,
          branchId: remoteBranchId || creds.branchId,
          installationId: remoteInstallId || creds.installationId,
          serverTime: response.body?.server_time || nowIso,
          message: 'Authenticated connection to Head Office gateway verified.'
        };
      }

      // Check protocol downgrade HTTP 403 strictly BEFORE revocation/auth handling
      if (this._isProtocolDowngradeResponse(response.statusCode, response.body)) {
        const dg = await this._handleProtocolDowngrade(response.body, {
          isActiveVault: isActiveVaultProbe,
          persist: isActiveVaultProbe
        });
        return {
          success: false,
          authenticated: true,
          statusCode: 403,
          latencyMs,
          code: dg.code,
          upgradeRequired: true,
          requiredProtocolVersion: dg.requiredProtocolVersion,
          receivedProtocolVersion: dg.receivedProtocolVersion,
          credentialsRevoked: false,
          isRevoked: false,
          isSuspended: false,
          isAuthError: false,
          message: dg.error
        };
      }

      const probeLifecycle = classifyHeadOfficeLifecycleResponse(response.statusCode, response.body);
      if (probeLifecycle) {
        const msg = lifecycleHoldMessage(probeLifecycle, 'long');
        if (isActiveVaultProbe) {
          await this._enterLifecycleHold(probeLifecycle, { style: 'long', persist: false, emitConnectivity: true });
        }
        return {
          success: false,
          authenticated: false,
          statusCode: 403,
          latencyMs,
          code: probeLifecycle.code,
          lifecycleState: probeLifecycle.state,
          isRevoked: probeLifecycle.permanent,
          isSuspended: !probeLifecycle.permanent,
          message: msg
        };
      }

      if (response.statusCode === 401) {
        const msg = redactSensitiveError(response.body?.error || 'Invalid or rotated branch installation credentials (HTTP 401).');
        if (isActiveVaultProbe) {
          const prevOnline = this._isOnline;
          this._isOnline = false;
          this._isAuthError = true;
          this._setLastError(msg);
          this._lastErrorAt = new Date().toISOString();
          if (prevOnline) this.emit('connectivityChange', false);
        }
        return {
          success: false,
          authenticated: false,
          statusCode: 401,
          latencyMs,
          isAuthError: true,
          message: msg
        };
      }

      const msg = redactSensitiveError(response.body?.error || `Head Office gateway returned HTTP ${response.statusCode}`);
      if (isActiveVaultProbe) {
        const prevOnline = this._isOnline;
        this._isOnline = false;
        this._setLastError(msg);
        if (prevOnline) this.emit('connectivityChange', false);
      }
      return {
        success: false,
        authenticated: false,
        statusCode: response.statusCode,
        latencyMs,
        message: msg
      };
    } catch (netErr) {
      const latencyMs = Date.now() - startTime;
      const msg = redactSensitiveError(netErr.message || 'Head Office gateway unreachable');
      if (isActiveVaultProbe) {
        const prevOnline = this._isOnline;
        this._isOnline = false;
        this._setLastError(msg);
        if (prevOnline) this.emit('connectivityChange', false);
      }
      return {
        success: false,
        authenticated: false,
        code: netErr.code || 'QMS_NETWORK_ERROR',
        latencyMs,
        message: msg
      };
    }
  }

  async _executeConnectivityCheck() {
    const prevOnline = this._isOnline;

    if (this._revokedKeyFingerprint) {
      let current = null;
      try { current = branchVault.hasCredentials() ? branchVault.getCredentials() : null; } catch (_) {}
      if (this._isRevokedCredential(current)) {
        // Permanently revoked credential: never present it to Head Office again.
        this._isOnline = false;
        return false;
      }
    }

    if (!this.isConfigured()) {
      this._isOnline = false;
      this._lastError = 'Branch installation credentials not configured';
      if (prevOnline !== this._isOnline) {
        this.emit('connectivityChange', false);
      }
      return false;
    }

    let creds;
    try {
      creds = branchVault.getCredentials();
    } catch (vaultErr) {
      this._isOnline = false;
      this._setLastError(vaultErr.message);
      if (prevOnline !== this._isOnline) {
        this.emit('connectivityChange', false);
      }
      return false;
    }

    try {
      const wmState = await this._getWatermarkReconciliationState(creds);
      if (
        wmState.schemaState === 'post_054_incomplete' ||
        wmState.schemaState === 'unknown' ||
        wmState.schemaState === 'error'
      ) {
        this._isOnline = false;
        this._setLastError(wmState.error || 'Local sync schema verification failed.');
        if (prevOnline !== this._isOnline) {
          this.emit('connectivityChange', false);
        }
        return false;
      }

      let protocolVersion = wmState.schemaState === 'post_055' && wmState.reconciled ? 2 : 1;
      // Each heartbeat also reports Dispenser UI activity, so Head Office can show
      // it separately from server connectivity.
      const uiActivity = getUiActivitySnapshotSafe();
      let response = await this._postBatchToEndpoint(creds, [], {
        protocolVersion,
        timeoutMs: HEARTBEAT_TIMEOUT_MS,
        uiActivity
      });

      // Automatic post-restore recovery: if a post_055 installation with unreconciled
      // watermarks receives HTTP 403 SYNC_PROTOCOL_DOWNGRADE_REJECTED requiring v2,
      // reconcile watermarks immediately and retry the heartbeat over v2 without
      // confusing protocol upgrades with credential revocation.
      if (this._isProtocolDowngradeResponse(response.statusCode, response.body)) {
        const requiredVersion = Number(response.body?.required_protocol_version) || 2;
        if (wmState.schemaState === 'post_055' && !wmState.reconciled && requiredVersion <= 2) {
          this._isRevoked = false;
          this._isSuspended = false;
          this._isAuthError = false;
          const bootRes = await this.reconcileWatermarks(creds);
          if (bootRes.ok) {
            protocolVersion = 2;
            response = await this._postBatchToEndpoint(creds, [], {
              protocolVersion: 2,
              timeoutMs: HEARTBEAT_TIMEOUT_MS,
              uiActivity
            });
          } else {
            if (bootRes.status === 'revoked' || bootRes.status === 'suspended' || bootRes.status === 'auth_error') {
              return false;
            }
            await this._handleProtocolDowngrade(response.body, { isActiveVault: true, persist: true });
            return false;
          }
        }
      }

      if (response.statusCode === 200) {
        const wasHeld = this._isRevoked && !this._isPermanentlyRevoked;
        this._isOnline = true;
        this._isRevoked = false;
        this._isSuspended = false;
        if (wasHeld) await this._noteLifecycleRecovered();
        this._isAuthError = false;
        this._protocolUpgradeRequired = false;
        this._requiredProtocolVersion = null;
        this._lastError = null;
        this._lastHeartbeatAt = new Date().toISOString();
        this._lastServerTime = response.body?.server_time || this._lastHeartbeatAt;
        this._updateClockSkew(response.body?.server_time);
        if (!prevOnline && this._lastFailureKind === 'network') {
          this._consecutiveErrors = 0;
          this._backoffDelayMs = 0;
          this._nextRetryAttemptAt = null;
          this._lastFailureKind = null;
        }
        if (prevOnline !== this._isOnline) {
          this.emit('connectivityChange', true);
        }
        return true;
      }

      // Check protocol downgrade HTTP 403 strictly BEFORE revocation/auth handling
      if (this._isProtocolDowngradeResponse(response.statusCode, response.body)) {
        await this._handleProtocolDowngrade(response.body, { isActiveVault: true, persist: true });
        return false;
      }

      const hbLifecycle = classifyHeadOfficeLifecycleResponse(response.statusCode, response.body);
      if (hbLifecycle) {
        await this._enterLifecycleHold(hbLifecycle, { style: 'long', persist: false, emitConnectivity: true });
        return false;
      }

      if (response.statusCode === 401) {
        this._isAuthError = true;
      }

      this._isOnline = false;
      this._setLastError(response.body?.error || `Gateway returned HTTP ${response.statusCode}`);
      if (prevOnline !== this._isOnline) {
        this.emit('connectivityChange', false);
      }
      return false;
    } catch (netErr) {
      this._isOnline = false;
      this._setLastError(netErr.message || 'Network unreachable');
      if (prevOnline !== this._isOnline) {
        this.emit('connectivityChange', false);
      }
      return false;
    }
  }

  /**
   * Fetch pending outbox rows that have not yet been delivered to Head Office,
   * enforcing per-aggregate FIFO fencing so blocked/failed/backed-off earlier rows
   * hold back later rows for the same logical entity without stalling unrelated aggregates.
   * When `options.includeBackedOff` is true (explicit admin Sync Now), pending rows in
   * transient retry backoff are eligible immediately while blocked/failed quarantine
   * boundaries and FIFO ordering remain strictly enforced.
   */
  async getPendingOutboxForHeadOffice(limit = DEFAULT_BATCH_SIZE, specificOutboxIds = null, options = {}) {
    this._ensurePool();
    if (!this._pool) throw new Error('Database pool not configured on publisher');

    const includeBackedOff = Boolean(options && options.includeBackedOff);
    let hasAggregateSequence;
    if (options && typeof options.hasAggregateSequence === 'boolean') {
      hasAggregateSequence = options.hasAggregateSequence;
    } else {
      const schemaInfo = await this._inspectSyncSchema();
      hasAggregateSequence = Boolean(schemaInfo.hasAggregateSequence);
    }

    const pendingRetryPredicate = includeBackedOff
      ? `(d.status IS NULL OR d.status = 'pending')`
      : `(d.status IS NULL OR (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= NOW())))`;
    const earlierBackoffPredicate = includeBackedOff
      ? `ed.status IN ('blocked', 'failed')`
      : `ed.status IN ('blocked', 'failed') OR (ed.next_retry_at IS NOT NULL AND ed.next_retry_at > NOW())`;

    const selectAggSeqCol = hasAggregateSequence ? 'o.aggregate_sequence,' : '';
    const finalSelectAggSeqCol = hasAggregateSequence ? 'aggregate_sequence,' : '';
    const windowOrderBy = hasAggregateSequence ? 'o.aggregate_sequence ASC, o.id ASC' : 'o.id ASC';
    const earlierOrderPred = hasAggregateSequence
      ? '(earlier.aggregate_sequence, earlier.id) < (o.aggregate_sequence, o.id)'
      : 'earlier.id < o.id';
    const finalOrderBy = hasAggregateSequence
      ? 'effective_order_id ASC, aggregate_sequence ASC, id ASC'
      : 'effective_order_id ASC, id ASC';

    let sql;
    let params;
    if (Array.isArray(specificOutboxIds) && specificOutboxIds.length > 0) {
      sql = `
        WITH eligible AS (
          SELECT o.id, o.operation_id, o.entity_type, o.entity_id, o.operation, o.payload, o.created_at,
                 ${selectAggSeqCol}
                 COALESCE(d.attempts, 0) AS delivery_attempts,
                 COALESCE(d.status, 'pending') AS delivery_status,
                 MAX(o.id) OVER (
                   PARTITION BY ${canonicalEntitySqlExpr('o')}, o.entity_id
                   ORDER BY ${windowOrderBy}
                   ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                 ) AS effective_order_id
          FROM sync_outbox o
          LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
          WHERE o.id = ANY($1::bigint[])
            AND ${pendingRetryPredicate}
            AND (d.status IS NULL OR d.status NOT IN ('blocked', 'failed'))
            AND NOT EXISTS (
              SELECT 1
              FROM sync_outbox earlier
              LEFT JOIN head_office_sync_delivery ed ON ed.outbox_id = earlier.id
              WHERE ${earlierOrderPred}
                AND ${canonicalEntitySqlExpr('earlier')} = ${canonicalEntitySqlExpr('o')}
                AND earlier.entity_id IS NOT DISTINCT FROM o.entity_id
                AND COALESCE(ed.status, 'pending') != 'delivered'
                AND (
                  ${earlierBackoffPredicate}
                  OR NOT (earlier.id = ANY($1::bigint[]))
                )
            )
        )
        SELECT id, operation_id, entity_type, entity_id, operation, payload, created_at,
               ${finalSelectAggSeqCol} delivery_attempts, delivery_status
        FROM eligible
        ORDER BY ${finalOrderBy}
        LIMIT $2;
      `;
      params = [specificOutboxIds, limit];
    } else {
      sql = `
        WITH eligible AS (
          SELECT o.id, o.operation_id, o.entity_type, o.entity_id, o.operation, o.payload, o.created_at,
                 ${selectAggSeqCol}
                 COALESCE(d.attempts, 0) AS delivery_attempts,
                 COALESCE(d.status, 'pending') AS delivery_status,
                 MAX(o.id) OVER (
                   PARTITION BY ${canonicalEntitySqlExpr('o')}, o.entity_id
                   ORDER BY ${windowOrderBy}
                   ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                 ) AS effective_order_id
          FROM sync_outbox o
          LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
          WHERE ${pendingRetryPredicate}
            AND (d.status IS NULL OR d.status NOT IN ('blocked', 'failed'))
            AND NOT EXISTS (
              SELECT 1
              FROM sync_outbox earlier
              LEFT JOIN head_office_sync_delivery ed ON ed.outbox_id = earlier.id
              WHERE ${earlierOrderPred}
                AND ${canonicalEntitySqlExpr('earlier')} = ${canonicalEntitySqlExpr('o')}
                AND earlier.entity_id IS NOT DISTINCT FROM o.entity_id
                AND COALESCE(ed.status, 'pending') != 'delivered'
                AND (
                  ${earlierBackoffPredicate}
                )
            )
        )
        SELECT id, operation_id, entity_type, entity_id, operation, payload, created_at,
               ${finalSelectAggSeqCol} delivery_attempts, delivery_status
        FROM eligible
        ORDER BY ${finalOrderBy}
        LIMIT $1;
      `;
      params = [limit];
    }

    const { rows } = await this._pool.query(sql, params);
    return rows;
  }

  /**
   * Mark successfully delivered event IDs atomically and idempotently in head_office_sync_delivery.
   * Ensures total_delivered_events increments strictly once per logical outbox_id.
   */
  async markEventsDelivered(acceptedIdRows) {
    this._ensurePool();
    if (!acceptedIdRows || acceptedIdRows.length === 0 || !this._pool) return 0;

    const dedupedByOutboxId = new Map();
    for (const item of acceptedIdRows) {
      if (!item) continue;
      const outboxId = Number(item.outbox_id);
      if (!Number.isSafeInteger(outboxId) || outboxId <= 0) continue;
      if (!dedupedByOutboxId.has(outboxId)) {
        dedupedByOutboxId.set(outboxId, {
          outbox_id: outboxId,
          operation_id: item.operation_id
        });
      }
    }

    if (dedupedByOutboxId.size === 0) return 0;

    const client = await this._pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING');

      let newlyDeliveredCount = 0;
      let maxOutboxId = 0;

      for (const item of dedupedByOutboxId.values()) {
        if (item.outbox_id > maxOutboxId) {
          maxOutboxId = item.outbox_id;
        }

        const { rows: transitionRows } = await client.query(
          `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, delivered_at, last_error)
           VALUES ($1, $2, 'delivered', NOW(), NULL)
           ON CONFLICT (outbox_id) DO UPDATE
           SET status = 'delivered',
               delivered_at = COALESCE(head_office_sync_delivery.delivered_at, NOW()),
               next_retry_at = NULL,
               last_error = NULL,
               updated_at = NOW()
           WHERE head_office_sync_delivery.status IS DISTINCT FROM 'delivered'
           RETURNING outbox_id`,
          [item.outbox_id, item.operation_id]
        );

        if (transitionRows.length > 0) {
          newlyDeliveredCount++;
        }
      }

      if (maxOutboxId > 0) {
        await client.query(
          `UPDATE head_office_sync_progress
           SET last_delivered_outbox_id = GREATEST(last_delivered_outbox_id, $1),
               last_sync_at = NOW(),
               sync_state = 'idle',
               total_delivered_events = total_delivered_events + $2,
               updated_at = NOW()
           WHERE id = 1`,
          [maxOutboxId, newlyDeliveredCount]
        );
      }

      await client.query('COMMIT');
      return newlyDeliveredCount;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Record failure on an outbox event with capped exponential backoff and jitter,
   * or permanent quarantine ONLY when `options.permanent === true`.
   * Transient failures NEVER transition a valid event to 'blocked', regardless of attempt count.
   */
  async recordEventDeliveryFailure(outboxId, operationId, errorMessage, options = {}) {
    this._ensurePool();
    if (!this._pool) return null;
    const safeError = redactSensitiveError(String(errorMessage || ''));
    const forceBlocked = Boolean(options && options.permanent === true);
    const rawDelay = options && options.retryDelayMs;
    const parsedDelay = (rawDelay !== undefined && rawDelay !== null && rawDelay !== '')
      ? Number(rawDelay)
      : NaN;
    let delayMs = null;
    if (!forceBlocked && Number.isFinite(parsedDelay) && parsedDelay >= 0) {
      const ceilDelay = Math.ceil(parsedDelay);
      const targetMs = Date.now() + ceilDelay;
      if (Number.isSafeInteger(ceilDelay) && Number.isFinite(targetMs) && targetMs <= MAX_VALID_RETRY_AT_MS) {
        delayMs = ceilDelay;
      }
    }

    const sql = `
      INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, last_attempt_at, next_retry_at, last_error)
      VALUES (
        $1,
        $2,
        CASE WHEN $4::boolean THEN 'blocked' ELSE 'pending' END,
        1,
        NOW(),
        CASE
          WHEN $4::boolean THEN NULL
          WHEN $5::bigint IS NOT NULL THEN NOW() + ($5::bigint * INTERVAL '1 millisecond')
          ELSE NOW() + (LEAST(${MAX_BACKOFF_MS}, FLOOR(POWER(2, 1) * 1000 * (1.0 + random() * 0.25))) || ' milliseconds')::INTERVAL
        END,
        $3
      )
      ON CONFLICT (outbox_id) DO UPDATE
      SET attempts = head_office_sync_delivery.attempts + 1,
          last_attempt_at = NOW(),
          last_error = $3,
          next_retry_at = CASE
            WHEN $4::boolean THEN NULL
            WHEN $5::bigint IS NOT NULL THEN NOW() + ($5::bigint * INTERVAL '1 millisecond')
            ELSE NOW() + (LEAST(${MAX_BACKOFF_MS}, FLOOR(POWER(2, LEAST(head_office_sync_delivery.attempts + 1, 8)) * 1000 * (1.0 + random() * 0.25))) || ' milliseconds')::INTERVAL
          END,
          status = CASE WHEN $4::boolean THEN 'blocked' ELSE 'pending' END,
          updated_at = NOW()
      WHERE head_office_sync_delivery.status IS DISTINCT FROM 'delivered'
      RETURNING outbox_id, operation_id, status, attempts, last_attempt_at, next_retry_at, last_error;
    `;
    const result = await this._pool.query(sql, [outboxId, operationId, safeError, forceBlocked, delayMs]);
    const persisted = result && Array.isArray(result.rows) ? (result.rows[0] || null) : null;

    if (!forceBlocked && persisted && Number(persisted.attempts) >= PROLONGED_RETRY_WARNING_THRESHOLD) {
      this._recordProlongedRetryObservation({
        outboxId: Number(persisted.outbox_id),
        operationId: persisted.operation_id,
        attempts: Number(persisted.attempts),
        nextRetryAt: persisted.next_retry_at ? new Date(persisted.next_retry_at).toISOString() : null,
        error: safeError,
        failureKind: (options && options.failureKind) || this._lastFailureKind || 'transient',
        httpStatus: (options && options.httpStatus) || null,
        suppressEmit: Boolean(options && options.suppressProlongedEmit)
      });
    }

    return persisted;
  }

  /**
   * Inspect pending Head Office delivery rows experiencing prolonged transient retries
   * (omits sensitive raw payloads and redacts error text).
   */
  async getProlongedRetryEvents(limit = 50, offset = 0, minAttempts = PROLONGED_RETRY_WARNING_THRESHOLD) {
    this._ensurePool();
    if (!this._pool) {
      throw new Error('Database pool not configured on publisher');
    }

    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
    const safeThreshold = Math.max(1, parseInt(minAttempts, 10) || PROLONGED_RETRY_WARNING_THRESHOLD);

    const [{ rows }, { rows: countRows }] = await Promise.all([
      this._pool.query(
        `SELECT d.outbox_id, d.operation_id, d.status, d.attempts, d.last_attempt_at,
                d.next_retry_at, d.last_error, d.updated_at,
                o.entity_type, o.entity_id, o.operation, o.created_at AS outbox_created_at
         FROM head_office_sync_delivery d
         INNER JOIN sync_outbox o ON o.id = d.outbox_id
         WHERE d.status = 'pending' AND d.attempts >= $1
         ORDER BY d.attempts DESC, d.outbox_id ASC
         LIMIT $2 OFFSET $3`,
        [safeThreshold, safeLimit, safeOffset]
      ),
      this._pool.query(
        `SELECT COUNT(*)::int AS total FROM head_office_sync_delivery WHERE status = 'pending' AND attempts >= $1`,
        [safeThreshold]
      )
    ]);

    return {
      total: Number(countRows[0]?.total || 0),
      threshold: safeThreshold,
      limit: safeLimit,
      offset: safeOffset,
      items: rows.map((r) => ({
        outboxId: Number(r.outbox_id),
        operationId: r.operation_id,
        entityType: r.entity_type,
        canonicalEntity: canonicalizeEntityType(r.entity_type),
        entityId: r.entity_id,
        operation: r.operation,
        status: r.status,
        attempts: Number(r.attempts || 0),
        lastAttemptAt: r.last_attempt_at || null,
        nextRetryAt: r.next_retry_at || null,
        lastError: r.last_error ? redactSensitiveError(String(r.last_error)) : null,
        outboxCreatedAt: r.outbox_created_at || null,
        updatedAt: r.updated_at || null
      }))
    };
  }

  /**
   * Inspect blocked Head Office delivery rows safely (omits sensitive raw payloads)
   */
  async getBlockedEvents(limit = 50, offset = 0) {
    this._ensurePool();
    if (!this._pool) {
      throw new Error('Database pool not configured on publisher');
    }

    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const safeOffset = Math.max(0, parseInt(offset, 10) || 0);

    const [{ rows }, { rows: countRows }] = await Promise.all([
      this._pool.query(
        `SELECT d.outbox_id, d.operation_id, d.status, d.attempts, d.last_attempt_at,
                d.next_retry_at, d.last_error, d.updated_at,
                o.entity_type, o.entity_id, o.operation, o.created_at AS outbox_created_at
         FROM head_office_sync_delivery d
         INNER JOIN sync_outbox o ON o.id = d.outbox_id
         WHERE d.status = 'blocked'
         ORDER BY d.outbox_id ASC
         LIMIT $1 OFFSET $2`,
        [safeLimit, safeOffset]
      ),
      this._pool.query(
        `SELECT COUNT(*)::int AS total FROM head_office_sync_delivery WHERE status = 'blocked'`
      )
    ]);

    return {
      total: Number(countRows[0]?.total || 0),
      limit: safeLimit,
      offset: safeOffset,
      items: rows.map((r) => ({
        outboxId: Number(r.outbox_id),
        operationId: r.operation_id,
        entityType: r.entity_type,
        canonicalEntity: canonicalizeEntityType(r.entity_type),
        entityId: r.entity_id,
        operation: r.operation,
        status: r.status,
        attempts: Number(r.attempts || 0),
        lastAttemptAt: r.last_attempt_at || null,
        nextRetryAt: r.next_retry_at || null,
        lastError: r.last_error ? redactSensitiveError(String(r.last_error)) : null,
        outboxCreatedAt: r.outbox_created_at || null,
        updatedAt: r.updated_at || null
      }))
    };
  }

  /**
   * Safely requeue explicitly targeted blocked delivery rows without altering sync_outbox.
   * Requires explicit event identifiers and writes an atomic audit record to activities.
   */
  async requeueBlockedEvents({ outboxId, outboxIds, operationId, all, adminUser } = {}) {
    this._ensurePool();
    if (!this._pool) {
      throw new Error('Database pool not configured on publisher');
    }

    const createValidationError = (code, httpStatus, message, extra = {}) => {
      const err = new Error(message);
      err.code = code;
      err.httpStatus = httpStatus;
      Object.assign(err, extra);
      return err;
    };

    if (all === true || all === 'true' || outboxId === '*' || operationId === '*') {
      throw createValidationError(
        'QMS_WILDCARD_REQUEUE_FORBIDDEN',
        400,
        'Wildcard or bulk requeue without explicit event identifiers is not permitted.'
      );
    }

    const requestedOutboxIds = [];
    const seenIds = new Set();
    const rawIdInputs = [];
    if (outboxId !== undefined && outboxId !== null && outboxId !== '') {
      rawIdInputs.push(outboxId);
    }
    if (outboxIds !== undefined) {
      if (!Array.isArray(outboxIds)) {
        throw createValidationError('QMS_INVALID_REQUEUE_TARGET', 400, 'outboxIds must be an array of positive integers.');
      }
      rawIdInputs.push(...outboxIds);
    }

    for (const rawId of rawIdInputs) {
      const str = String(rawId).trim();
      if (!/^\d+$/.test(str)) {
        throw createValidationError('QMS_INVALID_REQUEUE_TARGET', 400, 'Each outboxId must be a positive integer.');
      }
      const parsed = Number(str);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw createValidationError('QMS_INVALID_REQUEUE_TARGET', 400, 'Each outboxId must be a valid positive integer.');
      }
      if (!seenIds.has(parsed)) {
        seenIds.add(parsed);
        requestedOutboxIds.push(parsed);
      }
    }

    let normalizedOpId = null;
    if (operationId !== undefined && operationId !== null && operationId !== '') {
      const candidate = String(operationId).trim();
      if (!UUID_REGEX.test(candidate)) {
        throw createValidationError('QMS_INVALID_REQUEUE_TARGET', 400, 'operationId must be a valid UUID.');
      }
      normalizedOpId = candidate;
    }

    if (requestedOutboxIds.length === 0 && !normalizedOpId) {
      throw createValidationError(
        'QMS_MISSING_REQUEUE_TARGET',
        400,
        'Specify explicit outboxId, outboxIds, or operationId to requeue blocked events.'
      );
    }

    if (requestedOutboxIds.length > 100) {
      throw createValidationError(
        'QMS_REQUEUE_LIMIT_EXCEEDED',
        400,
        'At most 100 explicit outboxIds may be requeued in a single request.'
      );
    }

    const client = await this._pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: targetRows } = await client.query(
        `SELECT o.id AS outbox_id, o.operation_id, o.entity_type, o.entity_id,
                d.outbox_id AS delivery_outbox_id, d.status AS delivery_status, d.attempts AS prior_attempts
         FROM sync_outbox o
         LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
         WHERE (CARDINALITY($1::bigint[]) > 0 AND o.id = ANY($1::bigint[]))
            OR ($2::uuid IS NOT NULL AND o.operation_id = $2::uuid)
         ORDER BY o.id ASC
         FOR UPDATE OF o`,
        [requestedOutboxIds, normalizedOpId]
      );

      const foundIds = new Set(targetRows.map((r) => Number(r.outbox_id)));
      const missingIds = requestedOutboxIds.filter((id) => !foundIds.has(id));
      const missingOpId = Boolean(
        normalizedOpId && !targetRows.some((r) => String(r.operation_id).toLowerCase() === normalizedOpId.toLowerCase())
      );

      if (targetRows.length === 0 || missingIds.length > 0 || missingOpId) {
        throw createValidationError(
          'QMS_OUTBOX_EVENT_NOT_FOUND',
          404,
          'One or more requested outbox events were not found.',
          { missingOutboxIds: missingIds, missingOperationId: missingOpId ? normalizedOpId : null }
        );
      }

      const nonBlocked = targetRows.filter((r) => r.delivery_status !== 'blocked');
      if (nonBlocked.length > 0) {
        throw createValidationError(
          'QMS_EVENT_NOT_BLOCKED',
          409,
          'Only outbox events in blocked status can be requeued.',
          {
            ineligibleEvents: nonBlocked.map((r) => ({
              outboxId: Number(r.outbox_id),
              status: r.delivery_status || 'pending'
            }))
          }
        );
      }

      const targetOutboxIds = targetRows.map((r) => Number(r.outbox_id));
      const { rows: updatedRows } = await client.query(
        `UPDATE head_office_sync_delivery
         SET status = 'pending',
             attempts = 0,
             next_retry_at = NOW(),
             last_error = NULL,
             updated_at = NOW()
         WHERE outbox_id = ANY($1::bigint[])
           AND status = 'blocked'
         RETURNING outbox_id, operation_id, status, attempts, next_retry_at`,
        [targetOutboxIds]
      );

      if (updatedRows.length !== targetOutboxIds.length) {
        throw createValidationError(
          'QMS_EVENT_NOT_BLOCKED',
          409,
          'Blocked state changed concurrently; retry after inspecting blocked queue.'
        );
      }

      const actorId = adminUser && adminUser.id && UUID_REGEX.test(String(adminUser.id))
        ? String(adminUser.id)
        : null;
      const actorUsername = String(
        (adminUser && (adminUser.username || adminUser.email || adminUser.full_name || adminUser.fullName)) || 'admin'
      ).slice(0, 128);
      const actorDisplayName = String(
        (adminUser && (adminUser.full_name || adminUser.fullName || adminUser.username)) || actorUsername
      ).slice(0, 128);

      const operationIds = updatedRows.map((r) => r.operation_id);
      const summaryDetails = `Admin '${actorUsername}' requeued ${updatedRows.length} blocked Head Office sync event(s): outbox_id=[${targetOutboxIds.join(',')}]`;

      await client.query(
        `INSERT INTO activities (
           user_id,
           action,
           details,
           "user",
           user_name,
           metadata
         )
         VALUES (
           CASE WHEN $1::uuid IS NOT NULL THEN (SELECT id FROM users WHERE id = $1::uuid LIMIT 1) ELSE NULL END,
           $2,
           $3,
           $4,
           $5,
           $6::jsonb
         )`,
        [
          actorId,
          'HEAD_OFFICE_OUTBOX_BLOCKED_REQUEUE',
          summaryDetails,
          actorUsername,
          actorDisplayName,
          JSON.stringify({
            source: 'head_office_sync_blocked_requeue',
            requeuedCount: updatedRows.length,
            outboxIds: targetOutboxIds,
            operationIds,
            actorId: adminUser?.id || null,
            actorUsername,
            actorRole: adminUser?.role || null,
            requeuedAt: new Date().toISOString()
          })
        ]
      );

      await client.query('COMMIT');

      if (!this._isRevoked && this._lastFailureKind !== 'network') {
        this._nextRetryAttemptAt = null;
        this._backoffDelayMs = 0;
        this._consecutiveErrors = 0;
      }

      return {
        requeuedCount: updatedRows.length,
        requeued: updatedRows.map((r) => ({
          outboxId: Number(r.outbox_id),
          operationId: r.operation_id,
          status: r.status,
          attempts: Number(r.attempts),
          nextRetryAt: r.next_retry_at
        }))
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { });
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Controlled, idempotent historical department reconciliation for a Head Office
   * branch installation identity (branch_id, installation_id).
   *
   * Handles existing local departments whose original outbox entries were previously
   * marked skipped/delivered (before department mapping existed) or pruned/predated
   * the outbox trigger:
   * - Already recorded in `head_office_department_snapshots` -> no-op (zero duplicates).
   * - Already has an undelivered pending outbox row -> records it and lets FIFO drain it.
   * - Latest matching historical `sync_outbox` row exists and was marked delivered/skipped ->
   *   re-queues that EXACT original outbox row (original operation_id & created_at, zero
   *   fabricated event IDs; Supabase deduplicates by event_id if already ingested).
   * - No matching outbox row exists (pruned/pre-trigger/stale) -> inserts one genuine
   *   PostgreSQL transactional outbox row (`to_jsonb(d.*)`) with DB-generated operation_id
   *   and original department UUID so branchEventMapper publishes `department_name`.
   */
  async reconcileHistoricalDepartments(credsOverride = null) {
    if (isCloudSyncDisabled()) {
      return { status: 'paused', requeued: 0, enqueued: 0, alreadyPending: 0, alreadySnapshotted: 0 };
    }
    if (this._isShuttingDown || this._isRevoked) {
      return { status: 'skipped', requeued: 0, enqueued: 0, alreadyPending: 0, alreadySnapshotted: 0 };
    }

    let creds = credsOverride;
    if (!creds) {
      if (!this.isConfigured()) {
        return { status: 'unconfigured', requeued: 0, enqueued: 0, alreadyPending: 0, alreadySnapshotted: 0 };
      }
      try {
        creds = branchVault.getCredentials();
      } catch (_) {
        return { status: 'unconfigured', requeued: 0, enqueued: 0, alreadyPending: 0, alreadySnapshotted: 0 };
      }
    }

    if (!creds || !creds.branchId || !creds.installationId) {
      return { status: 'unconfigured', requeued: 0, enqueued: 0, alreadyPending: 0, alreadySnapshotted: 0 };
    }

    this._ensurePool();
    if (!this._pool || typeof this._pool.connect !== 'function') {
      return { status: 'unavailable', requeued: 0, enqueued: 0, alreadyPending: 0, alreadySnapshotted: 0 };
    }

    if (this._inFlightDeptReconcile) {
      return this._inFlightDeptReconcile;
    }

    const runPromise = (async () => {
      const client = await this._pool.connect();
      try {
        await client.query('BEGIN');
        // Serialize reconciliation across concurrent workers/calls
        await client.query('SELECT pg_advisory_xact_lock(74821953)');

        // Gracefully no-op on mocked or pre-053 schemas without breaking callers
        const { rows: tblCheck } = await client.query(
          `SELECT to_regclass('public.head_office_department_snapshots') AS snap_tbl,
                  to_regclass('public.departments') AS dept_tbl,
                  to_regclass('public.sync_outbox') AS outbox_tbl,
                  EXISTS (
                    SELECT 1
                    FROM pg_attribute a
                    JOIN pg_class c ON c.oid = a.attrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public'
                      AND c.relname = 'sync_outbox'
                      AND a.attname = 'aggregate_sequence'
                      AND a.attnum > 0
                      AND NOT a.attisdropped
                  ) AS has_agg_seq`
        );
        if (!tblCheck[0] || !tblCheck[0].snap_tbl || !tblCheck[0].dept_tbl || !tblCheck[0].outbox_tbl) {
          await client.query('ROLLBACK');
          return { status: 'schema_unavailable', requeued: 0, enqueued: 0, alreadyPending: 0, alreadySnapshotted: 0 };
        }
        const outboxOrderClause = tblCheck[0].has_agg_seq ? 'o.aggregate_sequence DESC, o.id DESC' : 'o.id DESC';

        const { rows: departments } = await client.query(
          `SELECT id, name, code, prefix, estimated_wait_time, active, queue_status, created_at, updated_at
           FROM departments
           ORDER BY created_at ASC NULLS LAST, id ASC`
        );

        const { rows: existingSnaps } = await client.query(
          `SELECT department_id, outbox_id, operation_id, snapshot_state
           FROM head_office_department_snapshots
           WHERE branch_id = $1 AND installation_id = $2`,
          [creds.branchId, creds.installationId]
        );
        const snapByDeptId = new Map(existingSnaps.map((r) => [String(r.department_id), r]));

        let requeued = 0;
        let enqueued = 0;
        let alreadyPending = 0;
        let alreadySnapshotted = 0;

        for (const dept of departments) {
          const deptId = String(dept.id);
          if (snapByDeptId.has(deptId)) {
            alreadySnapshotted++;
            continue;
          }

          // 1. Check for an already-pending (undelivered) outbox row for this department
          const { rows: pendingRows } = await client.query(
            `SELECT o.id, o.operation_id
             FROM sync_outbox o
             LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
             WHERE LOWER(o.entity_type) IN ('department', 'departments')
               AND o.entity_id = $1
               AND (d.status IS NULL OR d.status = 'pending')
             ORDER BY ${outboxOrderClause}
             LIMIT 1`,
            [dept.id]
          );

          if (pendingRows.length > 0) {
            const pRow = pendingRows[0];
            await client.query(
              `INSERT INTO head_office_department_snapshots
                 (branch_id, installation_id, department_id, outbox_id, operation_id, snapshot_state)
               VALUES ($1, $2, $3, $4, $5, 'pending')
               ON CONFLICT (branch_id, installation_id, department_id) DO NOTHING`,
              [creds.branchId, creds.installationId, dept.id, pRow.id, pRow.operation_id]
            );
            alreadyPending++;
            continue;
          }

          // 2. Check for the latest historical sync_outbox row for this department
          const { rows: histRows } = await client.query(
            `SELECT o.id, o.operation_id, o.operation, o.payload, d.status AS delivery_status
             FROM sync_outbox o
             LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
             WHERE LOWER(o.entity_type) IN ('department', 'departments')
               AND o.entity_id = $1
             ORDER BY ${outboxOrderClause}
             LIMIT 1`,
            [dept.id]
          );

          let matchesCurrentState = false;
          const latestHist = histRows[0] || null;
          if (latestHist && String(latestHist.operation || '').toUpperCase() !== 'DELETE') {
            const hp = typeof latestHist.payload === 'string'
              ? (() => { try { return JSON.parse(latestHist.payload); } catch (_) { return {}; } })()
              : (latestHist.payload || {});
            matchesCurrentState =
              String(hp.name ?? '') === String(dept.name ?? '') &&
              String(hp.code ?? '') === String(dept.code ?? '') &&
              String(hp.prefix ?? '') === String(dept.prefix ?? '') &&
              Boolean(hp.active !== undefined ? hp.active : true) === Boolean(dept.active !== undefined ? dept.active : true) &&
              String(hp.queue_status ?? 'open') === String(dept.queue_status ?? 'open');
          }

          if (latestHist && (latestHist.delivery_status === 'blocked' || latestHist.delivery_status === 'failed')) {
            // Respect quarantined/blocked outbox rows; do not bypass admin requeue controls
            continue;
          }

          if (latestHist && matchesCurrentState && latestHist.delivery_status === 'delivered') {
            // Re-queue the EXACT original outbox row (original operation_id & created_at, zero fabricated IDs)
            await client.query(
              `UPDATE head_office_sync_delivery
               SET status = 'pending',
                   attempts = 0,
                   next_retry_at = NULL,
                   last_error = NULL,
                   updated_at = NOW()
               WHERE outbox_id = $1`,
              [latestHist.id]
            );
            await client.query(
              `INSERT INTO head_office_department_snapshots
                 (branch_id, installation_id, department_id, outbox_id, operation_id, snapshot_state)
               VALUES ($1, $2, $3, $4, $5, 'requeued')
               ON CONFLICT (branch_id, installation_id, department_id) DO NOTHING`,
              [creds.branchId, creds.installationId, dept.id, latestHist.id, latestHist.operation_id]
            );
            requeued++;
            continue;
          }

          // 3. No matching outbox row exists (e.g., seeded pre-trigger or pruned) ->
          //    insert one genuine transactional sync_outbox row using PostgreSQL's DEFAULT gen_random_uuid()
          const { rows: insertedRows } = await client.query(
            `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
             SELECT 'departments', d.id, 'UPDATE', to_jsonb(d.*), COALESCE(d.updated_at, d.created_at, NOW())
             FROM departments d
             WHERE d.id = $1
             RETURNING id, operation_id`,
            [dept.id]
          );
          if (insertedRows.length > 0) {
            const ins = insertedRows[0];
            await client.query(
              `INSERT INTO head_office_department_snapshots
                 (branch_id, installation_id, department_id, outbox_id, operation_id, snapshot_state)
               VALUES ($1, $2, $3, $4, $5, 'enqueued')
               ON CONFLICT (branch_id, installation_id, department_id) DO NOTHING`,
              [creds.branchId, creds.installationId, dept.id, ins.id, ins.operation_id]
            );
            enqueued++;
          }
        }

        await client.query('COMMIT');
        if (requeued > 0 || enqueued > 0) {
          console.log(
            `🔄 HeadOfficePublisher: Reconciled historical departments for branch ${creds.branchId} ` +
            `(requeued=${requeued}, enqueued=${enqueued}, alreadyPending=${alreadyPending}, alreadySnapshotted=${alreadySnapshotted})`
          );
        }
        return {
          status: 'ok',
          totalDepartments: departments.length,
          requeued,
          enqueued,
          alreadyPending,
          alreadySnapshotted
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    })();

    this._inFlightDeptReconcile = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._inFlightDeptReconcile === runPromise) {
        this._inFlightDeptReconcile = null;
      }
    }
  }

  /**
   * Execute a single synchronization pass cleanly with pause, backoff, and in-batch FIFO fencing
   */
  async syncOnce(batchSize = DEFAULT_BATCH_SIZE, credsOverride = null, specificOutboxIds = null, options = {}) {
    if (this._isSyncing) return { status: 'already_syncing' };
    if (this._isShuttingDown) return { status: 'shutting_down' };
    if (this._isExecutionBlocked()) return { status: 'paused', reason: this._getExecutionBlockReason() || 'env_disabled' };
    if (this._isRevoked) return { status: 'revoked', reason: this._lastError };

    const bypassBackoff = Boolean(options && options.forceRetry);
    if (!bypassBackoff && this._nextRetryAttemptAt) {
      const retryAtMs = Date.parse(this._nextRetryAttemptAt);
      if (Number.isFinite(retryAtMs) && retryAtMs > Date.now()) {
        return {
          status: 'backoff_active',
          nextRetryAttemptAt: this._nextRetryAttemptAt,
          retryAfterMs: retryAtMs - Date.now()
        };
      }
    }

    let creds = credsOverride;
    if (!creds) {
      if (!this.isConfigured()) {
        return { status: 'unconfigured' };
      }
      try {
        creds = branchVault.getCredentials();
      } catch (vaultErr) {
        this._setLastError(vaultErr.message);
        return { status: 'error', error: this._lastError };
      }
    }

    this._isSyncing = true;
    this._lastSyncAttemptAt = new Date();
    const syncPromise = this._executeSyncOnce(
      batchSize,
      creds,
      specificOutboxIds,
      bypassBackoff,
      (options && options.requestOptions) || {}
    );
    this._inFlightSyncPromise = syncPromise;

    try {
      return await syncPromise;
    } finally {
      this._isSyncing = false;
      if (this._inFlightSyncPromise === syncPromise) {
        this._inFlightSyncPromise = null;
      }
    }
  }

  /**
   * Resolve read-only department metadata and counter current_ticket_number lookups
   * from local PostgreSQL for a pending outbox batch. Best-effort so mocked test pools
   * without departments/tickets tables never fail synchronization.
   */
  async _buildBatchMappingContext(pendingRows, baseContext) {
    const departmentMetadataById = new Map();
    const ticketNumberById = new Map();
    const deptIdsToQuery = new Set();
    const ticketIdsToQuery = new Set();

    for (const row of pendingRows) {
      let parsed = null;
      try {
        parsed = typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload || {});
      } catch (_) {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;

      const entity = canonicalizeEntityType(row.entity_type);
      if (entity === 'department') {
        const dId = parsed.id || row.entity_id;
        if (dId && (parsed.name || parsed.department_name || parsed.code || parsed.department_code)) {
          departmentMetadataById.set(String(dId), {
            department_name: parsed.department_name || parsed.name || null,
            department_code: parsed.department_code || parsed.code || null,
            department_prefix: parsed.prefix || null
          });
        } else if (dId && UUID_REGEX.test(String(dId))) {
          deptIdsToQuery.add(String(dId));
        }
      } else if (entity === 'ticket') {
        const tId = parsed.id || row.entity_id;
        if (tId && parsed.ticket_number) {
          ticketNumberById.set(String(tId), String(parsed.ticket_number));
        }
      }

      for (const candidateDeptId of [
        parsed.department_id,
        parsed.transferred_from_id,
        parsed.from_department_id,
        parsed.to_department_id,
        parsed.previous_department_id,
        parsed.new_department_id
      ]) {
        if (candidateDeptId && UUID_REGEX.test(String(candidateDeptId)) && !departmentMetadataById.has(String(candidateDeptId))) {
          deptIdsToQuery.add(String(candidateDeptId));
        }
      }

      if (entity === 'counter' && parsed.current_ticket_id && !parsed.current_ticket_number && !parsed.currentTicketNumber) {
        const tId = String(parsed.current_ticket_id);
        if (UUID_REGEX.test(tId) && !ticketNumberById.has(tId)) {
          ticketIdsToQuery.add(tId);
        }
      }
    }

    this._ensurePool();
    if (this._pool && deptIdsToQuery.size > 0) {
      try {
        const { rows: deptRows } = await this._pool.query(
          `SELECT id, name, code, prefix FROM departments WHERE id = ANY($1::uuid[])`,
          [Array.from(deptIdsToQuery)]
        );
        if (Array.isArray(deptRows)) {
          for (const d of deptRows) {
            if (d && d.id) {
              departmentMetadataById.set(String(d.id), {
                department_name: d.name || null,
                department_code: d.code || null,
                department_prefix: d.prefix || null
              });
            }
          }
        }
      } catch (_) {
        // Best-effort enrichment (tolerates mock pools without departments table)
      }
    }

    if (this._pool && ticketIdsToQuery.size > 0) {
      try {
        const { rows: ticketRows } = await this._pool.query(
          `SELECT id, ticket_number FROM tickets WHERE id = ANY($1::uuid[])`,
          [Array.from(ticketIdsToQuery)]
        );
        if (Array.isArray(ticketRows)) {
          for (const t of ticketRows) {
            if (t && t.id && t.ticket_number) {
              ticketNumberById.set(String(t.id), String(t.ticket_number));
            }
          }
        }
      } catch (_) {
        // Best-effort enrichment (tolerates mock pools without tickets table)
      }
    }

    return {
      ...baseContext,
      departmentMetadataById,
      ticketNumberById
    };
  }

  /**
   * Normalize structured `rejected_ids` entries returned by the cloud gateway.
   * Preserves safe reason codes and explicit permanence flags.
   */
  _parseRejectedEntries(rawRejectedIds, defaultPermanent = false) {
    const rejectedMap = new Map();
    if (!Array.isArray(rawRejectedIds)) {
      return rejectedMap;
    }
    for (const entry of rawRejectedIds) {
      if (typeof entry === 'string') {
        const id = entry.trim();
        if (id) {
          rejectedMap.set(id, { event_id: id, code: null, reason: null, permanent: defaultPermanent });
        }
      } else if (entry && typeof entry === 'object' && (entry.event_id || entry.id)) {
        const id = String(entry.event_id || entry.id).trim();
        if (!id) continue;
        const code = entry.code ? String(entry.code).trim() : null;
        const baseReason = entry.reason || entry.error ? String(entry.reason || entry.error).trim() : null;
        const reason = code && baseReason
          ? `${code}: ${baseReason}`
          : (baseReason || code || null);
        const permanent = typeof entry.permanent === 'boolean' ? entry.permanent : defaultPermanent;
        rejectedMap.set(id, { event_id: id, code, reason, permanent });
      }
    }
    return rejectedMap;
  }

  /**
   * Normalize structured `stale_events` entries returned by the cloud gateway (HTTP 200 partial or HTTP 409).
   */
  _parseStaleEntries(rawStaleEvents) {
    const staleMap = new Map();
    if (!Array.isArray(rawStaleEvents)) {
      return staleMap;
    }
    for (const entry of rawStaleEvents) {
      if (!entry || typeof entry !== 'object') continue;
      const id = String(entry.event_id || entry.id || '').trim();
      if (!id) continue;
      staleMap.set(id, entry);
    }
    return staleMap;
  }

  /**
   * Apply a structured HTTP 200 ingestion result to a batch or bisected slice:
   * acknowledge accepted IDs, preserve stale_events without dropping/quarantining,
   * permanently quarantine only confirmed permanent rejections, and fence
  /**
   * Resolve effective request and per-event UTF-8 byte/key limits for a sync run.
   */
  _resolveSizeLimits(requestOptions = {}) {
    const maxPayloadBytes = Object.prototype.hasOwnProperty.call(requestOptions, 'maxPayloadBytes')
      ? parseOptionalPositiveLimit(requestOptions.maxPayloadBytes, PORTAL_MAX_PAYLOAD_BYTES)
      : this._maxPayloadBytes;
    const rawRequestBytes = Object.prototype.hasOwnProperty.call(requestOptions, 'maxRequestBytes')
      ? parseOptionalPositiveLimit(requestOptions.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES)
      : this._maxRequestBytes;
    const maxRequestBytes = Number.isFinite(rawRequestBytes) && Number.isFinite(maxPayloadBytes)
      ? Math.min(rawRequestBytes, maxPayloadBytes)
      : rawRequestBytes;
    const maxEventBytes = Object.prototype.hasOwnProperty.call(requestOptions, 'maxEventBytes')
      ? parseOptionalPositiveLimit(requestOptions.maxEventBytes, null)
      : this._maxEventBytes;
    const maxEventKeys = Object.prototype.hasOwnProperty.call(requestOptions, 'maxEventKeys')
      ? parseOptionalPositiveLimit(requestOptions.maxEventKeys, null)
      : this._maxEventKeys;
    const maxBatchEvents = Object.prototype.hasOwnProperty.call(requestOptions, 'maxBatchEvents')
      ? parseOptionalPositiveLimit(requestOptions.maxBatchEvents, PORTAL_MAX_BATCH_EVENTS)
      : PORTAL_MAX_BATCH_EVENTS;
    return {
      maxPayloadBytes,
      maxRequestBytes,
      maxEventBytes,
      maxEventKeys,
      maxBatchEvents: Number.isFinite(maxBatchEvents) ? maxBatchEvents : PORTAL_MAX_BATCH_EVENTS
    };
  }

  /**
   * Build a safe structured diagnostic record for an oversized/limit-violating event
   * without ever inspecting or logging raw payload field values.
   */
  _buildOversizedEventDiagnostic(event, row, {
    httpStatus = null,
    code = 'PAYLOAD_TOO_LARGE',
    reason = 'Single event exceeds maximum allowed payload size.',
    sizeInfo = null,
    limitBytes = null,
    limitKeys = null,
    source = 'http_413_singleton'
  } = {}) {
    const metrics = sizeInfo || inspectEventSize(event);
    const safeReason = redactSensitiveError(String(reason || 'Single event exceeds maximum allowed payload size.'));
    const aggType = (event && event.aggregate_type)
      || (row ? canonicalizeEntityType(row.entity_type, row.operation) : null);
    const aggId = (event && event.aggregate_id) || (row && row.entity_id ? String(row.entity_id) : null);
    const aggSeq = (event && event.aggregate_sequence !== undefined && event.aggregate_sequence !== null)
      ? event.aggregate_sequence
      : (row && row.aggregate_sequence !== undefined && row.aggregate_sequence !== null ? row.aggregate_sequence : null);
    return {
      eventId: (event && event.event_id) || (row && row.operation_id) || null,
      outboxId: row && row.id != null ? Number(row.id) : null,
      aggregateType: aggType,
      aggregateId: aggId,
      aggregateSequence: aggSeq,
      eventType: (event && event.event_type) || null,
      httpStatus,
      code: String(code || 'PAYLOAD_TOO_LARGE').trim().toUpperCase(),
      reason: safeReason,
      serializedBytes: metrics.eventBytes,
      singleRequestBytes: metrics.singleBatchBytes,
      payloadBytes: metrics.payloadBytes,
      payloadKeyCount: metrics.payloadKeyCount,
      totalKeyCount: metrics.totalKeyCount,
      limitBytes: Number.isFinite(limitBytes) ? limitBytes : null,
      limitKeys: Number.isFinite(limitKeys) ? limitKeys : null,
      source,
      quarantined: true,
      recordedAt: new Date().toISOString()
    };
  }

  _formatOversizedQuarantineError(diagnostic) {
    const httpLabel = diagnostic.httpStatus ? `HTTP ${diagnostic.httpStatus}` : 'Pre-Send Limit';
    const limitParts = [];
    if (diagnostic.limitBytes != null) {
      limitParts.push(`limit_bytes=${diagnostic.limitBytes}`);
    }
    if (diagnostic.limitKeys != null) {
      limitParts.push(`limit_keys=${diagnostic.limitKeys}`);
    }
    const limitSuffix = limitParts.length > 0 ? ` ${limitParts.join(' ')}` : '';
    return redactSensitiveError(
      `Oversized Event Quarantine (${httpLabel} ${diagnostic.code}): event_id=${diagnostic.eventId || 'unknown'} ` +
      `outbox_id=${diagnostic.outboxId ?? 'unknown'} aggregate=${diagnostic.aggregateType || 'unknown'}:${diagnostic.aggregateId || 'unknown'} ` +
      `seq=${diagnostic.aggregateSequence ?? 'none'} serialized_bytes=${diagnostic.serializedBytes} ` +
      `request_bytes=${diagnostic.singleRequestBytes} payload_keys=${diagnostic.payloadKeyCount}${limitSuffix} — ${diagnostic.reason}`
    );
  }

  _recordOversizedEventDiagnostic(diagnostic) {
    if (!diagnostic) return;
    this._recentOversizedQuarantines.unshift(diagnostic);
    if (this._recentOversizedQuarantines.length > MAX_RECENT_OVERSIZED_DIAGNOSTICS) {
      this._recentOversizedQuarantines.length = MAX_RECENT_OVERSIZED_DIAGNOSTICS;
    }
    console.error(
      '🚨 HeadOfficePublisher: Permanently quarantined oversized event:',
      JSON.stringify({
        eventId: diagnostic.eventId,
        outboxId: diagnostic.outboxId,
        aggregateType: diagnostic.aggregateType,
        aggregateId: diagnostic.aggregateId,
        aggregateSequence: diagnostic.aggregateSequence,
        eventType: diagnostic.eventType,
        httpStatus: diagnostic.httpStatus,
        code: diagnostic.code,
        reason: diagnostic.reason,
        serializedBytes: diagnostic.serializedBytes,
        singleRequestBytes: diagnostic.singleRequestBytes,
        payloadKeyCount: diagnostic.payloadKeyCount,
        limitBytes: diagnostic.limitBytes,
        limitKeys: diagnostic.limitKeys,
        source: diagnostic.source
      })
    );
    this.emit('oversizedEventQuarantined', diagnostic);
  }

  async _quarantineOversizedEvent(event, row, details = {}) {
    const diagnostic = this._buildOversizedEventDiagnostic(event, row, details);
    const formattedError = this._formatOversizedQuarantineError(diagnostic);
    if (row) {
      await this.recordEventDeliveryFailure(row.id, row.operation_id, formattedError, { permanent: true });
    }
    this._recordOversizedEventDiagnostic(diagnostic);
    return diagnostic;
  }

  /**
   * Partition a FIFO-ordered domain event batch into UTF-8 request-size-safe chunks
   * without mutating or truncating individual event payloads. Any single event that
   * exceeds configured hard limits is isolated for permanent quarantine while fencing
   * same-aggregate followers and allowing unrelated aggregates to proceed.
   */
  _partitionEventsForRequestSize(eventBatch, rowTrackingMap, sizeLimits) {
    const chunks = [];
    const preQuarantined = [];
    const preHeldBack = [];
    const preFailedAggregates = new Set();

    let currentChunk = [];
    let currentChunkBytes = 2; // `[]`

    for (const ev of eventBatch) {
      const row = rowTrackingMap.get(ev.event_id);
      const aggKey = row ? getAggregateKey(row) : null;

      if (aggKey && preFailedAggregates.has(aggKey)) {
        preHeldBack.push({ event: ev, row, aggKey });
        continue;
      }

      const sizeInfo = inspectEventSize(ev);
      const violation = evaluateEventLimitViolation(sizeInfo, {
        maxPayloadBytes: sizeLimits.maxPayloadBytes,
        maxEventBytes: sizeLimits.maxEventBytes,
        maxEventKeys: sizeLimits.maxEventKeys
      });

      if (violation.exceeded) {
        if (aggKey) {
          preFailedAggregates.add(aggKey);
        }
        preQuarantined.push({
          event: ev,
          row,
          aggKey,
          sizeInfo,
          code: violation.code,
          limitBytes: violation.limitBytes,
          limitKeys: violation.limitKeys,
          reason: violation.reason
        });
        continue;
      }

      const nextChunkBytes = currentChunk.length === 0
        ? (2 + sizeInfo.eventBytes)
        : (currentChunkBytes + 1 + sizeInfo.eventBytes);

      const exceedsSoftBytes = Number.isFinite(sizeLimits.maxRequestBytes) && nextChunkBytes > sizeLimits.maxRequestBytes;
      const exceedsBatchCount = currentChunk.length >= sizeLimits.maxBatchEvents;

      if (currentChunk.length > 0 && (exceedsSoftBytes || exceedsBatchCount)) {
        chunks.push(currentChunk);
        currentChunk = [ev];
        currentChunkBytes = 2 + sizeInfo.eventBytes;
      } else {
        currentChunk.push(ev);
        currentChunkBytes = nextChunkBytes;
      }
    }

    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    return {
      chunks,
      preQuarantined,
      preHeldBack,
      preFailedAggregates,
      sizeChunked: chunks.length > 1
    };
  }

  /**
   * Apply a structured HTTP 200 ingestion result to a batch or bisected slice:
   * acknowledge accepted IDs, preserve stale_events without dropping/quarantining,
   * permanently quarantine only confirmed permanent rejections, and fence
   * same-aggregate followers without penalizing them.
   */
  async _applyStructured200BatchResult(events, rowTrackingMap, responseBody, state) {
    const acceptedIds = new Set(Array.isArray(responseBody?.accepted_ids) ? responseBody.accepted_ids : []);
    const rejectedMap = this._parseRejectedEntries(responseBody?.rejected_ids, false);
    const staleMap = this._parseStaleEntries(responseBody?.stale_events);
    if (!Array.isArray(state.staleRows)) state.staleRows = [];
    if (!Array.isArray(state.staleEvents)) state.staleEvents = [];
    if (!Array.isArray(state.quarantinedEvents)) state.quarantinedEvents = [];
    if (!(state.staleAggregates instanceof Set)) state.staleAggregates = new Set();

    if (typeof responseBody?.accepted_count === 'number') {
      state.acceptedCount += responseBody.accepted_count;
    }
    if (typeof responseBody?.duplicate_count === 'number') {
      state.duplicateCount += responseBody.duplicate_count;
    }

    for (const event of events) {
      const row = rowTrackingMap.get(event.event_id);
      if (!row) continue;
      const aggKey = getAggregateKey(row);

      if (acceptedIds.has(event.event_id)) {
        state.deliveredRows.push({ outbox_id: row.id, operation_id: row.operation_id });
        continue;
      }

      const staleInfo = staleMap.get(event.event_id);
      if (staleInfo || state.staleAggregates.has(aggKey)) {
        state.staleAggregates.add(aggKey);
        state.staleRows.push(row);
        if (staleInfo) {
          state.staleEvents.push(staleInfo);
        }
        continue;
      }

      const rejInfo = rejectedMap.get(event.event_id);
      const isConfirmedPermanent = Boolean(rejInfo && rejInfo.permanent === true);

      if (isConfirmedPermanent) {
        state.failedAggregates.add(aggKey);
        const reason = rejInfo.reason || 'Cloud gateway permanently rejected event';
        if (isOversizedRejectionCode(rejInfo.code)) {
          const sizeInfo = inspectEventSize(event);
          const diag = await this._quarantineOversizedEvent(event, row, {
            httpStatus: 200,
            code: rejInfo.code,
            reason,
            sizeInfo,
            limitBytes: sizeInfo.singleBatchBytes > PORTAL_MAX_PAYLOAD_BYTES ? PORTAL_MAX_PAYLOAD_BYTES : PORTAL_MAX_EVENT_BYTES,
            limitKeys: PORTAL_MAX_EVENT_KEYS,
            source: 'http_200_rejected_id'
          });
          state.quarantinedEvents.push(diag);
        } else {
          await this.recordEventDeliveryFailure(row.id, row.operation_id, reason, { permanent: true });
        }
        state.quarantinedCount++;
      } else if (!state.failedAggregates.has(aggKey)) {
        state.failedAggregates.add(aggKey);
        const reason = rejInfo?.reason || 'Cloud gateway did not acknowledge event in accepted_ids';
        await this.recordEventDeliveryFailure(row.id, row.operation_id, reason, { permanent: false });
        state.unacceptedCount++;
      } else {
        state.heldBackCount++;
      }
    }
  }

  /**
   * Safely bisect a multi-event batch that received HTTP 400/413/422 without structured
   * rejection IDs. Executes left-to-right sequentially to preserve FIFO-per-aggregate
   * ordering, quarantines only confirmed offending events, and delivers unaffected
   * valid events without penalizing unrelated aggregates or retransmitting accepted siblings.
   */
  async _bisectRejectedBatch(
    creds,
    eventBatch,
    rowTrackingMap,
    initialStatusCode,
    initialErrorMsg,
    requestOptions = {},
    bisectOptions = {}
  ) {
    const priorDeliveredCount = Number(bisectOptions.priorDeliveredCount || 0);
    const sizeLimits = bisectOptions.sizeLimits || this._resolveSizeLimits(requestOptions);
    const sharedFailedAggregates = bisectOptions.sharedFailedAggregates instanceof Set
      ? bisectOptions.sharedFailedAggregates
      : null;

    const state = {
      deliveredRows: [],
      newlyDeliveredCount: 0,
      failedAggregates: new Set(sharedFailedAggregates ? Array.from(sharedFailedAggregates) : []),
      staleAggregates: new Set(),
      staleRows: [],
      staleEvents: [],
      pendingSingletonRejections: [],
      quarantinedEvents: [],
      heldBackCount: 0,
      quarantinedCount: 0,
      unacceptedCount: 0,
      acceptedCount: 0,
      duplicateCount: 0,
      lastRejectionStatus: initialStatusCode,
      lastRejectionError: initialErrorMsg,
      lastRejectionCode: initialStatusCode === 413 ? 'PAYLOAD_TOO_LARGE' : null,
      abortedResult: null
    };

    const markAggregateFailed = (aggKey) => {
      state.failedAggregates.add(aggKey);
      if (sharedFailedAggregates) {
        sharedFailedAggregates.add(aggKey);
      }
    };

    const hasConfirmedHealthyEndpoint = () => (state.deliveredRows.length + priorDeliveredCount) > 0;

    // Only permanently quarantine unstructured failing singletons once at least one
    // sibling event has been accepted (proving the endpoint itself is healthy and not
    // rejecting all requests due to a misconfiguration/outage).
    const commitConfirmedPendingSingletons = async () => {
      if (!hasConfirmedHealthyEndpoint() || state.pendingSingletonRejections.length === 0) {
        return;
      }
      const confirmed = state.pendingSingletonRejections.splice(0, state.pendingSingletonRejections.length);
      for (const item of confirmed) {
        if (item.statusCode === 413 || isOversizedRejectionCode(item.code)) {
          const diag = await this._quarantineOversizedEvent(item.event, item.row, {
            httpStatus: item.statusCode,
            code: item.code || 'PAYLOAD_TOO_LARGE',
            reason: item.error,
            sizeInfo: item.sizeInfo,
            limitBytes: item.limitBytes ?? sizeLimits.maxPayloadBytes,
            limitKeys: item.limitKeys ?? null,
            source: 'http_413_bisection'
          });
          state.quarantinedEvents.push(diag);
        } else {
          const subIsQuarantine = item.statusCode === 422;
          await this.recordEventDeliveryFailure(
            item.row.id,
            item.row.operation_id,
            subIsQuarantine ? `Cloud 422 Quarantine: ${item.error}` : `Permanent HTTP ${item.statusCode}: ${item.error}`,
            { permanent: true }
          );
        }
        state.quarantinedCount++;
      }
    };

    const filterEligible = (events) => {
      const eligible = [];
      for (const ev of events) {
        const row = rowTrackingMap.get(ev.event_id);
        if (!row) continue;
        const aggKey = getAggregateKey(row);
        if (state.failedAggregates.has(aggKey)) {
          state.heldBackCount++;
        } else if (state.staleAggregates.has(aggKey)) {
          state.staleRows.push(row);
        } else {
          eligible.push(ev);
        }
      }
      return eligible;
    };

    const processSlice = async (slice) => {
      if (state.abortedResult) return;
      const eligible = filterEligible(slice);
      if (eligible.length === 0) return;

      let response;
      try {
        response = await this._postBatchToEndpoint(creds, eligible, requestOptions);
      } catch (netErr) {
        const prevOnline = this._isOnline;
        this._consecutiveErrors++;
        this._lastFailureKind = 'network';
        this._setLastError(netErr.message);
        this._lastErrorAt = new Date().toISOString();
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        this._isOnline = false;
        if (prevOnline) this.emit('connectivityChange', false);
        state.abortedResult = {
          status: 'network_error',
          classification: 'transient_network_error',
          retryable: true,
          error: this._lastError,
          backoffDelayMs: this._backoffDelayMs,
          nextRetryAttemptAt: this._nextRetryAttemptAt
        };
        return;
      }

      const subStatus = Number(response && response.statusCode);
      if (response && response.body && response.body.server_time) {
        this._lastServerTime = response.body.server_time;
        this._updateClockSkew(response.body.server_time);
      }

      if (subStatus === 200 && response.body?.success) {
        const prevLen = state.deliveredRows.length;
        await this._applyStructured200BatchResult(eligible, rowTrackingMap, response.body, state);
        if (sharedFailedAggregates) {
          for (const key of state.failedAggregates) {
            sharedFailedAggregates.add(key);
          }
        }
        if (state.deliveredRows.length > prevLen) {
          state.newlyDeliveredCount += await this.markEventsDelivered(state.deliveredRows.slice(prevLen));
          await commitConfirmedPendingSingletons();
        }
        return;
      }

      if (subStatus === 409) {
        // Stale sequence conflict mid-bisection: never quarantine valid events; abort retryably
        state.abortedResult = {
          status: 'stale_conflict',
          classification: 'stale_aggregate_sequence',
          retryable: true,
          httpStatus: 409,
          staleEvents: Array.isArray(response.body?.stale_events) ? response.body.stale_events : []
        };
        return;
      }

      if (this._isProtocolDowngradeResponse(subStatus, response.body)) {
        state.abortedResult = await this._handleProtocolDowngrade(response.body, { isActiveVault: true, persist: true });
        return;
      }

      const subLifecycle = classifyHeadOfficeLifecycleResponse(subStatus, response.body);
      if (subLifecycle) {
        await this._enterLifecycleHold(subLifecycle, { style: 'short', persist: true });
        state.abortedResult = {
          status: subLifecycle.permanent ? 'revoked' : 'suspended',
          lifecycleState: subLifecycle.state,
          code: subLifecycle.code,
          error: this._lastError
        };
        return;
      }

      if (subStatus === 401 || subStatus === 403) {
        const prevOnline = this._isOnline;
        const authErrMsg = redactSensitiveError(
          String(response.body?.error || (subStatus === 401
            ? 'Invalid or rotated branch installation credentials (HTTP 401).'
            : 'Head Office denied branch synchronization request (HTTP 403).'))
        );
        this._isAuthError = true;
        this._isOnline = false;
        this._lastFailureKind = 'auth';
        this._setLastError(authErrMsg);
        this._lastErrorAt = new Date().toISOString();
        this._consecutiveErrors++;
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        await this._persistSyncState('error');
        if (prevOnline) this.emit('connectivityChange', false);
        state.abortedResult = {
          status: 'auth_error',
          classification: 'auth_error',
          retryable: false,
          httpStatus: subStatus,
          error: this._lastError,
          backoffDelayMs: this._backoffDelayMs,
          nextRetryAttemptAt: this._nextRetryAttemptAt
        };
        return;
      }

      if (subStatus === 400 || subStatus === 413 || subStatus === 422) {
        const subIsOversized = subStatus === 413;
        const subIsQuarantine = subStatus === 422;
        const subCode = response.body?.code
          ? String(response.body.code).trim()
          : (subIsOversized ? 'PAYLOAD_TOO_LARGE' : null);
        const subErr = redactSensitiveError(
          String(
            response.body?.error ||
            (subIsOversized
              ? 'Payload exceeds maximum limit (HTTP 413).'
              : (subIsQuarantine ? 'Cloud 422 Quarantine' : `Cloud permanent client rejection HTTP ${subStatus}`))
          )
        );
        state.lastRejectionStatus = subStatus;
        state.lastRejectionError = subErr;
        state.lastRejectionCode = subCode;

        const subRejectedMap = this._parseRejectedEntries(response.body?.rejected_ids, true);
        const matchedSub = eligible.filter((ev) => subRejectedMap.has(ev.event_id));
        if (matchedSub.length > 0) {
          for (const ev of eligible) {
            const row = rowTrackingMap.get(ev.event_id);
            if (!row) continue;
            const rejInfo = subRejectedMap.get(ev.event_id);
            if (!rejInfo) continue;
            const aggKey = getAggregateKey(row);
            const rowErr = rejInfo.reason || subErr;
            if (rejInfo.permanent === true) {
              markAggregateFailed(aggKey);
              if (subIsOversized || isOversizedRejectionCode(rejInfo.code)) {
                const sizeInfo = inspectEventSize(ev);
                const diag = await this._quarantineOversizedEvent(ev, row, {
                  httpStatus: subStatus,
                  code: rejInfo.code || subCode || 'PAYLOAD_TOO_LARGE',
                  reason: rowErr,
                  sizeInfo,
                  limitBytes: sizeInfo.singleBatchBytes > PORTAL_MAX_PAYLOAD_BYTES
                    ? PORTAL_MAX_PAYLOAD_BYTES
                    : PORTAL_MAX_EVENT_BYTES,
                  limitKeys: PORTAL_MAX_EVENT_KEYS,
                  source: subIsOversized ? 'http_413_bisection' : 'http_422_validation'
                });
                state.quarantinedEvents.push(diag);
              } else {
                await this.recordEventDeliveryFailure(
                  row.id,
                  row.operation_id,
                  subIsQuarantine ? `Cloud 422 Quarantine: ${rowErr}` : `Permanent HTTP ${subStatus}: ${rowErr}`,
                  { permanent: true }
                );
              }
              state.quarantinedCount++;
            } else if (!state.failedAggregates.has(aggKey)) {
              markAggregateFailed(aggKey);
              await this.recordEventDeliveryFailure(
                row.id,
                row.operation_id,
                subIsQuarantine ? `Cloud 422 Quarantine: ${rowErr}` : `Permanent HTTP ${subStatus}: ${rowErr}`,
                { permanent: false }
              );
              state.unacceptedCount++;
            } else {
              state.heldBackCount++;
            }
          }
          const remaining = eligible.filter((ev) => !subRejectedMap.has(ev.event_id));
          if (remaining.length > 0) {
            await processSlice(remaining);
          }
          return;
        }

        if (eligible.length === 1) {
          const offending = eligible[0];
          const row = rowTrackingMap.get(offending.event_id);
          if (row) {
            const aggKey = getAggregateKey(row);
            markAggregateFailed(aggKey);
            const sizeInfo = (subIsOversized || isOversizedRejectionCode(subCode))
              ? inspectEventSize(offending)
              : null;
            const localPortalViolation = sizeInfo
              ? evaluateEventLimitViolation(sizeInfo, {
                maxPayloadBytes: Number.isFinite(sizeLimits.maxPayloadBytes)
                  ? sizeLimits.maxPayloadBytes
                  : PORTAL_MAX_PAYLOAD_BYTES,
                maxEventBytes: Number.isFinite(sizeLimits.maxEventBytes)
                  ? sizeLimits.maxEventBytes
                  : PORTAL_MAX_EVENT_BYTES,
                maxEventKeys: Number.isFinite(sizeLimits.maxEventKeys)
                  ? sizeLimits.maxEventKeys
                  : PORTAL_MAX_EVENT_KEYS
              })
              : { exceeded: false };

            const confirmedImmediately = hasConfirmedHealthyEndpoint() || localPortalViolation.exceeded;
            if (confirmedImmediately) {
              if (subIsOversized || isOversizedRejectionCode(subCode)) {
                const diag = await this._quarantineOversizedEvent(offending, row, {
                  httpStatus: subStatus,
                  code: subCode || localPortalViolation.code || 'PAYLOAD_TOO_LARGE',
                  reason: subErr,
                  sizeInfo,
                  limitBytes: localPortalViolation.limitBytes ?? sizeLimits.maxPayloadBytes,
                  limitKeys: localPortalViolation.limitKeys ?? null,
                  source: subIsOversized ? 'http_413_bisection' : 'http_422_validation'
                });
                state.quarantinedEvents.push(diag);
              } else {
                await this.recordEventDeliveryFailure(
                  row.id,
                  row.operation_id,
                  subIsQuarantine ? `Cloud 422 Quarantine: ${subErr}` : `Permanent HTTP ${subStatus}: ${subErr}`,
                  { permanent: true }
                );
              }
              state.quarantinedCount++;
            } else {
              state.pendingSingletonRejections.push({
                event: offending,
                row,
                aggKey,
                statusCode: subStatus,
                code: subCode,
                error: subErr,
                sizeInfo,
                limitBytes: localPortalViolation.limitBytes ?? sizeLimits.maxPayloadBytes,
                limitKeys: localPortalViolation.limitKeys ?? null
              });
            }
          }
          return;
        }

        const mid = Math.floor(eligible.length / 2);
        await processSlice(eligible.slice(0, mid));
        await processSlice(eligible.slice(mid));
        return;
      }

      // Transient or unexpected HTTP error mid-bisection: abort without penalizing unsent rows
      this._consecutiveErrors++;
      const retryAfterMs = this._parseRetryAfterMs(response.headers);
      const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors, retryAfterMs);
      this._backoffDelayMs = backoffMs;
      this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
      this._lastFailureKind = 'http_transient';
      const errorMsg = redactSensitiveError(String(response.body?.error || `Cloud gateway HTTP ${subStatus}`));
      this._setLastError(errorMsg);
      this._lastErrorAt = new Date().toISOString();
      state.abortedResult = {
        status: 'error',
        classification: 'transient_http_error',
        retryable: true,
        httpStatus: subStatus,
        retryAfterMs,
        error: this._lastError,
        backoffDelayMs: this._backoffDelayMs,
        nextRetryAttemptAt: this._nextRetryAttemptAt
      };
    };

    const initialMid = Math.floor(eventBatch.length / 2);
    await processSlice(eventBatch.slice(0, initialMid));
    await processSlice(eventBatch.slice(initialMid));
    await commitConfirmedPendingSingletons();

    if (state.abortedResult) {
      return {
        ...state.abortedResult,
        delivered: state.newlyDeliveredCount,
        quarantined: state.quarantinedCount,
        heldBack: state.heldBackCount,
        unconfirmed: state.pendingSingletonRejections.length,
        ...(state.quarantinedEvents.length > 0 ? { quarantinedEvents: state.quarantinedEvents } : {}),
        aborted: true,
        bisected: true
      };
    }

    this._isOnline = true;
    if (state.deliveredRows.length > 0) {
      this._lastSuccessfulSyncAt = new Date().toISOString();
      this._consecutiveErrors = 0;
      this._backoffDelayMs = 0;
      this._nextRetryAttemptAt = null;
      this._lastFailureKind = null;
      this._lastError = null;
      this._lastErrorAt = null;
      this._prolongedRetryWarning = false;
      this._prolongedRetrySince = null;
      this._maxObservedAttempts = 0;
      this._lastProlongedWarnAttempts = 0;
      console.log(`✅ HeadOfficePublisher: Delivered ${state.newlyDeliveredCount} event(s) via safe batch bisection (quarantined=${state.quarantinedCount}, heldBack=${state.heldBackCount})`);
      if (Date.now() - this._lastPruneAtMs > 60 * 60 * 1000) {
        this.pruneDeliveredOutbox().catch(() => {});
      }
      const hasFailures = state.quarantinedCount > 0 || state.unacceptedCount > 0 || state.heldBackCount > 0;
      return {
        status: hasFailures ? 'partial_success' : 'success',
        delivered: state.newlyDeliveredCount,
        quarantined: state.quarantinedCount,
        heldBack: state.heldBackCount,
        acceptedCount: state.acceptedCount,
        duplicateCount: state.duplicateCount,
        ...(state.quarantinedEvents.length > 0 ? { quarantinedEvents: state.quarantinedEvents } : {}),
        bisected: true
      };
    }

    await this._persistSyncState('idle');
    const finalIsOversized = state.lastRejectionStatus === 413 || isOversizedRejectionCode(state.lastRejectionCode);
    const finalIsQuarantine = state.lastRejectionStatus === 422 || finalIsOversized;
    this._setLastError(state.lastRejectionError);
    this._lastErrorAt = new Date().toISOString();
    if (finalIsOversized) {
      this._lastFailureKind = 'payload_too_large';
    }

    if (state.quarantinedCount === 0 && state.pendingSingletonRejections.length > 0) {
      return {
        status: finalIsQuarantine ? 'quarantine_rejected' : 'permanent_rejected',
        classification: 'unconfirmed_endpoint_rejection',
        retryable: true,
        httpStatus: state.lastRejectionStatus,
        delivered: 0,
        quarantined: 0,
        heldBack: 0,
        unconfirmed: state.pendingSingletonRejections.length,
        endpointFailureSuspected: true,
        error: this._lastError,
        bisected: true
      };
    }

    return {
      status: finalIsQuarantine ? 'quarantine_rejected' : 'permanent_rejected',
      classification: finalIsOversized
        ? 'payload_too_large_quarantined'
        : (state.lastRejectionStatus === 422 ? 'quarantine_rejected' : 'permanent_client_error'),
      ...(finalIsOversized ? { code: state.lastRejectionCode || 'PAYLOAD_TOO_LARGE' } : {}),
      retryable: false,
      httpStatus: state.lastRejectionStatus,
      delivered: 0,
      quarantined: state.quarantinedCount,
      heldBack: state.heldBackCount,
      ...(state.quarantinedEvents.length > 0 ? { quarantinedEvents: state.quarantinedEvents } : {}),
      error: this._lastError,
      bisected: true
    };
  }

  /**
   * Persist transient failure backoff for the head row of each aggregate in a batch
   * while continuing exponential backoff from persisted delivery attempt counts across restarts.
   * Never transitions valid events to 'blocked'.
   */
  async _recordBatchTransientFailure(eventBatch, rowTrackingMap, {
    errorMsg,
    failureKind = 'http_transient',
    httpStatus = null,
    retryAfterMs = 0
  } = {}) {
    const headRows = [];
    const seenAggregates = new Set();
    let maxNextAttempt = 1;

    for (const event of eventBatch) {
      const row = rowTrackingMap.get(event.event_id);
      if (!row) continue;
      const aggKey = getAggregateKey(row);
      if (seenAggregates.has(aggKey)) continue;
      seenAggregates.add(aggKey);
      const nextAttempt = Math.max(1, Number(row.delivery_attempts || 0) + 1);
      if (nextAttempt > maxNextAttempt) {
        maxNextAttempt = nextAttempt;
      }
      headRows.push({ row, nextAttempt });
    }

    this._consecutiveErrors = Math.max(this._consecutiveErrors + 1, maxNextAttempt);
    const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors, retryAfterMs);
    this._backoffDelayMs = backoffMs;
    this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
    this._lastFailureKind = failureKind;
    this._setLastError(errorMsg);
    this._lastErrorAt = new Date().toISOString();

    let maxPersistedAttempts = this._consecutiveErrors;
    const prolongedOutboxIds = [];

    for (const { row } of headRows) {
      try {
        const persisted = await this.recordEventDeliveryFailure(row.id, row.operation_id, errorMsg, {
          permanent: false,
          retryDelayMs: backoffMs,
          failureKind,
          httpStatus,
          suppressProlongedEmit: true
        });
        const persistedAttempts = persisted ? Number(persisted.attempts || 0) : 0;
        if (persistedAttempts > maxPersistedAttempts) {
          maxPersistedAttempts = persistedAttempts;
        }
        if (persistedAttempts >= PROLONGED_RETRY_WARNING_THRESHOLD) {
          prolongedOutboxIds.push(Number(row.id));
        }
      } catch (_) {
        // Never allow a secondary DB error to mask transient transport handling
      }
    }

    await this._persistSyncState('error');

    if (maxPersistedAttempts >= PROLONGED_RETRY_WARNING_THRESHOLD) {
      this._recordProlongedRetryObservation({
        attempts: maxPersistedAttempts,
        affectedOutboxIds: prolongedOutboxIds,
        nextRetryAt: this._nextRetryAttemptAt,
        error: this._lastError,
        failureKind,
        httpStatus
      });
    }

    return { backoffMs, maxPersistedAttempts };
  }

  async _executeSyncOnce(batchSize, creds, specificOutboxIds, includeBackedOff = false, requestOptions = {}) {
    let eventBatch = [];
    let currentBatchInFlight = [];
    let rowTrackingMap = new Map();
    let postAttempted = false;
    let totalDelivered = 0;
    let totalQuarantined = 0;
    let totalHeldBack = 0;
    const quarantinedEvents = [];
    try {
      // 0. Schema Classification & Watermark Bootstrap Gate (fail closed):
      //    - 'pre_054': Genuine legacy schema — allow protocol v1 compatibility.
      //    - 'post_055': Require durable `watermarks_reconciled_at` matching active
      //      non-null (branchId, installationId) before publishing any operational event.
      //      HTTP 404/405/501/503/401/network failures NEVER fall back to v1.
      //    - 'post_054_incomplete', 'unknown', 'error': Fail closed, preserve pending
      //      events, schedule retry backoff, and publish ZERO operational events.
      let protocolVersion = 1;
      let watermarksBootstrapped = false;
      const wmState = await this._getWatermarkReconciliationState(creds);
      if (wmState.schemaState === 'post_054_incomplete' || wmState.schemaState === 'unknown') {
        this._consecutiveErrors++;
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        this._lastFailureKind = 'schema_incomplete';
        this._setLastError(wmState.error || 'Local sync schema is incomplete; operational publishing paused.');
        this._lastErrorAt = new Date().toISOString();
        await this._persistSyncState('error');
        return {
          status: 'schema_incomplete',
          classification: 'schema_incomplete',
          schemaState: wmState.schemaState,
          retryable: true,
          bootstrapFailed: true,
          watermarksReconciled: false,
          protocolVersion: this._activeProtocolVersion || 1,
          backoffDelayMs: this._backoffDelayMs,
          nextRetryAttemptAt: this._nextRetryAttemptAt,
          error: this._lastError
        };
      }

      if (wmState.schemaState === 'error') {
        this._consecutiveErrors++;
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        this._lastFailureKind = 'db_error';
        this._setLastError(wmState.error || 'Transient database error inspecting watermark reconciliation state.');
        this._lastErrorAt = new Date().toISOString();
        return {
          status: 'error',
          classification: 'watermark_state_db_error',
          schemaState: 'error',
          retryable: true,
          bootstrapFailed: true,
          watermarksReconciled: false,
          protocolVersion: this._activeProtocolVersion || 1,
          backoffDelayMs: this._backoffDelayMs,
          nextRetryAttemptAt: this._nextRetryAttemptAt,
          error: this._lastError
        };
      }

      if (wmState.schemaState === 'post_055') {
        if (wmState.reconciled) {
          protocolVersion = 2;
        } else {
          const bootRes = await this.reconcileWatermarks(creds, { requestOptions });
          if (bootRes.ok) {
            protocolVersion = 2;
            watermarksBootstrapped = true;
          } else {
            // Network failure, HTTP 404/405/501, transient 5xx, auth error, or revocation:
            // NEVER fall back to v1, NEVER activate v2, NEVER drop/quarantine pending events.
            return {
              ...bootRes,
              bootstrapFailed: true,
              watermarksReconciled: false,
              protocolVersion: bootRes.protocolVersion || this._activeProtocolVersion || 1
            };
          }
        }
      } else if (wmState.schemaState === 'pre_054') {
        protocolVersion = 1;
      }

      const resolvedTimezone = await this._resolveBranchTimezone();
      const baseContext = {
        branchId: creds.branchId,
        installationId: creds.installationId,
        timezone: resolvedTimezone
      };

      const loadAndMapBatch = async (targetIds, allowBackedOff, maxPages) => {
        const mappedBatch = [];
        const tracking = new Map();
        const deferredAggregates = new Set();

        for (let page = 0; page < maxPages; page++) {
          const pendingRows = await this.getPendingOutboxForHeadOffice(
            Array.isArray(targetIds) && targetIds.length > 0 ? Math.max(batchSize, targetIds.length) : batchSize,
            targetIds,
            { includeBackedOff: allowBackedOff, hasAggregateSequence: wmState.hasAggregateSequence }
          );
          if (!pendingRows || pendingRows.length === 0) {
            break;
          }

          const context = await this._buildBatchMappingContext(pendingRows, baseContext);
          const unmappedToSkip = [];
          let mappingFailuresOnPage = 0;

          for (const row of pendingRows) {
            const aggKey = getAggregateKey(row);
            if (deferredAggregates.has(aggKey)) {
              continue;
            }

            try {
              const event = mapOutboxToDomainEvent(row, context);
              if (event) {
                mappedBatch.push(event);
                tracking.set(event.event_id, row);
              } else {
                // Unmapped internal mutation; collect to mark skipped locally without inflating total_delivered_events
                unmappedToSkip.push({ outbox_id: row.id, operation_id: row.operation_id });
              }
            } catch (mapErr) {
              console.error(`⚠️ HeadOfficePublisher: Failed to map outbox row #${row.id}:`, mapErr.message);
              deferredAggregates.add(aggKey);
              mappingFailuresOnPage++;
              await this.recordEventDeliveryFailure(row.id, row.operation_id, `Mapping error: ${mapErr.message}`);
            }
          }

          if (unmappedToSkip.length > 0) {
            await this.markUnmappedEventsSkipped(unmappedToSkip);
          }

          if (mappedBatch.length > 0 || mappingFailuresOnPage > 0 || unmappedToSkip.length === 0) {
            break;
          }
        }

        return { mappedBatch, tracking };
      };

      // Map rows into canonical domain events with per-aggregate in-batch fencing.
      // When a page consists solely of unmapped internal mutations (e.g. activities/users),
      // mark them skipped and advance across bounded pages so historical operational events
      // queued behind them are reliably delivered in FIFO order without false up_to_date stalls.
      const initialMaxPages = Array.isArray(specificOutboxIds) && specificOutboxIds.length > 0 ? 1 : MAX_UNMAPPED_SKIP_PAGES;
      const initialLoaded = await loadAndMapBatch(specificOutboxIds, includeBackedOff, initialMaxPages);
      eventBatch = initialLoaded.mappedBatch;
      rowTrackingMap = initialLoaded.tracking;

      if (eventBatch.length === 0) {
        if (!includeBackedOff) {
          const backoffSummary = await this._getPersistedBackoffSummary(specificOutboxIds);
          if (backoffSummary) {
            return {
              status: 'backoff_active',
              delivered: 0,
              protocolVersion,
              watermarksReconciled: protocolVersion === 2,
              watermarksBootstrapped,
              ...backoffSummary
            };
          }
        }
        return {
          status: 'up_to_date',
          delivered: 0,
          protocolVersion,
          watermarksReconciled: protocolVersion === 2,
          watermarksBootstrapped
        };
      }

      let totalAcceptedCount = 0;
      let totalDuplicateCount = 0;
      let totalUnaccepted = 0;
      let staleRetries = 0;
      let usedSizeChunking = false;
      let usedBisection = false;
      const sendOpts = { ...requestOptions, protocolVersion };
      const sizeLimits = this._resolveSizeLimits(requestOptions);

      for (let staleAttempt = 0; staleAttempt <= MAX_STALE_RECOVERY_RETRIES; staleAttempt++) {
        const partitioned = this._partitionEventsForRequestSize(eventBatch, rowTrackingMap, sizeLimits);
        if (partitioned.sizeChunked) {
          usedSizeChunking = true;
        }

        const attemptFailedAggregates = new Set(partitioned.preFailedAggregates);
        const attemptStaleAggregates = new Set();
        const attemptStaleRows = [];
        const attemptStaleRowIdSet = new Set();
        const attemptStaleEvents = [];
        let attemptWatermarksRefreshRequired = false;
        let attemptHad409 = false;
        let attemptLast409Error = null;
        let attemptDeliveredInLoop = 0;
        let lastOversizedCode = null;
        let lastOversizedError = null;

        for (const item of partitioned.preQuarantined) {
          const diag = await this._quarantineOversizedEvent(item.event, item.row, {
            httpStatus: null,
            code: item.code,
            reason: item.reason,
            sizeInfo: item.sizeInfo,
            limitBytes: item.limitBytes,
            limitKeys: item.limitKeys,
            source: 'pre_send_limit'
          });
          quarantinedEvents.push(diag);
          totalQuarantined++;
          lastOversizedCode = diag.code;
          lastOversizedError = diag.reason;
        }
        totalHeldBack += partitioned.preHeldBack.length;

        if (partitioned.chunks.length === 0) {
          await this._persistSyncState('idle');
          const preErr = lastOversizedError || 'Oversized event quarantined before transmission.';
          this._setLastError(preErr);
          this._lastErrorAt = new Date().toISOString();
          if (totalDelivered === 0) {
            this._lastFailureKind = 'payload_too_large';
          }
          return {
            status: totalDelivered > 0 ? 'partial_success' : 'quarantine_rejected',
            classification: 'payload_too_large_quarantined',
            code: lastOversizedCode || 'PAYLOAD_TOO_LARGE',
            retryable: false,
            delivered: totalDelivered,
            quarantined: totalQuarantined,
            heldBack: totalHeldBack,
            ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
            ...(usedSizeChunking ? { sizeChunked: true } : {}),
            ...(usedBisection ? { bisected: true } : {}),
            protocolVersion,
            watermarksReconciled: protocolVersion === 2,
            watermarksBootstrapped,
            error: this._lastError
          };
        }

        const isMultiChunkAttempt = partitioned.chunks.length > 1;
        let lastPermStatus = null;
        let lastPermIsQuarantine = false;
        let lastPermIsOversized = false;
        let lastPermCode = null;
        let lastPermError = null;

        for (let chunkIdx = 0; chunkIdx < partitioned.chunks.length; chunkIdx++) {
          const rawChunk = partitioned.chunks[chunkIdx];
          const activeChunk = [];
          for (const ev of rawChunk) {
            const row = rowTrackingMap.get(ev.event_id);
            if (!row) continue;
            const aggKey = getAggregateKey(row);
            if (attemptFailedAggregates.has(aggKey)) {
              totalHeldBack++;
              continue;
            }
            if (attemptStaleAggregates.has(aggKey)) {
              if (!attemptStaleRowIdSet.has(Number(row.id))) {
                attemptStaleRowIdSet.add(Number(row.id));
                attemptStaleRows.push(row);
              }
              continue;
            }
            activeChunk.push(ev);
          }

          if (activeChunk.length === 0) {
            continue;
          }

          // Submit chunk/batch to cloud gateway
          await this._persistSyncState('syncing');
          currentBatchInFlight = activeChunk;
          postAttempted = true;
          const response = await this._postBatchToEndpoint(creds, activeChunk, sendOpts);
          postAttempted = false;
          currentBatchInFlight = [];
          const statusCode = Number(response && response.statusCode);
          if (response && response.body && response.body.server_time) {
            this._lastServerTime = response.body.server_time;
            this._updateClockSkew(response.body.server_time);
          }

          if (statusCode === 200 && response.body?.success) {
            const batchState = {
              deliveredRows: [],
              failedAggregates: new Set(),
              staleAggregates: new Set(),
              staleRows: [],
              staleEvents: [],
              quarantinedEvents: [],
              heldBackCount: 0,
              quarantinedCount: 0,
              unacceptedCount: 0,
              acceptedCount: 0,
              duplicateCount: 0
            };

            await this._applyStructured200BatchResult(activeChunk, rowTrackingMap, response.body, batchState);

            const deliveredCount = await this.markEventsDelivered(batchState.deliveredRows);
            totalDelivered += deliveredCount;
            attemptDeliveredInLoop += batchState.deliveredRows.length;
            totalQuarantined += batchState.quarantinedCount;
            totalHeldBack += batchState.heldBackCount;
            totalUnaccepted += batchState.failedAggregates.size;
            totalAcceptedCount += typeof response.body.accepted_count === 'number'
              ? response.body.accepted_count
              : batchState.acceptedCount;
            totalDuplicateCount += typeof response.body.duplicate_count === 'number'
              ? response.body.duplicate_count
              : batchState.duplicateCount;
            for (const key of batchState.failedAggregates) {
              attemptFailedAggregates.add(key);
            }
            for (const key of batchState.staleAggregates) {
              attemptStaleAggregates.add(key);
            }
            for (const row of batchState.staleRows) {
              if (!attemptStaleRowIdSet.has(Number(row.id))) {
                attemptStaleRowIdSet.add(Number(row.id));
                attemptStaleRows.push(row);
              }
            }
            if (Array.isArray(response.body.stale_events) && response.body.stale_events.length > 0) {
              attemptStaleEvents.push(...response.body.stale_events);
            }
            if (response.body.watermarks_refresh_required) {
              attemptWatermarksRefreshRequired = true;
            }
            if (batchState.quarantinedEvents.length > 0) {
              quarantinedEvents.push(...batchState.quarantinedEvents);
            }

            this._isOnline = true;
            this._protocolUpgradeRequired = false;
            this._requiredProtocolVersion = null;

            if (batchState.deliveredRows.length > 0) {
              this._lastSuccessfulSyncAt = new Date().toISOString();
              this._consecutiveErrors = 0;
              this._backoffDelayMs = 0;
              this._nextRetryAttemptAt = null;
              this._lastFailureKind = null;
              this._lastError = null;
              this._lastErrorAt = null;
              this._prolongedRetryWarning = false;
              this._prolongedRetrySince = null;
              this._maxObservedAttempts = 0;
              this._lastProlongedWarnAttempts = 0;
              console.log(`✅ HeadOfficePublisher: Delivered ${deliveredCount} event(s) to Head Office Portal`);
              if (Date.now() - this._lastPruneAtMs > 60 * 60 * 1000) {
                this.pruneDeliveredOutbox().catch(() => {});
              }
            } else {
              await this._persistSyncState('idle');
            }
            continue;
          }

          // Handle Protocol Downgrade Rejection (HTTP 403 SYNC_PROTOCOL_DOWNGRADE_REJECTED)
          // Strictly separate from credential revocation: never revokes credentials, never drops/quarantines events.
          if (this._isProtocolDowngradeResponse(statusCode, response.body)) {
            return await this._handleProtocolDowngrade(response.body, { isActiveVault: true, persist: true });
          }

          // Handle Revocation / Suspension
          const batchLifecycle = classifyHeadOfficeLifecycleResponse(statusCode, response.body);
          if (batchLifecycle) {
            await this._enterLifecycleHold(batchLifecycle, { style: 'short', persist: true });
            return {
              status: batchLifecycle.permanent ? 'revoked' : 'suspended',
              lifecycleState: batchLifecycle.state,
              code: batchLifecycle.code,
              error: this._lastError
            };
          }

          // Handle Authentication Failure (HTTP 401 or non-revocation/non-downgrade 403):
          // Pause auth state WITHOUT burning per-row retry attempts or quarantining valid outbox events.
          if (statusCode === 401 || statusCode === 403) {
            const prevOnline = this._isOnline;
            const authErrMsg = redactSensitiveError(
              String(response.body?.error || (statusCode === 401
                ? 'Invalid or rotated branch installation credentials (HTTP 401).'
                : 'Head Office denied branch synchronization request (HTTP 403).'))
            );
            this._isAuthError = true;
            this._isOnline = false;
            this._lastFailureKind = 'auth';
            this._setLastError(authErrMsg);
            this._lastErrorAt = new Date().toISOString();
            this._consecutiveErrors++;
            const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
            this._backoffDelayMs = backoffMs;
            this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
            await this._persistSyncState('error');
            if (prevOnline) {
              this.emit('connectivityChange', false);
            }
            return {
              status: 'auth_error',
              classification: 'auth_error',
              retryable: false,
              httpStatus: statusCode,
              delivered: totalDelivered,
              error: this._lastError,
              backoffDelayMs: this._backoffDelayMs,
              nextRetryAttemptAt: this._nextRetryAttemptAt
            };
          }

          // Handle HTTP 409 Stale Aggregate Sequence Conflict:
          // NEVER acknowledge, drop, or quarantine valid stale events. Reconcile authoritative
          // cloud watermarks, safely resequence outstanding outbox rows, and retry the exact same event IDs.
          if (
            statusCode === 409 ||
            String(response.body?.code || '').trim().toUpperCase() === 'STALE_SEQUENCE_CONFLICT'
          ) {
            this._isOnline = true;
            attemptHad409 = true;
            attemptLast409Error = response.body?.error || attemptLast409Error;
            const staleMap = this._parseStaleEntries(response.body?.stale_events);
            const rejectedMap = this._parseRejectedEntries(response.body?.rejected_ids, false);

            for (const event of activeChunk) {
              const row = rowTrackingMap.get(event.event_id);
              if (!row) continue;
              const aggKey = getAggregateKey(row);

              if (staleMap.has(event.event_id)) {
                attemptStaleAggregates.add(aggKey);
                if (!attemptStaleRowIdSet.has(Number(row.id))) {
                  attemptStaleRowIdSet.add(Number(row.id));
                  attemptStaleRows.push(row);
                }
                continue;
              }

              const rejInfo = rejectedMap.get(event.event_id);
              if (rejInfo && rejInfo.permanent === true) {
                attemptFailedAggregates.add(aggKey);
                const reason = rejInfo.reason || 'Cloud gateway permanently rejected invalid event';
                await this.recordEventDeliveryFailure(row.id, row.operation_id, `Permanent HTTP 409/validation: ${reason}`, { permanent: true });
                totalQuarantined++;
                continue;
              }

              // Preserve all non-permanently-rejected events for watermark reconciliation & retry
              attemptStaleAggregates.add(aggKey);
              if (!attemptStaleRowIdSet.has(Number(row.id))) {
                attemptStaleRowIdSet.add(Number(row.id));
                attemptStaleRows.push(row);
              }
            }

            if (Array.isArray(response.body?.stale_events) && response.body.stale_events.length > 0) {
              attemptStaleEvents.push(...response.body.stale_events);
            }
            continue;
          }

          // Handle Permanent Non-Retryable Rejections (HTTP 422 Quarantine, HTTP 413 Oversized, & Permanent 4xx)
          if (PERMANENT_CLIENT_ERROR_STATUSES.has(statusCode)) {
            const isOversized = statusCode === 413 || isOversizedRejectionCode(response.body?.code);
            const isQuarantine = statusCode === 422 || isOversized;
            const responseCode = response.body?.code
              ? String(response.body.code).trim()
              : (statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : null);
            const cleanPermErr = redactSensitiveError(
              String(
                response.body?.error ||
                (statusCode === 413
                  ? 'Payload exceeds maximum limit (HTTP 413).'
                  : (statusCode === 422 ? 'Cloud 422 Quarantine' : `Cloud permanent client rejection HTTP ${statusCode}`))
              )
            );

            if (statusCode === 413) {
              console.warn(`⚠️ HeadOfficePublisher: Cloud rejected payload with HTTP 413 (${responseCode || 'PAYLOAD_TOO_LARGE'}):`, cleanPermErr);
            } else if (statusCode === 422) {
              console.error(`🚨 HeadOfficePublisher: Cloud rejected batch due to PII/secret quarantine:`, cleanPermErr);
            } else {
              console.error(`🚨 HeadOfficePublisher: Cloud rejected payload permanently (${statusCode}):`, cleanPermErr);
            }

            const acceptedIds = new Set(Array.isArray(response.body?.accepted_ids) ? response.body.accepted_ids : []);
            const rejectedMap = this._parseRejectedEntries(response.body?.rejected_ids, true);
            const matchedRejectedCount = activeChunk.reduce(
              (count, ev) => count + (rejectedMap.has(ev.event_id) ? 1 : 0),
              0
            );
            const hasConfirmedRejected = matchedRejectedCount > 0;
            const isSingleEventBatch = activeChunk.length === 1;

            // Safe batch bisection for multi-event HTTP 400/413/422 responses without structured rejection IDs
            if (!hasConfirmedRejected && !isSingleEventBatch && (statusCode === 400 || statusCode === 413 || statusCode === 422)) {
              usedBisection = true;
              const bisectRes = await this._bisectRejectedBatch(
                creds,
                activeChunk,
                rowTrackingMap,
                statusCode,
                cleanPermErr,
                sendOpts,
                {
                  priorDeliveredCount: totalDelivered,
                  sizeLimits,
                  sharedFailedAggregates: attemptFailedAggregates
                }
              );

              totalDelivered += Number(bisectRes.delivered || 0);
              attemptDeliveredInLoop += Number(bisectRes.delivered || 0);
              totalQuarantined += Number(bisectRes.quarantined || 0);
              totalHeldBack += Number(bisectRes.heldBack || 0);
              totalAcceptedCount += Number(bisectRes.acceptedCount || 0);
              totalDuplicateCount += Number(bisectRes.duplicateCount || 0);
              if (Array.isArray(bisectRes.quarantinedEvents) && bisectRes.quarantinedEvents.length > 0) {
                quarantinedEvents.push(...bisectRes.quarantinedEvents);
              }

              if (!isMultiChunkAttempt && partitioned.preQuarantined.length === 0 && partitioned.preHeldBack.length === 0) {
                const { aborted, ...publicBisectRes } = bisectRes;
                return publicBisectRes;
              }

              if (bisectRes.aborted || bisectRes.endpointFailureSuspected) {
                const { aborted, ...publicBisectRes } = bisectRes;
                return {
                  ...publicBisectRes,
                  delivered: totalDelivered,
                  quarantined: totalQuarantined,
                  heldBack: totalHeldBack,
                  ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
                  ...(usedSizeChunking ? { sizeChunked: true } : {}),
                  bisected: true
                };
              }

              if (bisectRes.delivered === 0) {
                lastPermStatus = bisectRes.httpStatus || statusCode;
                lastPermIsOversized = lastPermStatus === 413 || isOversized;
                lastPermIsQuarantine = lastPermStatus === 422 || lastPermIsOversized;
                lastPermCode = bisectRes.code || responseCode;
                lastPermError = bisectRes.error || cleanPermErr;
              }
              continue;
            }

            const deliveredRows = [];
            const failedAggregates = new Set();
            let quarantinedCount = 0;
            let heldBackCount = 0;

            for (const event of activeChunk) {
              const row = rowTrackingMap.get(event.event_id);
              if (!row) continue;
              const aggKey = getAggregateKey(row);

              if (acceptedIds.has(event.event_id)) {
                deliveredRows.push({ outbox_id: row.id, operation_id: row.operation_id });
                continue;
              }

              if (hasConfirmedRejected) {
                const rejInfo = rejectedMap.get(event.event_id);
                if (!rejInfo) continue;
                const rowErr = rejInfo.reason || cleanPermErr;
                if (rejInfo.permanent === true) {
                  failedAggregates.add(aggKey);
                  attemptFailedAggregates.add(aggKey);
                  if (isOversized || isOversizedRejectionCode(rejInfo.code)) {
                    const sizeInfo = inspectEventSize(event);
                    const diag = await this._quarantineOversizedEvent(event, row, {
                      httpStatus: statusCode,
                      code: rejInfo.code || responseCode || 'PAYLOAD_TOO_LARGE',
                      reason: rowErr,
                      sizeInfo,
                      limitBytes: sizeInfo.singleBatchBytes > PORTAL_MAX_PAYLOAD_BYTES
                        ? PORTAL_MAX_PAYLOAD_BYTES
                        : PORTAL_MAX_EVENT_BYTES,
                      limitKeys: PORTAL_MAX_EVENT_KEYS,
                      source: statusCode === 413 ? 'http_413_singleton' : 'http_422_validation'
                    });
                    quarantinedEvents.push(diag);
                  } else {
                    await this.recordEventDeliveryFailure(
                      row.id,
                      row.operation_id,
                      statusCode === 422 ? `Cloud 422 Quarantine: ${rowErr}` : `Permanent HTTP ${statusCode}: ${rowErr}`,
                      { permanent: true }
                    );
                  }
                  quarantinedCount++;
                } else if (!failedAggregates.has(aggKey)) {
                  failedAggregates.add(aggKey);
                  attemptFailedAggregates.add(aggKey);
                  await this.recordEventDeliveryFailure(
                    row.id,
                    row.operation_id,
                    statusCode === 422 ? `Cloud 422 Quarantine: ${rowErr}` : `Permanent HTTP ${statusCode}: ${rowErr}`,
                    { permanent: false }
                  );
                } else {
                  heldBackCount++;
                }
              } else if (isSingleEventBatch) {
                failedAggregates.add(aggKey);
                attemptFailedAggregates.add(aggKey);
                if (isOversized) {
                  const sizeInfo = inspectEventSize(event);
                  const localViolation = evaluateEventLimitViolation(sizeInfo, {
                    maxPayloadBytes: Number.isFinite(sizeLimits.maxPayloadBytes)
                      ? sizeLimits.maxPayloadBytes
                      : PORTAL_MAX_PAYLOAD_BYTES,
                    maxEventBytes: Number.isFinite(sizeLimits.maxEventBytes)
                      ? sizeLimits.maxEventBytes
                      : PORTAL_MAX_EVENT_BYTES,
                    maxEventKeys: Number.isFinite(sizeLimits.maxEventKeys)
                      ? sizeLimits.maxEventKeys
                      : PORTAL_MAX_EVENT_KEYS
                  });
                  const diag = await this._quarantineOversizedEvent(event, row, {
                    httpStatus: statusCode,
                    code: responseCode || localViolation.code || 'PAYLOAD_TOO_LARGE',
                    reason: cleanPermErr,
                    sizeInfo,
                    limitBytes: localViolation.limitBytes ?? sizeLimits.maxPayloadBytes,
                    limitKeys: localViolation.limitKeys ?? null,
                    source: statusCode === 413 ? 'http_413_singleton' : 'http_422_validation'
                  });
                  quarantinedEvents.push(diag);
                } else {
                  await this.recordEventDeliveryFailure(
                    row.id,
                    row.operation_id,
                    statusCode === 422 ? `Cloud 422 Quarantine: ${cleanPermErr}` : `Permanent HTTP ${statusCode}: ${cleanPermErr}`,
                    { permanent: true }
                  );
                }
                quarantinedCount++;
              } else {
                if (failedAggregates.has(aggKey)) {
                  heldBackCount++;
                  continue;
                }
                failedAggregates.add(aggKey);
                attemptFailedAggregates.add(aggKey);
                await this.recordEventDeliveryFailure(
                  row.id,
                  row.operation_id,
                  statusCode === 422 ? `Cloud 422 Quarantine: ${cleanPermErr}` : `Permanent HTTP ${statusCode}: ${cleanPermErr}`,
                  { permanent: false }
                );
              }
            }

            const deliveredCount = deliveredRows.length > 0 ? await this.markEventsDelivered(deliveredRows) : 0;
            totalDelivered += deliveredCount;
            attemptDeliveredInLoop += deliveredRows.length;
            totalQuarantined += quarantinedCount;
            totalHeldBack += heldBackCount;

            // Gateway responded and healthy aggregates must not be stalled behind global outage backoff
            this._isOnline = true;
            this._setLastError(cleanPermErr);
            this._lastErrorAt = new Date().toISOString();
            if (isOversized && totalDelivered === 0) {
              this._lastFailureKind = 'payload_too_large';
            }

            lastPermStatus = statusCode;
            lastPermIsQuarantine = isQuarantine;
            lastPermIsOversized = isOversized;
            lastPermCode = responseCode;
            lastPermError = cleanPermErr;

            if (!isMultiChunkAttempt && partitioned.preQuarantined.length === 0) {
              return {
                status: isQuarantine ? 'quarantine_rejected' : 'permanent_rejected',
                classification: isOversized
                  ? 'payload_too_large_quarantined'
                  : (statusCode === 422 ? 'quarantine_rejected' : 'permanent_client_error'),
                ...(isOversized ? { code: responseCode || 'PAYLOAD_TOO_LARGE' } : {}),
                retryable: false,
                httpStatus: statusCode,
                delivered: totalDelivered,
                quarantined: totalQuarantined,
                heldBack: totalHeldBack,
                ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
                error: this._lastError
              };
            }
            continue;
          }

          // Transient / Retryable Failure (HTTP 5xx, 429, 408, etc.)
          const retryAfterMs = this._parseRetryAfterMs(response.headers);
          const errorMsg = redactSensitiveError(String(response.body?.error || `Cloud gateway HTTP ${statusCode}`));
          await this._recordBatchTransientFailure(activeChunk, rowTrackingMap, {
            errorMsg,
            failureKind: 'http_transient',
            httpStatus: statusCode,
            retryAfterMs
          });

          return {
            status: 'error',
            classification: 'transient_http_error',
            retryable: true,
            httpStatus: statusCode,
            retryAfterMs,
            delivered: totalDelivered,
            quarantined: totalQuarantined,
            heldBack: totalHeldBack,
            ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
            ...(usedSizeChunking ? { sizeChunked: true } : {}),
            ...(usedBisection ? { bisected: true } : {}),
            error: this._lastError,
            backoffDelayMs: this._backoffDelayMs,
            nextRetryAttemptAt: this._nextRetryAttemptAt,
            prolongedRetryWarning: this._prolongedRetryWarning
          };
        }

        // Handle Portal stale_events / HTTP 409 collected across chunk(s) without acknowledging,
        // dropping, or quarantining valid stale events: reconcile watermarks and retry same event IDs.
        const hasStaleEvents =
          attemptHad409 ||
          attemptStaleRows.length > 0 ||
          attemptWatermarksRefreshRequired ||
          attemptStaleEvents.length > 0;

        if (hasStaleEvents) {
          const extraWatermarks = extractWatermarksFromStaleEvents(attemptStaleEvents);
          const recRes = await this.reconcileWatermarks(creds, {
            force: true,
            extraWatermarks,
            requestOptions
          });
          if (!recRes.ok) {
            return {
              status: totalDelivered > 0 ? 'partial_success' : (recRes.status || 'error'),
              classification: recRes.classification || 'stale_reconcile_failed',
              ...(attemptHad409 ? { httpStatus: 409, staleConflict: true } : {}),
              retryable: true,
              delivered: totalDelivered,
              quarantined: totalQuarantined,
              heldBack: totalHeldBack,
              staleCount: attemptStaleRows.length,
              staleRetries,
              protocolVersion,
              watermarksReconciled: protocolVersion === 2,
              watermarksBootstrapped,
              error: recRes.error || this._lastError
            };
          }

          if (recRes.protocolVersion === 2) {
            protocolVersion = 2;
            sendOpts.protocolVersion = 2;
          }

          if (staleAttempt < MAX_STALE_RECOVERY_RETRIES && attemptStaleRows.length > 0) {
            const retryIds = Array.from(new Set(attemptStaleRows.map((r) => Number(r.id)).filter((id) => Number.isSafeInteger(id) && id > 0)));
            const reloaded = await loadAndMapBatch(retryIds, true, 1);
            if (reloaded.mappedBatch.length > 0) {
              eventBatch = reloaded.mappedBatch;
              rowTrackingMap = reloaded.tracking;
              staleRetries++;
              continue;
            }
          }

          if (attemptStaleRows.length > 0) {
            const staleHeadMap = new Map();
            const staleEventsForBackoff = [];
            for (const row of attemptStaleRows) {
              staleHeadMap.set(row.operation_id, row);
              staleEventsForBackoff.push({ event_id: row.operation_id });
            }
            const staleErrMsg = attemptHad409
              ? redactSensitiveError(String(attemptLast409Error || 'Stale aggregate sequence conflict (HTTP 409); watermarks reconciled and retry scheduled.'))
              : 'Cloud watermark advanced during stale-sequence recovery; retry scheduled.';
            await this._recordBatchTransientFailure(staleEventsForBackoff, staleHeadMap, {
              errorMsg: staleErrMsg,
              failureKind: 'stale_sequence',
              httpStatus: attemptHad409 ? 409 : 200
            });
            return {
              status: (totalDelivered > 0 && !attemptHad409) ? 'partial_success' : 'stale_conflict',
              classification: 'stale_aggregate_sequence',
              ...(attemptHad409 ? { httpStatus: 409 } : {}),
              retryable: true,
              delivered: totalDelivered,
              heldBack: totalHeldBack,
              quarantined: totalQuarantined,
              staleCount: attemptStaleRows.length,
              staleRetries,
              acceptedCount: totalAcceptedCount,
              duplicateCount: totalDuplicateCount,
              protocolVersion,
              watermarksReconciled: protocolVersion === 2,
              watermarksBootstrapped,
              ...(attemptHad409 ? { error: this._lastError, backoffDelayMs: this._backoffDelayMs, nextRetryAttemptAt: this._nextRetryAttemptAt } : {})
            };
          }
        }

        if (totalDelivered === 0 && lastPermStatus !== null) {
          return {
            status: lastPermIsQuarantine ? 'quarantine_rejected' : 'permanent_rejected',
            classification: lastPermIsOversized
              ? 'payload_too_large_quarantined'
              : (lastPermStatus === 422 ? 'quarantine_rejected' : 'permanent_client_error'),
            ...(lastPermIsOversized ? { code: lastPermCode || 'PAYLOAD_TOO_LARGE' } : {}),
            retryable: false,
            httpStatus: lastPermStatus,
            delivered: 0,
            quarantined: totalQuarantined,
            heldBack: totalHeldBack,
            ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
            ...(usedSizeChunking ? { sizeChunked: true } : {}),
            ...(usedBisection ? { bisected: true } : {}),
            error: lastPermError || this._lastError
          };
        }

        if (totalUnaccepted > 0 && totalDelivered === 0 && attemptDeliveredInLoop === 0) {
          return {
            status: 'partial_failure',
            delivered: 0,
            heldBack: totalHeldBack,
            quarantined: totalQuarantined,
            unaccepted: totalUnaccepted,
            staleRetries,
            ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
            ...(usedSizeChunking ? { sizeChunked: true } : {}),
            ...(usedBisection ? { bisected: true } : {}),
            protocolVersion,
            watermarksReconciled: protocolVersion === 2,
            watermarksBootstrapped
          };
        }

        return {
          status: (totalUnaccepted > 0 || totalQuarantined > 0 || totalHeldBack > 0) ? 'partial_success' : 'success',
          delivered: totalDelivered,
          heldBack: totalHeldBack,
          quarantined: totalQuarantined,
          acceptedCount: totalAcceptedCount,
          duplicateCount: totalDuplicateCount,
          staleRetries,
          ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
          ...(usedSizeChunking ? { sizeChunked: true } : {}),
          ...(usedBisection ? { bisected: true } : {}),
          protocolVersion,
          watermarksReconciled: protocolVersion === 2,
          watermarksBootstrapped
        };
      }
    } catch (err) {
      const prevOnline = this._isOnline;
      const isTimeout = isTimeoutError(err);
      const errorMsg = redactSensitiveError(String(err?.message || (isTimeout ? 'Connection timed out' : 'Network unreachable')));
      const failedBatch = currentBatchInFlight.length > 0 ? currentBatchInFlight : eventBatch;

      if (postAttempted && failedBatch.length > 0) {
        await this._recordBatchTransientFailure(failedBatch, rowTrackingMap, {
          errorMsg,
          failureKind: 'network',
          httpStatus: null,
          retryAfterMs: 0
        });
      } else {
        this._consecutiveErrors++;
        this._lastFailureKind = 'network';
        this._setLastError(errorMsg);
        this._lastErrorAt = new Date().toISOString();
        const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
        this._backoffDelayMs = backoffMs;
        this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
        if (this._consecutiveErrors >= PROLONGED_RETRY_WARNING_THRESHOLD) {
          this._recordProlongedRetryObservation({
            attempts: this._consecutiveErrors,
            nextRetryAt: this._nextRetryAttemptAt,
            error: this._lastError,
            failureKind: 'network'
          });
        }
      }

      this._isOnline = false;
      if (prevOnline) {
        this.emit('connectivityChange', false);
      }
      return {
        status: 'network_error',
        classification: 'transient_network_error',
        isTimeout,
        retryable: true,
        delivered: totalDelivered,
        quarantined: totalQuarantined,
        heldBack: totalHeldBack,
        ...(quarantinedEvents.length > 0 ? { quarantinedEvents } : {}),
        error: this._lastError,
        backoffDelayMs: this._backoffDelayMs,
        nextRetryAttemptAt: this._nextRetryAttemptAt,
        prolongedRetryWarning: this._prolongedRetryWarning
      };
    }
  }

  /**
   * Internal HTTPS POST dispatcher hardened with SSRF, DNS-rebinding, TLS, and redirect protections.
   * Sends `x-sync-protocol-version: 2` ONLY when explicitly requested after durable watermark reconciliation.
   */
  _postBatchToEndpoint(creds, events, requestOptions = {}) {
    if (this._isRevokedCredential(creds)) {
      // Never transmit a credential Head Office permanently revoked.
      return Promise.resolve({
        statusCode: 403,
        localRefusal: true,
        body: {
          success: false,
          code: 'INSTALLATION_REVOKED',
          error: 'Installation credential was permanently revoked by Head Office (refused locally).'
        }
      });
    }
    const protocolVersion = Number(requestOptions && requestOptions.protocolVersion) === 2 ? 2 : 1;
    const sanitizedEvents = Array.isArray(events)
      ? events.map((ev) => sanitizeDomainEvent(ev))
      : events;
    // Heartbeats (empty batches) may carry a UI activity snapshot using the
    // gateway's object envelope `{ events: [], ui_activity }`. Gateways that predate
    // ui_activity ignore the extra field. Event batches are always plain arrays.
    const uiActivity = requestOptions && requestOptions.uiActivity;
    const body = (Array.isArray(sanitizedEvents) && sanitizedEvents.length === 0 &&
      uiActivity && typeof uiActivity === 'object')
      ? { events: [], ui_activity: uiActivity }
      : sanitizedEvents;
    return requestJsonWithSecurity(creds.endpoint, {
      method: 'POST',
      headers: {
        'x-branch-key': creds.apiKey,
        'x-sync-protocol-version': String(protocolVersion)
      },
      body,
      timeoutMs: requestOptions.timeoutMs || 15000,
      lookup: requestOptions.lookup,
      ca: requestOptions.ca,
      allowTestLoopback: requestOptions.allowTestLoopback,
      allowDiscoveredSupabaseHost: Boolean(creds.discoveredViaPortal || requestOptions.allowDiscoveredSupabaseHost),
      forceProduction: requestOptions.forceProduction
    });
  }

  /**
   * Safe status report (never exposes raw API keys)
   */
  getStatus() {
    let credsMasked = null;
    try {
      if (branchVault.hasCredentials()) {
        const creds = branchVault.getCredentials();
        credsMasked = {
          installationId: creds.installationId,
          branchId: creds.branchId,
          apiKey: branchVault.maskSecret(creds.apiKey),
          endpoint: creds.endpoint
        };
      }
    } catch (_) { }

    return {
      configured: Boolean(credsMasked),
      isRunning: this.isRunning,
      osKillSwitchActive: isOsKillSwitchActive(),
      durablePauseActive: typeof branchVault.hasDurablePauseIntent === 'function' ? branchVault.hasDurablePauseIntent() : false,
      policyBlocked: this._policyBlocked || isOsKillSwitchActive(),
      policyPauseReason: isOsKillSwitchActive() ? 'os_disabled' : this._policyPauseReason,
      isOnline: this._isOnline,
      isSyncing: this._isSyncing,
      isRevoked: this._isRevoked,
      isSuspended: this._isSuspended,
      isPermanentlyRevoked: this._isPermanentlyRevoked,
      lifecycleState: this._lifecycleState,
      lifecycleCode: this._lifecycleCode,
      lifecycleChangedAt: this._lifecycleChangedAt,
      isAuthError: this._isAuthError,
      isProtocolUpgradeRequired: this._protocolUpgradeRequired,
      protocolUpgradeRequired: this._protocolUpgradeRequired,
      requiredProtocolVersion: this._requiredProtocolVersion,
      activeProtocolVersion: this._activeProtocolVersion,
      watermarksReconciledAt: this._watermarksReconciledAt,
      watermarksReconciled: Boolean(this._watermarksReconciledAt),
      lastError: this._lastError,
      lastErrorAt: this._lastErrorAt,
      lastFailureKind: this._lastFailureKind,
      lastSyncAttemptAt: this._lastSyncAttemptAt,
      lastSuccessfulSyncAt: this._lastSuccessfulSyncAt,
      lastHeartbeatAt: this._lastHeartbeatAt,
      lastServerTime: this._lastServerTime,
      clockSkewSeconds: this._clockSkewSeconds,
      clockSkewWarning: this._clockSkewWarning,
      consecutiveErrors: this._consecutiveErrors,
      backoffDelayMs: this._backoffDelayMs || 0,
      nextRetryAttemptAt: this._nextRetryAttemptAt,
      prolongedRetryWarning: this._prolongedRetryWarning,
      prolongedRetrySince: this._prolongedRetrySince,
      prolongedRetryThreshold: PROLONGED_RETRY_WARNING_THRESHOLD,
      recentOversizedQuarantines: this._recentOversizedQuarantines.slice(),
      credentials: credsMasked
    };
  }

  /**
   * Detailed diagnostic report including live database outbox stats
   */
  async getDiagnostics() {
    this._ensurePool();
    const base = this.getStatus();
    let outboxStats = {
      pendingCount: 0,
      deliveredCount: 0,
      failedCount: 0,
      blockedCount: 0,
      retryingCount: 0,
      prolongedRetryCount: 0,
      maxPendingAttempts: 0,
      oldestProlongedAttemptAt: null,
      earliestNextRetryAt: null,
      totalDeliveredEvents: 0,
      lastDeliveredOutboxId: 0,
      lastSyncAt: null,
      syncState: 'idle'
    };

    if (this._pool) {
      try {
        const { rows: pendingRows } = await this._pool.query(`
          SELECT COUNT(*) AS count
          FROM sync_outbox o
          LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
          WHERE d.status IS NULL OR d.status = 'pending'
        `);
        const { rows: deliveredRows } = await this._pool.query(
          "SELECT COUNT(*) AS count FROM head_office_sync_delivery WHERE status = 'delivered'"
        );
        const { rows: failedRows } = await this._pool.query(
          "SELECT COUNT(*) AS count FROM head_office_sync_delivery WHERE status = 'failed'"
        );
        const { rows: blockedRows } = await this._pool.query(
          "SELECT COUNT(*) AS count FROM head_office_sync_delivery WHERE status = 'blocked'"
        );
        let retryStats = {};
        try {
          const { rows: retryRows } = await this._pool.query(
            `SELECT
               COUNT(*) FILTER (WHERE attempts > 0)::int AS retrying_count,
               COUNT(*) FILTER (WHERE attempts >= $1)::int AS prolonged_retry_count,
               COALESCE(MAX(attempts), 0)::int AS max_pending_attempts,
               MIN(last_attempt_at) FILTER (WHERE attempts >= $1) AS oldest_prolonged_attempt_at,
               MIN(next_retry_at) FILTER (WHERE next_retry_at > NOW()) AS earliest_next_retry_at
             FROM head_office_sync_delivery
             WHERE status = 'pending'`,
            [PROLONGED_RETRY_WARNING_THRESHOLD]
          );
          retryStats = (retryRows && retryRows[0]) || {};
        } catch (_) {
          retryStats = {};
        }
        const { rows: progressRows } = await this._pool.query(
          "SELECT * FROM head_office_sync_progress WHERE id = 1"
        );
        const progress = progressRows[0] || {};
        outboxStats = {
          pendingCount: parseInt(pendingRows[0]?.count || 0, 10),
          deliveredCount: parseInt(deliveredRows[0]?.count || 0, 10),
          failedCount: parseInt(failedRows[0]?.count || 0, 10),
          blockedCount: parseInt(blockedRows[0]?.count || 0, 10),
          retryingCount: parseInt(retryStats.retrying_count || 0, 10),
          prolongedRetryCount: parseInt(retryStats.prolonged_retry_count || 0, 10),
          maxPendingAttempts: parseInt(retryStats.max_pending_attempts || 0, 10),
          oldestProlongedAttemptAt: retryStats.oldest_prolonged_attempt_at || null,
          earliestNextRetryAt: retryStats.earliest_next_retry_at || null,
          totalDeliveredEvents: parseInt(progress?.total_delivered_events || 0, 10),
          lastDeliveredOutboxId: parseInt(progress?.last_delivered_outbox_id || 0, 10),
          lastSyncAt: progress?.last_sync_at || null,
          syncState: progress?.sync_state || 'idle',
          watermarksReconciledAt: progress?.watermarks_reconciled_at
            ? new Date(progress.watermarks_reconciled_at).toISOString()
            : null,
          syncProtocolVersion: parseInt(progress?.sync_protocol_version || 1, 10),
          requiredProtocolVersion: progress?.required_protocol_version != null
            ? parseInt(progress.required_protocol_version, 10)
            : null
        };
      } catch (_) { }
    }

    const persistedReconciledAt = outboxStats.watermarksReconciledAt || base.watermarksReconciledAt || null;
    const persistedProtocolVersion = outboxStats.syncProtocolVersion || base.activeProtocolVersion || 1;
    const persistedRequiredVersion = outboxStats.requiredProtocolVersion ?? base.requiredProtocolVersion ?? null;
    const upgradeRequired = Boolean(
      base.isProtocolUpgradeRequired ||
      (outboxStats.syncState === 'upgrade_required' && (!persistedRequiredVersion || persistedRequiredVersion > persistedProtocolVersion))
    );

    return {
      ...base,
      isProtocolUpgradeRequired: upgradeRequired,
      protocolUpgradeRequired: upgradeRequired,
      requiredProtocolVersion: persistedRequiredVersion,
      activeProtocolVersion: persistedReconciledAt ? Math.max(2, persistedProtocolVersion) : persistedProtocolVersion,
      watermarksReconciledAt: persistedReconciledAt,
      watermarksReconciled: Boolean(persistedReconciledAt),
      prolongedRetryWarning: Boolean(base.prolongedRetryWarning || outboxStats.prolongedRetryCount > 0),
      outboxStats
    };
  }
}

// Singleton export
const headOfficeSyncPublisher = new HeadOfficeSyncPublisher();
module.exports = headOfficeSyncPublisher;
module.exports.HeadOfficeSyncPublisher = HeadOfficeSyncPublisher;
module.exports.MAX_BACKOFF_MS = MAX_BACKOFF_MS;
module.exports.MAX_STALE_RECOVERY_RETRIES = MAX_STALE_RECOVERY_RETRIES;
module.exports.PROLONGED_RETRY_WARNING_THRESHOLD = PROLONGED_RETRY_WARNING_THRESHOLD;
module.exports.PORTAL_MAX_PAYLOAD_BYTES = PORTAL_MAX_PAYLOAD_BYTES;
module.exports.DEFAULT_MAX_REQUEST_BYTES = DEFAULT_MAX_REQUEST_BYTES;
module.exports.PORTAL_MAX_BATCH_EVENTS = PORTAL_MAX_BATCH_EVENTS;
module.exports.PORTAL_MAX_EVENT_BYTES = PORTAL_MAX_EVENT_BYTES;
module.exports.PORTAL_MAX_EVENT_KEYS = PORTAL_MAX_EVENT_KEYS;
module.exports.countJsonKeys = countJsonKeys;
module.exports.inspectEventSize = inspectEventSize;
module.exports.measureSerializedBatchBytes = measureSerializedBatchBytes;
module.exports.normalizeWatermarkPayload = normalizeWatermarkPayload;
module.exports.extractWatermarksFromStaleEvents = extractWatermarksFromStaleEvents;
module.exports.isCloudSyncDisabled = isCloudSyncDisabled;
module.exports.evaluateCloudSyncStartupPolicy = evaluateCloudSyncStartupPolicy;
module.exports.classifyHeadOfficeLifecycleResponse = classifyHeadOfficeLifecycleResponse;
module.exports.setEnvProvenance = setEnvProvenance;
module.exports.updateDotenvDisableFlag = updateDotenvDisableFlag;
module.exports.isOsKillSwitchActive = isOsKillSwitchActive;
module.exports.getEnvProvenance = getEnvProvenance;
module.exports.resetEnvProvenance = resetEnvProvenance;
