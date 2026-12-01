/**
 * Head Office Safety & Freshness Verification Suite
 *
 * Verifies:
 * 1. Startup Guard & Complete Database Isolation: Refuses to run against production 'hospital_qms'.
 * 2. Honest "Connected" status based strictly on recent Head Office acknowledgements (<180s).
 * 3. Destination-change safety: In-flight requests cannot revive status or store credentials.
 * 4. Hardened Redirect Protection:
 *    - Rejects cross-origin redirects on POST requests (prevents leaking body payloads/pairing tokens).
 *    - Rejects cross-origin redirects on authenticated requests (prevents leaking credentials).
 *    - Allows same-origin redirects to follow normally.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const http = require('http');

const {
  setupIsolatedTestDatabase,
  teardownIsolatedTestDatabase,
  assertStartupGuard
} = require('./testDatabaseIsolation');

async function runTests() {
  console.log('🧪 Starting Head Office Safety & Freshness Verification Suite...\n');

  // STEP 1: Provision isolated test database ('hospital_qms_test') and credentials
  const setupInfo = await setupIsolatedTestDatabase();

  const localPgPool = require('../backend/config/localPgPool');
  const localDAL = require('../backend/config/localDAL');
  const headOfficeWorker = require('../backend/services/headOfficeWorker');
  const headOfficeClient = require('../backend/services/headOfficeClient');

  await localPgPool.initialize();

  // Startup Guard: verify active database is hospital_qms_test and NOT hospital_qms
  await assertStartupGuard(localPgPool.pool);

  try {
    // =========================================================================
    // Test Group 1: Honest "Connected" Status Logic
    // =========================================================================
    console.log('\n--- Test Group 1: Honest "Connected" Status Logic ---');

    // 1.1: Disabled
    assert.strictEqual(
      headOfficeWorker.computeStatus({ enabled: false, serviceUrl: 'https://ho.test' }),
      'disabled',
      'Disabled config must return "disabled"'
    );

    // 1.2: Not configured
    assert.strictEqual(
      headOfficeWorker.computeStatus({ enabled: true, serviceUrl: '' }),
      'not_configured',
      'Empty URL must return "not_configured"'
    );

    // 1.3: Pending approval
    assert.strictEqual(
      headOfficeWorker.computeStatus({ enabled: true, serviceUrl: 'https://ho.test', pairingStatus: 'pending' }),
      'pending_approval',
      'Pending pairing must return "pending_approval"'
    );

    // 1.4: Paired but NO credentials in memory/disk → error
    headOfficeWorker._credentials = null;
    assert.strictEqual(
      headOfficeWorker.computeStatus({ enabled: true, serviceUrl: 'https://ho.test', pairingStatus: 'paired' }),
      'error',
      'Paired status without credentials must return "error"'
    );

    // Mock worker credentials for testing computeStatus
    headOfficeWorker._credentials = { branchApiKey: 'test_sec_token_123', serviceUrl: 'https://ho.test' };

    // 1.5: Paired with credentials, but MISSING lastSyncAt (never acknowledged)
    assert.strictEqual(
      headOfficeWorker.computeStatus({
        enabled: true,
        serviceUrl: 'https://ho.test',
        pairingStatus: 'paired',
        lastSyncAt: null,
        lastError: null
      }),
      'reconnecting',
      'Missing acknowledgement must return "reconnecting" (credentials alone do NOT prove connection)'
    );

    // 1.6: Paired with credentials, but EXPIRED lastSyncAt (>3 minutes old)
    const now = Date.now();
    const fiveMinutesAgo = new Date(now - 5 * 60 * 1000).toISOString();
    assert.strictEqual(
      headOfficeWorker.computeStatus({
        enabled: true,
        serviceUrl: 'https://ho.test',
        pairingStatus: 'paired',
        lastSyncAt: fiveMinutesAgo,
        lastError: null
      }, now),
      'reconnecting',
      'Expired acknowledgement (>3m old) must return "reconnecting", NOT green "connected"'
    );

    // 1.7: Paired with credentials, RECENT lastSyncAt (45 seconds old)
    const fortyFiveSecondsAgo = new Date(now - 45 * 1000).toISOString();
    assert.strictEqual(
      headOfficeWorker.computeStatus({
        enabled: true,
        serviceUrl: 'https://ho.test',
        pairingStatus: 'paired',
        lastSyncAt: fortyFiveSecondsAgo,
        lastError: null
      }, now),
      'connected',
      'Recent acknowledgement (<3m old) without error must return "connected"'
    );

    // 1.8: Paired with credentials, recent lastSyncAt, but has lastError
    assert.strictEqual(
      headOfficeWorker.computeStatus({
        enabled: true,
        serviceUrl: 'https://ho.test',
        pairingStatus: 'paired',
        lastSyncAt: fortyFiveSecondsAgo,
        lastError: 'ETIMEDOUT: Connection lost'
      }, now),
      'reconnecting',
      'Config with lastError must return "reconnecting" even if previously acknowledged'
    );

    // 1.9: pairingStatus error
    assert.strictEqual(
      headOfficeWorker.computeStatus({
        enabled: true,
        serviceUrl: 'https://ho.test',
        pairingStatus: 'error',
        lastError: 'Credentials revoked'
      }, now),
      'error',
      'pairingStatus error must return "error"'
    );

    // 1.10: pendingRecords — connected = 0, reconnecting = 1
    assert.strictEqual(
      headOfficeWorker.computePendingRecords({
        enabled: true,
        serviceUrl: 'https://ho.test',
        pairingStatus: 'paired',
        lastSyncAt: fortyFiveSecondsAgo,
        lastError: null
      }, now),
      0
    );
    assert.strictEqual(
      headOfficeWorker.computePendingRecords({
        enabled: true,
        serviceUrl: 'https://ho.test',
        pairingStatus: 'paired',
        lastSyncAt: null,
        lastError: null
      }, now),
      1
    );

    console.log('✅ Point 2 (Honest "Connected" status) passed all assertions.');

    // =========================================================================
    // Test Group 2: Destination-Change Safety & In-Flight Race Guards
    // =========================================================================
    console.log('\n--- Test Group 2: Destination-Change Safety & In-Flight Race Guards ---');

    headOfficeWorker.clearCredentials();

    // Set up test database state inside isolated test database
    await localDAL.upsertHeadOfficeConfig({
      enabled: true,
      serviceUrl: 'https://old-server.hospital.org',
      displayName: 'Test Hospital',
      pairingStatus: 'pending',
      pairingCode: 'OLD-PAIR-CODE',
      pairingToken: 'old-poll-token',
      lastSyncAt: null,
      lastError: null
    });

    // 2.1: In-flight pairing poll race condition
    let resolvePoll;
    const pollPromise = new Promise(resolve => { resolvePoll = resolve; });
    const origPollPairingStatus = headOfficeClient.pollPairingStatus;
    headOfficeClient.pollPairingStatus = async () => pollPromise;

    const oldConfig = await localDAL.getHeadOfficeConfig();
    const pollExecution = headOfficeWorker._pollPairing(oldConfig);

    // While poll is in-flight, user changes URL to new server!
    headOfficeWorker.invalidateInFlight('url_changed');
    headOfficeWorker.clearCredentials();
    await localDAL.upsertHeadOfficeConfig({
      serviceUrl: 'https://new-server.hospital.org',
      pairingStatus: 'unpaired',
      pairingCode: null,
      pairingToken: null,
      lastError: 'Server URL changed. Fresh pairing required.'
    });

    // Now old server poll returns "approved" with old credentials!
    resolvePoll({
      status: 'approved',
      credentials: {
        branchApiKey: 'stale-old-api-key',
        organizationId: 'org-old',
        branchId: oldConfig.branchUuid,
        issuedAt: new Date().toISOString()
      }
    });

    await pollExecution;

    // Verify: Old credentials were NOT saved, and pairingStatus was NOT revived to 'paired'
    const postRaceConfig = await localDAL.getHeadOfficeConfig();
    assert.strictEqual(
      postRaceConfig.serviceUrl,
      'https://new-server.hospital.org',
      'Service URL must remain the new URL'
    );
    assert.strictEqual(
      postRaceConfig.pairingStatus,
      'unpaired',
      'pairingStatus must NOT be revived to "paired" by old in-flight poll'
    );
    assert.strictEqual(
      headOfficeWorker.hasCredentials(),
      false,
      'Old credentials must NOT be saved into memory or disk'
    );
    console.log('✅ 2.1: In-flight pairing poll cannot restore credentials or revive status after URL change.');

    // 2.2: In-flight metrics snapshot race condition on Disconnect
    headOfficeWorker.saveCredentials({
      branchApiKey: 'active-api-key',
      serviceUrl: 'https://new-server.hospital.org'
    });
    await localDAL.upsertHeadOfficeConfig({
      serviceUrl: 'https://new-server.hospital.org',
      pairingStatus: 'paired',
      lastSyncAt: null,
      lastError: null
    });

    let resolveSnapshot;
    const snapshotPromise = new Promise(resolve => { resolveSnapshot = resolve; });
    const origSendSnapshot = headOfficeClient.sendMetricsSnapshot;
    headOfficeClient.sendMetricsSnapshot = async () => snapshotPromise;

    const currentPairedConfig = await localDAL.getHeadOfficeConfig();
    const snapshotExecution = headOfficeWorker._sendSnapshot(currentPairedConfig);

    // User clicks "Disconnect" while snapshot is in-flight!
    const disconnectResult = await headOfficeWorker.disconnect();
    assert.strictEqual(disconnectResult.success, true);

    // Now old snapshot request returns success acknowledgement
    const oldAckTimestamp = new Date(Date.now() - 60000).toISOString();
    resolveSnapshot({
      acknowledgedAt: oldAckTimestamp,
      snapshotId: 'snap-123'
    });

    await snapshotExecution;

    // Verify: lastSyncAt was NOT overwritten with old acknowledgement, pairingStatus remains unpaired
    const configAfterDisconnect = await localDAL.getHeadOfficeConfig();
    assert.strictEqual(
      configAfterDisconnect.pairingStatus,
      'unpaired',
      'Status must remain "unpaired" after disconnect'
    );
    assert.strictEqual(
      configAfterDisconnect.lastSyncAt,
      null,
      'lastSyncAt must remain null (not revived by in-flight snapshot acknowledgement)'
    );
    assert.strictEqual(
      headOfficeWorker.hasCredentials(),
      false,
      'Credentials must remain completely removed'
    );
    console.log('✅ 2.2: In-flight metrics snapshot cannot update lastSyncAt or status after disconnect.');

    // Restore client methods
    headOfficeClient.pollPairingStatus = origPollPairingStatus;
    headOfficeClient.sendMetricsSnapshot = origSendSnapshot;

    // =========================================================================
    // Test Group 3: Hardened Redirect Protection (Reject Cross-Origin Redirects)
    // =========================================================================
    console.log('\n--- Test Group 3: Hardened Redirect Protection (Reject Cross-Origin) ---');

    let server2Received = null;
    const server2 = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        server2Received = { headers: req.headers, body: raw };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      });
    });
    await new Promise(r => server2.listen(9894, '127.0.0.1', r));

    const server1 = http.createServer((req, res) => {
      // 307 preserves method and body
      res.writeHead(307, { 'Location': 'http://127.0.0.1:9894/api/target' });
      res.end();
    });
    await new Promise(r => server1.listen(9893, '127.0.0.1', r));

    try {
      // 3.1: Cross-origin redirect on sensitive POST with body MUST BE REJECTED
      let postRedirectError = null;
      try {
        await headOfficeClient._request('POST', 'http://127.0.0.1:9893/api/pairing/status', {
          body: { branchUuid: 'test-uuid', pairingToken: 'SECRET_PAIRING_TOKEN_ABC' }
        });
      } catch (err) {
        postRedirectError = err;
      }

      assert(postRedirectError !== null, 'Cross-origin redirect on POST with body must throw error');
      assert(/cross-origin redirect rejected/i.test(postRedirectError.message), `Expected rejection error, got: ${postRedirectError.message}`);
      assert.strictEqual(server2Received, null, 'Server 2 must NEVER receive the sensitive request body containing pairing tokens');
      console.log('✅ 3.1: Cross-origin redirect on POST rejected — secret pairing token body was NOT forwarded.');

      // 3.2: Cross-origin redirect on authenticated request MUST BE REJECTED
      let authRedirectError = null;
      try {
        await headOfficeClient._request('GET', 'http://127.0.0.1:9893/api/branches/metrics', {
          headers: { 'Authorization': 'Bearer secret_api_key_123' }
        });
      } catch (err) {
        authRedirectError = err;
      }

      assert(authRedirectError !== null, 'Cross-origin redirect on request with Authorization header must throw error');
      assert(/cross-origin redirect rejected/i.test(authRedirectError.message), `Expected rejection error, got: ${authRedirectError.message}`);
      console.log('✅ 3.2: Cross-origin redirect on authenticated request rejected — Authorization header was NOT forwarded.');

      // 3.3: Same-origin redirect follows safely
      const serverSameOrigin = http.createServer((req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { 'Location': '/destination' });
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, path: req.url }));
        }
      });
      await new Promise(r => serverSameOrigin.listen(9895, '127.0.0.1', r));

      try {
        const sameRes = await headOfficeClient._request('GET', 'http://127.0.0.1:9895/redirect');
        assert.strictEqual(sameRes.statusCode, 200);
        assert.strictEqual(sameRes.data.path, '/destination');
        console.log('✅ 3.3: Same-origin redirect followed safely.');
      } finally {
        await new Promise(r => serverSameOrigin.close(r));
      }

    } finally {
      await new Promise(r => server1.close(r));
      await new Promise(r => server2.close(r));
    }

    console.log('\n🎉 ALL SAFETY, FRESHNESS & REDIRECT REJECTION TESTS PASSED!');
  } finally {
    // Teardown isolated test database and clean scratch credentials
    await teardownIsolatedTestDatabase(setupInfo);
  }

  process.exit(0);
}

runTests().catch(err => {
  console.error('\n❌ Test failure:', err);
  process.exit(1);
});
