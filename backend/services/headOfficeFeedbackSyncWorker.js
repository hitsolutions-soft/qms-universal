'use strict';

/**
 * ============================================================================
 * Head Office Feedback Sync Worker (DPAPI Cloud-to-Branch Pull)
 * ============================================================================
 *
 * Pulls two branch-scoped datasets from the Head Office Edge Function
 * (`branch-feedback-sync`) using the existing Windows DPAPI installation token
 * (`branchVault.js`) and hardened HTTPS/TLS/SSRF client (`requestJsonWithSecurity`):
 *   1. Head Office global questionnaire templates (`scope = 'global'`)
 *   2. Cloud-originated QR feedback submissions (`origin_source = 'cloud_qr'`)
 *      for THIS branch only, so local branch dashboards & exports include both
 *      dispenser and external smartphone QR responses.
 *
 * SECURITY GUARANTEES:
 * - Zero `@supabase/supabase-js` or Supabase credentials on branch.
 * - Uses `SET LOCAL hospital_qms.suppress_outbox = 'on'` via
 *   `feedbackService.reconcileCloudFeedbackPull` — guaranteed zero echo loop.
 * - Non-blocking, bounded exponential backoff, graceful shutdown.
 * ============================================================================
 */

const branchVault = require('./branchVault');
const feedbackService = require('./feedbackService');
const {
  requestJsonWithSecurity,
  redactSensitiveError,
  redactEndpointForDisplay
} = require('../utils/headOfficeUrlValidator');

const DEFAULT_PULL_INTERVAL_MS = 60000; // 60 seconds
const MAX_BACKOFF_MS = 300000;

/**
 * Derive the `branch-feedback-sync` Edge Function URL from the enrolled
 * `branch-sync-ingest` endpoint stored in DPAPI vault (or explicit override).
 */
function deriveFeedbackPullEndpoint(ingestEndpoint) {
  if (!ingestEndpoint || typeof ingestEndpoint !== 'string') return null;
  const trimmed = ingestEndpoint.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/branch-sync-ingest')) {
    return trimmed.replace(/\/branch-sync-ingest$/, '/branch-feedback-sync');
  }
  if (trimmed.endsWith('/functions/v1')) {
    return `${trimmed}/branch-feedback-sync`;
  }
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}/functions/v1/branch-feedback-sync`;
  } catch (_) {
    return `${trimmed}/functions/v1/branch-feedback-sync`;
  }
}

class HeadOfficeFeedbackSyncWorker {
  constructor(options = {}) {
    this._pool = options.pool || null;
    this._intervalMs = options.intervalMs || DEFAULT_PULL_INTERVAL_MS;
    this._timer = null;
    this._isPulling = false;
    this._isStopping = false;
    this._isRevoked = false;
    this._isSuspended = false;
    this._isPermanentlyRevoked = false;
    this._lifecycleState = 'active';
    this._isAuthError = false;
    this._inFlightPromise = null;
    this._consecutiveErrors = 0;
    this._lastError = null;
    this._lastPullAt = null;
  }

  clearRevocationState() {
    this._isRevoked = false;
    this._isSuspended = false;
    this._isPermanentlyRevoked = false;
    this._lifecycleState = 'active';
    this._isAuthError = false;
    this._consecutiveErrors = 0;
    this._lastError = null;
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
      } catch (_) {}
    }
    return this._pool;
  }

  _isOsKillSwitchActive() {
    try {
      const publisher = require('./headOfficeSyncPublisher');
      if (publisher && typeof publisher.isOsKillSwitchActive === 'function') {
        return Boolean(publisher.isOsKillSwitchActive());
      }
    } catch (_) {}
    return false;
  }

  _isExecutionBlocked({ ignoreNonOsPause = false } = {}) {
    if (this._isOsKillSwitchActive()) return true;
    if (typeof branchVault.hasDurablePauseIntent === 'function' && branchVault.hasDurablePauseIntent()) {
      return true;
    }
    if (typeof branchVault.inspectSecurityStateForWorkers === 'function') {
      const secState = branchVault.inspectSecurityStateForWorkers();
      if (secState && secState.blocked) return true;
    }
    if (ignoreNonOsPause) return false;
    try {
      const publisher = require('./headOfficeSyncPublisher');
      if (publisher && typeof publisher.isPolicyBlocked === 'function' && publisher.isPolicyBlocked()) {
        return true;
      }
    } catch (_) {}
    return process.env.QMS_DISABLE_CLOUD_SYNC === '1';
  }

  get isRunning() {
    return Boolean(this._timer);
  }

  /**
   * Wave 2.5B: Head Office reactivated a suspended / inactive installation.
   * Clears the temporary hold and restarts pulling (subject to the same
   * fail-closed execution checks as a normal start). A permanent revocation is
   * never resumed here; only new credentials (re-activation) clear it.
   */
  resumeAfterReactivation() {
    if (this._isPermanentlyRevoked) return false;
    this.clearRevocationState();
    this.start(this._intervalMs);
    return this.isRunning;
  }

  /** Pause pulling for a Head Office lifecycle hold detected by the publisher. */
  holdForLifecycle({ state = 'suspended', permanent = false, reason = null } = {}) {
    this._isRevoked = true;
    this._isSuspended = !permanent;
    this._isPermanentlyRevoked = Boolean(permanent);
    this._lifecycleState = state;
    if (reason) this._lastError = redactSensitiveError(reason);
    this.stop();
  }

  start(intervalMs = DEFAULT_PULL_INTERVAL_MS) {
    if (this._isExecutionBlocked()) return;
    if (this._timer) return;
    this._intervalMs = intervalMs;
    this._isStopping = false;
    this._scheduleNext(5000); // First pull 5s after startup
  }

  stop() {
    this._isStopping = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  async shutdown() {
    this.stop();
    if (this._inFlightPromise) {
      await this._inFlightPromise.catch(() => {});
    }
  }

  _scheduleNext(delayMs) {
    if (this._isRevoked) return;
    if (this._isStopping || this._isExecutionBlocked()) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(async () => {
      this._timer = null;
      if (this._isStopping || this._isRevoked || this._isExecutionBlocked()) return;
      try {
        await this.pullOnce();
      } catch (_) {}
      if (this._isStopping || this._isRevoked || this._isExecutionBlocked()) return;
      const nextDelay = this._consecutiveErrors > 0
        ? Math.min(MAX_BACKOFF_MS, Math.pow(2, Math.min(this._consecutiveErrors, 6)) * 5000)
        : this._intervalMs;
      this._scheduleNext(nextDelay);
    }, Math.max(1000, delayMs));
    if (this._timer && typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  async pullOnce(options = {}) {
    if (this._isPulling) return { status: 'already_pulling' };
    if (this._isOsKillSwitchActive()) {
      return { status: 'paused', reason: 'os_disabled' };
    }
    if (typeof branchVault.readDurablePauseIntent === 'function') {
      const pauseIntent = branchVault.readDurablePauseIntent();
      if (pauseIntent && pauseIntent.active) {
        return {
          status: 'paused',
          reason: pauseIntent.indeterminate
            ? 'pause_intent_indeterminate'
            : (pauseIntent.corrupted ? 'corrupted_pause_intent' : 'pending_pause_reconciliation')
        };
      }
    }
    if (typeof branchVault.inspectSecurityStateForWorkers === 'function') {
      const secState = branchVault.inspectSecurityStateForWorkers();
      if (secState && secState.blocked) {
        return {
          status: 'paused',
          reason: secState.reason || 'migration_anchor_indeterminate'
        };
      }
    }
    if (this._isExecutionBlocked() && !options.force) {
      return { status: 'paused' };
    }
    this._ensurePool();
    if (!this._pool) return { status: 'no_pool' };

    let creds = options.credsOverride || null;
    if (!creds) {
      if (!branchVault.hasCredentials()) {
        return { status: 'unconfigured' };
      }
      try {
        creds = branchVault.getCredentials();
      } catch (err) {
        this._lastError = redactSensitiveError(err.message);
        return { status: 'vault_error', error: this._lastError };
      }
    }

    if (this._isRevoked && !options.force) {
      return { status: 'revoked', error: this._lastError };
    }
    const pullBaseUrl = options.endpointOverride || creds.feedbackSyncEndpoint || deriveFeedbackPullEndpoint(creds.endpoint);
    if (!pullBaseUrl) {
      return { status: 'unconfigured' };
    }

    this._isPulling = true;
    const runPromise = this._executePull(creds, pullBaseUrl, options);
    this._inFlightPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      this._isPulling = false;
      if (this._inFlightPromise === runPromise) {
        this._inFlightPromise = null;
      }
    }
  }

  async _executePull(creds, pullBaseUrl, options = {}) {
    try {
      const { rows: stateRows } = await this._pool.query(
        `SELECT last_templates_cursor, last_qr_feedback_cursor FROM head_office_feedback_sync_state WHERE id = 1`
      );
      const state = stateRows[0] || {};
      const url = new URL(pullBaseUrl);
      if (state.last_templates_cursor) {
        url.searchParams.set('templates_since', state.last_templates_cursor);
      }
      if (state.last_qr_feedback_cursor) {
        url.searchParams.set('qr_since', state.last_qr_feedback_cursor);
      }
      url.searchParams.set('limit', '50');

      const res = await requestJsonWithSecurity(url.toString(), {
        method: 'GET',
        headers: {
          'x-branch-key': creds.apiKey
        },
        timeoutMs: options.timeoutMs || 15000,
        allowTestLoopback: options.allowTestLoopback,
        allowDiscoveredSupabaseHost: Boolean(creds.discoveredViaPortal || options.allowDiscoveredSupabaseHost),
        forceProduction: options.forceProduction,
        lookup: options.lookup
      });

      if (res.statusCode === 200 && res.body && res.body.success !== false) {
        const result = await feedbackService.reconcileCloudFeedbackPull({
          globalTemplates: res.body.globalTemplates || res.body.global_templates || [],
          qrSubmissions: res.body.qrSubmissions || res.body.qr_submissions || [],
          templatesCursor: res.body.templatesCursor || res.body.templates_cursor || null,
          qrCursor: res.body.qrCursor || res.body.qr_cursor || null
        }, this._pool);

        this._consecutiveErrors = 0;
        this._isRevoked = false;
        this._isAuthError = false;
        this._lastError = null;
        this._lastPullAt = new Date().toISOString();
        return {
          status: 'success',
          ...result
        };
      }

      let lifecycle = null;
      try {
        const publisherModule = require('./headOfficeSyncPublisher');
        if (publisherModule && typeof publisherModule.classifyHeadOfficeLifecycleResponse === 'function') {
          lifecycle = publisherModule.classifyHeadOfficeLifecycleResponse(res.statusCode, res.body);
        }
      } catch (_) {}
      if (!lifecycle) {
        const errLower = String(res.body?.error || '').toLowerCase();
        if (res.statusCode === 403 && !res.body?.code && (errLower.includes('revoked') || errLower.includes('suspended'))) {
          lifecycle = { state: errLower.includes('suspended') ? 'suspended' : 'revoked', permanent: !errLower.includes('suspended'), code: null };
        }
      }
      if (lifecycle) {
        const errMsg = redactSensitiveError(res.body?.error || 'Installation revoked or suspended by Head Office');
        this._isRevoked = true;
        this._isSuspended = !lifecycle.permanent;
        this._isPermanentlyRevoked = Boolean(lifecycle.permanent);
        this._lifecycleState = lifecycle.state;
        this._isAuthError = false;
        this._lastError = errMsg;
        this.stop();
        await this._pool.query(
          `UPDATE head_office_feedback_sync_state SET last_error = $1, updated_at = NOW() WHERE id = 1`,
          [errMsg]
        ).catch(() => {});
        return {
          status: lifecycle.permanent ? 'revoked' : 'suspended',
          lifecycleState: lifecycle.state,
          code: lifecycle.code || null,
          httpStatus: 403,
          error: errMsg
        };
      }

      if (res.statusCode === 401 || res.statusCode === 403) {
        const errMsg = redactSensitiveError(res.body?.error || `Head Office feedback sync unauthorized (HTTP ${res.statusCode})`);
        this._isAuthError = true;
        this._lastError = errMsg;
        this.stop();
        await this._pool.query(
          `UPDATE head_office_feedback_sync_state SET last_error = $1, updated_at = NOW() WHERE id = 1`,
          [errMsg]
        ).catch(() => {});
        return { status: 'auth_error', httpStatus: res.statusCode, error: errMsg };
      }

      const errMsg = redactSensitiveError(res.body?.error || `Head Office feedback pull returned HTTP ${res.statusCode}`);
      this._consecutiveErrors++;
      this._lastError = errMsg;
      await this._pool.query(
        `UPDATE head_office_feedback_sync_state SET last_error = $1, updated_at = NOW() WHERE id = 1`,
        [errMsg]
      ).catch(() => {});

      return { status: 'error', httpStatus: res.statusCode, error: errMsg };
    } catch (err) {
      const errMsg = redactSensitiveError(err.message || 'Network error during feedback pull');
      this._consecutiveErrors++;
      this._lastError = errMsg;
      await this._pool.query(
        `UPDATE head_office_feedback_sync_state SET last_error = $1, updated_at = NOW() WHERE id = 1`,
        [errMsg]
      ).catch(() => {});

      return { status: 'network_error', error: errMsg };
    }
  }

  async getStatus() {
    this._ensurePool();
    let dbState = {};
    if (this._pool) {
      try {
        const { rows } = await this._pool.query(`SELECT * FROM head_office_feedback_sync_state WHERE id = 1`);
        dbState = rows[0] || {};
      } catch (_) {}
    }

    let maskedEndpoint = null;
    try {
      if (branchVault.hasCredentials()) {
        const creds = branchVault.getCredentials();
        maskedEndpoint = redactEndpointForDisplay(creds.feedbackSyncEndpoint || deriveFeedbackPullEndpoint(creds.endpoint));
      }
    } catch (_) {}

    return {
      configured: branchVault.hasCredentials(),
      isPulling: this._isPulling,
      isRevoked: this._isRevoked,
      isSuspended: this._isSuspended,
      isPermanentlyRevoked: this._isPermanentlyRevoked,
      lifecycleState: this._lifecycleState,
      isAuthError: this._isAuthError,
      maskedEndpoint,
      lastPullAt: this._lastPullAt,
      lastTemplatesSyncAt: dbState.last_templates_sync_at || null,
      lastQrFeedbackSyncAt: dbState.last_qr_feedback_sync_at || null,
      totalTemplatesSynced: Number(dbState.total_templates_synced || 0),
      totalQrSubmissionsPulled: Number(dbState.total_qr_submissions_pulled || 0),
      lastError: this._lastError || dbState.last_error || null
    };
  }
}

const worker = new HeadOfficeFeedbackSyncWorker();
module.exports = worker;
module.exports.HeadOfficeFeedbackSyncWorker = HeadOfficeFeedbackSyncWorker;
module.exports.deriveFeedbackPullEndpoint = deriveFeedbackPullEndpoint;
