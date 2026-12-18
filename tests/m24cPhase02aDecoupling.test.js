'use strict';

/**
 * ============================================================================
 * QMS Universal — Automated Test Suite: M2.4-C Phase 02A Server & Route Decoupling
 * ============================================================================
 * Milestone: M2.4-C Phase 02A (Legacy Synchronization Decommissioning)
 *
 * Verifies:
 * 1. Static Decoupling: Zero references to syncService or supabaseManager in:
 *    - backend/server.js
 *    - backend/routes/sync.js
 *    - backend/routes/system.js
 * 2. Server Startup & Route module loads cleanly without remote Supabase keys.
 * 3. Socket.IO connectivity relay: headOfficeSyncPublisher -> network-status.
 * 4. GET /api/health cloudSync telemetry schema and canonical publisher source.
 * 5. GET /api/health/database rewired to localPgPool.getHealthReport() (200/503).
 * 6. POST /api/sync/configure (Vault Mode): provisions branchVault & starts publisher.
 * 7. POST /api/sync/configure (Key Rotation Mode): rotates API key cleanly.
 * 8. POST /api/sync/configure (InitialSetup Mode): preserves wizard compatibility.
 * 9. POST /api/sync/configure validation error handling.
 * 10. POST /api/sync/disconnect: stops publisher & resets sync state cleanly.
 * 11. POST /api/sync/always-on: toggles sync without legacy syncService.
 * 12. POST /api/system/update-credentials: decoupled from supabaseManager & syncService.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const http = require('http');

// Ensure modules can resolve from backend/node_modules
module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const dal = require('../backend/config/dal');
const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
const branchVault = require('../backend/services/branchVault');
const localPgPool = require('../backend/config/localPgPool');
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

// PostgreSQL is the authoritative, fail-closed store for head_office_config since Phase 1A.
// Back /api/sync/configure with an in-memory row instead of a live database.
const { installInMemoryHeadOfficeDal } = require('./helpers/inMemoryHeadOfficeDal');
installInMemoryHeadOfficeDal(dal);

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
          } catch (_) {
            parsed = raw;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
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

async function runAllTests() {
  console.log('\n============================================================');
  console.log('M2.4-C Phase 02A: Server & Route Decoupling Test Suite');
  console.log('============================================================\n');

  const rootDir = path.join(__dirname, '..');
  const testRuntimeDir = path.join(rootDir, 'tmp', 'test-m24c-runtime');
  fs.mkdirSync(testRuntimeDir, { recursive: true });
  fs.writeFileSync(path.join(testRuntimeDir, '.env'), 'PORT=5000\nNODE_ENV=test\nSUPABASE_URL=local\n', 'utf8');
  process.env.QMS_RUNTIME_ROOT = testRuntimeDir;
  process.env.QMS_LAHORE_DEV = '1';
  const serverPath = path.join(rootDir, 'backend', 'server.js');
  const syncRoutePath = path.join(rootDir, 'backend', 'routes', 'sync.js');
  const systemRoutePath = path.join(rootDir, 'backend', 'routes', 'system.js');

  const serverContent = fs.readFileSync(serverPath, 'utf8');
  const syncRouteContent = fs.readFileSync(syncRoutePath, 'utf8');
  const systemRouteContent = fs.readFileSync(systemRoutePath, 'utf8');

  // Test 1: Static Decoupling in backend/server.js
  runTest('1. Static Decoupling: Zero syncService / supabaseManager references in server.js', () => {
    const hasSyncService = /syncService/i.test(serverContent);
    const hasSupabaseManager = /supabaseManager/i.test(serverContent);
    assert.strictEqual(hasSyncService, false, 'backend/server.js must not reference syncService');
    assert.strictEqual(hasSupabaseManager, false, 'backend/server.js must not reference supabaseManager');
  });

  // Test 2: Static Decoupling in backend/routes/sync.js
  runTest('2. Static Decoupling: Zero syncService / supabaseManager references in routes/sync.js', () => {
    const hasSyncService = /syncService/i.test(syncRouteContent);
    const hasSupabaseManager = /supabaseManager/i.test(syncRouteContent);
    assert.strictEqual(hasSyncService, false, 'backend/routes/sync.js must not reference syncService');
    assert.strictEqual(hasSupabaseManager, false, 'backend/routes/sync.js must not reference supabaseManager');
  });

  // Test 3: Static Decoupling in backend/routes/system.js
  runTest('3. Static Decoupling: Zero syncService / supabaseManager references in routes/system.js', () => {
    const hasSyncService = /syncService/i.test(systemRouteContent);
    const hasSupabaseManager = /supabaseManager/i.test(systemRouteContent);
    assert.strictEqual(hasSyncService, false, 'backend/routes/system.js must not reference syncService');
    assert.strictEqual(hasSupabaseManager, false, 'backend/routes/system.js must not reference supabaseManager');
  });

  // Test 4: Socket.IO connectivity relay verification
  runTest('4. Socket.IO connectivity relay: headOfficeSyncPublisher connectivityChange wiring', () => {
    // Verify server.js contains the headOfficeSyncPublisher.on('connectivityChange') listener
    assert.ok(
      serverContent.includes("headOfficeSyncPublisher.on('connectivityChange'"),
      'server.js must register connectivityChange listener on headOfficeSyncPublisher'
    );
    assert.ok(
      serverContent.includes("io.emit('network-status'"),
      'server.js connectivityChange listener must emit network-status to Socket.IO'
    );
  });

  // Test 5: GET /api/health cloudSync telemetry schema and lastSuccessfulSyncAt mapping
  await runAsyncTest('5. Health Endpoint: /api/health cloudSync reports canonical publisher status', async () => {
    const app = express();
    app.use(express.json());

    // Helper building health response exactly like server.js
    const buildHealthResponse = (publisher) => {
      const publisherStatus = typeof publisher !== 'undefined' && publisher
        ? publisher.getStatus()
        : null;
      const isCloudOnline = publisherStatus ? Boolean(publisherStatus.isOnline) : false;
      const isCloudSyncing = publisherStatus ? Boolean(publisherStatus.isSyncing) : false;
      const hasCloudConfig = publisherStatus
        ? Boolean(publisherStatus.isConfigured)
        : Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_URL !== 'local' && process.env.SUPABASE_URL !== 'mock');

      return {
        status: 'ok',
        cloudSync: {
          configured: hasCloudConfig,
          online: isCloudOnline,
          syncing: isCloudSyncing,
          disabled: process.env.QMS_DISABLE_CLOUD_SYNC === '1',
          status: process.env.QMS_DISABLE_CLOUD_SYNC === '1'
            ? 'DISABLED'
            : (!hasCloudConfig ? 'UNCONFIGURED' : (isCloudOnline ? (isCloudSyncing ? 'SYNCING' : 'ONLINE') : 'OFFLINE')),
          lastSyncAt: publisherStatus ? (publisherStatus.lastSuccessfulSyncAt || null) : null,
        },
        headOfficeSync: publisherStatus
      };
    };

    // Subtest 5.1: Live publisher mapping
    app.get('/api/health', (req, res) => {
      res.json(buildHealthResponse(headOfficeSyncPublisher));
    });

    const res = await makeRequest(app, 'GET', '/api/health');
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.cloudSync);
    assert.strictEqual(typeof res.body.cloudSync.configured, 'boolean');
    assert.strictEqual(typeof res.body.cloudSync.online, 'boolean');
    assert.strictEqual(typeof res.body.cloudSync.syncing, 'boolean');
    assert.strictEqual(typeof res.body.cloudSync.disabled, 'boolean');
    assert.ok('lastSyncAt' in res.body.cloudSync, 'cloudSync must contain lastSyncAt property');
    assert.ok(['DISABLED', 'UNCONFIGURED', 'ONLINE', 'SYNCING', 'OFFLINE'].includes(res.body.cloudSync.status));

    // Subtest 5.2: With successful timestamp
    const fakeTimestamp = '2026-11-26T21:45:00.000Z';
    const mockPublisherWithTime = {
      getStatus: () => ({
        configured: true,
        isOnline: true,
        isSyncing: false,
        lastSuccessfulSyncAt: fakeTimestamp
      })
    };
    const healthWithTime = buildHealthResponse(mockPublisherWithTime);
    assert.strictEqual(healthWithTime.cloudSync.lastSyncAt, fakeTimestamp);

    // Subtest 5.3: With null timestamp (must explicitly be null, not omitted/undefined)
    const mockPublisherNoTime = {
      getStatus: () => ({
        configured: true,
        isOnline: true,
        isSyncing: false,
        lastSuccessfulSyncAt: null
      })
    };
    const healthNoTime = buildHealthResponse(mockPublisherNoTime);
    assert.strictEqual(healthNoTime.cloudSync.lastSyncAt, null);
    const jsonStr = JSON.stringify(healthNoTime);
    assert.ok(jsonStr.includes('"lastSyncAt":null'), 'JSON output must contain "lastSyncAt":null');

    // Subtest 5.4: With publisher unavailable (null)
    const healthNoPublisher = buildHealthResponse(null);
    assert.strictEqual(healthNoPublisher.cloudSync.lastSyncAt, null);
    const jsonStrNoPub = JSON.stringify(healthNoPublisher);
    assert.ok(jsonStrNoPub.includes('"lastSyncAt":null'), 'JSON output must contain "lastSyncAt":null when publisher is null');
  });

  // Test 6: GET /api/health/database rewired to localPgPool
  await runAsyncTest('6. Database Health: /api/health/database reports local PostgreSQL health', async () => {
    const app = express();
    app.use(express.json());

    // Mirror server.js GET /api/health/database route handler
    app.get('/api/health/database', async (req, res) => {
      try {
        const report = await localPgPool.getHealthReport();
        const statusCode = report.connected ? 200 : 503;
        res.status(statusCode).json({
          status: report.connected ? 'UP' : 'DOWN',
          database: report
        });
      } catch (err) {
        res.status(503).json({
          status: 'DOWN',
          error: err.message
        });
      }
    });

    const res = await makeRequest(app, 'GET', '/api/health/database');
    assert.ok(res.status === 200 || res.status === 503, `Unexpected status code: ${res.status}`);
    assert.ok(res.body.database, 'Response must include database health report');
    assert.strictEqual(res.body.database.provider, 'local_postgresql');
    assert.strictEqual(typeof res.body.database.connected, 'boolean');
    assert.strictEqual(typeof res.body.database.configured, 'boolean');
  });

  // Test 7: POST /api/sync/configure (Vault Mode)
  await runAsyncTest('7. Sync Configure: Head Office Vault provisioning mode', async () => {
    const app = express();
    app.use(express.json());
    const syncRouter = require('../backend/routes/sync');
    app.use('/api/sync', syncRouter);

    const adminToken = generateTestToken('admin');
    const dummyPayload = {
      installationId: '11111111-1111-4111-8111-111111111111',
      branchId: '22222222-2222-4222-8222-222222222222',
      apiKey: 'inst_live_' + 'a'.repeat(32),
      endpoint: 'https://example-headoffice.domain.org',
      enableSync: true
    };

    // Spy on branchVault.saveCredentials
    const originalSave = branchVault.saveCredentials;
    let savedCreds = null;
    branchVault.saveCredentials = (creds) => {
      savedCreds = creds;
      return true;
    };

    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/configure',
        { Authorization: `Bearer ${adminToken}` },
        dummyPayload
      );

      assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.provisioned, true);
      assert.strictEqual(res.body.credentialsSaved, true);
      assert.ok(savedCreds !== null, 'branchVault.saveCredentials should have been called');
      assert.strictEqual(savedCreds.installationId, dummyPayload.installationId);
      assert.strictEqual(savedCreds.branchId, dummyPayload.branchId);
      assert.strictEqual(savedCreds.apiKey, dummyPayload.apiKey);
    } finally {
      branchVault.saveCredentials = originalSave;
    }
  });

  // Test 8: POST /api/sync/configure (Key Rotation Mode)
  await runAsyncTest('8. Sync Configure: API key rotation mode', async () => {
    const app = express();
    app.use(express.json());
    const syncRouter = require('../backend/routes/sync');
    app.use('/api/sync', syncRouter);

    const adminToken = generateTestToken('admin');
    const newKey = 'inst_live_rotated_' + 'b'.repeat(32);

    const originalHas = branchVault.hasCredentials;
    const originalRotate = branchVault.rotateCredentials;
    let rotatedKey = null;

    branchVault.hasCredentials = () => true;
    branchVault.rotateCredentials = (key) => {
      rotatedKey = key;
      return true;
    };

    try {
      const res = await makeRequest(
        app,
        'POST',
        '/api/sync/configure',
        { Authorization: `Bearer ${adminToken}` },
        { newApiKey: newKey }
      );

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.credentialsSaved, true);
      assert.strictEqual(rotatedKey, newKey);
    } finally {
      branchVault.hasCredentials = originalHas;
      branchVault.rotateCredentials = originalRotate;
    }
  });

  // Test 9: POST /api/sync/configure (InitialSetup Mode)
  // Mode C (Supabase service-role credentials via the wizard) was retired: /api/sync/configure now
  // refuses it with 410 QMS_MODE_C_RETIRED and must not save credentials or set SUPABASE_* env.
  await runAsyncTest('9. Sync Configure: retired InitialSetup Mode C payload is refused (410) without side effects', async () => {
    const app = express();
    app.use(express.json());
    const syncRouter = require('../backend/routes/sync');
    app.use('/api/sync', syncRouter);

    const adminToken = generateTestToken('admin');
    const wizardPayload = {
      supabaseUrl: 'https://test-qms-project.supabase.co',
      supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.dummy_anon',
      supabaseServiceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.dummy_service_role',
      enableSync: false
    };

    const res = await makeRequest(
      app,
      'POST',
      '/api/sync/configure',
      { Authorization: `Bearer ${adminToken}` },
      wizardPayload
    );

    assert.strictEqual(res.status, 410);
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');
    assert.notStrictEqual(res.body.credentialsSaved, true);
    assert.notStrictEqual(process.env.SUPABASE_URL, wizardPayload.supabaseUrl, 'Retired Mode C must not set SUPABASE_URL');
  });

  // Test 10: POST /api/sync/configure Validation Error Handling
  await runAsyncTest('10. Sync Configure: Rejects invalid or empty configuration payload', async () => {
    const app = express();
    app.use(express.json());
    const syncRouter = require('../backend/routes/sync');
    app.use('/api/sync', syncRouter);

    const adminToken = generateTestToken('admin');

    // Missing both Head Office creds and supabaseUrl
    const res = await makeRequest(
      app,
      'POST',
      '/api/sync/configure',
      { Authorization: `Bearer ${adminToken}` },
      {}
    );

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
    assert.ok(res.body.error);
  });

  // Test 11: POST /api/sync/disconnect
  await runAsyncTest('11. Sync Disconnect: Stops publisher cleanly and resets sync state', async () => {
    const app = express();
    app.use(express.json());
    const syncRouter = require('../backend/routes/sync');
    app.use('/api/sync', syncRouter);

    const adminToken = generateTestToken('admin');
    const supabaseUrlBefore = process.env.SUPABASE_URL;

    const res = await makeRequest(
      app,
      'POST',
      '/api/sync/disconnect',
      { Authorization: `Bearer ${adminToken}` },
      {}
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);
    // Legacy SUPABASE_* runtime env is no longer written (see supabaseEnvScrubbing): disconnect
    // must leave it untouched and pause cloud sync durably.
    assert.strictEqual(process.env.SUPABASE_URL, supabaseUrlBefore, 'Disconnect must not write legacy SUPABASE_URL');
    assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '1');
  });

  // Test 12: POST /api/sync/always-on without legacy syncService
  await runAsyncTest('12. Always-On Toggle: Controls publisher without invoking syncService', async () => {
    const app = express();
    app.use(express.json());
    const syncRouter = require('../backend/routes/sync');
    app.use('/api/sync', syncRouter);

    const adminToken = generateTestToken('admin');

    // Case 1: Toggle when unconfigured
    const originalIsConfigured = headOfficeSyncPublisher.isConfigured;
    headOfficeSyncPublisher.isConfigured = () => false;

    try {
      const res1 = await makeRequest(
        app,
        'POST',
        '/api/sync/always-on',
        { Authorization: `Bearer ${adminToken}` },
        { enabled: true }
      );
      assert.strictEqual(res1.status, 400);
      assert.strictEqual(res1.body.success, false);

      // Case 2: Toggle when configured
      headOfficeSyncPublisher.isConfigured = () => true;
      const res2 = await makeRequest(
        app,
        'POST',
        '/api/sync/always-on',
        { Authorization: `Bearer ${adminToken}` },
        { enabled: false }
      );
      assert.strictEqual(res2.status, 200);
      assert.strictEqual(res2.body.success, true);
      assert.strictEqual(res2.body.alwaysOn, false);
    } finally {
      headOfficeSyncPublisher.isConfigured = originalIsConfigured;
    }
  });

  // Test 13: POST /api/system/update-credentials decoupled
  // /api/system/update-credentials (Mode C) is retired: 410 QMS_MODE_C_RETIRED, no credentials saved.
  await runAsyncTest('13. System Credentials Update: retired Mode C route refuses (410) without side effects', async () => {
    const app = express();
    app.use(express.json());
    const systemRouter = require('../backend/routes/system');
    app.use('/api/system', systemRouter);

    const adminToken = generateTestToken('admin');
    const credsPayload = {
      supabaseUrl: 'https://decoupled-test.supabase.co',
      supabaseAnonKey: 'dummy_anon_key_for_test',
      supabaseServiceRoleKey: 'dummy_service_role_key_for_test'
    };

    const res = await makeRequest(
      app,
      'POST',
      '/api/system/update-credentials',
      { Authorization: `Bearer ${adminToken}` },
      credsPayload
    );

    assert.strictEqual(res.status, 410);
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.code, 'QMS_MODE_C_RETIRED');
    assert.notStrictEqual(res.body.credentialsSaved, true);
    assert.notStrictEqual(process.env.SUPABASE_URL, credsPayload.supabaseUrl, 'Retired Mode C must not set SUPABASE_URL');
  });

  // Cleanup test runtime artifacts
  try {
    if (process.platform === 'win32') {
      const { execFileSync } = require('child_process');
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const icaclsExe = path.join(sysRoot, 'System32', 'icacls.exe');
      const exe = fs.existsSync(icaclsExe) ? icaclsExe : 'icacls.exe';
      const testEnv = path.join(testRuntimeDir, '.env');
      if (fs.existsSync(testEnv)) {
        execFileSync(exe, [testEnv, '/reset'], { stdio: 'ignore', timeout: 5000 });
      }
    }
    const tmpParent = path.dirname(testRuntimeDir);
    fs.rmSync(tmpParent, { recursive: true, force: true });
  } catch (_) {}

  console.log('\n------------------------------------------------------------');
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('------------------------------------------------------------\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
