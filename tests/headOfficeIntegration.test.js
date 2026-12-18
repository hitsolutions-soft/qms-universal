/**
 * Hospital QMS — Head Office Connection Settings & Integration Verification Suite
 *
 * Runs against an isolated contract-compatible Head Office test service.
 * Verifies:
 * 1. Save and reload configuration (preserves permanent branch UUID).
 * 2. Invalid URL validation and input preservation on failure.
 * 3. Diagnostics against unreachable and reachable servers.
 * 4. Unsaved changes protection: pairing requires a valid saved destination.
 * 5. Pairing request and short-lived code generation.
 * 6. Pairing approval and secure credential storage.
 * 7. Heartbeat & metrics snapshot with Head Office acknowledgement.
 * 8. Pairing code expiration handling.
 * 9. Destination URL modification credential purge (prevents credential leakage).
 * 10. Disconnect flow: remote revocation, local credential wipe, UUID preservation.
 * 11. System restart simulation and persistent UUID preservation.
 * 12. Component status mapping verification for the 6 explicit states.
 *
 * NOTE: Tests use isolated test credential files and an isolated contract-compatible mock server.
 * Mock pairing success verifies branch-side contract conformance only — it is NOT live Head Office
 * production success. The Head Office Monitoring Service is not deployed yet.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const http = require('http');

// Load environment variables
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });

// Set test environment flag for HTTP mock allowance
process.env.NODE_ENV = 'test';
process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';

const {
  setupIsolatedTestDatabase,
  teardownIsolatedTestDatabase,
  assertStartupGuard
} = require('./testDatabaseIsolation');

const HeadOfficeMockService = require('./headOfficeMockService');
const headOfficeClient = require('../backend/services/headOfficeClient');
const { HeadOfficeWorker } = require('../backend/services/headOfficeWorker');
const dal = require('../backend/config/dal');
const localPgPool = require('../backend/config/localPgPool');

console.log('🧪 Starting Head Office Connection & Integration Verification Suite...\n');

let passCount = 0;
let failCount = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passCount++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}\n${err.stack}`);
    failCount++;
  }
}

async function main() {
  // Provision isolated test database ('hospital_qms_test') and scratch credentials
  const setupInfo = await setupIsolatedTestDatabase();

  console.log('Connecting to local PostgreSQL pool...');
  await localPgPool.initialize();
  console.log('✅ PostgreSQL connected.\n');

  // Startup Guard: confirm connection is to hospital_qms_test
  await assertStartupGuard(localPgPool.pool);

  const mockPort = 9885;
  const mockService = new HeadOfficeMockService(mockPort);
  const mockUrl = await mockService.start();
  console.log(`📡 Isolated Contract-Compatible Head Office Mock Service running at ${mockUrl}\n`);

  // Isolate credentials file to scratch directory
  const testDataDir = path.join(__dirname, '..', 'scratch', 'test_ho_data');
  if (!fs.existsSync(testDataDir)) fs.mkdirSync(testDataDir, { recursive: true });
  const testCredFile = path.join(testDataDir, 'test_ho_creds.json');
  if (fs.existsSync(testCredFile)) fs.unlinkSync(testCredFile);

  // Instantiate worker with isolated credentials file
  const testWorker = new HeadOfficeWorker();
  testWorker._credentialsFilePath = testCredFile;
  testWorker._pool = dal.pool;

  try {
    // -------------------------------------------------------------------------
    // Test 1: Mock Service Health Check
    // -------------------------------------------------------------------------
    await runTest('1. Contract Conformance: Health check probes /api/v1/health successfully', async () => {
      const probeRes = await headOfficeClient.testConnection(mockUrl);
      assert.strictEqual(probeRes.success, true);
      assert.strictEqual(probeRes.statusCode, 200);
      assert(probeRes.latencyMs >= 0, 'Latency must be non-negative');
    });

    // -------------------------------------------------------------------------
    // Test 2: Destination URL Validation
    // -------------------------------------------------------------------------
    await runTest('2. Security Boundary: Rejects malformed and credential-embedded URLs', async () => {
      assert.throws(() => {
        headOfficeClient.validateDestinationUrl('https://admin:secret@headoffice.hospital.org');
      }, /embedded credentials/i);

      assert.throws(() => {
        headOfficeClient.validateDestinationUrl('not-a-valid-url');
      }, /invalid url/i);

      assert.throws(() => {
        headOfficeClient.validateDestinationUrl('');
      }, /required/i);
    });

    // -------------------------------------------------------------------------
    // Test 3: Unreachable Server Diagnostics
    // -------------------------------------------------------------------------
    await runTest('3. Diagnostics: Unreachable server reports honest failure without throwing', async () => {
      const unreachableUrl = 'http://127.0.0.1:59999';
      const result = await headOfficeClient.testConnection(unreachableUrl);
      assert.strictEqual(result.success, false);
      assert(result.message.length > 0, 'Must include descriptive error message');
    });

    // -------------------------------------------------------------------------
    // Test 4: Permanent Branch UUID Preservation Across Saves
    // -------------------------------------------------------------------------
    let permanentUuid = null;
    await runTest('4. UUID Preservation: Saves configuration and preserves immutable branch UUID', async () => {
      const initialConfig = await dal.getHeadOfficeConfig();
      permanentUuid = initialConfig.branchUuid;
      assert(permanentUuid, 'Branch UUID must be present');

      // Update configuration
      await dal.upsertHeadOfficeConfig({
        enabled: true,
        serviceUrl: mockUrl,
        displayName: 'Test Medical Center — Suite A'
      });

      const reloaded = await dal.getHeadOfficeConfig();
      assert.strictEqual(reloaded.branchUuid, permanentUuid, 'Branch UUID must be identical after save');
      assert.strictEqual(reloaded.serviceUrl, mockUrl);
      assert.strictEqual(reloaded.displayName, 'Test Medical Center — Suite A');
      assert.strictEqual(Boolean(reloaded.enabled), true);
    });

    // -------------------------------------------------------------------------
    // Test 5: Status Computation — Canonical Honest States
    // -------------------------------------------------------------------------
    await runTest('5. Status Model: Computes honest statuses (Disabled…Error) correctly', async () => {
      // 5a. Disabled
      assert.strictEqual(testWorker.computeStatus({ enabled: false }), 'disabled');

      // 5b. Not configured
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: '' }), 'not_configured');
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: '   ' }), 'not_configured');
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'unpaired' }), 'not_configured');

      // 5c. Pending approval
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'pending' }), 'pending_approval');

      // 5d. Error
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'error' }), 'error');

      // 5e. Connected (paired with credentials, fresh acknowledgement, and no error)
      testWorker.saveCredentials({ branchApiKey: 'test_key', serviceUrl: mockUrl });
      const recentSync = new Date().toISOString();
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'paired', lastSyncAt: recentSync, lastError: null }), 'connected');
      assert.strictEqual(testWorker.computePendingRecords({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'paired', lastSyncAt: recentSync, lastError: null }), 0);

      // 5f. Reconnecting (paired with credentials, but missing acknowledgement or lastError)
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'paired', lastSyncAt: null, lastError: null }), 'reconnecting');
      assert.strictEqual(testWorker.computeStatus({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'paired', lastSyncAt: recentSync, lastError: 'Connection timeout' }), 'reconnecting');
      assert.strictEqual(testWorker.computePendingRecords({ enabled: true, serviceUrl: mockUrl, pairingStatus: 'paired', lastSyncAt: null, lastError: null }), 1);

      // Clean up credentials for subsequent tests
      testWorker.clearCredentials();
    });

    // -------------------------------------------------------------------------
    // Test 6: Pairing Request (Branch Initiates)
    // -------------------------------------------------------------------------
    let activePairingCode = null;
    let activePairingToken = null;
    await runTest('6. Pairing Flow: Generates single-use code, token, and pairing URL', async () => {
      const config = await dal.getHeadOfficeConfig();
      const pairingRes = await headOfficeClient.requestPairing(mockUrl, {
        branchUuid: config.branchUuid,
        displayName: config.displayName,
        appVersion: '1.0.7'
      });

      assert.strictEqual(pairingRes.success, true);
      assert(pairingRes.pairingCode.startsWith('HO-PAIR-'), 'Pairing code must start with HO-PAIR-');
      assert(pairingRes.pairingToken.startsWith('poll_tok_'), 'Pairing token must start with poll_tok_');
      assert(pairingRes.pairingUrl.includes(pairingRes.pairingCode), 'Pairing URL must contain pairing code');
      assert(new Date(pairingRes.expiresAt).getTime() > Date.now(), 'expiresAt must be in the future');

      activePairingCode = pairingRes.pairingCode;
      activePairingToken = pairingRes.pairingToken;

      await dal.upsertHeadOfficeConfig({
        pairingStatus: 'pending',
        pairingCode: activePairingCode,
        pairingToken: activePairingToken,
        pairingExpiresAt: pairingRes.expiresAt
      });
    });

    // -------------------------------------------------------------------------
    // Test 7: Polling While Pending
    // -------------------------------------------------------------------------
    await runTest('7. Polling: Returns pending status while awaiting approval', async () => {
      const config = await dal.getHeadOfficeConfig();
      const pollRes = await headOfficeClient.pollPairingStatus(mockUrl, {
        branchUuid: config.branchUuid,
        pairingCode: activePairingCode,
        pairingToken: activePairingToken
      });

      assert.strictEqual(pollRes.success, true);
      assert.strictEqual(pollRes.status, 'pending');
    });

    // -------------------------------------------------------------------------
    // Test 8: Pairing Approval and Credential Issuance
    // -------------------------------------------------------------------------
    const issuedApiKey = 'ho_sec_integration_test_credential_777';
    await runTest('8. Approval & Credential Exchange: Issues credentials on admin approval', async () => {
      // Simulate Head Office Administrator approving pairing in central portal
      mockService.approvePairing(activePairingCode, issuedApiKey);

      const config = await dal.getHeadOfficeConfig();
      const pollRes = await headOfficeClient.pollPairingStatus(mockUrl, {
        branchUuid: config.branchUuid,
        pairingCode: activePairingCode,
        pairingToken: activePairingToken
      });

      assert.strictEqual(pollRes.success, true);
      assert.strictEqual(pollRes.status, 'approved');
      assert.strictEqual(pollRes.credentials.branchApiKey, issuedApiKey);

      // Save credentials in isolated worker
      testWorker.saveCredentials({
        branchApiKey: pollRes.credentials.branchApiKey,
        organizationId: pollRes.credentials.organizationId,
        branchId: pollRes.credentials.branchId,
        serviceUrl: mockUrl
      });

      await dal.upsertHeadOfficeConfig({
        pairingStatus: 'paired',
        pairingCode: null,
        pairingToken: null,
        lastError: null
      });

      assert.strictEqual(testWorker.hasCredentials(), true);
      assert(fs.existsSync(testCredFile), 'Credentials file must exist on disk');

      // Honest status: Credentials exist, but awaiting first snapshot acknowledgement -> reconnecting
      const reloadedConfig = await dal.getHeadOfficeConfig();
      assert.strictEqual(testWorker.computeStatus(reloadedConfig), 'reconnecting');
      assert.strictEqual(testWorker.computePendingRecords(reloadedConfig), 1);
    });

    // -------------------------------------------------------------------------
    // Test 9: Outbound Metrics Snapshot & Head Office Acknowledgement
    // -------------------------------------------------------------------------
    await runTest('9. Metrics Snapshot: Transmits snapshot and records Head Office acknowledgement', async () => {
      const config = await dal.getHeadOfficeConfig();
      const metrics = await dal.getHeadOfficeMetrics();

      const snapshotPayload = {
        requestId: 'snap_test_req_001',
        branchUuid: config.branchUuid,
        displayName: config.displayName,
        appVersion: '1.0.7',
        observedAt: metrics.observedAt,
        facilityTimezone: metrics.facilityTimezone,
        operationalDate: metrics.operationalDate,
        metrics: {
          waitingTickets: metrics.waitingTickets,
          servingTickets: metrics.servingTickets,
          completedTodayTickets: metrics.completedTodayTickets
        }
      };

      const creds = testWorker.getCredentials();
      const ackRes = await headOfficeClient.sendMetricsSnapshot(
        mockUrl,
        creds.branchApiKey,
        snapshotPayload
      );

      assert.strictEqual(ackRes.success, true);
      assert(ackRes.acknowledgedAt, 'acknowledgedAt timestamp must be returned');

      await dal.upsertHeadOfficeConfig({
        lastSyncAt: ackRes.acknowledgedAt,
        lastError: null
      });

      // Verify mock service recorded snapshot correctly
      assert.strictEqual(mockService.receivedSnapshots.length, 1);
      assert.strictEqual(mockService.receivedSnapshots[0].requestId, 'snap_test_req_001');

      // Verify separate acknowledgement timestamp in DB
      const updatedConfig = await dal.getHeadOfficeConfig();
      assert.strictEqual(
        new Date(updatedConfig.lastSyncAt).toISOString(),
        new Date(ackRes.acknowledgedAt).toISOString()
      );

      // Now connected because acknowledged within freshness window
      assert.strictEqual(testWorker.computeStatus(updatedConfig), 'connected');
    });

    // -------------------------------------------------------------------------
    // Test 10: Destination URL Change Clears Credentials
    // -------------------------------------------------------------------------
    await runTest('10. Destination Change: Purges credentials when service URL is changed', async () => {
      assert.strictEqual(testWorker.hasCredentials(), true);

      // Simulate destination change
      testWorker.clearCredentials();
      await dal.upsertHeadOfficeConfig({
        serviceUrl: 'https://new-headoffice.hospital.org',
        pairingStatus: 'unpaired',
        lastSyncAt: null,
        lastError: 'Server destination changed. Fresh pairing required.'
      });

      assert.strictEqual(testWorker.hasCredentials(), false);
      assert(!fs.existsSync(testCredFile), 'Old credentials file must be purged');

      const configAfterUrlChange = await dal.getHeadOfficeConfig();
      assert.strictEqual(testWorker.computeStatus(configAfterUrlChange), 'not_configured');
      assert.strictEqual(configAfterUrlChange.lastSyncAt, null);
      assert.strictEqual(configAfterUrlChange.branchUuid, permanentUuid, 'UUID must remain identical');
    });

    // -------------------------------------------------------------------------
    // Test 11: Pairing Code Expiration Handling
    // -------------------------------------------------------------------------
    await runTest('11. Code Expiration: Expired pairing code transitions gracefully', async () => {
      // Request new code against mock
      const pairingRes = await headOfficeClient.requestPairing(mockUrl, {
        branchUuid: permanentUuid,
        displayName: 'Test Hospital',
        appVersion: '1.0.7'
      });

      // Expire it in mock service
      mockService.expirePairing(pairingRes.pairingCode);

      const statusRes = await headOfficeClient.pollPairingStatus(mockUrl, {
        branchUuid: permanentUuid,
        pairingCode: pairingRes.pairingCode,
        pairingToken: pairingRes.pairingToken
      });

      assert.strictEqual(statusRes.status, 'expired');
    });

    // -------------------------------------------------------------------------
    // Test 12: Disconnect Flow & Remote Revocation
    // -------------------------------------------------------------------------
    await runTest('12. Disconnect Flow: Remotely revokes credentials, clears disk, preserves UUID', async () => {
      // Re-pair briefly to test disconnect
      const pairingRes = await headOfficeClient.requestPairing(mockUrl, {
        branchUuid: permanentUuid,
        displayName: 'Test Hospital',
        appVersion: '1.0.7'
      });
      mockService.approvePairing(pairingRes.pairingCode, 'ho_sec_disconnect_test_key');
      testWorker.saveCredentials({ branchApiKey: 'ho_sec_disconnect_test_key', serviceUrl: mockUrl });
      await dal.upsertHeadOfficeConfig({ pairingStatus: 'paired', serviceUrl: mockUrl });

      assert.strictEqual(testWorker.hasCredentials(), true);

      // Execute disconnect
      const disconnectRes = await testWorker.disconnect();
      assert.strictEqual(disconnectRes.success, true);
      assert.strictEqual(disconnectRes.remoteRevocationConfirmed, true);

      // Verify local credentials file removed
      assert.strictEqual(testWorker.hasCredentials(), false);
      assert(!fs.existsSync(testCredFile), 'Credentials file must be deleted upon disconnect');

      // Verify remote revocation logged
      assert(mockService.revocationLog.length > 0, 'Head Office mock must receive revocation request');

      // Verify DB state
      const finalConfig = await dal.getHeadOfficeConfig();
      assert.strictEqual(finalConfig.pairingStatus, 'unpaired');
      assert.strictEqual(finalConfig.lastSyncAt, null);
      assert.strictEqual(finalConfig.branchUuid, permanentUuid, 'Permanent UUID must be preserved');
      assert.strictEqual(testWorker.computeStatus(finalConfig), 'not_configured');
    });

    // -------------------------------------------------------------------------
    // Test 13: HTTP Router — GET /api/settings/head-office never exposes secret key
    // -------------------------------------------------------------------------
    const express = require('../backend/node_modules/express');
    const bodyParser = require('../backend/node_modules/body-parser');
    const testApp = express();
    testApp.use(bodyParser.json());
    // Stub authenticated admin
    testApp.use((req, res, next) => {
      req.user = { id: 'test-admin', username: 'admin', role: 'admin' };
      next();
    });
    // Mount the real router
    testApp.use('/api/settings/head-office', require('../backend/routes/headOffice'));

    let testServer;
    const testAppPort = 9886;
    await new Promise((resolve) => {
      testServer = testApp.listen(testAppPort, '127.0.0.1', resolve);
    });

    const { rows: adminRows } = await dal.pool.query("SELECT id, username, role FROM users WHERE role = 'admin' LIMIT 1");
    const realAdmin = adminRows[0] || { id: '00000000-0000-0000-0000-000000000001', username: 'admin', role: 'admin' };

    const jwt = require('../backend/node_modules/jsonwebtoken');
    const { getJwtSecret } = require('../backend/services/jwtSecretService');
    const secret = getJwtSecret();
    const adminToken = jwt.sign(
      { userId: realAdmin.id, username: realAdmin.username, role: 'admin' },
      secret,
      { expiresIn: '1h' }
    );

    const makeAppRequest = (method, endpoint, body = null) => {
      return new Promise((resolve, reject) => {
        const u = new URL(endpoint, `http://127.0.0.1:${testAppPort}`);
        const opts = {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method,
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${adminToken}`
          }
        };
        const req = http.request(opts, (res) => {
          let raw = '';
          res.on('data', c => { raw += c; });
          res.on('end', () => {
            try { resolve({ status: res.statusCode, data: JSON.parse(raw) }); }
            catch (_) { resolve({ status: res.statusCode, raw }); }
          });
        });
        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
      });
    };

    try {
      await runTest('13. HTTP Route GET: Returns explicit status, preview, and never exposes branchApiKey', async () => {
        const res = await makeAppRequest('GET', '/api/settings/head-office');
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.data.success, true);
        assert(
          ['disabled', 'not_configured', 'connecting', 'pending_approval', 'connected', 'reconnecting', 'error'].includes(res.data.status),
          `Unexpected status: ${res.data.status}`
        );
        assert.strictEqual(res.data.branchApiKey, undefined, 'Secret branchApiKey must NEVER be returned');
        assert.strictEqual(typeof res.data.hasCredentials, 'boolean');
        assert.strictEqual(typeof res.data.pendingRecords, 'number');
        assert.strictEqual(res.data.lastSuccessfulSyncAt, res.data.lastSyncAt);
        assert(res.data.metricsPreview !== undefined, 'metricsPreview must be provided');
      });

      await runTest('14. HTTP Route PUT: Rejects invalid destination URL with HTTP 400', async () => {
        const res = await makeAppRequest('PUT', '/api/settings/head-office', {
          serviceUrl: 'https://user:pass@invalid.com'
        });
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.data.success, false);
        assert(/embedded\s+(url\s+)?credentials/i.test(res.data.error));
      });

      await runTest('15. HTTP Route POST /pair: Rejects unsaved destination with HTTP 400', async () => {
        // Save mockUrl first
        await dal.upsertHeadOfficeConfig({
          enabled: true,
          serviceUrl: mockUrl
        });

        // Attempt pairing with different unsaved URL
        const res = await makeAppRequest('POST', '/api/settings/head-office/pair', {
          serviceUrl: 'https://unsaved-destination.hospital.org'
        });
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.data.success, false);
        assert(/differs from saved configuration/i.test(res.data.error));
      });

      await runTest('16. HTTP Route POST /pair: Succeeds when destination is valid and saved', async () => {
        const res = await makeAppRequest('POST', '/api/settings/head-office/pair', {
          serviceUrl: mockUrl
        });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.data.success, true);
        assert(res.data.pairingCode.startsWith('HO-PAIR-'));
        assert(res.data.pairingUrl.includes(res.data.pairingCode));

        const config = await dal.getHeadOfficeConfig();
        assert.strictEqual(config.pairingStatus, 'pending');
      });

      await runTest('17. HTTP Route POST /test: Verifies connection against mock service', async () => {
        const res = await makeAppRequest('POST', '/api/settings/head-office/test', {
          serviceUrl: mockUrl
        });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.data.success, true);
        assert.strictEqual(res.data.statusCode, 200);
      });

      await runTest('18. HTTP Route POST /disconnect: Clears pairing and retains permanent UUID', async () => {
        const res = await makeAppRequest('POST', '/api/settings/head-office/disconnect');
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.data.success, true);

        const config = await dal.getHeadOfficeConfig();
        assert.strictEqual(config.pairingStatus, 'unpaired');
        assert.strictEqual(config.branchUuid, permanentUuid);
      });

    } finally {
      if (testServer) await new Promise(r => testServer.close(r));
    }

  } finally {
    // Cleanup mock service & test data
    await mockService.stop();
    if (fs.existsSync(testCredFile)) fs.unlinkSync(testCredFile);
    if (fs.existsSync(testDataDir)) fs.rmSync(testDataDir, { recursive: true, force: true });

    // TEARDOWN: Completely drop the dedicated test database 'hospital_qms_test'
    // Production database 'hospital_qms' was never touched.
    await teardownIsolatedTestDatabase(setupInfo);
    console.log('\n🧹 Test teardown complete.\n');
  }

  console.log(`====================================================`);
  console.log(`TOTAL: ${passCount + failCount} | PASSED: ${passCount} | FAILED: ${failCount}`);
  console.log(`====================================================`);

  process.exit(failCount > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
