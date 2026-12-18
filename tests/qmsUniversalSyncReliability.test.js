'use strict';

/**
 * ============================================================================
 * HitzQMS Universal — Production Synchronization Reliability Regression Suite
 * ============================================================================
 *
 * Covers all 12 required production reliability scenarios strictly in isolated
 * temporary PostgreSQL clusters, temporary ProgramData/runtime roots, and a
 * local loopback mock Head Office HTTPS/HTTP gateway.
 *
 * ZERO production Supabase calls. ZERO modifications to any real branch server.
 *
 * Scenarios:
 *  1. Fresh installation (install-pg.ps1 + migrations + universal preflight)
 *  2. Upgrade of an existing installation (backup + preserve DB, vault, outbox, HO config, .env, port)
 *  3. Cold backend startup (real backend/server.js child process reading .env QMS_DISABLE_CLOUD_SYNC=0)
 *  4. Full Windows reboot simulation (clean stop of backend + PG, cold restart with SYSTEM-like env)
 *  5. .env cloud-sync setting precedence (all 6 precedence combinations + main.js + qmsRuntimePaths.js)
 *  6. SYSTEM DPAPI vault access (real DPAPI encrypt/decrypt, S-1-5-18 guard, downgrade/scope rejection, legacy salt)
 *  7. Automatic publisher initialization (auto-start on valid vault + 0, no-start on unconfigured / 1)
 *  8. Heartbeat delivery (empty batch POST [], online transition, clock skew, 401/403/mismatch handling)
 *  9. Pending outbox FIFO delivery (historical events behind unmapped noise, original IDs/timestamps/sequences, partial ACK, per-aggregate fencing)
 * 10. Department synchronization and event PII validation (department.created/updated/deleted, counter current_ticket_number, dept metadata on tickets/counters, recursive 422 PII guard)
 * 11. Service-duration calculations (SQL fn_complete_ticket, fn_call_next_ticket auto-complete, localDAL, historical served_at===completed_at, analyticsReportService)
 * 12. Multiple installation identities using the same universal build (6 branches: Bahawalpur + 5 branches, unique activation/vaults, zero cross-branch bleed, 403 spoofing guard)
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const qmsRuntimePaths = require(path.join(ROOT, 'backend', 'config', 'qmsRuntimePaths'));
const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
const {
  mapOutboxToDomainEvent,
  sanitizePayload,
  computeTicketDurations,
  isProhibitedField
} = require(path.join(ROOT, 'backend', 'services', 'branchEventMapper'));
const { HeadOfficeSyncPublisher } = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
const branchRegistrationService = require(path.join(ROOT, 'backend', 'services', 'branchRegistrationService'));
const analyticsReportService = require(path.join(ROOT, 'backend', 'services', 'analyticsReportService'));
const { startIsolatedTestCluster } = require(path.join(ROOT, 'tests', 'helpers', 'isolatedTestPg'));

const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const PG_CTL_EXE = path.join(PG_BIN_DIR, 'pg_ctl.exe');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Machine-level variables a real Windows service inherits that the cold-boot scenarios must keep.
// PSModuleAnalysisCachePath (set machine-wide on CI runner images) points Windows PowerShell 5.1 at a
// prebuilt module cache; without it every powershell.exe start re-scans modules (~17 s on the runner)
// and the backend's DPAPI calls time out. It does not affect QMS configuration.
const MACHINE_ENV_PASSTHROUGH = process.env.PSModuleAnalysisCachePath
  ? { PSModuleAnalysisCachePath: process.env.PSModuleAnalysisCachePath }
  : {};

let passed = 0;
let failed = 0;
const results = [];

async function runScenario(num, title, fn) {
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    passed++;
    results.push({ num, title, status: 'PASS', ms });
    console.log(`  PASS [${num}/13]: ${title} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - start;
    failed++;
    results.push({ num, title, status: 'FAIL', ms, error: err.message });
    console.error(`  FAIL [${num}/13]: ${title} (${ms}ms)`);
    console.error(`    ${err.stack || err.message}`);
  }
}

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

function findProhibitedKeysDeep(obj, prefix = '') {
  const hits = [];
  if (!obj || typeof obj !== 'object') return hits;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      hits.push(...findProhibitedKeysDeep(item, `${prefix}[${idx}]`));
    });
    return hits;
  }
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (isProhibitedField(k)) {
      hits.push(full);
    }
    if (v && typeof v === 'object') {
      hits.push(...findProhibitedKeysDeep(v, full));
    }
  }
  return hits;
}

/**
 * Local loopback mock Head Office Gateway replicating real branch-activate &
 * branch-sync-ingest contracts (including 422 PII quarantine, 403 spoofing/revocation,
 * 401 auth, partial ACK, and duplicate idempotency).
 */
function createMockHeadOfficeGateway() {
  const state = {
    installations: new Map(), // apiKey -> { branchId, installationId, branchCode, branchName, status }
    activationCodes: new Map(), // code -> { branchId, branchCode, branchName, used }
    heartbeats: [],
    ingestedEvents: [],
    seenEventIds: new Set(),
    partialAckMode: false,
    rejectNextWith422: false,
    online: true
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid JSON' }));
        return;
      }

      if (!state.online) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Gateway offline' }));
        return;
      }

      const urlPath = (req.url || '').split('?')[0];

      // 1. Activation code exchange
      if (req.method === 'POST' && urlPath.endsWith('/branch-activate')) {
        const code = String(parsed.activation_code || '').trim().toUpperCase();
        const entry = state.activationCodes.get(code);
        if (!entry || entry.used) {
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Activation code invalid or already used' }));
          return;
        }
        entry.used = true;
        const installationId = crypto.randomUUID();
        const apiKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
        state.installations.set(apiKey, {
          branchId: entry.branchId,
          installationId,
          branchCode: entry.branchCode,
          branchName: entry.branchName,
          status: 'active'
        });
        const addr = server.address();
        const base = `http://127.0.0.1:${addr.port}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          branch_id: entry.branchId,
          branch_code: entry.branchCode,
          branch_name: entry.branchName,
          installation_id: installationId,
          installation_code: parsed.installation_code || 'qms-main',
          installation_name: parsed.display_name || 'Main Server',
          api_key: apiKey,
          ingest_endpoint: `${base}/functions/v1/branch-sync-ingest`,
          registered_at: new Date().toISOString()
        }));
        return;
      }

      // 2. Watermark Bootstrap Endpoint (C-4 Phase 2 / Portal Phase 1 contract)
      if (req.method === 'GET' && urlPath.endsWith('/branch-sync-watermarks')) {
        const key = req.headers['x-branch-key'];
        const inst = key ? state.installations.get(String(key)) : null;
        if (!inst) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid or rotated branch installation key' }));
          return;
        }
        if (inst.status === 'revoked' || inst.status === 'suspended') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            code: inst.status === 'revoked' ? 'INSTALLATION_REVOKED' : 'INSTALLATION_SUSPENDED',
            error: `Installation ${inst.status} by Head Office`
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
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
        }));
        return;
      }

      // 3. Event ingestion & authenticated heartbeat
      if (req.method === 'POST' && urlPath.endsWith('/branch-sync-ingest')) {
        const key = req.headers['x-branch-key'];
        const inst = key ? state.installations.get(String(key)) : null;
        if (!inst) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid or rotated branch installation key' }));
          return;
        }
        if (inst.status === 'revoked' || inst.status === 'suspended') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: `Installation ${inst.status} by Head Office` }));
          return;
        }
        // Like the real branch-sync-ingest, accept the { events: [...], ui_activity } envelope.
        if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.events)) {
          state.lastUiActivity = parsed.ui_activity || null;
          parsed = parsed.events;
        }
        if (!Array.isArray(parsed)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Batch must be an array' }));
          return;
        }

        const serverTime = new Date().toISOString();
        if (parsed.length === 0) {
          state.heartbeats.push({
            branchId: inst.branchId,
            installationId: inst.installationId,
            at: serverTime
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            branch_id: inst.branchId,
            installation_id: inst.installationId,
            server_time: serverTime,
            accepted_ids: [],
            accepted_count: 0,
            duplicate_count: 0
          }));
          return;
        }

        // Cross-branch spoofing check + PII quarantine validation
        for (const ev of parsed) {
          if (ev.branch_id !== inst.branchId) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Cross-branch spoofing rejected' }));
            return;
          }
          const piiHits = findProhibitedKeysDeep(ev.payload);
          if (piiHits.length > 0 || state.rejectNextWith422) {
            state.rejectNextWith422 = false;
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              success: false,
              error: `Payload contains prohibited PII fields: ${piiHits.join(', ')}`,
              rejected_ids: [{ event_id: ev.event_id, permanent: true, reason: `Prohibited PII: ${piiHits.join(', ')}` }]
            }));
            return;
          }
        }

        const eventsToAccept = state.partialAckMode ? parsed.slice(0, 1) : parsed;
        if (state.partialAckMode) {
          state.partialAckMode = false;
        }

        const acceptedIds = [];
        let acceptedCount = 0;
        let duplicateCount = 0;
        for (const ev of eventsToAccept) {
          acceptedIds.push(ev.event_id);
          if (state.seenEventIds.has(ev.event_id)) {
            duplicateCount++;
          } else {
            state.seenEventIds.add(ev.event_id);
            state.ingestedEvents.push(ev);
            acceptedCount++;
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          branch_id: inst.branchId,
          installation_id: inst.installationId,
          server_time: serverTime,
          accepted_ids: acceptedIds,
          accepted_count: acceptedCount,
          duplicate_count: duplicateCount
        }));
        return;
      }

      // 3. Feedback pull endpoint (no-op empty response so feedback worker stays quiet)
      if (req.method === 'GET' && urlPath.endsWith('/branch-feedback-sync')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, globalTemplates: [], qrSubmissions: [] }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Not found' }));
    });
  });

  return {
    server,
    state,
    registerInstallation({ branchId, installationId, apiKey, branchCode = 'IBCC-TEST', branchName = 'Test Branch', status = 'active' }) {
      state.installations.set(apiKey, { branchId, installationId, branchCode, branchName, status });
    },
    createActivationCode({ code, branchId, branchCode, branchName }) {
      state.activationCodes.set(code.toUpperCase(), { branchId, branchCode, branchName, used: false });
    },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function httpGetJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode, body: JSON.parse(data) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('HTTP timeout'));
    });
  });
}

async function waitForCondition(predicate, timeoutMs = 15000, pollMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

function spawnBackendProcess(envOverrides, preloadPath = null) {
  const logs = [];
  const nodeArgs = [];
  if (preloadPath) {
    nodeArgs.push('-r', preloadPath);
  }
  nodeArgs.push(path.join(ROOT, 'backend', 'server.js'));
  const child = spawn(process.execPath, nodeArgs, {
    cwd: path.join(ROOT, 'backend'),
    env: envOverrides,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  child.stdout.on('data', (d) => logs.push(d.toString('utf8')));
  child.stderr.on('data', (d) => logs.push(d.toString('utf8')));
  return {
    child,
    getLogs: () => logs.join(''),
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch (_) {}
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  };
}

async function main() {
  console.log('========================================================================');
  console.log('  HitzQMS Universal — Production Sync Reliability Regression Suite');
  console.log('========================================================================\n');

  const savedEnv = { ...process.env };
  const tmpRoots = [];
  const pgDirsToStop = [];
  const gateway = createMockHeadOfficeGateway();
  const gatewayBaseUrl = await gateway.start();
  const ingestEndpoint = `${gatewayBaseUrl}/functions/v1/branch-sync-ingest`;

  let freshTmpRoot = null;
  let freshPgDataDir = null;
  let freshPgPort = null;
  let freshCredsPath = null;
  let freshRuntimePath = null;
  let freshProgramDataDir = null;
  let coldCluster = null;

  try {
    // ========================================================================
    // SCENARIO 1: Fresh installation
    // ========================================================================
    await runScenario(1, 'Fresh installation (install-pg.ps1 + 52 migrations + universal preflight)', async () => {
      freshTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-fresh-install-'));
      tmpRoots.push(freshTmpRoot);
      freshProgramDataDir = path.join(freshTmpRoot, 'HitzQMS');
      fs.mkdirSync(freshProgramDataDir, { recursive: true });
      freshPgDataDir = path.join(freshProgramDataDir, 'pgdata');
      freshCredsPath = path.join(freshProgramDataDir, 'credentials.json');
      freshRuntimePath = path.join(freshProgramDataDir, 'qms-runtime.json');
      const pgLogPath = path.join(freshProgramDataDir, 'pg-install.log');
      pgDirsToStop.push(freshPgDataDir);

      // Run real installer/postgresql/install-pg.ps1 in isolated non-admin test mode (-Port 0 auto-selects within 5435..5445)
      execFileSync(
        PS_EXE,
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', path.join(ROOT, 'installer', 'postgresql', 'install-pg.ps1'),
          '-PgBinDir', PG_BIN_DIR,
          '-DataDir', freshPgDataDir,
          '-Port', '0',
          '-ServiceName', `HitzQMS-Test-${process.pid}`,
          '-CredentialsPath', freshCredsPath,
          '-RuntimeConfigPath', freshRuntimePath,
          '-MigrationsDir', MIGRATIONS_DIR,
          '-LogPath', pgLogPath,
          '-InstallerVersion', '2.0.0',
          '-AllowNonAdmin'
        ],
        {
          env: { ...process.env, QMS_TEST_MODE: '1', QMS_ALLOW_NON_ADMIN: '1' },
          encoding: 'utf8',
          timeout: 180000,
          windowsHide: true
        }
      );

      assert.ok(fs.existsSync(path.join(freshPgDataDir, 'PG_VERSION')), 'Fresh cluster PG_VERSION must exist');
      assert.ok(fs.existsSync(freshCredsPath), 'credentials.json must exist');
      assert.ok(fs.existsSync(freshRuntimePath), 'qms-runtime.json must exist');

      const creds = JSON.parse(fs.readFileSync(freshCredsPath, 'utf8'));
      assert.ok(creds.port >= 5435 && creds.port <= 5445, `Fresh install port must be within HitzQMS bounded range 5435..5445, got ${creds.port}`);
      freshPgPort = creds.port;
      assert.strictEqual(creds.database, 'hospital_qms');
      assert.strictEqual(creds.user, 'qms_app');

      const pool = new Pool(creds);
      try {
        const { rows: migs } = await pool.query('SELECT filename FROM schema_migrations ORDER BY filename');
        assert.ok(migs.some((m) => m.filename === '052_fix_ticket_completion_service_duration.sql'), 'Migration 052 must be applied');
        assert.ok(migs.some((m) => m.filename === '053_head_office_department_snapshots.sql'), 'Migration 053 must be applied');
        const { rows: settings } = await pool.query('SELECT hospital_name FROM system_settings LIMIT 1');
        assert.strictEqual(settings[0].hospital_name, 'Organization Name', 'Fresh install must have universal default Organization Name');
        assert.ok(!/Lahore|Peshawar|Bahawalpur|IBCC/i.test(settings[0].hospital_name), 'Fresh install must have zero hardcoded branch identity');
        const { rows: hoRows } = await pool.query('SELECT display_name FROM head_office_config LIMIT 1');
        if (hoRows.length > 0) {
          assert.ok(!/Lahore|Peshawar|Bahawalpur|IBCC/i.test(hoRows[0].display_name || ''), 'head_office_config must have zero hardcoded branch name');
        }
      } finally {
        await pool.end();
      }

      // Verify universal build preflight checks (no hardcoded Lahore/IBCC references in installer scripts)
      const startBat = fs.readFileSync(path.join(ROOT, 'installer', 'backend', 'start-backend-service.bat'), 'utf8');
      assert.ok(startBat.includes('C:\\ProgramData\\HitzQMS'));
      // Same rule as scripts/build-universal-v2.js: clearing an inherited QMS_LAHORE_PRODUCT
      // (set "QMS_LAHORE_PRODUCT=") is allowed; setting it to any value is not.
      assert.ok(!/HospitalQMS-IBCC-Lahore|ibcc-lahore|QMS_LAHORE_PRODUCT=[^\s"]/i.test(startBat), 'start-backend-service.bat must pass universal preflight');
      const installBackendPs1 = fs.readFileSync(path.join(ROOT, 'installer', 'backend', 'install-backend-service.ps1'), 'utf8');
      assert.ok(installBackendPs1.includes('NT AUTHORITY\\SYSTEM'), 'Backend scheduled task must run as NT AUTHORITY\\SYSTEM');
      assert.ok(!/HospitalQMS-IBCC-Lahore|IBCC Lahore/i.test(installBackendPs1));
    });

    // ========================================================================
    // SCENARIO 2: Upgrade of an existing installation
    // ========================================================================
    await runScenario(2, 'Upgrade preserves PostgreSQL DB, DPAPI vault, outbox/delivery, Head Office config, .env, and custom port', async () => {
      const creds = JSON.parse(fs.readFileSync(freshCredsPath, 'utf8'));
      const pool = new Pool(creds);
      const deptId = crypto.randomUUID();
      const customHoBranchId = crypto.randomUUID();
      const customHoInstallId = crypto.randomUUID();
      const customApiKey = `inst_live_${'a'.repeat(48)}`;
      const envFilePath = path.join(freshProgramDataDir, '.env');
      const vaultDir = path.join(freshProgramDataDir, 'vault');
      const vaultFile = path.join(vaultDir, 'branch_installation.dpapi');
      let pendingOutboxCountBefore = 0;

      try {
        // Seed operational data + Head Office config + pending outbox + delivery record
        await pool.query(
          `INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active)
           VALUES ($1, 'Attestation Desk', 'ATT', 'A', 10, TRUE)`,
          [deptId]
        );
        await pool.query(
          `UPDATE head_office_config
           SET enabled = TRUE,
               auto_sync_enabled = TRUE,
               portal_url = 'https://portal.example.org',
               service_url = 'https://portal.example.org',
               branch_id = $1,
               branch_code = 'IBCC-BWP',
               branch_name = 'IBCC Bahawalpur Regional Office',
               display_name = 'IBCC Bahawalpur Regional Office',
               installation_id = $2,
               installation_code = 'ibcc-bwp-main',
               pairing_status = 'registered'`,
          [customHoBranchId, customHoInstallId]
        );
        const { rows: obRows } = await pool.query('SELECT id, operation_id FROM sync_outbox ORDER BY id ASC');
        assert.ok(obRows.length >= 1, 'Outbox must contain seeded department row');
        pendingOutboxCountBefore = obRows.length;
        await pool.query(
          `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts)
           VALUES ($1, $2, 'pending', 1) ON CONFLICT (outbox_id) DO NOTHING`,
          [obRows[0].id, obRows[0].operation_id]
        );
      } finally {
        await pool.end();
      }

      // Persist .env with QMS_DISABLE_CLOUD_SYNC=0 and custom serverPort in qms-runtime.json
      fs.writeFileSync(envFilePath, 'QMS_DISABLE_CLOUD_SYNC=0\nCUSTOM_SITE_KEY=preserve_me\n', 'utf8');
      const rt = JSON.parse(fs.readFileSync(freshRuntimePath, 'utf8'));
      rt.serverPort = 5207;
      rt.hospitalName = 'IBCC Bahawalpur Regional Office';
      fs.writeFileSync(freshRuntimePath, JSON.stringify(rt, null, 2), 'utf8');

      // Seed real DPAPI vault in isolated ProgramData\HitzQMS\vault
      const prevTestEnv = { NODE_ENV: process.env.NODE_ENV, QMS_DEV: process.env.QMS_DEV, QMS_RUNTIME_ROOT: process.env.QMS_RUNTIME_ROOT, QMS_ALLOW_HTTP_HEAD_OFFICE: process.env.QMS_ALLOW_HTTP_HEAD_OFFICE };
      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = freshProgramDataDir;
        process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
        branchVault.resetCache();
        branchVault.saveCredentials({
          installationId: customHoInstallId,
          branchId: customHoBranchId,
          apiKey: customApiKey,
          endpoint: ingestEndpoint,
          branchCode: 'IBCC-BWP',
          branchName: 'IBCC Bahawalpur Regional Office'
        });
      } finally {
        for (const [k, v] of Object.entries(prevTestEnv)) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
      }
      assert.ok(fs.existsSync(vaultFile), 'DPAPI vault file must exist before upgrade');
      const vaultRawBefore = fs.readFileSync(vaultFile, 'utf8');

      // Seed a superuser-owned supervisor override key row so we prove complete backup + restore of public.qms_supervisor_override_*
      const suPool = new Pool({ ...creds, user: 'postgres' });
      let overrideKeysBefore = 0;
      try {
        await suPool.query(
          `INSERT INTO public.qms_supervisor_override_keys (key_id, key_secret, status)
           VALUES ('test-backup-verify-key', decode($1, 'hex'), 'retired')
           ON CONFLICT (key_id) DO NOTHING`,
          [crypto.randomBytes(32).toString('hex')]
        );
        const { rows: [kc] } = await suPool.query(`SELECT COUNT(*)::int AS cnt FROM public.qms_supervisor_override_keys`);
        overrideKeysBefore = kc.cnt;
        assert.ok(overrideKeysBefore >= 1, 'Must have at least 1 row in qms_supervisor_override_keys for backup verification');
      } finally {
        await suPool.end();
      }

      // Run pre-upgrade backup script (COMPLETE backup via superuser)
      const backupRoot = path.join(freshProgramDataDir, 'upgrade-backups', 'test-upgrade-bak');
      execFileSync(
        PS_EXE,
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', path.join(ROOT, 'installer', 'postgresql', 'backup-before-upgrade.ps1'),
          '-ProgramDataDir', freshProgramDataDir,
          '-BackupRoot', backupRoot,
          '-PgBinDir', PG_BIN_DIR,
          '-InstallerVersion', '2.0.0'
        ],
        { encoding: 'utf8', timeout: 60000, windowsHide: true }
      );
      assert.ok(fs.existsSync(path.join(backupRoot, '.env')), 'Pre-upgrade backup must copy .env');
      assert.ok(fs.existsSync(path.join(backupRoot, 'vault', 'branch_installation.dpapi')), 'Pre-upgrade backup must copy DPAPI vault');
      assert.ok(fs.existsSync(path.join(backupRoot, 'hospital_qms.pre-upgrade.sql')), 'Pre-upgrade backup must capture COMPLETE pg_dump');
      assert.ok(fs.existsSync(path.join(backupRoot, 'RESTORE_INSTRUCTIONS.txt')), 'Pre-upgrade backup must emit RESTORE_INSTRUCTIONS.txt');

      const manifest = JSON.parse(fs.readFileSync(path.join(backupRoot, 'manifest.json'), 'utf8'));
      assert.strictEqual(manifest.pgDumpSucceeded, true, 'pgDumpSucceeded must be true');
      assert.strictEqual(manifest.backupCompleteness, 'complete', `Expected complete backup, got: ${manifest.backupCompleteness}`);
      assert.strictEqual(manifest.dumpUser, 'postgres', 'Complete backup must run as postgres superuser');
      assert.strictEqual(manifest.excludedTables.length, 0, 'Complete backup must exclude zero tables');
      assert.ok(manifest.supervisorOverrideTablesIncluded.length >= 4, `Expected all 4 qms_supervisor_override_* tables included, got: ${JSON.stringify(manifest.supervisorOverrideTablesIncluded)}`);
      assert.strictEqual(manifest.tableRowCounts['public.qms_supervisor_override_keys'], overrideKeysBefore, 'manifest.tableRowCounts must capture exact override key row count');

      // Actually RESTORE hospital_qms.pre-upgrade.sql into a brand-new empty DB and verify exact table & row-count parity!
      const psqlExe = path.join(PG_BIN_DIR, 'psql.exe');
      const restoreDbName = 'hospital_qms_restore_verify';
      const suEnv = { ...process.env, PGPASSWORD: creds.password };
      execFileSync(psqlExe, ['-h', '127.0.0.1', '-p', String(creds.port), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS ${restoreDbName};`, '-c', `CREATE DATABASE ${restoreDbName} OWNER qms_app;`], { env: suEnv, stdio: 'pipe', windowsHide: true });
      execFileSync(psqlExe, ['-h', '127.0.0.1', '-p', String(creds.port), '-U', 'postgres', '-d', restoreDbName, '-v', 'ON_ERROR_STOP=1', '-f', path.join(backupRoot, 'hospital_qms.pre-upgrade.sql')], { env: suEnv, stdio: 'pipe', windowsHide: true });
      const restorePool = new Pool({ ...creds, user: 'postgres', database: restoreDbName });
      try {
        const { rows: [rDept] } = await restorePool.query(`SELECT COUNT(*)::int AS cnt FROM public.departments`);
        const { rows: [rOutbox] } = await restorePool.query(`SELECT COUNT(*)::int AS cnt FROM public.sync_outbox`);
        const { rows: [rKeys] } = await restorePool.query(`SELECT COUNT(*)::int AS cnt FROM public.qms_supervisor_override_keys`);
        assert.strictEqual(rDept.cnt, manifest.tableRowCounts['public.departments'], 'Restored departments count must match manifest');
        assert.strictEqual(rOutbox.cnt, manifest.tableRowCounts['public.sync_outbox'], 'Restored sync_outbox count must match manifest');
        assert.strictEqual(rKeys.cnt, overrideKeysBefore, 'Restored qms_supervisor_override_keys count must match original');
      } finally {
        await restorePool.end();
        execFileSync(psqlExe, ['-h', '127.0.0.1', '-p', String(creds.port), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS ${restoreDbName};`], { env: suEnv, stdio: 'pipe', windowsHide: true });
      }

      // Also verify honest partial labeling when superuser auth is unavailable (never claims complete!)
      const partialBackupRoot = path.join(freshProgramDataDir, 'upgrade-backups', 'test-partial-bak');
      // A partial dump is an UNVERIFIED backup: the hardened script must block the upgrade
      // (exit 13, BACKUP_FAILED) while still writing an honestly labeled partial manifest.
      let partialExit = 0;
      let partialStdout = '';
      try {
        partialStdout = execFileSync(
          PS_EXE,
          [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', path.join(ROOT, 'installer', 'postgresql', 'backup-before-upgrade.ps1'),
            '-ProgramDataDir', freshProgramDataDir,
            '-BackupRoot', partialBackupRoot,
            '-PgBinDir', PG_BIN_DIR,
            '-SuperuserPassword', 'intentionally_wrong_superuser_pw',
            '-InstallerVersion', '2.0.0'
          ],
          { encoding: 'utf8', timeout: 60000, windowsHide: true }
        );
      } catch (err) {
        partialExit = err.status;
        partialStdout = String(err.stdout || '');
      }
      assert.strictEqual(partialExit, 13, 'Partial (unverified) backup must exit 13 to block the upgrade');
      assert.ok(/BACKUP_FAILED\|.*completeness=partial_excluding_superuser_override_tables\|verified=False/.test(partialStdout), `Partial backup must report BACKUP_FAILED with partial completeness, got: ${partialStdout}`);
      const partialManifest = JSON.parse(fs.readFileSync(path.join(partialBackupRoot, 'manifest.json'), 'utf8'));
      assert.strictEqual(partialManifest.backupCompleteness, 'partial_excluding_superuser_override_tables', 'Partial fallback must NEVER be labeled complete');
      assert.strictEqual(partialManifest.verified, false, 'Partial fallback must never be marked verified');
      assert.ok(partialManifest.excludedTables.length === 4, 'Partial manifest must list all 4 excluded override tables');
      assert.ok(fs.existsSync(path.join(partialBackupRoot, 'hospital_qms.pre-upgrade.partial.sql')), 'Partial dump must use .partial.sql filename');

      // Re-run install-pg.ps1 in upgrade mode (existing PG_VERSION detected)
      execFileSync(
        PS_EXE,
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', path.join(ROOT, 'installer', 'postgresql', 'install-pg.ps1'),
          '-PgBinDir', PG_BIN_DIR,
          '-DataDir', freshPgDataDir,
          '-Port', String(freshPgPort),
          '-ServiceName', `HitzQMS-Test-${process.pid}`,
          '-CredentialsPath', freshCredsPath,
          '-RuntimeConfigPath', freshRuntimePath,
          '-MigrationsDir', MIGRATIONS_DIR,
          '-LogPath', path.join(freshProgramDataDir, 'pg-install.log'),
          '-InstallerVersion', '2.0.0',
          '-AllowNonAdmin'
        ],
        {
          env: { ...process.env, QMS_TEST_MODE: '1', QMS_ALLOW_NON_ADMIN: '1' },
          encoding: 'utf8',
          timeout: 180000,
          windowsHide: true
        }
      );

      // Verify EVERYTHING survived upgrade intact
      assert.strictEqual(fs.readFileSync(vaultFile, 'utf8'), vaultRawBefore, 'Live DPAPI vault must be completely unchanged');
      const envAfter = fs.readFileSync(envFilePath, 'utf8');
      assert.ok(envAfter.includes('QMS_DISABLE_CLOUD_SYNC=0'), '.env QMS_DISABLE_CLOUD_SYNC=0 must be preserved');
      assert.ok(envAfter.includes('CUSTOM_SITE_KEY=preserve_me'), 'Custom .env entries must be preserved');
      const rtAfter = JSON.parse(fs.readFileSync(freshRuntimePath, 'utf8'));
      assert.strictEqual(rtAfter.serverPort, 5207, 'Existing custom HTTP port must be preserved across upgrade');
      assert.strictEqual(rtAfter.hospitalName, 'IBCC Bahawalpur Regional Office');

      const poolAfter = new Pool(JSON.parse(fs.readFileSync(freshCredsPath, 'utf8')));
      try {
        const { rows: deptAfter } = await poolAfter.query('SELECT name, code FROM departments WHERE id = $1', [deptId]);
        assert.strictEqual(deptAfter.length, 1);
        assert.strictEqual(deptAfter[0].name, 'Attestation Desk');
        const { rows: hoAfter } = await poolAfter.query('SELECT portal_url, branch_id, branch_code, installation_id, pairing_status FROM head_office_config LIMIT 1');
        assert.strictEqual(hoAfter[0].portal_url, 'https://portal.example.org');
        assert.strictEqual(hoAfter[0].branch_id, customHoBranchId);
        assert.strictEqual(hoAfter[0].installation_id, customHoInstallId);
        assert.strictEqual(hoAfter[0].pairing_status, 'registered');
        const { rows: obAfter } = await poolAfter.query('SELECT COUNT(*)::int AS c FROM sync_outbox');
        assert.ok(obAfter[0].c >= pendingOutboxCountBefore, 'sync_outbox rows must be preserved');
        const { rows: delAfter } = await poolAfter.query('SELECT COUNT(*)::int AS c FROM head_office_sync_delivery');
        assert.strictEqual(delAfter[0].c, 1, 'head_office_sync_delivery records must be preserved');
      } finally {
        await poolAfter.end();
      }
    });

    // ========================================================================
    // SCENARIO 5: .env cloud-sync setting precedence
    // ========================================================================
    await runScenario(5, '.env cloud-sync precedence (OS overrides, persisted .env=0/1, empty var, no synthesized default)', async () => {
      // 5a: applyUniversalProductDefaults MUST NOT synthesize QMS_DISABLE_CLOUD_SYNC
      const cleanEnv = {};
      qmsRuntimePaths.applyUniversalProductDefaults(cleanEnv);
      assert.strictEqual(cleanEnv.QMS_UNIVERSAL_PRODUCT, '1');
      assert.strictEqual(cleanEnv.QMS_BRANCH_KEY, 'qms-universal');
      assert.strictEqual(cleanEnv.QMS_DISABLE_CLOUD_SYNC, undefined, 'applyUniversalProductDefaults must NOT synthesize QMS_DISABLE_CLOUD_SYNC');

      // 5b: Behavioural verification of main.js buildBackendChildEnv() for packaged universal spawns
      // (replaces fragile static substring slicing with real exported function execution).
      const mainCheckTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-main-env-'));
      tmpRoots.push(mainCheckTmp);
      const mainCheckScript = path.join(mainCheckTmp, 'check-main-child-env.js');
      fs.writeFileSync(
        mainCheckScript,
        [
          "'use strict';",
          "const Module = require('module');",
          "const path = require('path');",
          `const root = ${JSON.stringify(ROOT)};`,
          `const userDataDir = ${JSON.stringify(mainCheckTmp)};`,
          "const origLoad = Module._load;",
          "Module._load = function(req) {",
          "  if (req === 'electron') {",
          "    return {",
          "      app: { isPackaged: true, name: 'hitzqms-test', getPath: () => userDataDir, setPath: () => {}, getAppPath: () => root, requestSingleInstanceLock: () => false, quit: () => {}, exit: () => {}, on: () => {}, once: () => {}, whenReady: () => new Promise(() => {}) },",
          "      BrowserWindow: class { static getAllWindows() { return []; } },",
          "      shell: { openExternal: () => {} }, ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },",
          "      dialog: { showMessageBox: async () => ({ response: 0 }), showErrorBox: () => {} },",
          "      powerSaveBlocker: { start: () => 1, stop: () => {}, isStarted: () => false },",
          "      powerMonitor: { on: () => {} }, screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }), getAllDisplays: () => [] }",
          "    };",
          "  }",
          "  return origLoad.apply(this, arguments);",
          "};",
          "const mainExports = require(path.join(root, 'main.js'));",
          "const backendDir = path.join(root, 'backend');",
          "const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };",
          "const unsetOut = mainExports.buildBackendChildEnv({ baseEnv: base, portToUse: 5200, backendDir, packaged: true, lahoreDev: false, peshawarDev: false, universalProduct: true, explicitOsFlag: undefined });",
          "const emptyOut = mainExports.buildBackendChildEnv({ baseEnv: { ...base, QMS_DISABLE_CLOUD_SYNC: '  ' }, portToUse: 5200, backendDir, packaged: true, lahoreDev: false, peshawarDev: false, universalProduct: true, explicitOsFlag: undefined });",
          "const zeroOut = mainExports.buildBackendChildEnv({ baseEnv: { ...base, QMS_DISABLE_CLOUD_SYNC: '0' }, portToUse: 5200, backendDir, packaged: true, lahoreDev: false, peshawarDev: false, universalProduct: true, explicitOsFlag: '0' });",
          "const oneOut = mainExports.buildBackendChildEnv({ baseEnv: { ...base, QMS_DISABLE_CLOUD_SYNC: '1' }, portToUse: 5200, backendDir, packaged: true, lahoreDev: false, peshawarDev: false, universalProduct: true, explicitOsFlag: '1' });",
          "console.log(JSON.stringify({",
          "  unsetHasKey: Object.prototype.hasOwnProperty.call(unsetOut, 'QMS_DISABLE_CLOUD_SYNC'),",
          "  emptyHasKey: Object.prototype.hasOwnProperty.call(emptyOut, 'QMS_DISABLE_CLOUD_SYNC'),",
          "  zeroVal: zeroOut.QMS_DISABLE_CLOUD_SYNC,",
          "  oneVal: oneOut.QMS_DISABLE_CLOUD_SYNC,",
          "  nodeEnv: unsetOut.NODE_ENV,",
          "  host: unsetOut.HOST",
          "}));"
        ].join('\n'),
        'utf8'
      );
      const mainCheckOut = execFileSync(process.execPath, [mainCheckScript], {
        cwd: ROOT,
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, APPDATA: mainCheckTmp, LOCALAPPDATA: mainCheckTmp },
        encoding: 'utf8',
        windowsHide: true
      }).trim().split(/\r?\n/).pop();
      const mainCheckRes = JSON.parse(mainCheckOut);
      assert.strictEqual(mainCheckRes.unsetHasKey, false, 'main.js buildBackendChildEnv must NOT synthesize QMS_DISABLE_CLOUD_SYNC=1 for packaged universal spawns');
      assert.strictEqual(mainCheckRes.emptyHasKey, false, 'main.js buildBackendChildEnv must strip empty-string QMS_DISABLE_CLOUD_SYNC');
      assert.strictEqual(mainCheckRes.zeroVal, '0', 'main.js buildBackendChildEnv must preserve explicit OS QMS_DISABLE_CLOUD_SYNC=0');
      assert.strictEqual(mainCheckRes.oneVal, '1', 'main.js buildBackendChildEnv must preserve explicit OS QMS_DISABLE_CLOUD_SYNC=1');
      assert.strictEqual(mainCheckRes.nodeEnv, 'production');
      assert.strictEqual(mainCheckRes.host, '0.0.0.0');

      // 5c: Real server.js precedence evaluation via lightweight child harness (tests exact lines 41-134 of server.js)
      const precTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-prec-'));
      tmpRoots.push(precTmp);
      const envZeroPath = path.join(precTmp, 'zero.env');
      const envOnePath = path.join(precTmp, 'one.env');
      fs.writeFileSync(envZeroPath, 'QMS_DISABLE_CLOUD_SYNC=0\nPORT=5299\n', 'utf8');
      fs.writeFileSync(envOnePath, 'QMS_DISABLE_CLOUD_SYNC=1\nPORT=5299\n', 'utf8');

      // Extract exact env bootstrap block from backend/server.js and run it in isolated node processes
      const serverCode = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
      const startMarker = '// Candidate paths for .env in development, pkg, and Electron packaged modes';
      const endMarker = '// Unconditionally scrub all legacy SUPABASE_*';
      const bootstrapSnippet = serverCode.slice(serverCode.indexOf(startMarker), serverCode.indexOf(endMarker));
      const runnerScript = path.join(precTmp, 'eval-env.js');
      fs.writeFileSync(
        runnerScript,
        `const fs = require('fs'); const path = require('path'); const execPath = process.execPath; const __dirnameOrig = __dirname;\n` +
        `const __dir = ${JSON.stringify(path.join(ROOT, 'backend'))};\n` +
        bootstrapSnippet
          .replace(/__dirname/g, '__dir')
          .replace(/require\('\.\/config\/qmsRuntimePaths'\)/g, `require(${JSON.stringify(path.join(ROOT, 'backend', 'config', 'qmsRuntimePaths.js'))})`)
          .replace(/require\("dotenv"\)/g, `require(${JSON.stringify(path.join(ROOT, 'backend', 'node_modules', 'dotenv'))})`) +
        `\nconsole.log(JSON.stringify({ QMS_DISABLE_CLOUD_SYNC: process.env.QMS_DISABLE_CLOUD_SYNC, PORT: process.env.PORT, envPath }));\n`,
        'utf8'
      );

      const evalCase = (envObj) => {
        const cleanBase = {
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
          ALLUSERSPROFILE: precTmp,
          PROGRAMDATA: precTmp,
          NODE_ENV: 'production',
          QMS_UNIVERSAL_PRODUCT: '1',
          ...envObj
        };
        const out = execFileSync(process.execPath, [runnerScript], { env: cleanBase, encoding: 'utf8', windowsHide: true });
        const jsonLine = out.trim().split(/\r?\n/).pop();
        return JSON.parse(jsonLine);
      };

      // Case A: OS unset + .env has 0 -> '0'
      assert.strictEqual(evalCase({ DOTENV_CONFIG_PATH: envZeroPath }).QMS_DISABLE_CLOUD_SYNC, '0');
      // Case B: OS unset + .env has 1 -> '1'
      assert.strictEqual(evalCase({ DOTENV_CONFIG_PATH: envOnePath }).QMS_DISABLE_CLOUD_SYNC, '1');
      // Case C: OS explicit '1' + .env has '0' -> '1' (Windows override wins!)
      assert.strictEqual(evalCase({ DOTENV_CONFIG_PATH: envZeroPath, QMS_DISABLE_CLOUD_SYNC: '1' }).QMS_DISABLE_CLOUD_SYNC, '1');
      // Case D: OS explicit '0' + .env has '1' -> '0' (Windows override wins!)
      assert.strictEqual(evalCase({ DOTENV_CONFIG_PATH: envOnePath, QMS_DISABLE_CLOUD_SYNC: '0' }).QMS_DISABLE_CLOUD_SYNC, '0');
      // Case E: OS empty '' + .env has '0' -> '0' (empty string does NOT overwrite .env!)
      assert.strictEqual(evalCase({ DOTENV_CONFIG_PATH: envZeroPath, QMS_DISABLE_CLOUD_SYNC: '' }).QMS_DISABLE_CLOUD_SYNC, '0');
      // Case F: Explicit OS PORT override preserved over .env PORT=5299
      assert.strictEqual(evalCase({ DOTENV_CONFIG_PATH: envZeroPath, PORT: '5205' }).PORT, '5205');
    });

    // ========================================================================
    // SCENARIO 6: SYSTEM DPAPI vault access & security enforcement
    // ========================================================================
    await runScenario(6, 'SYSTEM DPAPI vault access (CurrentUser DPAPI roundtrip, S-1-5-18 enforcement, downgrade/scope rejection, legacy salt)', async () => {
      const vaultTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-dpapi-'));
      tmpRoots.push(vaultTmp);
      const prev = { ...process.env };
      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = vaultTmp;
        process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
        branchVault.resetCache();

        const testCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: ingestEndpoint,
          branchCode: 'IBCC-BWP',
          branchName: 'IBCC Bahawalpur'
        };

        // Real Windows DPAPI CurrentUser roundtrip
        branchVault.saveCredentials(testCreds);
        branchVault.resetCache();
        const decrypted = branchVault.getCredentials();
        assert.strictEqual(decrypted.apiKey, testCreds.apiKey);
        assert.strictEqual(decrypted.branchId, testCreds.branchId);
        assert.strictEqual(decrypted.installationId, testCreds.installationId);

        // Production SYSTEM SID guard: non-SYSTEM SID MUST fail closed
        branchVault.setSidResolverForTest(() => 'S-1-5-21-123456789-123456789-123456789-1001');
        assert.throws(
          () => branchVault.getCredentials({ forceProduction: true, forceReload: true }),
          (err) => err && err.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED',
          'Non-SYSTEM caller must fail closed with DPAPI_SYSTEM_IDENTITY_REQUIRED'
        );

        // SYSTEM SID (S-1-5-18) allowed (note: with forceProduction, URL must be https; test validation too!)
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        const prodCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://unygusdidjexyehptagy.supabase.co/functions/v1/branch-sync-ingest'
        };
        branchVault.saveCredentials(prodCreds, { forceProduction: true });
        branchVault.resetCache();
        const prodDecrypted = branchVault.getCredentials({ forceProduction: true });
        assert.strictEqual(prodDecrypted.apiKey, prodCreds.apiKey);

        // Reject LocalMachine scope violation
        const vaultFile = path.join(vaultTmp, 'vault', 'branch_installation.dpapi');
        const rawEnv = JSON.parse(fs.readFileSync(vaultFile, 'utf8'));
        const badScope = { ...rawEnv, scope: 'LocalMachine' };
        fs.writeFileSync(vaultFile, JSON.stringify(badScope, null, 2), 'utf8');
        branchVault.resetCache();
        assert.throws(
          () => branchVault.getCredentials({ forceProduction: true }),
          (err) => err && err.code === 'VAULT_SCOPE_VIOLATION'
        );

        // Reject fallback downgrade mode on Windows
        const badMode = { ...rawEnv, mode: 'aes256_gcm_fallback' };
        fs.writeFileSync(vaultFile, JSON.stringify(badMode, null, 2), 'utf8');
        branchVault.resetCache();
        assert.throws(
          () => branchVault.getCredentials({ forceProduction: true }),
          (err) => err && err.code === 'VAULT_DOWNGRADE_REJECTED'
        );

        // Verify legacy Lahore entropy salt decryption still works for upgraded vaults
        const legacySaltB64 = Buffer.from('hitzqms-ibcc-lahore-branch-vault-v1', 'utf8').toString('base64');
        const plainB64 = Buffer.from(JSON.stringify(prodCreds), 'utf8').toString('base64');
        const psEncryptLegacy = `Add-Type -AssemblyName System.Security; $c=[System.Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String('${plainB64}'),[Convert]::FromBase64String('${legacySaltB64}'),[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($c)`;
        const legacyCipher = execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', psEncryptLegacy], { encoding: 'utf8', windowsHide: true }).trim();
        fs.writeFileSync(vaultFile, JSON.stringify({ version: '1.0.0', mode: 'windows_dpapi', scope: 'CurrentUser', ciphertext: legacyCipher }, null, 2), 'utf8');
        branchVault.resetCache();
        const legacyUnpacked = branchVault.getCredentials({ forceProduction: true });
        assert.strictEqual(legacyUnpacked.apiKey, prodCreds.apiKey, 'Legacy entropy salt vault must decrypt cleanly');
      } finally {
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in prev)) delete process.env[k]; }
        Object.assign(process.env, prev);
      }
    });

    // ========================================================================
    // SCENARIOS 3, 4, 7: Cold backend startup, Auto publisher init, Full reboot cycle
    // ========================================================================
    let coldRuntimeRoot = null;
    let coldBranchId = null;
    let coldInstallId = null;
    let coldApiKey = null;
    let coldHttpsPreloadPath = null;
    const coldMockHttpsEndpoint = 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest';

    await runScenario(3, 'Cold backend startup loads QMS_DISABLE_CLOUD_SYNC=0 from .env and syncs automatically', async () => {
      coldCluster = await startIsolatedTestCluster({ tmpPrefix: 'hitzqms-cold-boot-' });
      coldRuntimeRoot = coldCluster.runtimeDir;
      coldBranchId = crypto.randomUUID();
      coldInstallId = crypto.randomUUID();
      coldApiKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
      gateway.registerInstallation({
        branchId: coldBranchId,
        installationId: coldInstallId,
        apiKey: coldApiKey,
        branchCode: 'IBCC-BWP',
        branchName: 'IBCC Bahawalpur'
      });

      // Test-only preload redirecting ONLY mock-headoffice.hitzqms.test HTTPS calls to our local loopback mock gateway
      // (blocks all other external hosts so zero real external network calls can ever occur).
      const mockGatewayUrl = new URL(gatewayBaseUrl);
      coldHttpsPreloadPath = path.join(coldRuntimeRoot, 'mock-https-redirect.cjs');
      fs.writeFileSync(
        coldHttpsPreloadPath,
        [
          "'use strict';",
          "const http = require('http');",
          "const https = require('https');",
          "https.request = function patchedHttpsRequest(urlOrOpts, optsOrCb, maybeCb) {",
          "  const opts = typeof urlOrOpts === 'string' || urlOrOpts instanceof URL",
          "    ? Object.assign({ hostname: new URL(urlOrOpts).hostname, path: new URL(urlOrOpts).pathname + new URL(urlOrOpts).search }, typeof optsOrCb === 'object' ? optsOrCb : {})",
          "    : Object.assign({}, urlOrOpts);",
          "  const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;",
          "  const host = String(opts.hostname || opts.host || '').toLowerCase();",
          "  if (host === 'mock-headoffice.hitzqms.test') {",
          `    const fwd = { hostname: '127.0.0.1', port: ${Number(mockGatewayUrl.port)}, path: opts.path || '/functions/v1/branch-sync-ingest', method: opts.method || 'POST', headers: Object.assign({}, opts.headers, { host: '127.0.0.1' }), timeout: opts.timeout };`,
          "    return http.request(fwd, cb);",
          "  }",
          "  throw new Error('Blocked unexpected external HTTPS host in regression test: ' + host);",
          "};"
        ].join('\n'),
        'utf8'
      );

      // Write credentials.json & .env (with QMS_DISABLE_CLOUD_SYNC=0)
      fs.writeFileSync(path.join(coldRuntimeRoot, 'credentials.json'), JSON.stringify(coldCluster.appCfg, null, 2), 'utf8');
      fs.writeFileSync(path.join(coldRuntimeRoot, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');

      // Provision real DPAPI vault in coldRuntimeRoot/vault with production-valid HTTPS endpoint
      const prev = { ...process.env };
      try {
        process.env.NODE_ENV = 'development';
        process.env.QMS_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = coldRuntimeRoot;
        delete process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
        branchVault.resetCache();
        branchVault.saveCredentials({
          installationId: coldInstallId,
          branchId: coldBranchId,
          apiKey: coldApiKey,
          endpoint: coldMockHttpsEndpoint,
          branchCode: 'IBCC-BWP',
          branchName: 'IBCC Bahawalpur'
        });
      } finally {
        for (const k of Object.keys(process.env)) { if (!(k in prev)) delete process.env[k]; }
        Object.assign(process.env, prev);
      }

      // Seed a department in DB before cold boot so outbox has a pending historical event
      const seedPool = new Pool(coldCluster.appCfg);
      const coldDeptId = crypto.randomUUID();
      try {
        await seedPool.query(
          `INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active)
           VALUES ($1, 'Equivalence', 'EQV', 'E', 12, TRUE)`,
          [coldDeptId]
        );
      } finally {
        await seedPool.end();
      }

      const httpPort = await getFreePort();
      const evBefore = gateway.state.ingestedEvents.length;

      // Spawn REAL backend/server.js WITHOUT QMS_DISABLE_CLOUD_SYNC in OS env!
      const childEnv = {
        ...MACHINE_ENV_PASSTHROUGH,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERNAME: process.env.USERNAME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        NODE_ENV: 'development',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: coldRuntimeRoot,
        PORT: String(httpPort),
        HOST: '127.0.0.1',
        LOCAL_PG_HOST: coldCluster.appCfg.host,
        LOCAL_PG_PORT: String(coldCluster.appCfg.port),
        LOCAL_PG_DATABASE: coldCluster.appCfg.database,
        LOCAL_PG_USER: coldCluster.appCfg.user,
        LOCAL_PG_PASSWORD: coldCluster.appCfg.password,
        QMS_CHROMIUM_WARMUP_MS: '-1',
        HEADLESS: '1'
      };
      const proc = spawnBackendProcess(childEnv, coldHttpsPreloadPath);
      try {
        const healthy = await waitForCondition(async () => {
          try {
            const r = await httpGetJson(`http://127.0.0.1:${httpPort}/api/health`);
            return r.statusCode === 200 && r.body && r.body.database === 'Connected' ? r.body : null;
          } catch (_) {
            return null;
          }
        }, 25000);

        assert.ok(healthy, `Cold backend failed to reach healthy state. Logs:\n${proc.getLogs()}`);
        assert.strictEqual(healthy.cloudSync.disabled, false, `Cold backend must respect .env QMS_DISABLE_CLOUD_SYNC=0! Health=${JSON.stringify(healthy.cloudSync)}\nLogs:\n${proc.getLogs()}`);
        assert.notStrictEqual(healthy.cloudSync.status, 'DISABLED', 'Cloud sync must NOT be DISABLED on cold boot');

        // Wait for publisher to initialize AND automatically deliver the seeded historical department event!
        const deliveredColdDept = await waitForCondition(() => {
          const fresh = gateway.state.ingestedEvents.slice(evBefore);
          return fresh.find((e) => e.event_type === 'department.created' && e.payload && e.payload.department_id === coldDeptId) || null;
        }, 15000);
        assert.ok(
          proc.getLogs().includes('Starting background cloud synchronization loop'),
          `Publisher must initialize automatically on cold boot. Logs:\n${proc.getLogs()}`
        );
        assert.ok(deliveredColdDept, `Cold backend must automatically deliver seeded historical department event to Head Office! Logs:\n${proc.getLogs()}`);
        assert.strictEqual(deliveredColdDept.payload.department_name, 'Equivalence');
      } finally {
        await proc.stop();
      }
    });

    await runScenario(7, 'Automatic publisher initialization (auto-starts when configured+enabled; stays silent when paused or unconfigured)', async () => {
      // 7a: Explicit QMS_DISABLE_CLOUD_SYNC=1 in OS env overrides .env=0 -> publisher MUST NOT start
      const portPaused = await getFreePort();
      const procPaused = spawnBackendProcess({
        ...MACHINE_ENV_PASSTHROUGH,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERNAME: process.env.USERNAME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        NODE_ENV: 'development',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: coldRuntimeRoot,
        QMS_DISABLE_CLOUD_SYNC: '1',
        PORT: String(portPaused),
        HOST: '127.0.0.1',
        LOCAL_PG_HOST: coldCluster.appCfg.host,
        LOCAL_PG_PORT: String(coldCluster.appCfg.port),
        LOCAL_PG_DATABASE: coldCluster.appCfg.database,
        LOCAL_PG_USER: coldCluster.appCfg.user,
        LOCAL_PG_PASSWORD: coldCluster.appCfg.password,
        QMS_CHROMIUM_WARMUP_MS: '-1',
        HEADLESS: '1'
      });
      try {
        const healthPaused = await waitForCondition(async () => {
          try {
            const r = await httpGetJson(`http://127.0.0.1:${portPaused}/api/health`);
            return r.statusCode === 200 && r.body && r.body.database === 'Connected' ? r.body : null;
          } catch (_) { return null; }
        }, 20000);
        assert.ok(healthPaused, `Paused backend failed to boot. Logs:\n${procPaused.getLogs()}`);
        assert.strictEqual(healthPaused.cloudSync.disabled, true, 'Explicit OS QMS_DISABLE_CLOUD_SYNC=1 must pause sync');
        assert.strictEqual(healthPaused.cloudSync.status, 'DISABLED');
        assert.ok(!procPaused.getLogs().includes('Starting background cloud synchronization loop'), 'Publisher must NOT start when paused');
      } finally {
        await procPaused.stop();
      }

      // 7b: Unconfigured branch (no DPAPI vault) with QMS_DISABLE_CLOUD_SYNC=0 -> standalone mode, publisher MUST NOT start
      const uncfgRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-uncfg-'));
      tmpRoots.push(uncfgRuntime);
      fs.writeFileSync(path.join(uncfgRuntime, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
      fs.writeFileSync(path.join(uncfgRuntime, 'credentials.json'), JSON.stringify(coldCluster.appCfg, null, 2), 'utf8');
      const portUncfg = await getFreePort();
      const procUncfg = spawnBackendProcess({
        ...MACHINE_ENV_PASSTHROUGH,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERNAME: process.env.USERNAME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        NODE_ENV: 'development',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: uncfgRuntime,
        PORT: String(portUncfg),
        HOST: '127.0.0.1',
        LOCAL_PG_HOST: coldCluster.appCfg.host,
        LOCAL_PG_PORT: String(coldCluster.appCfg.port),
        LOCAL_PG_DATABASE: coldCluster.appCfg.database,
        LOCAL_PG_USER: coldCluster.appCfg.user,
        LOCAL_PG_PASSWORD: coldCluster.appCfg.password,
        QMS_CHROMIUM_WARMUP_MS: '-1',
        HEADLESS: '1'
      });
      try {
        const healthUncfg = await waitForCondition(async () => {
          try {
            const r = await httpGetJson(`http://127.0.0.1:${portUncfg}/api/health`);
            return r.statusCode === 200 && r.body && r.body.database === 'Connected' ? r.body : null;
          } catch (_) { return null; }
        }, 20000);
        assert.ok(healthUncfg, `Unconfigured backend failed to boot. Logs:\n${procUncfg.getLogs()}`);
        assert.strictEqual(healthUncfg.cloudSync.status, 'UNCONFIGURED');
        assert.ok(!procUncfg.getLogs().includes('Starting background cloud synchronization loop'), 'Publisher must NOT start without DPAPI credentials');
      } finally {
        await procUncfg.stop();
      }
    });

    await runScenario(4, 'Full reboot cycle simulation (PostgreSQL stop/restart + cold minimal env startup preserves QMS_DISABLE_CLOUD_SYNC=0)', async () => {
      // Stop isolated PostgreSQL cluster cleanly (simulating Windows shutdown)
      execFileSync(PG_CTL_EXE, ['-D', coldCluster.pgDataDir, '-m', 'fast', 'stop'], { stdio: 'ignore', windowsHide: true });

      // Restart PostgreSQL cluster cold (simulating Windows boot)
      execFileSync(
        PG_CTL_EXE,
        ['-D', coldCluster.pgDataDir, '-l', path.join(coldCluster.tmpDir, 'pg-reboot.log'), '-o', `-p ${coldCluster.appCfg.port} -k "${coldCluster.tmpDir}" -h 127.0.0.1`, 'start'],
        { stdio: 'ignore', windowsHide: true }
      );

      // Start fresh cold backend process matching start-backend-service.bat minimal env (no QMS_DISABLE_CLOUD_SYNC in OS env)
      const rebootPort = await getFreePort();
      const hbBeforeReboot = gateway.state.heartbeats.length;
      const procReboot = spawnBackendProcess({
        ...MACHINE_ENV_PASSTHROUGH,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERNAME: process.env.USERNAME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        NODE_ENV: 'development',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: coldRuntimeRoot,
        PORT: String(rebootPort),
        HOST: '127.0.0.1',
        LOCAL_PG_HOST: coldCluster.appCfg.host,
        LOCAL_PG_PORT: String(coldCluster.appCfg.port),
        LOCAL_PG_DATABASE: coldCluster.appCfg.database,
        LOCAL_PG_USER: coldCluster.appCfg.user,
        LOCAL_PG_PASSWORD: coldCluster.appCfg.password,
        QMS_CHROMIUM_WARMUP_MS: '-1',
        HEADLESS: '1'
      }, coldHttpsPreloadPath);
      try {
        const healthReboot = await waitForCondition(async () => {
          try {
            const r = await httpGetJson(`http://127.0.0.1:${rebootPort}/api/health`);
            return r.statusCode === 200 && r.body && r.body.database === 'Connected' ? r.body : null;
          } catch (_) { return null; }
        }, 25000);
        assert.ok(healthReboot, `Post-reboot backend failed to boot. Logs:\n${procReboot.getLogs()}`);
        assert.strictEqual(healthReboot.cloudSync.disabled, false, 'QMS_DISABLE_CLOUD_SYNC=0 must survive full DB+backend reboot cycle');
        const hbReceived = await waitForCondition(() => gateway.state.heartbeats.length > hbBeforeReboot, 15000);
        assert.ok(
          procReboot.getLogs().includes('Starting background cloud synchronization loop'),
          `Publisher must auto-initialize after reboot cycle. Logs:\n${procReboot.getLogs()}`
        );
        assert.ok(hbReceived, `Post-reboot backend must send live Head Office heartbeat automatically. Logs:\n${procReboot.getLogs()}`);
      } finally {
        await procReboot.stop();
      }
    });

    // ========================================================================
    // SCENARIO 8: Heartbeat delivery
    // ========================================================================
    await runScenario(8, 'Heartbeat delivery (POST [], online event, timestamps, 401 auth error, 403 revocation)', async () => {
      const prev = { ...process.env };
      const hbCluster = await startIsolatedTestCluster({ tmpPrefix: 'hitzqms-hb-' });
      const hbPool = new Pool(hbCluster.appCfg);
      const publisher = new HeadOfficeSyncPublisher({ pool: hbPool });
      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = hbCluster.runtimeDir;
        process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';

        const bId = crypto.randomUUID();
        const iId = crypto.randomUUID();
        const key = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
        gateway.registerInstallation({ branchId: bId, installationId: iId, apiKey: key });

        branchVault.resetCache();
        branchVault.saveCredentials({ installationId: iId, branchId: bId, apiKey: key, endpoint: ingestEndpoint });

        let connectivityEvents = [];
        publisher.on('connectivityChange', (online) => connectivityEvents.push(online));

        const hbCountBefore = gateway.state.heartbeats.length;
        const ok = await publisher.checkConnectivity();
        assert.strictEqual(ok, true, 'Heartbeat checkConnectivity must return true');
        assert.strictEqual(publisher.isOnline, true);
        assert.ok(publisher.getStatus().lastHeartbeatAt, 'lastHeartbeatAt must be populated');
        assert.ok(publisher.getStatus().lastServerTime, 'lastServerTime must be populated');
        assert.strictEqual(typeof publisher.getStatus().clockSkewSeconds, 'number');
        assert.strictEqual(gateway.state.heartbeats.length, hbCountBefore + 1, 'Gateway must have received empty-array heartbeat POST');
        assert.deepStrictEqual(connectivityEvents, [true]);

        // 401 on invalid key
        const badProbe = await publisher.probeConnection({
          installationId: iId,
          branchId: bId,
          apiKey: `inst_live_${'f'.repeat(48)}`,
          endpoint: ingestEndpoint
        });
        assert.strictEqual(badProbe.success, false);
        assert.strictEqual(badProbe.statusCode, 401);
        assert.strictEqual(badProbe.isAuthError, true);

        // 403 revoked
        gateway.state.installations.get(key).status = 'revoked';
        const revOk = await publisher.checkConnectivity();
        assert.strictEqual(revOk, false);
        assert.strictEqual(publisher.isRevoked, true);
        gateway.state.installations.get(key).status = 'active';
      } finally {
        publisher.stop();
        await hbPool.end();
        hbCluster.stop();
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in prev)) delete process.env[k]; }
        Object.assign(process.env, prev);
      }
    });

    // ========================================================================
    // SCENARIO 9 & 10: Pending outbox FIFO delivery + Department sync + Counter ticket_number + PII validation
    // ========================================================================
    const fifoCluster = await startIsolatedTestCluster({ tmpPrefix: 'hitzqms-fifo-dept-' });
    const fifoPool = new Pool(fifoCluster.appCfg);
    const fifoPub = new HeadOfficeSyncPublisher({ pool: fifoPool });

    try {
      await runScenario(9, 'Pending outbox FIFO delivery (historical rows behind unmapped noise, original IDs/timestamps, partial ACK, fencing)', async () => {
        const prev = { ...process.env };
        try {
          process.env.NODE_ENV = 'test';
          process.env.QMS_DEV = '1';
          process.env.QMS_RUNTIME_ROOT = fifoCluster.runtimeDir;
          process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
          process.env.QMS_DISABLE_CLOUD_SYNC = '0';

          const bId = crypto.randomUUID();
          const iId = crypto.randomUUID();
          const key = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
          gateway.registerInstallation({ branchId: bId, installationId: iId, apiKey: key });
          branchVault.resetCache();
          branchVault.saveCredentials({ installationId: iId, branchId: bId, apiKey: key, endpoint: ingestEndpoint });

          // Seed 35 unmapped internal activities rows FIRST (exceeding default batch size of 25!)
          for (let n = 0; n < 35; n++) {
            await fifoPool.query(
              `INSERT INTO activities (action, details, "user") VALUES ('NOISE_AUDIT', $1, 'system')`,
              [`Historical noise ${n}`]
            );
          }

          // Seed real department, counter, and 2 tickets with historical timestamps
          const deptId = crypto.randomUUID();
          const counterId = crypto.randomUUID();
          await fifoPool.query(
            `INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active)
             VALUES ($1, 'Verification', 'VER', 'V', 15, TRUE)`,
            [deptId]
          );
          await fifoPool.query(
            `INSERT INTO counters (id, counter_number, name, department_id, status, enabled)
             VALUES ($1, 3, 'Counter 3', $2, 'active', TRUE)`,
            [counterId, deptId]
          );

          const { rows: t1Rows } = await fifoPool.query(
            `SELECT * FROM fn_generate_ticket($1, 'Applicant Secret Name', '03001234567', 'normal', NULL, NULL, NULL, NULL)`,
            [deptId]
          );
          const ticket1 = t1Rows[0];
          const { rows: t2Rows } = await fifoPool.query(
            `SELECT * FROM fn_generate_ticket($1, 'Second Applicant', '03009876543', 'priority', NULL, NULL, NULL, NULL)`,
            [deptId]
          );
          const ticket2 = t2Rows[0];

          // Record exact original outbox operation_ids and created_at timestamps
          const { rows: origOutbox } = await fifoPool.query(
            `SELECT id, operation_id, entity_type, operation, created_at
             FROM sync_outbox
             WHERE entity_type IN ('departments', 'counters', 'tickets')
             ORDER BY id ASC`
          );
          assert.ok(origOutbox.length >= 4, 'Must have department, counter, and ticket outbox rows');

          // First pass with partial ACK: only 1st operational event is acknowledged
          gateway.state.partialAckMode = true;
          const evCountBefore = gateway.state.ingestedEvents.length;
          const res1 = await fifoPub.syncOnce(25);
          assert.strictEqual(res1.delivered, 1, 'Partial ACK must mark ONLY the 1 acknowledged event delivered (and must have skipped past 35 unmapped rows!)');

          // Verify unacknowledged rows remain pending (never manually marked delivered)
          const { rows: firstDel } = await fifoPool.query(
            `SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`,
            [origOutbox[0].id]
          );
          assert.strictEqual(firstDel[0].status, 'delivered');
          const { rows: secondDel } = await fifoPool.query(
            `SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`,
            [origOutbox[1].id]
          );
          assert.ok(secondDel.length === 0 || secondDel[0].status === 'pending', 'Unacknowledged row must NOT be marked delivered');

          // Second pass (forceRetry to skip backoff): drain remaining historical operational rows in strict FIFO order
          const res2 = await fifoPub.syncOnce(25, null, null, { forceRetry: true });
          assert.ok(res2.delivered >= origOutbox.length - 1, `Expected remaining events delivered, got ${JSON.stringify(res2)}`);

          const deliveredEvents = gateway.state.ingestedEvents.slice(evCountBefore);
          assert.strictEqual(deliveredEvents.length, origOutbox.length, 'Every operational outbox row must be delivered exactly once');

          // Verify strict FIFO order, original event_id, original occurred_at
          for (let i = 0; i < origOutbox.length; i++) {
            assert.strictEqual(deliveredEvents[i].event_id, origOutbox[i].operation_id, `Event #${i} must use original operation_id`);
            assert.strictEqual(
              deliveredEvents[i].occurred_at,
              new Date(origOutbox[i].created_at).toISOString(),
              `Event #${i} must preserve original created_at timestamp`
            );
            if (i > 0) {
              assert.ok(
                Number(deliveredEvents[i].metadata.source_outbox_id) > Number(deliveredEvents[i - 1].metadata.source_outbox_id),
                'Events must be delivered in strictly ascending FIFO outbox order'
              );
            }
          }

          // Verify per-aggregate fencing: block an earlier row for ticket1, enqueue a later row for ticket1 + a new row for ticket2
          const { rows: fenceEarly } = await fifoPool.query(
            `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
             VALUES ('tickets', $1, 'UPDATE', $2) RETURNING id, operation_id`,
            [ticket1.id, JSON.stringify({ id: ticket1.id, ticket_number: ticket1.ticket_number, department_id: deptId, status: 'called', call_count: 1 })]
          );
          const { rows: fenceLate } = await fifoPool.query(
            `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
             VALUES ('tickets', $1, 'UPDATE', $2) RETURNING id, operation_id`,
            [ticket1.id, JSON.stringify({ id: ticket1.id, ticket_number: ticket1.ticket_number, department_id: deptId, status: 'completed', call_count: 1 })]
          );
          const { rows: independentT2 } = await fifoPool.query(
            `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
             VALUES ('tickets', $1, 'UPDATE', $2) RETURNING id, operation_id`,
            [ticket2.id, JSON.stringify({ id: ticket2.id, ticket_number: ticket2.ticket_number, department_id: deptId, status: 'called', call_count: 1 })]
          );
          await fifoPub.recordEventDeliveryFailure(fenceEarly[0].id, fenceEarly[0].operation_id, 'Quarantined earlier event', { permanent: true });

          const fenceRes = await fifoPub.syncOnce(25, null, null, { forceRetry: true });
          assert.strictEqual(fenceRes.delivered, 1, 'Only unrelated ticket2 event may deliver while ticket1 is fenced');
          const { rows: fenceLateDel } = await fifoPool.query(
            `SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`,
            [fenceLate[0].id]
          );
          assert.strictEqual(fenceLateDel.length, 0, 'Later ticket1 event must remain fenced behind blocked earlier event');
          const { rows: indepDel } = await fifoPool.query(
            `SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`,
            [independentT2[0].id]
          );
          assert.strictEqual(indepDel[0].status, 'delivered', 'Unrelated ticket2 event must deliver without stalling');
        } finally {
          for (const k of Object.keys(process.env)) { if (!(k in prev)) delete process.env[k]; }
          Object.assign(process.env, prev);
        }
      });

      await runScenario(10, 'Department synchronization, counter current_ticket_number mapping, and strict event PII validation', async () => {
        const prev = { ...process.env };
        try {
          process.env.NODE_ENV = 'test';
          process.env.QMS_DEV = '1';
          process.env.QMS_RUNTIME_ROOT = fifoCluster.runtimeDir;
          process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
          process.env.QMS_DISABLE_CLOUD_SYNC = '0';

          const deptId = crypto.randomUUID();
          const counterId = crypto.randomUUID();
          const evStartIdx = gateway.state.ingestedEvents.length;

          // 1. Create department, update department, create counter, generate ticket, call ticket (sets counter.current_ticket_id)
          await fifoPool.query(
            `INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active, display_settings)
             VALUES ($1, 'Foreign Attestation', 'FATT', 'F', 20, TRUE, '{"backgroundColor":"#123456","patient_name":"SHOULD_BE_SCRUBBED"}'::jsonb)`,
            [deptId]
          );
          await fifoPool.query(
            `UPDATE departments SET name = 'Foreign Degree Attestation', estimated_wait_time = 25 WHERE id = $1`,
            [deptId]
          );
          await fifoPool.query(
            `INSERT INTO counters (id, counter_number, name, department_id, status, enabled, username, password)
             VALUES ($1, 7, 'Counter 7', $2, 'active', TRUE, 'op_counter7', 'secret_pw_hash')`,
            [counterId, deptId]
          );
          const { rows: genRows } = await fifoPool.query(
            `SELECT * FROM fn_generate_ticket($1, 'Private Citizen PII', '+923001112223', 'normal', NULL, NULL, NULL, NULL)`,
            [deptId]
          );
          const genTicket = genRows[0];
          await fifoPool.query(`SELECT * FROM fn_call_next_ticket($1, $2, 'op_counter7')`, [counterId, deptId]);

          // Sync all events cleanly
          let safety = 0;
          while (safety++ < 5) {
            const r = await fifoPub.syncOnce(50, null, null, { forceRetry: true });
            if (!r.delivered) break;
          }

          // Delete department (on a fresh empty dept so FK cascade doesn't remove above)
          const delDeptId = crypto.randomUUID();
          await fifoPool.query(
            `INSERT INTO departments (id, name, code, prefix, active) VALUES ($1, 'Temp Dept', 'TMP', 'T', TRUE)`,
            [delDeptId]
          );
          await fifoPool.query(`DELETE FROM departments WHERE id = $1`, [delDeptId]);
          await fifoPub.syncOnce(50, null, null, { forceRetry: true });

          const batchEvents = gateway.state.ingestedEvents.slice(evStartIdx);

          // Assert department.created, department.updated, department.deleted all delivered with metadata & ZERO prohibited `name` key
          const deptCreated = batchEvents.find((e) => e.event_type === 'department.created' && e.aggregate_id === deptId);
          const deptUpdated = batchEvents.find((e) => e.event_type === 'department.updated' && e.aggregate_id === deptId);
          const deptDeleted = batchEvents.find((e) => e.event_type === 'department.deleted' && e.aggregate_id === delDeptId);
          assert.ok(deptCreated, 'department.created must be emitted');
          assert.strictEqual(deptCreated.payload.department_name, 'Foreign Attestation');
          assert.strictEqual(deptCreated.payload.department_code, 'FATT');
          assert.strictEqual(deptCreated.payload.prefix, 'F');
          assert.strictEqual(deptCreated.payload.name, undefined, 'Prohibited PII key "name" must NEVER appear in department payload');
          assert.strictEqual(deptCreated.payload.display_settings.patient_name, undefined, 'Nested PII in display_settings must be scrubbed');

          assert.ok(deptUpdated, 'department.updated must be emitted');
          assert.strictEqual(deptUpdated.payload.department_name, 'Foreign Degree Attestation');
          assert.strictEqual(deptUpdated.payload.estimated_wait_time, 25);

          assert.ok(deptDeleted, 'department.deleted must be emitted');
          assert.strictEqual(deptDeleted.payload.department_id, delDeptId);
          assert.strictEqual(deptDeleted.payload.active, false);

          // Assert ticket event carries department metadata
          const ticketCreated = batchEvents.find((e) => e.event_type === 'ticket.created' && e.aggregate_id === genTicket.id);
          assert.ok(ticketCreated, 'ticket.created must be emitted');
          assert.strictEqual(ticketCreated.payload.department_name, 'Foreign Degree Attestation');
          assert.strictEqual(ticketCreated.payload.department_code, 'FATT');
          assert.strictEqual(ticketCreated.payload.patient_name, undefined);
          assert.strictEqual(ticketCreated.payload.patient_phone, undefined);

          // Assert counter.status_changed when serving ticket carries current_ticket_number + department metadata!
          const counterServing = batchEvents.find(
            (e) => e.event_type === 'counter.status_changed' && e.aggregate_id === counterId && e.payload.current_ticket_id === genTicket.id
          );
          assert.ok(counterServing, 'counter.status_changed with current_ticket_id must be emitted');
          assert.strictEqual(counterServing.payload.current_ticket_number, genTicket.ticket_number, 'Counter event must map current_ticket_number!');
          assert.strictEqual(counterServing.payload.status, 'serving');
          assert.strictEqual(counterServing.payload.department_name, 'Foreign Degree Attestation');
          assert.strictEqual(counterServing.payload.password, undefined, 'Counter password must never leak');

          // Strict deep PII check across EVERY single emitted event
          for (const ev of batchEvents) {
            const piiHits = findProhibitedKeysDeep(ev.payload);
            assert.strictEqual(piiHits.length, 0, `Event ${ev.event_type} leaked prohibited keys: ${piiHits.join(', ')}`);
          }
        } finally {
          for (const k of Object.keys(process.env)) { if (!(k in prev)) delete process.env[k]; }
          Object.assign(process.env, prev);
        }
      });
    } finally {
      fifoPub.stop();
      await fifoPool.end();
      fifoCluster.stop();
    }

    // ========================================================================
    // SCENARIO 11: Service-duration calculations
    // ========================================================================
    await runScenario(11, 'Service-duration calculations (SQL fn_complete_ticket, fn_call_next_ticket auto-complete, historical served_at===completed_at, analytics)', async () => {
      // 11a: Pure mapper unit cases
      const dExplicit = computeTicketDurations({
        created_at: '2026-12-09T08:00:00.000Z',
        called_at: '2026-12-09T08:05:00.000Z',
        served_at: '2026-12-09T08:06:00.000Z',
        completed_at: '2026-12-09T08:11:30.000Z'
      });
      assert.strictEqual(dExplicit.waitDurationSeconds, 300);
      assert.strictEqual(dExplicit.serviceDurationSeconds, 330);

      // Historical bug case: legacy SQL set served_at === completed_at on direct Complete / auto-complete
      const dLegacyEqual = computeTicketDurations({
        created_at: '2026-12-09T08:00:00.000Z',
        called_at: '2026-12-09T08:04:00.000Z',
        served_at: '2026-12-09T08:07:05.000Z',
        completed_at: '2026-12-09T08:07:05.000Z'
      });
      assert.strictEqual(dLegacyEqual.waitDurationSeconds, 240);
      assert.strictEqual(dLegacyEqual.serviceDurationSeconds, 185, 'Historical served_at===completed_at must fall back to called_at -> completed_at');

      // Direct called -> completed with null served_at
      const dNullServed = computeTicketDurations({
        generated_at: '2026-12-09T08:00:00.000Z',
        called_at: '2026-12-09T08:02:00.000Z',
        served_at: null,
        completed_at: '2026-12-09T08:05:00.000Z'
      });
      assert.strictEqual(dNullServed.waitDurationSeconds, 120);
      assert.strictEqual(dNullServed.serviceDurationSeconds, 180);

      // Clock skew / negative guard
      const dNegative = computeTicketDurations({
        created_at: '2026-12-09T08:10:00.000Z',
        called_at: '2026-12-09T08:09:00.000Z',
        completed_at: '2026-12-09T08:08:00.000Z'
      });
      assert.strictEqual(dNegative.waitDurationSeconds, 0);
      assert.strictEqual(dNegative.serviceDurationSeconds, 0);

      // 11b: Live PostgreSQL stored procedures (Migration 052)
      const durCluster = await startIsolatedTestCluster({ tmpPrefix: 'hitzqms-dur-' });
      const durPool = new Pool(durCluster.appCfg);
      try {
        const deptId = crypto.randomUUID();
        const counterId = crypto.randomUUID();
        await durPool.query(
          `INSERT INTO departments (id, name, code, prefix, active) VALUES ($1, 'Duration Dept', 'DUR', 'D', TRUE)`,
          [deptId]
        );
        await durPool.query(
          `INSERT INTO counters (id, counter_number, name, department_id, status, enabled) VALUES ($1, 1, 'C1', $2, 'active', TRUE)`,
          [counterId, deptId]
        );

        // Ticket 1: called -> auto-completed via fn_call_next_ticket
        const { rows: [t1] } = await durPool.query(`SELECT * FROM fn_generate_ticket($1)`, [deptId]);
        const { rows: [t2] } = await durPool.query(`SELECT * FROM fn_generate_ticket($1)`, [deptId]);
        await durPool.query(`SELECT * FROM fn_call_next_ticket($1, $2, 'op1')`, [counterId, deptId]);
        // Backdate t1.called_at by 120s so duration is deterministic
        await durPool.query(`UPDATE tickets SET called_at = NOW() - INTERVAL '120 seconds', generated_at = NOW() - INTERVAL '200 seconds', created_at = NOW() - INTERVAL '200 seconds' WHERE id = $1`, [t1.id]);
        // Call next -> auto-completes t1!
        await durPool.query(`SELECT * FROM fn_call_next_ticket($1, $2, 'op1')`, [counterId, deptId]);
        const { rows: [t1Done] } = await durPool.query(`SELECT * FROM tickets WHERE id = $1`, [t1.id]);
        assert.strictEqual(t1Done.status, 'completed');
        assert.ok(new Date(t1Done.served_at).getTime() < new Date(t1Done.completed_at).getTime(), 'fn_call_next_ticket auto-complete must set served_at = called_at (< completed_at)');

        const mappedT1 = mapOutboxToDomainEvent({
          id: 9001,
          operation_id: crypto.randomUUID(),
          entity_type: 'tickets',
          operation: 'UPDATE',
          payload: t1Done,
          created_at: new Date().toISOString()
        }, { branchId: crypto.randomUUID(), installationId: crypto.randomUUID() });
        assert.ok(mappedT1.payload.service_duration_seconds >= 115 && mappedT1.payload.service_duration_seconds <= 130, `Expected ~120s service duration, got ${mappedT1.payload.service_duration_seconds}`);

        // Ticket 2: called -> completed directly via fn_complete_ticket
        await durPool.query(`UPDATE tickets SET called_at = NOW() - INTERVAL '90 seconds' WHERE id = $1`, [t2.id]);
        const { rows: [t2Done] } = await durPool.query(`SELECT * FROM fn_complete_ticket($1, 'op1')`, [counterId]);
        assert.strictEqual(t2Done.status, 'completed');
        assert.ok(new Date(t2Done.served_at).getTime() < new Date(t2Done.completed_at).getTime(), 'fn_complete_ticket must set served_at = called_at (< completed_at)');

        const mappedT2 = mapOutboxToDomainEvent({
          id: 9002,
          operation_id: crypto.randomUUID(),
          entity_type: 'tickets',
          operation: 'UPDATE',
          payload: t2Done,
          created_at: new Date().toISOString()
        }, { branchId: crypto.randomUUID(), installationId: crypto.randomUUID() });
        assert.ok(mappedT2.payload.service_duration_seconds >= 85 && mappedT2.payload.service_duration_seconds <= 100, `Expected ~90s service duration, got ${mappedT2.payload.service_duration_seconds}`);

        // Local analyticsReportService also computes non-zero avgServiceTime for historical served_at === completed_at
        const mockDal = {
          getTickets: async () => [{
            id: crypto.randomUUID(),
            ticketNumber: 'H001',
            departmentId: deptId,
            assignedCounterId: counterId,
            status: 'completed',
            generatedAt: '2026-12-09T08:00:00.000Z',
            calledAt: '2026-12-09T08:05:00.000Z',
            servedAt: '2026-12-09T08:10:00.000Z',
            completedAt: '2026-12-09T08:10:00.000Z'
          }],
          getDepartments: async () => [{ id: deptId, name: 'Duration Dept', code: 'DUR' }],
          getCounters: async () => [{ id: counterId, counterNumber: 1, name: 'C1', departmentId: deptId }],
          getSystemSettings: async () => ({ hospitalName: 'Test Org' })
        };
        const report = await analyticsReportService.buildReportDataset(mockDal, {
          reportType: 'custom',
          startDate: '2026-12-09',
          endDate: '2026-12-09',
          department: 'all',
          counter: 'all',
          timezone: 'Asia/Karachi'
        });
        assert.strictEqual(report.summary.averageServiceTime, 5, 'analyticsReportService must compute 5.0 min for legacy served_at===completed_at');
      } finally {
        await durPool.end();
        durCluster.stop();
      }
    });

    // ========================================================================
    // SCENARIO 12: Multiple installation identities using the same universal build
    // ========================================================================
    await runScenario(12, 'Multiple installation identities (6 IBCC branches on same universal build, unique credentials, zero cross-branch bleed)', async () => {
      const branches = [
        { code: 'IBCC-BWP', name: 'IBCC Bahawalpur', actCode: 'ACT-11111111-AAAAAAAA' },
        { code: 'IBCC-MLT', name: 'IBCC Multan', actCode: 'ACT-22222222-BBBBBBBB' },
        { code: 'IBCC-FSD', name: 'IBCC Faisalabad', actCode: 'ACT-33333333-CCCCCCCC' },
        { code: 'IBCC-RWP', name: 'IBCC Rawalpindi', actCode: 'ACT-44444444-DDDDDDDD' },
        { code: 'IBCC-QTA', name: 'IBCC Quetta', actCode: 'ACT-55555555-EEEEEEEE' },
        { code: 'IBCC-KHI', name: 'IBCC Karachi', actCode: 'ACT-66666666-FFFFFFFF' }
      ];

      const prev = { ...process.env };
      const enrolled = [];
      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';

        for (const br of branches) {
          const branchId = crypto.randomUUID();
          const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), `hitzqms-br-${br.code.toLowerCase()}-`));
          tmpRoots.push(runtimeDir);
          gateway.createActivationCode({
            code: br.actCode,
            branchId,
            branchCode: br.code,
            branchName: br.name
          });

          process.env.QMS_RUNTIME_ROOT = runtimeDir;
          branchVault.resetCache();

          const reg = await branchRegistrationService.registerWithActivationCode({
            portalUrl: gatewayBaseUrl,
            activationCode: br.actCode,
            installationCode: `${br.code.toLowerCase()}-server`,
            installationName: `${br.name} Server`,
            displayName: br.name,
            requestOptions: { allowTestLoopback: true }
          });

          assert.strictEqual(reg.branchId, branchId);
          assert.strictEqual(reg.verified, true, `${br.code} must verify authenticated heartbeat`);

          const creds = branchVault.getCredentials();
          assert.strictEqual(creds.branchId, branchId);

          // Publish a branch-scoped department event directly via publisher
          const pub = new HeadOfficeSyncPublisher();
          const ev = mapOutboxToDomainEvent({
            id: 1,
            operation_id: crypto.randomUUID(),
            entity_type: 'departments',
            operation: 'INSERT',
            payload: { id: crypto.randomUUID(), name: `${br.name} Attestation`, code: 'ATT', prefix: 'A', active: true },
            created_at: new Date().toISOString()
          }, { branchId: creds.branchId, installationId: creds.installationId });

          const postRes = await pub._postBatchToEndpoint(creds, [ev], { allowTestLoopback: true });
          assert.strictEqual(postRes.statusCode, 200);
          assert.strictEqual(postRes.body.branch_id, branchId);
          assert.strictEqual(postRes.body.accepted_count, 1);

          enrolled.push({ ...br, branchId, installationId: creds.installationId, apiKey: creds.apiKey, runtimeDir });
        }

        // Verify all 6 branches have distinct installationIds and distinct apiKeys
        assert.strictEqual(new Set(enrolled.map((e) => e.installationId)).size, 6, 'All 6 installations must have unique installationIds');
        assert.strictEqual(new Set(enrolled.map((e) => e.apiKey)).size, 6, 'All 6 installations must have unique apiKeys');

        // Verify Branch 0 cannot spoof Branch 1's branch_id (403 Forbidden)
        const pubSpoof = new HeadOfficeSyncPublisher();
        const spoofEv = mapOutboxToDomainEvent({
          id: 2,
          operation_id: crypto.randomUUID(),
          entity_type: 'departments',
          operation: 'INSERT',
          payload: { id: crypto.randomUUID(), name: 'Spoof Dept', code: 'SPF', prefix: 'S', active: true },
          created_at: new Date().toISOString()
        }, { branchId: enrolled[1].branchId, installationId: enrolled[0].installationId });

        const spoofRes = await pubSpoof._postBatchToEndpoint(
          { endpoint: ingestEndpoint, apiKey: enrolled[0].apiKey },
          [spoofEv],
          { allowTestLoopback: true }
        );
        assert.strictEqual(spoofRes.statusCode, 403, 'Cross-branch spoofing between two enrolled branches must be rejected with 403');
      } finally {
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in prev)) delete process.env[k]; }
        Object.assign(process.env, prev);
      }
    });

    // ========================================================================
    // SCENARIO 13: Historical Department Snapshot (skipped/pruned/pending + idempotent zero-duplicate)
    // ========================================================================
    await runScenario(13, 'Historical department snapshot (skipped/delivered/pruned departments sync with original UUIDs & department_name, zero fabricated IDs or duplicates)', async () => {
      const prev = { ...process.env };
      const snapCluster = await startIsolatedTestCluster({ tmpPrefix: 'hitzqms-dept-snap-' });
      const snapPool = new Pool(snapCluster.appCfg);
      const publisher = new HeadOfficeSyncPublisher({ pool: snapPool });
      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = snapCluster.runtimeDir;
        process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';

        const bId = crypto.randomUUID();
        const iId = crypto.randomUUID();
        const apiKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
        gateway.registerInstallation({ branchId: bId, installationId: iId, apiKey, branchCode: 'IBCC-BWP', branchName: 'IBCC Bahawalpur' });
        branchVault.resetCache();
        branchVault.saveCredentials({ installationId: iId, branchId: bId, apiKey, endpoint: ingestEndpoint });
        const creds = branchVault.getCredentials();

        // Clear any default seed departments/outbox so we control exact historical fixtures
        await snapPool.query('DELETE FROM head_office_sync_delivery');
        await snapPool.query('DELETE FROM sync_outbox');
        await snapPool.query('DELETE FROM departments');

        // Case A: Historical department whose original outbox row was marked 'delivered' by pre-fix markUnmappedEventsSkipped (never reached Supabase!)
        const deptSkippedId = crypto.randomUUID();
        await snapPool.query(
          `INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active)
           VALUES ($1, 'IBCC Attestation', 'ATT', 'A', 10, TRUE)`,
          [deptSkippedId]
        );
        const { rows: [origSkippedOutbox] } = await snapPool.query(
          `SELECT id, operation_id, created_at FROM sync_outbox WHERE LOWER(entity_type) IN ('department','departments') AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
          [deptSkippedId]
        );
        assert.ok(origSkippedOutbox, 'Trigger must have created original outbox row for Dept A');
        await publisher.markUnmappedEventsSkipped([{ outbox_id: origSkippedOutbox.id, operation_id: origSkippedOutbox.operation_id }]);

        // Case B: Pre-existing department whose outbox row was pruned / predated outbox trigger (0 rows in sync_outbox)
        const deptPrunedId = crypto.randomUUID();
        await snapPool.query(
          `INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active)
           VALUES ($1, 'IBCC Equivalence', 'EQV', 'E', 15, TRUE)`,
          [deptPrunedId]
        );
        await snapPool.query(`DELETE FROM sync_outbox WHERE entity_id = $1`, [deptPrunedId]);

        // Case C: Existing department that already has an undelivered pending outbox row
        const deptPendingId = crypto.randomUUID();
        await snapPool.query(
          `INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active)
           VALUES ($1, 'IBCC Verification', 'VER', 'V', 8, TRUE)`,
          [deptPendingId]
        );
        const { rows: [origPendingOutbox] } = await snapPool.query(
          `SELECT id, operation_id FROM sync_outbox WHERE LOWER(entity_type) IN ('department','departments') AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
          [deptPendingId]
        );

        const evStart = gateway.state.ingestedEvents.length;

        // Execute controlled idempotent historical department reconciliation
        const rec1 = await publisher.reconcileHistoricalDepartments(creds);
        assert.strictEqual(rec1.status, 'ok');
        assert.strictEqual(rec1.requeued, 1, 'Dept A (previously skipped) must be requeued using original outbox row');
        assert.strictEqual(rec1.enqueued, 1, 'Dept B (missing outbox row) must be enqueued via PostgreSQL sync_outbox');
        assert.strictEqual(rec1.alreadyPending, 1, 'Dept C (already pending) must remain pending without duplicate outbox row');

        // Verify Dept B got a real PostgreSQL sync_outbox row with DB-generated operation_id
        const { rows: [deptBOutbox] } = await snapPool.query(
          `SELECT id, operation_id FROM sync_outbox WHERE LOWER(entity_type) IN ('department','departments') AND entity_id = $1`,
          [deptPrunedId]
        );
        assert.ok(deptBOutbox && deptBOutbox.operation_id, 'Dept B must have a real PostgreSQL sync_outbox row');

        // Deliver all reconciled departments through standard publisher pipeline
        const syncRes1 = await publisher.syncOnce(25, creds);
        assert.strictEqual(syncRes1.status, 'success');
        assert.strictEqual(syncRes1.delivered, 3, 'All 3 historical departments must be delivered to Supabase');

        const deliveredEvents = gateway.state.ingestedEvents.slice(evStart);
        assert.strictEqual(deliveredEvents.length, 3);

        // Build simulated Supabase department table projection keyed by department_id
        const supabaseDepts = new Map();
        for (const ev of deliveredEvents) {
          assert.ok(ev.payload.department_id, 'Every department event must carry original department_id UUID');
          assert.ok(ev.payload.department_name, 'Every department event must carry department_name');
          assert.strictEqual(ev.payload.name, undefined, 'Prohibited PII key `name` must NEVER appear');
          supabaseDepts.set(ev.payload.department_id, ev);
        }

        // Assert exact original UUIDs, department_name, and non-fabricated event IDs (exact DB outbox operation_ids!)
        assert.strictEqual(supabaseDepts.size, 3, 'All 3 historical departments must exist in Supabase with zero duplicates');
        assert.strictEqual(supabaseDepts.get(deptSkippedId).event_id, origSkippedOutbox.operation_id, 'Dept A must use its EXACT original outbox operation_id');
        assert.strictEqual(supabaseDepts.get(deptSkippedId).payload.department_name, 'IBCC Attestation');
        assert.strictEqual(supabaseDepts.get(deptPrunedId).event_id, deptBOutbox.operation_id, 'Dept B must match its real PostgreSQL sync_outbox operation_id');
        assert.strictEqual(supabaseDepts.get(deptPrunedId).payload.department_name, 'IBCC Equivalence');
        assert.strictEqual(supabaseDepts.get(deptPendingId).event_id, origPendingOutbox.operation_id, 'Dept C must use its EXACT original pending operation_id');
        assert.strictEqual(supabaseDepts.get(deptPendingId).payload.department_name, 'IBCC Verification');

        // Idempotency proof: repeated reconciliations + syncOnce (simulating restarts/reboots) produce ZERO duplicates
        const outboxCountBefore = (await snapPool.query('SELECT COUNT(*)::int AS cnt FROM sync_outbox')).rows[0].cnt;
        const rec2 = await publisher.reconcileHistoricalDepartments(creds);
        assert.strictEqual(rec2.requeued, 0);
        assert.strictEqual(rec2.enqueued, 0);
        assert.strictEqual(rec2.alreadySnapshotted, 3);

        const syncRes2 = await publisher.syncOnce(25, creds);
        assert.strictEqual(syncRes2.status, 'up_to_date');
        assert.strictEqual(syncRes2.delivered, 0);
        assert.strictEqual((await snapPool.query('SELECT COUNT(*)::int AS cnt FROM sync_outbox')).rows[0].cnt, outboxCountBefore, 'Idempotent re-run must not add any duplicate outbox rows');
        assert.strictEqual(gateway.state.ingestedEvents.slice(evStart).length, 3, 'Idempotent re-run must not send any duplicate department events to Supabase');
      } finally {
        await snapPool.end();
        snapCluster.stop();
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in prev)) delete process.env[k]; }
        Object.assign(process.env, prev);
      }
    });
  } finally {
    if (coldCluster) coldCluster.stop();
    for (const pgDir of pgDirsToStop) {
      if (pgDir && fs.existsSync(pgDir)) {
        try { execFileSync(PG_CTL_EXE, ['-D', pgDir, '-m', 'immediate', 'stop'], { stdio: 'ignore', windowsHide: true }); } catch (_) {}
      }
    }
    await gateway.stop().catch(() => {});
    for (const dir of tmpRoots) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
    for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
    Object.assign(process.env, savedEnv);
  }

  console.log('\n========================================================================');
  console.log(`  REGRESSION RESULTS: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  console.log('========================================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL REGRESSION SUITE ERROR:', err);
  process.exit(1);
});
