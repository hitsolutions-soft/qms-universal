'use strict';

/**
 * ============================================================================
 * QMS Universal — Head Office Connection Settings End-to-End Verification Suite
 * ============================================================================
 *
 * Covers:
 *   T1. Migration 050 & universal metadata persistence (real disposable PostgreSQL)
 *   T2. Authorization (401/403), Mode C Supabase rejection (410), SSRF/HTTPS checks
 *   T3. One-time activation code registration wizard + real Windows DPAPI vault
 *   T4. Test Connection (unauthenticated reachability + authenticated heartbeat)
 *   T5. Offline operation, transactional outbox buffering, retry recovery, ACK & idempotency
 *   T6. Cross-branch data isolation & spoofing rejection
 *   T7. Automatic synchronization toggle & interval persistence
 *   T8. Revocation, suspension & secure credential rotation (key + activation code)
 *   T9. Blocked/quarantined event inspection & targeted requeue (wildcard blocked)
 *   T10. Administrator pre-issued installation credentials enrollment
 *   T11. Secure disconnect, remote revocation notification, DPAPI wipe & UUID preservation
 *   T12. Frontend UI security & zero hardcoded branch-specific artifacts check
 *
 * Completely isolated: uses disposable temp PostgreSQL cluster, temp DPAPI vault,
 * and localhost mock Head Office gateway. Zero mutations to dev/prod databases.
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
module.paths.push(path.join(ROOT, 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { startIsolatedTestCluster } = require('./helpers/isolatedTestPg');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.stack || err.message}`);
    failed++;
  }
}

function makeHttpRequest(serverPort, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...headers
    };
    if (payload !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: serverPort,
      path: reqPath,
      method,
      headers: reqHeaders
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Contract-compliant Mock Head Office Gateway supporting:
 *   - GET  /api/v1/health
 *   - POST /functions/v1/branch-activate
 *   - POST /functions/v1/branch-sync-ingest
 *   - POST /functions/v1/branch-revoke
 *   - GET  /functions/v1/branch-feedback-sync
 */
function createMockHeadOfficeGateway() {
  const state = {
    online: true,
    activationCodes: new Map(),   // code -> { branchId, branchCode, branchName, status, expiresAt }
    installations: new Map(),     // apiKey -> { installationId, branchId, installationCode, status }
    ingestedEventIds: new Set(),
    ingestedEvents: [],
    revocationRequests: [],
    rejectNextWith422: false,
    rejectNextWithPartialAck: false
  };

  const server = http.createServer((req, res) => {
    if (!state.online) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Head Office temporarily unavailable' }));
      return;
    }

    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) {}
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      const reply = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      // Health probe
      if (req.method === 'GET' && pathname === '/api/v1/health') {
        return reply(200, { success: true, status: 'ok', service: 'mock-head-office' });
      }

      // One-time Activation Code Exchange
      if (req.method === 'POST' && pathname === '/functions/v1/branch-activate') {
        const code = String(body.activation_code || '').trim().toUpperCase();
        const entry = state.activationCodes.get(code);
        if (!entry) {
          return reply(401, { success: false, error: 'Invalid activation code.' });
        }
        if (entry.status === 'used') {
          return reply(410, { success: false, error: 'Activation code has already been used.' });
        }
        if (entry.status === 'revoked') {
          return reply(403, { success: false, error: 'Activation code has been revoked.' });
        }
        if (entry.expiresAt && Date.now() > entry.expiresAt) {
          return reply(410, { success: false, error: 'Activation code has expired.' });
        }

        entry.status = 'used';
        const installationId = crypto.randomUUID();
        const apiKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
        const installCode = body.installation_code || 'qms-branch-main';
        const port = server.address().port;
        const ingestEndpoint = `http://127.0.0.1:${port}/functions/v1/branch-sync-ingest`;

        state.installations.set(apiKey, {
          installationId,
          branchId: entry.branchId,
          installationCode: installCode,
          status: 'active'
        });

        return reply(200, {
          success: true,
          branch_id: entry.branchId,
          branch_code: entry.branchCode,
          branch_name: entry.branchName,
          installation_id: installationId,
          installation_code: installCode,
          installation_name: body.display_name || 'Branch Primary Server',
          api_key: apiKey,
          ingest_endpoint: ingestEndpoint,
          registered_at: new Date().toISOString()
        });
      }

      // Branch Watermarks Bootstrap Endpoint (C-4 Phase 2)
      if (req.method === 'GET' && pathname === '/functions/v1/branch-sync-watermarks') {
        const key = String(req.headers['x-branch-key'] || '').trim();
        if (!key || key.length < 32) {
          return reply(401, { error: 'Installation authentication required.' });
        }
        const inst = state.installations.get(key);
        if (!inst) {
          return reply(401, { error: 'Invalid branch installation credentials.' });
        }
        if (inst.status === 'revoked') {
          return reply(403, { error: 'Branch installation has been revoked.', code: 'INSTALLATION_REVOKED' });
        }
        if (inst.status === 'suspended') {
          return reply(403, { error: 'Branch installation is currently suspended.', code: 'INSTALLATION_SUSPENDED' });
        }
        return reply(200, {
          success: true,
          branch_id: inst.branchId,
          installation_id: inst.installationId,
          sync_protocol_version: 2,
          watermarks: {
            counters: {},
            departments: {},
            tickets: {},
            questionnaires: {},
            feedback_complaints: {}
          },
          server_time: new Date().toISOString()
        });
      }

      // Branch Event Ingestion & Authenticated Heartbeat
      if (req.method === 'POST' && pathname === '/functions/v1/branch-sync-ingest') {
        const key = String(req.headers['x-branch-key'] || '').trim();
        if (!key || key.length < 32) {
          return reply(401, { error: 'Installation authentication required.' });
        }
        const inst = state.installations.get(key);
        if (!inst) {
          return reply(401, { error: 'Invalid branch installation credentials.' });
        }
        if (inst.status === 'revoked') {
          return reply(403, { error: 'Branch installation has been revoked.' });
        }
        if (inst.status === 'suspended') {
          return reply(403, { error: 'Branch installation is currently suspended.' });
        }

        const events = Array.isArray(body) ? body : (Array.isArray(body.events) ? body.events : []);
        if (events.length === 0) {
          return reply(200, {
            success: true,
            installation_id: inst.installationId,
            branch_id: inst.branchId,
            accepted_count: 0,
            duplicate_count: 0,
            accepted_ids: [],
            server_time: new Date().toISOString()
          });
        }

        if (state.rejectNextWith422) {
          state.rejectNextWith422 = false;
          return reply(422, {
            error: `Event ${events[0].event_id} contains prohibited PII field: 'patient_name'. Submission quarantined.`,
            rejected_ids: [{ event_id: events[0].event_id, permanent: true, reason: 'Prohibited PII field' }]
          });
        }

        for (const ev of events) {
          if (ev.branch_id !== inst.branchId) {
            return reply(403, {
              error: `Cross-branch spoofing rejected: Installation belongs to branch ${inst.branchId}, event declared ${ev.branch_id}.`
            });
          }
        }

        let targetEvents = events;
        if (state.rejectNextWithPartialAck && events.length > 1) {
          state.rejectNextWithPartialAck = false;
          targetEvents = [events[0]];
        }

        const acceptedIds = [];
        let acceptedCount = 0;
        let duplicateCount = 0;

        for (const ev of targetEvents) {
          acceptedIds.push(ev.event_id);
          if (state.ingestedEventIds.has(ev.event_id)) {
            duplicateCount++;
          } else {
            state.ingestedEventIds.add(ev.event_id);
            state.ingestedEvents.push(ev);
            acceptedCount++;
          }
        }

        return reply(200, {
          success: true,
          installation_id: inst.installationId,
          branch_id: inst.branchId,
          accepted_count: acceptedCount,
          duplicate_count: duplicateCount,
          accepted_ids: acceptedIds,
          server_time: new Date().toISOString()
        });
      }

      // Remote Revocation Notification
      if (req.method === 'POST' && pathname === '/functions/v1/branch-revoke') {
        const key = String(req.headers['x-branch-key'] || '').trim();
        const inst = state.installations.get(key);
        state.revocationRequests.push({ keyPrefix: key.slice(0, 16), body, found: Boolean(inst) });
        if (inst) {
          inst.status = 'revoked';
          return reply(200, { success: true, revoked: true });
        }
        return reply(401, { success: false, error: 'Unknown key' });
      }

      // Feedback Pull Endpoint
      if (req.method === 'GET' && pathname === '/functions/v1/branch-feedback-sync') {
        const key = String(req.headers['x-branch-key'] || '').trim();
        const inst = state.installations.get(key);
        if (!inst || inst.status !== 'active') {
          return reply(401, { success: false, error: 'Unauthorized' });
        }
        return reply(200, {
          success: true,
          globalTemplates: [],
          qrSubmissions: [],
          templatesCursor: new Date().toISOString(),
          qrCursor: new Date().toISOString()
        });
      }

      reply(404, { success: false, error: 'Not found' });
    });
  });

  return {
    server,
    state,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const port = server.address().port;
      return `http://127.0.0.1:${port}`;
    },
    async stop() {
      await new Promise((r) => server.close(r));
    }
  };
}

async function main() {
  console.log('\n========================================================================');
  console.log('  HEAD OFFICE CONNECTION SETTINGS — FULL INTEGRATION & SECURITY SUITE');
  console.log('========================================================================\n');

  const savedEnv = { ...process.env };
  const cluster = await startIsolatedTestCluster({ tmpPrefix: 'qms-ho-settings-' });

  process.env.NODE_ENV = 'test';
  process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
  process.env.QMS_DISABLE_CLOUD_SYNC = '1';
  const envFilePath = path.join(cluster.runtimeDir, '.env');
  fs.writeFileSync(envFilePath, 'PORT=5200\nNODE_ENV=test\nQMS_DISABLE_CLOUD_SYNC=1\n', 'utf8');
  process.env.DOTENV_CONFIG_PATH = envFilePath;

  const appPool = new Pool(cluster.appCfg);
  const gateway = createMockHeadOfficeGateway();
  let gatewayUrl;
  let appServer;
  let appPort;

  try {
    gatewayUrl = await gateway.start();

    const dal = require('../backend/config/dal');
    const localPgPool = require('../backend/config/localPgPool');
    const branchVault = require('../backend/services/branchVault');
    const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
    const headOfficeFeedbackSyncWorker = require('../backend/services/headOfficeFeedbackSyncWorker');
    const jwtSecretService = require('../backend/services/jwtSecretService');
    jwtSecretService.initJwtSecrets();

    // Wire isolated pool into localPgPool, DAL, and sync publisher
    localPgPool._pool = appPool;
    localPgPool._state = 'CONNECTED';
    localPgPool._config = cluster.appCfg;
    dal.isReady = () => true;
    headOfficeSyncPublisher.setPool(appPool);
    headOfficeFeedbackSyncWorker.setPool(appPool);
    branchVault.resetCache();

    // Create test admin and non-admin operator users in isolated DB
    const adminId = crypto.randomUUID();
    await appPool.query(
      `INSERT INTO users (id, username, password, role, is_active)
       VALUES ($1, 'ho_test_admin', 'not_used', 'admin', TRUE)
       ON CONFLICT (username) DO NOTHING`,
      [adminId]
    );
    const { rows: adminRows } = await appPool.query(
      `SELECT * FROM users WHERE username = 'ho_test_admin' LIMIT 1`
    );
    const adminUser = adminRows[0];
    assert.ok(adminUser, 'Isolated DB must have test admin user');

    const staffId = crypto.randomUUID();
    await appPool.query(
      `INSERT INTO users (id, username, password, role, is_active)
       VALUES ($1, 'ho_test_operator', 'not_used', 'operator', TRUE)
       ON CONFLICT (username) DO NOTHING`,
      [staffId]
    );
    const { rows: staffRows } = await appPool.query(
      `SELECT * FROM users WHERE username = 'ho_test_operator' LIMIT 1`
    );
    const staffUser = staffRows[0];

    const jwtSecret = jwtSecretService.getJwtSecret();
    const adminToken = jwt.sign(
      { userId: adminUser.id, username: adminUser.username, role: 'admin', tokenVersion: adminUser.token_version ?? 1 },
      jwtSecret,
      { expiresIn: '1h' }
    );
    const staffToken = jwt.sign(
      { userId: staffUser.id, username: staffUser.username, role: 'operator', tokenVersion: staffUser.token_version ?? 1 },
      jwtSecret,
      { expiresIn: '1h' }
    );
    const adminAuth = { Authorization: `Bearer ${adminToken}` };
    const staffAuth = { Authorization: `Bearer ${staffToken}` };

    const app = express();
    app.use(express.json());
    const emittedEvents = [];
    app.set('io', { emit: (ev, data) => emittedEvents.push({ ev, data }) });
    app.use('/api/settings/head-office', require('../backend/routes/headOffice'));
    app.use('/api/sync', require('../backend/routes/sync'));

    await new Promise((r) => {
      appServer = app.listen(0, '127.0.0.1', r);
    });
    appPort = appServer.address().port;

    let permanentLocalUuid = null;
    const branchAId = crypto.randomUUID();
    const activationCode1 = 'ACT-A1B2C3D4-E5F60718';
    const activationCode2 = 'ACT-99887766-55443322';
    const expiredCode = 'ACT-DEADBEEF-00001111';

    gateway.state.activationCodes.set(activationCode1, {
      branchId: branchAId,
      branchCode: 'BR-NORTH-01',
      branchName: 'Northern Regional Center',
      status: 'pending',
      expiresAt: Date.now() + 24 * 3600 * 1000
    });
    gateway.state.activationCodes.set(activationCode2, {
      branchId: branchAId,
      branchCode: 'BR-NORTH-01',
      branchName: 'Northern Regional Center',
      status: 'pending',
      expiresAt: Date.now() + 24 * 3600 * 1000
    });
    gateway.state.activationCodes.set(expiredCode, {
      branchId: branchAId,
      branchCode: 'BR-NORTH-01',
      branchName: 'Northern Regional Center',
      status: 'pending',
      expiresAt: Date.now() - 60000
    });

    // ------------------------------------------------------------------------
    // T1: Migration 050 schema & initial unregistered state
    // ------------------------------------------------------------------------
    await runTest('T1: Migration 050 applied cleanly and initial GET returns honest unregistered state', async () => {
      const { rows: cols } = await appPool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'head_office_config'
      `);
      const colSet = new Set(cols.map((c) => c.column_name));
      for (const expected of [
        'portal_url', 'branch_id', 'branch_code', 'branch_name',
        'installation_id', 'installation_code', 'installation_name',
        'registered_at', 'credentials_rotated_at', 'auto_sync_enabled', 'sync_interval_seconds'
      ]) {
        assert.ok(colSet.has(expected), `Missing migration 050 column: ${expected}`);
      }

      const res = await makeHttpRequest(appPort, 'GET', '/api/settings/head-office', adminAuth);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.isRegistered, false);
      assert.strictEqual(res.body.hasCredentials, false);
      assert.ok(res.body.branchUuid, 'Permanent local branchUuid must exist');
      permanentLocalUuid = res.body.branchUuid;
    });

    // ------------------------------------------------------------------------
    // T2: Authorization (401/403), Mode C rejection (410), SSRF/HTTPS hardening
    // ------------------------------------------------------------------------
    await runTest('T2: Enforces 401/403 RBAC, rejects Mode C Supabase keys (410), and blocks SSRF/HTTP', async () => {
      const endpoints = [
        ['GET', '/api/settings/head-office'],
        ['PUT', '/api/settings/head-office'],
        ['POST', '/api/settings/head-office/test'],
        ['POST', '/api/settings/head-office/register'],
        ['POST', '/api/settings/head-office/provision'],
        ['POST', '/api/settings/head-office/sync-now'],
        ['POST', '/api/settings/head-office/auto-sync'],
        ['POST', '/api/settings/head-office/rotate-key'],
        ['GET', '/api/settings/head-office/blocked-events'],
        ['POST', '/api/settings/head-office/blocked-events/requeue'],
        ['POST', '/api/settings/head-office/disconnect']
      ];

      for (const [method, urlPath] of endpoints) {
        const r401 = await makeHttpRequest(appPort, method, urlPath, {}, method === 'GET' ? null : {});
        assert.strictEqual(r401.status, 401, `${method} ${urlPath} expected 401, got ${r401.status}`);
        const r403 = await makeHttpRequest(appPort, method, urlPath, staffAuth, method === 'GET' ? null : {});
        assert.strictEqual(r403.status, 403, `${method} ${urlPath} expected 403 for staff, got ${r403.status}`);
      }

      // Reject Mode C Supabase Service Role payloads with HTTP 410
      for (const [method, urlPath] of [
        ['PUT', '/api/settings/head-office'],
        ['POST', '/api/settings/head-office/register'],
        ['POST', '/api/settings/head-office/provision'],
        ['POST', '/api/settings/head-office/rotate-key']
      ]) {
        const r410 = await makeHttpRequest(appPort, method, urlPath, adminAuth, {
          supabaseUrl: 'https://forbidden.supabase.co',
          supabaseServiceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.forbidden'
        });
        assert.strictEqual(r410.status, 410, `${method} ${urlPath} must return 410 on Mode C payload`);
        assert.strictEqual(r410.body.code, 'QMS_MODE_C_RETIRED');
      }

      // Reject SSRF & insecure non-loopback HTTP
      for (const badUrl of [
        'http://public.example.org',
        'https://169.254.169.254/latest',
        'https://[::ffff:127.0.0.1]/functions/v1/branch-activate',
        'https://user:pass@portal.example.org'
      ]) {
        const rTest = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/test', adminAuth, { portalUrl: badUrl });
        assert.strictEqual(rTest.status, 400, `Expected 400 SSRF/HTTP block for ${badUrl}`);
      }
    });

    // ------------------------------------------------------------------------
    // T3: Pre-registration reachability + One-Time Activation Code Wizard + DPAPI
    // ------------------------------------------------------------------------
    await runTest('T3: Activation code wizard exchanges one-time code, encrypts via Windows DPAPI, never leaks secrets', async () => {
      // Pre-registration reachability test
      const reachRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/test', adminAuth, {
        portalUrl: gatewayUrl
      });
      assert.strictEqual(reachRes.status, 200);
      assert.strictEqual(reachRes.body.success, true);
      assert.strictEqual(reachRes.body.authenticated, false);

      // Malformed activation code rejected
      const badCodeRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/register', adminAuth, {
        portalUrl: gatewayUrl,
        activationCode: 'INVALID-CODE'
      });
      assert.strictEqual(badCodeRes.status, 400);
      assert.strictEqual(badCodeRes.body.code, 'QMS_INVALID_ACTIVATION_CODE');

      // Expired activation code rejected
      const expRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/register', adminAuth, {
        portalUrl: gatewayUrl,
        activationCode: expiredCode
      });
      assert.strictEqual(expRes.status, 410);
      assert.strictEqual(branchVault.hasCredentials(), false, 'Vault must remain empty on failed activation');

      // Valid one-time activation code succeeds
      const regRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/register', adminAuth, {
        portalUrl: gatewayUrl,
        activationCode: activationCode1,
        installationCode: 'north-primary-srv',
        installationName: 'Northern Primary Server',
        displayName: 'Northern Regional Center'
      });
      assert.strictEqual(regRes.status, 200, `Registration failed: ${JSON.stringify(regRes.body)}`);
      assert.strictEqual(regRes.body.success, true);
      assert.strictEqual(regRes.body.registration.branchId, branchAId);
      assert.strictEqual(regRes.body.registration.branchCode, 'BR-NORTH-01');
      assert.strictEqual(regRes.body.registration.installationCode, 'north-primary-srv');
      assert.strictEqual(regRes.body.registration.verified, true);
      assert.strictEqual(regRes.body.config.status, 'connected');
      assert.strictEqual(regRes.body.config.isRegistered, true);

      // Verify Windows DPAPI file on disk & zero plaintext leakage
      const vaultFile = branchVault.resolveVaultFilePath();
      assert.ok(fs.existsSync(vaultFile), 'DPAPI vault file must exist on disk');
      const rawFile = fs.readFileSync(vaultFile, 'utf8');
      const envelope = JSON.parse(rawFile);
      if (process.platform === 'win32') {
        assert.strictEqual(envelope.mode, 'windows_dpapi');
        assert.strictEqual(envelope.scope, 'CurrentUser');
      }
      const decrypted = branchVault.getCredentials();
      assert.strictEqual(decrypted.branchId, branchAId);
      assert.ok(decrypted.apiKey.startsWith('inst_live_'));
      assert.strictEqual(rawFile.includes(decrypted.apiKey), false, 'Plaintext API key must NEVER appear on disk');
      assert.strictEqual(JSON.stringify(regRes.body).includes(decrypted.apiKey), false, 'Plaintext API key must NEVER appear in API response');

      // Verify raw key is NOT stored in PostgreSQL head_office_config
      const { rows: dbRows } = await appPool.query('SELECT * FROM head_office_config');
      assert.strictEqual(JSON.stringify(dbRows).includes(decrypted.apiKey), false, 'Plaintext API key must NEVER be stored in PostgreSQL');
      assert.strictEqual(JSON.stringify(dbRows).includes(activationCode1), false, 'Raw activation code must NEVER be stored in PostgreSQL');

      // Verify reusing the same one-time code fails (single-use enforcement)
      const reuseRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/register', adminAuth, {
        portalUrl: gatewayUrl,
        activationCode: activationCode1
      });
      assert.strictEqual(reuseRes.status, 410, 'One-time activation code must not be reusable');
    });

    // ------------------------------------------------------------------------
    // T4: Authenticated Test Connection
    // ------------------------------------------------------------------------
    await runTest('T4: Test Connection performs authenticated heartbeat and verifies branch identity', async () => {
      const testRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/test', adminAuth, {});
      assert.strictEqual(testRes.status, 200);
      assert.strictEqual(testRes.body.success, true);
      assert.strictEqual(testRes.body.authenticated, true);
      assert.strictEqual(testRes.body.branchId, branchAId);
      assert.ok(testRes.body.latencyMs >= 0);
    });

    // ------------------------------------------------------------------------
    // T5: Offline Operation, Transactional Outbox Buffering, Recovery & Idempotency
    // ------------------------------------------------------------------------
    await runTest('T5: Offline outbox buffering, partial ACK safety, recovery via Sync Now, and idempotency', async () => {
      try {
        // Simulate Head Office outage
        gateway.state.online = false;

        // Insert 2 local ticket outbox mutations while Head Office is offline
        const deptId = crypto.randomUUID();
        const ticket1Id = crypto.randomUUID();
        const ticket2Id = crypto.randomUUID();
        const op1 = crypto.randomUUID();
        const op2 = crypto.randomUUID();

        await appPool.query(
          `INSERT INTO sync_outbox (operation_id, entity_type, operation, entity_id, payload, created_at)
           VALUES
             ($1, 'tickets', 'INSERT', $2, $3::jsonb, NOW()),
             ($4, 'tickets', 'INSERT', $5, $6::jsonb, NOW())`,
          [
            op1,
            ticket1Id,
            JSON.stringify({ id: ticket1Id, ticket_number: 'N001', department_id: deptId, status: 'waiting', priority: 'normal' }),
            op2,
            ticket2Id,
            JSON.stringify({ id: ticket2Id, ticket_number: 'N002', department_id: deptId, status: 'waiting', priority: 'normal' })
          ]
        );

        // Sync attempt while offline fails gracefully without losing rows
        const offlineSync = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
        assert.strictEqual(offlineSync.body.syncResult.status, 'error');
        const statusOffline = await makeHttpRequest(appPort, 'GET', '/api/settings/head-office', adminAuth);
        assert.ok(statusOffline.body.syncTelemetry.pendingEvents >= 2, 'Pending events must stay buffered while offline');

        // Restore gateway with partial ACK on first pass (accepts only first event)
        gateway.state.online = true;
        gateway.state.rejectNextWithPartialAck = true;

        const partialRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
        assert.strictEqual(partialRes.status, 200);
        assert.strictEqual(partialRes.body.syncResult.delivered, 1, 'Only explicitly acknowledged event must be marked delivered');

        const { rows: partialRows } = await appPool.query(
          `SELECT operation_id, status FROM head_office_sync_delivery WHERE operation_id IN ($1::uuid, $2::uuid)`,
          [op1, op2]
        );
        const mapByOp = new Map(partialRows.map((r) => [r.operation_id, r.status]));
        assert.strictEqual(mapByOp.get(op1), 'delivered', 'Acknowledged op1 must be delivered');
        assert.strictEqual(mapByOp.get(op2), 'pending', 'Unacknowledged op2 must remain pending for retry');

        // Second Sync Now drains remaining op2 cleanly
        const recoveryRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
        assert.strictEqual(recoveryRes.status, 200);
        assert.strictEqual(recoveryRes.body.success, true);
        assert.strictEqual(recoveryRes.body.syncResult.delivered, 1);

        // Idempotency check: re-marking op1 delivered must NOT double-increment total_delivered_events
        const beforeProg = await appPool.query('SELECT total_delivered_events FROM head_office_sync_progress WHERE id = 1');
        const { rows: op1Row } = await appPool.query('SELECT id, operation_id FROM sync_outbox WHERE operation_id = $1::uuid', [op1]);
        const newlyMarked = await headOfficeSyncPublisher.markEventsDelivered([{ outbox_id: op1Row[0].id, operation_id: op1 }]);
        assert.strictEqual(newlyMarked, 0, 'Duplicate ACK must be idempotent');
        const afterProg = await appPool.query('SELECT total_delivered_events FROM head_office_sync_progress WHERE id = 1');
        assert.strictEqual(afterProg.rows[0].total_delivered_events, beforeProg.rows[0].total_delivered_events);
      } finally {
        gateway.state.online = true;
        gateway.state.rejectNextWithPartialAck = false;
      }
    });

    // ------------------------------------------------------------------------
    // T6: Cross-Branch Data Isolation
    // ------------------------------------------------------------------------
    await runTest('T6: Branch publishes exclusively its own branch_id; foreign branch spoofing rejected (403)', async () => {
      assert.ok(gateway.state.ingestedEvents.length >= 2);
      for (const ev of gateway.state.ingestedEvents) {
        assert.strictEqual(ev.branch_id, branchAId, 'Every published event must match DPAPI-enrolled branch_id');
      }

      const creds = branchVault.getCredentials();
      const spoofRes = await headOfficeSyncPublisher._postBatchToEndpoint(creds, [{
        event_id: crypto.randomUUID(),
        branch_id: crypto.randomUUID(), // Foreign branch attempt
        installation_id: creds.installationId,
        aggregate_type: 'ticket',
        aggregate_id: crypto.randomUUID(),
        aggregate_sequence: 1,
        event_type: 'ticket.created',
        occurred_at: new Date().toISOString(),
        payload: { ticket_number: 'SPOOF-1' }
      }]);
      assert.strictEqual(spoofRes.statusCode, 403);
      assert.ok(/Cross-branch spoofing rejected/i.test(spoofRes.body.error));
    });

    // ------------------------------------------------------------------------
    // T7: Automatic Synchronization Toggle & Interval Persistence
    // ------------------------------------------------------------------------
    await runTest('T7: Automatic synchronization pause/resume persists QMS_DISABLE_CLOUD_SYNC and sync interval', async () => {
      const pauseRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/auto-sync', adminAuth, {
        enabled: false
      });
      assert.strictEqual(pauseRes.status, 200);
      assert.strictEqual(pauseRes.body.autoSyncEnabled, false);
      assert.strictEqual(pauseRes.body.config.status, 'paused');
      assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '1');

      const syncWhilePaused = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
      assert.strictEqual(syncWhilePaused.status, 400);
      assert.strictEqual(syncWhilePaused.body.code, 'QMS_SYNC_PAUSED');

      const resumeRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/auto-sync', adminAuth, {
        enabled: true,
        syncIntervalSeconds: 15
      });
      assert.strictEqual(resumeRes.status, 200);
      assert.strictEqual(resumeRes.body.autoSyncEnabled, true);
      assert.strictEqual(resumeRes.body.syncIntervalSeconds, 15);
      assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '0');
      assert.strictEqual(resumeRes.body.config.status, 'connected');
    });

    // ------------------------------------------------------------------------
    // T8: Revocation, Suspension & Secure Credential Rotation (Key + Activation Code)
    // ------------------------------------------------------------------------
    await runTest('T8: Detects revocation/suspension, preserves vault on bad key rotation, recovers via valid key & activation code', async () => {
      const oldCreds = branchVault.getCredentials();
      const instRecord = gateway.state.installations.get(oldCreds.apiKey);

      // 8a. Suspension detection
      instRecord.status = 'suspended';
      const suspTest = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/test', adminAuth, {});
      assert.strictEqual(suspTest.body.success, false);
      assert.strictEqual(suspTest.body.isSuspended, true);
      const suspGet = await makeHttpRequest(appPort, 'GET', '/api/settings/head-office', adminAuth);
      assert.strictEqual(suspGet.body.status, 'suspended');

      // 8b. Revocation detection
      instRecord.status = 'revoked';
      const revTest = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/test', adminAuth, {});
      assert.strictEqual(revTest.body.success, false);
      assert.strictEqual(revTest.body.isRevoked, true);
      const revGet = await makeHttpRequest(appPort, 'GET', '/api/settings/head-office', adminAuth);
      assert.strictEqual(revGet.body.status, 'revoked');

      const syncWhileRevoked = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
      assert.strictEqual(syncWhileRevoked.status, 403);
      assert.strictEqual(syncWhileRevoked.body.code, 'QMS_INSTALLATION_REVOKED');

      // 8c. Bad rotated key fails pre-commit verification and leaves existing DPAPI vault untouched
      const badRot = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/rotate-key', adminAuth, {
        newApiKey: 'inst_live_' + '0'.repeat(40)
      });
      assert.strictEqual(badRot.status, 401);
      assert.strictEqual(branchVault.getCredentials().apiKey, oldCreds.apiKey, 'Failed rotation must NOT overwrite DPAPI vault');

      // 8d. Valid rotated key succeeds and clears revocation state
      const rotatedKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
      gateway.state.installations.set(rotatedKey, {
        installationId: oldCreds.installationId,
        branchId: oldCreds.branchId,
        installationCode: 'north-primary-srv',
        status: 'active'
      });

      const goodRot = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/rotate-key', adminAuth, {
        newApiKey: rotatedKey
      });
      assert.strictEqual(goodRot.status, 200, `Rotation failed: ${JSON.stringify(goodRot.body)}`);
      assert.strictEqual(goodRot.body.success, true);
      assert.strictEqual(goodRot.body.config.status, 'connected');
      assert.strictEqual(goodRot.body.config.isRevoked, false);
      assert.strictEqual(branchVault.getCredentials().apiKey, rotatedKey);

      // 8e. Rotation via fresh one-time activation code also succeeds
      const actRot = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/rotate-key', adminAuth, {
        activationCode: activationCode2
      });
      assert.strictEqual(actRot.status, 200, `Activation rotation failed: ${JSON.stringify(actRot.body)}`);
      assert.strictEqual(actRot.body.rotation.mode, 'activation_code');
      assert.strictEqual(actRot.body.config.status, 'connected');
      assert.notStrictEqual(branchVault.getCredentials().apiKey, rotatedKey);
    });

    // ------------------------------------------------------------------------
    // T9: Blocked Event Inspection & Explicit Targeted Requeue
    // ------------------------------------------------------------------------
    await runTest('T9: Quarantined 422 event is inspectable in /blocked-events and requeued explicitly without wildcards', async () => {
      const badOpId = crypto.randomUUID();
      const badTicketId = crypto.randomUUID();
      const { rows } = await appPool.query(
        `INSERT INTO sync_outbox (operation_id, entity_type, operation, entity_id, payload, created_at)
         VALUES ($1, 'tickets', 'INSERT', $2, $3::jsonb, NOW()) RETURNING id`,
        [badOpId, badTicketId, JSON.stringify({ id: badTicketId, ticket_number: 'Q422', department_id: crypto.randomUUID(), status: 'waiting' })]
      );
      const outboxId = Number(rows[0].id);

      try {
        gateway.state.rejectNextWith422 = true;
        await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
      } finally {
        gateway.state.rejectNextWith422 = false;
      }

      const listRes = await makeHttpRequest(appPort, 'GET', '/api/settings/head-office/blocked-events', adminAuth);
      assert.strictEqual(listRes.status, 200);
      assert.ok(listRes.body.items.some((i) => i.outboxId === outboxId), 'Quarantined outbox row must appear in blocked list');

      // Wildcard requeue forbidden
      const wildcardRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/blocked-events/requeue', adminAuth, {
        all: true
      });
      assert.strictEqual(wildcardRes.status, 400);
      assert.strictEqual(wildcardRes.body.code, 'QMS_WILDCARD_REQUEUE_FORBIDDEN');

      // Explicit requeue succeeds
      const requeueRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/blocked-events/requeue', adminAuth, {
        outboxId
      });
      assert.strictEqual(requeueRes.status, 200);
      assert.strictEqual(requeueRes.body.requeuedCount, 1);

      // Drain requeued event
      const drainRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/sync-now', adminAuth, {});
      assert.strictEqual(drainRes.body.success, true);
    });

    // ------------------------------------------------------------------------
    // T10: Disconnect, Remote Revocation, DPAPI Purge & UUID Preservation
    // ------------------------------------------------------------------------
    await runTest('T10: Disconnect stops sync, confirms remote revocation, purges DPAPI vault, preserves local UUID', async () => {
      const vaultFile = branchVault.resolveVaultFilePath();
      assert.ok(fs.existsSync(vaultFile));

      const discRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/disconnect', adminAuth, {});
      assert.strictEqual(discRes.status, 200);
      assert.strictEqual(discRes.body.success, true);
      assert.strictEqual(discRes.body.remoteRevocationConfirmed, true);
      assert.strictEqual(branchVault.hasCredentials(), false);
      assert.strictEqual(fs.existsSync(vaultFile), false, 'DPAPI vault file must be removed on disconnect');
      assert.strictEqual(discRes.body.config.isRegistered, false);
      assert.strictEqual(discRes.body.config.branchUuid, permanentLocalUuid, 'Permanent local branch UUID must be preserved');
      assert.ok(gateway.state.revocationRequests.length >= 1, 'Remote revocation endpoint must be notified');
    });

    // ------------------------------------------------------------------------
    // T11: Pre-Issued Installation Credentials Enrollment (POST /provision)
    // ------------------------------------------------------------------------
    await runTest('T11: Pre-issued installation credentials verify live, reject branch mismatch, and store in DPAPI', async () => {
      const branchBId = crypto.randomUUID();
      const installBId = crypto.randomUUID();
      const keyB = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
      gateway.state.installations.set(keyB, {
        installationId: installBId,
        branchId: branchBId,
        installationCode: 'south-kiosk-srv',
        status: 'active'
      });

      // Mismatched branchId must fail live verification and not write vault
      const mismatchRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/provision', adminAuth, {
        portalUrl: gatewayUrl,
        ingestEndpoint: `${gatewayUrl}/functions/v1/branch-sync-ingest`,
        branchId: crypto.randomUUID(),
        installationId: installBId,
        installationCode: 'south-kiosk-srv',
        apiKey: keyB
      });
      assert.strictEqual(mismatchRes.status, 403);
      assert.strictEqual(mismatchRes.body.code, 'QMS_BRANCH_ID_MISMATCH');
      assert.strictEqual(branchVault.hasCredentials(), false);

      // Matching branchId succeeds
      const provRes = await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/provision', adminAuth, {
        portalUrl: gatewayUrl,
        ingestEndpoint: `${gatewayUrl}/functions/v1/branch-sync-ingest`,
        branchId: branchBId,
        branchCode: 'BR-SOUTH-02',
        branchName: 'Southern Service Center',
        installationId: installBId,
        installationCode: 'south-kiosk-srv',
        installationName: 'Southern Main Server',
        apiKey: keyB
      });
      assert.strictEqual(provRes.status, 200);
      assert.strictEqual(provRes.body.success, true);
      assert.strictEqual(provRes.body.config.status, 'connected');
      assert.strictEqual(provRes.body.config.branchIdentity.branchId, branchBId);
      assert.strictEqual(provRes.body.config.installationIdentity.installationId, installBId);
      assert.strictEqual(JSON.stringify(provRes.body).includes(keyB), false, 'Plaintext key must never leak in response');

      // Clean up via disconnect
      await makeHttpRequest(appPort, 'POST', '/api/settings/head-office/disconnect', adminAuth, {});
    });

    // ------------------------------------------------------------------------
    // T12: Frontend UI Security & Universal Multi-Branch Audit
    // ------------------------------------------------------------------------
    await runTest('T12: Frontend UI has zero secrets, zero browser storage, zero Supabase keys, and zero hardcoded branch values', async () => {
      const uiSrc = fs.readFileSync(
        path.join(ROOT, 'frontend', 'src', 'components', 'settings', 'tabs', 'HeadOfficeSettings.js'),
        'utf8'
      );
      const svcSrc = fs.readFileSync(
        path.join(ROOT, 'frontend', 'src', 'services', 'headOfficeService.js'),
        'utf8'
      );
      const navSrc = fs.readFileSync(
        path.join(ROOT, 'frontend', 'src', 'components', 'settings', 'SettingsNavigation.js'),
        'utf8'
      );
      const regSrc = fs.readFileSync(
        path.join(ROOT, 'backend', 'services', 'branchRegistrationService.js'),
        'utf8'
      );

      assert.ok(navSrc.includes('Head Office Connection'), 'SettingsNavigation must label tab Head Office Connection');
      assert.ok(uiSrc.includes('Connect Branch to Head Office Portal'), 'UI must expose streamlined branch connection form');
      assert.ok(uiSrc.includes('btn-ho-connect'), 'UI must expose Connect action');
      assert.ok(uiSrc.includes('ACT-XXXXXXXX-XXXXXXXX'), 'UI must support one-time activation codes');
      assert.ok(uiSrc.includes('Test Connection'), 'UI must expose Test Connection');
      assert.ok(uiSrc.includes('Sync Now'), 'UI must expose Sync Now');
      assert.ok(uiSrc.includes('Rotate Credentials'), 'UI must expose Rotate Credentials');
      assert.ok(uiSrc.includes('Windows DPAPI'), 'UI must display Windows DPAPI credential protection');
      assert.ok(uiSrc.includes('Automatic Background Synchronization'), 'UI must expose automatic sync toggle');

      // Security checks
      assert.strictEqual(uiSrc.includes('localStorage'), false, 'UI must never touch localStorage');
      assert.strictEqual(uiSrc.includes('sessionStorage'), false, 'UI must never touch sessionStorage');
      assert.strictEqual(/supabaseServiceRoleKey|SUPABASE_SERVICE_ROLE_KEY/i.test(uiSrc), false, 'UI must never contain Supabase Service Role fields');
      assert.strictEqual(/supabase\.co/i.test(uiSrc), false, 'UI must never hardcode a Supabase URL');
      assert.strictEqual(/https?:\/\/[a-z0-9-]+\.supabase\.co/i.test(regSrc), false, 'Registration service must never hardcode a Supabase URL');

      // Universal multi-branch checks (no hardcoded branch names/IDs)
      for (const forbidden of ['IBCC', 'Lahore', 'Peshawar', 'Razi Hospital', 'cqihgaxxpyrhuxbdldhw', '4a917d54-a1f8-49b9-b770-afc0bf8736b0']) {
        assert.strictEqual(uiSrc.includes(forbidden), false, `UI must not hardcode branch-specific string: ${forbidden}`);
        assert.strictEqual(svcSrc.includes(forbidden), false, `Frontend service must not hardcode: ${forbidden}`);
        assert.strictEqual(regSrc.includes(forbidden), false, `Registration service must not hardcode: ${forbidden}`);
      }
    });
  } finally {
    try { require('../backend/services/headOfficeSyncPublisher').stop(); } catch (_) {}
    try { require('../backend/services/headOfficeFeedbackSyncWorker').stop(); } catch (_) {}
    if (appServer) await new Promise((r) => appServer.close(r));
    await gateway.stop().catch(() => {});
    await appPool.end().catch(() => {});
    cluster.stop();
    process.env = savedEnv;
  }

  console.log('\n========================================================================');
  console.log(`  HEAD OFFICE CONNECTION SETTINGS SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================================\n');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
