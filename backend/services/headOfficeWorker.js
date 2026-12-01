const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const headOfficeClient = require('./headOfficeClient');
const dal = require('../config/dal');
const { getQmsDataDir } = require('../config/qmsRuntimePaths');

/**
 * HeadOfficeWorker — Authoritative Background Synchronization Worker.
 *
 * Responsibilities:
 * 1. Singleton execution: Uses PostgreSQL advisory lock to ensure at most one backend
 *    process runs the worker loop.
 * 2. Strict decoupling: Never blocks or waits on operational queue requests.
 * 3. Bounded timeouts & Single-in-flight: Never runs overlapping synchronization requests.
 * 4. Capped exponential backoff with jitter on network / service failure.
 * 5. Credential lifecycle management: Secure storage, zero client exposure, honest revocation status.
 * 6. Idempotent snapshot transmission: Sends state snapshots, not additive events.
 */
class HeadOfficeWorker extends EventEmitter {
  constructor() {
    super();
    this.intervalMs = 60000; // Normal sync interval: ~60s
    this.pairingPollIntervalMs = 5000; // Pairing status poll: ~5s
    this.maxBackoffMs = 300000; // Max backoff capped at 5 minutes (300s)
    this.baseBackoffMs = 5000; // Initial backoff: 5s
    this.ackFreshnessMs = 180000; // Recent acknowledgement window: 3 minutes (3x 60s normal cycle)

    this._pool = null;
    this._io = null;
    this._timer = null;
    this._isHoldingLock = false;
    this._inFlight = false;
    this._consecutiveErrors = 0;
    this._isStarted = false;
    this._credentials = null;
    this._credentialsFilePath = this._resolveCredentialsPath();
    this._generation = 1; // Generation counter to invalidate in-flight async operations
  }

  /**
   * Invalidate any currently in-flight network requests (destination changed or disconnected).
   * @param {string} [reason]
   */
  invalidateInFlight(reason = 'destination_changed') {
    this._generation++;
    this._inFlight = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /**
   * Determine safe persistent path for Head Office credentials.
   * Stored in backend/data or ProgramData in Windows production packages.
   * Excluded from source control and installer distributions.
   * @private
   */
  _resolveCredentialsPath() {
    if (process.env.QMS_TEST_CREDENTIALS_PATH) {
      const testDir = path.dirname(process.env.QMS_TEST_CREDENTIALS_PATH);
      if (!fs.existsSync(testDir)) {
        try { fs.mkdirSync(testDir, { recursive: true }); } catch (_) {}
      }
      return process.env.QMS_TEST_CREDENTIALS_PATH;
    }

    if (process.env.QMS_PESHAWAR_DEV === '1') {
      if (!process.env.QMS_RUNTIME_ROOT) {
        throw new Error('QMS_PESHAWAR_DEV=1 requires QMS_RUNTIME_ROOT for Head Office credential isolation.');
      }
      const dir = process.env.QMS_RUNTIME_ROOT;
      if (!fs.existsSync(dir)) {
        try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
      }
      return path.join(dir, 'head_office_credentials.json');
    }

    const isProd = process.env.NODE_ENV === 'production';
    const prodDir = getQmsDataDir();

    if (isProd && fs.existsSync(prodDir)) {
      return path.join(prodDir, 'head_office_credentials.json');
    }

    const localDataDir = path.join(__dirname, '..', 'data');
    if (!fs.existsSync(localDataDir)) {
      try {
        fs.mkdirSync(localDataDir, { recursive: true });
      } catch (_) {}
    }
    return path.join(localDataDir, 'head_office_credentials.json');
  }

  /**
   * Initialize worker with database pool and optional socket server.
   * @param {import('pg').Pool} pool
   * @param {object} [io]
   */
  async init(pool, io = null) {
    this._pool = pool || dal.pool;
    this._io = io;
    this._loadCredentials();
    await this.start();
  }

  /**
   * Load credentials from local secure file.
   * @private
   */
  _loadCredentials() {
    try {
      if (fs.existsSync(this._credentialsFilePath)) {
        const raw = fs.readFileSync(this._credentialsFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && parsed.branchApiKey) {
          this._credentials = parsed;
          return;
        }
      }
    } catch (err) {
      console.warn('⚠️ HeadOfficeWorker: Could not load credentials file:', err.message);
    }
    this._credentials = null;
  }

  /**
   * Save credentials to local secure file.
   * @param {object} creds
   */
  saveCredentials(creds) {
    try {
      const dir = path.dirname(this._credentialsFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      const payload = {
        branchApiKey: creds.branchApiKey,
        organizationId: creds.organizationId || null,
        branchId: creds.branchId || null,
        serviceUrl: creds.serviceUrl || null,
        issuedAt: creds.issuedAt || new Date().toISOString()
      };

      fs.writeFileSync(this._credentialsFilePath, JSON.stringify(payload, null, 2), 'utf8');
      this._credentials = payload;
    } catch (err) {
      console.error('❌ HeadOfficeWorker: Failed to persist credentials to disk:', err.message);
      throw new Error(`Failed to store credentials: ${err.message}`);
    }
  }

  /**
   * Remove local credentials securely.
   */
  clearCredentials() {
    this._generation++;
    this._credentials = null;
    try {
      if (fs.existsSync(this._credentialsFilePath)) {
        fs.unlinkSync(this._credentialsFilePath);
      }
    } catch (err) {
      console.warn('⚠️ HeadOfficeWorker: Could not unlink credentials file:', err.message);
    }
  }

  hasCredentials() {
    return Boolean(this._credentials && this._credentials.branchApiKey);
  }

  getCredentials() {
    return this._credentials;
  }

  /**
   * Start the worker. Attempts to acquire PG advisory lock.
   */
  async start() {
    if (this._isStarted) return;
    this._isStarted = true;

    if (!this._pool && dal.pool) {
      this._pool = dal.pool;
    }

    // Check advisory lock for singleton execution
    try {
      if (this._pool) {
        const { rows } = await this._pool.query(
          "SELECT pg_try_advisory_lock(hashtext('qms_head_office_worker_lock')) AS acquired"
        );
        this._isHoldingLock = Boolean(rows[0]?.acquired);
      } else {
        this._isHoldingLock = true;
      }

      if (!this._isHoldingLock) {
        console.log('ℹ️ HeadOfficeWorker: Another backend process holds the advisory lock. Worker will idle in this process.');
        return;
      }
      console.log('🔒 HeadOfficeWorker: Acquired advisory lock — active singleton worker leader.');
    } catch (err) {
      console.warn('⚠️ HeadOfficeWorker: Failed to check advisory lock:', err.message);
      this._isHoldingLock = true; // Fallback to running in single DB mode
    }

    this._scheduleNext(1000); // Initial check after 1 second
  }

  /**
   * Stop the worker and release lock.
   */
  async stop() {
    this._isStarted = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }

    if (this._isHoldingLock && this._pool) {
      try {
        await this._pool.query("SELECT pg_advisory_unlock(hashtext('qms_head_office_worker_lock'))");
        this._isHoldingLock = false;
        console.log('🔓 HeadOfficeWorker: Released advisory lock.');
      } catch (_) {}
    }
  }

  /**
   * Schedule next tick.
   * @private
   */
  _scheduleNext(delayMs) {
    if (!this._isStarted || !this._isHoldingLock) return;
    if (this._timer) clearTimeout(this._timer);

    this._timer = setTimeout(async () => {
      this._timer = null;
      try {
        await this._tick();
      } catch (err) {
        console.error('⚠️ HeadOfficeWorker tick unhandled error:', err);
      }
    }, delayMs);
  }

  /**
   * Main worker tick.
   * @private
   */
  async _tick() {
    if (!this._isStarted || !this._isHoldingLock) return;

    let config;
    try {
      config = await dal.getHeadOfficeConfig();
    } catch (err) {
      // Database not ready or temporarily unavailable
      return this._scheduleNext(15000);
    }

    // 1. Feature disabled
    if (!config.enabled) {
      return this._scheduleNext(15000);
    }

    // 2. Service URL missing
    if (!config.serviceUrl || !config.serviceUrl.trim()) {
      return this._scheduleNext(15000);
    }

    // 3. Pairing pending
    if (config.pairingStatus === 'pending') {
      const expiresAt = config.pairingExpiresAt ? new Date(config.pairingExpiresAt).getTime() : 0;
      if (expiresAt > 0 && Date.now() > expiresAt) {
        // Pairing code expired
        await dal.upsertHeadOfficeConfig({
          pairingStatus: 'unpaired',
          pairingCode: null,
          pairingToken: null,
          lastError: 'Pairing code expired before approval by Head Office'
        });
        this._notifyStateChanged();
        return this._scheduleNext(15000);
      }

      // Poll approval status
      await this._pollPairing(config);
      return; // _pollPairing schedules next
    }

    // 4. Paired — Send Heartbeat & Metrics Snapshot
    if (config.pairingStatus === 'paired') {
      if (!this.hasCredentials()) {
        // Paired in DB but credentials file missing — revert to error
        await dal.upsertHeadOfficeConfig({
          pairingStatus: 'error',
          lastError: 'Local branch credentials file missing. Please re-pair.'
        });
        this._notifyStateChanged();
        return this._scheduleNext(30000);
      }

      // Ensure credentials were issued for this specific serviceUrl
      if (this._credentials.serviceUrl && this._credentials.serviceUrl !== config.serviceUrl) {
        console.warn('⚠️ HeadOfficeWorker: Service URL changed. Existing credentials invalid for new URL.');
        this.clearCredentials();
        await dal.upsertHeadOfficeConfig({
          pairingStatus: 'unpaired',
          lastError: 'Service URL was modified. Re-pairing is required.'
        });
        this._notifyStateChanged();
        return this._scheduleNext(15000);
      }

      await this._sendSnapshot(config);
      return;
    }

    // Any other state (unpaired, error)
    this._scheduleNext(30000);
  }

  /**
   * Poll pairing status from Head Office API.
   * @private
   */
  async _pollPairing(config) {
    if (this._inFlight) return this._scheduleNext(this.pairingPollIntervalMs);
    this._inFlight = true;

    const reqGen = this._generation;
    const targetUrl = config.serviceUrl;
    const targetToken = config.pairingToken;

    try {
      const res = await headOfficeClient.pollPairingStatus(config.serviceUrl, {
        branchUuid: config.branchUuid,
        pairingCode: config.pairingCode,
        pairingToken: config.pairingToken
      });

      // RACE CONDITION GUARD: Destination changed or disconnected while in-flight
      if (this._generation !== reqGen) {
        console.warn('⚠️ HeadOfficeWorker: In-flight pairing poll result discarded (generation changed).');
        this._inFlight = false;
        return;
      }

      // Re-verify against active database state to prevent resurrection
      const currentConfig = await dal.getHeadOfficeConfig();
      if (
        !currentConfig ||
        !currentConfig.enabled ||
        currentConfig.serviceUrl !== targetUrl ||
        currentConfig.pairingStatus !== 'pending' ||
        currentConfig.pairingToken !== targetToken
      ) {
        console.warn('⚠️ HeadOfficeWorker: In-flight pairing poll result discarded (configuration or pairing state changed).');
        this._inFlight = false;
        return;
      }

      if (res.status === 'approved' && res.credentials) {
        // Approved! Save credentials and mark paired
        this.saveCredentials({
          branchApiKey: res.credentials.branchApiKey,
          organizationId: res.credentials.organizationId,
          branchId: res.credentials.branchId,
          serviceUrl: config.serviceUrl,
          issuedAt: res.credentials.issuedAt || new Date().toISOString()
        });

        await dal.upsertHeadOfficeConfig({
          pairingStatus: 'paired',
          pairingCode: null,
          pairingToken: null,
          lastError: null
        });

        this._consecutiveErrors = 0;
        this._notifyStateChanged();
        this._inFlight = false;

        // Immediately perform first metric snapshot
        return this._scheduleNext(1000);
      }

      if (res.status === 'expired') {
        await dal.upsertHeadOfficeConfig({
          pairingStatus: 'unpaired',
          pairingCode: null,
          pairingToken: null,
          lastError: res.message || 'Pairing request expired or was rejected'
        });
        this._notifyStateChanged();
        this._inFlight = false;
        return this._scheduleNext(15000);
      }

      // Still pending
      this._inFlight = false;
      this._scheduleNext(this.pairingPollIntervalMs);
    } catch (err) {
      this._inFlight = false;
      if (this._generation !== reqGen) {
        return; // Disregard error from aborted destination
      }
      console.warn('⚠️ HeadOfficeWorker: Pairing poll failed:', err.message);
      // Retry polling with brief backoff
      this._scheduleNext(this.pairingPollIntervalMs);
    }
  }

  /**
   * Send metrics snapshot to Head Office.
   * @private
   */
  async _sendSnapshot(config) {
    if (!this.hasCredentials()) {
      return;
    }
    if (this._inFlight) {
      // Previous synchronization request still in flight: skip to avoid overlap
      return this._scheduleNext(5000);
    }
    this._inFlight = true;

    const reqGen = this._generation;
    const targetUrl = config.serviceUrl;
    const targetApiKey = this._credentials?.branchApiKey;

    try {
      // 1. Authoritative metrics query
      const metricsData = await dal.getHeadOfficeMetrics();
      const requestId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

      // 2. Strict minimal payload — NO PII, NO passwords, NO tokens
      const payload = {
        requestId,
        branchUuid: config.branchUuid,
        displayName: config.displayName || 'Queue Management System',
        appVersion: require('../../package.json').version || '1.0.6',
        observedAt: metricsData.observedAt,
        facilityTimezone: metricsData.facilityTimezone,
        operationalDate: metricsData.operationalDate,
        metrics: {
          waitingTickets: metricsData.waitingTickets,
          servingTickets: metricsData.servingTickets,
          completedTodayTickets: metricsData.completedTodayTickets
        }
      };

      // 3. Outbound HTTPS upload
      const ackRes = await headOfficeClient.sendMetricsSnapshot(
        config.serviceUrl,
        this._credentials.branchApiKey,
        payload
      );

      // RACE CONDITION GUARD: Destination changed or disconnected while in-flight
      if (this._generation !== reqGen) {
        console.warn('⚠️ HeadOfficeWorker: In-flight metrics snapshot response discarded (generation changed).');
        this._inFlight = false;
        return;
      }

      const currentConfig = await dal.getHeadOfficeConfig();
      if (
        !currentConfig ||
        !currentConfig.enabled ||
        currentConfig.serviceUrl !== targetUrl ||
        currentConfig.pairingStatus !== 'paired' ||
        !this.hasCredentials() ||
        this._credentials?.branchApiKey !== targetApiKey
      ) {
        console.warn('⚠️ HeadOfficeWorker: In-flight metrics snapshot response discarded (configuration or credentials changed).');
        this._inFlight = false;
        return;
      }

      // 4. Success handling
      this._consecutiveErrors = 0;
      await dal.upsertHeadOfficeConfig({
        lastSyncAt: ackRes?.acknowledgedAt || new Date().toISOString(),
        lastError: null
      });

      this._inFlight = false;
      // Normal schedule: ~60s
      this._scheduleNext(this.intervalMs);
    } catch (err) {
      this._inFlight = false;

      // RACE CONDITION GUARD: Disregard errors if generation changed during in-flight request
      if (this._generation !== reqGen) {
        return;
      }

      const currentConfig = await dal.getHeadOfficeConfig().catch(() => null);
      if (!currentConfig || currentConfig.serviceUrl !== targetUrl || currentConfig.pairingStatus !== 'paired') {
        return;
      }

      if (err.code === 'CREDENTIALS_REVOKED') {
        console.warn('🛑 HeadOfficeWorker: Head Office revoked branch credentials.');
        this.clearCredentials();
        await dal.upsertHeadOfficeConfig({
          pairingStatus: 'error',
          lastError: 'Credentials revoked or expired by Head Office. Re-pairing is required.'
        });
        this._notifyStateChanged();
        return this._scheduleNext(30000);
      }

      // Connection or server error — apply capped backoff with jitter
      this._consecutiveErrors++;
      const jitter = Math.floor(Math.random() * 3000);
      const backoff = Math.min(
        this.maxBackoffMs,
        Math.floor(this.baseBackoffMs * Math.pow(1.5, Math.min(this._consecutiveErrors, 8))) + jitter
      );

      const safeMsg = err.message ? err.message.replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, 'Bearer ***') : 'Network error';
      await dal.upsertHeadOfficeConfig({
        lastError: safeMsg
      });

      this._scheduleNext(backoff);
    }
  }

  /**
   * Emit socket event to active admin clients if socket server is present.
   * @private
   */
  _notifyStateChanged() {
    if (this._io) {
      try {
        this._io.emit('head-office-status-changed', { timestamp: new Date().toISOString() });
      } catch (_) {}
    }
  }

  /**
   * Determine user-facing status string.
   * Canonical values:
   *   'disabled' | 'not_configured' | 'connecting' | 'pending_approval'
   *   | 'connected' | 'reconnecting' | 'error'
   *
   * Connected is returned ONLY after a verified Head Office acknowledgement
   * within the freshness window. Credentials alone never imply Connected.
   *
   * @param {object} config
   * @param {number} [nowMs] Optional timestamp for deterministic testing
   * @returns {'disabled'|'not_configured'|'connecting'|'pending_approval'|'connected'|'reconnecting'|'error'}
   */
  computeStatus(config, nowMs = Date.now()) {
    if (!config || !config.enabled) {
      return 'disabled';
    }
    if (!config.serviceUrl || !config.serviceUrl.trim()) {
      return 'not_configured';
    }
    if (config.pairingStatus === 'pending') {
      return 'pending_approval';
    }
    if (config.pairingStatus === 'error') {
      return 'error';
    }
    if (config.pairingStatus === 'paired') {
      if (!this.hasCredentials()) {
        return 'error';
      }
      // Honest Connected: require a recent verified acknowledgement.
      // Missing, stale, or errored sync → Reconnecting (safe retries continue in background).
      if (!config.lastSyncAt) {
        return 'reconnecting';
      }
      const syncTime = new Date(config.lastSyncAt).getTime();
      if (isNaN(syncTime) || (nowMs - syncTime) > this.ackFreshnessMs || config.lastError) {
        return 'reconnecting';
      }
      return 'connected';
    }
    // Enabled with URL but not yet paired — awaiting Connect / pairing code exchange
    return 'not_configured';
  }

  /**
   * Count of outbound snapshots awaiting Head Office acknowledgement.
   * Snapshot sync is idempotent (one durable pending unit while unpaired-from-ack).
   * @param {object} config
   * @param {number} [nowMs]
   * @returns {number}
   */
  computePendingRecords(config, nowMs = Date.now()) {
    if (!config || !config.enabled || config.pairingStatus !== 'paired' || !this.hasCredentials()) {
      return 0;
    }
    const status = this.computeStatus(config, nowMs);
    if (status === 'connected') return 0;
    if (status === 'reconnecting' || status === 'error') return 1;
    return 0;
  }

  /**
   * Disconnect from Head Office.
   * Stops transmission, attempts remote revocation with bounded 5s timeout,
   * clears local credentials, and resets pairing status.
   * Preserves branch UUID.
   * @returns {Promise<{ success: boolean, remoteRevocationConfirmed: boolean, message: string }>}
   */
  async disconnect() {
    // 1. Immediately invalidate in-flight requests and clear pending timers
    this.invalidateInFlight('disconnect');

    const config = await dal.getHeadOfficeConfig();
    let remoteRevocationConfirmed = false;

    // 2. Attempt remote revocation if credentials and URL exist
    if (config.serviceUrl && this.hasCredentials()) {
      try {
        const revokeRes = await headOfficeClient.revokeCredentials(
          config.serviceUrl,
          this._credentials.branchApiKey,
          config.branchUuid
        );
        remoteRevocationConfirmed = Boolean(revokeRes.confirmed);
      } catch (_) {
        remoteRevocationConfirmed = false;
      }
    }

    // 3. Clear local credentials immediately (also increments generation)
    this.clearCredentials();

    // 4. Update database (preserving branchUuid)
    await dal.upsertHeadOfficeConfig({
      pairingStatus: 'unpaired',
      pairingCode: null,
      pairingToken: null,
      pairingExpiresAt: null,
      lastSyncAt: null,
      lastError: null
    });

    this._notifyStateChanged();

    const message = remoteRevocationConfirmed
      ? 'Disconnected successfully. Remote revocation confirmed by Head Office.'
      : 'Disconnected locally. Remote revocation unconfirmed (Head Office unreachable).';

    return {
      success: true,
      remoteRevocationConfirmed,
      message
    };
  }
}

module.exports = new HeadOfficeWorker();
module.exports.HeadOfficeWorker = HeadOfficeWorker;
