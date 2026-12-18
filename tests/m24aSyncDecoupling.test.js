'use strict';

/**
 * ============================================================================
 * QMS Universal — Automated Test Suite: M2.4-A Compatibility Shimming & Decoupling
 * ============================================================================
 * Milestone: M2.4-A (Phase 02 Architecture & Security Modernization)
 *
 * Verifies:
 * 1. Synchronization status API compatibility (GET /api/sync/status).
 * 2. Manual synchronization trigger (POST /api/sync/trigger).
 * 3. Always-on setting compatibility (POST /api/sync/always-on).
 * 4. Authentication and authorization enforcement (admin auth required).
 * 5. Publisher stopped/unavailable behavior.
 * 6. Publisher already processing a batch (already_syncing).
 * 7. Immediate synchronization request debounce (40ms coalescing).
 * 8. Offline branch operation without blocking (non-blocking requestCloudSync).
 * 9. Frontend compatibility with existing response structures (MaintenanceSettings & InitialSetup).
 * 10. No duplicate publisher initialization (singleton preservation).
 * 11. No direct legacy synchronizer invocation from rewired request utility.
 * 12. No credential or secret leakage in responses or logs.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const http = require('http');

// Setup isolated runtime directory for safe test execution without requiring elevated ProgramData permissions
const testRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-test-m24a-runtime-'));
const srcVault = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS-IBCC-Lahore', 'vault');
const destVault = path.join(testRuntimeDir, 'vault');
if (fs.existsSync(srcVault)) {
  fs.cpSync(srcVault, destVault, { recursive: true });
}
process.env.QMS_LAHORE_DEV = '1';
process.env.QMS_RUNTIME_ROOT = testRuntimeDir;

// Ensure modules can resolve from backend/node_modules
module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const dal = require('../backend/config/dal');
const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
const branchVault = require('../backend/services/branchVault');
const { requestCloudSync } = require('../backend/utils/requestCloudSync');
const syncRouter = require('../backend/routes/sync');
const jwtSecretService = require('../backend/services/jwtSecretService');

// Stub DAL methods for deterministic auth middleware verification
dal.isReady = () => true;
dal.getUserById = async (id, opts) => {
  const isStaff = String(id).includes('staff');
  return {
    id,
    username: isStaff ? 'test-staff' : 'test-admin',
    role: isStaff ? 'staff' : 'admin',
    isActive: true,
    token_version: 1,
    sessionExpiry: new Date(Date.now() + 8 * 3600 * 1000).toISOString()
  };
};
dal.updateUser = async () => {};

// PostgreSQL is authoritative (fail-closed) for head_office_config since Phase 1A.
// This suite runs without a local cluster, so use an in-memory registered + enabled row.
const { installInMemoryHeadOfficeDal } = require('./helpers/inMemoryHeadOfficeDal');
let sandboxAnchorCreated = false;
const headOfficeDal = installInMemoryHeadOfficeDal(dal, {
  enabled: true,
  auto_sync_enabled: true,
  pairing_status: 'registered',
  connection_mode: 'dpapi_gateway'
});

let passed = 0;
let failed = 0;

function runTest(testName, fn) {
  try {
    fn();
    console.log(`  PASS: ${testName}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${testName}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

async function runAsyncTest(testName, fn) {
  try {
    await fn();
    console.log(`  PASS: ${testName}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${testName}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

// Helper: generate test JWT token
function generateTestToken(role = 'admin') {
  const secret = jwtSecretService.getJwtSecret();
  const userId = role === 'admin' ? 'test-admin-id' : 'test-staff-id';
  return jwt.sign(
    { userId, username: role === 'admin' ? 'test-admin' : 'test-staff', role, tokenVersion: 1 },
    secret,
    { expiresIn: '1h' }
  );
}

// Helper: dispatch HTTP request to express app
function makeRequest(app, method, url, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const reqOptions = {
        hostname: '127.0.0.1',
        port,
        path: url,
        method: method.toUpperCase(),
        headers: {
          'Content-Type': 'application/json',
          ...headers
        }
      };

      const req = http.request(reqOptions, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          server.close();
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = { raw };
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
        });
      });

      req.on('error', (err) => {
        server.close();
        reject(err);
      });

      if (body) {
        req.write(typeof body === 'string' ? body : JSON.stringify(body));
      }
      req.end();
    });
  });
}

async function main() {
  console.log('====================================================================');
  console.log('🧪 Starting M2.4-A Compatibility Shimming & Decoupling Test Suite');
  console.log('====================================================================\n');

  // Build test Express application with syncRouter mounted
  const app = express();
  app.use(express.json());
  app.use('/api/sync', syncRouter);

  const adminToken = generateTestToken('admin');
  const staffToken = generateTestToken('staff');

  // --------------------------------------------------------------------------
  // Group 1: Synchronization Status API Compatibility (GET /api/sync/status)
  // --------------------------------------------------------------------------
  console.log('--- Group 1: Status API Compatibility ---');

  await runAsyncTest('GET /api/sync/status returns 200 with complete telemetry schema', async () => {
    const res = await makeRequest(app, 'GET', '/api/sync/status', { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(res.body.publisher, 'headOfficeSyncPublisher');

    // Required fields for MaintenanceSettings.js and InitialSetup.js
    const requiredFields = [
      'isOnline',
      'isSyncing',
      'isProvisioned',
      'credentialsConfigured',
      'schemaReady',
      'readyForSync',
      'isPaused',
      'cloudStatus',
      'cloudStatusLabel',
      'cloudStatusMessage',
      'syncHealth',
      'pendingCount',
      'deliveredCount',
      'totalCount',
      'blockedCount',
      'syncState',
      'authority'
    ];

    for (const field of requiredFields) {
      assert.notStrictEqual(res.body[field], undefined, `Field '${field}' must be present in response`);
    }

    assert.strictEqual(typeof res.body.isOnline, 'boolean');
    assert.strictEqual(typeof res.body.isSyncing, 'boolean');
    assert.strictEqual(typeof res.body.isProvisioned, 'boolean');
    assert.strictEqual(typeof res.body.pendingCount, 'number');
  });

  await runAsyncTest('GET /api/sync/connectivity returns boolean isOnline without throwing', async () => {
    const res = await makeRequest(app, 'GET', '/api/sync/connectivity', { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(typeof res.body.isOnline, 'boolean');
  });

  await runAsyncTest('GET /api/sync/status reflects stopped publisher state honestly', async () => {
    const pub = headOfficeSyncPublisher;
    pub.stop();
    const res = await makeRequest(app, 'GET', '/api/sync/status', { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.isSyncing, false);
  });

  await runAsyncTest('GET /api/sync/status reflects active syncing state', async () => {
    const pub = headOfficeSyncPublisher;
    const origSyncing = pub._isSyncing;
    // Status only reports isSyncing for a provisioned branch whose publishing policy is enabled.
    const origIsConfigured = pub.isConfigured;
    pub.isConfigured = () => true;
    pub._isSyncing = true;
    try {
      const res = await makeRequest(app, 'GET', '/api/sync/status', { Authorization: `Bearer ${adminToken}` });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.isSyncing, true);
      assert.strictEqual(res.body.syncState, 'syncing');
    } finally {
      pub._isSyncing = origSyncing;
      pub.isConfigured = origIsConfigured;
    }
  });

  // --------------------------------------------------------------------------
  // Group 2: Manual Trigger API Compatibility (POST /api/sync/trigger)
  // --------------------------------------------------------------------------
  console.log('\n--- Group 2: Manual Trigger API Compatibility ---');

  await runAsyncTest('POST /api/sync/trigger rejects unauthenticated requests with 401', async () => {
    const res = await makeRequest(app, 'POST', '/api/sync/trigger', {}, {});
    assert.strictEqual(res.statusCode, 401);
  });

  await runAsyncTest('POST /api/sync/trigger rejects non-admin users with 403', async () => {
    const res = await makeRequest(
      app,
      'POST',
      '/api/sync/trigger',
      { Authorization: `Bearer ${staffToken}` },
      {}
    );
    assert.strictEqual(res.statusCode, 403);
  });

  await runAsyncTest('POST /api/sync/trigger returns 400 with honest error when paused', async () => {
    const origPaused = process.env.QMS_DISABLE_CLOUD_SYNC;
    // The route checks credentials before the pause policy, so a provisioned branch is
    // required to reach (and prove) the honest "paused" response.
    const origIsConfigured = headOfficeSyncPublisher.isConfigured;
    headOfficeSyncPublisher.isConfigured = () => true;
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';
    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/trigger',
        { Authorization: `Bearer ${adminToken}` },
        {}
      );
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.body.success, false);
      assert.match(res.body.error, /paused/i);
      assert.notStrictEqual(res.body.status, undefined);
    } finally {
      process.env.QMS_DISABLE_CLOUD_SYNC = origPaused;
      headOfficeSyncPublisher.isConfigured = origIsConfigured;
    }
  });

  await runAsyncTest('POST /api/sync/trigger returns 400 when credentials are not configured', async () => {
    const pub = headOfficeSyncPublisher;
    const origIsConfigured = pub.isConfigured;
    pub.isConfigured = () => false;
    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/trigger',
        { Authorization: `Bearer ${adminToken}` },
        {}
      );
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.body.success, false);
      assert.match(res.body.error, /credentials are not configured/i);
    } finally {
      pub.isConfigured = origIsConfigured;
    }
  });

  await runAsyncTest('POST /api/sync/trigger returns 200 and triggers sync when idle and online', async () => {
    const pub = headOfficeSyncPublisher;
    const origIsConfigured = pub.isConfigured;
    const origSyncOnce = pub.syncOnce;
    let syncRan = false;

    pub.isConfigured = () => true;
    pub.syncOnce = async () => {
      syncRan = true;
      return { status: 'success', sentCount: 3 };
    };

    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/trigger',
        { Authorization: `Bearer ${adminToken}` },
        {}
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(syncRan, true);
      assert.strictEqual(res.body.result.status, 'success');
      assert.strictEqual(res.body.result.sentCount, 3);
      assert.notStrictEqual(res.body.status, undefined);
    } finally {
      pub.isConfigured = origIsConfigured;
      pub.syncOnce = origSyncOnce;
    }
  });

  await runAsyncTest('POST /api/sync/trigger handles already_syncing state gracefully', async () => {
    const pub = headOfficeSyncPublisher;
    const origIsConfigured = pub.isConfigured;
    const origSyncOnce = pub.syncOnce;

    pub.isConfigured = () => true;
    pub.syncOnce = async () => {
      return { status: 'already_syncing' };
    };

    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/trigger',
        { Authorization: `Bearer ${adminToken}` },
        {}
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.result.status, 'already_syncing');
      assert.notStrictEqual(res.body.status, undefined);
    } finally {
      pub.isConfigured = origIsConfigured;
      pub.syncOnce = origSyncOnce;
    }
  });

  // --------------------------------------------------------------------------
  // Group 3: Always-On Setting Compatibility (POST /api/sync/always-on)
  // --------------------------------------------------------------------------
  console.log('\n--- Group 3: Always-On Setting Compatibility ---');

  await runAsyncTest('POST /api/sync/always-on rejects unauthenticated requests with 401', async () => {
    const res = await makeRequest(app, 'POST', '/api/sync/always-on', {}, { enabled: false });
    assert.strictEqual(res.statusCode, 401);
  });

  await runAsyncTest('POST /api/sync/always-on rejects non-admin users with 403', async () => {
    const res = await makeRequest(
      app,
      'POST',
      '/api/sync/always-on',
      { Authorization: `Bearer ${staffToken}` },
      { enabled: false }
    );
    assert.strictEqual(res.statusCode, 403);
  });

  await runAsyncTest('POST /api/sync/always-on allows pausing and updates QMS_DISABLE_CLOUD_SYNC', async () => {
    const res = await makeRequest(
      app,
      'POST',
      '/api/sync/always-on',
      { Authorization: `Bearer ${adminToken}` },
      { enabled: false }
    );
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(res.body.alwaysOn, false);
    assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '1');
    assert.strictEqual(res.body.status.isPaused, true);
  });

  await runAsyncTest('POST /api/sync/always-on refuses enabling when credentials are not configured', async () => {
    const origIsConfigured = headOfficeSyncPublisher.isConfigured;
    headOfficeSyncPublisher.isConfigured = () => false;
    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/always-on',
        { Authorization: `Bearer ${adminToken}` },
        { enabled: true }
      );
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.body.success, false);
      assert.match(res.body.error, /credentials are not configured/i);
    } finally {
      headOfficeSyncPublisher.isConfigured = origIsConfigured;
    }
  });

  await runAsyncTest('POST /api/sync/always-on allows enabling and clears QMS_DISABLE_CLOUD_SYNC', async () => {
    // Unregistered branches can never enable sync, so enabling requires provisioned credentials.
    // Enroll throwaway credentials into this suite's sandbox vault exactly as a real branch does
    // (saveCredentials also records the universal_initialized migration anchor). A stubbed
    // isConfigured() alone leaves the vault unanchored, which correctly fails closed.
    branchVault.saveCredentials({
      installationId: '11111111-1111-4111-8111-111111111111',
      branchId: '22222222-2222-4222-8222-222222222222',
      apiKey: 'inst_live_' + 'a'.repeat(32),
      endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
    });
    sandboxAnchorCreated = true;
    const pub = headOfficeSyncPublisher;
    const origIsConfigured = pub.isConfigured;
    const origCheck = pub.checkConnectivity;
    const origSyncOnce = pub.syncOnce;
    pub.isConfigured = () => true;
    pub.checkConnectivity = async () => false;
    pub.syncOnce = async () => ({ status: 'offline' });
    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/always-on',
        { Authorization: `Bearer ${adminToken}` },
        { enabled: true }
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.alwaysOn, true);
      assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '0');
      assert.strictEqual(res.body.status.isPaused, false, `Expected unpaused, got pauseReason=${res.body.status.pauseReason}`);
    } finally {
      pub.stop();
      pub.isConfigured = origIsConfigured;
      pub.checkConnectivity = origCheck;
      pub.syncOnce = origSyncOnce;
    }
  });

  // --------------------------------------------------------------------------
  // Group 4: Authentication & Masked Config (GET /api/sync/config)
  // --------------------------------------------------------------------------
  console.log('\n--- Group 4: Config & Secret Non-Disclosure ---');

  await runAsyncTest('GET /api/sync/config rejects unauthenticated requests with 401', async () => {
    const res = await makeRequest(app, 'GET', '/api/sync/config');
    assert.strictEqual(res.statusCode, 401);
  });

  await runAsyncTest('GET /api/sync/config rejects non-admin users with 403', async () => {
    const res = await makeRequest(
      app,
      'GET',
      '/api/sync/config',
      { Authorization: `Bearer ${staffToken}` }
    );
    assert.strictEqual(res.statusCode, 403);
  });

  await runAsyncTest('GET /api/sync/config never leaks plaintext secrets or API keys', async () => {
    const res = await makeRequest(
      app,
      'GET',
      '/api/sync/config',
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);

    const jsonStr = JSON.stringify(res.body);
    assert.strictEqual(jsonStr.includes('inst_live_'), false, 'Response must never leak raw installation key');
    assert.strictEqual(jsonStr.includes('jwtSecret'), false, 'Response must never leak JWT secret');
    assert.strictEqual(jsonStr.includes('serviceRoleKey'), false, 'Response must never leak service role key');
  });

  // --------------------------------------------------------------------------
  // Group 5: Publisher Lifecycle & Singleton Integrity
  // --------------------------------------------------------------------------
  console.log('\n--- Group 5: Publisher Lifecycle & Singleton Integrity ---');

  runTest('HeadOfficeSyncPublisher exports a singleton instance', () => {
    const instance1 = require('../backend/services/headOfficeSyncPublisher');
    const instance2 = require('../backend/services/headOfficeSyncPublisher');
    assert.strictEqual(instance1, instance2, 'Requiring headOfficeSyncPublisher must return the same singleton');
  });

  runTest('Starting an already running publisher does not duplicate timers', () => {
    const pub = headOfficeSyncPublisher;
    pub.start();
    const timer1 = pub._syncTimer;
    const probe1 = pub._probeTimer;
    pub.start();
    assert.strictEqual(pub._syncTimer, timer1, 'Sync timer must not be re-instantiated if already running');
    assert.strictEqual(pub._probeTimer, probe1, 'Probe timer must not be re-instantiated if already running');
    pub.stop();
  });

  // --------------------------------------------------------------------------
  // Group 6: Concurrency & already_syncing Safety
  // --------------------------------------------------------------------------
  console.log('\n--- Group 6: Concurrency & In-Flight Protection ---');

  await runAsyncTest('syncOnce returns already_syncing when a batch is in flight', async () => {
    const pub = headOfficeSyncPublisher;
    const origSyncing = pub._isSyncing;
    pub._isSyncing = true;
    try {
      const res = await pub.syncOnce();
      assert.strictEqual(res.status, 'already_syncing');
    } finally {
      pub._isSyncing = origSyncing;
    }
  });

  // --------------------------------------------------------------------------
  // Group 7: Immediate Sync Debounce (requestImmediateSync)
  // --------------------------------------------------------------------------
  console.log('\n--- Group 7: Immediate Sync Debounce ---');

  await runAsyncTest('requestImmediateSync debounces rapid burst calls within 40ms window', async () => {
    const pub = headOfficeSyncPublisher;
    let syncCallCount = 0;
    const origSyncOnce = pub.syncOnce;

    // Spy on syncOnce
    pub.syncOnce = async () => {
      syncCallCount++;
      return { status: 'mock_success' };
    };

    try {
      // Mock configured and online state
      const origIsConfigured = pub.isConfigured;
      const origOnline = pub._isOnline;
      pub.isConfigured = () => true;
      pub._isOnline = true;
      pub._isRevoked = false;
      // A deliberately stopped publisher must ignore immediate triggers (pause relies on it), so run
      // this against a started publisher instead of depending on state leaked by earlier tests.
      pub.start(60000, { skipInitialSync: true });

      // Fire 5 immediate sync triggers rapidly
      pub.requestImmediateSync('burst_1');
      pub.requestImmediateSync('burst_2');
      pub.requestImmediateSync('burst_3');
      pub.requestImmediateSync('burst_4');
      pub.requestImmediateSync('burst_5');

      // Assert that timer is scheduled, but syncOnce hasn't run yet synchronously
      assert.notStrictEqual(pub._immediateTimer, null, 'Immediate timer should be active during 40ms window');
      assert.strictEqual(syncCallCount, 0, 'syncOnce must not run synchronously');

      // Wait 70ms for debounce window to elapse and execute
      await new Promise((r) => setTimeout(r, 70));

      assert.strictEqual(syncCallCount, 1, `Burst of 5 triggers must coalesce into exactly 1 syncOnce execution (blocked=${pub._getExecutionBlockReason()}, stopping=${pub._isStopping}, syncing=${pub._isSyncing}, online=${pub._isOnline}, lastError=${pub._lastError})`);
      assert.strictEqual(pub._immediateTimer, null, 'Timer must be cleared after execution');

      pub.isConfigured = origIsConfigured;
      pub._isOnline = origOnline;
    } finally {
      pub.syncOnce = origSyncOnce;
      pub.stop();
    }
  });

  // --------------------------------------------------------------------------
  // Group 8: Decoupled requestCloudSync Utility
  // --------------------------------------------------------------------------
  console.log('\n--- Group 8: Rewired requestCloudSync Utility ---');

  runTest('requestCloudSync delegates exclusively to headOfficeSyncPublisher and never syncService', () => {
    let publisherCalled = false;

    const pub = headOfficeSyncPublisher;
    const origReqImmediate = pub.requestImmediateSync;

    pub.requestImmediateSync = (reason) => {
      publisherCalled = true;
    };

    try {
      const origPaused = process.env.QMS_DISABLE_CLOUD_SYNC;
      delete process.env.QMS_DISABLE_CLOUD_SYNC;

      const result = requestCloudSync('ticket_created_test');

      assert.strictEqual(publisherCalled, true, 'headOfficeSyncPublisher.requestImmediateSync must be invoked');
      assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/services/syncService.js')), false, 'syncService must be absent');
      assert.strictEqual(result, true, 'requestCloudSync must return true on successful delegation');

      process.env.QMS_DISABLE_CLOUD_SYNC = origPaused;
    } finally {
      pub.requestImmediateSync = origReqImmediate;
    }
  });

  runTest('requestCloudSync never throws and returns false when paused', () => {
    const origPaused = process.env.QMS_DISABLE_CLOUD_SYNC;
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';
    try {
      assert.doesNotThrow(() => {
        const res = requestCloudSync('local_commit');
        assert.strictEqual(res, false);
      });
    } finally {
      process.env.QMS_DISABLE_CLOUD_SYNC = origPaused;
    }
  });

  runTest('requestCloudSync handles offline and error states safely without throwing or blocking callers', () => {
    const pub = headOfficeSyncPublisher;
    const origReqImmediate = pub.requestImmediateSync;

    pub.requestImmediateSync = () => {
      throw new Error('Simulated network offline crash');
    };

    try {
      const origPaused = process.env.QMS_DISABLE_CLOUD_SYNC;
      delete process.env.QMS_DISABLE_CLOUD_SYNC;

      // Caller should not be blocked or crash
      assert.doesNotThrow(() => {
        const res = requestCloudSync('offline_test');
        assert.strictEqual(res, false, 'Should return false safely on exception');
      });

      process.env.QMS_DISABLE_CLOUD_SYNC = origPaused;
    } finally {
      pub.requestImmediateSync = origReqImmediate;
    }
  });

  // --------------------------------------------------------------------------
  // Group 9: Frontend Schema Parity Verification
  // --------------------------------------------------------------------------
  console.log('\n--- Group 9: Frontend Schema Parity Verification ---');

  await runAsyncTest('Status response matches MaintenanceSettings.js getCloudStatusDetails consumption', async () => {
    const res = await makeRequest(app, 'GET', '/api/sync/status', { Authorization: `Bearer ${adminToken}` });
    const data = res.body;

    // MaintenanceSettings.js lines 320-396 derive badge state:
    // const state = syncStatus.cloudStatus || (syncStatus.isOnline ? 'connected' : 'internet_unavailable');
    const state = data.cloudStatus || (data.isOnline ? 'connected' : 'internet_unavailable');
    assert.strictEqual(typeof state, 'string');

    // MaintenanceSettings.js displays outbox counts:
    // {syncStatus ? `${syncStatus.pendingCount} queued (not synced until cloud confirms)` : '0 queued records'}
    // {syncStatus ? `${syncStatus.failedCount || 0} failed, ${syncStatus.blockedCount || 0} blocked` : ''}
    assert.strictEqual(typeof data.pendingCount, 'number');
    assert.strictEqual(typeof data.failedCount, 'number');
    assert.strictEqual(typeof data.blockedCount, 'number');

    // MaintenanceSettings.js Always-On toggle state:
    // const currentlyOn = syncStatus && syncStatus.isPaused === false;
    assert.strictEqual(typeof data.isPaused, 'boolean');
  });

  await runAsyncTest('Status response matches InitialSetup.js applyCloudStatusFromApi consumption', async () => {
    const res = await makeRequest(app, 'GET', '/api/sync/status', { Authorization: `Bearer ${adminToken}` });
    const data = res.body;

    // InitialSetup.js lines 632-636 & 751-762:
    assert.strictEqual(typeof data.isProvisioned, 'boolean');
    assert.strictEqual(typeof data.cloudStatus, 'string');
    assert.strictEqual(typeof data.cloudStatusLabel, 'string');
    assert.strictEqual(typeof data.cloudStatusMessage, 'string');
  });

  // --------------------------------------------------------------------------
  // Group 10: M2.4-C Phase 02C Legacy Synchronization Decommissioning Invariants
  // --------------------------------------------------------------------------
  console.log('\n--- Group 10: M2.4-C Phase 02C Legacy Synchronization Decommissioning Invariants ---');

  runTest('Legacy synchronizer modules are physically removed from production tree', () => {
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/services/syncService.js')), false, 'syncService.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/config/supabase.js')), false, 'supabase.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/config/mockSupabaseClient.js')), false, 'mockSupabaseClient.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/utils/lahoreCloudGuard.js')), false, 'lahoreCloudGuard.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/config/supabaseDAL.js')), false, 'original supabaseDAL.js must be absent');
  });

  await runAsyncTest('Archived legacy components exist in tools/archive/ with intact contents', async () => {
    const archiveDAL = path.join(__dirname, '../tools/archive/backend/config/supabaseDAL.js');
    assert.strictEqual(fs.existsSync(archiveDAL), true, 'Archived supabaseDAL must exist');
    assert.ok(fs.statSync(archiveDAL).size > 100000, 'Archived supabaseDAL must retain full size');
  });

  runTest('Legacy sync modules cannot be resolved via require', () => {
    assert.throws(() => {
      require('../backend/services/syncService');
    }, (err) => err.code === 'MODULE_NOT_FOUND');

    assert.throws(() => {
      require('../backend/config/supabase');
    }, (err) => err.code === 'MODULE_NOT_FOUND');
  });

  await runAsyncTest('Canonical publisher exclusively drains sync_outbox', async () => {
    const pubSrc = fs.readFileSync(path.join(__dirname, '../backend/services/headOfficeSyncPublisher.js'), 'utf8');
    assert.ok(pubSrc.includes('sync_outbox'), 'headOfficeSyncPublisher must query sync_outbox');
    assert.ok(pubSrc.includes('branch-sync-ingest'), 'headOfficeSyncPublisher must push to branch-sync-ingest');
  });

  runTest('M2.4-C Phase 02C-B: backend/routes/sync.js has zero references to developer scripts', () => {
    const fs = require('fs');
    const syncSrc = fs.readFileSync(path.join(__dirname, '../backend/routes/sync.js'), 'utf8');
    assert.strictEqual(/lahore-supabase-env/i.test(syncSrc), false, 'Must not reference lahore-supabase-env');
    assert.strictEqual(/peshawar-supabase-env/i.test(syncSrc), false, 'Must not reference peshawar-supabase-env');
  });

  runTest('M2.4-C Phase 02C-B: backend/routes/system.js has zero references to lahoreCloudGuard', () => {
    const fs = require('fs');
    const sysSrc = fs.readFileSync(path.join(__dirname, '../backend/routes/system.js'), 'utf8');
    assert.strictEqual(/lahoreCloudGuard/i.test(sysSrc), false, 'Must not reference lahoreCloudGuard');
  });

  // Mode C (/api/system/update-credentials) was retired: it now returns 410 QMS_MODE_C_RETIRED for every
  // payload. Destination validation moved to POST /api/sync/configure (see m24dStageA1Security G5.7).
  await runAsyncTest('M2.4-C Phase 02C-B: POST /api/system/update-credentials is retired (410) even for a Peshawar project URL', async () => {
    const express = require('express');
    const systemRouter = require('../backend/routes/system');
    const sysApp = express();
    sysApp.use(express.json());
    sysApp.use('/api/system', systemRouter);

    const res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://gyfhbulsjpzbretqykjy.supabase.co',
      supabaseServiceRoleKey: 'test-key-123',
      supabaseAnonKey: 'test-anon-123'
    });

    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');
  });

  // --------------------------------------------------------------------------
  // Group 11: M2.4-C Phase 02C-B-R2 Security & Configuration Reliability Remediation
  // --------------------------------------------------------------------------
  console.log('\n--- Group 11: M2.4-C Phase 02C-B-R2 Security & Reliability Remediation ---');

  runTest('M2.4-C Phase 02C-B-R2: atomicWriteEnvKeys preserves comments, handles missing files, cleans up temp files', () => {
    const os = require('os');
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-atomic-test-'));
    const testEnv = path.join(testDir, '.env');

    try {
      // 1. Initial write to missing file
      syncRouter.atomicWriteEnvKeys(testEnv, {
        PORT: '5000',
        QMS_DISABLE_CLOUD_SYNC: '0'
      });
      let content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('PORT=5000'));
      assert.ok(content.includes('QMS_DISABLE_CLOUD_SYNC=0'));

      // 2. Add comments and update atomically
      fs.writeFileSync(testEnv, `# Production comments\nPORT=5000\n# Flag\nQMS_DISABLE_CLOUD_SYNC=0\nKEEP_ME=1\n`, 'utf8');
      syncRouter.atomicWriteEnvKeys(testEnv, {
        QMS_DISABLE_CLOUD_SYNC: '1'
      });
      content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('# Production comments'), 'Comments must be preserved');
      assert.ok(content.includes('PORT=5000'), 'Unrelated keys preserved');
      assert.ok(content.includes('KEEP_ME=1'), 'Subsequent keys preserved');
      assert.ok(content.includes('QMS_DISABLE_CLOUD_SYNC=1'), 'Target key updated');

      // 3. Verify no temporary files remain in directory
      const remainingFiles = fs.readdirSync(testDir);
      assert.strictEqual(remainingFiles.filter(f => f.includes('.tmp.')).length, 0, 'Temp files must be cleaned up');

      // 4. Invalid destination path throws
      assert.throws(() => {
        syncRouter.atomicWriteEnvKeys('', { K: 'V' });
      }, /Destination environment path is not defined/);
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R2: POST /api/sync/always-on fails safely without false success on write error', async () => {
    const errorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-unwriteable-'));
    fs.mkdirSync(path.join(errorDir, '.env'));
    const origRuntime = process.env.QMS_RUNTIME_ROOT;
    const origFlag = process.env.QMS_DISABLE_CLOUD_SYNC;
    process.env.QMS_RUNTIME_ROOT = errorDir;

    try {
      const res = await makeRequest(app, 'POST', '/api/sync/always-on', {
        Authorization: `Bearer ${adminToken}`
      }, {
        enabled: false
      });

      // Must not report success if file persistence failed
      assert.strictEqual(res.statusCode, 500);
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(res.body.code, 'QMS_CONFIG_WRITE_FAILED');
      assert.ok(!res.body.error.includes(errorDir), 'Must not leak file paths in error message');
      assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, origFlag, 'Flag must revert to previous value on write failure');
    } finally {
      process.env.QMS_RUNTIME_ROOT = origRuntime;
      process.env.QMS_DISABLE_CLOUD_SYNC = origFlag;
      try { fs.rmSync(errorDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R2: POST /api/system/update-credentials is retired (410) for userinfo, port and path payloads', async () => {
    const express = require('express');
    const systemRouter = require('../backend/routes/system');
    const sysApp = express();
    sysApp.use(express.json());
    sysApp.use('/api/system', systemRouter);

    // 1. Userinfo rejection
    let res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://user:pass@lahore-branch.supabase.co',
      supabaseServiceRoleKey: 'test-key-123'
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');

    // 2. Unexpected port on cloud HTTPS
    res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://lahore-branch.supabase.co:8443',
      supabaseServiceRoleKey: 'test-key-123'
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');

    // 3. Path segment rejection
    res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://lahore-branch.supabase.co/rest/v1',
      supabaseServiceRoleKey: 'test-key-123'
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R2: POST /api/system/update-credentials is retired (410) for hostile host payloads', async () => {
    const express = require('express');
    const systemRouter = require('../backend/routes/system');
    const sysApp = express();
    sysApp.use(express.json());
    sysApp.use('/api/system', systemRouter);

    // 1. Unexpected cloud host
    let res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://evil.com',
      supabaseServiceRoleKey: 'test-key-123'
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');

    // 2. Hostname suffix spoofing
    res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://lahore-branch.supabase.co.evil.com',
      supabaseServiceRoleKey: 'test-key-123'
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');

    // 3. HTTP on non-loopback
    res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'http://lahore-branch.supabase.co',
      supabaseServiceRoleKey: 'test-key-123'
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R2: POST /api/system/update-credentials is retired (410) for every JWT payload, including a well-formed one', async () => {
    const express = require('express');
    const systemRouter = require('../backend/routes/system');
    const sysApp = express();
    sysApp.use(express.json());
    sysApp.use('/api/system', systemRouter);

    const makeJwtWithRef = (ref) => {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ ref, role: 'service_role' })).toString('base64url');
      return `${header}.${payload}.mock-signature`;
    };

    // 1. Peshawar project in JWT claim (even with clean URL)
    let res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://lahore-clean.supabase.co',
      supabaseServiceRoleKey: makeJwtWithRef('gyfhbulsjpzbretqykjy')
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');

    // 2. Project reference mismatch between URL and service role JWT
    res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://lahore-project-a.supabase.co',
      supabaseServiceRoleKey: makeJwtWithRef('lahore-project-b')
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');

    // 3. Project reference mismatch between service role and anon key JWTs
    res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'http://localhost:54321',
      supabaseServiceRoleKey: makeJwtWithRef('lahore-project-a'),
      supabaseAnonKey: makeJwtWithRef('lahore-project-b')
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');

    // 4. Even a well-formed configuration is refused: Mode C credentials are never saved
    res = await makeRequest(sysApp, 'POST', '/api/system/update-credentials', {
      Authorization: `Bearer ${adminToken}`
    }, {
      supabaseUrl: 'https://lahore-project-alpha.supabase.co',
      supabaseServiceRoleKey: makeJwtWithRef('lahore-project-alpha'),
      supabaseAnonKey: makeJwtWithRef('lahore-project-alpha')
    });
    assert.strictEqual(res.statusCode, 410);
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.credentialsSaved, undefined);
    assert.strictEqual(Object.keys(process.env).some((k) => /^SUPABASE_/i.test(k)), false, 'Retired route must not set SUPABASE_* env');
  });

  // --------------------------------------------------------------------------
  // Group 12: M2.4-C Phase 02C-B-R3 Windows Atomic Replacement & Concurrency
  // --------------------------------------------------------------------------
  console.log('\n--- Group 12: M2.4-C Phase 02C-B-R3 Windows Atomic Replacement & Concurrency ---');

  runTest('M2.4-C Phase 02C-B-R3: atomicWriteEnvKeys preserves comments, unrelated keys, and multiline values', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-preserve-'));
    const testEnv = path.join(testDir, '.env');

    try {
      fs.writeFileSync(
        testEnv,
        `# Header Configuration\nPORT=5000\nTLS_CERT="-----BEGIN CERTIFICATE-----\nMIIBkTCB...\n-----END CERTIFICATE-----"\nQMS_DISABLE_CLOUD_SYNC=0\nKEEP_ME=1\n`,
        'utf8'
      );

      syncRouter.atomicWriteEnvKeys(testEnv, {
        QMS_DISABLE_CLOUD_SYNC: '1',
        TLS_CERT: '"UPDATED_CERT"'
      });

      const content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('# Header Configuration'), 'Comments must be preserved');
      assert.ok(content.includes('PORT=5000'), 'Unrelated keys preserved');
      assert.ok(content.includes('KEEP_ME=1'), 'Subsequent keys preserved');
      assert.ok(content.includes('QMS_DISABLE_CLOUD_SYNC=1'), 'Target key updated');
      assert.ok(content.includes('TLS_CERT="UPDATED_CERT"'), 'Multiline key updated cleanly');
      assert.strictEqual(content.includes('MIIBkTCB...'), false, 'Old multiline body removed cleanly without orphan lines');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3: Windows atomic replacement under simulated rename failure and open handle', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-replace-'));
    const testEnv = path.join(testDir, '.env');

    try {
      fs.writeFileSync(testEnv, 'CONFIG_A=1\n', 'utf8');

      // 1. Simulate rename failure to force Win32 ReplaceFileW invocation
      process.env.QMS_SIMULATE_RENAME_FAILURE = '1';
      syncRouter.atomicWriteEnvKeys(testEnv, { CONFIG_A: '2' });
      delete process.env.QMS_SIMULATE_RENAME_FAILURE;

      let content = fs.readFileSync(testEnv, 'utf8');
      assert.strictEqual(content.trim(), 'CONFIG_A=2', 'ReplaceFileW must successfully replace target');

      // 2. Open read handle on destination file and verify replacement under handle lock
      const fd = fs.openSync(testEnv, 'r');
      try {
        syncRouter.atomicWriteEnvKeys(testEnv, { CONFIG_A: '3' });
        content = fs.readFileSync(testEnv, 'utf8');
        assert.strictEqual(content.trim(), 'CONFIG_A=3', 'Replacement must succeed under open read handle on Windows');
      } finally {
        fs.closeSync(fd);
      }

      // 3. Replacement failure preserves original destination file
      const beforeFailure = fs.readFileSync(testEnv, 'utf8');
      assert.throws(() => {
        syncRouter.atomicWriteEnvKeys('', { K: 'V' });
      }, /Destination environment path is not defined/);
      const afterFailure = fs.readFileSync(testEnv, 'utf8');
      assert.strictEqual(beforeFailure, afterFailure, 'Original destination file must remain intact on failure');
    } finally {
      delete process.env.QMS_SIMULATE_RENAME_FAILURE;
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3: Deterministic recovery of missing or truncated 0-byte configuration from backup', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-recover-'));
    const testEnv = path.join(testDir, '.env');
    const backupFile = path.join(testDir, '.env.bak.crash.simulation');

    try {
      fs.writeFileSync(backupFile, 'RECOVERED_SECRET=alpha123\nPORT=5000\n', 'utf8');
      fs.writeFileSync(testEnv, ''); // simulate 0-byte truncated file from previous crash

      syncRouter.atomicWriteEnvKeys(testEnv, { QMS_DISABLE_CLOUD_SYNC: '0' });

      const content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('RECOVERED_SECRET=alpha123'), 'Must recover previous valid state from backup');
      assert.ok(content.includes('PORT=5000'), 'Must recover other keys from backup');
      assert.ok(content.includes('QMS_DISABLE_CLOUD_SYNC=0'), 'Must apply requested updates on top of recovered config');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3: Cross-process concurrency protection via filesystem lockfile and cleanup', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-concurrency-'));
    const testEnv = path.join(testDir, '.env');
    const lockPath = path.join(testDir, '.env.lock');

    try {
      fs.writeFileSync(testEnv, 'COUNT=0\n', 'utf8');

      // 1. Holding the lock causes concurrent acquisition to timeout
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          processStartIdentity: Date.now() - Math.floor(process.uptime() * 1000),
          ownerToken: 'holding-token-123',
          createdAt: Date.now(),
          hostname: os.hostname()
        }),
        'utf8'
      );
      fs.closeSync(fd);

      assert.throws(() => {
        syncRouter.acquireLock(lockPath, 150, 20);
      }, /Timeout acquiring configuration lock/);

      // 2. Breaking stale lock from a dead process (e.g. PID 999999) allows immediate acquisition
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 999999, // dead PID
          processStartIdentity: Date.now() - 100000,
          ownerToken: 'dead-process-token',
          createdAt: Date.now() - 10000,
          hostname: os.hostname()
        }),
        'utf8'
      );

      const unlock = syncRouter.acquireLock(lockPath, 200, 20);
      assert.strictEqual(typeof unlock, 'function');
      unlock();

      // 3. Normal atomic update runs and cleans up all temporary artifacts
      syncRouter.atomicWriteEnvKeys(testEnv, { COUNT: '1' });
      const content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('COUNT=1'));

      const remainingFiles = fs.readdirSync(testDir);
      assert.strictEqual(
        remainingFiles.some(f => f.includes('.tmp.') || f.includes('.meta.') || f.includes('.bak.') || f.includes('.lock')),
        false,
        'Zero temporary, metadata, backup, or lock files must remain after successful write'
      );
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  // --------------------------------------------------------------------------
  // Group 13: M2.4-C Phase 02C-B-R3-R1 Crash Recovery Integrity & Lock Hardening
  // --------------------------------------------------------------------------
  console.log('\n--- Group 13: M2.4-C Phase 02C-B-R3-R1 Crash Recovery & Lock Hardening ---');

  runTest('M2.4-C Phase 02C-B-R3-R1: Crash recovery strictly rejects unverified non-empty .tmp file without metadata', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r1-unverified-'));
    const testEnv = path.join(testDir, '.env');
    const base = path.basename(testEnv);
    const prefix = base.startsWith('.') ? base : `.${base}`;
    const unverifiedTemp = path.join(testDir, `${prefix}.tmp.unverified`);

    try {
      fs.writeFileSync(unverifiedTemp, 'HALF_WRITTEN_CORRUPT=1', 'utf8');

      assert.throws(() => {
        syncRouter.recoverInterruptedEnv(testEnv, prefix, testDir);
      }, /Trustworthy recovery failed: no verified configuration candidate found/);

      assert.strictEqual(fs.existsSync(testEnv), false, 'Corrupt unverified temp file must never be restored to destination');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3-R1: Crash recovery accepts completed .tmp file with matching cryptographic metadata', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r1-verified-'));
    const testEnv = path.join(testDir, '.env');
    const base = path.basename(testEnv);
    const prefix = base.startsWith('.') ? base : `.${base}`;
    const validTemp = path.join(testDir, `${prefix}.tmp.valid`);
    const validMeta = path.join(testDir, `${prefix}.meta.valid`);
    const validText = 'PORT=5000\nRESTORED_KEY=verified_success\n';

    try {
      const crypto = require('crypto');
      fs.writeFileSync(validTemp, validText, 'utf8');
      syncRouter.writeCompletionMetadata(validMeta, {
        version: 1,
        destination: testEnv,
        tempFile: path.basename(validTemp),
        sha256: crypto.createHash('sha256').update(validText, 'utf8').digest('hex'),
        bytes: Buffer.byteLength(validText, 'utf8'),
        completedAt: Date.now(),
        pid: process.pid
      });

      const recovered = syncRouter.recoverInterruptedEnv(testEnv, prefix, testDir);
      assert.strictEqual(recovered, true, 'Recovery must succeed for verified candidate');
      assert.strictEqual(fs.readFileSync(testEnv, 'utf8'), validText);
      assert.strictEqual(fs.existsSync(validTemp), false, 'Temp file must be cleaned up on recovery');
      assert.strictEqual(fs.existsSync(validMeta), false, 'Meta file must be cleaned up on recovery');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3-R1: Active process holding lock > 5s retains ownership and is NOT treated as stale', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r1-active-lock-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      // Simulate lock held by CURRENT active process, created 60s ago
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          processStartIdentity: Date.now() - Math.floor(process.uptime() * 1000),
          ownerToken: 'active-owner-token-999',
          createdAt: Date.now() - 60000,
          hostname: os.hostname()
        }),
        'utf8'
      );

      // Attempt acquisition with 150ms timeout; must fail because owner is ALIVE
      assert.throws(() => {
        syncRouter.acquireLock(lockPath, 150, 20);
      }, /Timeout acquiring configuration lock/);

      // Lock file must still exist and be intact
      assert.strictEqual(fs.existsSync(lockPath), true);
      const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      assert.strictEqual(data.ownerToken, 'active-owner-token-999');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3-R1: Race-safe lock release does not release another processs lock', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r1-release-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      const unlockA = syncRouter.acquireLock(lockPath);

      // Simulate a concurrent change: replace lock file content with Process B's token
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          processStartIdentity: Date.now(),
          ownerToken: 'competing-process-b-token',
          createdAt: Date.now(),
          hostname: os.hostname()
        }),
        'utf8'
      );

      // Process A attempts to release its lock; must NOT unlink Process B's lock
      unlockA();

      assert.strictEqual(fs.existsSync(lockPath), true, 'Lockfile must remain when owned by another token');
      const currentData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      assert.strictEqual(currentData.ownerToken, 'competing-process-b-token');

      // Clean up
      fs.unlinkSync(lockPath);
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  // --------------------------------------------------------------------------
  // Group 14: M2.4-C Phase 02C-B-R3-R2 Metadata Path Validation, Process Identity & Recovery Locking
  // --------------------------------------------------------------------------
  console.log('\n--- Group 14: M2.4-C Phase 02C-B-R3-R2 Security Hardening ---');

  runTest('M2.4-C Phase 02C-B-R3-R2: Recovery metadata strictly rejects path traversal and invalid filenames', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r2-val-'));
    const testEnv = path.join(testDir, '.env');

    try {
      // 1. Path traversal with ..
      const metaTraversal = path.join(testDir, '.env.meta.traversal');
      fs.writeFileSync(metaTraversal, JSON.stringify({
        version: 1,
        destination: testEnv,
        tempFile: '../outside.secret',
        sha256: 'abc',
        bytes: 10
      }), 'utf8');
      assert.strictEqual(syncRouter.verifyTemporaryCandidate(metaTraversal, testDir, testEnv), null);

      // 2. Absolute path
      const metaAbsolute = path.join(testDir, '.env.meta.abs');
      fs.writeFileSync(metaAbsolute, JSON.stringify({
        version: 1,
        destination: testEnv,
        tempFile: process.platform === 'win32' ? 'C:\\Windows\\System32\\calc.exe' : '/bin/sh',
        sha256: 'abc',
        bytes: 10
      }), 'utf8');
      assert.strictEqual(syncRouter.verifyTemporaryCandidate(metaAbsolute, testDir, testEnv), null);

      // 3. Executable / dangerous extension
      const metaExe = path.join(testDir, '.env.meta.exe');
      fs.writeFileSync(metaExe, JSON.stringify({
        version: 1,
        destination: testEnv,
        tempFile: '.env.tmp.1234.evil.exe',
        sha256: 'abc',
        bytes: 10
      }), 'utf8');
      assert.strictEqual(syncRouter.verifyTemporaryCandidate(metaExe, testDir, testEnv), null);

      // 4. Target destination collision
      const metaCollision = path.join(testDir, '.env.meta.coll');
      fs.writeFileSync(metaCollision, JSON.stringify({
        version: 1,
        destination: testEnv,
        tempFile: '.env',
        sha256: 'abc',
        bytes: 10
      }), 'utf8');
      assert.strictEqual(syncRouter.verifyTemporaryCandidate(metaCollision, testDir, testEnv), null);
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3-R2: Stale lock recovery detects PID reuse via process creation identity', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r2-pid-reuse-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      // Create a lock with current process PID, but fake old processStartIdentity (simulating PID reuse)
      const fakeOldStart = Date.now() - 5000000; // 5000s ago
      fs.writeFileSync(lockPath, JSON.stringify({
        pid: process.pid,
        processStartIdentity: fakeOldStart,
        ownerToken: 'reused-pid-token',
        createdAt: Date.now() - 60000,
        hostname: os.hostname()
      }), 'utf8');

      // isProcessAlive with old identity must detect PID reuse and return false
      const alive = syncRouter.isProcessAlive(process.pid, fakeOldStart, Date.now() - 60000);
      assert.strictEqual(alive, false, 'isProcessAlive must detect PID reuse when OS start time differs from lock identity');

      // acquireLock should successfully break the stale lock from the dead owner and acquire
      const unlock = syncRouter.acquireLock(lockPath, 3000);
      assert.strictEqual(fs.existsSync(lockPath), true);
      const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      assert.notStrictEqual(data.ownerToken, 'reused-pid-token', 'Old stale lock token must be replaced');
      unlock();
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  runTest('M2.4-C Phase 02C-B-R3-R2: Lock ownership is conservative when process information is inaccessible', () => {
    // When start identity cannot be verified (e.g. unknown identity), isProcessAlive conservatively returns true
    assert.strictEqual(syncRouter.isProcessAlive(process.pid, null), true, 'Conservative fallback: treat as alive when identity unknown');
  });

  runTest('M2.4-C Phase 02C-B-R3-R2: Recovery runs under lock protection with safe in-process re-entrancy', () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r2-reentrant-'));
    const testEnv = path.join(testDir, '.env');
    const prefix = '.env';
    const lockPath = path.join(testDir, '.env.lock');

    try {
      // 1. Standalone recoverInterruptedEnv acquires lock and releases it cleanly
      fs.writeFileSync(testEnv, 'ORIGINAL=1\n', 'utf8');
      const res = syncRouter.recoverInterruptedEnv(testEnv, prefix, testDir);
      assert.strictEqual(res, false, 'Healthy destination needs no recovery');
      assert.strictEqual(fs.existsSync(lockPath), false, 'Lock must be cleaned up after standalone recovery');

      // 2. Nested call: atomicWriteEnvKeys acquires lock and invokes recoverInterruptedEnv without deadlock
      syncRouter.atomicWriteEnvKeys(testEnv, { NESTED_KEY: 'nested_val' });
      assert.strictEqual(fs.existsSync(lockPath), false, 'Lock must be cleaned up after atomicWriteEnvKeys completes');
      const finalContent = fs.readFileSync(testEnv, 'utf8');
      assert.strictEqual(finalContent.includes('NESTED_KEY=nested_val'), true, 'Key successfully updated under nested locks');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  // --------------------------------------------------------------------------
  // Group 15: M2.4-C Phase 02C-B-R3-R3 Async Execution-Context Lock Ownership
  // --------------------------------------------------------------------------
  console.log('\n--- Group 15: M2.4-C Phase 02C-B-R3-R3 Async Execution-Context Lock Ownership ---');

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R3: Independent async Request A and Request B serialize without overlap', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r3-async-serialize-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      let inCrit1 = false;
      let inCrit2 = false;
      let concurrentOverlap = false;

      const t1 = syncRouter.withConfigLock(lockPath, async () => {
        inCrit1 = true;
        await new Promise(r => setTimeout(r, 80));
        if (inCrit2) concurrentOverlap = true;
        inCrit1 = false;
      });

      const t2 = (async () => {
        await new Promise(r => setTimeout(r, 20));
        await syncRouter.withConfigLock(lockPath, async () => {
          inCrit2 = true;
          if (inCrit1) concurrentOverlap = true;
          await new Promise(r => setTimeout(r, 40));
          inCrit2 = false;
        });
      })();

      await Promise.all([t1, t2]);
      assert.strictEqual(concurrentOverlap, false, 'Independent async requests must not enter critical section simultaneously');
      assert.strictEqual(fs.existsSync(lockPath), false, 'Lockfile must be unlinked after both requests complete');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R3: Request A performs genuine nested recovery operation within same execution context', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r3-nested-ctx-'));
    const testEnv = path.join(testDir, '.env');
    const lockPath = path.join(testDir, '.env.lock');

    try {
      fs.writeFileSync(testEnv, 'INIT=1\n', 'utf8');

      await syncRouter.withConfigLock(lockPath, async () => {
        // Inner nested call using same execution context
        const nestedRelease = syncRouter.acquireLock(lockPath);
        assert.strictEqual(typeof nestedRelease, 'function');
        syncRouter.atomicWriteEnvKeys(testEnv, { NESTED_MOD: 'ok' });
        nestedRelease();
      });

      assert.strictEqual(fs.existsSync(lockPath), false, 'Lockfile must be unlinked after outer context completes');
      const content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('NESTED_MOD=ok'), 'Nested write succeeded');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R3: Multiple independent concurrent writes to overlapping keys have zero lost updates', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r3-lost-updates-'));
    const testEnv = path.join(testDir, '.env');

    try {
      fs.writeFileSync(testEnv, 'BASE=init\n', 'utf8');

      const w1 = syncRouter.atomicWriteEnvKeysAsync(testEnv, { KEY_1: 'val_1', SHARED: 'from_1' });
      const w2 = syncRouter.atomicWriteEnvKeysAsync(testEnv, { KEY_2: 'val_2', SHARED: 'from_2' });

      await Promise.all([w1, w2]);

      const content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('BASE=init'), 'Base key preserved');
      assert.ok(content.includes('KEY_1=val_1'), 'Key 1 written');
      assert.ok(content.includes('KEY_2=val_2'), 'Key 2 written');
      assert.ok(content.includes('SHARED=from_'), 'Shared key updated');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R3: Rejected asynchronous operation cleans up context store without leaving stale entries', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r3-rejected-cleanup-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      let threw = false;
      try {
        await syncRouter.withConfigLock(lockPath, async () => {
          throw new Error('Simulated async operation failure');
        });
      } catch (err) {
        if (err.message.includes('Simulated async operation failure')) threw = true;
      }

      assert.strictEqual(threw, true, 'Error must be caught by caller');
      assert.strictEqual(fs.existsSync(lockPath), false, 'Disk lockfile must be unlinked on failure');
      assert.strictEqual(syncRouter.inProcessLockRegistry.has(path.resolve(lockPath)), false, 'Registry entry must be removed');

      // Next acquisition must succeed without timeout
      let nextOk = false;
      const unlock = syncRouter.acquireLock(lockPath, 200, 20);
      nextOk = true;
      unlock();
      assert.strictEqual(nextOk, true, 'Subsequent lock acquisition must succeed immediately');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R3: Independent synchronous acquireLock is blocked by active async context and does not bypass', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r3-sync-blocked-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      let asyncStarted = false;
      const pAsync = syncRouter.withConfigLock(lockPath, async () => {
        asyncStarted = true;
        await new Promise(r => setTimeout(r, 100));
      });

      // Wait until async lock is active
      while (!asyncStarted) {
        await new Promise(r => setTimeout(r, 5));
      }

      let blocked = false;
      try {
        // Independent synchronous attempt with short timeout (30ms)
        syncRouter.acquireLock(lockPath, 30, 10);
      } catch (err) {
        if (err.code === 'QMS_CONFIG_LOCK_TIMEOUT') blocked = true;
      }

      await pAsync;
      assert.strictEqual(blocked, true, 'Independent synchronous call must be blocked by active async lock');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  // --------------------------------------------------------------------------
  // Group 16: M2.4-C Phase 02C-B-R3-R4 Persistent FIFO Wait Queue & Lost Wake-Up
  // --------------------------------------------------------------------------
  console.log('\n--- Group 16: M2.4-C Phase 02C-B-R3-R4 Persistent FIFO Wait Queue & Lost Wake-Up ---');

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R4: One owner with two queued waiters acquires sequentially without timeout (F-02C-B-R3-R3-01 resolution)', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r4-two-waiters-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      const order = [];
      let simultaneous = false;
      let active = null;

      // Initial owner holds lock
      let initialStarted = false;
      const pOwner = syncRouter.withConfigLock(lockPath, async () => {
        initialStarted = true;
        active = 'OWNER';
        order.push('OWNER_START');
        await new Promise(r => setTimeout(r, 60));
        active = null;
        order.push('OWNER_END');
      });

      while (!initialStarted) {
        await new Promise(r => setTimeout(r, 5));
      }

      // Waiter 1 queues up
      const pW1 = (async () => {
        await syncRouter.withConfigLock(lockPath, async () => {
          if (active !== null) simultaneous = true;
          active = 'W1';
          order.push('W1_START');
          await new Promise(r => setTimeout(r, 30));
          active = null;
          order.push('W1_END');
        });
      })();

      await new Promise(r => setTimeout(r, 10));

      // Waiter 2 queues up
      const pW2 = (async () => {
        await syncRouter.withConfigLock(lockPath, async () => {
          if (active !== null) simultaneous = true;
          active = 'W2';
          order.push('W2_START');
          await new Promise(r => setTimeout(r, 30));
          active = null;
          order.push('W2_END');
        });
      })();

      await Promise.all([pOwner, pW1, pW2]);

      assert.strictEqual(simultaneous, false, 'No simultaneous critical section executions');
      assert.deepStrictEqual(order, ['OWNER_START', 'OWNER_END', 'W1_START', 'W1_END', 'W2_START', 'W2_END']);
      assert.strictEqual(fs.existsSync(lockPath), false, 'Lockfile unlinked after all waiters finish');
      assert.strictEqual(syncRouter.inProcessLockRegistry.has(path.resolve(lockPath)), false, 'Registry cleared');
      assert.strictEqual(syncRouter.inProcessWaitQueues.has(path.resolve(lockPath)), false, 'Queue cleared');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R4: One owner with 10 waiters verifies strict FIFO order and zero lost wake-ups', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r4-ten-waiters-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      let activeHolder = null;
      let violation = false;
      const executionOrder = [];

      let ownerReady = false;
      const pOwner = syncRouter.withConfigLock(lockPath, async () => {
        ownerReady = true;
        await new Promise(r => setTimeout(r, 100));
      });

      while (!ownerReady) {
        await new Promise(r => setTimeout(r, 5));
      }

      const waiters = [];
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 5));
        waiters.push((async (id) => {
          await syncRouter.withConfigLock(lockPath, async () => {
            if (activeHolder !== null) violation = true;
            activeHolder = id;
            executionOrder.push(id);
            await new Promise(r => setTimeout(r, 15));
            activeHolder = null;
          });
        })(i));
      }

      await Promise.all([pOwner, ...waiters]);

      assert.strictEqual(violation, false, 'Zero concurrent overlap among 10 waiters');
      assert.strictEqual(executionOrder.length, 10, 'All 10 waiters acquired successfully (0 lost wake-ups)');
      assert.strictEqual(executionOrder.join(','), '0,1,2,3,4,5,6,7,8,9', 'Strict FIFO ordering maintained across 10 waiters');
      assert.strictEqual(fs.existsSync(lockPath), false, 'Lockfile unlinked after all 10 waiters finish');
      assert.strictEqual(syncRouter.inProcessLockRegistry.has(path.resolve(lockPath)), false, 'Registry cleared');
      assert.strictEqual(syncRouter.inProcessWaitQueues.has(path.resolve(lockPath)), false, 'Queue cleared');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R4: Multiple waiters with overlapping configuration-key updates have zero lost updates', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r4-overlapping-keys-'));
    const testEnv = path.join(testDir, '.env');

    try {
      fs.writeFileSync(testEnv, '# Base\nBASE_VAL=initial\nCOUNTER=0\n', 'utf8');

      const writes = [];
      for (let i = 1; i <= 5; i++) {
        writes.push(syncRouter.atomicWriteEnvKeysAsync(testEnv, {
          [`KEY_${i}`]: `value_${i}`,
          LAST_WRITER: `writer_${i}`
        }));
      }

      await Promise.all(writes);

      const content = fs.readFileSync(testEnv, 'utf8');
      assert.ok(content.includes('# Base'), 'Comments preserved');
      assert.ok(content.includes('BASE_VAL=initial'), 'Base value preserved');
      for (let i = 1; i <= 5; i++) {
        assert.ok(content.includes(`KEY_${i}=value_${i}`), `KEY_${i} preserved without lost update`);
      }
      assert.ok(content.includes('LAST_WRITER=writer_'), 'Last writer recorded');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R4: Intermediate waiter timeout does not stall subsequent queued waiters', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r4-intermediate-timeout-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      const events = [];

      // Lock holder holds for 120ms
      let holderActive = false;
      const pHolder = syncRouter.withConfigLock(lockPath, async () => {
        holderActive = true;
        await new Promise(r => setTimeout(r, 120));
        events.push('HOLDER_RELEASE');
      });

      while (!holderActive) {
        await new Promise(r => setTimeout(r, 5));
      }

      // Short waiter: 40ms timeout -> MUST timeout
      const pShort = (async () => {
        try {
          await syncRouter.acquireLockAsync(lockPath, 40, 10);
          events.push('SHORT_ACQUIRED');
        } catch (err) {
          if (err.code === 'QMS_CONFIG_LOCK_TIMEOUT') {
            events.push('SHORT_TIMEOUT');
          }
        }
      })();

      await new Promise(r => setTimeout(r, 10));

      // Generous waiter: 300ms timeout -> MUST succeed after holder releases
      const pGenerous = (async () => {
        try {
          const rel = await syncRouter.acquireLockAsync(lockPath, 300, 10);
          events.push('GENEROUS_ACQUIRED');
          rel();
        } catch (err) {
          events.push(`GENEROUS_FAIL_${err.code}`);
        }
      })();

      await Promise.all([pHolder, pShort, pGenerous]);

      assert.strictEqual(events.includes('SHORT_TIMEOUT'), true, 'Intermediate waiter timed out as expected');
      assert.strictEqual(events.includes('HOLDER_RELEASE'), true, 'Holder released');
      assert.strictEqual(events.includes('GENEROUS_ACQUIRED'), true, 'Generous waiter acquired despite earlier waiter timeout');
      assert.strictEqual(fs.existsSync(lockPath), false, 'Lockfile unlinked');
      assert.strictEqual(syncRouter.inProcessLockRegistry.has(path.resolve(lockPath)), false, 'Registry cleared');
      assert.strictEqual(syncRouter.inProcessWaitQueues.has(path.resolve(lockPath)), false, 'Queue cleared');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await runAsyncTest('M2.4-C Phase 02C-B-R3-R4: Synchronous caller cannot bypass pending asynchronous wait queue', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-r3-r4-sync-no-bypass-'));
    const lockPath = path.join(testDir, '.env.lock');

    try {
      let holderRunning = false;
      const pHolder = syncRouter.withConfigLock(lockPath, async () => {
        holderRunning = true;
        await new Promise(r => setTimeout(r, 100));
      });

      while (!holderRunning) {
        await new Promise(r => setTimeout(r, 5));
      }

      // Enqueue an async waiter
      let asyncWaiterAcquired = false;
      const pAsyncWaiter = syncRouter.withConfigLock(lockPath, async () => {
        asyncWaiterAcquired = true;
        await new Promise(r => setTimeout(r, 30));
      });

      await new Promise(r => setTimeout(r, 10));

      // Synchronous attempt with short timeout while async waiter is queued -> must NOT bypass
      let syncBlocked = false;
      try {
        syncRouter.acquireLock(lockPath, 40, 10);
      } catch (err) {
        if (err.code === 'QMS_CONFIG_LOCK_TIMEOUT') syncBlocked = true;
      }

      await Promise.all([pHolder, pAsyncWaiter]);

      assert.strictEqual(syncBlocked, true, 'Synchronous caller must be blocked and not bypass pending queue');
      assert.strictEqual(asyncWaiterAcquired, true, 'Asynchronous waiter acquired cleanly');
      assert.strictEqual(fs.existsSync(lockPath), false, 'Lockfile cleaned up');
      assert.strictEqual(syncRouter.inProcessLockRegistry.has(path.resolve(lockPath)), false, 'Registry cleared');
      assert.strictEqual(syncRouter.inProcessWaitQueues.has(path.resolve(lockPath)), false, 'Queue cleared');
    } finally {
      try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  // --------------------------------------------------------------------------
  // Summary
  // --------------------------------------------------------------------------
  console.log('\n====================================================================');
  console.log(`🏁 M2.4-A Test Results: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================================\n');

  if (sandboxAnchorCreated) {
    // Remove the isolated HKCU\Software\HitzQMS-Isolated\<hash> anchor created by saveCredentials().
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
    process.env.NODE_ENV = prevNodeEnv;
  }
  try { fs.rmSync(testRuntimeDir, { recursive: true, force: true }); } catch (_) {}

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

main().catch((err) => {
  console.error('Fatal error during test execution:', err);
  process.exit(1);
});
