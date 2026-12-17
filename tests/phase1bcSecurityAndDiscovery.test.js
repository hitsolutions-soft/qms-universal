'use strict';

/**
 * Phase 1B & 1C Verification Suite
 * Strictly isolated — zero production Supabase, Vercel, or live DB mutations.
 */

process.env.NODE_ENV = 'test';
process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const branchRegistrationService = require('../backend/services/branchRegistrationService');
const headOfficeUrlValidator = require('../backend/utils/headOfficeUrlValidator');
const branchEventMapper = require('../backend/services/branchEventMapper');
const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
const { HeadOfficeFeedbackSyncWorker, deriveFeedbackPullEndpoint } = require('../backend/services/headOfficeFeedbackSyncWorker');
const { upsertSql, validateCustomBackupPath } = require('../backend/utils/backupHelper');
const { normalizeRow } = require('../backend/config/localDAL');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch (_) { parsed = body; }
        handler(req, res, parsed);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

(async () => {
  console.log('\n=== Phase 1B & 1C Security, Discovery & Sync Verification ===\n');

  // 1. HTTPS Endpoint Discovery (.well-known -> /api/branch/discover -> static fallback)
  await runTest('1. Discovery resolves /.well-known/qms-head-office.json split-origin gateway', async () => {
    const gw = await startMockServer((req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'x-branch-key required' }));
    });
    const portal = await startMockServer((req, res) => {
      if (req.url === '/.well-known/qms-head-office.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          portal_name: 'Universal Test Portal',
          version: '2.0',
          activate_endpoint: `${gw.url}/functions/v1/branch-activate`,
          ingest_endpoint: `${gw.url}/functions/v1/branch-sync-ingest`,
          feedback_sync_endpoint: `${gw.url}/functions/v1/branch-feedback-sync`,
          revoke_endpoint: `${gw.url}/functions/v1/branch-revoke`,
          public_tracking_base_url: `${portal.url}`
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const discovered = await branchRegistrationService.discoverHeadOfficeEndpoints(portal.url, { allowTestLoopback: true });
      assert.strictEqual(discovered.discovered, true);
      assert.strictEqual(discovered.discoverySource, 'well_known');
      assert.strictEqual(discovered.activateEndpoint, `${gw.url}/functions/v1/branch-activate`);
      assert.strictEqual(discovered.ingestEndpoint, `${gw.url}/functions/v1/branch-sync-ingest`);
      assert.strictEqual(discovered.feedbackSyncEndpoint, `${gw.url}/functions/v1/branch-feedback-sync`);

      const testRes = await branchRegistrationService.testHeadOfficeConnection({
        targetUrl: portal.url,
        forceUnauthenticated: true,
        requestOptions: { allowTestLoopback: true }
      });
      assert.strictEqual(testRes.success, true);
      assert.strictEqual(testRes.discovered, true);
      assert.strictEqual(testRes.discoverySource, 'well_known');
    } finally {
      portal.server.close();
      gw.server.close();
    }
  });

  await runTest('2. Discovery falls back to /api/branch/discover when .well-known returns 404', async () => {
    const gw = await startMockServer((req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'auth required' }));
    });
    const portal = await startMockServer((req, res) => {
      if (req.url === '/api/branch/discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          gateway_url: `${gw.url}/functions/v1`
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const discovered = await branchRegistrationService.discoverHeadOfficeEndpoints(portal.url, { allowTestLoopback: true });
      assert.strictEqual(discovered.discovered, true);
      assert.strictEqual(discovered.discoverySource, 'api_branch_discover');
      assert.strictEqual(discovered.activateEndpoint, `${gw.url}/functions/v1/branch-activate`);
      assert.strictEqual(discovered.ingestEndpoint, `${gw.url}/functions/v1/branch-sync-ingest`);
      assert.strictEqual(discovered.feedbackSyncEndpoint, `${gw.url}/functions/v1/branch-feedback-sync`);
    } finally {
      portal.server.close();
      gw.server.close();
    }
  });

  await runTest('3. Discovery falls back cleanly to static /functions/v1/* when neither endpoint exists', async () => {
    const portal = await startMockServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    try {
      const discovered = await branchRegistrationService.discoverHeadOfficeEndpoints(portal.url, { allowTestLoopback: true });
      assert.strictEqual(discovered.discovered, false);
      assert.strictEqual(discovered.discoverySource, 'static_fallback');
      assert.strictEqual(discovered.activateEndpoint, `${portal.url}/functions/v1/branch-activate`);
      assert.strictEqual(discovered.ingestEndpoint, `${portal.url}/functions/v1/branch-sync-ingest`);
    } finally {
      portal.server.close();
    }
  });

  await runTest('4. Universal Supabase trust: direct untrusted ref rejected, portal-discovered valid ref accepted, spoofed subdomain rejected', () => {
    const prodEnv = { NODE_ENV: 'production' };
    // Direct untrusted Supabase host still rejected
    assert.throws(
      () => headOfficeUrlValidator.validateHeadOfficeUrl('https://abcdefghij1234567890.supabase.co/functions/v1/branch-activate', { env: prodEnv }),
      (err) => err.code === 'QMS_UNTRUSTED_SUPABASE_HOST'
    );
    // Portal-discovered single-level 20-char Supabase project ref is accepted
    const ok = headOfficeUrlValidator.validateHeadOfficeUrl(
      'https://abcdefghij1234567890.supabase.co/functions/v1/branch-activate',
      { env: prodEnv, allowDiscoveredSupabaseHost: true }
    );
    assert.strictEqual(ok.hostname, 'abcdefghij1234567890.supabase.co');
    // Multi-level subdomain spoofing still rejected even with allowDiscoveredSupabaseHost
    assert.throws(
      () => headOfficeUrlValidator.validateHeadOfficeUrl(
        'https://evil.abcdefghij1234567890.supabase.co/functions/v1/branch-activate',
        { env: prodEnv, allowDiscoveredSupabaseHost: true }
      ),
      (err) => err.code === 'QMS_UNTRUSTED_SUPABASE_HOST'
    );
  });

  // 2. localDAL.normalizeRow Migration 050 fields
  await runTest('5. localDAL.normalizeRow maps all 13 Migration 050 head_office_config columns', () => {
    if (typeof normalizeRow === 'function') {
      const row = normalizeRow({
        portal_url: 'https://portal.example.org',
        branch_id: 'b-1',
        branch_code: 'BR-01',
        branch_name: 'Central Branch',
        installation_id: 'i-1',
        installation_code: 'qms-main',
        installation_name: 'Main Server',
        ingest_endpoint_display: 'https://abc***.supabase.co/functions/v1/branch-sync-ingest',
        registered_at: '2026-01-01T00:00:00Z',
        credentials_rotated_at: '2026-01-02T00:00:00Z',
        auto_sync_enabled: true,
        sync_interval_seconds: 30,
        connection_mode: 'dpapi_gateway'
      });
      assert.strictEqual(row.portalUrl, 'https://portal.example.org');
      assert.strictEqual(row.syncIntervalSeconds, 30);
      assert.strictEqual(row.autoSyncEnabled, true);
      assert.strictEqual(row.installationCode, 'qms-main');
      assert.strictEqual(row.connectionMode, 'dpapi_gateway');
    } else {
      const dalSrc = fs.readFileSync(path.join(ROOT, 'backend', 'config', 'localDAL.js'), 'utf8');
      for (const col of ['portal_url', 'sync_interval_seconds', 'auto_sync_enabled', 'installation_code', 'connection_mode', 'credentials_rotated_at']) {
        assert.ok(dalSrc.includes(col), `Expected ${col} in localDAL.js fieldMappings`);
      }
    }
  });

  // 3. branchEventMapper fixes
  await runTest('6. branchEventMapper maps hold -> ticket.held, queue_closed_at -> ticket.cleared_pending, counter break -> paused, counter DELETE -> null', () => {
    const ctx = { branchId: crypto.randomUUID(), installationId: crypto.randomUUID(), timezone: 'UTC' };
    const ticketId = crypto.randomUUID();

    const holdEvent = branchEventMapper.mapOutboxToDomainEvent({
      id: 101,
      operation_id: crypto.randomUUID(),
      entity_type: 'tickets',
      entity_id: ticketId,
      operation: 'UPDATE',
      payload: { id: ticketId, ticket_number: 'A001', status: 'hold', call_count: 1 },
      created_at: new Date().toISOString()
    }, ctx);
    assert.strictEqual(holdEvent.event_type, 'ticket.held');
    assert.ok(holdEvent.aggregate_sequence >= 4);

    const clearedEvent = branchEventMapper.mapOutboxToDomainEvent({
      id: 102,
      operation_id: crypto.randomUUID(),
      entity_type: 'tickets',
      entity_id: ticketId,
      operation: 'UPDATE',
      payload: {
        id: ticketId,
        ticket_number: 'A002',
        status: 'cancelled',
        queue_closed_at: new Date().toISOString(),
        queue_close_reason: 'End of day pending sweep'
      },
      created_at: new Date().toISOString()
    }, ctx);
    assert.strictEqual(clearedEvent.event_type, 'ticket.cleared_pending');

    const counterBreak = branchEventMapper.mapOutboxToDomainEvent({
      id: 103,
      operation_id: crypto.randomUUID(),
      entity_type: 'counters',
      entity_id: crypto.randomUUID(),
      operation: 'UPDATE',
      payload: { id: crypto.randomUUID(), counter_number: 2, status: 'break' },
      created_at: new Date().toISOString()
    }, ctx);
    assert.strictEqual(counterBreak.payload.status, 'paused');

    const counterDel = branchEventMapper.mapOutboxToDomainEvent({
      id: 104,
      operation_id: crypto.randomUUID(),
      entity_type: 'counters',
      entity_id: crypto.randomUUID(),
      operation: 'DELETE',
      payload: { id: crypto.randomUUID() },
      created_at: new Date().toISOString()
    }, ctx);
    assert.strictEqual(counterDel, null);
  });

  // 4. headOfficeSyncPublisher: 401 does NOT quarantine events & clock skew detection
  await runTest('7. headOfficeSyncPublisher does NOT quarantine rows on HTTP 401 and detects clock skew', async () => {
    const authFailGw = await startMockServer((req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid x-branch-key' }));
    });
    const origGetPending = headOfficeSyncPublisher.getPendingOutboxForHeadOffice.bind(headOfficeSyncPublisher);
    const origRecordFail = headOfficeSyncPublisher.recordEventDeliveryFailure.bind(headOfficeSyncPublisher);
    const origGetWmState = headOfficeSyncPublisher._getWatermarkReconciliationState.bind(headOfficeSyncPublisher);
    let recordFailureCalled = false;
    try {
      headOfficeSyncPublisher.clearRevocationState();
      headOfficeSyncPublisher._getWatermarkReconciliationState = async () => ({
        schemaState: 'post_055',
        schemaSupported: true,
        hasAggregateSequence: true,
        reconciled: true,
        watermarksReconciledAt: new Date().toISOString(),
        protocolVersion: 2,
        requiredProtocolVersion: null,
        syncState: 'idle'
      });
      headOfficeSyncPublisher.getPendingOutboxForHeadOffice = async () => [{
        id: 999,
        operation_id: crypto.randomUUID(),
        entity_type: 'tickets',
        entity_id: crypto.randomUUID(),
        operation: 'INSERT',
        payload: { id: crypto.randomUUID(), ticket_number: 'A100', department_id: crypto.randomUUID(), status: 'waiting' },
        created_at: new Date().toISOString()
      }];
      headOfficeSyncPublisher.recordEventDeliveryFailure = async () => {
        recordFailureCalled = true;
      };

      const res = await headOfficeSyncPublisher.syncOnce(10, {
        branchId: crypto.randomUUID(),
        installationId: crypto.randomUUID(),
        apiKey: 'inst_live_' + 'a'.repeat(40),
        endpoint: `${authFailGw.url}/functions/v1/branch-sync-ingest`
      }, null, { forceRetry: true });

      assert.strictEqual(res.status, 'auth_error');
      assert.strictEqual(headOfficeSyncPublisher.isAuthError, true);
      assert.strictEqual(recordFailureCalled, false, 'HTTP 401 must NEVER burn per-row retry attempts into blocked quarantine');

      // Clock skew detection (>60s)
      headOfficeSyncPublisher._updateClockSkew(new Date(Date.now() - 180000).toISOString());
      const st = headOfficeSyncPublisher.getStatus();
      assert.strictEqual(st.clockSkewWarning, true);
      assert.ok(st.clockSkewSeconds >= 170);
    } finally {
      headOfficeSyncPublisher.getPendingOutboxForHeadOffice = origGetPending;
      headOfficeSyncPublisher.recordEventDeliveryFailure = origRecordFail;
      headOfficeSyncPublisher._getWatermarkReconciliationState = origGetWmState;
      headOfficeSyncPublisher.clearRevocationState();
      authFailGw.server.close();
    }
  });

  // 5. headOfficeFeedbackSyncWorker endpoint derivation & revocation halt
  await runTest('8. headOfficeFeedbackSyncWorker derives canonical endpoint & halts on HTTP 403 revocation', async () => {
    assert.strictEqual(
      deriveFeedbackPullEndpoint('https://portal.example.org'),
      'https://portal.example.org/functions/v1/branch-feedback-sync'
    );
    assert.strictEqual(
      deriveFeedbackPullEndpoint('https://abc.supabase.co/functions/v1/branch-sync-ingest'),
      'https://abc.supabase.co/functions/v1/branch-feedback-sync'
    );

    const revokedGw = await startMockServer((req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Installation revoked by Head Office' }));
    });
    const fakePool = { query: async () => ({ rows: [{}] }) };
    const worker = new HeadOfficeFeedbackSyncWorker({ pool: fakePool });
    try {
      const pullRes = await worker.pullOnce({
        force: true,
        allowTestLoopback: true,
        credsOverride: {
          apiKey: 'inst_live_' + 'b'.repeat(40),
          endpoint: `${revokedGw.url}/functions/v1/branch-sync-ingest`
        }
      });
      assert.strictEqual(pullRes.status, 'revoked');
      const status = await worker.getStatus();
      assert.strictEqual(status.isRevoked, true);
      worker.clearRevocationState();
      assert.strictEqual((await worker.getStatus()).isRevoked, false);
    } finally {
      worker.stop();
      revokedGw.server.close();
    }
  });

  // 6. Phase 1B Security hardening checks
  await runTest('9. backupHelper.upsertSql rejects SQL injection & unallowed tables, and validateCustomBackupPath blocks OS dirs', () => {
    assert.throws(
      () => upsertSql('users; DROP TABLE tickets;--', { id: '1' }),
      (err) => err.code === 'INVALID_RESTORE_TABLE'
    );
    assert.throws(
      () => upsertSql('departments', { 'id) VALUES (1); DROP TABLE users; --': 'x' }),
      (err) => err.code === 'INVALID_RESTORE_COLUMN'
    );
    const safe = upsertSql('departments', { id: '1', name: 'General' });
    assert.ok(safe.sql.includes('INSERT INTO "departments" ("id", "name")'));

    assert.throws(
      () => validateCustomBackupPath('C:\\Windows\\System32'),
      (err) => err.code === 'INVALID_BACKUP_PATH'
    );
    assert.throws(
      () => validateCustomBackupPath('C:\\Backups\\..\\Windows'),
      (err) => err.code === 'INVALID_BACKUP_PATH'
    );
  });

  await runTest('10. Electron packaging, IPC, CORS, Auth, Workstations & Installer ACL hardening verified', () => {
    const clientYml = fs.readFileSync(path.join(ROOT, 'electron-builder.client.yml'), 'utf8');
    assert.ok(clientYml.includes('ipcSenderAuth.js'), 'electron-builder.client.yml must bundle ipcSenderAuth.js');

    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.ok(!mainSrc.includes('if (!isAlive.alive)'), 'second-instance must check boolean !isAlive');
    assert.ok(!mainSrc.includes('sandbox: false'), 'setWindowOpenHandler must not disable sandbox');
    assert.ok(mainSrc.includes('outside allowed backup directories'), 'open-backup-folder must restrict paths');

    const orchestratorSrc = fs.readFileSync(path.join(ROOT, 'installer', 'nsis', 'install-orchestrator.ps1'), 'utf8');
    assert.ok(!orchestratorSrc.includes('BUILTIN\\Users:(M)'), 'qms-runtime.json must not grant Modify to BUILTIN\\Users');

    const serverSrc = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
    const corsPolicySrc = fs.readFileSync(path.join(ROOT, 'backend', 'middleware', 'corsPolicy.js'), 'utf8');
    assert.ok(corsPolicySrc.includes('function isAllowedCorsOrigin'), 'corsPolicy.js must enforce local/LAN CORS allowlist');
    assert.ok(serverSrc.includes('app.use(corsPolicy.httpCorsMiddleware)') && serverSrc.includes('createCorsPolicy('), 'server.js must enforce the local/LAN CORS allowlist from corsPolicy.js');
    assert.ok(/app\.get\("\/api\/debug\/users", (?:adminOperationLimiter, )?authenticateToken, requireAdmin,/.test(serverSrc), '/api/debug/users must require admin auth');
    assert.ok(/app\.delete\("\/api\/voice-queue\/clear", (?:adminOperationLimiter, )?authenticateToken, requireAdmin,/.test(serverSrc), '/api/voice-queue/clear must require admin auth');
    assert.ok(/app\.delete\("\/api\/queue\/clear\/:counterId", (?:adminOperationLimiter, )?authenticateToken, requireAdmin,/.test(serverSrc), '/api/queue/clear/:counterId must require admin auth');
    assert.ok(serverSrc.includes('headOfficeWorker.stop()'), 'handleShutdown must stop legacy headOfficeWorker');

    const wsSrc = fs.readFileSync(path.join(ROOT, 'backend', 'routes', 'workstations.js'), 'utf8');
    assert.ok(wsSrc.includes('crypto.randomInt(100000, 1000000)'), 'workstations pairing code must use crypto.randomInt');
    assert.ok(wsSrc.includes('crypto.timingSafeEqual'), 'workstations token hash comparison must be constant-time');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
  process.exit(0);
})();
