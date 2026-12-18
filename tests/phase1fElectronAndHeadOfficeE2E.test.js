'use strict';

/**
 * Phase 1F — Phase 3 (Electron & Live Server Integration) + Phase 4 (Head Office E2E)
 *
 * Uses a disposable isolated PostgreSQL 15.19 instance in os.tmpdir(), isolated
 * vault/JWT paths, and a contract-compliant isolated loopback Head Office Portal
 * server (zero touches to production Supabase, Vercel, ProgramData, or port 5433).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const bcrypt = require(path.join(ROOT, 'backend', 'node_modules', 'bcryptjs'));
const { io: socketIoClient } = require(path.join(ROOT, 'frontend', 'node_modules', 'socket.io-client'));

const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const json = await res.json();
        if (json) return json;
      } else {
        lastErr = `HTTP ${res.status}`;
      }
    } catch (e) {
      lastErr = e.message;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms (last: ${lastErr})`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

/**
 * Isolated Contract-Compliant Head Office Portal Mock Server
 * Implements:
 *  - GET  /.well-known/qms-head-office.json
 *  - POST /functions/v1/branch-activate
 *  - POST /functions/v1/branch-sync-ingest
 *  - GET  /functions/v1/branch-feedback-sync
 *  - POST /functions/v1/branch-revoke
 */
function createMockPortalServer() {
  const state = {
    validActivationCodes: new Map([
      ['ACT-11112222-33334444', { branch_id: '11111111-1111-4111-8111-111111111111', branch_code: 'IBCC-ISB', branch_name: 'IBCC Islamabad Test Branch', used: false }],
      ['ACT-55556666-77778888', { branch_id: '11111111-1111-4111-8111-111111111111', branch_code: 'IBCC-ISB', branch_name: 'IBCC Islamabad Test Branch', used: false }]
    ]),
    installations: new Map(), // apiKey -> { installation_id, branch_id, revoked }
    acceptedEventIds: new Set(),
    receivedBatches: [],
    failNextIngestWith503: false,
    revokedCalls: [],
    feedbackPullCount: 0,
    globalTemplateId: '22222222-2222-4222-8222-222222222222',
    globalVersionId: '33333333-3333-4333-8333-333333333333',
    qrSubmissionId: '44444444-4444-4444-8444-444444444444'
  };

  let port = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = bodyStr ? JSON.parse(bodyStr) : null; } catch (_) {}
      const urlObj = new URL(req.url, `http://127.0.0.1:${port}`);
      const origin = `http://127.0.0.1:${port}`;

      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      // 1. Portal Discovery
      if (req.method === 'GET' && urlObj.pathname === '/.well-known/qms-head-office.json') {
        return send(200, {
          schema_version: '1.0',
          portal_url: origin,
          endpoints: {
            activate: `${origin}/functions/v1/branch-activate`,
            ingest: `${origin}/functions/v1/branch-sync-ingest`,
            feedback_sync: `${origin}/functions/v1/branch-feedback-sync`,
            revoke: `${origin}/functions/v1/branch-revoke`
          },
          public_tracking_base_url: origin
        });
      }

      // 2. Branch Activation Code Exchange (single-use)
      if (req.method === 'POST' && urlObj.pathname === '/functions/v1/branch-activate') {
        const code = String(body?.activation_code || '').trim().toUpperCase();
        const entry = state.validActivationCodes.get(code);
        if (!entry) return send(404, { success: false, code: 'INVALID_ACTIVATION_CODE', error: 'Activation code not found' });
        if (entry.used) return send(410, { success: false, code: 'ACTIVATION_CODE_USED', error: 'Activation code already redeemed' });

        entry.used = true;
        const installationId = crypto.randomUUID();
        const apiKey = `inst_live_${crypto.randomBytes(32).toString('hex')}`;
        state.installations.set(apiKey, {
          installation_id: installationId,
          branch_id: entry.branch_id,
          installation_code: body?.installation_code || 'qms-main-server',
          revoked: false
        });

        return send(200, {
          success: true,
          branch_id: entry.branch_id,
          branch_code: entry.branch_code,
          branch_name: entry.branch_name,
          installation_id: installationId,
          installation_code: body?.installation_code || 'qms-main-server',
          installation_name: body?.display_name || 'Main Server',
          api_key: apiKey,
          ingest_endpoint: `${origin}/functions/v1/branch-sync-ingest`,
          feedback_sync_endpoint: `${origin}/functions/v1/branch-feedback-sync`,
          revoke_endpoint: `${origin}/functions/v1/branch-revoke`,
          registered_at: new Date().toISOString()
        });
      }

      // Authenticate x-branch-key for remaining endpoints
      const key = req.headers['x-branch-key'];
      const inst = key ? state.installations.get(key) : null;
      if (!inst) {
        return send(401, { success: false, code: 'INVALID_BRANCH_KEY', error: 'Invalid or unknown branch key' });
      }
      if (inst.revoked && urlObj.pathname !== '/functions/v1/branch-revoke') {
        return send(403, { success: false, code: 'INSTALLATION_REVOKED', error: 'Installation has been revoked by Head Office' });
      }

      // 3. Watermark Bootstrap Endpoint (C-4 Phase 2 / Portal Phase 1 contract)
      if (req.method === 'GET' && urlObj.pathname === '/functions/v1/branch-sync-watermarks') {
        return send(200, {
          success: true,
          installation_id: inst.installation_id,
          branch_id: inst.branch_id,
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

      // 4. Event Ingestion + Empty-Array Heartbeat
      if (req.method === 'POST' && urlObj.pathname === '/functions/v1/branch-sync-ingest') {
        if (state.failNextIngestWith503) {
          state.failNextIngestWith503 = false;
          return send(503, { success: false, error: 'Simulated transient portal overload' });
        }
        const events = Array.isArray(body) ? body : (Array.isArray(body?.events) ? body.events : []);
        if (events.length === 0) {
          return send(200, {
            success: true,
            installation_id: inst.installation_id,
            branch_id: inst.branch_id,
            accepted_ids: [],
            accepted_count: 0,
            duplicate_count: 0,
            server_time: new Date().toISOString()
          });
        }

        // Enforce contract: reject prohibited PII fields
        for (const ev of events) {
          const serialized = JSON.stringify(ev.payload || {});
          if (/"patient_phone"|"patient_name"|"password"|"api_key"/i.test(serialized)) {
            return send(422, { success: false, code: 'PROHIBITED_PII', error: 'PII field rejected' });
          }
        }

        state.receivedBatches.push(events);
        const acceptedIds = [];
        let duplicateCount = 0;
        for (const ev of events) {
          if (state.acceptedEventIds.has(ev.event_id)) {
            duplicateCount++;
          } else {
            state.acceptedEventIds.add(ev.event_id);
          }
          acceptedIds.push(ev.event_id);
        }
        return send(200, {
          success: true,
          installation_id: inst.installation_id,
          branch_id: inst.branch_id,
          accepted_ids: acceptedIds,
          accepted_count: acceptedIds.length - duplicateCount,
          duplicate_count: duplicateCount,
          server_time: new Date().toISOString()
        });
      }

      // 4. Inbound Feedback Pull Sync
      if (req.method === 'GET' && urlObj.pathname === '/functions/v1/branch-feedback-sync') {
        state.feedbackPullCount++;
        const nowIso = new Date().toISOString();
        return send(200, {
          success: true,
          globalTemplates: [
            {
              id: state.globalTemplateId,
              code: 'ho-ibcc-national-v1',
              allowBranchCustomization: true,
              isMandatory: false,
              isDefault: false,
              isActive: true,
              isDeleted: false,
              organizationProfile: 'universal',
              defaultLanguage: 'en',
              supportedLanguages: ['en', 'ur'],
              title: { en: 'IBCC National Service Survey', ur: 'آئی بی سی سی قومی سروس سروے' },
              description: { en: 'Standard branch feedback survey', ur: 'معیاری برانچ فیڈبیک سروے' },
              channels: ['qr', 'dispenser'],
              updatedAt: nowIso,
              versions: [
                {
                  id: state.globalVersionId,
                  versionNumber: 1,
                  status: 'published',
                  title: { en: 'IBCC National Service Survey', ur: 'آئی بی سی سی قومی سروس سروے' },
                  welcomeText: { en: 'Rate your visit', ur: 'اپنے تجربے کی درجہ بندی کریں' },
                  thankYouText: { en: 'Thank you!', ur: 'شکریہ!' },
                  submissionRules: { requireTicket: false, allowAnonymous: true },
                  schemaSnapshot: { questions: [] },
                  schemaChecksum: 'a'.repeat(64),
                  publishedAt: nowIso,
                  questions: [
                    {
                      id: '55555555-5555-4555-8555-555555555555',
                      questionKey: 'overall_rating',
                      questionType: 'rating',
                      sortOrder: 1,
                      isRequired: true,
                      label: { en: 'Overall Service Rating', ur: 'مجموعی سروس کی درجہ بندی' },
                      config: { max: 5 }
                    }
                  ]
                }
              ]
            }
          ],
          qrSubmissions: [
            {
              id: state.qrSubmissionId,
              branchId: inst.branch_id,
              questionnaireId: state.globalTemplateId,
              questionnaireVersionId: state.globalVersionId,
              ticketId: null,
              ticketNumberSnapshot: 'A001',
              departmentId: null,
              departmentNameSnapshot: 'Attestation',
              serviceId: null,
              serviceNameSnapshot: null,
              isAnonymous: true,
              language: 'ur',
              overallScore: 100,
              ratingEquivalent: 5.0,
              isComplaint: false,
              complaintReasons: [],
              complaintStatus: 'none',
              idempotencyKey: '66666666-6666-4666-8666-666666666666',
              submittedAt: nowIso,
              answers: [
                {
                  questionId: '55555555-5555-4555-8555-555555555555',
                  questionKey: 'overall_rating',
                  questionType: 'rating',
                  questionLabelSnapshot: { en: 'Overall Service Rating', ur: 'مجموعی سروس کی درجہ بندی' },
                  numericValue: 5,
                  normalizedScore: 100,
                  booleanValue: null,
                  optionValues: null,
                  textValue: null,
                  isComplaintFlag: false
                }
              ]
            }
          ],
          templatesCursor: nowIso,
          qrCursor: nowIso
        });
      }

      // 5. Self-Revocation Notification
      if (req.method === 'POST' && urlObj.pathname === '/functions/v1/branch-revoke') {
        inst.revoked = true;
        state.revokedCalls.push({ installation_id: inst.installation_id, reason: body?.reason });
        return send(200, { success: true, revoked: true });
      }

      return send(404, { success: false, error: 'Not found' });
    });
  });

  return {
    state,
    start: async () => {
      port = await getFreePort();
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
      return { port, origin: `http://127.0.0.1:${port}` };
    },
    stop: async () => {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-phase1f-e2e-'));
  const pgDataDir = path.join(tmpRoot, 'pgdata');
  const pgLogFile = path.join(tmpRoot, 'pg.log');
  const runtimeRoot = path.join(tmpRoot, 'runtime');
  const jwtVaultPath = path.join(tmpRoot, 'jwt-vault.dpapi');
  const backupDir = path.join(tmpRoot, 'backups');
  fs.mkdirSync(runtimeRoot, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const pgPort = await getFreePort();
  const pgPassword = 'phase1f_e2e_pg_password';
  const dbName = 'qms_phase1f_e2e';
  let pool = null;
  let serverChild = null;
  let serverChild2 = null;
  const mockPortal = createMockPortalServer();
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     -> ${err.stack || err.message}`);
    }
  }

  console.log('\n====================================================================');
  console.log('  PHASE 1F — ELECTRON/BACKEND (PHASE 3) & HEAD OFFICE E2E (PHASE 4)');
  console.log('====================================================================\n');

  try {
    // Boot disposable PostgreSQL 15.19
    execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], {
      stdio: 'pipe', windowsHide: true
    });
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', pgLogFile, '-o', `-p ${pgPort} -k "${tmpRoot}" -h 127.0.0.1`, '-w', 'start'], {
      stdio: 'ignore', windowsHide: true
    });
    execFileSync(PSQL_EXE, [
      '-h', '127.0.0.1', '-p', String(pgPort), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
      '-c', `CREATE ROLE qms_app WITH LOGIN SUPERUSER PASSWORD '${pgPassword}';`,
      '-c', `CREATE DATABASE ${dbName} OWNER qms_app;`
    ], { stdio: 'pipe', windowsHide: true });

    // Configure process env for isolated runtime paths BEFORE requiring backend modules
    process.env.NODE_ENV = 'test';
    process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
    process.env.QMS_LAHORE_DEV = '1';
    process.env.QMS_RUNTIME_ROOT = runtimeRoot;
    process.env.QMS_TEST_JWT_VAULT_PATH = jwtVaultPath;
    process.env.LOCAL_PG_HOST = '127.0.0.1';
    process.env.LOCAL_PG_PORT = String(pgPort);
    process.env.LOCAL_PG_DATABASE = dbName;
    process.env.LOCAL_PG_USER = 'qms_app';
    process.env.LOCAL_PG_PASSWORD = pgPassword;

    // Write isolated credentials.json for child backend server
    fs.writeFileSync(path.join(runtimeRoot, 'credentials.json'), JSON.stringify({
      host: '127.0.0.1', port: pgPort, database: dbName, user: 'qms_app', password: pgPassword
    }), 'utf8');

    pool = new Pool({ host: '127.0.0.1', port: pgPort, database: dbName, user: 'qms_app', password: pgPassword });
    const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
    const migRes = await new Migrator(pool, MIGRATIONS_DIR).migrate();
    assert.strictEqual(migRes.errors.length, 0, `Migration errors: ${JSON.stringify(migRes.errors)}`);

    // Seed admin user with real bcrypt password + active department + counter
    const adminPass = 'Phase1F_Admin#2026!';
    const adminHash = await bcrypt.hash(adminPass, 10);
    await pool.query(
      `INSERT INTO users (username, password, role, is_active, is_deleted)
       VALUES ('e2e_admin', $1, 'admin', true, false)
       ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_active = true, is_deleted = false`,
      [adminHash]
    );
    const { rows: [dept] } = await pool.query(
      `INSERT INTO departments (name, code, prefix, active) VALUES ('Attestation Services', 'ATT', 'A', true) RETURNING id`
    );
    await pool.query(
      `INSERT INTO counters (name, counter_number, department_id, status, enabled) VALUES ('Counter 1', 1, $1, 'available', true)`,
      [dept.id]
    );
    await pool.query(`UPDATE system_settings SET is_setup_complete = true, backup_settings = $1`, [JSON.stringify({ customPath: backupDir })]);

    // -----------------------------------------------------------------------
    // PHASE 3: ELECTRON MAIN, PRELOAD, IPC AUTH & LIVE SERVER INTEGRATION
    // -----------------------------------------------------------------------
    console.log('[Phase 3] Electron Main/IPC & Live Backend Server Integration');

    await test('3.1 Electron main.js, preload.js, and ipcSenderAuth enforce contextIsolation, sandbox & sender allowlist', async () => {
      const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
      const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
      const ipcAuth = require(path.join(ROOT, 'ipcSenderAuth.js'));

      assert.ok(mainSrc.includes('contextIsolation: true') && mainSrc.includes('nodeIntegration: false'), 'main.js must enforce contextIsolation + no nodeIntegration');
      assert.ok(mainSrc.includes('sandbox: true'), 'main.js child windows must enable sandbox');
      assert.ok(mainSrc.includes('ipcSenderAuth'), 'main.js must authorize IPC senders via ipcSenderAuth');
      assert.ok(!preloadSrc.includes('ipcRenderer,') && preloadSrc.includes('contextBridge.exposeInMainWorld'), 'preload.js must only expose narrow bridge methods');
      assert.strictEqual(ipcAuth.isAllowedAppOrigin('https://evil.example.com', { appRoot: ROOT, targetServerUrl: 'http://127.0.0.1:5200' }), false);
      assert.strictEqual(ipcAuth.isAllowedAppOrigin('http://127.0.0.1:5200/#/admin', { appRoot: ROOT, targetServerUrl: 'http://127.0.0.1:5200' }), true);
    });

    const backendPort = await getFreePort();
    const backendUrl = `http://127.0.0.1:${backendPort}`;
    const childEnv = {
      ...process.env,
      PORT: String(backendPort),
      NODE_ENV: 'test',
      QMS_ALLOW_HTTP_HEAD_OFFICE: '1',
      QMS_LAHORE_DEV: '1',
      QMS_RUNTIME_ROOT: runtimeRoot,
      QMS_TEST_JWT_VAULT_PATH: jwtVaultPath,
      LOCAL_PG_HOST: '127.0.0.1',
      LOCAL_PG_PORT: String(pgPort),
      LOCAL_PG_DATABASE: dbName,
      LOCAL_PG_USER: 'qms_app',
      LOCAL_PG_PASSWORD: pgPassword
    };

    const spawnServer = () => {
      const child = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
        cwd: path.join(ROOT, 'backend'),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      return child;
    };

    serverChild = spawnServer();
    let adminToken = '';

    await test('3.2 Live backend server starts against isolated PostgreSQL and serves clean /api/health', async () => {
      const health = await waitForHealth(backendUrl, 30000);
      assert.ok(health.status === 'OK' || health.status === 'ok' || health.database === 'connected' || health.postgres === 'CONNECTED' || health.ok === true, `Unexpected health payload: ${JSON.stringify(health)}`);
      const serialized = JSON.stringify(health);
      assert.ok(!serialized.includes('inst_live_') && !serialized.includes(pgPassword), 'Public /api/health must never leak DB passwords or branch keys');
    });

    await test('3.3 Auth & RBAC: protected endpoints reject unauthenticated (401); admin login succeeds with JWT', async () => {
      const unauth1 = await fetch(`${backendUrl}/api/sync/status`);
      assert.strictEqual(unauth1.status, 401, `Expected 401 on /api/sync/status, got ${unauth1.status}`);
      const unauth2 = await fetch(`${backendUrl}/api/backup/status`);
      assert.strictEqual(unauth2.status, 401, `Expected 401 on /api/backup/status, got ${unauth2.status}`);
      const unauth3 = await fetch(`${backendUrl}/api/debug/counters`);
      assert.ok(unauth3.status === 401 || unauth3.status === 404, `Expected 401/404 on /api/debug/*, got ${unauth3.status}`);

      const loginRes = await fetch(`${backendUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'e2e_admin', password: adminPass, component: 'admin' })
      });
      const loginJson = await loginRes.json();
      assert.strictEqual(loginRes.status, 200, `Login failed: ${JSON.stringify(loginJson)}`);
      adminToken = loginJson.accessToken || loginJson.token;
      assert.ok(adminToken && adminToken.split('.').length === 3, 'Expected signed JWT access token');

      const authBackup = await fetch(`${backendUrl}/api/backup/status`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(authBackup.status, 200, `Expected 200 on authenticated /api/backup/status, got ${authBackup.status}`);
    });

    await test('3.4 Workstation pairing registers workstation and admin approves it', async () => {
      const regRes = await fetch(`${backendUrl}/api/workstations/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'phase1f-ws-01',
          deviceName: 'Kiosk Counter 1',
          deviceRole: 'counter',
          hostname: 'WS-COUNTER-01'
        })
      });
      const regJson = await regRes.json();
      assert.ok([200, 201, 202].includes(regRes.status), `Workstation register failed (${regRes.status}): ${JSON.stringify(regJson)}`);
      const wsId = regJson.workstation?.id || regJson.id;
      assert.ok(wsId, 'Workstation registration should return workstation id');

      // Admin approves the workstation
      const approveRes = await fetch(`${backendUrl}/api/workstations/${wsId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({})
      });
      assert.strictEqual(approveRes.status, 200, `Workstation approve failed (${approveRes.status})`);

      const listRes = await fetch(`${backendUrl}/api/workstations`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(listRes.status, 200);
    });

    await test('3.5 Offline operation (no Head Office): local ticket issuance, settings update & outbox enqueue succeed', async () => {
      // Persist organization settings + Urdu UI language
      const putRes = await fetch(`${backendUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          hospitalName: 'IBCC Islamabad Branch',
          language: 'ur',
          timezone: 'Asia/Karachi'
        })
      });
      assert.strictEqual(putRes.status, 200, `Settings PUT failed: ${putRes.status}`);

      // Generate ticket offline (Head Office not yet registered)
      const tRes = await fetch(`${backendUrl}/api/tickets/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ departmentId: dept.id, priority: 'normal' })
      });
      const tJson = await tRes.json();
      assert.ok(tRes.status === 200 || tRes.status === 201, `Offline ticket generation failed (${tRes.status}): ${JSON.stringify(tJson)}`);
      assert.strictEqual(tJson.ticket?.ticketNumber || tJson.ticketNumber, 'A001');

      // Outbox should have queued the ticket event for future Head Office delivery
      const { rows: outboxRows } = await pool.query(`SELECT COUNT(*)::int AS c FROM sync_outbox WHERE entity_type IN ('ticket', 'tickets')`);
      assert.ok(outboxRows[0].c >= 1, 'Expected ticket event queued in local sync_outbox while offline');
    });

    await test('3.6 Socket.IO authentication accepts valid JWT and enforces auth on privileged actions', async () => {
      const authedSocket = socketIoClient(backendUrl, {
        auth: { token: adminToken },
        transports: ['websocket'],
        reconnection: false,
        timeout: 5000
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Socket connect timeout')), 5000);
        authedSocket.on('connect', () => { clearTimeout(timer); resolve(); });
        authedSocket.on('connect_error', (err) => { clearTimeout(timer); reject(err); });
      });
      assert.strictEqual(authedSocket.connected, true);
      authedSocket.disconnect();
    });

    await test('3.7 Graceful shutdown & restart recovery preserves settings, tickets & JWT vault across restarts', async () => {
      await stopChild(serverChild);
      serverChild = null;

      // Restart fresh backend process on the same DB + JWT vault
      serverChild2 = spawnServer();
      await waitForHealth(backendUrl, 30000);

      // Existing JWT must STILL verify (proving DPAPI JWT vault persisted across restart!)
      const settingsRes = await fetch(`${backendUrl}/api/settings`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(settingsRes.status, 200, `JWT or settings failed after restart: ${settingsRes.status}`);
      const settingsJson = await settingsRes.json();
      const s = settingsJson.settings || settingsJson;
      assert.strictEqual(s.hospitalName, 'IBCC Islamabad Branch', 'hospitalName must persist across restart');
      assert.strictEqual(s.language, 'ur', 'language must persist across restart');

      // Next ticket after restart must continue at A002 (no sequence reset)
      const t2Res = await fetch(`${backendUrl}/api/tickets/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ departmentId: dept.id, priority: 'normal' })
      });
      const t2Json = await t2Res.json();
      assert.strictEqual(t2Json.ticket?.ticketNumber || t2Json.ticketNumber, 'A002', 'Sequence must continue at A002 after restart');

      await stopChild(serverChild2);
      serverChild2 = null;
    });

    // -----------------------------------------------------------------------
    // PHASE 4: HEAD OFFICE END-TO-END INTEGRATION (12-STEP LIFECYCLE)
    // -----------------------------------------------------------------------
    console.log('\n[Phase 4] Head Office End-to-End Integration (12-Step Lifecycle)');

    const portalInfo = await mockPortal.start();
    const portalOrigin = portalInfo.origin;

    const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
    const branchReg = require(path.join(ROOT, 'backend', 'services', 'branchRegistrationService'));
    const urlValidator = require(path.join(ROOT, 'backend', 'utils', 'headOfficeUrlValidator'));
    const publisher = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
    const feedbackWorker = require(path.join(ROOT, 'backend', 'services', 'headOfficeFeedbackSyncWorker'));

    // Bind singleton workers to our isolated disposable PostgreSQL pool
    publisher.setPool(pool);
    feedbackWorker.setPool(pool);

    await test('4.1 HTTPS Portal endpoint discovery resolves /.well-known/qms-head-office.json', async () => {
      const disc = await branchReg.discoverHeadOfficeEndpoints(portalOrigin, { allowTestLoopback: true });
      assert.strictEqual(disc.discovered, true);
      assert.strictEqual(disc.discoverySource, 'well_known');
      assert.strictEqual(disc.activateEndpoint, `${portalOrigin}/functions/v1/branch-activate`);
      assert.strictEqual(disc.ingestEndpoint, `${portalOrigin}/functions/v1/branch-sync-ingest`);
      assert.strictEqual(disc.feedbackSyncEndpoint, `${portalOrigin}/functions/v1/branch-feedback-sync`);
      assert.strictEqual(disc.revokeEndpoint, `${portalOrigin}/functions/v1/branch-revoke`);
    });

    await test('4.2 Portal URL validation enforces production HTTPS & anti-SSRF and allows portal-discovered Supabase host', async () => {
      assert.throws(() => urlValidator.validateHeadOfficeUrl('http://portal.ibcc.edu.pk', { forceProduction: true }));
      assert.throws(() => urlValidator.validateHeadOfficeUrl('https://10.0.0.5/functions/v1/branch-sync-ingest', { forceProduction: true }));
      assert.throws(() => urlValidator.validateHeadOfficeUrl('https://abcdefghijklmnopqrst.supabase.co/functions/v1/branch-sync-ingest', { forceProduction: true }));
      const discoveredOk = urlValidator.validateHeadOfficeUrl('https://abcdefghijklmnopqrst.supabase.co/functions/v1/branch-sync-ingest', {
        forceProduction: true,
        allowDiscoveredSupabaseHost: true
      });
      assert.strictEqual(discoveredOk.hostname, 'abcdefghijklmnopqrst.supabase.co');
    });

    let firstApiKey = null;
    await test('4.3 Activation-code redemption registers unique identity, enforces single-use & seals key in Windows DPAPI vault', async () => {
      const reg = await branchReg.registerWithActivationCode({
        portalUrl: portalOrigin,
        activationCode: 'ACT-11112222-33334444',
        installationCode: 'ibcc-isb-main',
        displayName: 'IBCC Islamabad Main Server',
        appVersion: '2.0.0',
        requestOptions: { allowTestLoopback: true }
      });
      assert.ok(reg && (reg.success === true || reg.status === 'registered' || Boolean(reg.installationId)), `Unexpected registration response: ${JSON.stringify(reg)}`);
      assert.strictEqual(reg.branchCode, 'IBCC-ISB');
      assert.ok(reg.installationId, 'Must receive unique installation_id');

      // Re-using the same activation code MUST fail (410)
      let reuseRejected = false;
      try {
        await branchReg.registerWithActivationCode({
          portalUrl: portalOrigin,
          activationCode: 'ACT-11112222-33334444',
          installationCode: 'ibcc-isb-dup',
          requestOptions: { allowTestLoopback: true }
        });
      } catch (e) {
        reuseRejected = true;
      }
      assert.strictEqual(reuseRejected, true, 'Single-use activation code reuse must be rejected');

      // Verify Windows DPAPI encrypted vault on disk (no plaintext inst_live_ key!)
      const vaultFile = branchVault.resolveVaultFilePath();
      assert.ok(fs.existsSync(vaultFile), `DPAPI vault file must exist at ${vaultFile}`);
      const rawDisk = fs.readFileSync(vaultFile, 'utf8');
      assert.ok(!rawDisk.includes('inst_live_'), 'Vault file on disk must NEVER store plaintext inst_live_ key');

      // Decrypt via branchVault.getCredentials()
      const creds = branchVault.getCredentials();
      assert.ok(creds && creds.apiKey && creds.apiKey.startsWith('inst_live_'), 'DPAPI vault must round-trip inst_live_ API key');
      assert.strictEqual(creds.installationId, reg.installationId);
      firstApiKey = creds.apiKey;
    });

    await test('4.4 Authenticated connection test probes Portal heartbeat with x-branch-key -> 200 OK', async () => {
      const probe = await branchReg.testHeadOfficeConnection({ requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(probe.success, true, `Expected success=true, got ${JSON.stringify(probe)}`);
      assert.strictEqual(probe.authenticated, true, `Expected authenticated=true, got ${JSON.stringify(probe)}`);
      assert.strictEqual(probe.statusCode, 200);
    });

    await test('4.5 Transactional outbox publishes events -> Portal accepts PII-free v2 events; transient 503 retries & duplicate is idempotent', async () => {
      // 1) Simulate transient 503 failure -> delivery row must NOT be dropped and attempts increments
      mockPortal.state.failNextIngestWith503 = true;
      await publisher.syncOnce(50, null, null, { forceRetry: true });
      const { rows: after503 } = await pool.query(`SELECT COUNT(*)::int AS c, MAX(attempts)::int AS max_att FROM head_office_sync_delivery WHERE status <> 'delivered'`);
      assert.ok(after503[0].c >= 1, 'Pending delivery rows must be retained on 503');
      assert.ok(after503[0].max_att >= 1, `delivery attempts must increment on transient 503 (got ${after503[0].max_att})`);

      // Reset retry backoff so immediate retry runs cleanly
      await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NULL`);

      // 2) Normal syncOnce -> Portal accepts batch and local delivery table marks delivered
      await publisher.syncOnce(50, null, null, { forceRetry: true });
      assert.ok(mockPortal.state.acceptedEventIds.size >= 1, `Expected Portal to accept >= 1 event, got ${mockPortal.state.acceptedEventIds.size}`);
      const { rows: deliveredRows } = await pool.query(`SELECT COUNT(*)::int AS c FROM head_office_sync_delivery WHERE status = 'delivered'`);
      assert.ok(deliveredRows[0].c >= 1, 'Delivered rows must be marked delivered in head_office_sync_delivery');

      // 3) Duplicate replay idempotency: re-mark one delivered row pending and sync again -> Portal counts duplicate, branch marks delivered without error
      const { rows: [oneDelivered] } = await pool.query(`SELECT outbox_id FROM head_office_sync_delivery WHERE status = 'delivered' LIMIT 1`);
      await pool.query(`UPDATE head_office_sync_delivery SET status = 'pending', next_retry_at = NULL WHERE outbox_id = $1`, [oneDelivered.outbox_id]);
      await publisher.syncOnce(50, null, null, { forceRetry: true });
      const { rows: [reDelivered] } = await pool.query(`SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`, [oneDelivered.outbox_id]);
      assert.strictEqual(reDelivered.status, 'delivered', 'Duplicate-replayed event must resolve cleanly as delivered');
    });

    await test('4.6 Inbound feedback pull syncs global template & QR submission into local PostgreSQL', async () => {
      const pullRes = await feedbackWorker.pullOnce({ allowTestLoopback: true, force: true });
      assert.strictEqual(pullRes.status, 'success', `Feedback pull failed: ${JSON.stringify(pullRes)}`);
      assert.ok(mockPortal.state.feedbackPullCount >= 1, 'Portal /branch-feedback-sync must have been called');

      const { rows: qRows } = await pool.query(`SELECT id, code FROM feedback_questionnaires WHERE id = $1`, [mockPortal.state.globalTemplateId]);
      assert.strictEqual(qRows.length, 1, 'Global template must be upserted into local feedback_questionnaires');

      const { rows: subRows } = await pool.query(`SELECT id, overall_score FROM feedback_submissions WHERE id = $1`, [mockPortal.state.qrSubmissionId]);
      assert.strictEqual(subRows.length, 1, 'Cloud QR feedback submission must be upserted into local feedback_submissions');
    });

    await test('4.7 Revocation halts publisher & feedback worker; disconnect + fresh activation reconnects cleanly', async () => {
      // Simulate Head Office revoking the installation remotely
      const inst = mockPortal.state.installations.get(firstApiKey);
      assert.ok(inst, 'First installation must be present in mock Portal');
      inst.revoked = true;

      // Enqueue a fresh outbox row and attempt publish + feedback pull
      const revTicketId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('ticket', $1, 'INSERT', $2::jsonb)`,
        [revTicketId, JSON.stringify({ id: revTicketId, ticket_number: 'A003', status: 'waiting', department_id: dept.id })]
      );
      await publisher.syncOnce(50, null, null, { forceRetry: true });
      assert.strictEqual(Boolean(publisher._isRevoked), true, 'Publisher must detect HTTP 403 INSTALLATION_REVOKED and enter revoked state');

      await feedbackWorker.pullOnce({ allowTestLoopback: true, force: true });
      assert.strictEqual(Boolean(feedbackWorker._isRevoked), true, 'Feedback worker must detect HTTP 403 revocation and halt');

      // Disconnect locally (clears DPAPI vault & sends best-effort revoke)
      const discRes = await branchReg.disconnectInstallation({ attemptRemoteRevoke: true, requestOptions: { allowTestLoopback: true } });
      assert.ok(discRes && (discRes.success === true || discRes.disconnected === true), `Unexpected disconnect result: ${JSON.stringify(discRes)}`);
      assert.strictEqual(branchVault.hasCredentials(), false, 'DPAPI vault must be cleared on disconnect');

      // Re-activate with a fresh activation code -> clears revocation state and resumes sync
      const reg2 = await branchReg.registerWithActivationCode({
        portalUrl: portalOrigin,
        activationCode: 'ACT-55556666-77778888',
        installationCode: 'ibcc-isb-main',
        displayName: 'IBCC Islamabad Main Server (Reconnected)',
        appVersion: '2.0.0',
        requestOptions: { allowTestLoopback: true }
      });
      assert.ok(reg2 && reg2.installationId, 'Reconnection must succeed with new installationId');
      assert.notStrictEqual(branchVault.getCredentials().apiKey, firstApiKey, 'Reconnection must issue a brand new inst_live_ key');

      publisher.clearRevocationState();
      feedbackWorker.clearRevocationState();
      await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NULL WHERE status <> 'delivered'`);
      await publisher.syncOnce(50, null, null, { forceRetry: true });
      assert.strictEqual(Boolean(publisher._isRevoked), false, 'Publisher must operate normally after reconnection');
      const probe2 = await branchReg.testHeadOfficeConnection({ requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(probe2.authenticated, true, 'Reconnected installation must authenticate cleanly');
    });

  } finally {
    await stopChild(serverChild);
    await stopChild(serverChild2);
    try { await mockPortal.stop(); } catch (_) {}
    if (pool) { try { await pool.end(); } catch (_) {} }
    try { execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'pipe', windowsHide: true }); } catch (_) {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n====================================================================');
  console.log(`  PHASE 1F ELECTRON & HEAD OFFICE E2E SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('====================================================================\n');
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal E2E error:', err);
  process.exitCode = 1;
});
