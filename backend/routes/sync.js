const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const cp = require('child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const headOfficeSyncPublisher = require('../services/headOfficeSyncPublisher');
const branchVault = require('../services/branchVault');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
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

  const outboxStats = diagnostics.outboxStats || {};
  const isProvisioned = headOfficeSyncPublisher.isConfigured();
  const isPaused = process.env.QMS_DISABLE_CLOUD_SYNC === '1';
  const isRevoked = headOfficeSyncPublisher.isRevoked;
  const isOnline = headOfficeSyncPublisher.isOnline;
  const isSyncing = headOfficeSyncPublisher.isSyncing;

  let cloudStatus = 'not_provisioned';
  let cloudStatusLabel = 'Not configured';
  let cloudStatusMessage = 'Head Office cloud synchronization is not configured';

  if (!isProvisioned) {
    cloudStatus = 'not_provisioned';
    cloudStatusLabel = 'Not configured';
    cloudStatusMessage = 'Head Office cloud synchronization is not configured — local offline mode';
  } else if (isRevoked) {
    cloudStatus = 'auth_error';
    cloudStatusLabel = 'Installation Revoked';
    cloudStatusMessage = redactSensitiveError(headOfficeSyncPublisher._lastError || '') || 'Installation token revoked by Head Office Administrator';
  } else if (isPaused) {
    cloudStatus = 'paused';
    cloudStatusLabel = 'Sync paused';
    cloudStatusMessage = 'Cloud synchronization paused for maintenance / diagnostics';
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
    ? 'not_configured'
    : isRevoked
      ? 'auth_error'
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
    isProvisioned,
    credentialsConfigured: isProvisioned,
    schemaReady: true,
    readyForSync: isProvisioned,
    isPaused,
    isOnline,
    isSyncing,
    isRevoked,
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
      isProvisioned: status.isProvisioned,
      isConfigured: status.isProvisioned,
      isPaused: status.isPaused,
      isOnline: status.isOnline,
      cloudStatus: status.cloudStatus,
      cloudStatusLabel: status.cloudStatusLabel,
      cloudStatusMessage: status.cloudStatusMessage,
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

  const isPaused = process.env.QMS_DISABLE_CLOUD_SYNC === '1';
  let isOnline = false;
  if (!isPaused) {
    headOfficeSyncPublisher.start();
    isOnline = await headOfficeSyncPublisher.checkConnectivity();
    if (isOnline) {
      headOfficeSyncPublisher.syncOnce().catch(() => {});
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

    try {
      validateHeadOfficeUrl(String(endpoint).trim());
    } catch (urlErr) {
      return res.status(400).json({
        success: false,
        code: urlErr.code || 'QMS_INVALID_URL',
        error: redactSensitiveError(urlErr.message)
      });
    }

    try {
      branchVault.saveCredentials({
        installationId: String(installationId).trim(),
        branchId: String(branchId).trim(),
        apiKey: String(apiKey).trim(),
        endpoint: String(endpoint).trim()
      });
    } catch (vaultErr) {
      const httpCode = vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
      return res.status(httpCode).json({
        success: false,
        code: vaultErr.code || 'QMS_VAULT_SAVE_FAILED',
        error: redactSensitiveError(vaultErr.message)
      });
    }

    if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
      headOfficeSyncPublisher.clearRevocationState();
    }

    const explicitDisable = enableSync === false || enableSync === 'false' || enableSync === 0;
    const mayEnable = !explicitDisable;
    persistCloudSyncFlag(mayEnable);

    let isOnline = false;
    if (mayEnable) {
      headOfficeSyncPublisher.start();
      isOnline = await headOfficeSyncPublisher.checkConnectivity();
      if (isOnline) {
        headOfficeSyncPublisher.syncOnce().catch(() => { });
      }
    } else {
      try { headOfficeSyncPublisher.stop(); } catch (_) { }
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
    persistCloudSyncFlag(false);
    try { headOfficeSyncPublisher.stop(); } catch (_) { }

    const io = req.app.get('io');
    if (io) {
      io.emit('network-status', { isOnline: false, status: 'offline' });
      io.emit('database-status', { status: 'Connected', mode: 'local_postgresql', cloudSync: 'paused' });
    }

    res.json({
      success: true,
      message: 'Cloud sync disconnected. Operating in standalone local-first mode.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/sync/trigger
 * Manually trigger outbox sync (Admin only, redirected to headOfficeSyncPublisher)
 */
router.post('/trigger', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (process.env.QMS_DISABLE_CLOUD_SYNC === '1') {
      const status = await getUnifiedSyncStatus();
      return res.status(400).json({
        success: false,
        error: 'Cloud synchronization is currently paused (Always On disabled). Enable Always On before triggering manual sync.',
        status
      });
    }
    if (!headOfficeSyncPublisher.isConfigured()) {
      const status = await getUnifiedSyncStatus();
      return res.status(400).json({
        success: false,
        error: 'Head Office installation credentials are not configured.',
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

    // Only update in-memory process.env once persistence succeeds
    process.env.QMS_DISABLE_CLOUD_SYNC = value;
    return value;
  } catch (writeErr) {
    // Keep runtime env consistent with persisted config (revert to previous value)
    process.env.QMS_DISABLE_CLOUD_SYNC = previous;
    console.error('Failed to persist cloud synchronization flag:', writeErr.message);
    const err = new Error('Failed to persist cloud synchronization configuration.');
    err.code = 'QMS_CONFIG_WRITE_FAILED';
    throw err;
  }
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

    persistCloudSyncFlag(enabled);

    if (enabled) {
      headOfficeSyncPublisher.start();
      const isOnline = await headOfficeSyncPublisher.checkConnectivity();
      if (isOnline) {
        headOfficeSyncPublisher.syncOnce().catch(() => { });
      }
    } else {
      try { headOfficeSyncPublisher.stop(); } catch (_) { }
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
