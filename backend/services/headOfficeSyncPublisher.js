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
const { mapOutboxToDomainEvent, sanitizePayload } = require('./branchEventMapper');
const {
  requestJsonWithSecurity,
  redactSensitiveError
} = require('../utils/headOfficeUrlValidator');

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_PROBE_INTERVAL_MS = 10000;
const MAX_BACKOFF_MS = 300000;
const MAX_RETRY_ATTEMPTS = 10;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Non-retryable client contract / validation / quarantine HTTP statuses (excluding 401/403 auth & 408/429 transient)
const PERMANENT_CLIENT_ERROR_STATUSES = new Set([400, 404, 405, 406, 409, 410, 411, 412, 413, 414, 415, 416, 417, 422, 426, 428, 431, 451]);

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

function canonicalizeEntityType(entityType) {
  const normalized = String(entityType || '').trim().toLowerCase();
  return CANONICAL_ENTITY_MAP[normalized] || normalized;
}

function getAggregateKey(row) {
  if (!row) return 'unknown:null';
  const entity = canonicalizeEntityType(row.entity_type);
  const entityId = row.entity_id == null ? 'null' : String(row.entity_id).trim();
  return `${entity}:${entityId}`;
}

function canonicalEntitySqlExpr(alias) {
  return `
    CASE
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('ticket', 'tickets') THEN 'ticket'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('counter', 'counters', 'counter_heartbeat') THEN 'counter'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('feedback', 'feedbacks') THEN 'feedback'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('feedback_submission', 'feedback_complaint') THEN 'feedback_submission'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) = 'feedback_questionnaire' THEN 'feedback_questionnaire'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('department', 'departments') THEN 'department'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('user', 'users') THEN 'user'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('dispenser', 'dispensers') THEN 'dispenser'
      WHEN LOWER(COALESCE(${alias}.entity_type, '')) IN ('display', 'displays') THEN 'display'
      ELSE LOWER(COALESCE(${alias}.entity_type, ''))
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
    this._isAuthError = false;
    this._isStopping = false;
    this._isShuttingDown = false;
    this._lifecycleEpoch = 0;
    this._lastError = null;
    this._lastSyncAttemptAt = null;
    this._lastSuccessfulSyncAt = null;
    this._lastHeartbeatAt = null;
    this._lastServerTime = null;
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

  clearRevocationState() {
    this._isRevoked = false;
    this._isSuspended = false;
    this._isAuthError = false;
    this._lastError = null;
    this._lastErrorAt = null;
    this._lastFailureKind = null;
    this._consecutiveErrors = 0;
    this._backoffDelayMs = 0;
    this._nextRetryAttemptAt = null;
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
    return Math.min(MAX_BACKOFF_MS, Math.max(minFloorMs, jittered));
  }

  _parseRetryAfterMs(headers) {
    if (!headers || typeof headers !== 'object') return 0;
    const raw = headers['retry-after'] ?? headers['Retry-After'];
    if (raw === undefined || raw === null) return 0;
    const asSeconds = Number(raw);
    if (Number.isFinite(asSeconds) && asSeconds >= 0) {
      return Math.min(MAX_BACKOFF_MS, Math.floor(asSeconds * 1000));
    }
    const parsedDate = Date.parse(String(raw));
    if (Number.isFinite(parsedDate)) {
      return Math.min(MAX_BACKOFF_MS, Math.max(0, parsedDate - Date.now()));
    }
    return 0;
  }

  async _getEarliestRetryDelayMs() {
    const now = Date.now();
    if (this._nextRetryAttemptAt) {
      const retryAtMs = Date.parse(this._nextRetryAttemptAt);
      if (Number.isFinite(retryAtMs) && retryAtMs > now) {
        return Math.min(MAX_BACKOFF_MS, Math.max(50, retryAtMs - now));
      }
    }

    this._ensurePool();
    if (!this._pool) {
      return this._intervalMs;
    }

    try {
      const { rows } = await this._pool.query(`
        SELECT
          EXISTS (
            SELECT 1
            FROM sync_outbox o
            LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
            WHERE (d.status IS NULL OR (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= NOW())))
              AND (d.status IS NULL OR d.status NOT IN ('blocked', 'failed', 'delivered'))
          ) AS has_immediately_eligible,
          (
            SELECT FLOOR(EXTRACT(EPOCH FROM (MIN(d.next_retry_at) - NOW())) * 1000)::bigint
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
        return Math.min(MAX_BACKOFF_MS, Math.max(this._intervalMs, earliestMs));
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
      process.env.QMS_DISABLE_CLOUD_SYNC === '1'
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
        delayMs = Math.min(MAX_BACKOFF_MS, Math.max(50, retryAtMs - Date.now()));
      }
    }

    this._syncTimer = setTimeout(async () => {
      if (
        runEpoch !== this._lifecycleEpoch ||
        this._isStopping ||
        this._isShuttingDown ||
        process.env.QMS_DISABLE_CLOUD_SYNC === '1'
      ) {
        return;
      }

      try {
        if (this._isOnline && !this._isSyncing && !this._isRevoked) {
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
          process.env.QMS_DISABLE_CLOUD_SYNC !== '1' &&
          this._probeTimer !== null
        ) {
          const nextDelay = await this._getEarliestRetryDelayMs();
          if (
            runEpoch === this._lifecycleEpoch &&
            !this._isStopping &&
            !this._isShuttingDown &&
            !this._isRevoked &&
            process.env.QMS_DISABLE_CLOUD_SYNC !== '1' &&
            this._probeTimer !== null
          ) {
            this._scheduleNextSync(runEpoch, nextDelay);
          }
        }
      }
    }, delayMs);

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
    if (process.env.QMS_DISABLE_CLOUD_SYNC === '1') {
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
          process.env.QMS_DISABLE_CLOUD_SYNC === '1'
        ) {
          return;
        }
        if (online && !this._isRevoked && !this._isSyncing) {
          this.syncOnce().then(() => {
            if (
              runEpoch === this._lifecycleEpoch &&
              !this._isStopping &&
              !this._isShuttingDown &&
              this._probeTimer !== null &&
              this._nextRetryAttemptAt
            ) {
              this._scheduleNextSync(runEpoch);
            }
          }).catch((err) => {
            this._setLastError(err.message);
          });
        }
      }).catch((err) => {
        this._setLastError(err.message);
      });
    }

    // Periodic connectivity probe
    if (this._probeTimer) clearInterval(this._probeTimer);
    this._probeTimer = setInterval(async () => {
      if (
        runEpoch !== this._lifecycleEpoch ||
        this._isStopping ||
        this._isShuttingDown ||
        process.env.QMS_DISABLE_CLOUD_SYNC === '1'
      ) {
        return;
      }

      const wasOnline = this._isOnline;
      const isNowOnline = await this.checkConnectivity().catch(() => false);
      if (
        runEpoch !== this._lifecycleEpoch ||
        this._isStopping ||
        this._isShuttingDown ||
        process.env.QMS_DISABLE_CLOUD_SYNC === '1'
      ) {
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
    }, DEFAULT_PROBE_INTERVAL_MS);

    // Periodic sync loop honoring retry backoff windows
    this._scheduleNextSync(runEpoch);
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
      clearInterval(this._probeTimer);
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
    if (process.env.QMS_DISABLE_CLOUD_SYNC === '1') return;
    if (!this.isConfigured() || this._isRevoked || this._isShuttingDown) return;

    if (!this._syncTimer && !this._probeTimer) {
      this.start(this._intervalMs, { skipInitialSync: true });
    }

    const runEpoch = this._lifecycleEpoch;
    if (this._immediateTimer) return; // Coalesce within 40ms window

    this._immediateTimer = setTimeout(() => {
      this._immediateTimer = null;
      if (
        runEpoch !== this._lifecycleEpoch ||
        this._isStopping ||
        this._isShuttingDown ||
        process.env.QMS_DISABLE_CLOUD_SYNC === '1'
      ) {
        return;
      }

      const run = async () => {
        if (
          runEpoch !== this._lifecycleEpoch ||
          this._isStopping ||
          this._isShuttingDown ||
          process.env.QMS_DISABLE_CLOUD_SYNC === '1'
        ) {
          return { status: 'stopped', reason };
        }
        const online = this._isOnline || (await this.checkConnectivity());
        if (
          runEpoch !== this._lifecycleEpoch ||
          this._isStopping ||
          this._isShuttingDown ||
          process.env.QMS_DISABLE_CLOUD_SYNC === '1'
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
          this._nextRetryAttemptAt
        ) {
          this._scheduleNextSync(runEpoch);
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
      const response = await this._postBatchToEndpoint(creds, [], {
        timeoutMs: requestOptions.timeoutMs || 8000,
        ...requestOptions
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
          this._isOnline = true;
          this._isRevoked = false;
          this._isSuspended = false;
          this._isAuthError = false;
          this._lastError = null;
          this._lastHeartbeatAt = nowIso;
          this._lastServerTime = response.body?.server_time || nowIso;
          if (!prevOnline) {
            this.emit('connectivityChange', true);
          }
        }

        return {
          success: true,
          authenticated: true,
          statusCode: response.statusCode,
          latencyMs,
          branchId: remoteBranchId || creds.branchId,
          installationId: remoteInstallId || creds.installationId,
          serverTime: response.body?.server_time || nowIso,
          message: 'Authenticated connection to Head Office gateway verified.'
        };
      }

      if (response.statusCode === 403 && (errText.includes('revoked') || errText.includes('suspended'))) {
        const isSuspended = errText.includes('suspended');
        const msg = isSuspended
          ? 'Installation has been suspended by Head Office Administrator'
          : 'Installation has been revoked by Head Office Administrator';
        if (isActiveVaultProbe) {
          const prevOnline = this._isOnline;
          this._isOnline = false;
          this._isRevoked = true;
          this._isSuspended = isSuspended;
          this._isAuthError = false;
          this._lastError = msg;
          this._lastErrorAt = new Date().toISOString();
          this.emit('revocation', msg);
          if (prevOnline) this.emit('connectivityChange', false);
        }
        return {
          success: false,
          authenticated: false,
          statusCode: 403,
          latencyMs,
          isRevoked: !isSuspended,
          isSuspended,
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
      const response = await this._postBatchToEndpoint(creds, []);
      const errText = String(response.body?.error || '').toLowerCase();
      if (response.statusCode === 200) {
        this._isOnline = true;
        this._isRevoked = false;
        this._isSuspended = false;
        this._isAuthError = false;
        this._lastError = null;
        this._lastHeartbeatAt = new Date().toISOString();
        this._lastServerTime = response.body?.server_time || this._lastHeartbeatAt;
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

      if (response.statusCode === 403 && (errText.includes('revoked') || errText.includes('suspended'))) {
        const isSuspended = errText.includes('suspended');
        this._isOnline = false;
        this._isRevoked = true;
        this._isSuspended = isSuspended;
        this._isAuthError = false;
        this._lastError = isSuspended
          ? 'Installation has been suspended by Head Office Administrator'
          : 'Installation has been revoked by Head Office Administrator';
        this.emit('revocation', this._lastError);
        if (prevOnline !== this._isOnline) {
          this.emit('connectivityChange', false);
        }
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
    const pendingRetryPredicate = includeBackedOff
      ? `(d.status IS NULL OR d.status = 'pending')`
      : `(d.status IS NULL OR (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= NOW())))`;
    const earlierBackoffPredicate = includeBackedOff
      ? `ed.status IN ('blocked', 'failed')`
      : `ed.status IN ('blocked', 'failed') OR (ed.next_retry_at IS NOT NULL AND ed.next_retry_at > NOW())`;

    let sql;
    let params;
    if (Array.isArray(specificOutboxIds) && specificOutboxIds.length > 0) {
      sql = `
        SELECT o.id, o.operation_id, o.entity_type, o.entity_id, o.operation, o.payload, o.created_at,
               COALESCE(d.attempts, 0) as delivery_attempts,
               COALESCE(d.status, 'pending') as delivery_status
        FROM sync_outbox o
        LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE o.id = ANY($1::bigint[])
          AND ${pendingRetryPredicate}
          AND (d.status IS NULL OR d.status NOT IN ('blocked', 'failed'))
          AND NOT EXISTS (
            SELECT 1
            FROM sync_outbox earlier
            LEFT JOIN head_office_sync_delivery ed ON ed.outbox_id = earlier.id
            WHERE earlier.id < o.id
              AND ${canonicalEntitySqlExpr('earlier')} = ${canonicalEntitySqlExpr('o')}
              AND earlier.entity_id IS NOT DISTINCT FROM o.entity_id
              AND COALESCE(ed.status, 'pending') != 'delivered'
              AND (
                ${earlierBackoffPredicate}
                OR NOT (earlier.id = ANY($1::bigint[]))
              )
          )
        ORDER BY o.id ASC
        LIMIT $2;
      `;
      params = [specificOutboxIds, limit];
    } else {
      sql = `
        SELECT o.id, o.operation_id, o.entity_type, o.entity_id, o.operation, o.payload, o.created_at,
               COALESCE(d.attempts, 0) as delivery_attempts,
               COALESCE(d.status, 'pending') as delivery_status
        FROM sync_outbox o
        LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE ${pendingRetryPredicate}
          AND (d.status IS NULL OR d.status NOT IN ('blocked', 'failed'))
          AND NOT EXISTS (
            SELECT 1
            FROM sync_outbox earlier
            LEFT JOIN head_office_sync_delivery ed ON ed.outbox_id = earlier.id
            WHERE earlier.id < o.id
              AND ${canonicalEntitySqlExpr('earlier')} = ${canonicalEntitySqlExpr('o')}
              AND earlier.entity_id IS NOT DISTINCT FROM o.entity_id
              AND COALESCE(ed.status, 'pending') != 'delivered'
              AND (
                ${earlierBackoffPredicate}
              )
          )
        ORDER BY o.id ASC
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
   * Record failure on an outbox event with exponential backoff and jitter, or immediate permanent block
   */
  async recordEventDeliveryFailure(outboxId, operationId, errorMessage, options = {}) {
    this._ensurePool();
    if (!this._pool) return;
    const safeError = redactSensitiveError(String(errorMessage || ''));
    const forceBlocked = Boolean(options && options.permanent);
    const delayMs = !forceBlocked && Number.isFinite(Number(options && options.retryDelayMs))
      ? Math.max(0, Math.min(MAX_BACKOFF_MS, Math.floor(Number(options.retryDelayMs))))
      : null;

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
          WHEN $5::int IS NOT NULL THEN NOW() + ($5::int || ' milliseconds')::INTERVAL
          ELSE NOW() + (LEAST(300, FLOOR(POWER(2, 2) * (1.0 + random() * 0.25))) || ' seconds')::INTERVAL
        END,
        $3
      )
      ON CONFLICT (outbox_id) DO UPDATE
      SET attempts = head_office_sync_delivery.attempts + 1,
          last_attempt_at = NOW(),
          last_error = $3,
          next_retry_at = CASE
            WHEN $4::boolean OR (head_office_sync_delivery.attempts + 1) >= ${MAX_RETRY_ATTEMPTS} THEN NULL
            WHEN $5::int IS NOT NULL THEN NOW() + ($5::int || ' milliseconds')::INTERVAL
            ELSE NOW() + (LEAST(300, FLOOR(POWER(2, LEAST(head_office_sync_delivery.attempts + 1, 8)) * (1.0 + random() * 0.25))) || ' seconds')::INTERVAL
          END,
          status = CASE WHEN $4::boolean OR (head_office_sync_delivery.attempts + 1) >= ${MAX_RETRY_ATTEMPTS} THEN 'blocked' ELSE 'pending' END,
          updated_at = NOW();
    `;
    await this._pool.query(sql, [outboxId, operationId, safeError, forceBlocked, delayMs]);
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
   * Execute a single synchronization pass cleanly with pause, backoff, and in-batch FIFO fencing
   */
  async syncOnce(batchSize = DEFAULT_BATCH_SIZE, credsOverride = null, specificOutboxIds = null, options = {}) {
    if (this._isSyncing) return { status: 'already_syncing' };
    if (this._isShuttingDown) return { status: 'shutting_down' };
    if (process.env.QMS_DISABLE_CLOUD_SYNC === '1') return { status: 'paused' };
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
    const syncPromise = this._executeSyncOnce(batchSize, creds, specificOutboxIds, bypassBackoff);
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

  async _executeSyncOnce(batchSize, creds, specificOutboxIds, includeBackedOff = false) {
    try {
      const pendingRows = await this.getPendingOutboxForHeadOffice(batchSize, specificOutboxIds, { includeBackedOff });
      if (!pendingRows || pendingRows.length === 0) {
        return { status: 'up_to_date', delivered: 0 };
      }

      // Map rows into canonical domain events with per-aggregate in-batch fencing
      const resolvedTimezone = await this._resolveBranchTimezone();
      const context = {
        branchId: creds.branchId,
        installationId: creds.installationId,
        timezone: resolvedTimezone
      };

      const eventBatch = [];
      const rowTrackingMap = new Map();
      const deferredAggregates = new Set();

      for (const row of pendingRows) {
        const aggKey = getAggregateKey(row);
        if (deferredAggregates.has(aggKey)) {
          continue;
        }

        try {
          const event = mapOutboxToDomainEvent(row, context);
          if (event) {
            eventBatch.push(event);
            rowTrackingMap.set(event.event_id, row);
          } else {
            // Unmapped internal mutation; mark delivered once so it doesn't block outbox
            await this.markEventsDelivered([{ outbox_id: row.id, operation_id: row.operation_id }]);
          }
        } catch (mapErr) {
          console.error(`⚠️ HeadOfficePublisher: Failed to map outbox row #${row.id}:`, mapErr.message);
          deferredAggregates.add(aggKey);
          await this.recordEventDeliveryFailure(row.id, row.operation_id, `Mapping error: ${mapErr.message}`);
        }
      }

      if (eventBatch.length === 0) {
        return { status: 'up_to_date', delivered: 0 };
      }

      // Submit batch to cloud gateway
      const response = await this._postBatchToEndpoint(creds, eventBatch);
      const statusCode = Number(response && response.statusCode);

      if (statusCode === 200 && response.body?.success) {
        const acceptedIds = new Set(Array.isArray(response.body.accepted_ids) ? response.body.accepted_ids : []);
        const rejectedMap = new Map();
        if (Array.isArray(response.body.rejected_ids)) {
          for (const entry of response.body.rejected_ids) {
            if (typeof entry === 'string') {
              rejectedMap.set(entry, { event_id: entry, permanent: false });
            } else if (entry && (entry.event_id || entry.id)) {
              rejectedMap.set(entry.event_id || entry.id, entry);
            }
          }
        }

        const deliveredRows = [];
        const failedAggregatesInResponse = new Set();
        let heldBackCount = 0;

        for (const event of eventBatch) {
          const row = rowTrackingMap.get(event.event_id);
          if (!row) continue;
          const aggKey = getAggregateKey(row);

          if (acceptedIds.has(event.event_id)) {
            deliveredRows.push({ outbox_id: row.id, operation_id: row.operation_id });
            continue;
          }

          if (!failedAggregatesInResponse.has(aggKey)) {
            failedAggregatesInResponse.add(aggKey);
            const rejInfo = rejectedMap.get(event.event_id);
            const reason = rejInfo?.reason || rejInfo?.error || 'Cloud gateway did not acknowledge event in accepted_ids';
            await this.recordEventDeliveryFailure(row.id, row.operation_id, reason, {
              permanent: Boolean(rejInfo && rejInfo.permanent === true)
            });
          } else {
            heldBackCount++;
          }
        }

        const deliveredCount = await this.markEventsDelivered(deliveredRows);
        this._isOnline = true;

        if (deliveredRows.length > 0) {
          this._lastSuccessfulSyncAt = new Date().toISOString();
          this._consecutiveErrors = 0;
          this._backoffDelayMs = 0;
          this._nextRetryAttemptAt = null;
          this._lastFailureKind = null;
          this._lastError = null;
          this._lastErrorAt = null;
          console.log(`✅ HeadOfficePublisher: Delivered ${deliveredCount} event(s) to Head Office Portal`);
        }

        if (failedAggregatesInResponse.size > 0 && deliveredRows.length === 0) {
          return {
            status: 'partial_failure',
            delivered: 0,
            heldBack: heldBackCount,
            unaccepted: failedAggregatesInResponse.size
          };
        }

        return {
          status: failedAggregatesInResponse.size > 0 ? 'partial_success' : 'success',
          delivered: deliveredCount,
          heldBack: heldBackCount,
          acceptedCount: response.body.accepted_count,
          duplicateCount: response.body.duplicate_count
        };
      }

      // Handle Revocation / Suspension
      const errLower = String(response.body?.error || '').toLowerCase();
      if (statusCode === 403 && (errLower.includes('revoked') || errLower.includes('suspended'))) {
        const isSuspended = errLower.includes('suspended');
        this._isRevoked = true;
        this._isSuspended = isSuspended;
        this._isAuthError = false;
        this._isOnline = false;
        this._lastError = isSuspended
          ? 'Installation suspended by Head Office Administrator'
          : 'Installation revoked by Head Office Administrator';
        this._lastErrorAt = new Date().toISOString();
        this.emit('revocation', this._lastError);
        return { status: isSuspended ? 'suspended' : 'revoked', error: this._lastError };
      }

      // Handle Permanent Non-Retryable Rejections (HTTP 422 Quarantine & Permanent 4xx)
      if (PERMANENT_CLIENT_ERROR_STATUSES.has(statusCode)) {
        const isQuarantine = statusCode === 422;
        const cleanPermErr = redactSensitiveError(
          String(response.body?.error || (isQuarantine ? 'Cloud 422 Quarantine' : `Cloud permanent client rejection HTTP ${statusCode}`))
        );

        if (isQuarantine) {
          console.error(`🚨 HeadOfficePublisher: Cloud rejected batch due to PII/secret quarantine:`, cleanPermErr);
        } else {
          console.error(`🚨 HeadOfficePublisher: Cloud rejected payload permanently (${statusCode}):`, cleanPermErr);
        }

        const rejectedMap = new Map();
        if (Array.isArray(response.body?.rejected_ids)) {
          for (const entry of response.body.rejected_ids) {
            if (typeof entry === 'string') {
              rejectedMap.set(entry, { event_id: entry, permanent: true });
            } else if (entry && (entry.event_id || entry.id)) {
              rejectedMap.set(entry.event_id || entry.id, entry);
            }
          }
        }
        const hasExplicitRejected = rejectedMap.size > 0;
        const isSingleEventBatch = eventBatch.length === 1;
        const failedAggregates = new Set();

        for (const event of eventBatch) {
          const row = rowTrackingMap.get(event.event_id);
          if (!row) continue;
          const aggKey = getAggregateKey(row);
          if (failedAggregates.has(aggKey)) continue;

          if (hasExplicitRejected) {
            const rejInfo = rejectedMap.get(event.event_id);
            if (!rejInfo) continue;
            failedAggregates.add(aggKey);
            const rowErr = rejInfo.reason || rejInfo.error || cleanPermErr;
            await this.recordEventDeliveryFailure(
              row.id,
              row.operation_id,
              isQuarantine ? `Cloud 422 Quarantine: ${rowErr}` : `Permanent HTTP ${statusCode}: ${rowErr}`,
              { permanent: rejInfo.permanent !== false }
            );
          } else if (isSingleEventBatch) {
            failedAggregates.add(aggKey);
            await this.recordEventDeliveryFailure(
              row.id,
              row.operation_id,
              isQuarantine ? `Cloud 422 Quarantine: ${cleanPermErr}` : `Permanent HTTP ${statusCode}: ${cleanPermErr}`,
              { permanent: true }
            );
          } else {
            failedAggregates.add(aggKey);
            await this.recordEventDeliveryFailure(
              row.id,
              row.operation_id,
              isQuarantine ? `Cloud 422 Quarantine: ${cleanPermErr}` : `Permanent HTTP ${statusCode}: ${cleanPermErr}`,
              { permanent: false }
            );
          }
        }

        // Gateway responded and healthy aggregates must not be stalled behind global outage backoff
        this._isOnline = true;
        this._setLastError(cleanPermErr);
        this._lastErrorAt = new Date().toISOString();
        return {
          status: isQuarantine ? 'quarantine_rejected' : 'permanent_rejected',
          classification: isQuarantine ? 'quarantine_rejected' : 'permanent_client_error',
          retryable: false,
          httpStatus: statusCode,
          error: this._lastError
        };
      }

      // Transient / Retryable Failure (5xx, 429, 408, non-revocation 401/403, etc.)
      this._consecutiveErrors++;
      const retryAfterMs = this._parseRetryAfterMs(response.headers);
      const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors, retryAfterMs);
      this._backoffDelayMs = backoffMs;
      this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
      this._lastFailureKind = 'http_transient';

      const errorMsg = redactSensitiveError(String(response.body?.error || `Cloud gateway HTTP ${statusCode}`));
      const recordedAggregates = new Set();
      for (const event of eventBatch) {
        const row = rowTrackingMap.get(event.event_id);
        if (!row) continue;
        const aggKey = getAggregateKey(row);
        if (recordedAggregates.has(aggKey)) continue;
        recordedAggregates.add(aggKey);
        await this.recordEventDeliveryFailure(row.id, row.operation_id, errorMsg, { retryDelayMs: backoffMs });
      }

      this._setLastError(errorMsg);
      this._lastErrorAt = new Date().toISOString();
      const isAuthError = statusCode === 401 || statusCode === 403;
      if (statusCode === 401) {
        this._isAuthError = true;
        this._isOnline = false;
      }
      return {
        status: 'error',
        classification: isAuthError ? 'transient_auth_error' : 'transient_http_error',
        retryable: true,
        httpStatus: statusCode,
        error: this._lastError,
        backoffDelayMs: this._backoffDelayMs,
        nextRetryAttemptAt: this._nextRetryAttemptAt
      };
    } catch (err) {
      const prevOnline = this._isOnline;
      this._consecutiveErrors++;
      this._lastFailureKind = 'network';
      this._setLastError(err.message);
      this._lastErrorAt = new Date().toISOString();
      const backoffMs = this._computeBackoffDelayMs(this._consecutiveErrors);
      this._backoffDelayMs = backoffMs;
      this._nextRetryAttemptAt = new Date(Date.now() + backoffMs).toISOString();
      this._isOnline = false;
      if (prevOnline) {
        this.emit('connectivityChange', false);
      }
      return {
        status: 'network_error',
        classification: 'transient_network_error',
        retryable: true,
        error: this._lastError,
        backoffDelayMs: this._backoffDelayMs,
        nextRetryAttemptAt: this._nextRetryAttemptAt
      };
    }
  }

  /**
   * Internal HTTPS POST dispatcher hardened with SSRF, DNS-rebinding, TLS, and redirect protections.
   */
  _postBatchToEndpoint(creds, events, requestOptions = {}) {
    return requestJsonWithSecurity(creds.endpoint, {
      method: 'POST',
      headers: {
        'x-branch-key': creds.apiKey
      },
      body: events,
      timeoutMs: requestOptions.timeoutMs || 15000,
      lookup: requestOptions.lookup,
      ca: requestOptions.ca,
      allowTestLoopback: requestOptions.allowTestLoopback,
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
      isOnline: this._isOnline,
      isSyncing: this._isSyncing,
      isRevoked: this._isRevoked,
      isSuspended: this._isSuspended,
      isAuthError: this._isAuthError,
      lastError: this._lastError,
      lastErrorAt: this._lastErrorAt,
      lastSyncAttemptAt: this._lastSyncAttemptAt,
      lastSuccessfulSyncAt: this._lastSuccessfulSyncAt,
      lastHeartbeatAt: this._lastHeartbeatAt,
      lastServerTime: this._lastServerTime,
      consecutiveErrors: this._consecutiveErrors,
      backoffDelayMs: this._backoffDelayMs || 0,
      nextRetryAttemptAt: this._nextRetryAttemptAt,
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
        const { rows: progressRows } = await this._pool.query(
          "SELECT * FROM head_office_sync_progress WHERE id = 1"
        );
        const progress = progressRows[0] || {};
        outboxStats = {
          pendingCount: parseInt(pendingRows[0]?.count || 0, 10),
          deliveredCount: parseInt(deliveredRows[0]?.count || 0, 10),
          failedCount: parseInt(failedRows[0]?.count || 0, 10),
          blockedCount: parseInt(blockedRows[0]?.count || 0, 10),
          totalDeliveredEvents: parseInt(progress?.total_delivered_events || 0, 10),
          lastDeliveredOutboxId: parseInt(progress?.last_delivered_outbox_id || 0, 10),
          lastSyncAt: progress?.last_sync_at || null,
          syncState: progress?.sync_state || 'idle'
        };
      } catch (_) { }
    }

    return {
      ...base,
      outboxStats
    };
  }
}

// Singleton export
const headOfficeSyncPublisher = new HeadOfficeSyncPublisher();
module.exports = headOfficeSyncPublisher;
module.exports.HeadOfficeSyncPublisher = HeadOfficeSyncPublisher;
