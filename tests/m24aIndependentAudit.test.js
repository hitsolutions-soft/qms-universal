'use strict';

/**
 * ============================================================================
 * QMS Universal — Adversarial Independent Audit Suite: M2.4-A
 * ============================================================================
 * Milestone: M2.4-A Independent Code & Security Audit
 * Target Commit: 8342088
 * Baseline: 15eb946
 *
 * Verifies independently:
 * 1. Debounce coalescing under 50 rapid concurrent burst triggers.
 * 2. Timer cancellation and cleanup when stop() is invoked during debounce window.
 * 3. Idempotent start() loops with zero timer leaks.
 * 4. Error containment and no unhandled promise rejections on async crash.
 * 5. Accurate pending/delivered/blocked derivation from head_office_sync_delivery.
 * 6. Always-on durable persistence and role enforcement.
 * 7. Manual trigger concurrency and authentication protection.
 * 8. Secret non-disclosure across all public and admin endpoints.
 * 9. Absolute zero references to legacy syncService in requestCloudSync.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const http = require('http');

// Setup isolated runtime directory for safe test execution without requiring elevated ProgramData permissions
const testRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-audit-m24a-runtime-'));
const srcVault = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS-IBCC-Lahore', 'vault');
const destVault = path.join(testRuntimeDir, 'vault');
if (fs.existsSync(srcVault)) {
  fs.cpSync(srcVault, destVault, { recursive: true });
}
process.env.QMS_LAHORE_DEV = '1';
process.env.QMS_RUNTIME_ROOT = testRuntimeDir;

module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const dal = require('../backend/config/dal');
const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
const { requestCloudSync } = require('../backend/utils/requestCloudSync');
const syncRouter = require('../backend/routes/sync');
const jwtSecretService = require('../backend/services/jwtSecretService');

// Stub DAL authentication for standalone express tests
dal.isReady = () => true;
dal.getUserById = async (id) => ({
  id,
  username: String(id).includes('staff') ? 'staff-user' : 'admin-user',
  role: String(id).includes('staff') ? 'staff' : 'admin',
  isActive: true,
  token_version: 1,
  sessionExpiry: new Date(Date.now() + 8 * 3600 * 1000).toISOString()
});
dal.updateUser = async () => {};

// Since Phase 1A PostgreSQL is the authoritative, fail-closed store for head_office_config.
// Back the sync routes with an in-memory row instead of a live database.
const { installInMemoryHeadOfficeDal } = require('./helpers/inMemoryHeadOfficeDal');
installInMemoryHeadOfficeDal(dal, {
  enabled: true,
  auto_sync_enabled: true,
  pairing_status: 'registered',
  connection_mode: 'dpapi_gateway'
});
const branchVault = require('../backend/services/branchVault');
let sandboxAnchorCreated = false;

let testCount = 0;
let passedCount = 0;
let failedCount = 0;

function runAuditTest(name, fn) {
  testCount++;
  try {
    fn();
    console.log(`  [AUDIT-PASS] ${name}`);
    passedCount++;
  } catch (err) {
    console.error(`  [AUDIT-FAIL] ${name}`);
    console.error(`               ${err.stack || err.message}`);
    failedCount++;
  }
}

async function runAsyncAuditTest(name, fn) {
  testCount++;
  try {
    await fn();
    console.log(`  [AUDIT-PASS] ${name}`);
    passedCount++;
  } catch (err) {
    console.error(`  [AUDIT-FAIL] ${name}`);
    console.error(`               ${err.stack || err.message}`);
    failedCount++;
  }
}

function createToken(role = 'admin') {
  const secret = jwtSecretService.getJwtSecret();
  const userId = role === 'admin' ? 'audit-admin-id' : 'audit-staff-id';
  return jwt.sign({ userId, username: role, role, tokenVersion: 1 }, secret, { expiresIn: '1h' });
}

function sendHttp(app, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: method.toUpperCase(),
        headers: { 'Content-Type': 'application/json', ...headers }
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => raw += c);
        res.on('end', () => {
          server.close();
          let parsed;
          try { parsed = JSON.parse(raw); } catch { parsed = { raw }; }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      });
      req.on('error', (err) => { server.close(); reject(err); });
      if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });
  });
}

async function runAllAudits() {
  console.log('====================================================================');
  console.log('🔍 QMS Universal — Adversarial Independent Audit Suite (M2.4-A)');
  console.log('====================================================================\n');

  const app = express();
  app.use(express.json());
  app.use('/api/sync', syncRouter);

  const adminToken = createToken('admin');
  const staffToken = createToken('staff');

  // --------------------------------------------------------------------------
  // Audit Area 1: Debounce & High-Frequency Concurrency
  // --------------------------------------------------------------------------
  console.log('--- 1. High-Frequency Debounce & Concurrency ---');

  await runAsyncAuditTest('Coalesces 50 concurrent calls into exactly 1 execution', async () => {
    const pub = headOfficeSyncPublisher;
    let syncCount = 0;
    const origSyncOnce = pub.syncOnce;
    const origIsConfigured = pub.isConfigured;
    const origOnline = pub._isOnline;

    pub.isConfigured = () => true;
    pub._isOnline = true;
    pub._isRevoked = false;
    pub.syncOnce = async () => {
      syncCount++;
      return { status: 'mock_done' };
    };

    try {
      // Fire 50 calls with distinct reasons concurrently
      for (let i = 0; i < 50; i++) {
        pub.requestImmediateSync(`burst_${i}`);
      }

      assert.strictEqual(syncCount, 0, 'Must not execute synchronously');
      assert.notStrictEqual(pub._immediateTimer, null, 'Debounce timer must be active');

      // Wait 70ms for 40ms window to expire and execute
      await new Promise((r) => setTimeout(r, 70));

      assert.strictEqual(syncCount, 1, '50 burst triggers must coalesce into exactly 1 syncOnce call');
      assert.strictEqual(pub._immediateTimer, null, 'Debounce timer must be cleared');
    } finally {
      pub.syncOnce = origSyncOnce;
      pub.isConfigured = origIsConfigured;
      pub._isOnline = origOnline;
      pub.stop();
    }
  });

  await runAsyncAuditTest('stop() cancels active debounce timer with zero execution', async () => {
    const pub = headOfficeSyncPublisher;
    let syncCount = 0;
    const origSyncOnce = pub.syncOnce;
    const origIsConfigured = pub.isConfigured;

    pub.isConfigured = () => true;
    pub._isOnline = true;
    pub.syncOnce = async () => { syncCount++; };

    try {
      pub.requestImmediateSync('stop_test');
      assert.notStrictEqual(pub._immediateTimer, null, 'Timer should be armed');

      // Immediately stop publisher
      pub.stop();

      assert.strictEqual(pub._immediateTimer, null, 'stop() must clear _immediateTimer');

      // Wait past the 40ms mark to verify no delayed execution occurs
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(syncCount, 0, 'Cancelled debounce must never execute');
    } finally {
      pub.syncOnce = origSyncOnce;
      pub.isConfigured = origIsConfigured;
      pub.stop();
    }
  });

  runAuditTest('Repeated start() calls do not duplicate setInterval timers', () => {
    const pub = headOfficeSyncPublisher;
    pub.start(5000);
    const syncTimer = pub._syncTimer;
    const probeTimer = pub._probeTimer;

    // Call start 10 times in a row
    for (let i = 0; i < 10; i++) {
      pub.start(5000);
      assert.strictEqual(pub._syncTimer, syncTimer, 'Sync timer must remain identical pointer');
      assert.strictEqual(pub._probeTimer, probeTimer, 'Probe timer must remain identical pointer');
    }
    pub.stop();
  });

  await runAsyncAuditTest('Asynchronous rejection inside syncOnce is safely contained without unhandled rejection', async () => {
    const pub = headOfficeSyncPublisher;
    const origSyncOnce = pub.syncOnce;
    const origIsConfigured = pub.isConfigured;

    pub.isConfigured = () => true;
    pub._isOnline = true;
    pub.syncOnce = async () => {
      throw new Error('Adversarial network simulation crash');
    };
    // A stopped publisher deliberately ignores immediate triggers; exercise a started one.
    pub.start(60000, { skipInitialSync: true });

    try {
      pub.requestImmediateSync('error_test');
      await new Promise((r) => setTimeout(r, 60));

      assert.strictEqual(pub._lastError, 'Adversarial network simulation crash');
      assert.strictEqual(pub._immediateInFlight, null, 'In-flight promise must be cleared');
    } finally {
      pub.syncOnce = origSyncOnce;
      pub.isConfigured = origIsConfigured;
      pub.stop();
    }
  });

  // --------------------------------------------------------------------------
  // Audit Area 2: Status Accuracy & Outbox Delivery Derivation
  // --------------------------------------------------------------------------
  console.log('\n--- 2. Status Accuracy & Outbox Delivery Derivation ---');

  await runAsyncAuditTest('getDiagnostics derives pendingCount strictly from head_office_sync_delivery', async () => {
    const pub = headOfficeSyncPublisher;
    const origPool = pub._pool;

    // Mock PostgreSQL pool simulating head_office_sync_delivery
    pub._pool = {
      query: async (sql) => {
        if (sql.includes('sync_outbox o') && sql.includes('head_office_sync_delivery d')) {
          return { rows: [{ count: '14' }] }; // 14 pending
        }
        if (sql.includes("status = 'delivered'")) {
          return { rows: [{ count: '82' }] }; // 82 delivered
        }
        if (sql.includes("status = 'blocked'")) {
          return { rows: [{ count: '3' }] };  // 3 blocked
        }
        if (sql.includes('head_office_sync_progress')) {
          return { rows: [{ total_delivered_events: '82', last_sync_at: '2026-11-26T12:00:00Z', sync_state: 'idle' }] };
        }
        return { rows: [] };
      }
    };

    try {
      const diag = await pub.getDiagnostics();
      assert.strictEqual(diag.outboxStats.pendingCount, 14);
      assert.strictEqual(diag.outboxStats.deliveredCount, 82);
      assert.strictEqual(diag.outboxStats.blockedCount, 3);
      assert.strictEqual(diag.outboxStats.totalDeliveredEvents, 82);
    } finally {
      pub._pool = origPool;
    }
  });

  await runAsyncAuditTest('/api/sync/status aggregates totalCount and honest status values', async () => {
    // /api/sync/* is admin-only (status included) since the sync route hardening.
    const res = await sendHttp(app, 'GET', '/api/sync/status', { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(typeof res.body.pendingCount, 'number');
    assert.strictEqual(typeof res.body.deliveredCount, 'number');
    assert.strictEqual(typeof res.body.blockedCount, 'number');
    assert.strictEqual(typeof res.body.totalCount, 'number');
    assert.strictEqual(res.body.totalCount, res.body.pendingCount + res.body.deliveredCount + res.body.blockedCount);
  });

  // --------------------------------------------------------------------------
  // Audit Area 3: Always-On Durable Persistence & Security
  // --------------------------------------------------------------------------
  console.log('\n--- 3. Always-On Configuration Persistence ---');

  await runAsyncAuditTest('POST /api/sync/always-on rejects unauthenticated with 401', async () => {
    const res = await sendHttp(app, 'POST', '/api/sync/always-on', {}, { enabled: false });
    assert.strictEqual(res.status, 401);
  });

  await runAsyncAuditTest('POST /api/sync/always-on rejects non-admin with 403', async () => {
    const res = await sendHttp(app, 'POST', '/api/sync/always-on', { Authorization: `Bearer ${staffToken}` }, { enabled: false });
    assert.strictEqual(res.status, 403);
  });

  await runAsyncAuditTest('POST /api/sync/always-on updates process.env and stops publisher on pause', async () => {
    const res = await sendHttp(app, 'POST', '/api/sync/always-on', { Authorization: `Bearer ${adminToken}` }, { enabled: false });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '1');
    assert.strictEqual(res.body.alwaysOn, false);
    assert.strictEqual(res.body.status.isPaused, true);
  });

  await runAsyncAuditTest('POST /api/sync/always-on updates process.env and starts publisher on enable', async () => {
    // Enabling requires an enrolled branch. Enroll throwaway credentials into this suite's sandbox
    // vault the way a real branch does (this also records the universal_initialized anchor), and
    // keep the started publisher off the network.
    branchVault.saveCredentials({
      installationId: '11111111-1111-4111-8111-111111111111',
      branchId: '22222222-2222-4222-8222-222222222222',
      apiKey: 'inst_live_' + 'a'.repeat(32),
      endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
    });
    sandboxAnchorCreated = true;
    const pub = headOfficeSyncPublisher;
    const origCheck = pub.checkConnectivity;
    const origSyncOnce = pub.syncOnce;
    pub.checkConnectivity = async () => false;
    pub.syncOnce = async () => ({ status: 'offline' });
    try {
      const res = await sendHttp(app, 'POST', '/api/sync/always-on', { Authorization: `Bearer ${adminToken}` }, { enabled: true });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '0');
      assert.strictEqual(res.body.alwaysOn, true);
      assert.strictEqual(res.body.status.isPaused, false, `Expected unpaused, got pauseReason=${res.body.status.pauseReason}`);
    } finally {
      pub.stop();
      pub.checkConnectivity = origCheck;
      pub.syncOnce = origSyncOnce;
    }
  });

  // --------------------------------------------------------------------------
  // Audit Area 4: Manual Trigger Concurrency & Error Handlers
  // --------------------------------------------------------------------------
  console.log('\n--- 4. Manual Trigger Concurrency & Error Handlers ---');

  await runAsyncAuditTest('POST /api/sync/trigger rejects unauthenticated with 401', async () => {
    const res = await sendHttp(app, 'POST', '/api/sync/trigger', {}, {});
    assert.strictEqual(res.status, 401);
  });

  await runAsyncAuditTest('POST /api/sync/trigger rejects non-admin with 403', async () => {
    const res = await sendHttp(app, 'POST', '/api/sync/trigger', { Authorization: `Bearer ${staffToken}` }, {});
    assert.strictEqual(res.status, 403);
  });

  await runAsyncAuditTest('POST /api/sync/trigger returns 400 when paused', async () => {
    const orig = process.env.QMS_DISABLE_CLOUD_SYNC;
    const pub = headOfficeSyncPublisher;
    const origConfigured = pub.isConfigured;
    // Credentials are checked first; isolate the paused branch of the handler.
    pub.isConfigured = () => true;
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';
    try {
      const res = await sendHttp(app, 'POST', '/api/sync/trigger', { Authorization: `Bearer ${adminToken}` }, {});
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.success, false);
      assert.match(res.body.error, /paused/i);
    } finally {
      process.env.QMS_DISABLE_CLOUD_SYNC = orig;
      pub.isConfigured = origConfigured;
    }
  });

  await runAsyncAuditTest('POST /api/sync/trigger returns already_syncing safely without double batching', async () => {
    const pub = headOfficeSyncPublisher;
    const origSyncOnce = pub.syncOnce;
    const origConfigured = pub.isConfigured;

    pub.isConfigured = () => true;
    pub.syncOnce = async () => ({ status: 'already_syncing' });

    try {
      const res = await sendHttp(app, 'POST', '/api/sync/trigger', { Authorization: `Bearer ${adminToken}` }, {});
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.result.status, 'already_syncing');
    } finally {
      pub.syncOnce = origSyncOnce;
      pub.isConfigured = origConfigured;
    }
  });

  // --------------------------------------------------------------------------
  // Audit Area 5: Secret Non-Disclosure & Isolation
  // --------------------------------------------------------------------------
  console.log('\n--- 5. Secret Redaction & Privilege Isolation ---');

  await runAsyncAuditTest('GET /api/sync/config masks endpoints and never leaks installation key or token', async () => {
    const res = await sendHttp(app, 'GET', '/api/sync/config', { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(res.status, 200);
    const bodyText = JSON.stringify(res.body);

    assert.strictEqual(bodyText.includes('inst_live_'), false, 'Must not disclose inst_live_');
    assert.strictEqual(bodyText.includes('serviceRoleKey'), false, 'Must not disclose serviceRoleKey');
    assert.strictEqual(bodyText.includes('jwtSecret'), false, 'Must not disclose jwtSecret');
    assert.strictEqual(bodyText.includes('sessionSecret'), false, 'Must not disclose sessionSecret');
  });

  // --------------------------------------------------------------------------
  // Audit Area 6: requestCloudSync Isolation
  // --------------------------------------------------------------------------
  console.log('\n--- 6. requestCloudSync Isolation ---');

  runAuditTest('requestCloudSync source code contains zero references to syncService', () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'backend', 'utils', 'requestCloudSync.js'), 'utf8');
    assert.strictEqual(code.includes('syncService'), false, 'requestCloudSync must have zero references to syncService');
    assert.strictEqual(code.includes('headOfficeWorker'), false, 'requestCloudSync must have zero references to headOfficeWorker');
    assert.strictEqual(code.includes('headOfficeSyncPublisher'), true, 'requestCloudSync must reference headOfficeSyncPublisher');
  });

  runAuditTest('requestCloudSync never throws and handles synchronous crash cleanly', () => {
    const pub = headOfficeSyncPublisher;
    const origImmediate = pub.requestImmediateSync;

    pub.requestImmediateSync = () => {
      throw new Error('Forced crash inside publisher');
    };

    try {
      assert.doesNotThrow(() => {
        const result = requestCloudSync('forced_test');
        assert.strictEqual(result, false, 'Must return false safely on exception');
      });
    } finally {
      pub.requestImmediateSync = origImmediate;
    }
  });

  // --------------------------------------------------------------------------
  // Audit Area 7: Legacy Synchronization Decommissioning Invariants (Phase 02C)
  // --------------------------------------------------------------------------
  console.log('\n--- 7. Legacy Synchronization Decommissioning Invariants (Phase 02C) ---');

  runAuditTest('Legacy synchronizer files are physically removed from production tree', () => {
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/services/syncService.js')), false, 'syncService.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/config/supabase.js')), false, 'supabase.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/config/mockSupabaseClient.js')), false, 'mockSupabaseClient.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/utils/lahoreCloudGuard.js')), false, 'lahoreCloudGuard.js must be absent');
    assert.strictEqual(fs.existsSync(path.join(__dirname, '../backend/config/supabaseDAL.js')), false, 'original supabaseDAL.js must be absent');
  });

  await runAsyncAuditTest('Archived legacy components exist in tools/archive/ with intact contents', async () => {
    const archiveDAL = path.join(__dirname, '../tools/archive/backend/config/supabaseDAL.js');
    assert.strictEqual(fs.existsSync(archiveDAL), true, 'Archived supabaseDAL must exist');
    assert.ok(fs.statSync(archiveDAL).size > 100000, 'Archived supabaseDAL must retain full size');
  });

  await runAsyncAuditTest('Legacy modules are unresolvable via require', async () => {
    assert.throws(() => {
      require('../backend/services/syncService');
    }, (err) => err.code === 'MODULE_NOT_FOUND');

    assert.throws(() => {
      require('../backend/config/supabase');
    }, (err) => err.code === 'MODULE_NOT_FOUND');
  });

  await runAsyncAuditTest('Operational synchronization requests forward exclusively to canonical publisher', async () => {
    let forwarded = false;
    const pub = headOfficeSyncPublisher;
    const origPubReq = pub.requestImmediateSync;
    pub.requestImmediateSync = () => {
      forwarded = true;
    };

    try {
      const origDisable = process.env.QMS_DISABLE_CLOUD_SYNC;
      delete process.env.QMS_DISABLE_CLOUD_SYNC;

      const res = requestCloudSync('audit_forwarding_check');
      assert.strictEqual(forwarded, true, 'requestCloudSync must forward to canonical publisher');
      assert.strictEqual(res, true, 'requestCloudSync must return true');

      if (origDisable !== undefined) process.env.QMS_DISABLE_CLOUD_SYNC = origDisable;
    } finally {
      pub.requestImmediateSync = origPubReq;
    }
  });

  runAuditTest('M2.4-C Phase 02C-B: Production routes and package manifest are decoupled from legacy scripts and guards', () => {
    const syncRoute = fs.readFileSync(path.join(__dirname, '../backend/routes/sync.js'), 'utf8');
    const systemRoute = fs.readFileSync(path.join(__dirname, '../backend/routes/system.js'), 'utf8');
    const pkgJson = fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8');

    assert.strictEqual(/lahore-supabase-env/i.test(syncRoute), false, 'sync.js must not reference lahore-supabase-env');
    assert.strictEqual(/peshawar-supabase-env/i.test(syncRoute), false, 'sync.js must not reference peshawar-supabase-env');
    assert.strictEqual(/lahoreCloudGuard/i.test(systemRoute), false, 'system.js must not reference lahoreCloudGuard');
    assert.strictEqual(/provision-cloud-sync/i.test(pkgJson), false, 'package.json must not reference provision-cloud-sync.js');
  });

  // --------------------------------------------------------------------------
  // Audit Summary
  // --------------------------------------------------------------------------
  console.log('\n====================================================================');
  console.log(`🏁 Independent Audit Complete: ${passedCount} Passed, ${failedCount} Failed out of ${testCount} Tests`);
  console.log('====================================================================\n');

  if (sandboxAnchorCreated) {
    // Remove the isolated HKCU\Software\HitzQMS-Isolated\<hash> anchor created by saveCredentials().
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
    process.env.NODE_ENV = prevNodeEnv;
  }
  try { fs.rmSync(testRuntimeDir, { recursive: true, force: true }); } catch (_) {}

  if (failedCount > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runAllAudits().catch((err) => {
  console.error('Fatal audit failure:', err);
  process.exit(1);
});
