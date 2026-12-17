'use strict';

/**
 * Main Server Startup Readiness & Head Office Setup Review Regression Suite
 *
 * Runs against REAL Electron (node_modules/electron/dist/electron.exe) and
 * REAL bundled PostgreSQL 15 (installer/postgresql/pgsql/bin) in strictly
 * isolated os.tmpdir() directories. Never touches production databases,
 * C:\ProgramData\HitzQMS, live branches, or installer artifacts.
 *
 * Covers:
 *  1. Unavailable database: startup grace shows calm status, then transitions
 *     to real error state once grace expires (never conceals persistent failures).
 *  2. Database startup delay: Electron + backend start before PostgreSQL is up;
 *     backend stays in CONNECTING/starting (no false DB error), retries safely,
 *     runs migrations once PostgreSQL starts, and Electron transitions to /#/setup.
 *  3. Fresh installation + unauthenticated setup review: zero calls to
 *     authenticated Head Office endpoints (/api/sync/status, /api/settings/head-office)
 *     before admin auth; Step 6 displays "Available After Setup" / "Not Configured"
 *     instead of "Access token required"; local setup token security preserved;
 *     complete setup creates password-only admin and purges one-time setup token.
 *  4. Authenticated status retrieval: relaunch Electron, enforce password-only
 *     admin login, verify unauth 401 preserved and authenticated Settings /
 *     /api/sync/status / /api/settings/head-office return real status.
 *  5. Subsequent Head Office activation: activate branch in Electron UI against
 *     an isolated loopback contract-compliant portal, verifying DPAPI vault
 *     encryption and authenticated Connected status.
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
const puppeteer = require(path.join(ROOT, 'backend', 'node_modules', 'puppeteer'));

const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, 'initdb.exe');
const PG_CTL_EXE = path.join(PG_BIN_DIR, 'pg_ctl.exe');
const PSQL_EXE = path.join(PG_BIN_DIR, 'psql.exe');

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

async function getSafeHttpPort() {
  for (let i = 0; i < 25; i++) {
    const port = await getFreePort();
    if (port !== 5000 && port !== 5100 && port !== 5200 && port > 1024) return port;
  }
  return 5291;
}

async function fetchHealthRaw(baseUrl, timeoutMs = 3000) {
  const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
  const data = await res.json();
  return { status: res.status, data };
}

async function waitForHealthCondition(baseUrl, predicate, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetchHealthRaw(baseUrl, 2500);
      last = res;
      if (predicate(res)) return res;
    } catch (e) {
      last = { error: e.message };
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Health condition not met at ${baseUrl} within ${timeoutMs}ms. Last: ${JSON.stringify(last)}`);
}

async function waitForPortClosed(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(800) });
    } catch (_) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

async function connectElectronCdp(cdpPort, predicate, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const browser = await puppeteer.connect({
        browserURL: `http://127.0.0.1:${cdpPort}`,
        defaultViewport: null
      });
      const pages = await browser.pages();
      const target = pages.find((p) => {
        const u = p.url() || '';
        return u && u !== 'about:blank' && (!predicate || predicate(u));
      });
      if (target) {
        return { browser, page: target };
      }
      browser.disconnect();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Could not attach CDP on port ${cdpPort}: ${lastErr ? lastErr.message : 'no matching page'}`);
}

async function waitForExit(child, timeoutMs = 15000) {
  if (!child) return { code: null, timedOut: false };
  if (child.exitCode !== null) return { code: child.exitCode, timedOut: false };
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: child.exitCode, timedOut: true }), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
  });
}

async function forceKill(child) {
  if (!child || child.exitCode !== null) return;
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch (_) {
    try { child.kill('SIGKILL'); } catch (__) {}
  }
}

/**
 * Isolated loopback contract-compliant Head Office Portal mock server.
 */
function createMockPortalServer() {
  const state = {
    validActivationCodes: new Map([
      ['ACT-11112222-33334444', {
        branch_id: '11111111-1111-4111-8111-111111111111',
        branch_code: 'HQ-REG',
        branch_name: 'HitzQMS Regression Portal Branch',
        used: false
      }]
    ]),
    installations: new Map()
  };

  let port = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw ? JSON.parse(raw) : null;
      } catch (_) {}
      const urlObj = new URL(req.url, `http://127.0.0.1:${port}`);
      const origin = `http://127.0.0.1:${port}`;
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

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

      if (req.method === 'POST' && urlObj.pathname === '/functions/v1/branch-activate') {
        const code = String(body?.activation_code || '').trim().toUpperCase();
        const entry = state.validActivationCodes.get(code);
        if (!entry) return send(404, { success: false, code: 'INVALID_ACTIVATION_CODE', error: 'Activation code not found' });
        if (entry.used) return send(410, { success: false, code: 'ACTIVATION_CODE_USED', error: 'Activation code already used' });
        entry.used = true;
        const installationId = crypto.randomUUID();
        const apiKey = `inst_live_${crypto.randomBytes(32).toString('hex')}`;
        state.installations.set(apiKey, {
          installation_id: installationId,
          branch_id: entry.branch_id,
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

      const key = req.headers['x-branch-key'];
      const inst = key ? state.installations.get(key) : null;
      if (!inst) {
        return send(401, { success: false, code: 'INVALID_BRANCH_KEY', error: 'Invalid branch key' });
      }

      if (req.method === 'GET' && urlObj.pathname === '/functions/v1/branch-sync-watermarks') {
        return send(200, {
          success: true,
          installation_id: inst.installation_id,
          branch_id: inst.branch_id,
          sync_protocol_version: 2,
          watermarks: { counters: {}, departments: {}, tickets: {}, questionnaires: {}, feedback_complaints: {} },
          server_time: new Date().toISOString()
        });
      }

      if (req.method === 'POST' && urlObj.pathname === '/functions/v1/branch-sync-ingest') {
        const events = Array.isArray(body) ? body : (Array.isArray(body?.events) ? body.events : []);
        return send(200, {
          success: true,
          installation_id: inst.installation_id,
          branch_id: inst.branch_id,
          accepted_ids: events.map((e) => e.event_id).filter(Boolean),
          accepted_count: events.length,
          duplicate_count: 0,
          server_time: new Date().toISOString()
        });
      }

      if (req.method === 'GET' && urlObj.pathname === '/functions/v1/branch-feedback-sync') {
        return send(200, {
          success: true,
          templates: [],
          submissions: [],
          templatesCursor: new Date().toISOString(),
          qrCursor: new Date().toISOString()
        });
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
      if (server.listening) {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  };
}

function buildIsolatedElectronEnv({
  serverPort,
  pgPort,
  dbName,
  pgPassword,
  runtimeDir,
  userDataDir,
  jwtVaultPath,
  disableCloudSync = '0',
  extra = {}
}) {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(serverPort),
    QMS_DEV: '1',
    QMS_LAHORE_DEV: '1',
    QMS_DISABLE_CLOUD_SYNC: disableCloudSync,
    QMS_ALLOW_HTTP_HEAD_OFFICE: '1',
    QMS_RUNTIME_ROOT: runtimeDir,
    QMS_DEV_USER_DATA: userDataDir,
    QMS_LAHORE_USER_DATA: userDataDir,
    QMS_TEST_JWT_VAULT_PATH: jwtVaultPath,
    LOCAL_PG_HOST: '127.0.0.1',
    LOCAL_PG_PORT: String(pgPort),
    LOCAL_PG_DATABASE: dbName,
    LOCAL_PG_USER: 'qms_app',
    LOCAL_PG_PASSWORD: pgPassword,
    ...extra
  };
  delete env.QMS_CLIENT_PACKAGE;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function main() {
  assert.ok(fs.existsSync(ELECTRON_EXE), `Electron binary missing at ${ELECTRON_EXE}`);
  assert.ok(fs.existsSync(INITDB_EXE), `initdb.exe missing at ${INITDB_EXE}`);
  assert.ok(fs.existsSync(PG_CTL_EXE), `pg_ctl.exe missing at ${PG_CTL_EXE}`);
  assert.ok(fs.existsSync(PSQL_EXE), `psql.exe missing at ${PSQL_EXE}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-startup-review-reg-'));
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

  console.log('\n==========================================================================');
  console.log('  MAIN SERVER STARTUP READINESS & SETUP REVIEW REGRESSION SUITE');
  console.log('  (Real Electron + Real PostgreSQL 15 — Strictly Isolated)');
  console.log('==========================================================================\n');

  let unavailElectron = null;
  let unavailBrowser = null;
  let freshElectron1 = null;
  let freshBrowser1 = null;
  let freshElectron2 = null;
  let freshBrowser2 = null;
  let pgDataDir = null;
  const mockPortal = createMockPortalServer();

  try {
    // =========================================================================
    // TEST 1: UNAVAILABLE DATABASE (Real Electron + Real Backend, No Postgres)
    // =========================================================================
    console.log('── Section 1: Unavailable Database (Never Conceals Persistent Failures) ──');
    await test('1. Unavailable DB shows calm startup during grace, then surfaces real Database Connection Required error', async () => {
      const deadPgPort = await getFreePort(); // Never started -> ECONNREFUSED
      const httpPort = await getSafeHttpPort();
      const cdpPort = await getFreePort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      const runtimeDir = path.join(tmpRoot, 'unavail-runtime');
      const userDataDir = path.join(tmpRoot, 'unavail-userdata');
      const jwtVaultPath = path.join(tmpRoot, 'unavail-jwt.dpapi');
      fs.mkdirSync(runtimeDir, { recursive: true });
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.writeFileSync(path.join(runtimeDir, 'credentials.json'), JSON.stringify({
        host: '127.0.0.1', port: deadPgPort, database: 'qms_unavail_test', user: 'qms_app', password: 'test_password_123'
      }), 'utf8');

      const env = buildIsolatedElectronEnv({
        serverPort: httpPort,
        pgPort: deadPgPort,
        dbName: 'qms_unavail_test',
        pgPassword: 'test_password_123',
        runtimeDir,
        userDataDir,
        jwtVaultPath,
        disableCloudSync: '1',
        extra: {
          QMS_DB_STARTUP_GRACE_MS: '3000',
          QMS_SERVER_READY_WAIT_MS: '15000'
        }
      });

      unavailElectron = spawn(ELECTRON_EXE, [ROOT, `--remote-debugging-port=${cdpPort}`], {
        cwd: ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      // 1a. Verify backend enters 'starting' / CONNECTING state during grace window
      const startingHealth = await waitForHealthCondition(
        baseUrl,
        (r) => r.status === 503 && r.data && (r.data.status === 'starting' || r.data.status === 'degraded'),
        20000
      );
      if (startingHealth.data.status === 'starting') {
        assert.strictEqual(startingHealth.data.initializing, true, 'initializing must be true during startup grace');
        assert.strictEqual(startingHealth.data.db.state, 'CONNECTING', 'db.state must remain CONNECTING during startup grace');
        assert.strictEqual(startingHealth.data.db.lastError, null, 'raw ECONNREFUSED must not appear as lastError during startup grace');
      }

      // 1b. Wait for grace window to expire -> backend MUST transition to persistent degraded/ERROR
      const degradedHealth = await waitForHealthCondition(
        baseUrl,
        (r) => r.status === 503 && r.data && r.data.status === 'degraded' && r.data.db && r.data.db.state === 'ERROR',
        18000
      );
      assert.strictEqual(degradedHealth.data.initializing, false, 'initializing must become false after grace expires');
      assert.strictEqual(degradedHealth.data.db.connected, false);
      assert.ok(degradedHealth.data.db.lastError && degradedHealth.data.db.lastError.length > 0, 'Persistent DB failure must expose real lastError');

      // 1c. Connect CDP to Electron window and verify it transitioned to actual error mode (not stuck in starting mode)
      const conn = await connectElectronCdp(cdpPort, (u) => u.includes('db-error.html') && !u.includes('mode=starting'), 20000);
      unavailBrowser = conn.browser;
      const page = conn.page;

      await page.waitForFunction(() => {
        const title = document.getElementById('title')?.textContent || '';
        const errDisplay = document.getElementById('errorDetail')?.style?.display || '';
        return title.includes('Database Connection Required') && errDisplay !== 'none';
      }, { timeout: 10000 });

      const uiState = await page.evaluate(() => ({
        url: window.location.href,
        title: document.getElementById('title')?.textContent || '',
        dbStatus: document.getElementById('dbStatus')?.textContent || '',
        errorText: document.getElementById('errorText')?.textContent || '',
        errorVisible: document.getElementById('errorDetail')?.style?.display !== 'none'
      }));
      assert.ok(uiState.title.includes('Database Connection Required'), `Expected real DB error title, got: ${uiState.title}`);
      assert.strictEqual(uiState.errorVisible, true, 'Error detail box must be visible for persistent unavailable database');
      assert.ok(uiState.errorText.length > 0, 'Diagnostic error text must be shown for persistent failure');

      // Clean exit
      await page.evaluate(() => { window.electronAPI.exitApp().catch(() => {}); }).catch(() => {});
      unavailBrowser.disconnect();
      unavailBrowser = null;
      await waitForExit(unavailElectron, 12000);
      await forceKill(unavailElectron);
      unavailElectron = null;
      await waitForPortClosed(baseUrl, 10000);
    });

    // =========================================================================
    // TEST 2: DATABASE STARTUP DELAY + FRESH INSTALLATION (Real Electron + PG)
    // =========================================================================
    console.log('\n── Section 2: Database Startup Delay & Fresh Installation ──');

    pgDataDir = path.join(tmpRoot, 'fresh-pgdata');
    const pgLogFile = path.join(tmpRoot, 'fresh-pg.log');
    const pgPort = await getFreePort();
    const pgPassword = 'fresh_reg_pg_pass_2026';
    const dbName = 'qms_fresh_reg_test';

    // Initialize brand-new PostgreSQL cluster, create empty DB (NO migrations, NO admin), then STOP PostgreSQL!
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
    // Stop PostgreSQL BEFORE Electron launches so we test a genuine startup delay!
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'pipe', windowsHide: true });

    const freshHttpPort = await getSafeHttpPort();
    const freshServerUrl = `http://127.0.0.1:${freshHttpPort}`;
    const freshCdpPort = await getFreePort();
    const freshRuntime = path.join(tmpRoot, 'fresh-runtime');
    const freshUserData = path.join(tmpRoot, 'fresh-userdata');
    const freshJwtVault = path.join(tmpRoot, 'fresh-jwt.dpapi');
    fs.mkdirSync(freshRuntime, { recursive: true });
    fs.mkdirSync(freshUserData, { recursive: true });
    fs.writeFileSync(path.join(freshRuntime, 'credentials.json'), JSON.stringify({
      host: '127.0.0.1', port: pgPort, database: dbName, user: 'qms_app', password: pgPassword
    }), 'utf8');

    const freshEnv = buildIsolatedElectronEnv({
      serverPort: freshHttpPort,
      pgPort,
      dbName,
      pgPassword,
      runtimeDir: freshRuntime,
      userDataDir: freshUserData,
      jwtVaultPath: freshJwtVault,
      disableCloudSync: '0',
      extra: {
        QMS_DB_STARTUP_GRACE_MS: '25000',
        QMS_SERVER_READY_WAIT_MS: '45000'
      }
    });

    const freshServerLogs = [];
    let freshPage = null;

    await test('2. Delayed PostgreSQL startup shows calm startup UI (no false DB error), retries safely, and lands on /#/setup', async () => {
      freshElectron1 = spawn(ELECTRON_EXE, [ROOT, `--remote-debugging-port=${freshCdpPort}`], {
        cwd: ROOT,
        env: freshEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      freshElectron1.stdout.on('data', (d) => freshServerLogs.push(d.toString('utf8')));
      freshElectron1.stderr.on('data', (d) => freshServerLogs.push(`[STDERR] ${d.toString('utf8')}`));

      // 2a. Attach CDP to startup screen while PostgreSQL is still stopped
      const startConn = await connectElectronCdp(freshCdpPort, (u) => u.includes('db-error.html') && u.includes('mode=starting'), 20000);
      freshBrowser1 = startConn.browser;
      freshPage = startConn.page;

      // Wait for backend HTTP listener to report 'starting' while PG is still stopped
      const initHealth = await waitForHealthCondition(
        freshServerUrl,
        (r) => r.status === 503 && r.data && r.data.status === 'starting',
        20000
      );
      assert.strictEqual(initHealth.data.initializing, true, 'Health must report initializing=true while PostgreSQL is delayed');
      assert.strictEqual(initHealth.data.db.state, 'CONNECTING', 'DB state must stay CONNECTING while PostgreSQL is delayed');
      assert.strictEqual(initHealth.data.db.lastError, null, 'Transient startup refusal must not surface as lastError');

      // Check UI on startup screen during the delay
      await new Promise((r) => setTimeout(r, 1200));
      const startupUi = await freshPage.evaluate(() => ({
        title: document.getElementById('title')?.textContent || '',
        dbStatus: document.getElementById('dbStatus')?.textContent || '',
        errorVisible: document.getElementById('errorDetail')?.style?.display !== 'none',
        errorIconVisible: document.getElementById('iconError')?.style?.display !== 'none',
        bodyText: document.body.innerText || ''
      }));
      assert.ok(startupUi.title.includes('Starting HitzQMS Main Server'), `Expected calm startup title, got: "${startupUi.title}"`);
      assert.strictEqual(startupUi.errorVisible, false, 'Error detail banner must stay hidden during startup delay');
      assert.strictEqual(startupUi.errorIconVisible, false, 'Red error icon must stay hidden during startup delay');
      assert.ok(!startupUi.bodyText.includes('Database Connection Required'), 'Must NOT flash "Database Connection Required" during startup delay');
      assert.ok(!startupUi.bodyText.includes('ECONNREFUSED'), 'Must NOT expose raw ECONNREFUSED during startup delay');

      // 2b. Simulate genuine startup delay (~2.5s more), then start REAL PostgreSQL!
      await new Promise((r) => setTimeout(r, 2000));
      execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', pgLogFile, '-o', `-p ${pgPort} -k "${tmpRoot}" -h 127.0.0.1`, '-w', 'start'], {
        stdio: 'ignore', windowsHide: true
      });

      // 2c. Wait for backend to recover, run ALL migrations on fresh DB, and report HTTP 200 ok + migrationsReady=true
      const healthy = await waitForHealthCondition(
        freshServerUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.db?.connected === true && r.data.migrationsReady === true,
        35000
      );
      assert.strictEqual(healthy.data.startupReady, true);
      assert.strictEqual(healthy.data.initializing, false);

      // 2d. Verify Electron AUTOMATICALLY transitioned to /#/setup without manual reload
      await freshPage.waitForFunction(
        (portStr) => window.location.href.includes(`127.0.0.1:${portStr}`) && window.location.hash.includes('/setup'),
        { timeout: 25000 },
        String(freshHttpPort)
      );
      await freshPage.waitForSelector('#btn-wizard-continue', { timeout: 20000 });
      const setupTokenPath = path.join(freshRuntime, 'setup-token.txt');
      assert.ok(fs.existsSync(setupTokenPath), `Local one-time setup token must be initialized at ${setupTokenPath}`);
    });

    // =========================================================================
    // TEST 3: UNAUTHENTICATED SETUP REVIEW & FRESH SETUP COMPLETION
    // =========================================================================
    console.log('\n── Section 3: Unauthenticated Setup Review & Fresh Setup Completion ──');

    const observedAuthRequests = [];
    const observed401Responses = [];
    const adminUsername = 'setup_admin';
    const adminPassword = 'RegressAdmin#2026!';

    await test('3. Unauthenticated setup review never calls /api/sync/status or /api/settings/head-office and displays Available After Setup', async () => {
      assert.ok(freshPage, 'Fresh Electron page must be open on /#/setup');

      // Track every HTTP request & response throughout Steps 1..6 BEFORE Complete Setup
      let trackingPreAuth = true;
      freshPage.on('request', (req) => {
        if (!trackingPreAuth) return;
        const u = req.url();
        if (/\/api\/sync\/|\/api\/settings\/head-office/i.test(u)) {
          observedAuthRequests.push({ method: req.method(), url: u });
        }
      });
      freshPage.on('response', (res) => {
        if (!trackingPreAuth) return;
        if (res.status() === 401) {
          observed401Responses.push({ status: res.status(), url: res.url() });
        }
      });

      // Verify backend strictly keeps /api/sync/status & /api/settings/head-office protected (401 unauth)
      const unauthSync = await fetch(`${freshServerUrl}/api/sync/status`);
      assert.strictEqual(unauthSync.status, 401, 'Backend /api/sync/status must still require admin auth (401)');
      const unauthHo = await fetch(`${freshServerUrl}/api/settings/head-office`);
      assert.strictEqual(unauthHo.status, 401, 'Backend /api/settings/head-office must still require admin auth (401)');

      // Step 1 -> Step 2
      await freshPage.click('#btn-wizard-continue');
      await freshPage.waitForSelector('#input-hospital-name', { timeout: 10000 });

      // Step 2: Organization info -> Step 3
      await freshPage.type('#input-hospital-name', 'HitzQMS Startup Regression Branch');
      await freshPage.click('#btn-wizard-next');
      await freshPage.waitForSelector('#role-card-server', { timeout: 10000 });

      // Step 3: Main server role -> Step 4
      await freshPage.click('#role-card-server');
      await freshPage.click('#btn-wizard-next');
      await freshPage.waitForSelector('#btn-test-connection', { timeout: 10000 });

      // Step 4: Test connection -> assert reachable -> Step 5
      await freshPage.click('#btn-test-connection');
      await freshPage.waitForFunction(
        () => (document.body.innerText || '').includes('QMS server reachable'),
        { timeout: 15000 }
      );
      await freshPage.click('#btn-wizard-next');
      await freshPage.waitForSelector('#input-admin-username', { timeout: 10000 });

      // Step 5: Create password-only administrator account -> Step 6 (Review setup)
      await freshPage.type('#input-admin-username', adminUsername);
      await freshPage.type('#input-admin-password', adminPassword);
      await freshPage.type('#input-admin-confirm-password', adminPassword);
      await freshPage.click('#btn-wizard-next');
      await freshPage.waitForSelector('[data-testid="setup-review-head-office-status"]', { timeout: 15000 });

      // Wait for Step 6 effects (token readiness & connection check) to settle
      await freshPage.waitForFunction(
        () => (document.body.innerText || '').includes('Setup token ready'),
        { timeout: 15000 }
      );
      await new Promise((r) => setTimeout(r, 1200));

      const reviewState = await freshPage.evaluate(() => ({
        statusText: document.querySelector('[data-testid="setup-review-head-office-status"]')?.textContent?.trim() || '',
        detailText: document.querySelector('[data-testid="setup-review-head-office-detail"]')?.textContent?.trim() || '',
        bodyText: document.body.innerText || ''
      }));

      assert.ok(
        reviewState.statusText === 'Available After Setup' || reviewState.statusText === 'Not Configured',
        `Expected Head Office review status to be "Available After Setup" or "Not Configured", got: "${reviewState.statusText}"`
      );
      assert.ok(
        /Not Configured|Available After Setup/i.test(reviewState.detailText + ' ' + reviewState.statusText),
        `Expected clean pre-auth Head Office review copy, got status="${reviewState.statusText}" detail="${reviewState.detailText}"`
      );
      assert.ok(
        !reviewState.bodyText.includes('Access token required'),
        'Setup review MUST NOT display "Access token required"'
      );
      assert.ok(
        !reviewState.bodyText.includes('Status unavailable'),
        'Setup review MUST NOT display "Status unavailable"'
      );
      assert.strictEqual(
        observedAuthRequests.length,
        0,
        `Setup wizard must NOT call authenticated Head Office/sync endpoints before auth! Saw: ${JSON.stringify(observedAuthRequests)}`
      );
      assert.strictEqual(
        observed401Responses.length,
        0,
        `Setup wizard must trigger ZERO 401 responses before auth! Saw: ${JSON.stringify(observed401Responses)}`
      );

      // Stop pre-auth tracking and complete setup!
      trackingPreAuth = false;
      await freshPage.click('#btn-wizard-complete');
      await freshPage.waitForSelector('#btn-wizard-launch', { timeout: 20000 });

      // Verify setup token was purged and setup is permanently locked in DB
      const setupTokenPath = path.join(freshRuntime, 'setup-token.txt');
      assert.strictEqual(fs.existsSync(setupTokenPath), false, 'One-time setup token must be purged after setup completion');
      const statusRes = await fetch(`${freshServerUrl}/api/settings/setup-status`);
      const statusJson = await statusRes.json();
      assert.strictEqual(statusJson.isSetupComplete, true, 'setup-status must report isSetupComplete=true');
      assert.strictEqual(statusJson.hasAdmin, true, 'setup-status must report hasAdmin=true');

      // Click Open HitzQMS so qms-config.json marks setupCompleted: true, then shut down Electron to test relaunch + password login
      await freshPage.click('#btn-wizard-launch');
      await new Promise((r) => setTimeout(r, 1200));

      await freshPage.evaluate(() => { window.electronAPI.exitApp().catch(() => {}); }).catch(() => {});
      freshBrowser1.disconnect();
      freshBrowser1 = null;
      freshPage = null;
      await waitForExit(freshElectron1, 15000);
      await forceKill(freshElectron1);
      freshElectron1 = null;
      await waitForPortClosed(freshServerUrl, 12000);
    });

    // =========================================================================
    // TEST 4: PASSWORD-ONLY ADMIN LOGIN & AUTHENTICATED STATUS RETRIEVAL
    // =========================================================================
    console.log('\n── Section 4: Password-Only Admin Login & Authenticated Status Retrieval ──');

    const relaunchCdpPort = await getFreePort();
    let authedPage = null;

    await test('4. Relaunch requires password-only admin login and retrieves real authenticated Head Office status', async () => {
      freshElectron2 = spawn(ELECTRON_EXE, [ROOT, `--remote-debugging-port=${relaunchCdpPort}`], {
        cwd: ROOT,
        env: freshEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      await waitForHealthCondition(
        freshServerUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        35000
      );

      const conn = await connectElectronCdp(
        relaunchCdpPort,
        (u) => u.includes(`127.0.0.1:${freshHttpPort}`),
        35000
      );
      freshBrowser2 = conn.browser;
      authedPage = conn.page;

      // Must land on login (password-only administration preserved across relaunch)
      await authedPage.waitForSelector('input[type="password"]', { timeout: 20000 });
      assert.ok(authedPage.url().includes('/login'), `Expected relaunch to require login, got: ${authedPage.url()}`);

      const userInput = await authedPage.$('input[name="username"]') || await authedPage.$('input[type="text"]');
      const passInput = await authedPage.$('input[type="password"]');
      await userInput.click({ clickCount: 3 });
      await userInput.type(adminUsername);
      await passInput.type(adminPassword);
      await (await authedPage.$('button[type="submit"]')).click();

      await authedPage.waitForFunction(() => window.location.hash.includes('/admin'), { timeout: 20000 });
      await authedPage.waitForFunction(
        () => Array.from(document.querySelectorAll('button, a, li')).some((el) => (el.textContent || '').trim() === 'Settings'),
        { timeout: 15000 }
      );

      // Navigate to Settings -> Head Office Connection tab
      await authedPage.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, a, li'));
        const settingsBtn = btns.find((el) => (el.textContent || '').trim() === 'Settings');
        if (settingsBtn) settingsBtn.click();
      });
      await authedPage.waitForSelector('#tab-btn-headOffice', { timeout: 15000 });
      await authedPage.click('#tab-btn-headOffice');
      await authedPage.waitForSelector('[data-testid="ho-status-badge"]', { timeout: 15000 });

      const badgeBefore = await authedPage.$eval('[data-testid="ho-status-badge"]', (el) => el.textContent.trim());
      assert.ok(badgeBefore.includes('Not Connected'), `Expected authenticated initial badge "Not Connected", got "${badgeBefore}"`);

      // Also verify authenticated /api/sync/status & /api/settings/head-office via the session JWT
      const apiCheck = await authedPage.evaluate(async (baseUrl) => {
        const token = sessionStorage.getItem('accessToken');
        const syncRes = await fetch(`${baseUrl}/api/sync/status`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const hoRes = await fetch(`${baseUrl}/api/settings/head-office`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        return {
          syncStatus: syncRes.status,
          syncData: await syncRes.json(),
          hoStatus: hoRes.status,
          hoData: await hoRes.json()
        };
      }, freshServerUrl);

      assert.strictEqual(apiCheck.syncStatus, 200, 'Authenticated /api/sync/status must return 200');
      assert.strictEqual(apiCheck.syncData.success, true);
      assert.strictEqual(apiCheck.syncData.isProvisioned, false);
      assert.strictEqual(apiCheck.syncData.cloudStatus, 'not_provisioned');
      assert.strictEqual(apiCheck.hoStatus, 200, 'Authenticated /api/settings/head-office must return 200');
      assert.strictEqual(apiCheck.hoData.isRegistered, false);
    });

    // =========================================================================
    // TEST 5: SUBSEQUENT HEAD OFFICE ACTIVATION (Real Electron + DPAPI Vault)
    // =========================================================================
    console.log('\n── Section 5: Subsequent Head Office Activation & DPAPI Vault Protection ──');

    await test('5. Authenticated admin activates Head Office in Electron UI with real Windows DPAPI vault protection', async () => {
      assert.ok(authedPage, 'Authenticated Electron page must be open on Head Office settings tab');
      const { origin: portalOrigin } = await mockPortal.start();

      // Fill Portal URL and Activation Code inside real Electron HeadOfficeSettings tab
      await authedPage.waitForSelector('#ho-portal-url', { timeout: 10000 });
      await authedPage.waitForSelector('#ho-activation-code', { timeout: 10000 });
      await authedPage.click('#ho-portal-url', { clickCount: 3 });
      await authedPage.type('#ho-portal-url', portalOrigin);
      await authedPage.click('#ho-activation-code', { clickCount: 3 });
      await authedPage.type('#ho-activation-code', 'ACT-11112222-33334444');

      // Click Connect button
      const connectBtn = await authedPage.$('#btn-ho-connect') || await authedPage.$('button[type="submit"]');
      assert.ok(connectBtn, 'Head Office Connect submit button must be present');
      await connectBtn.click();

      // Wait for badge to transition to Connected or Syncing (or surface error banner immediately)
      try {
        await authedPage.waitForFunction(() => {
          const badge = document.querySelector('[data-testid="ho-status-badge"]')?.textContent || '';
          return /Connected|Syncing/i.test(badge) && !/Not Connected/i.test(badge);
        }, { timeout: 25000 });
      } catch (waitErr) {
        const diag = await authedPage.evaluate(() => ({
          badge: document.querySelector('[data-testid="ho-status-badge"]')?.textContent?.trim() || '',
          errBanner: document.querySelector('.ho-banner-error')?.textContent?.trim() || '',
          btnDisabled: Boolean(document.querySelector('#btn-ho-connect')?.disabled)
        }));
        throw new Error(`${waitErr.message} | UI diag: ${JSON.stringify(diag)}`);
      }

      const hoUiAfter = await authedPage.evaluate(() => ({
        badge: document.querySelector('[data-testid="ho-status-badge"]')?.textContent?.trim() || '',
        bodyText: document.body.innerText || ''
      }));
      assert.ok(/Connected|Syncing/i.test(hoUiAfter.badge), `Expected Connected/Syncing badge, got "${hoUiAfter.badge}"`);
      assert.ok(hoUiAfter.bodyText.includes('HitzQMS Regression Portal Branch'), 'Registered branch name must display in Head Office tab');
      assert.ok(hoUiAfter.bodyText.includes('Windows DPAPI'), 'Windows DPAPI protection badge must display');

      // Verify real DPAPI vault file on disk in isolated runtime (encrypted, never plaintext key!)
      const vaultFile = path.join(freshRuntime, 'vault', 'branch_installation.dpapi');
      assert.ok(fs.existsSync(vaultFile), `Expected isolated DPAPI vault file at ${vaultFile}`);
      const vaultRaw = fs.readFileSync(vaultFile, 'utf8');
      assert.ok(!vaultRaw.includes('inst_live_'), 'DPAPI vault file must NEVER store plaintext inst_live_ API key');

      // Verify authenticated /api/sync/status & /api/settings/head-office reflect activated state
      const afterApi = await authedPage.evaluate(async (baseUrl) => {
        const token = sessionStorage.getItem('accessToken');
        const syncRes = await fetch(`${baseUrl}/api/sync/status`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const hoRes = await fetch(`${baseUrl}/api/settings/head-office`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        return {
          syncStatus: syncRes.status,
          syncData: await syncRes.json(),
          hoStatus: hoRes.status,
          hoData: await hoRes.json()
        };
      }, freshServerUrl);

      assert.strictEqual(afterApi.syncStatus, 200);
      assert.strictEqual(afterApi.syncData.isProvisioned, true, 'Authenticated /api/sync/status must report isProvisioned=true');
      assert.strictEqual(afterApi.syncData.isRegistered, true, 'Authenticated /api/sync/status must report isRegistered=true');
      assert.strictEqual(afterApi.hoStatus, 200);
      assert.strictEqual(afterApi.hoData.isRegistered, true);
      assert.strictEqual(afterApi.hoData.branchIdentity?.branchCode, 'HQ-REG');

      // Clean shutdown
      await authedPage.evaluate(() => { window.electronAPI.exitApp().catch(() => {}); }).catch(() => {});
      freshBrowser2.disconnect();
      freshBrowser2 = null;
      await waitForExit(freshElectron2, 15000);
      await forceKill(freshElectron2);
      freshElectron2 = null;
      await waitForPortClosed(freshServerUrl, 12000);
    });

  } finally {
    await mockPortal.stop().catch(() => {});
    if (unavailBrowser) { try { unavailBrowser.disconnect(); } catch (_) {} }
    if (freshBrowser1) { try { freshBrowser1.disconnect(); } catch (_) {} }
    if (freshBrowser2) { try { freshBrowser2.disconnect(); } catch (_) {} }
    await forceKill(unavailElectron);
    await forceKill(freshElectron1);
    await forceKill(freshElectron2);
    if (pgDataDir && fs.existsSync(pgDataDir)) {
      try { execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe', windowsHide: true }); } catch (_) {}
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n==========================================================================');
  console.log(`  RESULT: ${passed} passed, ${failed} failed`);
  console.log('==========================================================================\n');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal regression test error:', err);
  process.exit(1);
});
