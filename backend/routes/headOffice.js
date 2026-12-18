const express = require('express');
const router = express.Router();
const os = require('os');
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const branchVault = require('../services/branchVault');
const headOfficeSyncPublisher = require('../services/headOfficeSyncPublisher');
const headOfficeFeedbackSyncWorker = require('../services/headOfficeFeedbackSyncWorker');
const branchRegistrationService = require('../services/branchRegistrationService');
const headOfficeClient = require('../services/headOfficeClient');
const headOfficeWorker = require('../services/headOfficeWorker');
const {
  validateHeadOfficeUrl,
  redactSensitiveError,
  redactEndpointForDisplay
} = require('../utils/headOfficeUrlValidator');
const pkg = require('../../package.json');

/**
 * All Head Office settings endpoints require valid administrator credentials.
 */
router.use(authenticateToken, requireAdmin);

/**
 * Persist QMS_DISABLE_CLOUD_SYNC safely using sync router's atomic Windows-safe writer.
 * Always propagates persistence failures — never claims envDisabled when the write did not succeed.
 */
function persistAutoSyncFlag(enabled) {
  const syncRouter = require('./sync');
  if (syncRouter && typeof syncRouter.persistCloudSyncFlag === 'function') {
    syncRouter.persistCloudSyncFlag(Boolean(enabled));
    return;
  }
  const err = new Error('syncRouter.persistCloudSyncFlag is unavailable; cannot persist QMS_DISABLE_CLOUD_SYNC.');
  err.code = 'QMS_CONFIG_WRITE_FAILED';
  throw err;
}

/**
 * Stop both background cloud workers and verify their actual runtime state.
 * Never reports workers as stopped merely because stop() was invoked.
 */
function stopCloudWorkersSafely() {
  const stopErrors = {};
  try {
    headOfficeSyncPublisher.stop();
  } catch (err) {
    stopErrors.publisherStop = redactSensitiveError(err.message);
  }
  try {
    headOfficeFeedbackSyncWorker.stop();
  } catch (err) {
    stopErrors.feedbackWorkerStop = redactSensitiveError(err.message);
  }

  const publisherRunning = Boolean(headOfficeSyncPublisher.isRunning);
  const feedbackWorkerRunning = Boolean(headOfficeFeedbackSyncWorker.isRunning);
  if (publisherRunning && !stopErrors.publisherStop) {
    stopErrors.publisherStop = 'Head Office sync publisher remained running after stop() was invoked.';
  }
  if (feedbackWorkerRunning && !stopErrors.feedbackWorkerStop) {
    stopErrors.feedbackWorkerStop = 'Head Office feedback sync worker remained running after stop() was invoked.';
  }

  const publisherStopped = !publisherRunning && !stopErrors.publisherStop;
  const feedbackWorkerStopped = !feedbackWorkerRunning && !stopErrors.feedbackWorkerStop;
  const workersStopped = publisherStopped && feedbackWorkerStopped;

  return {
    publisherStopped,
    feedbackWorkerStopped,
    workersStopped,
    publisherRunning,
    feedbackWorkerRunning,
    stopErrors: Object.keys(stopErrors).length > 0 ? stopErrors : null
  };
}

/**
 * Phase 1A-R3/R4 safe enable precondition:
 * Ensures PostgreSQL holds an authoritative paused state BEFORE clearing any active
 * durable local pause intent, and NEVER swallows marker-deletion failures.
 * If marker removal fails:
 *  - keeps both publisher and feedback worker stopped & policy-blocked
 *  - compensates PostgreSQL and .env back to disabled
 *  - reports both original and compensation errors accurately, along with verified worker state
 */
async function ensurePauseIntentClearedBeforeEnable({ routeLabel, currentConfig, dbAlreadyPaused = false }) {
  const pauseIntent = branchVault.readDurablePauseIntent();
  const hasActiveIntent = Boolean(pauseIntent && pauseIntent.active);

  // If a durable pause intent is active (or indeterminate), ensure PostgreSQL is authoritatively
  // paused BEFORE attempting to remove the local pause intent file.
  if (hasActiveIntent && !dbAlreadyPaused) {
    const needsDbPause = Boolean(
      !currentConfig ||
      currentConfig.enabled !== false ||
      currentConfig.autoSyncEnabled !== false
    );
    if (needsDbPause) {
      try {
        await dal.upsertHeadOfficeConfig({
          enabled: false,
          autoSyncEnabled: false
        });
      } catch (prePauseErr) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_clear_failed');
        const stopState = stopCloudWorkersSafely();
        const safeErr = redactSensitiveError(prePauseErr.message);
        let envCompensated = false;
        let envCompensationError = null;
        try {
          persistAutoSyncFlag(false);
          envCompensated = true;
        } catch (envCompErr) {
          envCompensationError = redactSensitiveError(envCompErr.message);
          console.error(`❌ [${routeLabel}] .env disable compensation failed after pre-enable DB pause error:`, envCompensationError);
        }
        console.error(`❌ [${routeLabel}] Failed to ensure PostgreSQL paused before clearing durable pause intent:`, safeErr);
        const pausePending = branchVault.hasDurablePauseIntent();
        return {
          ok: false,
          httpStatus: 500,
          body: {
            success: false,
            code: prePauseErr.code || 'QMS_DB_PERSISTENCE_FAILED',
            pauseIntentCleared: false,
            pauseIntentPending: pausePending,
            publisherStopped: stopState.publisherStopped,
            feedbackWorkerStopped: stopState.feedbackWorkerStopped,
            workersStopped: stopState.workersStopped,
            publisherRunning: stopState.publisherRunning,
            stopErrors: stopState.stopErrors,
            compensationSucceeded: envCompensated,
            compensationError: envCompensationError,
            dbCompensated: false,
            dbCompensationError: safeErr,
            envCompensated,
            envCompensationError,
            durablePausePersisted: pausePending,
            error: `Unable to confirm PostgreSQL paused state before clearing durable pause intent (${safeErr}). Publishing remains blocked.`
          }
        };
      }
    }
  }

  // Always invoke clearDurablePauseIntent() before committing an enable transition so any
  // indeterminate or unwritable marker deletion error is surfaced fail-closed.
  try {
    branchVault.clearDurablePauseIntent();
  } catch (clearErr) {
    headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_clear_failed');
    const stopState = stopCloudWorkersSafely();

    const safeClearErr = redactSensitiveError(clearErr.message);
    let dbCompensated = false;
    let dbCompensationError = null;
    try {
      await dal.upsertHeadOfficeConfig({
        enabled: false,
        autoSyncEnabled: false,
        lastError: `Enable aborted: failed to clear durable pause intent (${clearErr.code || 'PAUSE_INTENT_CLEAR_FAILED'}).`
      });
      dbCompensated = true;
    } catch (dbCompErr) {
      dbCompensationError = redactSensitiveError(dbCompErr.message);
      console.error(`❌ [${routeLabel}] PostgreSQL compensation failed after pause-intent clear error:`, dbCompensationError);
    }

    let envCompensated = false;
    let envCompensationError = null;
    try {
      persistAutoSyncFlag(false);
      envCompensated = true;
    } catch (envCompErr) {
      envCompensationError = redactSensitiveError(envCompErr.message);
      console.error(`❌ [${routeLabel}] .env compensation failed after pause-intent clear error:`, envCompensationError);
    }

    let durablePausePersisted = branchVault.hasDurablePauseIntent();
    let durablePauseError = null;
    if (!durablePausePersisted) {
      try {
        branchVault.writeDurablePauseIntent({
          action: 'compensation_failed',
          reason: 'pause_intent_clear_failed'
        });
        durablePausePersisted = true;
      } catch (reWriteErr) {
        durablePauseError = redactSensitiveError(reWriteErr.message);
        console.error(`❌ [${routeLabel}] Unable to re-establish durable pause intent:`, durablePauseError);
      }
    }

    const compensationSucceeded = dbCompensated && envCompensated;
    const compErrors = [dbCompensationError, envCompensationError, durablePauseError].filter(Boolean);
    const compensationError = compErrors.length ? compErrors.join('; ') : null;

    console.error(`❌ [${routeLabel}] Failed to clear durable pause intent during enable:`, safeClearErr);
    return {
      ok: false,
      httpStatus: 500,
      body: {
        success: false,
        code: clearErr.code || 'PAUSE_INTENT_CLEAR_FAILED',
        pauseIntentCleared: false,
        pauseIntentPending: durablePausePersisted || true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        publisherRunning: stopState.publisherRunning,
        stopErrors: stopState.stopErrors,
        compensationSucceeded,
        compensationError,
        dbCompensated,
        dbCompensationError,
        envCompensated,
        envCompensationError,
        durablePausePersisted,
        error: compensationSucceeded
          ? `Failed to clear durable pause intent (${safeClearErr}). PostgreSQL and .env were compensated to disabled; publisher was not started.`
          : `Failed to clear durable pause intent (${safeClearErr}) AND compensation also failed (${compensationError}). Publishing remains blocked fail-closed.`
      }
    };
  }

  return { ok: true, cleared: hasActiveIntent };
}

/**
 * Write a best-effort, secret-free administrative audit log record to `activities`.
 */
async function recordHeadOfficeAudit(req, action, details, metadata = {}) {
  try {
    if (!dal || !dal.pool) return;
    const actor = req.user || {};
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const actorId = actor.id && uuidRegex.test(String(actor.id)) ? String(actor.id) : null;
    const actorUsername = String(actor.username || actor.email || 'admin').slice(0, 128);
    const actorDisplay = String(actor.full_name || actor.fullName || actorUsername).slice(0, 128);

    await dal.pool.query(
      `INSERT INTO activities (user_id, action, details, "user", user_name, metadata)
       VALUES (
         CASE WHEN $1::uuid IS NOT NULL THEN (SELECT id FROM users WHERE id = $1::uuid LIMIT 1) ELSE NULL END,
         $2, $3, $4, $5, $6::jsonb
       )`,
      [
        actorId,
        action,
        redactSensitiveError(String(details || '')),
        actorUsername,
        actorDisplay,
        JSON.stringify({
          source: 'head_office_connection_settings',
          actorUsername,
          actorRole: actor.role || 'admin',
          timestamp: new Date().toISOString(),
          ...metadata
        })
      ]
    );
  } catch (_) {
    // Audit logging must never break primary settings operations
  }
}

/**
 * Synchronize local `system_settings.branch_uuid` with the authoritative Head Office branch UUID
 * (best-effort, non-blocking).
 */
async function syncLocalBranchUuid(branchId) {
  try {
    if (!branchId || !dal || !dal.pool) return;
    await dal.pool.query('UPDATE system_settings SET branch_uuid = $1::uuid', [branchId]);
  } catch (_) {}
}

/**
 * Emit real-time Socket.IO connection updates to admin dashboards.
 */
function emitHeadOfficeSocketEvents(req, { isOnline, isPaused, status }) {
  try {
    const io = req.app && typeof req.app.get === 'function' ? req.app.get('io') : null;
    if (!io) return;
    io.emit('head-office-status-changed', {
      status,
      isOnline: Boolean(isOnline),
      isPaused: Boolean(isPaused),
      timestamp: new Date().toISOString()
    });
    io.emit('network-status', {
      isOnline: !isPaused && Boolean(isOnline),
      status: !isPaused && Boolean(isOnline) ? 'online' : 'offline'
    });
    io.emit('database-status', {
      status: 'Connected',
      mode: 'local_postgresql',
      cloudSync: isPaused ? 'paused' : (isOnline ? 'online' : 'offline')
    });
  } catch (_) {}
}

/**
 * Compute authoritative, honest connection status and synchronization health
 * directly from Windows DPAPI vault + HeadOfficeSyncPublisher + transactional outbox.
 *
 * SECURITY: Never includes raw API keys, activation codes, or Supabase credentials.
 */
async function buildUnifiedHeadOfficeState() {
  let config = null;
  let configReadError = null;
  try {
    config = await dal.getHeadOfficeConfig();
  } catch (cfgErr) {
    configReadError = cfgErr;
    config = {};
  }
  const vaultSummary = branchVault.getVaultSummary();

  let diagnostics;
  try {
    diagnostics = await headOfficeSyncPublisher.getDiagnostics();
  } catch (_) {
    diagnostics = {
      ...headOfficeSyncPublisher.getStatus(),
      outboxStats: {
        pendingCount: 0,
        deliveredCount: 0,
        failedCount: 0,
        blockedCount: 0,
        totalDeliveredEvents: 0,
        lastDeliveredOutboxId: 0,
        lastSyncAt: null,
        syncState: 'idle'
      }
    };
  }

  let feedbackSync = null;
  try {
    feedbackSync = await headOfficeFeedbackSyncWorker.getStatus();
  } catch (_) {}

  let metricsPreview = null;
  try {
    metricsPreview = await dal.getHeadOfficeMetrics();
  } catch (_) {}

  const outboxStats = diagnostics.outboxStats || {};
  const hasDpapiCreds = Boolean(vaultSummary.configured);
  const hasLegacyCreds = Boolean(headOfficeWorker && typeof headOfficeWorker.hasCredentials === 'function' && headOfficeWorker.hasCredentials());
  // Publisher credential eligibility is strictly Windows DPAPI installation credentials.
  const hasPublisherCredentials = hasDpapiCreds;
  const hasLegacyWorkerCredentials = hasLegacyCreds;
  const hasCredentials = hasPublisherCredentials;
  const syncPolicy = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
    env: process.env,
    headOfficeConfig: configReadError ? null : config,
    headOfficeConfigError: configReadError,
    hasCredentials: hasPublisherCredentials
  });
  const isPaused = Boolean(syncPolicy.isPaused);
  const pauseReason = syncPolicy.pauseReason || null;
  const safeConfigReadError = syncPolicy.configReadError || null;
  const osKillSwitchActive = Boolean(syncPolicy.osKillSwitchActive || headOfficeSyncPublisher.isOsKillSwitchActive());
  const durablePauseActive = Boolean(syncPolicy.durablePauseActive);
  const effectivePublishingEnabled = Boolean(syncPolicy.shouldStart);
  const savedAdminEnabled = Boolean(config.enabled);
  const savedAutoSyncEnabled = config.autoSyncEnabled !== false;
  const publisherRunning = Boolean(diagnostics.isRunning);
  const isRevoked = Boolean(diagnostics.isRevoked);
  const isSuspended = Boolean(diagnostics.isSuspended);
  const isAuthError = Boolean(diagnostics.isAuthError);
  const isProtocolUpgradeRequired = Boolean(diagnostics.isProtocolUpgradeRequired || diagnostics.protocolUpgradeRequired);
  const requiredProtocolVersion = diagnostics.requiredProtocolVersion || outboxStats.requiredProtocolVersion || null;
  const activeProtocolVersion = Number(diagnostics.activeProtocolVersion || outboxStats.syncProtocolVersion || 1);
  const watermarksReconciledAt = diagnostics.watermarksReconciledAt || outboxStats.watermarksReconciledAt || null;
  const watermarksReconciled = Boolean(watermarksReconciledAt);
  const isOnline = effectivePublishingEnabled ? Boolean(diagnostics.isOnline) : false;
  const isSyncing = effectivePublishingEnabled ? Boolean(diagnostics.isSyncing) : false;

  const pendingEvents = Number(outboxStats.pendingCount || 0);
  const deliveredEvents = Number(outboxStats.deliveredCount || 0);
  const blockedEvents = Number(outboxStats.blockedCount || 0);
  const failedEvents = Number(outboxStats.failedCount || 0);
  const totalDeliveredEvents = Number(outboxStats.totalDeliveredEvents || deliveredEvents);

  const lastSuccessfulSyncAt =
    diagnostics.lastSuccessfulSyncAt ||
    outboxStats.lastSyncAt ||
    config.lastSyncAt ||
    null;

  let status = 'not_configured';
  let statusLabel = 'Not Configured';
  let statusDescription = 'Register this branch using a Head Office one-time activation code to enable secure cloud synchronization.';
  let syncHealth = 'not_configured';

  if (hasPublisherCredentials) {
    if (safeConfigReadError) {
      status = 'error';
      statusLabel = 'Configuration Error';
      statusDescription = `Unable to read Head Office configuration from PostgreSQL (${safeConfigReadError}). Synchronization is held fail-closed until database configuration is readable.`;
      syncHealth = 'error';
    } else if (isRevoked) {
      status = isSuspended ? 'suspended' : 'revoked';
      statusLabel = isSuspended ? 'Suspended' : 'Revoked';
      statusDescription = isSuspended
        ? 'This branch installation has been suspended by Head Office. Local operations continue normally.'
        : 'This branch installation credential has been revoked by Head Office. Rotate credentials or re-register with a new activation code.';
      syncHealth = 'revoked';
    } else if (isProtocolUpgradeRequired) {
      status = 'upgrade_required';
      statusLabel = 'Upgrade Required';
      statusDescription = `Head Office requires sync protocol v${requiredProtocolVersion || 2}. Installation credentials remain valid and all pending local events are safely preserved. Upgrade QMS Universal to resume cloud synchronization.`;
      syncHealth = 'upgrade_required';
    } else if (isAuthError) {
      status = 'auth_error';
      statusLabel = 'Authentication Error';
      statusDescription = 'Head Office rejected the stored installation credential. Rotate the installation key to restore sync.';
      syncHealth = 'auth_error';
    } else if (isPaused) {
      status = 'paused';
      statusLabel = 'Paused';
      statusDescription = pauseReason === 'os_disabled'
        ? 'Cloud synchronization is disabled by the Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1). Local operations continue normally.'
        : pauseReason === 'pending_pause_reconciliation'
          ? 'Automatic synchronization is held fail-closed pending database pause reconciliation. Local queue and feedback events are safely buffered.'
          : 'Automatic synchronization is paused. Local queue and feedback events are safely buffered in the local outbox.';
      syncHealth = blockedEvents > 0 ? 'blocked_conflicts' : 'paused';
    } else if (isSyncing) {
      status = 'syncing';
      statusLabel = 'Syncing';
      statusDescription = 'Actively delivering buffered transactional outbox events to Head Office over HTTPS.';
      syncHealth = blockedEvents > 0 ? 'blocked_conflicts' : 'healthy';
    } else if (isOnline) {
      status = 'connected';
      statusLabel = 'Connected';
      statusDescription = 'Secure HTTPS connection verified with Head Office Portal. Transactional outbox delivery is healthy.';
      syncHealth = blockedEvents > 0 ? 'blocked_conflicts' : 'healthy';
    } else {
      status = 'reconnecting';
      statusLabel = 'Offline — Buffering';
      statusDescription = 'Head Office is currently unreachable. Local operations continue uninterrupted and events are buffered for automatic recovery.';
      syncHealth = blockedEvents > 0 ? 'blocked_conflicts' : 'offline';
    }
  } else if (vaultSummary.vaultErrorCode && vaultSummary.vaultErrorCode !== 'CREDENTIALS_UNAVAILABLE') {
    status = 'error';
    statusLabel = 'Vault Error';
    statusDescription = vaultSummary.vaultError || 'Unable to access Windows DPAPI credential vault.';
    syncHealth = 'error';
  } else if (hasLegacyWorkerCredentials) {
    // Legacy pairing credentials do NOT enable the DPAPI cloud publisher; never report healthy publisher.
    status = config.pairingStatus === 'pending' ? 'pending_approval' : 'legacy_credentials_only';
    statusLabel = status === 'pending_approval' ? 'Pending Approval' : 'Legacy Credentials Only';
    statusDescription = 'Legacy pairing credentials exist, but the Head Office Cloud Sync Publisher requires Windows DPAPI installation credentials. Register this branch to enable cloud publishing.';
    syncHealth = 'legacy_only';
  } else if (config.pairingStatus === 'pending') {
    status = 'pending_approval';
    statusLabel = 'Pending Approval';
    statusDescription = 'Branch pairing request is pending Head Office approval.';
    syncHealth = 'not_configured';
  } else if (!config.enabled && !config.portalUrl && !config.serviceUrl) {
    status = 'disabled';
    statusLabel = 'Not Connected';
    statusDescription = 'Local-first standalone mode. Configure your Head Office Portal URL and register this branch when ready.';
    syncHealth = 'not_configured';
  }

  const portalUrl = config.portalUrl || vaultSummary.portalUrl || config.serviceUrl || '';
  const safeLastError = safeConfigReadError || (diagnostics.lastError
    ? redactSensitiveError(diagnostics.lastError)
    : (vaultSummary.vaultError || (config.lastError ? redactSensitiveError(config.lastError) : null)));

  return {
    success: true,
    // Effective publishing state (NEVER misleadingly true when DPAPI credentials are absent or policy blocks sync)
    enabled: effectivePublishingEnabled,
    autoSyncEnabled: effectivePublishingEnabled,
    effectivePublishingEnabled,
    // Saved administrative preferences in PostgreSQL (strictly separated from effective publishing capability)
    savedAdminEnabled,
    savedAutoSyncEnabled,
    adminSyncPreference: {
      enabled: savedAdminEnabled,
      autoSyncEnabled: savedAutoSyncEnabled
    },
    syncIntervalSeconds: Number(config.syncIntervalSeconds || 5),
    portalUrl,
    serviceUrl: portalUrl,
    displayName: config.branchName || vaultSummary.branchName || config.displayName || 'QMS Branch',
    status,
    statusLabel,
    statusDescription,
    syncHealth,
    isRegistered: hasPublisherCredentials,
    hasPublisherCredentials,
    hasLegacyWorkerCredentials,
    hasCredentials,
    vaultInvalidated: Boolean(vaultSummary.vaultInvalidated),
    publisherRunning,
    osKillSwitchActive,
    durablePauseActive,
    isOnline,
    isSyncing,
    isPaused,
    pauseReason,
    configReadError: safeConfigReadError,
    legacyFallbackSuppressed: Boolean(vaultSummary.legacyFallbackSuppressed),
    isRevoked,
    isSuspended,
    isAuthError,
    isProtocolUpgradeRequired,
    protocolUpgradeRequired: isProtocolUpgradeRequired,
    requiredProtocolVersion,
    activeProtocolVersion,
    watermarksReconciledAt,
    watermarksReconciled,

    // Branch identity (zero hardcoded identifiers)
    branchIdentity: {
      branchId: vaultSummary.branchId || config.branchId || null,
      localBranchUuid: config.branchUuid || null,
      branchCode: config.branchCode || vaultSummary.branchCode || null,
      branchName: config.branchName || vaultSummary.branchName || config.displayName || 'QMS Branch',
      timezone: metricsPreview?.facilityTimezone || 'Asia/Karachi'
    },

    // Installation identity & DPAPI protection metadata (strictly secret-free)
    installationIdentity: {
      installationId: vaultSummary.installationId || config.installationId || null,
      installationCode: config.installationCode || vaultSummary.installationCode || branchRegistrationService.getDefaultInstallationCode(),
      installationName: config.installationName || vaultSummary.installationName || os.hostname(),
      hostname: os.hostname(),
      appVersion: pkg.version || '2.0.3',
      keyPrefix: vaultSummary.keyPrefix || null,
      maskedApiKey: vaultSummary.maskedApiKey || null,
      ingestEndpointDisplay: vaultSummary.endpointDisplay || config.ingestEndpointDisplay || null,
      protectionMode: vaultSummary.protectionMode || (process.platform === 'win32' ? 'windows_dpapi' : 'dev_vault_aes256_gcm'),
      protectionScope: vaultSummary.protectionScope || (process.platform === 'win32' ? 'CurrentUser' : 'local_dev'),
      registeredAt: config.registeredAt || vaultSummary.registeredAt || null,
      credentialsRotatedAt: config.credentialsRotatedAt || vaultSummary.rotatedAt || null
    },

    // Synchronization health & transactional outbox telemetry
    syncTelemetry: {
      pendingEvents,
      deliveredEvents,
      totalDeliveredEvents,
      blockedEvents,
      failedEvents,
      lastDeliveredOutboxId: Number(outboxStats.lastDeliveredOutboxId || 0),
      lastSuccessfulSyncAt,
      lastAttemptAt: diagnostics.lastSyncAttemptAt
        ? new Date(diagnostics.lastSyncAttemptAt).toISOString()
        : null,
      lastHeartbeatAt: diagnostics.lastHeartbeatAt || null,
      lastServerTime: diagnostics.lastServerTime || null,
      clockSkewSeconds: diagnostics.clockSkewSeconds !== undefined ? diagnostics.clockSkewSeconds : null,
      clockSkewWarning: Boolean(diagnostics.clockSkewWarning),
      consecutiveErrors: Number(diagnostics.consecutiveErrors || 0),
      backoffDelayMs: Number(diagnostics.backoffDelayMs || 0),
      nextRetryAttemptAt: diagnostics.nextRetryAttemptAt || null,
      lastError: safeLastError,
      lastErrorAt: diagnostics.lastErrorAt || null,
      syncState: isSyncing ? 'syncing' : (isProtocolUpgradeRequired ? 'upgrade_required' : (outboxStats.syncState || (isOnline ? 'idle' : 'offline'))),
      activeProtocolVersion,
      requiredProtocolVersion,
      watermarksReconciledAt,
      watermarksReconciled,
      syncedOnlyAfterCloudConfirmation: true
    },

    feedbackSync,
    metricsPreview,

    // Backward-compatible top-level fields for existing integrations & tests
    branchUuid: config.branchUuid,
    pairingStatus: hasDpapiCreds ? 'registered' : (config.pairingStatus || 'unpaired'),
    pairingCode: config.pairingCode || null,
    pairingUrl: config.pairingCode && config.serviceUrl
      ? `${config.serviceUrl.replace(/\/$/, '')}/pair?code=${config.pairingCode}`
      : null,
    pairingExpiresAt: config.pairingExpiresAt || null,
    lastSyncAt: lastSuccessfulSyncAt,
    lastSuccessfulSyncAt,
    pendingRecords: hasDpapiCreds ? pendingEvents : headOfficeWorker.computePendingRecords(config),
    lastError: safeLastError
  };
}

/**
 * GET /api/settings/head-office
 * Retrieves current Head Office connection configuration, branch/installation identity,
 * DPAPI protection summary, transactional outbox telemetry, and sync health.
 * SECURITY: Raw installation API keys are NEVER returned to the client.
 */
router.get('/', async (req, res) => {
  try {
    const state = await buildUnifiedHeadOfficeState();
    res.json(state);
  } catch (err) {
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Error fetching head office config:', safeMsg);
    res.status(500).json({ success: false, error: safeMsg });
  }
});

/**
 * PUT /api/settings/head-office
 * Updates non-secret Head Office connection settings (Portal URL, display name,
 * installation label, enable/auto-sync preference, sync interval).
 */
router.put('/', async (req, res) => {
  try {
    const body = req.body || {};
    branchRegistrationService.assertNoLegacySupabaseCredentials(body);

    const {
      enabled,
      autoSyncEnabled,
      portalUrl,
      serviceUrl,
      displayName,
      installationName,
      installationCode,
      syncIntervalSeconds
    } = body;

    const current = await dal.getHeadOfficeConfig();
    const rawUrlInput = portalUrl !== undefined ? portalUrl : serviceUrl;

    let cleanUrl = current.portalUrl || current.serviceUrl || null;
    let urlChanged = false;

    if (rawUrlInput !== undefined) {
      if (rawUrlInput && typeof rawUrlInput === 'string' && rawUrlInput.trim()) {
        const validated = validateHeadOfficeUrl(rawUrlInput.trim());
        cleanUrl = validated.origin + validated.pathname.replace(/\/+$/, '');
        const existingNormalized = (current.portalUrl || current.serviceUrl || '').replace(/\/+$/, '');
        if (cleanUrl !== existingNormalized) {
          urlChanged = true;
        }
      } else {
        cleanUrl = null;
        if (current.portalUrl || current.serviceUrl) urlChanged = true;
      }
    }

    const updates = {};
    if (enabled !== undefined) updates.enabled = Boolean(enabled);
    if (autoSyncEnabled !== undefined) updates.autoSyncEnabled = Boolean(autoSyncEnabled);
    if (rawUrlInput !== undefined) {
      updates.portalUrl = cleanUrl;
      updates.serviceUrl = cleanUrl;
    }
    if (displayName !== undefined && typeof displayName === 'string') {
      const trimmedName = displayName.trim() || 'QMS Branch';
      updates.displayName = trimmedName;
      updates.branchName = trimmedName;
    }
    if (installationName !== undefined && typeof installationName === 'string') {
      updates.installationName = installationName.trim().slice(0, 120) || os.hostname();
    }
    if (installationCode !== undefined && typeof installationCode === 'string' && installationCode.trim()) {
      updates.installationCode = branchRegistrationService.normalizeInstallationCode(installationCode);
    }
    if (syncIntervalSeconds !== undefined && syncIntervalSeconds !== null && syncIntervalSeconds !== '') {
      const parsed = parseInt(syncIntervalSeconds, 10);
      if (!Number.isFinite(parsed) || parsed < 5 || parsed > 300) {
        return res.status(400).json({
          success: false,
          code: 'QMS_INVALID_SYNC_INTERVAL',
          error: 'Sync interval must be between 5 and 300 seconds.'
        });
      }
      updates.syncIntervalSeconds = parsed;
    }

    // Changing destination URL invalidates credentials issued for a previous Head Office server
    // and suppresses legacy vault fallback so old credentials cannot resurrect across restarts.
    const hasVaultCreds = branchVault.hasCredentials();
    const isPausing = !urlChanged && (updates.enabled === false || updates.autoSyncEnabled === false);
    const isEnabling = !urlChanged && !isPausing && (updates.enabled === true || updates.autoSyncEnabled === true) && hasVaultCreds;
    let operationOutcomes = null;

    if (urlChanged) {
      // 1. Immediately stop both workers, verify actual runtime state, and block publishing in-process.
      headOfficeWorker.invalidateInFlight('url_changed');
      headOfficeSyncPublisher.setPolicyBlocked(true, 'url_changed');
      const stopState = stopCloudWorkersSafely();

      const outcomes = {
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        pauseIntentPersisted: false,
        pauseIntentCleared: false,
        pauseIntentPending: false,
        credentialsInvalidated: false,
        dbPaused: false,
        envDisabled: false
      };
      const errors = {};
      if (stopState.stopErrors) {
        Object.assign(errors, stopState.stopErrors);
      }
      let primaryErrorCode = stopState.workersStopped ? null : 'QMS_WORKER_STOP_FAILED';
      let vaultErrorHttpStatus = null;
      let invalidationMarkerWritten = false;

      // 2. Attempt durable pause-intent persistence (non-short-circuiting).
      try {
        branchVault.writeDurablePauseIntent({ action: 'disconnect', reason: 'url_changed' });
        outcomes.pauseIntentPersisted = true;
      } catch (intentErr) {
        errors.pauseIntent = redactSensitiveError(intentErr.message);
        if (!primaryErrorCode) primaryErrorCode = intentErr.code || 'PAUSE_INTENT_WRITE_FAILED';
        console.error('❌ [PUT /api/settings/head-office] Failed to persist durable pause intent on URL change:', errors.pauseIntent);
      }

      // 3. Attempt credential invalidation (non-short-circuiting — always continue to PostgreSQL & .env fail-safes).
      try {
        headOfficeWorker.clearCredentials();
      } catch (legacyClearErr) {
        errors.legacyCredentials = redactSensitiveError(legacyClearErr.message);
        console.error('⚠️ [PUT /api/settings/head-office] Legacy credential cleanup failed on URL change:', errors.legacyCredentials);
      }

      try {
        branchVault.clearCredentials({ reason: 'url_changed' });
        invalidationMarkerWritten = branchVault.isVaultInvalidated();
        if (branchVault.hasCredentials()) {
          errors.credentials = 'Previous Head Office credentials remain usable after invalidation attempt.';
          primaryErrorCode = 'VAULT_CREDENTIALS_STILL_USABLE';
        } else {
          outcomes.credentialsInvalidated = true;
        }
      } catch (clearErr) {
        invalidationMarkerWritten = Boolean(clearErr && clearErr.invalidationMarkerWritten) || branchVault.isVaultInvalidated();
        errors.credentials = redactSensitiveError(clearErr.message);
        primaryErrorCode = clearErr.code || 'VAULT_INVALIDATION_FAILED';
        if (clearErr && clearErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED') {
          vaultErrorHttpStatus = 403;
        }
        console.error('❌ [PUT /api/settings/head-office] Credential invalidation failed on URL change:', errors.credentials);
      }

      // 4. ALWAYS attempt PostgreSQL disabled-state & unpaired update, even if vault operations failed.
      updates.enabled = false;
      updates.autoSyncEnabled = false;
      updates.pairingStatus = 'unpaired';
      updates.pairingCode = null;
      updates.pairingToken = null;
      updates.pairingExpiresAt = null;
      updates.branchId = null;
      updates.installationId = null;
      updates.ingestEndpointDisplay = null;
      updates.registeredAt = null;
      updates.lastSyncAt = null;
      updates.lastError = cleanUrl
        ? 'Head Office URL changed. Fresh branch registration required.'
        : 'Head Office URL cleared.';

      try {
        await dal.upsertHeadOfficeConfig(updates);
        outcomes.dbPaused = true;
        if (typeof headOfficeSyncPublisher.resetWatermarkReconciliationState === 'function') {
          await headOfficeSyncPublisher.resetWatermarkReconciliationState({ clearPersisted: true });
        }
      } catch (dbErr) {
        errors.database = redactSensitiveError(dbErr.message);
        if (!primaryErrorCode) primaryErrorCode = dbErr.code || 'QMS_DB_PERSISTENCE_FAILED';
        console.error('❌ [PUT /api/settings/head-office] Failed to persist URL change & disabled state to PostgreSQL:', errors.database);
      }

      // 5. Clear durable pause intent only when BOTH PostgreSQL pause AND credential invalidation succeeded.
      //    NEVER hide pause-intent cleanup errors; a remaining pause intent continues blocking future enables.
      if (outcomes.dbPaused && outcomes.credentialsInvalidated) {
        try {
          branchVault.clearDurablePauseIntent();
          outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
          outcomes.pauseIntentCleared = !outcomes.pauseIntentPending;
          if (outcomes.pauseIntentPending) {
            errors.pauseIntentClear = 'Durable pause intent remains active or indeterminate after cleanup.';
            if (!primaryErrorCode) primaryErrorCode = 'PAUSE_INTENT_CLEAR_FAILED';
          }
        } catch (clearIntentErr) {
          outcomes.pauseIntentCleared = false;
          outcomes.pauseIntentPending = true;
          errors.pauseIntentClear = redactSensitiveError(clearIntentErr.message);
          if (!primaryErrorCode) primaryErrorCode = clearIntentErr.code || 'PAUSE_INTENT_CLEAR_FAILED';
          console.error('❌ [PUT /api/settings/head-office] Failed to clear reconciled pause intent after URL change:', errors.pauseIntentClear);
        }
      } else {
        outcomes.pauseIntentCleared = false;
        outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
      }

      // 6. ALWAYS attempt .env emergency disable unconditionally — only set envDisabled=true on actual success.
      try {
        persistAutoSyncFlag(false);
        outcomes.envDisabled = true;
      } catch (envErr) {
        errors.env = redactSensitiveError(envErr.message);
        if (!primaryErrorCode) primaryErrorCode = envErr.code || 'QMS_CONFIG_WRITE_FAILED';
        console.error('❌ [PUT /api/settings/head-office] Failed to mirror URL-change disable state to .env:', errors.env);
      }

      // 7. Never report success if worker stop, credential invalidation, PostgreSQL update, .env disable, or pause-intent cleanup failed.
      if (!outcomes.workersStopped || !outcomes.credentialsInvalidated || !outcomes.dbPaused || !outcomes.envDisabled || outcomes.pauseIntentPending) {
        const anyDurablePersisted = outcomes.pauseIntentPersisted || outcomes.dbPaused || outcomes.envDisabled;
        const httpCode = !anyDurablePersisted
          ? 500
          : (vaultErrorHttpStatus && outcomes.workersStopped && outcomes.dbPaused && outcomes.envDisabled && !outcomes.pauseIntentPending ? vaultErrorHttpStatus : 500);
        const code = !anyDurablePersisted
          ? 'QMS_ALL_DURABLE_PERSISTENCE_FAILED'
          : (primaryErrorCode || 'QMS_URL_CHANGE_INCOMPLETE');
        const errorMsg = !anyDurablePersisted
          ? 'All durable persistence stores (pause intent, vault invalidation, PostgreSQL, and .env) failed; reboot persistence could not be guaranteed.'
          : `Head Office URL change completed only partially (${Object.keys(errors).join(', ')} failed). Available fail-safe stores were updated and publishing remains blocked.`;
        return res.status(httpCode).json({
          success: false,
          code,
          publisherStopped: outcomes.publisherStopped,
          feedbackWorkerStopped: outcomes.feedbackWorkerStopped,
          workersStopped: outcomes.workersStopped,
          stopErrors: stopState.stopErrors,
          pauseIntentPersisted: outcomes.pauseIntentPersisted,
          durablePausePersisted: outcomes.pauseIntentPersisted,
          pauseIntentCleared: outcomes.pauseIntentCleared,
          pauseIntentPending: outcomes.pauseIntentPending,
          credentialsInvalidated: outcomes.credentialsInvalidated,
          invalidationMarkerWritten,
          credentialsUsable: branchVault.hasCredentials(),
          dbPaused: outcomes.dbPaused,
          dbPersisted: outcomes.dbPaused,
          envDisabled: outcomes.envDisabled,
          rebootPersistenceGuaranteed: anyDurablePersisted,
          operations: outcomes,
          errors,
          error: errorMsg
        });
      }
      operationOutcomes = outcomes;
    } else if (isPausing) {
      // Pausing ALWAYS stops publishing immediately, verifies worker state, and attempts EVERY independent fail-safe store unconditionally.
      headOfficeWorker.invalidateInFlight('disabled');
      headOfficeSyncPublisher.setPolicyBlocked(true, 'admin_paused');
      const stopState = stopCloudWorkersSafely();
      updates.enabled = false;
      updates.autoSyncEnabled = false;

      const outcomes = {
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        pauseIntentPersisted: false,
        pauseIntentCleared: false,
        pauseIntentPending: false,
        dbPaused: false,
        envDisabled: false
      };
      const errors = {};
      if (stopState.stopErrors) {
        Object.assign(errors, stopState.stopErrors);
      }
      let primaryErrorCode = stopState.workersStopped ? null : 'QMS_WORKER_STOP_FAILED';

      try {
        branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'settings_paused' });
        outcomes.pauseIntentPersisted = true;
      } catch (intentErr) {
        errors.pauseIntent = redactSensitiveError(intentErr.message);
        console.error('❌ [PUT /api/settings/head-office] Failed to persist durable local pause intent:', errors.pauseIntent);
      }

      try {
        await dal.upsertHeadOfficeConfig(updates);
        outcomes.dbPaused = true;
        if (typeof headOfficeSyncPublisher.resetWatermarkReconciliationState === 'function') {
          await headOfficeSyncPublisher.resetWatermarkReconciliationState({ clearPersisted: true });
        }
      } catch (dbErr) {
        errors.database = redactSensitiveError(dbErr.message);
        if (!primaryErrorCode) primaryErrorCode = dbErr.code || 'QMS_DB_PERSISTENCE_FAILED';
        console.error('❌ [PUT /api/settings/head-office] Failed to persist paused state in PostgreSQL:', errors.database);
      }

      if (outcomes.dbPaused) {
        try {
          branchVault.clearDurablePauseIntent();
          outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
          outcomes.pauseIntentCleared = !outcomes.pauseIntentPending;
          if (outcomes.pauseIntentPending) {
            errors.pauseIntentClear = 'Durable pause intent remains active or indeterminate after cleanup.';
            if (!primaryErrorCode) primaryErrorCode = 'PAUSE_INTENT_CLEAR_FAILED';
          }
        } catch (clearIntentErr) {
          outcomes.pauseIntentCleared = false;
          outcomes.pauseIntentPending = true;
          errors.pauseIntentClear = redactSensitiveError(clearIntentErr.message);
          if (!primaryErrorCode) primaryErrorCode = clearIntentErr.code || 'PAUSE_INTENT_CLEAR_FAILED';
          console.error('❌ [PUT /api/settings/head-office] Failed to clear reconciled pause intent:', errors.pauseIntentClear);
        }
      } else {
        outcomes.pauseIntentCleared = false;
        outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
      }

      // Always attempt .env disable unconditionally on pause — NEVER set envDisabled=true unless it actually succeeds.
      try {
        persistAutoSyncFlag(false);
        outcomes.envDisabled = true;
      } catch (envErr) {
        errors.env = redactSensitiveError(envErr.message);
        if (!primaryErrorCode) primaryErrorCode = envErr.code || 'QMS_CONFIG_WRITE_FAILED';
        console.error('❌ [PUT /api/settings/head-office] Failed to mirror pause into .env:', errors.env);
      }

      if (!outcomes.workersStopped || !outcomes.dbPaused || !outcomes.envDisabled || outcomes.pauseIntentPending) {
        const anyDurablePersisted = outcomes.pauseIntentPersisted || outcomes.dbPaused || outcomes.envDisabled;
        return res.status(500).json({
          success: false,
          code: !anyDurablePersisted ? 'QMS_ALL_DURABLE_PERSISTENCE_FAILED' : (primaryErrorCode || 'QMS_PAUSE_INCOMPLETE'),
          publisherStopped: outcomes.publisherStopped,
          feedbackWorkerStopped: outcomes.feedbackWorkerStopped,
          workersStopped: outcomes.workersStopped,
          stopErrors: stopState.stopErrors,
          pauseIntentPersisted: outcomes.pauseIntentPersisted,
          durablePausePersisted: outcomes.pauseIntentPersisted,
          pauseIntentCleared: outcomes.pauseIntentCleared,
          pauseIntentPending: outcomes.pauseIntentPending,
          dbPaused: outcomes.dbPaused,
          dbPersisted: outcomes.dbPaused,
          envDisabled: outcomes.envDisabled,
          rebootPersistenceGuaranteed: anyDurablePersisted,
          operations: outcomes,
          errors,
          error: !anyDurablePersisted
            ? 'All durable persistence stores failed; reboot persistence could not be guaranteed.'
            : `Head Office pause completed only partially (${Object.keys(errors).join(', ')} failed). Publishing remains policy-blocked.`
        });
      }
      operationOutcomes = outcomes;
    } else if (isEnabling) {
      if (headOfficeSyncPublisher.isOsKillSwitchActive()) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'os_disabled');
        const stopState = stopCloudWorkersSafely();
        return res.status(409).json({
          success: false,
          code: 'QMS_OS_KILL_SWITCH_ACTIVE',
          osKillSwitchActive: true,
          publisherStopped: stopState.publisherStopped,
          feedbackWorkerStopped: stopState.feedbackWorkerStopped,
          workersStopped: stopState.workersStopped,
          publisherRunning: stopState.publisherRunning,
          stopErrors: stopState.stopErrors,
          error: 'Cloud synchronization is disabled by the Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1). Remove the OS override before enabling publishing.'
        });
      }

      // Clear any local pause intent WHILE PostgreSQL remains authoritatively paused, BEFORE committing enable.
      const pauseClear = await ensurePauseIntentClearedBeforeEnable({
        routeLabel: 'PUT /api/settings/head-office',
        currentConfig: current
      });
      if (!pauseClear.ok) {
        return res.status(pauseClear.httpStatus).json(pauseClear.body);
      }

      // Enabling persists PostgreSQL and .env BEFORE starting publisher.
      updates.enabled = true;
      updates.autoSyncEnabled = true;
      await dal.upsertHeadOfficeConfig(updates);
      try {
        persistAutoSyncFlag(true);
      } catch (envErr) {
        let compensationSucceeded = true;
        let compensationError = null;
        let durablePausePersisted = false;
        let stopState = null;
        try {
          await dal.upsertHeadOfficeConfig({
            enabled: false,
            autoSyncEnabled: false
          });
        } catch (compErr) {
          compensationSucceeded = false;
          compensationError = redactSensitiveError(compErr.message);
          headOfficeSyncPublisher.setPolicyBlocked(true, 'compensation_failed');
          stopState = stopCloudWorkersSafely();
          try {
            branchVault.writeDurablePauseIntent({
              action: 'compensation_failed',
              reason: 'settings_enable_env_write_db_compensation_failed'
            });
            durablePausePersisted = true;
          } catch (reWriteErr) {
            console.error('❌ [PUT /api/settings/head-office] Failed to write durable pause intent after DB compensation failure:', redactSensitiveError(reWriteErr.message));
          }
          console.error('❌ [PUT /api/settings/head-office] DB compensation failed after .env error:', compensationError);
        }
        console.error('❌ [PUT /api/settings/head-office] Failed to persist enabled flag in .env:', redactSensitiveError(envErr.message));
        return res.status(500).json({
          success: false,
          code: envErr.code || 'QMS_CONFIG_WRITE_FAILED',
          compensationSucceeded,
          compensationError,
          durablePausePersisted,
          ...(stopState ? {
            publisherStopped: stopState.publisherStopped,
            feedbackWorkerStopped: stopState.feedbackWorkerStopped,
            workersStopped: stopState.workersStopped,
            stopErrors: stopState.stopErrors
          } : {}),
          error: compensationSucceeded
            ? 'Failed to persist cloud synchronization flag in .env. Publisher was not started.'
            : 'Failed to persist cloud synchronization flag in .env AND rolling back PostgreSQL enabled state also failed. Publishing is held fail-closed.'
        });
      }

      if (branchVault.hasDurablePauseIntent()) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_indeterminate');
        const stopState = stopCloudWorkersSafely();
        let dbCompensated = false;
        let envCompensated = false;
        try {
          await dal.upsertHeadOfficeConfig({ enabled: false, autoSyncEnabled: false });
          dbCompensated = true;
        } catch (e) {
          console.error('❌ [PUT /api/settings/head-office] DB rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        try {
          persistAutoSyncFlag(false);
          envCompensated = true;
        } catch (e) {
          console.error('❌ [PUT /api/settings/head-office] .env rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        return res.status(500).json({
          success: false,
          code: 'PAUSE_INTENT_STILL_ACTIVE',
          pauseIntentCleared: false,
          pauseIntentPending: true,
          publisherStopped: stopState.publisherStopped,
          feedbackWorkerStopped: stopState.feedbackWorkerStopped,
          workersStopped: stopState.workersStopped,
          publisherRunning: stopState.publisherRunning,
          stopErrors: stopState.stopErrors,
          dbCompensated,
          envCompensated,
          error: 'Durable pause intent remains active or indeterminate; publishing was not started.'
        });
      }

      headOfficeSyncPublisher.setPolicyBlocked(false, null);
      const intervalMs = (updates.syncIntervalSeconds || current.syncIntervalSeconds || 5) * 1000;
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(intervalMs);
      headOfficeFeedbackSyncWorker.start();
    } else {
      await dal.upsertHeadOfficeConfig(updates);
    }

    const state = await buildUnifiedHeadOfficeState();

    emitHeadOfficeSocketEvents(req, {
      isOnline: state.isOnline,
      isPaused: state.isPaused,
      status: state.status
    });

    res.json({
      success: true,
      ...(operationOutcomes ? {
        publisherStopped: operationOutcomes.publisherStopped,
        feedbackWorkerStopped: operationOutcomes.feedbackWorkerStopped,
        workersStopped: operationOutcomes.workersStopped,
        pauseIntentCleared: operationOutcomes.pauseIntentCleared,
        pauseIntentPending: operationOutcomes.pauseIntentPending,
        dbPaused: operationOutcomes.dbPaused,
        envDisabled: operationOutcomes.envDisabled,
        ...(Object.prototype.hasOwnProperty.call(operationOutcomes, 'credentialsInvalidated')
          ? { credentialsInvalidated: operationOutcomes.credentialsInvalidated }
          : {}),
        operations: operationOutcomes
      } : {}),
      config: state
    });
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 400;
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Error updating head office config:', safeMsg);
    res.status(httpStatus).json({ success: false, code: err.code || 'QMS_CONFIG_UPDATE_FAILED', error: safeMsg });
  }
});

/**
 * POST /api/settings/head-office/discover
 * Probes a candidate Head Office Portal HTTPS URL for dynamic endpoint discovery
 * (`/.well-known/qms-head-office.json` -> `/api/branch/discover` -> static fallback).
 * Returns strictly validated, display-safe endpoint metadata without storing secrets.
 */
router.post('/discover', async (req, res) => {
  try {
    const body = req.body || {};
    branchRegistrationService.assertNoLegacySupabaseCredentials(body);
    const config = await dal.getHeadOfficeConfig();
    const portalUrl = String(body.portalUrl || body.serviceUrl || config.portalUrl || config.serviceUrl || '').trim();
    if (!portalUrl) {
      return res.status(400).json({
        success: false,
        code: 'QMS_INVALID_URL',
        error: 'Head Office Portal HTTPS URL is required for endpoint discovery.'
      });
    }
    const discovered = await branchRegistrationService.discoverHeadOfficeEndpoints(portalUrl);
    res.json({
      success: true,
      discovered: Boolean(discovered.discovered),
      discoverySource: discovered.discoverySource || 'static_fallback',
      portalUrl: discovered.portalUrl,
      portalName: discovered.portalName || null,
      apiVersion: discovered.apiVersion || null,
      activateEndpointDisplay: redactEndpointForDisplay(discovered.activateEndpoint),
      ingestEndpointDisplay: redactEndpointForDisplay(discovered.ingestEndpoint),
      feedbackSyncEndpointDisplay: redactEndpointForDisplay(discovered.feedbackSyncEndpoint),
      publicTrackingBaseUrl: discovered.publicTrackingBaseUrl || discovered.portalUrl
    });
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 400;
    res.status(httpStatus).json({
      success: false,
      code: err.code || 'QMS_DISCOVERY_FAILED',
      error: redactSensitiveError(err.message)
    });
  }
});

/**
 * POST /api/settings/head-office/test
 * Tests either:
 * - The active authenticated DPAPI connection against `branch-sync-ingest`, OR
 * - Pre-registration HTTPS reachability to a candidate Head Office Portal/Gateway URL.
 * Hardened with SSRF, DNS-rebinding connection-time validation, TLS 1.2+, and redirect rejection.
 */
router.post('/test', async (req, res) => {
  try {
    const body = req.body || {};
    branchRegistrationService.assertNoLegacySupabaseCredentials(body);
    const config = await dal.getHeadOfficeConfig();
    const targetUrl = body.portalUrl || body.serviceUrl || config.portalUrl || config.serviceUrl || null;
    const forceUnauthenticated = Boolean(body.forceUnauthenticated === true);

    const result = await branchRegistrationService.testHeadOfficeConnection({
      targetUrl,
      forceUnauthenticated
    });

    res.json(result);
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 400;
    res.status(httpStatus).json({
      success: false,
      code: err.code || 'QMS_INVALID_URL',
      message: redactSensitiveError(err.message)
    });
  }
});

/**
 * POST /api/settings/head-office/register
 * Secure Branch Registration Wizard endpoint.
 * Exchanges a one-time activation code (`ACT-XXXXXXXX-XXXXXXXX`) with Head Office over HTTPS
 * for unique, revocable installation credentials encrypted via Windows DPAPI.
 */
router.post('/register', async (req, res) => {
  try {
    const body = req.body || {};
    branchRegistrationService.assertNoLegacySupabaseCredentials(body);

    const config = await dal.getHeadOfficeConfig();
    const portalUrl = String(body.portalUrl || body.serviceUrl || config.portalUrl || config.serviceUrl || '').trim();
    if (!portalUrl) {
      return res.status(400).json({
        success: false,
        code: 'QMS_MISSING_PORTAL_URL',
        error: 'Head Office Portal HTTPS URL is required before registration.'
      });
    }

    const enableAutoSync = body.autoSyncEnabled !== false;
    if (enableAutoSync && headOfficeSyncPublisher.isOsKillSwitchActive()) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'os_disabled');
      const stopState = stopCloudWorkersSafely();
      return res.status(409).json({
        success: false,
        code: 'QMS_OS_KILL_SWITCH_ACTIVE',
        osKillSwitchActive: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        publisherRunning: stopState.publisherRunning,
        stopErrors: stopState.stopErrors,
        error: 'Cloud synchronization is disabled by the Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1). Remove the OS override before enabling publishing, or pass autoSyncEnabled: false to register in paused mode.'
      });
    }

    const registration = await branchRegistrationService.registerWithActivationCode({
      portalUrl,
      activationCode: body.activationCode,
      installationCode: body.installationCode || config.installationCode,
      installationName: body.installationName || config.installationName || os.hostname(),
      displayName: body.displayName || config.displayName,
      localBranchUuid: config.branchUuid,
      appVersion: pkg.version || '2.0.3'
    });

    const syncIntervalSeconds = Number.isFinite(Number(body.syncIntervalSeconds))
      ? Math.min(300, Math.max(5, parseInt(body.syncIntervalSeconds, 10)))
      : Number(config.syncIntervalSeconds || 5);

    // 1. If enabling auto-sync, clear any durable pause intent WHILE PostgreSQL remains
    //    authoritatively paused BEFORE committing enabled=true.
    if (enableAutoSync) {
      const pauseClear = await ensurePauseIntentClearedBeforeEnable({
        routeLabel: 'POST /api/settings/head-office/register',
        currentConfig: config
      });
      if (!pauseClear.ok) {
        return res.status(pauseClear.httpStatus).json({
          ...pauseClear.body,
          credentialsSaved: true
        });
      }
    }

    try {
      await dal.upsertHeadOfficeConfig({
        enabled: enableAutoSync,
        autoSyncEnabled: enableAutoSync,
        syncIntervalSeconds,
        portalUrl: registration.portalUrl,
        serviceUrl: registration.portalUrl,
        branchId: registration.branchId,
        branchCode: registration.branchCode,
        branchName: registration.branchName || config.displayName,
        displayName: registration.branchName || config.displayName,
        installationId: registration.installationId,
        installationCode: registration.installationCode,
        installationName: registration.installationName,
        ingestEndpointDisplay: registration.ingestEndpointDisplay,
        registeredAt: registration.registeredAt,
        pairingStatus: 'registered',
        pairingCode: null,
        pairingToken: null,
        pairingExpiresAt: null,
        lastSyncAt: registration.verified ? new Date().toISOString() : null,
        lastError: registration.verified ? null : (registration.probeResult?.message || null),
        connectionMode: 'dpapi_gateway'
      });
    } catch (dbErr) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'partial_transition_db_failed');
      const stopState = stopCloudWorkersSafely();
      let durablePausePersisted = false;
      try {
        branchVault.writeDurablePauseIntent({
          action: 'partial_transition',
          reason: 'register_db_persist_failed'
        });
        durablePausePersisted = true;
      } catch (intentErr) {
        console.error('❌ [POST /api/settings/head-office/register] Failed to write durable pause intent after DB error:', redactSensitiveError(intentErr.message));
      }
      console.error('❌ [POST /api/settings/head-office/register] DPAPI credentials saved, but DB persist failed:', redactSensitiveError(dbErr.message));
      return res.status(500).json({
        success: false,
        code: dbErr.code || 'QMS_DB_PERSISTENCE_FAILED',
        credentialsSaved: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        stopErrors: stopState.stopErrors,
        durablePausePersisted,
        pauseIntentPending: durablePausePersisted || branchVault.hasDurablePauseIntent(),
        error: 'Branch credentials were saved in Windows DPAPI, but persisting Head Office configuration to PostgreSQL failed. Publishing is held fail-closed.'
      });
    }

    await syncLocalBranchUuid(registration.branchId);

    let pauseModeCleanup = null;
    if (!enableAutoSync) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'admin_paused');
      const stopState = stopCloudWorkersSafely();
      let pauseIntentCleared = false;
      let pauseIntentPending = false;
      let pauseIntentClearError = null;
      try {
        branchVault.clearDurablePauseIntent();
        pauseIntentPending = branchVault.hasDurablePauseIntent();
        pauseIntentCleared = !pauseIntentPending;
        if (pauseIntentPending) {
          pauseIntentClearError = 'Durable pause intent remains active or indeterminate after cleanup.';
        }
      } catch (clearIntentErr) {
        pauseIntentCleared = false;
        pauseIntentPending = true;
        pauseIntentClearError = redactSensitiveError(clearIntentErr.message);
        console.error('❌ [POST /api/settings/head-office/register] Registered paused, but failed to clear prior pause intent:', pauseIntentClearError);
      }
      pauseModeCleanup = { stopState, pauseIntentCleared, pauseIntentPending, pauseIntentClearError };
    }

    try {
      persistAutoSyncFlag(enableAutoSync);
    } catch (envErr) {
      headOfficeSyncPublisher.setPolicyBlocked(true, enableAutoSync ? 'env_write_failed' : 'db_paused');
      const stopState = stopCloudWorkersSafely();

      let compensationSucceeded = true;
      let compensationError = null;
      let durablePausePersisted = false;
      if (enableAutoSync) {
        try {
          await dal.upsertHeadOfficeConfig({
            enabled: false,
            autoSyncEnabled: false,
            lastError: 'Branch registered in DPAPI vault, but persisting QMS_DISABLE_CLOUD_SYNC=0 to .env failed.'
          });
        } catch (compErr) {
          compensationSucceeded = false;
          compensationError = redactSensitiveError(compErr.message);
          headOfficeSyncPublisher.setPolicyBlocked(true, 'compensation_failed');
          try {
            branchVault.writeDurablePauseIntent({
              action: 'compensation_failed',
              reason: 'register_env_write_db_compensation_failed'
            });
            durablePausePersisted = true;
          } catch (intentErr) {
            console.error('❌ [POST /api/settings/head-office/register] Failed to write durable pause intent after DB compensation failure:', redactSensitiveError(intentErr.message));
          }
          console.error('❌ [POST /api/settings/head-office/register] DB compensation failed after .env error:', compensationError);
        }
      }
      console.error('❌ [POST /api/settings/head-office/register] Failed to persist cloud sync flag in .env:', redactSensitiveError(envErr.message));
      return res.status(500).json({
        success: false,
        code: envErr.code || 'QMS_CONFIG_WRITE_FAILED',
        credentialsSaved: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        stopErrors: stopState.stopErrors,
        compensationSucceeded,
        compensationError,
        durablePausePersisted,
        envDisabled: false,
        error: compensationSucceeded
          ? 'Branch credentials were saved in Windows DPAPI, but persisting the synchronization flag to .env failed. Publisher was not started.'
          : 'Branch credentials were saved in Windows DPAPI, persisting the synchronization flag to .env failed, AND compensating PostgreSQL enabled state also failed. Publishing is held fail-closed.'
      });
    }

    if (pauseModeCleanup && (!pauseModeCleanup.stopState.workersStopped || pauseModeCleanup.pauseIntentPending)) {
      return res.status(500).json({
        success: false,
        code: !pauseModeCleanup.stopState.workersStopped ? 'QMS_WORKER_STOP_FAILED' : 'PAUSE_INTENT_CLEAR_FAILED',
        credentialsSaved: true,
        publisherStopped: pauseModeCleanup.stopState.publisherStopped,
        feedbackWorkerStopped: pauseModeCleanup.stopState.feedbackWorkerStopped,
        workersStopped: pauseModeCleanup.stopState.workersStopped,
        stopErrors: pauseModeCleanup.stopState.stopErrors,
        pauseIntentCleared: pauseModeCleanup.pauseIntentCleared,
        pauseIntentPending: pauseModeCleanup.pauseIntentPending,
        envDisabled: true,
        error: pauseModeCleanup.pauseIntentClearError || 'One or more cloud workers failed to stop during paused registration.'
      });
    }

    if (enableAutoSync) {
      if (branchVault.hasDurablePauseIntent()) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_indeterminate');
        const stopState = stopCloudWorkersSafely();
        let dbCompensated = false;
        let envCompensated = false;
        try {
          await dal.upsertHeadOfficeConfig({ enabled: false, autoSyncEnabled: false });
          dbCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/settings/head-office/register] DB rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        try {
          persistAutoSyncFlag(false);
          envCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/settings/head-office/register] .env rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        return res.status(500).json({
          success: false,
          code: 'PAUSE_INTENT_STILL_ACTIVE',
          credentialsSaved: true,
          pauseIntentCleared: false,
          pauseIntentPending: true,
          publisherStopped: stopState.publisherStopped,
          feedbackWorkerStopped: stopState.feedbackWorkerStopped,
          workersStopped: stopState.workersStopped,
          publisherRunning: stopState.publisherRunning,
          stopErrors: stopState.stopErrors,
          dbCompensated,
          envCompensated,
          error: 'Durable pause intent remains active or indeterminate; publishing was not started.'
        });
      }
      headOfficeSyncPublisher.setPolicyBlocked(false, null);
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(syncIntervalSeconds * 1000, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      if (registration.verified) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
      }
    }

    await recordHeadOfficeAudit(
      req,
      'HEAD_OFFICE_BRANCH_REGISTERED',
      `Registered branch installation '${registration.installationCode}' (${registration.installationId}) with Head Office Portal via one-time activation code.`,
      {
        branchId: registration.branchId,
        installationId: registration.installationId,
        installationCode: registration.installationCode,
        maskedApiKey: registration.maskedApiKey,
        verified: registration.verified
      }
    );

    const state = await buildUnifiedHeadOfficeState();
    emitHeadOfficeSocketEvents(req, {
      isOnline: state.isOnline,
      isPaused: state.isPaused,
      status: state.status
    });

    res.json({
      success: true,
      message: registration.verified
        ? 'Branch registered, credentials secured with Windows DPAPI, and connection verified.'
        : 'Branch registered and credentials secured with Windows DPAPI. Background synchronization will verify once Head Office is reachable.',
      registration: {
        branchId: registration.branchId,
        branchCode: registration.branchCode,
        branchName: registration.branchName,
        installationId: registration.installationId,
        installationCode: registration.installationCode,
        installationName: registration.installationName,
        maskedApiKey: registration.maskedApiKey,
        ingestEndpointDisplay: registration.ingestEndpointDisplay,
        registeredAt: registration.registeredAt,
        verified: registration.verified
      },
      config: state
    });
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 400;
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Head Office activation registration error:', safeMsg);
    res.status(httpStatus).json({
      success: false,
      code: err.code || 'QMS_REGISTRATION_FAILED',
      error: safeMsg
    });
  }
});

/**
 * POST /api/settings/head-office/provision
 * Alternative wizard path for Head Office administrators who pre-issued installation
 * credentials via the Head Office Portal `Register Installation` dialog.
 * Uses the exact same Windows DPAPI vault and sync publisher (zero parallel auth).
 */
router.post('/provision', async (req, res) => {
  try {
    const body = req.body || {};
    branchRegistrationService.assertNoLegacySupabaseCredentials(body);

    const config = await dal.getHeadOfficeConfig();
    const enableAutoSync = body.autoSyncEnabled !== false;
    if (enableAutoSync && headOfficeSyncPublisher.isOsKillSwitchActive()) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'os_disabled');
      const stopState = stopCloudWorkersSafely();
      return res.status(409).json({
        success: false,
        code: 'QMS_OS_KILL_SWITCH_ACTIVE',
        osKillSwitchActive: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        publisherRunning: stopState.publisherRunning,
        stopErrors: stopState.stopErrors,
        error: 'Cloud synchronization is disabled by the Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1). Remove the OS override before enabling publishing, or pass autoSyncEnabled: false to provision in paused mode.'
      });
    }

    const result = await branchRegistrationService.provisionInstallationCredentials({
      portalUrl: body.portalUrl || body.serviceUrl || config.portalUrl || config.serviceUrl,
      ingestEndpoint: body.ingestEndpoint || body.endpoint,
      branchId: body.branchId,
      branchCode: body.branchCode,
      branchName: body.branchName || body.displayName || config.displayName,
      installationId: body.installationId,
      installationCode: body.installationCode || config.installationCode,
      installationName: body.installationName || config.installationName || os.hostname(),
      apiKey: body.apiKey,
      verifyConnection: body.verifyConnection !== false
    });

    const syncIntervalSeconds = Number.isFinite(Number(body.syncIntervalSeconds))
      ? Math.min(300, Math.max(5, parseInt(body.syncIntervalSeconds, 10)))
      : Number(config.syncIntervalSeconds || 5);

    // 1. If enabling auto-sync, clear any durable pause intent WHILE PostgreSQL remains
    //    authoritatively paused BEFORE committing enabled=true.
    if (enableAutoSync) {
      const pauseClear = await ensurePauseIntentClearedBeforeEnable({
        routeLabel: 'POST /api/settings/head-office/provision',
        currentConfig: config
      });
      if (!pauseClear.ok) {
        return res.status(pauseClear.httpStatus).json({
          ...pauseClear.body,
          credentialsSaved: true
        });
      }
    }

    try {
      await dal.upsertHeadOfficeConfig({
        enabled: enableAutoSync,
        autoSyncEnabled: enableAutoSync,
        syncIntervalSeconds,
        portalUrl: result.portalUrl,
        serviceUrl: result.portalUrl,
        branchId: result.branchId,
        branchCode: result.branchCode,
        branchName: result.branchName || config.displayName,
        displayName: result.branchName || config.displayName,
        installationId: result.installationId,
        installationCode: result.installationCode,
        installationName: result.installationName,
        ingestEndpointDisplay: result.ingestEndpointDisplay,
        registeredAt: result.registeredAt,
        pairingStatus: 'registered',
        pairingCode: null,
        pairingToken: null,
        pairingExpiresAt: null,
        lastSyncAt: result.verified ? new Date().toISOString() : null,
        lastError: null,
        connectionMode: 'dpapi_gateway'
      });
    } catch (dbErr) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'partial_transition_db_failed');
      const stopState = stopCloudWorkersSafely();
      let durablePausePersisted = false;
      try {
        branchVault.writeDurablePauseIntent({
          action: 'partial_transition',
          reason: 'provision_db_persist_failed'
        });
        durablePausePersisted = true;
      } catch (intentErr) {
        console.error('❌ [POST /api/settings/head-office/provision] Failed to write durable pause intent after DB error:', redactSensitiveError(intentErr.message));
      }
      console.error('❌ [POST /api/settings/head-office/provision] DPAPI credentials saved, but DB persist failed:', redactSensitiveError(dbErr.message));
      return res.status(500).json({
        success: false,
        code: dbErr.code || 'QMS_DB_PERSISTENCE_FAILED',
        credentialsSaved: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        stopErrors: stopState.stopErrors,
        durablePausePersisted,
        pauseIntentPending: durablePausePersisted || branchVault.hasDurablePauseIntent(),
        error: 'Installation credentials were saved in Windows DPAPI, but persisting Head Office configuration to PostgreSQL failed. Publishing is held fail-closed.'
      });
    }

    await syncLocalBranchUuid(result.branchId);

    let pauseModeCleanup = null;
    if (!enableAutoSync) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'admin_paused');
      const stopState = stopCloudWorkersSafely();
      let pauseIntentCleared = false;
      let pauseIntentPending = false;
      let pauseIntentClearError = null;
      try {
        branchVault.clearDurablePauseIntent();
        pauseIntentPending = branchVault.hasDurablePauseIntent();
        pauseIntentCleared = !pauseIntentPending;
        if (pauseIntentPending) {
          pauseIntentClearError = 'Durable pause intent remains active or indeterminate after cleanup.';
        }
      } catch (clearIntentErr) {
        pauseIntentCleared = false;
        pauseIntentPending = true;
        pauseIntentClearError = redactSensitiveError(clearIntentErr.message);
        console.error('❌ [POST /api/settings/head-office/provision] Provisioned paused, but failed to clear prior pause intent:', pauseIntentClearError);
      }
      pauseModeCleanup = { stopState, pauseIntentCleared, pauseIntentPending, pauseIntentClearError };
    }

    try {
      persistAutoSyncFlag(enableAutoSync);
    } catch (envErr) {
      headOfficeSyncPublisher.setPolicyBlocked(true, enableAutoSync ? 'env_write_failed' : 'db_paused');
      const stopState = stopCloudWorkersSafely();

      let compensationSucceeded = true;
      let compensationError = null;
      let durablePausePersisted = false;
      if (enableAutoSync) {
        try {
          await dal.upsertHeadOfficeConfig({
            enabled: false,
            autoSyncEnabled: false,
            lastError: 'Credentials provisioned in DPAPI vault, but persisting QMS_DISABLE_CLOUD_SYNC=0 to .env failed.'
          });
        } catch (compErr) {
          compensationSucceeded = false;
          compensationError = redactSensitiveError(compErr.message);
          headOfficeSyncPublisher.setPolicyBlocked(true, 'compensation_failed');
          try {
            branchVault.writeDurablePauseIntent({
              action: 'compensation_failed',
              reason: 'provision_env_write_db_compensation_failed'
            });
            durablePausePersisted = true;
          } catch (intentErr) {
            console.error('❌ [POST /api/settings/head-office/provision] Failed to write durable pause intent after DB compensation failure:', redactSensitiveError(intentErr.message));
          }
          console.error('❌ [POST /api/settings/head-office/provision] DB compensation failed after .env error:', compensationError);
        }
      }
      console.error('❌ [POST /api/settings/head-office/provision] Failed to persist cloud sync flag in .env:', redactSensitiveError(envErr.message));
      return res.status(500).json({
        success: false,
        code: envErr.code || 'QMS_CONFIG_WRITE_FAILED',
        credentialsSaved: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        stopErrors: stopState.stopErrors,
        compensationSucceeded,
        compensationError,
        durablePausePersisted,
        envDisabled: false,
        error: compensationSucceeded
          ? 'Installation credentials were saved in Windows DPAPI, but persisting the synchronization flag to .env failed. Publisher was not started.'
          : 'Installation credentials were saved in Windows DPAPI, persisting the synchronization flag to .env failed, AND compensating PostgreSQL enabled state also failed. Publishing is held fail-closed.'
      });
    }

    if (pauseModeCleanup && (!pauseModeCleanup.stopState.workersStopped || pauseModeCleanup.pauseIntentPending)) {
      return res.status(500).json({
        success: false,
        code: !pauseModeCleanup.stopState.workersStopped ? 'QMS_WORKER_STOP_FAILED' : 'PAUSE_INTENT_CLEAR_FAILED',
        credentialsSaved: true,
        publisherStopped: pauseModeCleanup.stopState.publisherStopped,
        feedbackWorkerStopped: pauseModeCleanup.stopState.feedbackWorkerStopped,
        workersStopped: pauseModeCleanup.stopState.workersStopped,
        stopErrors: pauseModeCleanup.stopState.stopErrors,
        pauseIntentCleared: pauseModeCleanup.pauseIntentCleared,
        pauseIntentPending: pauseModeCleanup.pauseIntentPending,
        envDisabled: true,
        error: pauseModeCleanup.pauseIntentClearError || 'One or more cloud workers failed to stop during paused provisioning.'
      });
    }

    if (enableAutoSync) {
      if (branchVault.hasDurablePauseIntent()) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_indeterminate');
        const stopState = stopCloudWorkersSafely();
        let dbCompensated = false;
        let envCompensated = false;
        try {
          await dal.upsertHeadOfficeConfig({ enabled: false, autoSyncEnabled: false });
          dbCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/settings/head-office/provision] DB rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        try {
          persistAutoSyncFlag(false);
          envCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/settings/head-office/provision] .env rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        return res.status(500).json({
          success: false,
          code: 'PAUSE_INTENT_STILL_ACTIVE',
          credentialsSaved: true,
          pauseIntentCleared: false,
          pauseIntentPending: true,
          publisherStopped: stopState.publisherStopped,
          feedbackWorkerStopped: stopState.feedbackWorkerStopped,
          workersStopped: stopState.workersStopped,
          publisherRunning: stopState.publisherRunning,
          stopErrors: stopState.stopErrors,
          dbCompensated,
          envCompensated,
          error: 'Durable pause intent remains active or indeterminate; publishing was not started.'
        });
      }
      headOfficeSyncPublisher.setPolicyBlocked(false, null);
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(syncIntervalSeconds * 1000, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      if (result.verified) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
      }
    }

    await recordHeadOfficeAudit(
      req,
      'HEAD_OFFICE_INSTALLATION_PROVISIONED',
      `Provisioned branch installation '${result.installationCode}' (${result.installationId}) into Windows DPAPI vault.`,
      {
        branchId: result.branchId,
        installationId: result.installationId,
        installationCode: result.installationCode,
        maskedApiKey: result.maskedApiKey,
        verified: result.verified
      }
    );

    const state = await buildUnifiedHeadOfficeState();
    emitHeadOfficeSocketEvents(req, {
      isOnline: state.isOnline,
      isPaused: state.isPaused,
      status: state.status
    });

    res.json({
      success: true,
      message: result.verified
        ? 'Installation credentials verified and protected with Windows DPAPI.'
        : 'Installation credentials protected with Windows DPAPI (offline mode — will verify automatically when online).',
      registration: {
        branchId: result.branchId,
        branchCode: result.branchCode,
        branchName: result.branchName,
        installationId: result.installationId,
        installationCode: result.installationCode,
        installationName: result.installationName,
        maskedApiKey: result.maskedApiKey,
        ingestEndpointDisplay: result.ingestEndpointDisplay,
        registeredAt: result.registeredAt,
        verified: result.verified
      },
      config: state
    });
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 400;
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Head Office credential provisioning error:', safeMsg);
    res.status(httpStatus).json({
      success: false,
      code: err.code || 'QMS_PROVISION_FAILED',
      error: safeMsg
    });
  }
});

/**
 * POST /api/settings/head-office/sync-now
 * Immediately flushes pending transactional outbox events to Head Office (bypassing backoff)
 * and performs a best-effort feedback template/QR pull.
 */
router.post('/sync-now', async (req, res) => {
  try {
    if (!branchVault.hasCredentials()) {
      return res.status(400).json({
        success: false,
        code: 'CREDENTIALS_UNAVAILABLE',
        error: 'Branch is not registered with Head Office. Complete branch registration first.'
      });
    }

    if (headOfficeSyncPublisher.isRevoked) {
      return res.status(403).json({
        success: false,
        code: 'QMS_INSTALLATION_REVOKED',
        error: headOfficeSyncPublisher.isSuspended
          ? 'Installation is suspended by Head Office. Contact your Head Office administrator or rotate credentials.'
          : 'Installation credential is revoked by Head Office. Rotate credentials or re-register with a new activation code.'
      });
    }

    const hoCfg = await dal.getHeadOfficeConfig();
    const syncPolicy = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
      env: process.env,
      headOfficeConfig: hoCfg,
      hasCredentials: true
    });
    if (syncPolicy.isPaused || !syncPolicy.shouldStart) {
      const isOsKill = Boolean(syncPolicy.osKillSwitchActive);
      return res.status(isOsKill ? 409 : 400).json({
        success: false,
        code: isOsKill ? 'QMS_OS_KILL_SWITCH_ACTIVE' : 'QMS_SYNC_PAUSED',
        osKillSwitchActive: isOsKill,
        error: isOsKill
          ? 'Cloud synchronization is disabled by the Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1).'
          : 'Automatic synchronization is currently paused. Resume automatic sync before running Sync Now.'
      });
    }

    // If a periodic background sync cycle is already in flight, let it settle cleanly
    // before executing the explicit operator-triggered Sync Now pass.
    if (headOfficeSyncPublisher._inFlightSyncPromise) {
      await headOfficeSyncPublisher._inFlightSyncPromise.catch(() => {});
    }

    // Verify connectivity first if currently marked offline
    if (!headOfficeSyncPublisher.isOnline) {
      await headOfficeSyncPublisher.checkConnectivity();
    }

    const syncResult = await headOfficeSyncPublisher.syncOnce(undefined, null, null, { forceRetry: true });
    let feedbackPullResult = null;
    try {
      feedbackPullResult = await headOfficeFeedbackSyncWorker.pullOnce({ force: true });
    } catch (_) {}

    if (syncResult && (syncResult.status === 'success' || syncResult.status === 'up_to_date')) {
      await dal.upsertHeadOfficeConfig({
        lastSyncAt: new Date().toISOString(),
        lastError: null
      }).catch(() => {});
    }

    const state = await buildUnifiedHeadOfficeState();
    emitHeadOfficeSocketEvents(req, {
      isOnline: state.isOnline,
      isPaused: state.isPaused,
      status: state.status
    });

    res.json({
      success: syncResult.status !== 'network_error' && syncResult.status !== 'error' && syncResult.status !== 'revoked',
      syncResult,
      feedbackPullResult,
      config: state
    });
  } catch (err) {
    const safeMsg = redactSensitiveError(err.message);
    res.status(500).json({ success: false, error: safeMsg });
  }
});

/**
 * POST /api/settings/head-office/auto-sync
 * Enables or pauses automatic background synchronization and persists across restarts.
 */
router.post('/auto-sync', async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false;
    const rawInterval = req.body?.syncIntervalSeconds;
    const config = await dal.getHeadOfficeConfig();

    let intervalSeconds = Number(config.syncIntervalSeconds || 5);
    if (rawInterval !== undefined && rawInterval !== null && rawInterval !== '') {
      const parsed = parseInt(rawInterval, 10);
      if (!Number.isFinite(parsed) || parsed < 5 || parsed > 300) {
        return res.status(400).json({
          success: false,
          code: 'QMS_INVALID_SYNC_INTERVAL',
          error: 'Sync interval must be between 5 and 300 seconds.'
        });
      }
      intervalSeconds = parsed;
    }

    if (enabled && !branchVault.hasCredentials()) {
      return res.status(400).json({
        success: false,
        code: 'CREDENTIALS_UNAVAILABLE',
        error: 'Register this branch with Head Office before enabling automatic synchronization.'
      });
    }

    if (enabled && headOfficeSyncPublisher.isOsKillSwitchActive()) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'os_disabled');
      const stopState = stopCloudWorkersSafely();
      return res.status(409).json({
        success: false,
        code: 'QMS_OS_KILL_SWITCH_ACTIVE',
        osKillSwitchActive: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        publisherRunning: stopState.publisherRunning,
        stopErrors: stopState.stopErrors,
        error: 'Cloud synchronization is disabled by the Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1). Remove the OS override before enabling automatic synchronization.'
      });
    }

    let pauseOutcomes = null;
    if (!enabled) {
      // Pausing ALWAYS stops publishing immediately, verifies worker state, and attempts every independent fail-safe store.
      headOfficeSyncPublisher.setPolicyBlocked(true, 'admin_paused');
      const stopState = stopCloudWorkersSafely();

      const outcomes = {
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        pauseIntentPersisted: false,
        pauseIntentCleared: false,
        pauseIntentPending: false,
        dbPaused: false,
        envDisabled: false
      };
      const errors = {};
      if (stopState.stopErrors) {
        Object.assign(errors, stopState.stopErrors);
      }
      let primaryErrorCode = stopState.workersStopped ? null : 'QMS_WORKER_STOP_FAILED';

      try {
        branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'auto_sync_paused' });
        outcomes.pauseIntentPersisted = true;
      } catch (intentErr) {
        errors.pauseIntent = redactSensitiveError(intentErr.message);
        console.error('❌ [POST /api/settings/head-office/auto-sync] Failed to persist durable local pause intent:', errors.pauseIntent);
      }

      try {
        await dal.upsertHeadOfficeConfig({
          enabled: false,
          autoSyncEnabled: false,
          syncIntervalSeconds: intervalSeconds
        });
        outcomes.dbPaused = true;
      } catch (dbErr) {
        errors.database = redactSensitiveError(dbErr.message);
        if (!primaryErrorCode) primaryErrorCode = dbErr.code || 'QMS_DB_PERSISTENCE_FAILED';
        console.error('❌ [POST /api/settings/head-office/auto-sync] Failed to persist paused state in PostgreSQL:', errors.database);
      }

      if (outcomes.dbPaused) {
        try {
          branchVault.clearDurablePauseIntent();
          outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
          outcomes.pauseIntentCleared = !outcomes.pauseIntentPending;
          if (outcomes.pauseIntentPending) {
            errors.pauseIntentClear = 'Durable pause intent remains active or indeterminate after cleanup.';
            if (!primaryErrorCode) primaryErrorCode = 'PAUSE_INTENT_CLEAR_FAILED';
          }
        } catch (clearIntentErr) {
          outcomes.pauseIntentCleared = false;
          outcomes.pauseIntentPending = true;
          errors.pauseIntentClear = redactSensitiveError(clearIntentErr.message);
          if (!primaryErrorCode) primaryErrorCode = clearIntentErr.code || 'PAUSE_INTENT_CLEAR_FAILED';
          console.error('❌ [POST /api/settings/head-office/auto-sync] Failed to clear reconciled pause intent:', errors.pauseIntentClear);
        }
      } else {
        outcomes.pauseIntentCleared = false;
        outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
      }

      try {
        persistAutoSyncFlag(false);
        outcomes.envDisabled = true;
      } catch (envErr) {
        errors.env = redactSensitiveError(envErr.message);
        if (!primaryErrorCode) primaryErrorCode = envErr.code || 'QMS_CONFIG_WRITE_FAILED';
        console.error('❌ [POST /api/settings/head-office/auto-sync] Failed to mirror pause into .env:', errors.env);
      }

      if (!outcomes.workersStopped || !outcomes.dbPaused || !outcomes.envDisabled || outcomes.pauseIntentPending) {
        const anyDurablePersisted = outcomes.pauseIntentPersisted || outcomes.dbPaused || outcomes.envDisabled;
        return res.status(500).json({
          success: false,
          code: !anyDurablePersisted ? 'QMS_ALL_DURABLE_PERSISTENCE_FAILED' : (primaryErrorCode || 'QMS_PAUSE_INCOMPLETE'),
          publisherStopped: outcomes.publisherStopped,
          feedbackWorkerStopped: outcomes.feedbackWorkerStopped,
          workersStopped: outcomes.workersStopped,
          stopErrors: stopState.stopErrors,
          pauseIntentPersisted: outcomes.pauseIntentPersisted,
          durablePausePersisted: outcomes.pauseIntentPersisted,
          pauseIntentCleared: outcomes.pauseIntentCleared,
          pauseIntentPending: outcomes.pauseIntentPending,
          dbPaused: outcomes.dbPaused,
          dbPersisted: outcomes.dbPaused,
          envDisabled: outcomes.envDisabled,
          rebootPersistenceGuaranteed: anyDurablePersisted,
          operations: outcomes,
          errors,
          error: !anyDurablePersisted
            ? 'All durable persistence stores failed; reboot persistence could not be guaranteed.'
            : `Auto-sync pause completed only partially (${Object.keys(errors).join(', ')} failed). Publishing remains policy-blocked.`
        });
      }
      pauseOutcomes = outcomes;
    } else {
      // Clear local pause intent WHILE PostgreSQL remains authoritatively paused BEFORE committing enable.
      const pauseClear = await ensurePauseIntentClearedBeforeEnable({
        routeLabel: 'POST /api/settings/head-office/auto-sync',
        currentConfig: config
      });
      if (!pauseClear.ok) {
        return res.status(pauseClear.httpStatus).json(pauseClear.body);
      }

      // Enabling persists PostgreSQL and .env BEFORE starting publisher.
      await dal.upsertHeadOfficeConfig({
        enabled: true,
        autoSyncEnabled: true,
        syncIntervalSeconds: intervalSeconds
      });

      try {
        persistAutoSyncFlag(true);
      } catch (envErr) {
        let compensationSucceeded = true;
        let compensationError = null;
        let durablePausePersisted = false;
        let stopState = null;
        try {
          await dal.upsertHeadOfficeConfig({
            enabled: false,
            autoSyncEnabled: false,
            syncIntervalSeconds: Number(config.syncIntervalSeconds || 5)
          });
        } catch (compErr) {
          compensationSucceeded = false;
          compensationError = redactSensitiveError(compErr.message);
          headOfficeSyncPublisher.setPolicyBlocked(true, 'compensation_failed');
          stopState = stopCloudWorkersSafely();
          try {
            branchVault.writeDurablePauseIntent({
              action: 'compensation_failed',
              reason: 'auto_sync_env_write_db_compensation_failed'
            });
            durablePausePersisted = true;
          } catch (intentErr) {
            console.error('❌ [POST /api/settings/head-office/auto-sync] Failed to write durable pause intent after DB compensation failure:', redactSensitiveError(intentErr.message));
          }
          console.error('❌ [POST /api/settings/head-office/auto-sync] DB compensation failed after .env error:', compensationError);
        }
        console.error('❌ [POST /api/settings/head-office/auto-sync] Failed to persist enabled flag in .env:', redactSensitiveError(envErr.message));
        return res.status(500).json({
          success: false,
          code: envErr.code || 'QMS_CONFIG_WRITE_FAILED',
          compensationSucceeded,
          compensationError,
          durablePausePersisted,
          ...(stopState ? {
            publisherStopped: stopState.publisherStopped,
            feedbackWorkerStopped: stopState.feedbackWorkerStopped,
            workersStopped: stopState.workersStopped,
            stopErrors: stopState.stopErrors
          } : {}),
          error: compensationSucceeded
            ? 'Failed to persist automatic synchronization flag in .env. Publisher was not started.'
            : 'Failed to persist automatic synchronization flag in .env AND rolling back PostgreSQL enabled state also failed. Publishing is held fail-closed.'
        });
      }

      if (branchVault.hasDurablePauseIntent()) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_indeterminate');
        const stopState = stopCloudWorkersSafely();
        let dbCompensated = false;
        let envCompensated = false;
        try {
          await dal.upsertHeadOfficeConfig({ enabled: false, autoSyncEnabled: false });
          dbCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/settings/head-office/auto-sync] DB rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        try {
          persistAutoSyncFlag(false);
          envCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/settings/head-office/auto-sync] .env rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        return res.status(500).json({
          success: false,
          code: 'PAUSE_INTENT_STILL_ACTIVE',
          pauseIntentCleared: false,
          pauseIntentPending: true,
          publisherStopped: stopState.publisherStopped,
          feedbackWorkerStopped: stopState.feedbackWorkerStopped,
          workersStopped: stopState.workersStopped,
          publisherRunning: stopState.publisherRunning,
          stopErrors: stopState.stopErrors,
          dbCompensated,
          envCompensated,
          error: 'Durable pause intent remains active or indeterminate; publishing was not started.'
        });
      }

      headOfficeSyncPublisher.setPolicyBlocked(false, null);
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(intervalSeconds * 1000, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      const online = await headOfficeSyncPublisher.checkConnectivity();
      if (online) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
      }
    }

    await recordHeadOfficeAudit(
      req,
      enabled ? 'HEAD_OFFICE_AUTO_SYNC_ENABLED' : 'HEAD_OFFICE_AUTO_SYNC_PAUSED',
      enabled
        ? `Enabled automatic Head Office synchronization (interval ${intervalSeconds}s).`
        : 'Paused automatic Head Office synchronization (local outbox continues buffering).',
      { enabled, syncIntervalSeconds: intervalSeconds }
    );

    const state = await buildUnifiedHeadOfficeState();
    emitHeadOfficeSocketEvents(req, {
      isOnline: state.isOnline,
      isPaused: state.isPaused,
      status: state.status
    });

    res.json({
      success: true,
      autoSyncEnabled: enabled,
      syncIntervalSeconds: intervalSeconds,
      ...(pauseOutcomes ? {
        publisherStopped: pauseOutcomes.publisherStopped,
        feedbackWorkerStopped: pauseOutcomes.feedbackWorkerStopped,
        workersStopped: pauseOutcomes.workersStopped,
        pauseIntentCleared: pauseOutcomes.pauseIntentCleared,
        pauseIntentPending: pauseOutcomes.pauseIntentPending,
        dbPaused: pauseOutcomes.dbPaused,
        envDisabled: pauseOutcomes.envDisabled,
        operations: pauseOutcomes
      } : {}),
      message: enabled
        ? `Automatic synchronization enabled (every ${intervalSeconds}s).`
        : 'Automatic synchronization paused. Local queues and feedback continue uninterrupted.',
      config: state
    });
  } catch (err) {
    const safeMsg = redactSensitiveError(err.message);
    res.status(500).json({ success: false, code: err.code || 'QMS_AUTO_SYNC_FAILED', error: safeMsg });
  }
});

/**
 * POST /api/settings/head-office/rotate-key
 * Rotates the installation credential in Windows DPAPI via either:
 * - A newly rotated installation key (`newApiKey`, verified against Head Office before commit), OR
 * - A fresh one-time activation code (`activationCode`, recovers from revoked/compromised state).
 */
router.post('/rotate-key', async (req, res) => {
  try {
    const body = req.body || {};
    branchRegistrationService.assertNoLegacySupabaseCredentials(body);

    const config = await dal.getHeadOfficeConfig();
    const rotation = body.mode === 'head_office'
      ? await branchRegistrationService.rotateKeyWithHeadOffice({ reason: body.reason })
      : await branchRegistrationService.rotateInstallationCredentials({
      newApiKey: body.newApiKey || body.apiKey,
      activationCode: body.activationCode,
      portalUrl: body.portalUrl || config.portalUrl || config.serviceUrl,
      installationCode: body.installationCode || config.installationCode,
      installationName: body.installationName || config.installationName,
      displayName: body.displayName || config.displayName,
      localBranchUuid: config.branchUuid,
      appVersion: pkg.version || '2.0.3',
      verifyBeforeCommit: body.verifyBeforeCommit !== false
    });

    await dal.upsertHeadOfficeConfig({
      branchId: rotation.branchId || config.branchId,
      installationId: rotation.installationId || config.installationId,
      ...(rotation.branchCode ? { branchCode: rotation.branchCode } : {}),
      ...(rotation.branchName ? { branchName: rotation.branchName, displayName: rotation.branchName } : {}),
      ...(rotation.installationCode ? { installationCode: rotation.installationCode } : {}),
      ...(rotation.ingestEndpointDisplay ? { ingestEndpointDisplay: rotation.ingestEndpointDisplay } : {}),
      credentialsRotatedAt: rotation.rotatedAt,
      pairingStatus: 'registered',
      lastError: null
    });

    if (rotation.branchId) {
      await syncLocalBranchUuid(rotation.branchId);
    }

    if (typeof headOfficeFeedbackSyncWorker.clearRevocationState === 'function') {
      headOfficeFeedbackSyncWorker.clearRevocationState();
    }
    const latestCfg = await dal.getHeadOfficeConfig();
    const syncPolicy = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
      env: process.env,
      headOfficeConfig: latestCfg,
      hasCredentials: true
    });
    if (syncPolicy.shouldStart) {
      headOfficeSyncPublisher.setPolicyBlocked(false, null);
      const intervalMs = Number(latestCfg.syncIntervalSeconds || config.syncIntervalSeconds || 5) * 1000;
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(intervalMs, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      if (rotation.verified) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
      }
    } else {
      headOfficeSyncPublisher.setPolicyBlocked(true, syncPolicy.pauseReason || 'policy_blocked');
      const stopState = stopCloudWorkersSafely();
      if (!stopState.workersStopped) {
        console.error('❌ [POST /api/settings/head-office/rotate-key] Failed to stop workers while policy blocked:', stopState.stopErrors);
      }
    }

    await recordHeadOfficeAudit(
      req,
      'HEAD_OFFICE_CREDENTIAL_ROTATED',
      `Rotated Head Office installation credential via ${rotation.mode} (${rotation.maskedApiKey}).`,
      {
        mode: rotation.mode,
        branchId: rotation.branchId,
        installationId: rotation.installationId,
        maskedApiKey: rotation.maskedApiKey,
        verified: rotation.verified
      }
    );

    const state = await buildUnifiedHeadOfficeState();
    emitHeadOfficeSocketEvents(req, {
      isOnline: state.isOnline,
      isPaused: state.isPaused,
      status: state.status
    });

    res.json({
      success: true,
      message: 'Installation credentials rotated and protected with Windows DPAPI.',
      rotation: {
        mode: rotation.mode,
        rotatedAt: rotation.rotatedAt,
        maskedApiKey: rotation.maskedApiKey,
        verified: rotation.verified
      },
      config: state
    });
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 400;
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Head Office credential rotation error:', safeMsg);
    res.status(httpStatus).json({
      success: false,
      code: err.code || 'QMS_KEY_ROTATION_FAILED',
      error: safeMsg
    });
  }
});

/**
 * GET /api/settings/head-office/blocked-events
 * Inspect blocked/quarantined outbox delivery rows without exposing sensitive raw payloads.
 */
router.get('/blocked-events', async (req, res) => {
  try {
    const result = await headOfficeSyncPublisher.getBlockedEvents(req.query?.limit, req.query?.offset);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({
      success: false,
      code: err.code || 'QMS_BLOCKED_LIST_FAILED',
      error: redactSensitiveError(err.message)
    });
  }
});

/**
 * POST /api/settings/head-office/blocked-events/requeue
 * Explicitly requeue targeted blocked delivery rows (never mutates sync_outbox; rejects wildcards).
 */
router.post('/blocked-events/requeue', async (req, res) => {
  try {
    const { outboxId, outboxIds, operationId, all } = req.body || {};
    const result = await headOfficeSyncPublisher.requeueBlockedEvents({
      outboxId,
      outboxIds,
      operationId,
      all,
      adminUser: req.user
    });
    res.json({
      success: true,
      requeuedCount: result.requeuedCount,
      requeued: result.requeued
    });
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 500;
    res.status(httpStatus).json({
      success: false,
      code: err.code || 'QMS_BLOCKED_REQUEUE_FAILED',
      error: redactSensitiveError(err.message)
    });
  }
});

/**
 * POST /api/settings/head-office/disconnect
 * Disconnects branch from Head Office:
 * - Stops sync publisher and feedback pull worker
 * - Attempts bounded 5s remote revocation notification
 * - Purges Windows DPAPI vault credentials & any legacy credential file
 * - Preserves permanent local branch UUID and all local operational data
 */
router.post('/disconnect', async (req, res) => {
  try {
    // 1. Always stop both workers immediately, verify actual runtime state, and block publishing in-process.
    headOfficeSyncPublisher.setPolicyBlocked(true, 'disconnected');
    const stopState = stopCloudWorkersSafely();

    const outcomes = {
      publisherStopped: stopState.publisherStopped,
      feedbackWorkerStopped: stopState.feedbackWorkerStopped,
      workersStopped: stopState.workersStopped,
      pauseIntentPersisted: false,
      pauseIntentCleared: false,
      pauseIntentPending: false,
      remoteRevocationConfirmed: false,
      credentialsInvalidated: false,
      dbPaused: false,
      envDisabled: false
    };
    const errors = {};
    if (stopState.stopErrors) {
      Object.assign(errors, stopState.stopErrors);
    }
    let primaryErrorCode = stopState.workersStopped ? null : 'QMS_WORKER_STOP_FAILED';
    let vaultErrorHttpStatus = null;
    let invalidationMarkerWritten = false;

    // 2. Attempt durable local disconnect pause intent (non-short-circuiting).
    try {
      branchVault.writeDurablePauseIntent({ action: 'disconnect', reason: 'head_office_disconnect' });
      outcomes.pauseIntentPersisted = true;
    } catch (intentErr) {
      errors.pauseIntent = redactSensitiveError(intentErr.message);
      if (!primaryErrorCode) primaryErrorCode = intentErr.code || 'PAUSE_INTENT_WRITE_FAILED';
      console.error('❌ [POST /api/settings/head-office/disconnect] Failed to persist durable local pause intent:', errors.pauseIntent);
    }

    // 3A. Independently attempt remote revocation (a remote network error MUST NEVER skip local invalidation).
    const hasDpapi = branchVault.hasCredentials();
    const attemptRemoteRevoke = req.body?.attemptRemoteRevoke !== false;
    if (hasDpapi && attemptRemoteRevoke) {
      try {
        const revokeOutcome = await branchRegistrationService.revokeRemoteInstallation();
        outcomes.remoteRevocationConfirmed = Boolean(revokeOutcome && revokeOutcome.remoteRevocationConfirmed);
        if (!outcomes.remoteRevocationConfirmed && revokeOutcome && revokeOutcome.remoteRevocationError) {
          errors.remoteRevocation = revokeOutcome.remoteRevocationError;
        }
      } catch (remoteErr) {
        outcomes.remoteRevocationConfirmed = false;
        errors.remoteRevocation = redactSensitiveError(remoteErr.message);
        console.error('⚠️ [POST /api/settings/head-office/disconnect] Remote revocation threw unexpectedly; continuing with local invalidation:', errors.remoteRevocation);
      }
    } else if (!hasDpapi && headOfficeWorker && typeof headOfficeWorker.hasCredentials === 'function' && headOfficeWorker.hasCredentials()) {
      try {
        const legacyRes = await headOfficeWorker.disconnect();
        outcomes.remoteRevocationConfirmed = Boolean(legacyRes && legacyRes.remoteRevocationConfirmed);
      } catch (legacyRemoteErr) {
        outcomes.remoteRevocationConfirmed = false;
        errors.remoteRevocation = redactSensitiveError(legacyRemoteErr.message);
        console.error('⚠️ [POST /api/settings/head-office/disconnect] Legacy remote disconnect failed; continuing with local invalidation:', errors.remoteRevocation);
      }
    }

    // 3B. Unconditionally attempt local DPAPI + legacy credential invalidation regardless of remote revocation outcome.
    headOfficeWorker.invalidateInFlight('disconnect');
    try {
      headOfficeWorker.clearCredentials();
    } catch (legacyClearErr) {
      errors.legacyCredentials = redactSensitiveError(legacyClearErr.message);
      console.error('⚠️ [POST /api/settings/head-office/disconnect] Legacy credential cleanup failed:', errors.legacyCredentials);
    }

    try {
      branchVault.clearCredentials({ reason: 'disconnect' });
      invalidationMarkerWritten = branchVault.isVaultInvalidated();
      if (branchVault.hasCredentials()) {
        errors.credentials = 'Credentials remain usable after disconnect invalidation attempt.';
        primaryErrorCode = 'VAULT_CREDENTIALS_STILL_USABLE';
      } else {
        outcomes.credentialsInvalidated = true;
      }
    } catch (credErr) {
      invalidationMarkerWritten = Boolean(credErr && credErr.invalidationMarkerWritten) || branchVault.isVaultInvalidated();
      errors.credentials = redactSensitiveError(credErr.message);
      primaryErrorCode = credErr.code || 'QMS_VAULT_CLEAR_FAILED';
      if (credErr && (credErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' || credErr.httpStatus === 403)) {
        vaultErrorHttpStatus = 403;
      }
      console.error('❌ [POST /api/settings/head-office/disconnect] Local credential invalidation failed:', errors.credentials);
    }

    if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
      headOfficeSyncPublisher.clearRevocationState();
    }
    if (typeof headOfficeSyncPublisher.resetWatermarkReconciliationState === 'function') {
      await headOfficeSyncPublisher.resetWatermarkReconciliationState({ clearPersisted: true }).catch(() => {});
    }
    if (typeof headOfficeFeedbackSyncWorker.clearRevocationState === 'function') {
      headOfficeFeedbackSyncWorker.clearRevocationState();
    }
    headOfficeSyncPublisher._isOnline = false;

    // 4. ALWAYS attempt PostgreSQL disabled-state & unpaired update, even if vault or remote operations failed.
    try {
      await dal.upsertHeadOfficeConfig({
        enabled: false,
        autoSyncEnabled: false,
        branchId: null,
        installationId: null,
        ingestEndpointDisplay: null,
        registeredAt: null,
        credentialsRotatedAt: null,
        pairingStatus: 'unpaired',
        pairingCode: null,
        pairingToken: null,
        pairingExpiresAt: null,
        lastSyncAt: null,
        lastError: null
      });
      outcomes.dbPaused = true;
    } catch (dbErr) {
      errors.database = redactSensitiveError(dbErr.message);
      if (!primaryErrorCode) primaryErrorCode = dbErr.code || 'QMS_DB_PERSISTENCE_FAILED';
      console.error('❌ [POST /api/settings/head-office/disconnect] Failed to persist disconnected state to PostgreSQL:', errors.database);
    }

    // 5. Clear durable pause intent only when BOTH PostgreSQL pause AND local credential invalidation succeeded.
    //    NEVER hide pause-intent cleanup errors; a remaining pause intent continues blocking enable operations.
    if (outcomes.dbPaused && outcomes.credentialsInvalidated) {
      try {
        branchVault.clearDurablePauseIntent();
        outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
        outcomes.pauseIntentCleared = !outcomes.pauseIntentPending;
        if (outcomes.pauseIntentPending) {
          errors.pauseIntentClear = 'Durable pause intent remains active or indeterminate after cleanup.';
          if (!primaryErrorCode) primaryErrorCode = 'PAUSE_INTENT_CLEAR_FAILED';
        }
      } catch (clearIntentErr) {
        outcomes.pauseIntentCleared = false;
        outcomes.pauseIntentPending = true;
        errors.pauseIntentClear = redactSensitiveError(clearIntentErr.message);
        if (!primaryErrorCode) primaryErrorCode = clearIntentErr.code || 'PAUSE_INTENT_CLEAR_FAILED';
        console.error('❌ [POST /api/settings/head-office/disconnect] Failed to clear reconciled pause intent:', errors.pauseIntentClear);
      }
    } else {
      outcomes.pauseIntentCleared = false;
      outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
    }

    // 6. ALWAYS attempt .env emergency disable unconditionally — only set envDisabled=true on actual success.
    try {
      persistAutoSyncFlag(false);
      outcomes.envDisabled = true;
    } catch (envErr) {
      errors.env = redactSensitiveError(envErr.message);
      if (!primaryErrorCode) primaryErrorCode = envErr.code || 'QMS_CONFIG_WRITE_FAILED';
      console.error('❌ [POST /api/settings/head-office/disconnect] Failed to mirror disconnect pause to .env:', errors.env);
    }

    // 7. Never report success if worker stop, local credential invalidation, PostgreSQL update, .env disable, or pause-intent cleanup failed.
    if (!outcomes.workersStopped || !outcomes.credentialsInvalidated || !outcomes.dbPaused || !outcomes.envDisabled || outcomes.pauseIntentPending) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'disconnected');
      const anyDurablePersisted = outcomes.pauseIntentPersisted || outcomes.dbPaused || outcomes.envDisabled;
      const httpCode = !anyDurablePersisted
        ? 500
        : (vaultErrorHttpStatus && outcomes.workersStopped && outcomes.dbPaused && outcomes.envDisabled && !outcomes.pauseIntentPending ? vaultErrorHttpStatus : 500);
      const code = !anyDurablePersisted
        ? 'QMS_ALL_DURABLE_PERSISTENCE_FAILED'
        : (primaryErrorCode || 'QMS_DISCONNECT_INCOMPLETE');
      const failedKeys = Object.keys(errors).filter((k) => k !== 'remoteRevocation');
      const errorMsg = !anyDurablePersisted
        ? 'All durable persistence stores (pause intent, vault invalidation, PostgreSQL, and .env) failed; reboot persistence could not be guaranteed.'
        : `Head Office disconnect completed only partially (${failedKeys.join(', ') || 'unknown'} failed). Publishing remains policy-blocked and available fail-safe stores were updated.`;
      return res.status(httpCode).json({
        success: false,
        code,
        remoteRevocationConfirmed: outcomes.remoteRevocationConfirmed,
        remoteRevocationError: errors.remoteRevocation || null,
        publisherStopped: outcomes.publisherStopped,
        feedbackWorkerStopped: outcomes.feedbackWorkerStopped,
        workersStopped: outcomes.workersStopped,
        stopErrors: stopState.stopErrors,
        pauseIntentPersisted: outcomes.pauseIntentPersisted,
        durablePausePersisted: outcomes.pauseIntentPersisted,
        pauseIntentCleared: outcomes.pauseIntentCleared,
        pauseIntentPending: outcomes.pauseIntentPending,
        credentialsInvalidated: outcomes.credentialsInvalidated,
        invalidationMarkerWritten,
        credentialsUsable: branchVault.hasCredentials(),
        dbPaused: outcomes.dbPaused,
        dbPersisted: outcomes.dbPaused,
        envDisabled: outcomes.envDisabled,
        rebootPersistenceGuaranteed: anyDurablePersisted,
        operations: outcomes,
        errors,
        error: errorMsg
      });
    }

    const disconnectMessage = outcomes.remoteRevocationConfirmed
      ? 'Disconnected successfully. Local DPAPI credentials purged and remote revocation confirmed.'
      : 'Disconnected locally and purged Windows DPAPI credentials. Local operations continue uninterrupted.';

    await recordHeadOfficeAudit(
      req,
      'HEAD_OFFICE_DISCONNECTED',
      disconnectMessage,
      {
        remoteRevocationConfirmed: outcomes.remoteRevocationConfirmed,
        remoteRevocationError: errors.remoteRevocation || null
      }
    );

    const state = await buildUnifiedHeadOfficeState();
    emitHeadOfficeSocketEvents(req, {
      isOnline: false,
      isPaused: true,
      status: state.status
    });

    res.json({
      success: true,
      message: disconnectMessage,
      remoteRevocationConfirmed: outcomes.remoteRevocationConfirmed,
      remoteRevocationError: errors.remoteRevocation || null,
      publisherStopped: outcomes.publisherStopped,
      feedbackWorkerStopped: outcomes.feedbackWorkerStopped,
      workersStopped: outcomes.workersStopped,
      credentialsInvalidated: outcomes.credentialsInvalidated,
      dbPaused: outcomes.dbPaused,
      envDisabled: outcomes.envDisabled,
      pauseIntentPersisted: outcomes.pauseIntentPersisted,
      pauseIntentCleared: outcomes.pauseIntentCleared,
      pauseIntentPending: outcomes.pauseIntentPending,
      operations: outcomes,
      ...(Object.keys(errors).length > 0 ? { errors } : {}),
      config: state
    });
  } catch (err) {
    headOfficeSyncPublisher.setPolicyBlocked(true, 'disconnected');
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 500;
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Error during head office disconnect:', safeMsg);
    res.status(httpStatus).json({
      success: false,
      code: err.code || 'QMS_DISCONNECT_FAILED',
      publisherStopped: !headOfficeSyncPublisher.isRunning,
      feedbackWorkerStopped: !headOfficeFeedbackSyncWorker.isRunning,
      workersStopped: !headOfficeSyncPublisher.isRunning && !headOfficeFeedbackSyncWorker.isRunning,
      credentialsUsable: branchVault.hasCredentials(),
      error: safeMsg
    });
  }
});

/**
 * POST /api/settings/head-office/pair
 * Legacy compatibility endpoint retained for existing pairing tests.
 */
router.post('/pair', async (req, res) => {
  try {
    const config = await dal.getHeadOfficeConfig();

    if (!config.enabled) {
      return res.status(400).json({
        success: false,
        error: 'Head Office integration is disabled. Please enable and save settings before pairing.'
      });
    }

    if (!config.serviceUrl || !config.serviceUrl.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Head Office server not configured. Please enter and save the service URL first.'
      });
    }

    if (req.body.serviceUrl && typeof req.body.serviceUrl === 'string') {
      const incomingTrimmed = req.body.serviceUrl.trim().replace(/\/$/, '');
      const savedTrimmed = config.serviceUrl.trim().replace(/\/$/, '');
      if (incomingTrimmed !== savedTrimmed) {
        return res.status(400).json({
          success: false,
          error: 'Destination URL differs from saved configuration. Please save settings before initiating pairing.'
        });
      }
    }

    validateHeadOfficeUrl(config.serviceUrl);

    const displayName = config.displayName || 'QMS Branch';
    const pairingResult = await headOfficeClient.requestPairing(config.serviceUrl.trim(), {
      branchUuid: config.branchUuid,
      displayName,
      appVersion: pkg.version || '2.0.3'
    });

    const currentCheck = await dal.getHeadOfficeConfig();
    if (!currentCheck.enabled || currentCheck.serviceUrl !== config.serviceUrl) {
      return res.status(400).json({
        success: false,
        error: 'Destination configuration changed while pairing was initiated. Please try again with saved destination.'
      });
    }

    await dal.upsertHeadOfficeConfig({
      pairingStatus: 'pending',
      pairingCode: pairingResult.pairingCode,
      pairingToken: pairingResult.pairingToken,
      pairingExpiresAt: pairingResult.expiresAt,
      lastError: null
    });

    headOfficeWorker.start().catch(() => {});

    res.json({
      success: true,
      pairingCode: pairingResult.pairingCode,
      pairingUrl: pairingResult.pairingUrl,
      expiresAt: pairingResult.expiresAt
    });
  } catch (err) {
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Error initiating head office pairing:', safeMsg);
    await dal.upsertHeadOfficeConfig({
      lastError: `Pairing failed: ${safeMsg}`
    }).catch(() => {});
    res.status(400).json({ success: false, error: safeMsg });
  }
});

/**
 * GET /api/settings/head-office/cloud-sync-status
 * Operator / technician diagnostics for Head Office Cloud Ingestion.
 * Returns live sync status, pending outbox counts, delivery stats, and masked credentials.
 * SECURITY: Never returns unmasked API keys or secrets.
 */
router.get('/cloud-sync-status', async (req, res) => {
  try {
    const diagnostics = await headOfficeSyncPublisher.getDiagnostics();
    const sanitizedDiagnostics = {
      ...diagnostics,
      lastError: diagnostics.lastError ? redactSensitiveError(diagnostics.lastError) : null,
      credentials: diagnostics.credentials
        ? {
            ...diagnostics.credentials,
            endpoint: redactEndpointForDisplay(diagnostics.credentials.endpoint)
          }
        : null
    };
    res.json({
      success: true,
      diagnostics: sanitizedDiagnostics
    });
  } catch (err) {
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

module.exports = router;
