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
  return `${trimmed}/feedback-sync`;
}

class HeadOfficeFeedbackSyncWorker {
  constructor(options = {}) {
    this._pool = options.pool || null;
    this._intervalMs = options.intervalMs || DEFAULT_PULL_INTERVAL_MS;
    this._timer = null;
    this._isPulling = false;
    this._isStopping = false;
    this._inFlightPromise = null;
    this._consecutiveErrors = 0;
    this._lastError = null;
    this._lastPullAt = null;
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

  start(intervalMs = DEFAULT_PULL_INTERVAL_MS) {
    if (process.env.QMS_DISABLE_CLOUD_SYNC === '1') return;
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
    if (this._isStopping || process.env.QMS_DISABLE_CLOUD_SYNC === '1') return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(async () => {
      this._timer = null;
      if (this._isStopping || process.env.QMS_DISABLE_CLOUD_SYNC === '1') return;
      try {
        await this.pullOnce();
      } catch (_) {}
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
    if (process.env.QMS_DISABLE_CLOUD_SYNC === '1' && !options.force) {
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

    const pullBaseUrl = options.endpointOverride || deriveFeedbackPullEndpoint(creds.endpoint);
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
        this._lastError = null;
        this._lastPullAt = new Date().toISOString();
        return {
          status: 'success',
          ...result
        };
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
        maskedEndpoint = redactEndpointForDisplay(deriveFeedbackPullEndpoint(creds.endpoint));
      }
    } catch (_) {}

    return {
      configured: branchVault.hasCredentials(),
      isPulling: this._isPulling,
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
