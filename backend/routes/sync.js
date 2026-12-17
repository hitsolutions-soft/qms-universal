const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const cp = require('child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const headOfficeSyncPublisher = require('../services/headOfficeSyncPublisher');
const headOfficeFeedbackSyncWorker = require('../services/headOfficeFeedbackSyncWorker');
const headOfficeWorker = require('../services/headOfficeWorker');
const dal = require('../config/dal');
const branchVault = require('../services/branchVault');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { adminOperationLimiter } = require('../middleware/routeRateLimits');
const {
  validateHeadOfficeUrl,
  resolveAndValidateHost,
  requestJsonWithSecurity,
  redactSensitiveError,
  redactEndpointForDisplay
} = require('../utils/headOfficeUrlValidator');

/**
 * Build unified sync telemetry from headOfficeSyncPublisher.
 * Adheres strictly to the JSON contract expected by MaintenanceSettings.js and InitialSetup.js.
 */
async function getUnifiedSyncStatus() {
  let diagnostics;
  try {
    diagnostics = await headOfficeSyncPublisher.getDiagnostics();
  } catch (err) {
    diagnostics = {
      ...headOfficeSyncPublisher.getStatus(),
      outboxStats: {
        pendingCount: 0,
        deliveredCount: 0,
        blockedCount: 0,
        totalDeliveredEvents: 0,
        lastSyncAt: null,
        syncState: 'error'
      }
    };
  }

  let hoCfg = null;
  let hoCfgError = null;
  try {
    hoCfg = await dal.getHeadOfficeConfig();
  } catch (cfgErr) {
    hoCfgError = cfgErr;
  }

  const outboxStats = diagnostics.outboxStats || {};
  const vaultSummary = branchVault.getVaultSummary();
  const isProvisioned = headOfficeSyncPublisher.isConfigured();
  const hasLegacyWorkerCredentials = Boolean(headOfficeWorker && typeof headOfficeWorker.hasCredentials === 'function' && headOfficeWorker.hasCredentials());
  const syncPolicy = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
    env: process.env,
    headOfficeConfig: hoCfg,
    headOfficeConfigError: hoCfgError,
    hasCredentials: isProvisioned
  });
  const isPaused = Boolean(syncPolicy.isPaused);
  const pauseReason = syncPolicy.pauseReason || null;
  const configReadError = syncPolicy.configReadError || null;
  const osKillSwitchActive = Boolean(syncPolicy.osKillSwitchActive || headOfficeSyncPublisher.isOsKillSwitchActive());
  const durablePauseActive = Boolean(syncPolicy.durablePauseActive);
  const effectivePublishingEnabled = Boolean(syncPolicy.shouldStart);
  const savedAdminEnabled = hoCfg ? Boolean(hoCfg.enabled) : false;
  const savedAutoSyncEnabled = hoCfg ? hoCfg.autoSyncEnabled !== false : false;
  const isRevoked = headOfficeSyncPublisher.isRevoked;
  const isProtocolUpgradeRequired = Boolean(
    diagnostics.isProtocolUpgradeRequired ||
    diagnostics.protocolUpgradeRequired ||
    headOfficeSyncPublisher.isProtocolUpgradeRequired
  );
  const requiredProtocolVersion = diagnostics.requiredProtocolVersion || outboxStats.requiredProtocolVersion || headOfficeSyncPublisher.requiredProtocolVersion || null;
  const activeProtocolVersion = Number(diagnostics.activeProtocolVersion || outboxStats.syncProtocolVersion || headOfficeSyncPublisher.activeProtocolVersion || 1);
  const watermarksReconciledAt = diagnostics.watermarksReconciledAt || outboxStats.watermarksReconciledAt || headOfficeSyncPublisher.watermarksReconciledAt || null;
  const watermarksReconciled = Boolean(watermarksReconciledAt);
  const isOnline = effectivePublishingEnabled ? Boolean(headOfficeSyncPublisher.isOnline) : false;
  const isSyncing = effectivePublishingEnabled ? Boolean(headOfficeSyncPublisher.isSyncing) : false;
  const publisherRunning = Boolean(diagnostics.isRunning);

  let cloudStatus = 'not_provisioned';
  let cloudStatusLabel = 'Not configured';
  let cloudStatusMessage = 'Head Office cloud synchronization is not configured';

  if (!isProvisioned) {
    cloudStatus = 'not_provisioned';
    cloudStatusLabel = hasLegacyWorkerCredentials ? 'Legacy credentials only' : 'Not configured';
    cloudStatusMessage = hasLegacyWorkerCredentials
      ? 'Legacy worker credentials found, but DPAPI installation credentials are required for cloud publishing'
      : 'Head Office cloud synchronization is not configured — local offline mode';
  } else if (configReadError) {
    cloudStatus = 'config_error';
    cloudStatusLabel = 'Configuration error';
    cloudStatusMessage = `Unable to verify Head Office configuration from PostgreSQL: ${configReadError}`;
  } else if (isRevoked) {
    cloudStatus = 'auth_error';
    cloudStatusLabel = 'Installation Revoked';
    cloudStatusMessage = redactSensitiveError(headOfficeSyncPublisher._lastError || '') || 'Installation token revoked by Head Office Administrator';
  } else if (isProtocolUpgradeRequired) {
    cloudStatus = 'upgrade_required';
    cloudStatusLabel = 'Upgrade Required';
    cloudStatusMessage = redactSensitiveError(headOfficeSyncPublisher._lastError || '') || `Head Office requires sync protocol v${requiredProtocolVersion || 2}. Pending events are preserved and credentials remain valid until QMS Universal is upgraded.`;
  } else if (isPaused) {
    cloudStatus = 'paused';
    cloudStatusLabel = 'Sync paused';
    cloudStatusMessage = pauseReason === 'os_disabled'
      ? 'Cloud synchronization disabled by Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1)'
      : pauseReason === 'pending_pause_reconciliation'
        ? 'Cloud synchronization held paused pending database reconciliation'
        : pauseReason === 'db_paused'
          ? 'Cloud synchronization paused in Head Office settings'
          : 'Cloud synchronization paused for maintenance / diagnostics';
  } else if (headOfficeSyncPublisher._lastError && !isOnline && !headOfficeSyncPublisher._lastSuccessfulSyncAt) {
    cloudStatus = 'auth_error';
    cloudStatusLabel = 'Configuration error';
    cloudStatusMessage = redactSensitiveError(headOfficeSyncPublisher._lastError || '') || 'Invalid credentials or connection error';
  } else if (!isOnline) {
    cloudStatus = 'internet_unavailable';
    cloudStatusLabel = 'Internet unavailable';
    cloudStatusMessage = 'Internet connection unavailable — local operations continuing normally';
  } else if (isSyncing) {
    cloudStatus = 'syncing';
    cloudStatusLabel = 'Syncing';
    cloudStatusMessage = 'Actively synchronizing pending records to Head Office Portal';
  } else {
    cloudStatus = 'connected';
    cloudStatusLabel = 'Connected';
    cloudStatusMessage = 'Cloud synchronization active and connected to Head Office Portal';
  }

  const hasBlocked = (outboxStats.blockedCount || 0) > 0;
  const syncHealth = !isProvisioned
    ? (hasLegacyWorkerCredentials ? 'legacy_only' : 'not_configured')
    : configReadError
      ? 'error'
      : isRevoked
        ? 'auth_error'
        : isProtocolUpgradeRequired
          ? 'upgrade_required'
          : isPaused
            ? (hasBlocked ? 'blocked_conflicts' : 'paused')
            : hasBlocked
              ? 'blocked_conflicts'
              : (isOnline ? 'healthy' : 'offline');

  const pendingCount = outboxStats.pendingCount || 0;
  const deliveredCount = outboxStats.deliveredCount || 0;
  const blockedCount = outboxStats.blockedCount || 0;
  const totalCount = pendingCount + deliveredCount + blockedCount;
  const lastSyncAt = outboxStats.lastSyncAt || headOfficeSyncPublisher._lastSuccessfulSyncAt || null;

  return {
    success: true,
    localDbStatus: 'Connected',
    localDbEngine: 'Local PostgreSQL',
    authority: 'Local PostgreSQL (Transactional Outbox)',
    publisher: 'headOfficeSyncPublisher',
    enabled: effectivePublishingEnabled,
    autoSyncEnabled: effectivePublishingEnabled,
    effectivePublishingEnabled,
    savedAdminEnabled,
    savedAutoSyncEnabled,
    adminSyncPreference: {
      enabled: savedAdminEnabled,
      autoSyncEnabled: savedAutoSyncEnabled
    },
    isProvisioned,
    isRegistered: isProvisioned,
    hasPublisherCredentials: isProvisioned,
    hasLegacyWorkerCredentials,
    credentialsConfigured: isProvisioned,
    vaultInvalidated: Boolean(vaultSummary.vaultInvalidated),
    legacyFallbackSuppressed: Boolean(vaultSummary.legacyFallbackSuppressed),
    schemaReady: true,
    readyForSync: isProvisioned && !configReadError && !durablePauseActive && !osKillSwitchActive,
    publisherRunning,
    osKillSwitchActive,
    durablePauseActive,
    isPaused,
    pauseReason,
    configReadError,
    isOnline,
    isSyncing,
    isRevoked,
    isProtocolUpgradeRequired,
    protocolUpgradeRequired: isProtocolUpgradeRequired,
    requiredProtocolVersion,
    activeProtocolVersion,
    watermarksReconciledAt,
    watermarksReconciled,
    cloudStatus,
    cloudStatusLabel,
    cloudStatusMessage,
    syncHealth,
    blockedCount,
    failedCount: outboxStats.failedCount || 0,
    pendingCount,
    deliveredCount,
    totalDeliveredEvents: outboxStats.totalDeliveredEvents || deliveredCount,
    totalCount,
    lastSyncedOutboxId: diagnostics.outboxStats?.lastDeliveredOutboxId || 0,
    lastSyncAt,
    lastSuccessfulSyncAt: headOfficeSyncPublisher._lastSuccessfulSyncAt || null,
    lastAttemptAt: headOfficeSyncPublisher._lastSyncAttemptAt
      ? new Date(headOfficeSyncPublisher._lastSyncAttemptAt).toISOString()
      : null,
    lastError: headOfficeSyncPublisher._lastError ? redactSensitiveError(headOfficeSyncPublisher._lastError) : null,
    lastOutboxError: null,
    syncedOnlyAfterCloudConfirmation: true,
    syncState: isSyncing ? 'syncing' : (outboxStats.syncState || (isOnline ? 'idle' : 'offline')),
    cloudDestination: isProvisioned ? 'configured' : 'not_configured',
    destination: 'head_office_portal',
    credentials: diagnostics.credentials
      ? {
          installationId: diagnostics.credentials.installationId,
          branchId: diagnostics.credentials.branchId,
          apiKey: diagnostics.credentials.apiKey,
          endpoint: redactEndpointForDisplay(diagnostics.credentials.endpoint)
        }
      : null
  };
}

/**
 * GET /api/sync/status
 * Authenticated Administrator status check for cloud sync & transactional outbox queue
 */
router.get('/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const status = await getUnifiedSyncStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

/**
 * GET /api/sync/head-office-status
 * Authenticated Administrator status check for secure Head Office cloud ingestion gateway
 */
router.get('/head-office-status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const status = headOfficeSyncPublisher.getStatus();
    const safeCredentials = status.credentials
      ? {
          ...status.credentials,
          endpoint: redactEndpointForDisplay(status.credentials.endpoint)
        }
      : null;
    res.json({
      success: true,
      ...status,
      lastError: status.lastError ? redactSensitiveError(status.lastError) : null,
      credentials: safeCredentials
    });
  } catch (err) {
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

/**
 * GET /api/sync/connectivity
 * Authenticated Administrator connectivity probe enforced with HTTPS/SSRF validation.
 */
router.get('/connectivity', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const requestedEndpoint = req.query && req.query.endpoint ? String(req.query.endpoint).trim() : null;
    if (requestedEndpoint) {
      let parsed;
      try {
        parsed = validateHeadOfficeUrl(requestedEndpoint);
        await resolveAndValidateHost(parsed.hostname);
      } catch (valErr) {
        return res.status(400).json({
          success: false,
          isOnline: false,
          code: valErr.code || 'QMS_INVALID_DESTINATION',
          error: redactSensitiveError(valErr.message)
        });
      }

      try {
        const probeRes = await requestJsonWithSecurity(parsed.toString(), {
          method: 'POST',
          body: [],
          timeoutMs: 5000
        });
        const reachable = probeRes.statusCode >= 200 && probeRes.statusCode < 500;
        return res.json({ success: true, isOnline: probeRes.statusCode === 200, reachable, statusCode: probeRes.statusCode });
      } catch (probeErr) {
        if (probeErr.code === 'QMS_REDIRECT_BLOCKED' || String(probeErr.code || '').startsWith('QMS_SSRF') || probeErr.code === 'QMS_HTTPS_REQUIRED') {
          return res.status(400).json({
            success: false,
            isOnline: false,
            code: probeErr.code,
            error: redactSensitiveError(probeErr.message)
          });
        }
        return res.json({ success: true, isOnline: false, reachable: false, error: redactSensitiveError(probeErr.message) });
      }
    }

    const isOnline = headOfficeSyncPublisher.isConfigured()
      ? await headOfficeSyncPublisher.checkConnectivity()
      : false;
    res.json({ success: true, isOnline });
  } catch (err) {
    res.json({ success: true, isOnline: false });
  }
});

/**
 * GET /api/sync/config
 * Authenticated Administrator endpoint to inspect cloud sync status.
 * SECURITY: NEVER returns raw keys or secrets to the client.
 */
router.get('/config', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const status = await getUnifiedSyncStatus();
    let maskedEndpoint = '';
    if (branchVault.hasCredentials()) {
      try {
        const creds = branchVault.getCredentials();
        if (creds && creds.endpoint) {
          maskedEndpoint = redactEndpointForDisplay(creds.endpoint);
        }
      } catch (_) { }
    }

    res.json({
      success: true,
      enabled: status.enabled,
      autoSyncEnabled: status.autoSyncEnabled,
      effectivePublishingEnabled: status.effectivePublishingEnabled,
      savedAdminEnabled: status.savedAdminEnabled,
      savedAutoSyncEnabled: status.savedAutoSyncEnabled,
      adminSyncPreference: status.adminSyncPreference,
      isProvisioned: status.isProvisioned,
      isRegistered: status.isRegistered,
      hasPublisherCredentials: status.hasPublisherCredentials,
      hasLegacyWorkerCredentials: status.hasLegacyWorkerCredentials,
      vaultInvalidated: status.vaultInvalidated,
      legacyFallbackSuppressed: status.legacyFallbackSuppressed,
      publisherRunning: status.publisherRunning,
      osKillSwitchActive: status.osKillSwitchActive,
      durablePauseActive: status.durablePauseActive,
      isConfigured: status.isProvisioned,
      isPaused: status.isPaused,
      pauseReason: status.pauseReason,
      configReadError: status.configReadError,
      isOnline: status.isOnline,
      isSyncing: status.isSyncing,
      cloudStatus: status.cloudStatus,
      cloudStatusLabel: status.cloudStatusLabel,
      cloudStatusMessage: status.cloudStatusMessage,
      syncHealth: status.syncHealth,
      maskedEndpoint,
      syncState: status.syncState,
      pendingCount: status.pendingCount,
      lastSyncAt: status.lastSyncAt,
      authority: 'Local PostgreSQL (Transactional Outbox)'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

/**
 * Shared key-rotation handler updating the SYSTEM-owned DPAPI vault and clearing revocation state.
 */
async function performKeyRotation(req, res, rawNewApiKey) {
  const newApiKey = rawNewApiKey && typeof rawNewApiKey === 'string' ? rawNewApiKey.trim() : '';
  if (!newApiKey || !newApiKey.startsWith('inst_live_') || newApiKey.length < 32) {
    return res.status(400).json({
      success: false,
      code: 'QMS_INVALID_API_KEY',
      error: 'Invalid installation apiKey (must start with inst_live_ and be at least 32 characters).'
    });
  }

  let credsPresent = false;
  try {
    branchVault.getCredentials();
    credsPresent = true;
  } catch (vaultErr) {
    if (vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED') {
      return res.status(403).json({
        success: false,
        code: vaultErr.code,
        error: redactSensitiveError(vaultErr.message)
      });
    }
    if (vaultErr.code !== 'CREDENTIALS_UNAVAILABLE') {
      return res.status(400).json({
        success: false,
        code: vaultErr.code || 'VAULT_READ_FAILED',
        error: redactSensitiveError(vaultErr.message)
      });
    }
  }

  if (!credsPresent && !branchVault.hasCredentials()) {
    return res.status(400).json({
      success: false,
      code: 'CREDENTIALS_UNAVAILABLE',
      error: 'Cannot rotate key because branch installation credentials are not configured yet.'
    });
  }

  try {
    branchVault.rotateCredentials(newApiKey);
  } catch (rotErr) {
    const httpCode = rotErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
    return res.status(httpCode).json({
      success: false,
      code: rotErr.code || 'QMS_KEY_ROTATION_FAILED',
      error: redactSensitiveError(rotErr.message)
    });
  }

  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }
  if (typeof headOfficeFeedbackSyncWorker.clearRevocationState === 'function') {
    headOfficeFeedbackSyncWorker.clearRevocationState();
  }
  let hoCfgAfterRotate = null;
  let hoCfgErrorAfterRotate = null;
  try {
    await dal.upsertHeadOfficeConfig({
      credentialsRotatedAt: new Date().toISOString(),
      lastError: null
    });
    hoCfgAfterRotate = await dal.getHeadOfficeConfig();
  } catch (dbErr) {
    hoCfgErrorAfterRotate = dbErr;
  }

  const rotatePolicy = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
    env: process.env,
    headOfficeConfig: hoCfgAfterRotate,
    headOfficeConfigError: hoCfgErrorAfterRotate,
    hasCredentials: true
  });
  const isPaused = !rotatePolicy.shouldStart;
  let isOnline = false;
  if (rotatePolicy.shouldStart) {
    headOfficeSyncPublisher.setPolicyBlocked(false, null);
    headOfficeSyncPublisher.start();
    headOfficeFeedbackSyncWorker.start();
    isOnline = await headOfficeSyncPublisher.checkConnectivity();
    if (isOnline) {
      headOfficeSyncPublisher.syncOnce().catch(() => {});
    }
  } else {
    headOfficeSyncPublisher.setPolicyBlocked(true, rotatePolicy.pauseReason || 'policy_blocked');
    const stopState = stopCloudWorkersSafely();
    if (!stopState.workersStopped) {
      console.error('❌ [performKeyRotation] Failed to stop workers while policy blocked:', stopState.stopErrors);
    }
  }

  const io = req.app.get('io');
  if (io) {
    io.emit('network-status', { isOnline: !isPaused && isOnline, status: !isPaused && isOnline ? 'online' : 'offline' });
  }

  return res.json({
    success: true,
    message: 'Head Office API key rotated successfully.',
    isOnline,
    syncPaused: isPaused,
    credentialsSaved: true
  });
}

/**
 * POST /api/sync/configure
 * Authenticated Administrator endpoint to enroll or rotate Mode A DPAPI vault credentials.
 * Mode C (SUPABASE_SERVICE_ROLE_KEY) is permanently retired and rejected.
 */
router.post('/configure', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      installationId,
      branchId,
      apiKey,
      endpoint,
      newApiKey,
      supabaseUrl,
      supabaseAnonKey,
      supabaseServiceRoleKey,
      enableSync
    } = req.body || {};

    // Explicitly reject Mode C SUPABASE_SERVICE_ROLE_KEY attempts immediately (even if mixed with Mode A fields)
    if (supabaseServiceRoleKey || ((supabaseUrl || supabaseAnonKey) && !(installationId && branchId && apiKey && endpoint))) {
      return res.status(410).json({
        success: false,
        code: 'QMS_MODE_C_RETIRED',
        error: 'Legacy Mode C Supabase service-role configuration has been eliminated. Configure Head Office Mode A DPAPI credentials (installationId, branchId, apiKey, endpoint).'
      });
    }

    // Mode B: API Key Rotation
    if (newApiKey !== undefined && !(installationId && branchId && apiKey && endpoint)) {
      return performKeyRotation(req, res, newApiKey);
    }

    // Mode A: Direct Head Office Vault provisioning (SYSTEM DPAPI CurrentUser)
    if (!installationId || !branchId || !apiKey || !endpoint) {
      return res.status(400).json({
        success: false,
        code: 'QMS_INVALID_CONFIGURATION_PAYLOAD',
        error: 'Configuration requires Mode A Head Office DPAPI credentials (installationId, branchId, apiKey, endpoint) or newApiKey for key rotation.'
      });
    }

    const cleanInstallationId = String(installationId).trim();
    const cleanBranchId = String(branchId).trim();
    const cleanApiKey = String(apiKey).trim();
    const cleanEndpoint = String(endpoint).trim();

    try {
      validateHeadOfficeUrl(cleanEndpoint);
      branchVault.validateCredentialPayload({
        installationId: cleanInstallationId,
        branchId: cleanBranchId,
        apiKey: cleanApiKey,
        endpoint: cleanEndpoint
      });
    } catch (valErr) {
      return res.status(400).json({
        success: false,
        code: valErr.code || 'QMS_INVALID_CONFIGURATION_PAYLOAD',
        error: redactSensitiveError(valErr.message)
      });
    }

    try {
      branchVault.assertSystemVaultOwner({ vaultDir: branchVault.getExpectedVaultDir() });
    } catch (sidErr) {
      return res.status(403).json({
        success: false,
        code: sidErr.code || 'DPAPI_SYSTEM_IDENTITY_REQUIRED',
        error: redactSensitiveError(sidErr.message)
      });
    }

    const explicitDisable = enableSync === false || enableSync === 'false' || enableSync === 0;
    const mayEnable = !explicitDisable;

    // Enforce immutable Windows service/OS kill-switch before mutating DB or starting publishing
    if (mayEnable && headOfficeSyncPublisher.isOsKillSwitchActive()) {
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
        error: 'Cloud synchronization is disabled by the Windows service/OS environment kill-switch (QMS_DISABLE_CLOUD_SYNC=1). Remove the OS override before enabling publishing, or pass enableSync: false to store credentials in paused mode.'
      });
    }

    // If explicitly configuring in paused mode, write durable pause intent first so pause survives any DB outage
    let durablePausePersisted = false;
    let initialStopState = null;
    if (!mayEnable) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'admin_paused');
      initialStopState = stopCloudWorkersSafely();
      try {
        branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'configure_paused' });
        durablePausePersisted = true;
      } catch (intentErr) {
        console.error('❌ [POST /api/sync/configure] Failed to persist durable pause intent:', redactSensitiveError(intentErr.message));
        return res.status(500).json({
          success: false,
          code: intentErr.code || 'PAUSE_INTENT_WRITE_FAILED',
          publisherStopped: initialStopState.publisherStopped,
          feedbackWorkerStopped: initialStopState.feedbackWorkerStopped,
          workersStopped: initialStopState.workersStopped,
          stopErrors: initialStopState.stopErrors,
          error: 'Failed to persist durable fail-closed pause intent before configuration update.'
        });
      }
    }

    // 1. Read previous PostgreSQL config first. If enabling, clear any active durable pause intent
    //    WHILE PostgreSQL remains authoritatively paused BEFORE committing enabled=true.
    let previousConfig = null;
    try {
      previousConfig = await dal.getHeadOfficeConfig();
    } catch (dbErr) {
      console.error('❌ [POST /api/sync/configure] Failed to read head_office_config from PostgreSQL:', redactSensitiveError(dbErr.message));
      return res.status(500).json({
        success: false,
        code: dbErr.code || 'QMS_DB_PERSISTENCE_FAILED',
        durablePausePersisted,
        error: 'Failed to read Head Office configuration in local database. Previous installation credentials and sync state were preserved.'
      });
    }

    if (mayEnable) {
      const pauseClear = await ensurePauseIntentClearedBeforeEnable({
        routeLabel: 'POST /api/sync/configure',
        currentConfig: previousConfig
      });
      if (!pauseClear.ok) {
        return res.status(pauseClear.httpStatus).json(pauseClear.body);
      }
    }

    try {
      await dal.upsertHeadOfficeConfig({
        enabled: mayEnable,
        autoSyncEnabled: mayEnable,
        branchId: cleanBranchId,
        installationId: cleanInstallationId,
        ingestEndpointDisplay: redactEndpointForDisplay(cleanEndpoint),
        pairingStatus: 'registered',
        connectionMode: 'dpapi_gateway',
        lastError: null
      });
    } catch (dbErr) {
      console.error('❌ [POST /api/sync/configure] Failed to persist head_office_config to PostgreSQL:', redactSensitiveError(dbErr.message));
      return res.status(500).json({
        success: false,
        code: dbErr.code || 'QMS_DB_PERSISTENCE_FAILED',
        durablePausePersisted,
        error: 'Failed to persist Head Office configuration in local database. Previous installation credentials and sync state were preserved.'
      });
    }

    // 2. Save credentials to DPAPI vault. On failure, compensate PostgreSQL back to previousConfig.
    try {
      branchVault.saveCredentials({
        installationId: cleanInstallationId,
        branchId: cleanBranchId,
        apiKey: cleanApiKey,
        endpoint: cleanEndpoint
      });
    } catch (vaultErr) {
      let compensationSucceeded = true;
      let compensationError = null;
      let compPausePersisted = durablePausePersisted;
      if (previousConfig) {
        try {
          await dal.upsertHeadOfficeConfig({
            enabled: Boolean(previousConfig.enabled),
            autoSyncEnabled: previousConfig.autoSyncEnabled !== false,
            branchId: previousConfig.branchId || null,
            installationId: previousConfig.installationId || null,
            ingestEndpointDisplay: previousConfig.ingestEndpointDisplay || null,
            pairingStatus: previousConfig.pairingStatus || 'unpaired',
            connectionMode: previousConfig.connectionMode || 'dpapi_gateway',
            lastError: previousConfig.lastError || null
          });
        } catch (compErr) {
          compensationSucceeded = false;
          compensationError = redactSensitiveError(compErr.message);
          headOfficeSyncPublisher.setPolicyBlocked(true, 'compensation_failed');
          const compStopState = stopCloudWorkersSafely();
          let intentWriteErr = null;
          try {
            branchVault.writeDurablePauseIntent({
              action: 'compensation_failed',
              reason: 'configure_vault_save_db_compensation_failed'
            });
            compPausePersisted = true;
          } catch (intentErr) {
            intentWriteErr = redactSensitiveError(intentErr.message);
            console.error('❌ [POST /api/sync/configure] Failed to write durable pause intent after DB compensation failure:', intentWriteErr);
          }
          console.error('❌ [POST /api/sync/configure] DB compensation failed after vault save error:', compensationError);
          const compDetails = [compensationError, intentWriteErr].filter(Boolean).join('; ');
          return res.status(500).json({
            success: false,
            code: vaultErr.code || 'QMS_VAULT_SAVE_FAILED',
            compensationSucceeded: false,
            compensationError: compDetails,
            durablePausePersisted: compPausePersisted,
            publisherStopped: compStopState.publisherStopped,
            feedbackWorkerStopped: compStopState.feedbackWorkerStopped,
            workersStopped: compStopState.workersStopped,
            stopErrors: compStopState.stopErrors,
            error: redactSensitiveError(vaultErr.message)
          });
        }
      }
      const httpCode = !compensationSucceeded
        ? 500
        : (vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400);
      return res.status(httpCode).json({
        success: false,
        code: vaultErr.code || 'QMS_VAULT_SAVE_FAILED',
        compensationSucceeded,
        compensationError,
        durablePausePersisted: compPausePersisted,
        error: redactSensitiveError(vaultErr.message)
      });
    }

    if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
      headOfficeSyncPublisher.clearRevocationState();
    }
    if (typeof headOfficeFeedbackSyncWorker.clearRevocationState === 'function') {
      headOfficeFeedbackSyncWorker.clearRevocationState();
    }

    // 3. Mirror enabled/paused state into .env.
    // On failure: NEVER blindly clear/delete DPAPI credentials; never start publisher on failed enable;
    // enforce immediate stop and durable fail-closed pause intent if DB compensation fails.
    try {
      persistCloudSyncFlag(mayEnable);
    } catch (envErr) {
      headOfficeSyncPublisher.setPolicyBlocked(true, mayEnable ? 'env_write_failed' : 'db_paused');
      const stopState = stopCloudWorkersSafely();

      let compensationSucceeded = true;
      let compensationError = null;
      let compPausePersisted = durablePausePersisted;
      let pauseIntentCleared = false;
      let pauseIntentPending = branchVault.hasDurablePauseIntent();
      let pauseIntentClearError = null;
      if (mayEnable) {
        try {
          await dal.upsertHeadOfficeConfig({
            enabled: false,
            autoSyncEnabled: false,
            lastError: 'Failed to persist QMS_DISABLE_CLOUD_SYNC=0 in runtime .env'
          });
        } catch (compErr) {
          compensationSucceeded = false;
          compensationError = redactSensitiveError(compErr.message);
          headOfficeSyncPublisher.setPolicyBlocked(true, 'compensation_failed');
          try {
            branchVault.writeDurablePauseIntent({
              action: 'compensation_failed',
              reason: 'configure_env_write_db_compensation_failed'
            });
            compPausePersisted = true;
            pauseIntentPending = true;
          } catch (intentErr) {
            console.error('❌ [POST /api/sync/configure] Failed to write durable pause intent after DB compensation failure:', redactSensitiveError(intentErr.message));
          }
          console.error('❌ [POST /api/sync/configure] DB compensation failed after .env write error:', compensationError);
        }
      } else {
        // PostgreSQL already persisted enabled=false, autoSyncEnabled=false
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
          console.error('❌ [POST /api/sync/configure] Failed to clear reconciled pause intent:', pauseIntentClearError);
        }
      }

      console.error('❌ [POST /api/sync/configure] Failed to persist cloud sync flag in .env:', redactSensitiveError(envErr.message));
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
        durablePausePersisted: compPausePersisted,
        pauseIntentCleared,
        pauseIntentPending,
        ...(pauseIntentClearError ? { pauseIntentClearError } : {}),
        envDisabled: false,
        error: mayEnable
          ? (compensationSucceeded
            ? 'Installation credentials were saved, but persisting the synchronization flag to .env failed. Publisher was not started.'
            : 'Installation credentials were saved, persisting the synchronization flag to .env failed, AND rolling back PostgreSQL enabled state also failed. Publishing is held fail-closed.')
          : 'Pause state was saved in PostgreSQL, but mirroring the pause into .env failed.'
      });
    }

    // 4. All persistence succeeded — verify pause intent is absent before starting workers on enable.
    let isOnline = false;
    let pauseOutcomes = null;
    if (mayEnable) {
      if (branchVault.hasDurablePauseIntent()) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_indeterminate');
        const stopState = stopCloudWorkersSafely();
        let dbCompensated = false;
        let envCompensated = false;
        try {
          await dal.upsertHeadOfficeConfig({ enabled: false, autoSyncEnabled: false });
          dbCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/sync/configure] DB rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        try {
          persistCloudSyncFlag(false);
          envCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/sync/configure] .env rollback failed on active pause intent guard:', redactSensitiveError(e.message));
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
      headOfficeSyncPublisher.start();
      headOfficeFeedbackSyncWorker.start();
      isOnline = await headOfficeSyncPublisher.checkConnectivity();
      if (isOnline) {
        headOfficeSyncPublisher.syncOnce().catch(() => { });
      }
    } else {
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
        console.error('❌ [POST /api/sync/configure] Paused state saved in DB & .env, but failed to clear reconciled pause intent:', pauseIntentClearError);
      }
      if (!stopState.workersStopped || pauseIntentPending) {
        return res.status(500).json({
          success: false,
          code: !stopState.workersStopped ? 'QMS_WORKER_STOP_FAILED' : 'PAUSE_INTENT_CLEAR_FAILED',
          credentialsSaved: true,
          publisherStopped: stopState.publisherStopped,
          feedbackWorkerStopped: stopState.feedbackWorkerStopped,
          workersStopped: stopState.workersStopped,
          stopErrors: stopState.stopErrors,
          pauseIntentCleared,
          pauseIntentPending,
          dbPaused: true,
          envDisabled: true,
          error: pauseIntentClearError || 'One or more cloud workers failed to stop during paused configuration.'
        });
      }
      pauseOutcomes = {
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        pauseIntentCleared,
        pauseIntentPending,
        dbPaused: true,
        envDisabled: true
      };
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('network-status', { isOnline: mayEnable && isOnline, status: mayEnable && isOnline ? 'online' : 'offline' });
      io.emit('database-status', {
        status: 'Connected',
        mode: 'local_postgresql',
        cloudSync: mayEnable ? (isOnline ? 'online' : 'offline') : 'paused'
      });
    }

    const status = await getUnifiedSyncStatus();
    return res.json({
      success: true,
      message: 'Head Office sync credentials saved and publisher configured.',
      isOnline: mayEnable ? isOnline : false,
      syncPaused: !mayEnable,
      provisioned: true,
      credentialsSaved: true,
      connectionOk: isOnline,
      schemaReady: true,
      readyForSync: true,
      missingTables: [],
      migrationGuidance: [],
      pendingCount: status.pendingCount || 0,
      failedCount: status.failedCount || 0,
      ...(pauseOutcomes ? { operations: pauseOutcomes, ...pauseOutcomes } : {}),
      cutover: null
    });
  } catch (err) {
    console.error('Error configuring cloud sync:', redactSensitiveError(err.message));
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

/**
 * POST /api/sync/rotate-key
 * Authenticated Administrator endpoint to rotate Head Office installation API key.
 */
router.post('/rotate-key', authenticateToken, requireAdmin, async (req, res) => {
  try {
    return performKeyRotation(req, res, req.body?.newApiKey || req.body?.apiKey);
  } catch (err) {
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

/**
 * POST /api/sync/disconnect
 * Authenticated Administrator endpoint to disconnect cloud sync
 */
router.post('/disconnect', authenticateToken, requireAdmin, async (req, res) => {
  try {
    // Pause/disconnect ALWAYS stops both workers immediately, verifies actual worker state,
    // and attempts every independent fail-safe persistence store without short-circuiting.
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
      branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'sync_disconnect' });
      outcomes.pauseIntentPersisted = true;
    } catch (intentErr) {
      errors.pauseIntent = redactSensitiveError(intentErr.message);
      console.error('❌ [POST /api/sync/disconnect] Failed to persist durable local pause intent:', errors.pauseIntent);
    }

    try {
      await dal.upsertHeadOfficeConfig({
        enabled: false,
        autoSyncEnabled: false
      });
      outcomes.dbPaused = true;
    } catch (dbErr) {
      errors.database = redactSensitiveError(dbErr.message);
      if (!primaryErrorCode) primaryErrorCode = dbErr.code || 'QMS_DB_PERSISTENCE_FAILED';
      console.error('❌ [POST /api/sync/disconnect] Failed to persist paused state in PostgreSQL:', errors.database);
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
        console.error('❌ [POST /api/sync/disconnect] Failed to clear reconciled pause intent:', errors.pauseIntentClear);
      }
    } else {
      outcomes.pauseIntentCleared = false;
      outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
    }

    try {
      persistCloudSyncFlag(false);
      outcomes.envDisabled = true;
    } catch (envErr) {
      errors.env = redactSensitiveError(envErr.message);
      if (!primaryErrorCode) primaryErrorCode = envErr.code || 'QMS_CONFIG_WRITE_FAILED';
      console.error('❌ [POST /api/sync/disconnect] Failed to mirror pause into .env:', errors.env);
    }

    if (!outcomes.workersStopped || !outcomes.dbPaused || !outcomes.envDisabled || outcomes.pauseIntentPending) {
      const anyDurablePersisted = outcomes.pauseIntentPersisted || outcomes.dbPaused || outcomes.envDisabled;
      return res.status(500).json({
        success: false,
        code: !anyDurablePersisted ? 'QMS_ALL_DURABLE_PERSISTENCE_FAILED' : (primaryErrorCode || 'QMS_DISCONNECT_INCOMPLETE'),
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
          : `Cloud sync disconnect completed only partially (${Object.keys(errors).join(', ')} failed). Publishing remains policy-blocked.`
      });
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('network-status', { isOnline: false, status: 'offline' });
      io.emit('database-status', { status: 'Connected', mode: 'local_postgresql', cloudSync: 'paused' });
      io.emit('head-office-status-changed', { status: 'paused', isOnline: false, isPaused: true, timestamp: new Date().toISOString() });
    }

    res.json({
      success: true,
      publisherStopped: outcomes.publisherStopped,
      feedbackWorkerStopped: outcomes.feedbackWorkerStopped,
      workersStopped: outcomes.workersStopped,
      pauseIntentCleared: outcomes.pauseIntentCleared,
      pauseIntentPending: outcomes.pauseIntentPending,
      dbPaused: outcomes.dbPaused,
      envDisabled: outcomes.envDisabled,
      operations: outcomes,
      message: 'Cloud sync disconnected. Operating in standalone local-first mode.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

/**
 * POST /api/sync/trigger
 * Manually trigger outbox sync (Admin only, redirected to headOfficeSyncPublisher)
 */
router.post('/trigger', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!headOfficeSyncPublisher.isConfigured()) {
      const status = await getUnifiedSyncStatus();
      return res.status(400).json({
        success: false,
        error: 'Head Office installation credentials are not configured.',
        status
      });
    }
    let hoCfg = null;
    let hoCfgError = null;
    try {
      hoCfg = await dal.getHeadOfficeConfig();
    } catch (cfgErr) {
      hoCfgError = cfgErr;
    }
    const syncPolicy = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
      env: process.env,
      headOfficeConfig: hoCfg,
      headOfficeConfigError: hoCfgError,
      hasCredentials: true
    });
    if (!syncPolicy.shouldStart) {
      const status = await getUnifiedSyncStatus();
      return res.status(syncPolicy.pauseReason === 'db_config_error' ? 500 : 400).json({
        success: false,
        error: syncPolicy.pauseReason === 'db_config_error'
          ? `Unable to verify Head Office configuration from PostgreSQL: ${syncPolicy.configReadError}`
          : 'Cloud synchronization is currently paused (Always On disabled). Enable Always On before triggering manual sync.',
        status
      });
    }

    const forceRetry = Boolean(req.body && req.body.force === true);
    const result = await headOfficeSyncPublisher.syncOnce(undefined, null, null, { forceRetry });
    const status = await getUnifiedSyncStatus();
    res.json({ success: true, result, status });
  } catch (err) {
    res.status(500).json({ success: false, error: redactSensitiveError(err.message) });
  }
});

/**
 * GET /api/sync/blocked
 * Authenticated Administrator inspection of blocked Head Office outbox events (secret/PII-free)
 */
router.get('/blocked', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const limit = req.query?.limit;
    const offset = req.query?.offset;
    const result = await headOfficeSyncPublisher.getBlockedEvents(limit, offset);
    res.json({
      success: true,
      ...result
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      code: err.code || 'QMS_BLOCKED_LIST_FAILED',
      error: redactSensitiveError(err.message)
    });
  }
});

/**
 * POST /api/sync/blocked/requeue
 * Authenticated Administrator targeted recovery of blocked delivery rows (never mutates sync_outbox)
 * Body must specify explicit outboxId, outboxIds, or operationId.
 */
router.post('/blocked/requeue', authenticateToken, requireAdmin, async (req, res) => {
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
    const payload = {
      success: false,
      code: err.code || 'QMS_BLOCKED_REQUEUE_FAILED',
      error: redactSensitiveError(err.message)
    };
    if (err.missingOutboxIds) payload.missingOutboxIds = err.missingOutboxIds;
    if (err.missingOperationId) payload.missingOperationId = err.missingOperationId;
    if (err.ineligibleEvents) payload.ineligibleEvents = err.ineligibleEvents;
    res.status(httpStatus).json(payload);
  }
});

/**
 * Execute native Windows ReplaceFileW via PowerShell System.IO.File.Replace.
 * Atomically replaces destination with source and preserves destination as backup.
 * Does not truncate or modify destination if replacement fails.
 */
function executeWindowsReplace(source, destination, backup) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const exe = fs.existsSync(psExe) ? psExe : 'powershell.exe';

  const escapePs = (p) => p.replace(/'/g, "''");
  const cmd = `[System.IO.File]::Replace('${escapePs(source)}', '${escapePs(destination)}', '${escapePs(backup)}', $true)`;

  const { execFileSync } = require('child_process');
  execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000
  });
}

/**
 * Update environment content preserving existing comments, blank lines,
 * unrelated variables, and multiline values (quoted strings with newlines).
 */
function updateEnvContent(content, updates) {
  let updatedContent = content;
  for (const [key, val] of Object.entries(updates)) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const multilineRegex = new RegExp(
      `^${escapedKey}=(?:"[^"]*"|'[^']*'|[^\\r\\n]*)(?:\\r?\\n)?`,
      'ms'
    );
    const replacementLine = `${key}=${val}\n`;
    if (multilineRegex.test(updatedContent)) {
      updatedContent = updatedContent.replace(multilineRegex, replacementLine);
    } else {
      updatedContent = `${updatedContent.replace(/\s*$/, '')}\n${replacementLine}`;
    }
  }
  return updatedContent;
}

// Execution-context storage for tracking lock ownership per asynchronous call chain
const lockContextStorage = new AsyncLocalStorage();

// In-process lock registry tracking active owner context per canonical lock path
// canonicalLockPath -> { ownerContextId, ownerToken, depth, baseRelease }
const inProcessLockRegistry = new Map();

// Persistent FIFO wait queues for independent asynchronous lock requests per canonical lock path
// canonicalLockPath -> Array<{ waiterId, contextId, store, cancelled, resolve, reject, timeoutTimer }>
const inProcessWaitQueues = new Map();

function getOrCreateQueue(canonicalLockPath) {
  let q = inProcessWaitQueues.get(canonicalLockPath);
  if (!q) {
    q = [];
    inProcessWaitQueues.set(canonicalLockPath, q);
  }
  return q;
}

function cleanupQueueIfEmpty(canonicalLockPath) {
  const q = inProcessWaitQueues.get(canonicalLockPath);
  if (q && q.length === 0) {
    inProcessWaitQueues.delete(canonicalLockPath);
  }
}

function createBaseRelease(canonicalLockPath, lockFile, currentOwnerToken) {
  return () => {
    const reg = inProcessLockRegistry.get(canonicalLockPath);
    if (!reg || reg.ownerToken !== currentOwnerToken) {
      return;
    }

    const queue = inProcessWaitQueues.get(canonicalLockPath);
    let nextWaiter = null;

    if (queue && queue.length > 0) {
      while (queue.length > 0) {
        const candidate = queue.shift();
        if (candidate.timeoutTimer) clearTimeout(candidate.timeoutTimer);
        if (!candidate.cancelled) {
          nextWaiter = candidate;
          break;
        }
      }
      cleanupQueueIfEmpty(canonicalLockPath);
    }

    if (nextWaiter) {
      // Atomic in-process handoff without unlinking disk lock (eliminates external steal window)
      const newOwnerToken = crypto.randomBytes(16).toString('hex');
      const processStartIdentity = Date.now() - Math.floor(process.uptime() * 1000);
      const newPayload = JSON.stringify({
        pid: process.pid,
        processStartIdentity,
        ownerToken: newOwnerToken,
        createdAt: Date.now(),
        hostname: os.hostname(),
        contextId: nextWaiter.contextId
      });

      try {
        fs.writeFileSync(lockFile, newPayload, 'utf8');
      } catch (_) {}

      const nextBaseRelease = createBaseRelease(canonicalLockPath, lockFile, newOwnerToken);
      const nextRegEntry = {
        ownerContextId: nextWaiter.contextId,
        ownerToken: newOwnerToken,
        depth: 1,
        baseRelease: nextBaseRelease
      };
      inProcessLockRegistry.set(canonicalLockPath, nextRegEntry);

      if (nextWaiter.store) {
        nextWaiter.store.heldLocks.set(canonicalLockPath, {
          depth: 1,
          baseRelease: nextBaseRelease
        });
      }

      let released = false;
      const releaseFn = () => {
        if (released) return;
        released = true;
        if (nextWaiter.store && nextWaiter.store.heldLocks.has(canonicalLockPath)) {
          const held = nextWaiter.store.heldLocks.get(canonicalLockPath);
          held.depth--;
          if (held.depth === 0) {
            nextWaiter.store.heldLocks.delete(canonicalLockPath);
            nextBaseRelease();
          }
        } else {
          nextBaseRelease();
        }
      };

      nextWaiter.resolve(releaseFn);
    } else {
      // Zero remaining waiters in queue: unlink disk lock and clear registry
      try {
        if (fs.existsSync(lockFile)) {
          const raw = fs.readFileSync(lockFile, 'utf8');
          const data = JSON.parse(raw);
          if (data && data.ownerToken === currentOwnerToken) {
            fs.unlinkSync(lockFile);
          }
        }
      } catch (_) {}

      inProcessLockRegistry.delete(canonicalLockPath);
      cleanupQueueIfEmpty(canonicalLockPath);
    }
  };
}

/**
 * Retrieve the active execution context store from AsyncLocalStorage.
 * Returns null if currently executing outside an explicit lock context.
 */
function getActiveLockContext() {
  return lockContextStorage.getStore() || null;
}

/**
 * Query the operating system process creation time in Unix epoch milliseconds.
 * On Windows, uses PowerShell / System.Diagnostics.Process StartTime.
 * On Linux, parses /proc/<pid>/stat starttime.
 * Returns null if process does not exist, query fails, or platform is unsupported.
 */
function getProcessStartTime(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return null;

  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const exe = fs.existsSync(psExe) ? psExe : 'powershell.exe';
    const script = `try { [DateTimeOffset]::new([System.Diagnostics.Process]::GetProcessById(${pid}).StartTime).ToUnixTimeMilliseconds() } catch { 'NOT_FOUND' }`;
    try {
      const out = cp.execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
        encoding: 'utf8'
      });
      const trimmed = out.trim();
      if (trimmed === 'NOT_FOUND' || !/^\d+$/.test(trimmed)) return null;
      return parseInt(trimmed, 10);
    } catch (_) {
      return null;
    }
  } else if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const parts = stat.split(' ');
      return parseInt(parts[21], 10);
    } catch (_) {
      return null;
    }
  }
  return null;
}

/**
 * Test whether a process with the given PID is currently active.
 * Uses signal 0 to test process existence.
 * When processStartIdentity is provided, verifies actual OS creation time
 * to prevent PID reuse from falsely validating dead processes.
 * Returns true if process is alive or if ownership is uncertain (EPERM / inaccessible).
 * Returns false strictly when process does not exist (ESRCH) or PID reuse is confirmed.
 */
function isProcessAlive(pid, processStartIdentity = null, createdAt = null) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;

  // 1. Initial OS signal check
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false; // Process does not exist (dead)
    // EPERM or other error: process exists under another security context or cannot be queried
    // Conservative rule: Never reclaim when ownership is uncertain
    return true;
  }

  // 2. Process exists in OS: check whether it is the genuine owner or a recycled PID
  if (processStartIdentity !== null && typeof processStartIdentity === 'number') {
    const osStartTime = getProcessStartTime(pid);
    if (osStartTime === null) {
      // Inaccessible process information (permission error, query failure, etc.)
      // Conservative rule: Never reclaim when ownership is uncertain
      return true;
    }

    // Compare OS creation time with recorded process start identity (allowing 5000ms timer variance)
    if (Math.abs(osStartTime - processStartIdentity) <= 5000) {
      return true; // Genuine owner is alive
    }

    // OS start time differs from recorded identity -> PID reuse detected! Original process is dead.
    return false;
  }

  return true;
}

/**
 * Write cryptographic completion metadata bound to a temporary file and its destination.
 * Written and flushed with fsyncSync ONLY after the temporary file is completely written.
 */
function writeCompletionMetadata(metaPath, data) {
  const payload = JSON.stringify(data);
  let fd = null;
  try {
    fd = fs.openSync(metaPath, 'w');
    fs.writeFileSync(fd, payload, 'utf8');
    try { fs.fsyncSync(fd); } catch (_) {}
    fs.closeSync(fd);
    fd = null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

/**
 * Verify integrity of a completed temporary file candidate against its completion metadata.
 * Validates strict filename, path containment, naming pattern, byte length, and SHA-256 checksum.
 * Rejects path traversal, arbitrary extensions, incomplete, malformed, or tampered candidates.
 */
function verifyTemporaryCandidate(metaPath, dir, resolvedPath) {
  try {
    const raw = fs.readFileSync(metaPath, 'utf8');
    const meta = JSON.parse(raw);

    if (!meta || meta.version !== 1) return null;
    if (meta.destination !== resolvedPath) return null;
    if (!meta.tempFile || typeof meta.tempFile !== 'string') return null;

    // Strict filename validation: reject path traversal, directory separators, absolute paths
    if (meta.tempFile.includes('/') || meta.tempFile.includes('\\')) return null;
    if (path.isAbsolute(meta.tempFile)) return null;
    if (path.basename(meta.tempFile) !== meta.tempFile) return null;
    if (meta.tempFile === '.' || meta.tempFile === '..' || meta.tempFile.includes('..')) return null;
    if (/[\0<>:"|?*]/.test(meta.tempFile)) return null;

    // Reject unexpected file extensions
    if (/\.(?:exe|bat|cmd|ps1|sh|bin|dll|so|msi|vbs|js|json|bak|lock|meta|env)$/i.test(meta.tempFile)) return null;

    // Enforce expected temporary-file naming convention: must start with ${expectedPrefix}.tmp.
    const baseName = path.basename(resolvedPath);
    const expectedPrefix = baseName.startsWith('.') ? baseName : `.${baseName}`;
    const escapedPrefix = expectedPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tempFilePattern = new RegExp(`^${escapedPrefix}\\.tmp\\.[a-zA-Z0-9._-]+$`);
    if (!tempFilePattern.test(meta.tempFile)) return null;

    // Resolve and verify candidate remains strictly inside intended configuration directory
    const resolvedDir = path.resolve(dir);
    const candidatePath = path.resolve(resolvedDir, meta.tempFile);
    if (path.dirname(candidatePath) !== resolvedDir) return null;
    if (candidatePath === path.resolve(resolvedPath)) return null;

    if (!fs.existsSync(candidatePath)) return null;
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile()) return null;

    const content = fs.readFileSync(candidatePath, 'utf8');
    const actualBytes = Buffer.byteLength(content, 'utf8');
    if (actualBytes !== meta.bytes) return null;

    const actualSha = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    if (actualSha !== meta.sha256) return null;

    return {
      path: candidatePath,
      metaPath,
      mtimeMs: stat.mtimeMs,
      isBak: false
    };
  } catch (_) {
    return null;
  }
}

/**
 * Deterministic recovery of interrupted replacement operations.
 * Executes strictly under cross-process lock protection (re-entrant safe).
 * Applies strict precedence:
 * 1. Healthy destination takes precedence; stale artifacts are pruned.
 * 2. Verified backup (.bak.*) restores missing or 0-byte destination.
 * 3. Cryptographically verified temporary file (.tmp.* with valid .meta.*) restores missing or 0-byte destination.
 * Unverified non-empty .tmp files are rejected. If no trustworthy candidate exists, throws QMS_ENV_RECOVERY_FAILED.
 */
function recoverInterruptedEnv(resolvedPath, prefix, dir) {
  const currentStore = lockContextStorage.getStore();
  if (!currentStore) {
    const newStore = {
      contextId: crypto.randomBytes(16).toString('hex'),
      heldLocks: new Map()
    };
    return lockContextStorage.run(newStore, () => _recoverInterruptedEnvInternal(resolvedPath, prefix, dir));
  }
  return _recoverInterruptedEnvInternal(resolvedPath, prefix, dir);
}

function _recoverInterruptedEnvInternal(resolvedPath, prefix, dir) {
  const lockPath = path.join(dir, `${prefix}.lock`);
  const releaseLock = acquireLock(lockPath, 3000);
  try {
    if (fs.existsSync(resolvedPath)) {
      try {
        const stat = fs.statSync(resolvedPath);
        if (stat.size > 0) {
          const files = fs.readdirSync(dir);
          for (const file of files) {
            if (file.startsWith(`${prefix}.tmp.`) || file.startsWith(`${prefix}.meta.`) || file.startsWith(`${prefix}.bak.`)) {
              const p = path.join(dir, file);
              try {
                const s = fs.statSync(p);
                if (Date.now() - s.mtimeMs > 30000) {
                  fs.unlinkSync(p);
                }
              } catch (_) {}
            }
          }
          return false;
        }
      } catch (_) {}
    }

    if (!fs.existsSync(dir)) return false;
    const files = fs.readdirSync(dir);
    const candidateFiles = [];
    let foundAnyCandidates = false;

    // 1. Collect verified backup candidates
    for (const file of files) {
      if (file.startsWith(`${prefix}.bak.`)) {
        foundAnyCandidates = true;
        const p = path.join(dir, file);
        try {
          const s = fs.statSync(p);
          if (s.size > 0) {
            candidateFiles.push({ path: p, metaPath: null, mtimeMs: s.mtimeMs, isBak: true });
          }
        } catch (_) {}
      }
    }

    // 2. Collect cryptographically verified completed temporary candidates
    for (const file of files) {
      if (file.startsWith(`${prefix}.meta.`)) {
        foundAnyCandidates = true;
        const metaPath = path.join(dir, file);
        const verified = verifyTemporaryCandidate(metaPath, dir, resolvedPath);
        if (verified) {
          candidateFiles.push(verified);
        }
      } else if (file.startsWith(`${prefix}.tmp.`)) {
        foundAnyCandidates = true;
      }
    }

    // Precedence: verified backup over verified temporary, then mtime descending
    candidateFiles.sort((a, b) => {
      if (a.isBak && !b.isBak) return -1;
      if (!a.isBak && b.isBak) return 1;
      return b.mtimeMs - a.mtimeMs;
    });

    if (candidateFiles.length > 0) {
      const best = candidateFiles[0];
      try {
        fs.copyFileSync(best.path, resolvedPath);
        try { fs.unlinkSync(best.path); } catch (_) {}
        if (best.metaPath) {
          try { fs.unlinkSync(best.metaPath); } catch (_) {}
        }
        return true;
      } catch (_) {}
    }

    const destIsCorrupted = fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).size === 0;
    if (destIsCorrupted || foundAnyCandidates) {
      const err = new Error(`Trustworthy recovery failed: no verified configuration candidate found for ${path.basename(resolvedPath)}.`);
      err.code = 'QMS_ENV_RECOVERY_FAILED';
      throw err;
    }

    return false;
  } finally {
    releaseLock();
  }
}

/**
 * Cross-process configuration lock using atomic filesystem creation flag (O_CREAT | O_EXCL).
 * Supports safe execution-context re-entrancy without deadlocks or cross-request bypass.
 * Stores rich ownership metadata (pid, processStartIdentity, ownerToken, createdAt, hostname, contextId).
 * Protects active processes regardless of duration; stale locks broken only if owner is dead (ESRCH)
 * or confirmed PID reuse via process creation time check with race-safe compare-and-delete.
 */
function acquireLock(lockFile, maxWaitMs = 3000, pollIntervalMs = 50) {
  const canonicalLockPath = path.resolve(lockFile);
  const store = getActiveLockContext();

  // 1. Genuine re-entrant acquisition within the SAME execution context
  if (store && store.heldLocks.has(canonicalLockPath)) {
    const entry = store.heldLocks.get(canonicalLockPath);
    entry.depth++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.depth--;
      if (entry.depth === 0) {
        store.heldLocks.delete(canonicalLockPath);
        entry.baseRelease();
      }
    };
  }

  // 2. Not owned by this context: must acquire disk lockfile and respect in-process registry
  const start = Date.now();
  const ownerToken = crypto.randomBytes(16).toString('hex');
  const processStartIdentity = Date.now() - Math.floor(process.uptime() * 1000);
  const contextId = store ? store.contextId : crypto.randomBytes(16).toString('hex');

  const lockPayload = JSON.stringify({
    pid: process.pid,
    processStartIdentity,
    ownerToken,
    createdAt: Date.now(),
    hostname: os.hostname(),
    contextId
  });

  while (true) {
    // If another context in this process already holds the lock, do NOT bypass
    if (inProcessLockRegistry.has(canonicalLockPath)) {
      const reg = inProcessLockRegistry.get(canonicalLockPath);
      if (reg.ownerContextId !== contextId) {
        if (Date.now() - start > maxWaitMs) {
          const lockErr = new Error(`Timeout acquiring configuration lock: ${lockFile}`);
          lockErr.code = 'QMS_CONFIG_LOCK_TIMEOUT';
          throw lockErr;
        }
        const shared = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(shared, 0, 0, pollIntervalMs);
        continue;
      }
    }

    // If asynchronous waiters are pending in queue, synchronous callers must NOT bypass
    if (inProcessWaitQueues.has(canonicalLockPath) && inProcessWaitQueues.get(canonicalLockPath).length > 0) {
      if (Date.now() - start > maxWaitMs) {
        const lockErr = new Error(`Timeout acquiring configuration lock: ${lockFile}`);
        lockErr.code = 'QMS_CONFIG_LOCK_TIMEOUT';
        throw lockErr;
      }
      const shared = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(shared, 0, 0, pollIntervalMs);
      continue;
    }

    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, lockPayload, 'utf8');
      fs.closeSync(fd);

      const baseRelease = createBaseRelease(canonicalLockPath, lockFile, ownerToken);

      const regEntry = {
        ownerContextId: contextId,
        ownerToken,
        depth: 1,
        baseRelease
      };
      inProcessLockRegistry.set(canonicalLockPath, regEntry);

      if (store) {
        store.heldLocks.set(canonicalLockPath, {
          depth: 1,
          baseRelease
        });
      }

      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (store && store.heldLocks.has(canonicalLockPath)) {
          const held = store.heldLocks.get(canonicalLockPath);
          held.depth--;
          if (held.depth === 0) {
            store.heldLocks.delete(canonicalLockPath);
            baseRelease();
          }
        } else {
          baseRelease();
        }
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      // Inspect lock holder to detect genuine dead-process stale locks or confirmed PID reuse
      try {
        if (fs.existsSync(lockFile)) {
          const raw = fs.readFileSync(lockFile, 'utf8');
          const data = JSON.parse(raw);

          if (data && data.hostname === os.hostname() && typeof data.pid === 'number') {
            const alive = isProcessAlive(data.pid, data.processStartIdentity, data.createdAt);
            if (!alive) {
              // Dead process or confirmed PID reuse: race-safe compare-and-delete
              try {
                const checkAgain = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
                if (checkAgain && checkAgain.ownerToken === data.ownerToken) {
                  fs.unlinkSync(lockFile);
                  continue;
                }
              } catch (_) {}
            }
          }
        }
      } catch (_) {}

      if (Date.now() - start > maxWaitMs) {
        const lockErr = new Error(`Timeout acquiring configuration lock: ${lockFile}`);
        lockErr.code = 'QMS_CONFIG_LOCK_TIMEOUT';
        throw lockErr;
      }

      const shared = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(shared, 0, 0, pollIntervalMs);
    }
  }
}

/**
 * Asynchronous lock acquisition with execution-context re-entrancy and in-process queuing.
 * Does not block the Node.js event loop while waiting for another context in this process.
 */
async function acquireLockAsync(lockFile, maxWaitMs = 3000, pollIntervalMs = 50) {
  const canonicalLockPath = path.resolve(lockFile);
  const store = getActiveLockContext();

  // 1. Re-entrant acquisition in same execution context
  if (store && store.heldLocks.has(canonicalLockPath)) {
    return acquireLock(lockFile, maxWaitMs, pollIntervalMs);
  }

  const contextId = store ? store.contextId : crypto.randomBytes(16).toString('hex');
  const start = Date.now();

  // 2. If lock is held in this process or pending queue exists, enqueue in persistent queue
  if (inProcessLockRegistry.has(canonicalLockPath) || (inProcessWaitQueues.has(canonicalLockPath) && inProcessWaitQueues.get(canonicalLockPath).length > 0)) {
    const queue = getOrCreateQueue(canonicalLockPath);
    const remaining = maxWaitMs - (Date.now() - start);
    if (remaining <= 0) {
      const err = new Error(`Timeout acquiring configuration lock: ${lockFile}`);
      err.code = 'QMS_CONFIG_LOCK_TIMEOUT';
      throw err;
    }

    return new Promise((resolve, reject) => {
      const waiterEntry = {
        waiterId: crypto.randomBytes(8).toString('hex'),
        contextId,
        store,
        cancelled: false,
        resolve,
        reject,
        timeoutTimer: null
      };

      waiterEntry.timeoutTimer = setTimeout(() => {
        waiterEntry.cancelled = true;
        const idx = queue.findIndex(w => w.waiterId === waiterEntry.waiterId);
        if (idx !== -1) queue.splice(idx, 1);
        cleanupQueueIfEmpty(canonicalLockPath);
        const err = new Error(`Timeout acquiring configuration lock: ${lockFile}`);
        err.code = 'QMS_CONFIG_LOCK_TIMEOUT';
        reject(err);
      }, remaining);

      queue.push(waiterEntry);
    });
  }

  // 3. Not currently held in this process: acquire disk lock
  return acquireLock(lockFile, maxWaitMs, pollIntervalMs);
}

/**
 * Execute an asynchronous operation in a dedicated execution context with configuration lock protection.
 * Automatically guarantees lock release upon completion or error.
 */
async function withConfigLock(lockFile, asyncFn, maxWaitMs = 3000, pollIntervalMs = 50) {
  const store = {
    contextId: crypto.randomBytes(16).toString('hex'),
    heldLocks: new Map()
  };
  return lockContextStorage.run(store, async () => {
    const release = await acquireLockAsync(lockFile, maxWaitMs, pollIntervalMs);
    try {
      return await asyncFn();
    } finally {
      release();
    }
  });
}

/**
 * Write key-value pairs atomically to an environment file with:
 * 1. Concurrency protection via filesystem lockfile (.lock) with token ownership.
 * 2. Deterministic recovery of missing or truncated files using cryptographic metadata.
 * 3. Preservation of existing comments, blank lines, and multiline values.
 * 4. Directory-local temporary file with fs.fsyncSync buffer flush.
 * 5. Cryptographic completion metadata (.meta) generated only after durable write.
 * 6. Windows-safe atomic replacement:
 *    - Tries fs.renameSync first (atomic MoveFileExW / rename).
 *    - On Windows lock contention (EPERM/EBUSY/EACCES), uses Win32 ReplaceFileW via [System.IO.File]::Replace.
 *    - Zero non-atomic copy-and-unlink fallback.
 *    - Destination file is preserved untouched if replacement fails.
 * 7. Guaranteed temporary, metadata, and backup file cleanup.
 */
function atomicWriteEnvKeys(filePath, updates) {
  const currentStore = lockContextStorage.getStore();
  if (!currentStore) {
    const newStore = {
      contextId: crypto.randomBytes(16).toString('hex'),
      heldLocks: new Map()
    };
    return lockContextStorage.run(newStore, () => _atomicWriteEnvKeysInternal(filePath, updates));
  }
  return _atomicWriteEnvKeysInternal(filePath, updates);
}

function _atomicWriteEnvKeysInternal(filePath, updates) {
  if (!filePath) {
    throw new Error('Destination environment path is not defined.');
  }

  const resolvedPath = path.resolve(filePath);
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const baseName = path.basename(resolvedPath);
  const prefix = baseName.startsWith('.') ? baseName : `.${baseName}`;
  const lockPath = path.join(dir, `${prefix}.lock`);

  const releaseLock = acquireLock(lockPath);
  let tempPath = null;
  let metaPath = null;
  let backupPath = null;
  let fd = null;

  try {
    recoverInterruptedEnv(resolvedPath, prefix, dir);

    let text = '';
    if (fs.existsSync(resolvedPath)) {
      text = fs.readFileSync(resolvedPath, 'utf8');
    }

    text = updateEnvContent(text, updates);

    const rand = Math.random().toString(36).slice(2, 8);
    const ts = Date.now();
    tempPath = path.join(dir, `${prefix}.tmp.${process.pid}.${ts}.${rand}`);
    metaPath = path.join(dir, `${prefix}.meta.${process.pid}.${ts}.${rand}`);
    backupPath = path.join(dir, `${prefix}.bak.${process.pid}.${ts}.${rand}`);

    fd = fs.openSync(tempPath, 'w');
    fs.writeFileSync(fd, text, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch (_) {}
    fs.closeSync(fd);
    fd = null;

    // Generate completion metadata only after temporary file is flushed and durable
    const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    writeCompletionMetadata(metaPath, {
      version: 1,
      destination: resolvedPath,
      tempFile: path.basename(tempPath),
      sha256,
      bytes: Buffer.byteLength(text, 'utf8'),
      completedAt: Date.now(),
      pid: process.pid
    });

    if (!fs.existsSync(resolvedPath)) {
      fs.renameSync(tempPath, resolvedPath);
    } else {
      const simulateFailure = process.env.QMS_SIMULATE_RENAME_FAILURE === '1';
      let replaced = false;

      if (!simulateFailure) {
        try {
          fs.renameSync(tempPath, resolvedPath);
          replaced = true;
        } catch (renameErr) {
          // If rename fails on Windows (e.g. open handles / antivirus lock), use Win32 ReplaceFileW
          if (process.platform !== 'win32') throw renameErr;
        }
      }

      if (!replaced && process.platform === 'win32') {
        executeWindowsReplace(tempPath, resolvedPath, backupPath);
        replaced = true;
        try {
          if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
        } catch (_) {}
      }

      if (!replaced) {
        throw new Error(`Failed to atomically replace configuration file: ${resolvedPath}`);
      }
    }

    // Clean up completion metadata upon confirmed replacement
    if (fs.existsSync(metaPath)) {
      try { fs.unlinkSync(metaPath); } catch (_) {}
    }

    // Confirm replacement succeeded
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Replacement verification failed: ${resolvedPath} does not exist.`);
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    if (tempPath && fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch (_) {}
    }
    if (metaPath && fs.existsSync(metaPath)) {
      try { fs.unlinkSync(metaPath); } catch (_) {}
    }
    if (backupPath && fs.existsSync(backupPath)) {
      try { fs.unlinkSync(backupPath); } catch (_) {}
    }
    throw err;
  } finally {
    releaseLock();
  }
}

/**
 * Asynchronous atomic environment write protected by withConfigLock.
 */
async function atomicWriteEnvKeysAsync(filePath, updates, maxWaitMs = 3000) {
  if (!filePath) {
    throw new Error('Destination environment path is not defined.');
  }
  const resolvedPath = path.resolve(filePath);
  const dir = path.dirname(resolvedPath);
  const baseName = path.basename(resolvedPath);
  const prefix = baseName.startsWith('.') ? baseName : `.${baseName}`;
  const lockPath = path.join(dir, `${prefix}.lock`);

  return withConfigLock(lockPath, async () => {
    return atomicWriteEnvKeys(filePath, updates);
  }, maxWaitMs);
}

/**
 * Persist QMS_DISABLE_CLOUD_SYNC into isolated Lahore (or legacy Peshawar) runtime
 * files, or the active .env for packaged installs. Updates process.env immediately.
 * Decoupled from developer scripts; uses authoritative resolveQmsEnvPath directly.
 * Ensures atomic file updates and explicit error handling on write failure.
 */
function persistCloudSyncFlag(enabled) {
  const value = enabled ? '0' : '1';
  const previous = process.env.QMS_DISABLE_CLOUD_SYNC;

  let envPath = null;
  try {
    const { resolveQmsEnvPath } = require('../config/resolveEnvPath');
    envPath = resolveQmsEnvPath();
  } catch (resolveErr) {
    if (process.env.QMS_RUNTIME_ROOT) {
      envPath = path.join(process.env.QMS_RUNTIME_ROOT, '.env');
    } else {
      throw new Error(`Unable to resolve environment path: ${resolveErr.message}`);
    }
  }

  if (!envPath) {
    throw new Error('Environment path resolution returned null or empty path.');
  }

  try {
    atomicWriteEnvKeys(envPath, { QMS_DISABLE_CLOUD_SYNC: value });

    // Only update in-memory process.env & provenance once persistence succeeds.
    // Never overwrite process.env.QMS_DISABLE_CLOUD_SYNC with '0' when the immutable OS kill-switch is active.
    if (headOfficeSyncPublisher.isOsKillSwitchActive()) {
      process.env.QMS_DISABLE_CLOUD_SYNC = '1';
    } else {
      process.env.QMS_DISABLE_CLOUD_SYNC = value;
    }
    if (typeof headOfficeSyncPublisher.updateDotenvDisableFlag === 'function') {
      headOfficeSyncPublisher.updateDotenvDisableFlag(value);
    }
    return value;
  } catch (writeErr) {
    // Keep runtime env consistent with persisted config (revert to previous value)
    if (headOfficeSyncPublisher.isOsKillSwitchActive()) {
      process.env.QMS_DISABLE_CLOUD_SYNC = '1';
    } else if (previous === undefined) {
      delete process.env.QMS_DISABLE_CLOUD_SYNC;
    } else {
      process.env.QMS_DISABLE_CLOUD_SYNC = previous;
    }
    if (typeof headOfficeSyncPublisher.updateDotenvDisableFlag === 'function') {
      headOfficeSyncPublisher.updateDotenvDisableFlag(previous);
    }
    console.error('Failed to persist cloud synchronization flag:', writeErr.message);
    const err = new Error('Failed to persist cloud synchronization configuration.');
    err.code = 'QMS_CONFIG_WRITE_FAILED';
    throw err;
  }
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
 */
async function ensurePauseIntentClearedBeforeEnable({ routeLabel, currentConfig }) {
  const pauseIntent = branchVault.readDurablePauseIntent();
  const hasActiveIntent = Boolean(pauseIntent && pauseIntent.active);

  if (hasActiveIntent) {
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
          persistCloudSyncFlag(false);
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
      persistCloudSyncFlag(false);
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
 * POST /api/sync/always-on
 * Enable cloud sync and persist Always On (QMS_DISABLE_CLOUD_SYNC=0) across restarts.
 * Body: { enabled: true|false } — false pauses sync again.
 */
router.post('/always-on', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false;
    const isConfigured = headOfficeSyncPublisher.isConfigured();
    if (enabled && !isConfigured) {
      const status = await getUnifiedSyncStatus();
      return res.status(400).json({
        success: false,
        error: 'Cloud synchronization credentials are not configured. Configure Head Office credentials before enabling Always On.',
        status
      });
    }

    if (enabled && headOfficeSyncPublisher.isOsKillSwitchActive()) {
      headOfficeSyncPublisher.setPolicyBlocked(true, 'os_disabled');
      const stopState = stopCloudWorkersSafely();
      const status = await getUnifiedSyncStatus();
      return res.status(409).json({
        success: false,
        code: 'QMS_OS_KILL_SWITCH_ACTIVE',
        osKillSwitchActive: true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        publisherRunning: stopState.publisherRunning,
        stopErrors: stopState.stopErrors,
        error: 'Cloud synchronization is disabled by the Windows service/OS kill-switch (QMS_DISABLE_CLOUD_SYNC=1). Remove the OS override before enabling Always On.',
        status
      });
    }

    let pauseOutcomes = null;
    if (!enabled) {
      // Pausing ALWAYS stops both workers immediately, verifies worker state, and attempts every independent fail-safe store.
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
        branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'always_on_disabled' });
        outcomes.pauseIntentPersisted = true;
      } catch (intentErr) {
        errors.pauseIntent = redactSensitiveError(intentErr.message);
        console.error('❌ [POST /api/sync/always-on] Failed to persist durable local pause intent:', errors.pauseIntent);
      }

      try {
        await dal.upsertHeadOfficeConfig({
          enabled: false,
          autoSyncEnabled: false
        });
        outcomes.dbPaused = true;
      } catch (dbErr) {
        errors.database = redactSensitiveError(dbErr.message);
        if (!primaryErrorCode) primaryErrorCode = dbErr.code || 'QMS_DB_PERSISTENCE_FAILED';
        console.error('❌ [POST /api/sync/always-on] Failed to persist paused state in PostgreSQL:', errors.database);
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
          console.error('❌ [POST /api/sync/always-on] Failed to clear reconciled pause intent:', errors.pauseIntentClear);
        }
      } else {
        outcomes.pauseIntentCleared = false;
        outcomes.pauseIntentPending = branchVault.hasDurablePauseIntent();
      }

      try {
        persistCloudSyncFlag(false);
        outcomes.envDisabled = true;
      } catch (envErr) {
        errors.env = redactSensitiveError(envErr.message);
        if (!primaryErrorCode) primaryErrorCode = envErr.code || 'QMS_CONFIG_WRITE_FAILED';
        console.error('❌ [POST /api/sync/always-on] Failed to mirror pause into .env:', errors.env);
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
            : `Always On pause completed only partially (${Object.keys(errors).join(', ')} failed). Publishing remains policy-blocked.`
        });
      }
      pauseOutcomes = outcomes;
    } else {
      // Read previous config and clear any durable pause intent WHILE PostgreSQL remains authoritatively paused.
      let previousConfig = null;
      try {
        previousConfig = await dal.getHeadOfficeConfig();
      } catch (dbErr) {
        console.error('❌ [POST /api/sync/always-on] Failed to read head_office_config from PostgreSQL:', redactSensitiveError(dbErr.message));
        return res.status(500).json({
          success: false,
          code: dbErr.code || 'QMS_DB_PERSISTENCE_FAILED',
          error: 'Failed to read Always On state from PostgreSQL. Publisher was not started.'
        });
      }

      const pauseClear = await ensurePauseIntentClearedBeforeEnable({
        routeLabel: 'POST /api/sync/always-on',
        currentConfig: previousConfig
      });
      if (!pauseClear.ok) {
        return res.status(pauseClear.httpStatus).json(pauseClear.body);
      }

      // Enabling persists PostgreSQL and .env BEFORE starting publisher.
      try {
        await dal.upsertHeadOfficeConfig({
          enabled: true,
          autoSyncEnabled: true
        });
      } catch (dbErr) {
        console.error('❌ [POST /api/sync/always-on] Failed to persist enabled state in PostgreSQL:', redactSensitiveError(dbErr.message));
        return res.status(500).json({
          success: false,
          code: dbErr.code || 'QMS_DB_PERSISTENCE_FAILED',
          error: 'Failed to persist Always On state in PostgreSQL. Publisher was not started.'
        });
      }

      try {
        persistCloudSyncFlag(true);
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
              reason: 'always_on_env_write_db_compensation_failed'
            });
            durablePausePersisted = true;
          } catch (intentErr) {
            console.error('❌ [POST /api/sync/always-on] Failed to write durable pause intent after DB compensation failure:', redactSensitiveError(intentErr.message));
          }
          console.error('❌ [POST /api/sync/always-on] DB compensation failed after .env write error:', compensationError);
        }
        console.error('❌ [POST /api/sync/always-on] Failed to persist QMS_DISABLE_CLOUD_SYNC=0 into .env:', redactSensitiveError(envErr.message));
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
            ? 'Failed to persist cloud synchronization configuration to .env. Publisher was not started.'
            : 'Failed to persist cloud synchronization configuration to .env AND rolling back PostgreSQL enabled state also failed. Publishing is held fail-closed.'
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
          console.error('❌ [POST /api/sync/always-on] DB rollback failed on active pause intent guard:', redactSensitiveError(e.message));
        }
        try {
          persistCloudSyncFlag(false);
          envCompensated = true;
        } catch (e) {
          console.error('❌ [POST /api/sync/always-on] .env rollback failed on active pause intent guard:', redactSensitiveError(e.message));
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
      headOfficeSyncPublisher.start();
      headOfficeFeedbackSyncWorker.start();
      const isOnline = await headOfficeSyncPublisher.checkConnectivity();
      if (isOnline) {
        headOfficeSyncPublisher.syncOnce().catch(() => { });
      }
    }

    const status = await getUnifiedSyncStatus();
    const io = req.app.get('io');
    if (io) {
      io.emit('database-status', {
        status: 'Connected',
        mode: 'local_postgresql',
        cloudSync: enabled ? (status.isOnline ? 'online' : 'offline') : 'paused'
      });
    }

    res.json({
      success: true,
      alwaysOn: enabled,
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
        ? 'Cloud sync Always On enabled. Synchronization will stay active across restarts.'
        : 'Cloud sync paused. Local operations continue normally.',
      status
    });
  } catch (err) {
    console.error('Error toggling cloud sync Always On:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to persist cloud synchronization configuration.',
      code: err.code || 'QMS_CONFIG_WRITE_FAILED'
    });
  }
});

/**
 * POST /api/sync/reconcile-departments
 * Controlled, idempotent admin trigger to reconcile existing local departments
 * into Head Office synchronization using original department UUIDs & department_name.
 */
router.post('/reconcile-departments', authenticateToken, requireAdmin, adminOperationLimiter, async (req, res) => {
  try {
    if (!headOfficeSyncPublisher.isConfigured()) {
      return res.status(400).json({
        success: false,
        code: 'QMS_HEAD_OFFICE_UNCONFIGURED',
        error: 'Head Office credentials are not configured.'
      });
    }
    const result = await headOfficeSyncPublisher.reconcileHistoricalDepartments();
    if ((result.requeued > 0 || result.enqueued > 0) && !headOfficeSyncPublisher._isExecutionBlocked()) {
      headOfficeSyncPublisher.requestImmediateSync();
    }
    return res.json({
      success: true,
      reconciliation: result
    });
  } catch (err) {
    console.error('Error reconciling historical departments:', err.message);
    return res.status(500).json({
      success: false,
      code: 'QMS_DEPT_RECONCILE_FAILED',
      error: 'Failed to reconcile historical departments for Head Office sync.'
    });
  }
});

router.atomicWriteEnvKeys = atomicWriteEnvKeys;
router.atomicWriteEnvKeysAsync = atomicWriteEnvKeysAsync;
router.persistCloudSyncFlag = persistCloudSyncFlag;
router.executeWindowsReplace = executeWindowsReplace;
router.recoverInterruptedEnv = recoverInterruptedEnv;
router.updateEnvContent = updateEnvContent;
router.acquireLock = acquireLock;
router.acquireLockAsync = acquireLockAsync;
router.withConfigLock = withConfigLock;
router.isProcessAlive = isProcessAlive;
router.writeCompletionMetadata = writeCompletionMetadata;
router.verifyTemporaryCandidate = verifyTemporaryCandidate;
router.getProcessStartTime = getProcessStartTime;
router.lockContextStorage = lockContextStorage;
router.inProcessLockRegistry = inProcessLockRegistry;
router.inProcessWaitQueues = inProcessWaitQueues;

module.exports = router;
