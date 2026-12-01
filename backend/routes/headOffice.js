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
 */
function persistAutoSyncFlag(enabled) {
  try {
    const syncRouter = require('./sync');
    if (syncRouter && typeof syncRouter.persistCloudSyncFlag === 'function') {
      syncRouter.persistCloudSyncFlag(Boolean(enabled));
      return;
    }
  } catch (err) {
    // In isolated test harnesses without a writable .env path, fall back to runtime flag
    if (String(process.env.NODE_ENV || '').toLowerCase() !== 'test') {
      throw err;
    }
  }
  process.env.QMS_DISABLE_CLOUD_SYNC = enabled ? '0' : '1';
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
  const config = await dal.getHeadOfficeConfig();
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
  const hasLegacyCreds = headOfficeWorker.hasCredentials();
  const hasCredentials = hasDpapiCreds || hasLegacyCreds;
  const isPaused = process.env.QMS_DISABLE_CLOUD_SYNC === '1';
  const isRevoked = Boolean(diagnostics.isRevoked);
  const isSuspended = Boolean(diagnostics.isSuspended);
  const isAuthError = Boolean(diagnostics.isAuthError);
  const isOnline = Boolean(diagnostics.isOnline);
  const isSyncing = Boolean(diagnostics.isSyncing);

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

  if (hasDpapiCreds) {
    if (isRevoked) {
      status = isSuspended ? 'suspended' : 'revoked';
      statusLabel = isSuspended ? 'Suspended' : 'Revoked';
      statusDescription = isSuspended
        ? 'This branch installation has been suspended by Head Office. Local operations continue normally.'
        : 'This branch installation credential has been revoked by Head Office. Rotate credentials or re-register with a new activation code.';
      syncHealth = 'revoked';
    } else if (isAuthError) {
      status = 'auth_error';
      statusLabel = 'Authentication Error';
      statusDescription = 'Head Office rejected the stored installation credential. Rotate the installation key to restore sync.';
      syncHealth = 'auth_error';
    } else if (isPaused || config.enabled === false) {
      status = 'paused';
      statusLabel = 'Paused';
      statusDescription = 'Automatic synchronization is paused. Local queue and feedback events are safely buffered in the local outbox.';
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
  } else if (config.pairingStatus === 'pending' || hasLegacyCreds) {
    // Preserve backward compatibility with legacy worker state when no DPAPI vault exists
    status = headOfficeWorker.computeStatus(config);
    statusLabel = status === 'pending_approval' ? 'Pending Approval' : status;
    syncHealth = status === 'connected' ? 'healthy' : 'not_configured';
  } else if (!config.enabled && !config.portalUrl && !config.serviceUrl) {
    status = 'disabled';
    statusLabel = 'Not Connected';
    statusDescription = 'Local-first standalone mode. Configure your Head Office Portal URL and register this branch when ready.';
    syncHealth = 'not_configured';
  }

  const portalUrl = config.portalUrl || vaultSummary.portalUrl || config.serviceUrl || '';
  const safeLastError = diagnostics.lastError
    ? redactSensitiveError(diagnostics.lastError)
    : (vaultSummary.vaultError || (config.lastError ? redactSensitiveError(config.lastError) : null));

  return {
    success: true,
    // Primary canonical status & configuration
    enabled: hasDpapiCreds ? !isPaused : Boolean(config.enabled),
    autoSyncEnabled: hasDpapiCreds ? !isPaused : Boolean(config.autoSyncEnabled !== false),
    syncIntervalSeconds: Number(config.syncIntervalSeconds || 5),
    portalUrl,
    serviceUrl: portalUrl,
    displayName: config.branchName || vaultSummary.branchName || config.displayName || 'QMS Branch',
    status,
    statusLabel,
    statusDescription,
    syncHealth,
    isRegistered: hasDpapiCreds,
    isOnline,
    isSyncing,
    isPaused,
    isRevoked,
    isSuspended,
    isAuthError,
    hasCredentials,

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
      appVersion: pkg.version || '2.0.0',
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
      consecutiveErrors: Number(diagnostics.consecutiveErrors || 0),
      backoffDelayMs: Number(diagnostics.backoffDelayMs || 0),
      nextRetryAttemptAt: diagnostics.nextRetryAttemptAt || null,
      lastError: safeLastError,
      lastErrorAt: diagnostics.lastErrorAt || null,
      syncState: isSyncing ? 'syncing' : (outboxStats.syncState || (isOnline ? 'idle' : 'offline')),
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
    if (urlChanged) {
      headOfficeWorker.invalidateInFlight('url_changed');
      headOfficeWorker.clearCredentials();
      if (branchVault.hasCredentials()) {
        try { headOfficeSyncPublisher.stop(); } catch (_) {}
        try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
        try { branchVault.clearCredentials(); } catch (_) {}
      }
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
    } else if (updates.enabled === false || updates.autoSyncEnabled === false) {
      headOfficeWorker.invalidateInFlight('disabled');
      if (branchVault.hasCredentials()) {
        persistAutoSyncFlag(false);
        try { headOfficeSyncPublisher.stop(); } catch (_) {}
        try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
      }
    } else if ((updates.enabled === true || updates.autoSyncEnabled === true) && branchVault.hasCredentials()) {
      persistAutoSyncFlag(true);
      const intervalMs = (updates.syncIntervalSeconds || current.syncIntervalSeconds || 5) * 1000;
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(intervalMs);
      headOfficeFeedbackSyncWorker.start();
    }

    await dal.upsertHeadOfficeConfig(updates);
    const state = await buildUnifiedHeadOfficeState();

    emitHeadOfficeSocketEvents(req, {
      isOnline: state.isOnline,
      isPaused: state.isPaused,
      status: state.status
    });

    res.json({
      success: true,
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

    const registration = await branchRegistrationService.registerWithActivationCode({
      portalUrl,
      activationCode: body.activationCode,
      installationCode: body.installationCode || config.installationCode,
      installationName: body.installationName || config.installationName || os.hostname(),
      displayName: body.displayName || config.displayName,
      localBranchUuid: config.branchUuid,
      appVersion: pkg.version || '2.0.0'
    });

    const enableAutoSync = body.autoSyncEnabled !== false;
    const syncIntervalSeconds = Number.isFinite(Number(body.syncIntervalSeconds))
      ? Math.min(300, Math.max(5, parseInt(body.syncIntervalSeconds, 10)))
      : Number(config.syncIntervalSeconds || 5);

    await dal.upsertHeadOfficeConfig({
      enabled: true,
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

    await syncLocalBranchUuid(registration.branchId);
    persistAutoSyncFlag(enableAutoSync);

    if (enableAutoSync) {
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(syncIntervalSeconds * 1000, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      if (registration.verified) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
      }
    } else {
      try { headOfficeSyncPublisher.stop(); } catch (_) {}
      try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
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

    const enableAutoSync = body.autoSyncEnabled !== false;
    const syncIntervalSeconds = Number.isFinite(Number(body.syncIntervalSeconds))
      ? Math.min(300, Math.max(5, parseInt(body.syncIntervalSeconds, 10)))
      : Number(config.syncIntervalSeconds || 5);

    await dal.upsertHeadOfficeConfig({
      enabled: true,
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

    await syncLocalBranchUuid(result.branchId);
    persistAutoSyncFlag(enableAutoSync);

    if (enableAutoSync) {
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(syncIntervalSeconds * 1000, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      if (result.verified) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
      }
    } else {
      try { headOfficeSyncPublisher.stop(); } catch (_) {}
      try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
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

    const wasPaused = process.env.QMS_DISABLE_CLOUD_SYNC === '1';
    if (wasPaused) {
      return res.status(400).json({
        success: false,
        code: 'QMS_SYNC_PAUSED',
        error: 'Automatic synchronization is currently paused. Resume automatic sync before running Sync Now.'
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

    persistAutoSyncFlag(enabled);
    await dal.upsertHeadOfficeConfig({
      enabled,
      autoSyncEnabled: enabled,
      syncIntervalSeconds: intervalSeconds
    });

    if (enabled) {
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(intervalSeconds * 1000, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      const online = await headOfficeSyncPublisher.checkConnectivity();
      if (online) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
      }
    } else {
      try { headOfficeSyncPublisher.stop(); } catch (_) {}
      try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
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
    const rotation = await branchRegistrationService.rotateInstallationCredentials({
      newApiKey: body.newApiKey || body.apiKey,
      activationCode: body.activationCode,
      portalUrl: body.portalUrl || config.portalUrl || config.serviceUrl,
      installationCode: body.installationCode || config.installationCode,
      installationName: body.installationName || config.installationName,
      displayName: body.displayName || config.displayName,
      localBranchUuid: config.branchUuid,
      appVersion: pkg.version || '2.0.0',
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

    const isPaused = process.env.QMS_DISABLE_CLOUD_SYNC === '1';
    if (!isPaused) {
      const intervalMs = Number(config.syncIntervalSeconds || 5) * 1000;
      headOfficeSyncPublisher.stop();
      headOfficeSyncPublisher.start(intervalMs, { skipInitialSync: true });
      headOfficeFeedbackSyncWorker.start();
      if (rotation.verified) {
        await headOfficeSyncPublisher.syncOnce().catch(() => {});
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
    const hasDpapi = branchVault.hasCredentials();
    let result;

    if (hasDpapi) {
      result = await branchRegistrationService.disconnectInstallation({
        attemptRemoteRevoke: req.body?.attemptRemoteRevoke !== false
      });
      // Also clear any legacy worker credentials if present
      headOfficeWorker.invalidateInFlight('disconnect');
      headOfficeWorker.clearCredentials();
      try { persistAutoSyncFlag(false); } catch (_) {}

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
    } else {
      result = await headOfficeWorker.disconnect();
      try { persistAutoSyncFlag(false); } catch (_) {}
    }

    await recordHeadOfficeAudit(
      req,
      'HEAD_OFFICE_DISCONNECTED',
      result.message || 'Disconnected branch from Head Office Portal and purged local credentials.',
      { remoteRevocationConfirmed: Boolean(result.remoteRevocationConfirmed) }
    );

    const state = await buildUnifiedHeadOfficeState();
    emitHeadOfficeSocketEvents(req, {
      isOnline: false,
      isPaused: true,
      status: state.status
    });

    res.json({
      ...result,
      config: state
    });
  } catch (err) {
    const httpStatus = Number.isInteger(err.httpStatus) ? err.httpStatus : 500;
    const safeMsg = redactSensitiveError(err.message);
    console.error('❌ Error during head office disconnect:', safeMsg);
    res.status(httpStatus).json({ success: false, code: err.code || 'QMS_DISCONNECT_FAILED', error: safeMsg });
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
      appVersion: pkg.version || '2.0.0'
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
