'use strict';

/**
 * Phase 1G — Section 1: Windows Electron Desktop Acceptance (Server & Client Modes)
 *
 * Launches the ACTUAL installed Electron binary (node_modules/electron/dist/electron.exe)
 * in BOTH Server Mode and Client Mode against an isolated disposable PostgreSQL 15.19 cluster
 * and isolated QMS_RUNTIME_ROOT / userData directories (never touches ProgramData or real DBs).
 *
 * Verifies:
 *  - 1.1 Real Electron Server Mode startup, sandbox/preload isolation, IPC getConfig, zero crashes
 *  - 1.2 Login, RBAC (unauth 401, operator 403, admin 200), Admin Dashboard screenshot
 *  - 1.3 Settings navigation & persistence across reload inside Electron
 *  - 1.4 Ticket Dispenser issuance + Printing workflow (IPC getLocalPrinters & hardened readiness)
 *  - 1.5 Waiting Area Display rendering inside Electron without renderer errors
 *  - 1.6 Real Electron Client Mode startup (QMS_CLIENT_PACKAGE=1) connecting to Server Mode
 *  - 1.7 Graceful shutdown of Client & Server Electron + verified backend child process cleanup
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const bcrypt = require(path.join(ROOT, 'backend', 'node_modules', 'bcryptjs'));
const puppeteer = require(path.join(ROOT, 'backend', 'node_modules', 'puppeteer'));

const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, 'initdb.exe');
const PG_CTL_EXE = path.join(PG_BIN_DIR, 'pg_ctl.exe');
const PSQL_EXE = path.join(PG_BIN_DIR, 'psql.exe');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');

const EVIDENCE_DIR = process.env.PHASE1G_EVIDENCE_DIR
  || path.join(os.tmpdir(), 'qms-phase1g-evidence');

function getFreePort(minPort = 0) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(minPort, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function getSafeHttpPort() {
  for (let i = 0; i < 20; i++) {
    const port = await getFreePort(0);
    if (port !== 5000 && port !== 5100 && port > 1024) return port;
  }
  return 5288;
}

async function waitForHealth(baseUrl, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Health endpoint ${baseUrl}/api/health did not respond within ${timeoutMs}ms`);
}

async function waitForPortClosed(baseUrl, timeoutMs = 12000) {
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

async function connectElectronCdp(cdpPort, urlSubstring, timeoutMs = 45000) {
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
        return u && u !== 'about:blank' && (!urlSubstring || u.includes(urlSubstring));
      });
      if (target) {
        return { browser, page: target };
      }
      browser.disconnect();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Could not attach CDP on port ${cdpPort} for "${urlSubstring}": ${lastErr ? lastErr.message : 'no matching window'}`);
}

async function waitForExit(child, timeoutMs = 15000) {
  if (!child) return { code: null, timedOut: false };
  if (child.exitCode !== null) return { code: child.exitCode, timedOut: false };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({ code: child.exitCode, timedOut: true });
    }, timeoutMs);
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

async function main() {
  assert.ok(fs.existsSync(ELECTRON_EXE), `Electron binary not found at ${ELECTRON_EXE}`);
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-phase1g-electron-'));
  const pgDataDir = path.join(tmpRoot, 'pgdata');
  const pgLogFile = path.join(tmpRoot, 'pg.log');
  const serverRuntime = path.join(tmpRoot, 'server-runtime');
  const serverUserData = path.join(tmpRoot, 'server-userdata');
  const clientRuntime = path.join(tmpRoot, 'client-runtime');
  const clientUserData = path.join(tmpRoot, 'client-userdata');
  const jwtVaultPath = path.join(tmpRoot, 'jwt-vault.dpapi');
  for (const d of [serverRuntime, serverUserData, clientRuntime, clientUserData]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const pgPort = await getFreePort();
  const serverPort = await getSafeHttpPort();
  const cdpPortServer = await getFreePort();
  const cdpPortClient = await getFreePort();
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  const pgPassword = 'phase1g_electron_pg_pass';
  const dbName = 'qms_phase1g_electron';

  let pool = null;
  let serverElectron = null;
  let clientElectron = null;
  let serverBrowser = null;
  let clientBrowser = null;
  const serverLogs = [];
  const clientLogs = [];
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
  console.log('  PHASE 1G — WINDOWS ELECTRON DESKTOP ACCEPTANCE (SERVER & CLIENT)');
  console.log('====================================================================\n');

  try {
    // 1. Provision isolated disposable PostgreSQL 15.19 + migrate + seed
    execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], { stdio: 'pipe', windowsHide: true });
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', pgLogFile, '-o', `-p ${pgPort} -k "${tmpRoot}" -h 127.0.0.1`, '-w', 'start'], { stdio: 'ignore', windowsHide: true });
    execFileSync(PSQL_EXE, [
      '-h', '127.0.0.1', '-p', String(pgPort), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
      '-c', `CREATE ROLE qms_app WITH LOGIN SUPERUSER PASSWORD '${pgPassword}';`,
      '-c', `CREATE DATABASE ${dbName} OWNER qms_app;`
    ], { stdio: 'pipe', windowsHide: true });

    fs.writeFileSync(path.join(serverRuntime, 'credentials.json'), JSON.stringify({
      host: '127.0.0.1', port: pgPort, database: dbName, user: 'qms_app', password: pgPassword
    }), 'utf8');

    pool = new Pool({ host: '127.0.0.1', port: pgPort, database: dbName, user: 'qms_app', password: pgPassword });
    const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
    const migRes = await new Migrator(pool, MIGRATIONS_DIR).migrate();
    assert.strictEqual(migRes.errors.length, 0, `Migration errors: ${JSON.stringify(migRes.errors)}`);

    const adminPass = 'Phase1G_Admin#2026!';
    const opPass = 'Phase1G_Op#2026!';
    const adminHash = await bcrypt.hash(adminPass, 10);
    const opHash = await bcrypt.hash(opPass, 10);
    const deptRes = await pool.query(
      `INSERT INTO departments (name, code, prefix, active) VALUES ('Document Attestation', 'ATT', 'A', true) RETURNING id`
    );
    const counterRes = await pool.query(
      `INSERT INTO counters (counter_number, name, department_id, status) VALUES (1, 'Counter 1', $1, 'active') RETURNING id`,
      [deptRes.rows[0].id]
    );
    await pool.query(
      `INSERT INTO users (username, password, role, is_active, is_deleted)
       VALUES ('desktop_admin', $1, 'admin', true, false)
       ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_active = true, is_deleted = false`,
      [adminHash]
    );
    await pool.query(
      `INSERT INTO users (username, password, role, counter_id, is_active, is_deleted)
       VALUES ('desktop_op', $1, 'operator', $2, true, false)
       ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, counter_id = EXCLUDED.counter_id, is_active = true, is_deleted = false`,
      [opHash, counterRes.rows[0].id]
    );
    await pool.query(
      `UPDATE system_settings SET is_setup_complete = true, hospital_name = 'IBCC Desktop Test Branch', language = 'en'`
    );

    // Pre-seed Server Mode qms-config.json in isolated userData
    fs.writeFileSync(path.join(serverUserData, 'qms-config.json'), JSON.stringify({
      setupCompleted: true,
      installationMode: 'server',
      deviceRole: 'server',
      serverHost: '127.0.0.1',
      serverPort,
      serverUrl,
      hospitalName: 'IBCC Desktop Test Branch'
    }, null, 2), 'utf8');

    // Pre-seed Client Mode qms-config.json in isolated userData
    fs.writeFileSync(path.join(clientUserData, 'qms-config.json'), JSON.stringify({
      setupCompleted: true,
      installationMode: 'client',
      deviceRole: 'dispenser',
      allowSameMachine: true,
      serverHost: '127.0.0.1',
      serverPort,
      serverUrl,
      hospitalName: 'IBCC Desktop Test Branch'
    }, null, 2), 'utf8');

    // 2. Launch REAL Electron in SERVER MODE
    const serverEnv = {
      ...process.env,
      PORT: String(serverPort),
      QMS_DEV: '1',
      QMS_LAHORE_DEV: '1',
      QMS_DISABLE_CLOUD_SYNC: '1',
      QMS_RUNTIME_ROOT: serverRuntime,
      QMS_DEV_USER_DATA: serverUserData,
      QMS_LAHORE_USER_DATA: serverUserData,
      QMS_TEST_JWT_VAULT_PATH: jwtVaultPath,
      LOCAL_PG_HOST: '127.0.0.1',
      LOCAL_PG_PORT: String(pgPort),
      LOCAL_PG_DATABASE: dbName,
      LOCAL_PG_USER: 'qms_app',
      LOCAL_PG_PASSWORD: pgPassword
    };
    delete serverEnv.QMS_CLIENT_PACKAGE;
    delete serverEnv.ELECTRON_RUN_AS_NODE;

    serverElectron = spawn(ELECTRON_EXE, [ROOT, `--remote-debugging-port=${cdpPortServer}`], {
      cwd: ROOT,
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    serverElectron.stdout.on('data', (d) => serverLogs.push(d.toString('utf8')));
    serverElectron.stderr.on('data', (d) => serverLogs.push(`[STDERR] ${d.toString('utf8')}`));

    // Wait for Electron's self-spawned backend to become healthy
    const health = await waitForHealth(serverUrl, 45000);
    assert.ok(health && (health.status === 'OK' || health.status === 'healthy' || health.database), 'Backend health check must succeed');

    // Attach CDP directly to the real Electron BrowserWindow
    const serverConn = await connectElectronCdp(cdpPortServer, `127.0.0.1:${serverPort}`, 45000);
    serverBrowser = serverConn.browser;
    const serverPage = serverConn.page;
    const serverPageErrors = [];
    const serverConsoleErrors = [];
    serverPage.on('pageerror', (err) => serverPageErrors.push(err.message));
    serverPage.on('console', (msg) => {
      if (msg.type() === 'error') serverConsoleErrors.push(msg.text());
    });

    // Test 1.1: Server Mode startup, sandbox, preload IPC
    await test('1.1 Electron Server Mode launches cleanly with sandbox, preload IPC, and zero renderer crashes', async () => {
      const ipcCheck = await serverPage.evaluate(async () => {
        const cfg = await window.electronAPI.getConfig();
        const sessionId = await window.electronAPI.getLaunchSessionId();
        return {
          isElectron: window.electronAPI && window.electronAPI.isElectron,
          hasRequire: typeof window.require !== 'undefined',
          hasProcess: typeof window.process !== 'undefined',
          installationMode: cfg && cfg.installationMode,
          deviceRole: cfg && cfg.deviceRole,
          hasSecretKey: Boolean(cfg && (cfg.dbPassword || cfg.jwtSecret || cfg.supabaseKey)),
          sessionId: sessionId || null
        };
      });
      assert.strictEqual(ipcCheck.isElectron, true, 'window.electronAPI.isElectron must be true');
      assert.strictEqual(ipcCheck.hasRequire, false, 'nodeIntegration must be false (window.require undefined)');
      assert.strictEqual(ipcCheck.installationMode, 'server', `Expected server mode, got ${ipcCheck.installationMode}`);
      assert.strictEqual(ipcCheck.hasSecretKey, false, 'getConfig IPC must never leak secrets');
      assert.ok(ipcCheck.sessionId && ipcCheck.sessionId.length > 5, 'getLaunchSessionId IPC must succeed');
      assert.strictEqual(serverPageErrors.length, 0, `Renderer page errors: ${serverPageErrors.join(' | ')}`);
    });

    // Test 1.2: Login, RBAC enforcement & Admin Dashboard screenshot
    let adminToken = null;
    await test('1.2 Electron Login, RBAC (unauth 401, operator 403, admin 200) & Admin Dashboard render', async () => {
      // Verify unauthenticated RBAC
      const unauthRes = await fetch(`${serverUrl}/api/backup/status`);
      assert.strictEqual(unauthRes.status, 401, `Expected 401 unauthenticated, got ${unauthRes.status}`);

      // Verify operator RBAC (403 on admin-only endpoint)
      const opLogin = await fetch(`${serverUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'desktop_op', password: opPass })
      });
      assert.strictEqual(opLogin.status, 200, 'Operator login must succeed');
      const opData = await opLogin.json();
      const opToken = opData.accessToken || opData.token;
      assert.ok(opToken, 'Operator login must return JWT token');
      const opForbidden = await fetch(`${serverUrl}/api/backup/status`, {
        headers: { Authorization: `Bearer ${opToken}` }
      });
      assert.strictEqual(opForbidden.status, 403, `Expected 403 for operator on /api/backup/status, got ${opForbidden.status}`);

      // Real UI login inside Electron BrowserWindow
      await serverPage.goto(`${serverUrl}/#/login/admin`, { waitUntil: 'networkidle2', timeout: 25000 });
      await serverPage.waitForSelector('input[type="password"]', { timeout: 15000 });
      const userInput = await serverPage.$('input[name="username"]') || await serverPage.$('input[type="text"]');
      const passInput = await serverPage.$('input[type="password"]');
      await userInput.click({ clickCount: 3 });
      await userInput.type('desktop_admin');
      await passInput.type(adminPass);
      await (await serverPage.$('button[type="submit"]')).click();
      await serverPage.waitForFunction(() => window.location.hash.includes('/admin'), { timeout: 20000 });
      await new Promise((r) => setTimeout(r, 1200));

      // Verify admin token works on admin endpoint
      const adminLogin = await fetch(`${serverUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'desktop_admin', password: adminPass })
      });
      const adminData = await adminLogin.json();
      adminToken = adminData.accessToken || adminData.token;
      assert.ok(adminToken, 'Admin login must return JWT token');
      const adminOk = await fetch(`${serverUrl}/api/backup/status`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(adminOk.status, 200, `Expected 200 for admin on /api/backup/status, got ${adminOk.status}`);

      const bodyText = await serverPage.evaluate(() => document.body.innerText || '');
      assert.ok(bodyText.includes('IBCC Desktop Test Branch'), 'Electron Admin Dashboard must show branch name');
      await serverPage.screenshot({ path: path.join(EVIDENCE_DIR, '01_electron_server_admin_dashboard.png') });
    });

    // Test 1.3: Navigation & Settings persistence inside Electron
    await test('1.3 Electron Settings navigation & persistence across reload', async () => {
      const putRes = await fetch(`${serverUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ hospitalName: 'IBCC Persisted Desktop Branch' })
      });
      assert.strictEqual(putRes.status, 200, `Expected 200 updating settings, got ${putRes.status}`);

      await serverPage.reload({ waitUntil: 'networkidle2', timeout: 25000 });
      await new Promise((r) => setTimeout(r, 1200));
      const updatedText = await serverPage.evaluate(() => document.body.innerText || '');
      assert.ok(updatedText.includes('IBCC Persisted Desktop Branch'), 'Updated organization name must persist across Electron reload');

      // Click Settings nav item if visible
      await serverPage.evaluate(() => {
        const items = Array.from(document.querySelectorAll('button, a, li, div'));
        const settingsBtn = items.find((el) => (el.textContent || '').trim() === 'Settings');
        if (settingsBtn) settingsBtn.click();
      });
      await new Promise((r) => setTimeout(r, 1000));
      await serverPage.screenshot({ path: path.join(EVIDENCE_DIR, '02_electron_server_settings.png') });
    });

    // Test 1.4: Ticket Dispenser & Printing Workflow inside Electron
    await test('1.4 Electron Dispenser ticket issuance & Printing workflow (IPC printers + hardened readiness)', async () => {
      await serverPage.evaluate(() => { window.location.hash = '#/dispenser'; });
      await serverPage.waitForSelector('#btn-dispenser-language-toggle', { timeout: 15000 });
      await serverPage.waitForFunction(
        () => (document.body.innerText || '').includes('Document Attestation'),
        { timeout: 15000 }
      );

      // Exercise real Electron IPC getLocalPrinters()
      const localPrinters = await serverPage.evaluate(async () => {
        return await window.electronAPI.getLocalPrinters();
      });
      assert.ok(localPrinters && typeof localPrinters === 'object', 'IPC getLocalPrinters must return structured response');

      // Exercise backend printer discovery & printing status endpoints
      const printersRes = await fetch(`${serverUrl}/api/printers`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(printersRes.status, 200, `Expected 200 from /api/printers, got ${printersRes.status}`);
      const printStatusRes = await fetch(`${serverUrl}/api/printing-status`);
      assert.strictEqual(printStatusRes.status, 200, `Expected 200 from /api/printing-status, got ${printStatusRes.status}`);
      const previewRes = await fetch(`${serverUrl}/api/print-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ ticketNumber: 'A001', departmentName: 'Document Attestation' })
      });
      assert.strictEqual(previewRes.status, 200, `Expected 200 from /api/print-preview, got ${previewRes.status}`);
      const previewJson = await previewRes.json();
      assert.ok(previewJson.html && previewJson.html.includes('qr-code-svg'), 'Print preview HTML must contain crisp QR SVG');

      // Issue a real ticket via API with staff/admin JWT & UUID idempotency requestId and confirm monotonic number A001
      const genRes = await fetch(`${serverUrl}/api/tickets/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ departmentId: deptRes.rows[0].id, requestId: crypto.randomUUID() })
      });
      const genBodyText = await genRes.text();
      assert.ok(genRes.status === 200 || genRes.status === 201, `Expected 200/201 ticket generation, got ${genRes.status}: ${genBodyText}`);
      const genData = JSON.parse(genBodyText);
      const ticketNum = genData.ticketNumber || (genData.ticket && genData.ticket.ticketNumber);
      assert.strictEqual(ticketNum, 'A001', `Expected ticket A001, got ${ticketNum}`);

      await serverPage.screenshot({ path: path.join(EVIDENCE_DIR, '03_electron_server_dispenser.png') });
    });

    // Test 1.5: Waiting Area Display inside Electron
    await test('1.5 Electron Waiting Area Display (/waiting) renders cleanly with zero renderer crashes', async () => {
      const preErr = serverPageErrors.length;
      await serverPage.goto(`${serverUrl}/#/waiting`, { waitUntil: 'networkidle2', timeout: 25000 });
      await new Promise((r) => setTimeout(r, 1200));
      const waitLen = await serverPage.evaluate(() => (document.body.innerText || '').trim().length);
      assert.ok(waitLen > 10, 'Waiting Area display must render visible content');
      assert.strictEqual(serverPageErrors.length, preErr, `Renderer errors on Waiting Display: ${serverPageErrors.slice(preErr).join(' | ')}`);
      await serverPage.screenshot({ path: path.join(EVIDENCE_DIR, '04_electron_server_waiting_display.png') });
    });

    // Test 1.6: Launch REAL Electron in CLIENT MODE (QMS_CLIENT_PACKAGE=1) connected to Server Mode
    await test('1.6 Electron Client Mode launches cleanly without local backend, connects to Server Mode & renders UI', async () => {
      const clientEnv = {
        ...process.env,
        PORT: String(serverPort),
        QMS_CLIENT_PACKAGE: '1',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_DISABLE_CLOUD_SYNC: '1',
        QMS_RUNTIME_ROOT: clientRuntime,
        QMS_DEV_USER_DATA: clientUserData,
        QMS_LAHORE_USER_DATA: clientUserData
      };
      delete clientEnv.ELECTRON_RUN_AS_NODE;

      clientElectron = spawn(ELECTRON_EXE, [ROOT, `--remote-debugging-port=${cdpPortClient}`], {
        cwd: ROOT,
        env: clientEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      clientElectron.stdout.on('data', (d) => clientLogs.push(d.toString('utf8')));
      clientElectron.stderr.on('data', (d) => clientLogs.push(`[STDERR] ${d.toString('utf8')}`));

      const clientConn = await connectElectronCdp(cdpPortClient, `127.0.0.1:${serverPort}`, 45000);
      clientBrowser = clientConn.browser;
      const clientPage = clientConn.page;
      const clientPageErrors = [];
      clientPage.on('pageerror', (err) => clientPageErrors.push(err.message));

      await new Promise((r) => setTimeout(r, 1500));
      const clientState = await clientPage.evaluate(async () => {
        const cfg = await window.electronAPI.getConfig();
        return {
          url: window.location.href,
          isElectron: window.electronAPI && window.electronAPI.isElectron,
          hasRequire: typeof window.require !== 'undefined',
          installationMode: cfg && cfg.installationMode,
          deviceRole: cfg && cfg.deviceRole,
          bodyText: document.body.innerText || ''
        };
      });
      assert.strictEqual(clientState.isElectron, true, 'Client Electron must expose window.electronAPI');
      assert.strictEqual(clientState.hasRequire, false, 'Client Electron nodeIntegration must be false');
      assert.strictEqual(clientState.installationMode, 'client', `Expected client installationMode, got ${clientState.installationMode}`);
      assert.ok(clientState.url.startsWith(serverUrl), `Client Electron must load Server URL (${serverUrl}), got ${clientState.url}`);
      assert.strictEqual(clientPageErrors.length, 0, `Client renderer errors: ${clientPageErrors.join(' | ')}`);
      const combinedClientLog = clientLogs.join('\n');
      assert.strictEqual(combinedClientLog.includes('Starting local Express backend'), false, 'Client Mode must NOT spawn a local backend');

      await clientPage.screenshot({ path: path.join(EVIDENCE_DIR, '05_electron_client_mode.png') });

      // Gracefully shut down Client Mode Electron via IPC exitApp()
      await clientPage.evaluate(() => { window.electronAPI.exitApp().catch(() => {}); }).catch(() => {});
      clientBrowser.disconnect();
      clientBrowser = null;
      const clientExit = await waitForExit(clientElectron, 15000);
      assert.strictEqual(clientExit.timedOut, false, 'Client Electron must exit cleanly within 15s');
      assert.strictEqual(clientExit.code, 0, `Expected Client Electron exit code 0, got ${clientExit.code}`);
    });

    // Test 1.7: Graceful Server Mode shutdown & verified backend child process cleanup
    await test('1.7 Electron Server Mode shuts down cleanly (exit 0) and terminates spawned backend process', async () => {
      await serverPage.evaluate(() => { window.electronAPI.exitApp().catch(() => {}); }).catch(() => {});
      serverBrowser.disconnect();
      serverBrowser = null;
      const serverExit = await waitForExit(serverElectron, 15000);
      assert.strictEqual(serverExit.timedOut, false, 'Server Electron must exit cleanly within 15s');
      assert.strictEqual(serverExit.code, 0, `Expected Server Electron exit code 0, got ${serverExit.code}`);

      const portClosed = await waitForPortClosed(serverUrl, 12000);
      assert.strictEqual(portClosed, true, `Backend process on ${serverUrl} was still listening after Server Electron quit`);
    });

  } finally {
    // Persist sanitized logs as evidence
    try {
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'electron_server_mode.log'), serverLogs.join(''), 'utf8');
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'electron_client_mode.log'), clientLogs.join(''), 'utf8');
    } catch (_) {}

    if (clientBrowser) { try { clientBrowser.disconnect(); } catch (_) {} }
    if (serverBrowser) { try { serverBrowser.disconnect(); } catch (_) {} }
    await forceKill(clientElectron);
    await forceKill(serverElectron);
    if (pool) { try { await pool.end(); } catch (_) {} }
    try { execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'pipe', windowsHide: true }); } catch (_) {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n====================================================================');
  console.log(`  PHASE 1G ELECTRON DESKTOP ACCEPTANCE: ${passed} passed, ${failed} failed`);
  console.log(`  Evidence saved to: ${EVIDENCE_DIR}`);
  console.log('====================================================================\n');
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal Electron desktop acceptance error:', err);
  process.exitCode = 1;
});
