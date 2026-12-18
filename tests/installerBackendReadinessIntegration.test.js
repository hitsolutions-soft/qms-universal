'use strict';

/**
 * ============================================================================
 * HitzQMS Universal — Installer & Backend Readiness Windows Integration Suite
 * ============================================================================
 *
 * Strictly isolated real Windows integration tests using:
 *  - Real bundled PostgreSQL 15 (installer/postgresql/pgsql/bin)
 *  - Real installer/postgresql/install-pg.ps1 (-AllowNonAdmin in os.tmpdir())
 *  - Real installer/backend/qms-endpoint.ps1 (PowerShell 5.1)
 *  - Real installer/backend/install-backend-service.ps1 & start-backend-service.bat
 *  - Real Electron runtime as Node (ELECTRON_RUN_AS_NODE=1, matching production task)
 *  - Real Windows DPAPI JWT vault persistence
 *  - Real HTTP /api/health readiness and live connectivity verification
 *
 * Zero modifications to C:\ProgramData\HitzQMS, live Windows services/tasks,
 * HKLM registry, or production databases.
 *
 * Scenarios covered:
 *  1. Fresh installation (PG init + all 55 migrations + hostile .env / legacy
 *     credential isolation + backend startup + /api/health 200 with migrations verified)
 *  2. Existing installation upgrade (operational data, credentials, DPAPI vault,
 *     and .env preserved across install-pg.ps1 re-run + backend restart)
 *  3. Delayed PostgreSQL startup (both grace-window recovery and post-grace
 *     bounded-backoff recovery without restarting backend)
 *  4. Backend restart & live PostgreSQL outage detection (no false 200 when PG stops;
 *     automatic recovery when PG restarts; clean backend restart preserves state)
 *  5. Persistent failures (wrong password auth failure + bounded retry exhaustion +
 *     credentials-file fix auto-recovery; permanently unreachable DB; incompatible
 *     newer schema migration; PowerShell qms-endpoint.ps1 + health probe verification)
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const PG_CTL_EXE = path.join(PG_BIN_DIR, 'pg_ctl.exe');
const PSQL_EXE = path.join(PG_BIN_DIR, 'psql.exe');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');
const INSTALL_PG_PS1 = path.join(ROOT, 'installer', 'postgresql', 'install-pg.ps1');
const QMS_ENDPOINT_PS1 = path.join(ROOT, 'installer', 'backend', 'qms-endpoint.ps1');
const INSTALL_BACKEND_PS1 = path.join(ROOT, 'installer', 'backend', 'install-backend-service.ps1');
const START_BACKEND_BAT = path.join(ROOT, 'installer', 'backend', 'start-backend-service.bat');
const SERVER_JS = path.join(ROOT, 'backend', 'server.js');
const PS_EXE = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);

const EXPECTED_MIGRATION_COUNT = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
  .length;

function isPortBindable(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function findFreePortInRange(start, end) {
  for (let p = start; p <= end; p++) {
    if (await isPortBindable(p)) return p;
  }
  return 0;
}

function getFreeEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function getSafeHttpPort() {
  for (let i = 0; i < 30; i++) {
    const p = await getFreeEphemeralPort();
    if (p > 1024 && p !== 5000 && p !== 5100 && p !== 5200) return p;
  }
  return 5297;
}

async function fetchHealth(baseUrl, query = '', timeoutMs = 4000) {
  const url = `${baseUrl}/api/health${query}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
  return { status: res.status, data };
}

async function waitForHealth(baseUrl, predicate, timeoutMs = 45000, query = '', logsRef = null) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetchHealth(baseUrl, query, 3000);
      last = res;
      if (predicate(res)) return res;
    } catch (err) {
      last = { error: err.message };
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  const logTail = logsRef ? `\n--- BACKEND LOGS ---\n${logsRef.join('').slice(-1800)}` : '';
  throw new Error(`Timed out waiting for /api/health condition at ${baseUrl} (${timeoutMs}ms). Last: ${JSON.stringify(last)}${logTail}`);
}

async function stopChildProcess(child, timeoutMs = 10000) {
  if (!child || child.exitCode !== null) return;
  try { child.kill('SIGTERM'); } catch (_) {}
  const exited = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => { clearTimeout(t); resolve(true); });
  });
  if (!exited && child.exitCode === null) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch (_) {
      try { child.kill('SIGKILL'); } catch (__) {}
    }
  }
}

async function waitForPortReleased(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortBindable(port)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function stopIsolatedPostgres(dataDir) {
  if (!dataDir || !fs.existsSync(path.join(dataDir, 'PG_VERSION'))) return;
  try {
    execFileSync(PG_CTL_EXE, ['stop', '-D', dataDir, '-m', 'fast', '-w'], {
      stdio: 'pipe',
      windowsHide: true,
      timeout: 20000
    });
  } catch (_) {}
}

function startIsolatedPostgres(dataDir, port, logFile) {
  // stdio: 'ignore' is mandatory on Windows so background postgres.exe does not
  // inherit Node's stdout/stderr pipes and cause execFileSync to block forever.
  execFileSync(PG_CTL_EXE, ['start', '-w', '-D', dataDir, '-l', logFile, '-o', `-p ${port}`], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 30000
  });
}

function runPsql({ port, user, database, password, sql }) {
  return execFileSync(
    PSQL_EXE,
    ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', database, '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    {
      env: { ...process.env, PGPASSWORD: password },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000
    }
  ).trim();
}

function spawnUniversalBackend({ programDataRoot, httpPort, jwtVaultPath, extraEnv = {} }) {
  const logs = [];
  const cleanEnv = {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    PATH: process.env.PATH,
    USERNAME: process.env.USERNAME,
    USERDOMAIN: process.env.USERDOMAIN,
    USERPROFILE: process.env.USERPROFILE,
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(httpPort),
    QMS_UNIVERSAL_PRODUCT: '1',
    QMS_BRANCH_KEY: 'qms-universal',
    PROGRAMDATA: programDataRoot,
    ALLUSERSPROFILE: programDataRoot,
    QMS_TEST_JWT_VAULT_PATH: jwtVaultPath,
    QMS_CHROMIUM_WARMUP_MS: '-1',
    ...extraEnv
  };

  // Run via REAL bundled Electron executable in ELECTRON_RUN_AS_NODE=1 mode
  // (exact runtime binary mechanism used by start-backend-service.bat)
  const exe = fs.existsSync(ELECTRON_EXE) ? ELECTRON_EXE : process.execPath;
  const child = spawn(exe, [SERVER_JS], {
    cwd: path.join(ROOT, 'backend'),
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  child.stdout.on('data', (d) => logs.push(d.toString('utf8')));
  child.stderr.on('data', (d) => logs.push(`[STDERR] ${d.toString('utf8')}`));
  return { child, logs };
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('Skipping Windows installer backend readiness integration tests on non-Windows host.');
    process.exit(0);
  }

  assert.ok(fs.existsSync(PG_CTL_EXE), `pg_ctl.exe missing at ${PG_CTL_EXE}`);
  assert.ok(fs.existsSync(PSQL_EXE), `psql.exe missing at ${PSQL_EXE}`);
  assert.ok(fs.existsSync(INSTALL_PG_PS1), `install-pg.ps1 missing at ${INSTALL_PG_PS1}`);
  assert.ok(EXPECTED_MIGRATION_COUNT >= 55, `Expected at least 55 migrations, found ${EXPECTED_MIGRATION_COUNT}`);

  console.log('============================================================================');
  console.log('  HitzQMS Universal — Installer & Backend Readiness Integration Suite');
  console.log('  (Real PostgreSQL 15 + Real install-pg.ps1 + Real Electron Node Runtime)');
  console.log('============================================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-stage9-int-'));
  const pdRoot = path.join(tmpRoot, 'ProgramData');
  const hitzDir = path.join(pdRoot, 'HitzQMS');
  const legacyDir = path.join(pdRoot, 'HospitalQMS-IBCC-Lahore');
  const dataDir = path.join(hitzDir, 'pgdata');
  const credsPath = path.join(hitzDir, 'credentials.json');
  const runtimePath = path.join(hitzDir, 'qms-runtime.json');
  const pgInstallLog = path.join(hitzDir, 'pg-install.log');
  const pgLogFile = path.join(dataDir, 'postgres.log');
  // Place test JWT DPAPI vault outside ProgramData\HitzQMS so non-SYSTEM test runner
  // can exercise real Windows DPAPI while still testing ProgramData\HitzQMS credentials.json & .env.
  const jwtVaultPath = path.join(tmpRoot, 'test-jwt-vault', 'jwt_secrets.dpapi');
  const envFilePath = path.join(hitzDir, '.env');
  const testServiceName = `HitzQMS-TestPG-${crypto.randomBytes(3).toString('hex')}`;

  fs.mkdirSync(hitzDir, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });

  const pgPort = await findFreePortInRange(5438, 5445);
  assert.ok(pgPort > 0, 'No free PostgreSQL test port available in 5438..5445');

  let passed = 0;
  let failed = 0;
  let activeBackend = null;

  async function runTest(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name} (${Date.now() - t0}ms)`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL: ${name} (${Date.now() - t0}ms)`);
      console.error(`     -> ${err.stack || err.message}`);
    }
  }

  let provisionedCreds = null;
  let freshJwtVaultBytes = null;
  let seededDeptId = null;
  let seededTicketNumber = null;

  try {
    // =========================================================================
    // SCENARIO 1: FRESH INSTALLATION (Real install-pg.ps1 + 55 Migrations + Backend)
    // =========================================================================
    await runTest('1. Fresh installation: install-pg.ps1 provisions PG + all 55 migrations; backend ignores hostile .env/legacy creds and reaches /api/health 200', async () => {
      // Seed a hostile/stale legacy credentials.json to prove primary HitzQMS credentials always win
      fs.writeFileSync(path.join(legacyDir, 'credentials.json'), JSON.stringify({
        host: '127.0.0.1',
        port: 5444,
        database: 'hospital_qms',
        user: 'qms_app',
        password: 'wrong_legacy_password_must_never_be_used'
      }, null, 2), 'utf8');

      // Run REAL installer/postgresql/install-pg.ps1 in isolated non-admin mode.
      // Use stdio: 'ignore' so standalone postgres.exe spawned by pg_ctl does not inherit Node's pipes;
      // install-pg.ps1 writes complete logs to pgInstallLog.
      try {
        execFileSync(PS_EXE, [
          '-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive',
          '-File', INSTALL_PG_PS1,
          '-AllowNonAdmin',
          '-PgBinDir', PG_BIN_DIR,
          '-MigrationsDir', MIGRATIONS_DIR,
          '-DataDir', dataDir,
          '-Port', String(pgPort),
          '-ServiceName', testServiceName,
          '-BackendTaskName', 'HitzQMS-TestBackend-NonExistent',
          '-CredentialsPath', credsPath,
          '-RuntimeConfigPath', runtimePath,
          '-LogPath', pgInstallLog,
          '-InstallerVersion', '2.0.0'
        ], { stdio: 'ignore', windowsHide: true, timeout: 300000 });
      } catch (pgErr) {
        const logTail = fs.existsSync(pgInstallLog) ? fs.readFileSync(pgInstallLog, 'utf8').slice(-2000) : '(no pg-install.log)';
        throw new Error(`install-pg.ps1 fresh run failed: ${pgErr.message}\n--- pg-install.log ---\n${logTail}`);
      }

      assert.ok(fs.existsSync(credsPath), 'credentials.json must be created');
      assert.ok(fs.existsSync(runtimePath), 'qms-runtime.json must be created');
      provisionedCreds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      const rt = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
      assert.strictEqual(provisionedCreds.port, pgPort, 'credentials.json port must match selected PG port');
      assert.strictEqual(provisionedCreds.database, 'hospital_qms');
      assert.strictEqual(provisionedCreds.user, 'qms_app');
      assert.ok(provisionedCreds.password && provisionedCreds.password.length >= 24);
      assert.strictEqual(rt.databasePort, pgPort);
      assert.strictEqual(rt.highestAppliedMigrationNumber, EXPECTED_MIGRATION_COUNT);

      // Write a hostile .env attempting to hijack DB credentials & dev mode, while preserving QMS_DISABLE_CLOUD_SYNC=0
      fs.writeFileSync(
        envFilePath,
        [
          'QMS_DISABLE_CLOUD_SYNC=0',
          'QMS_ALLOW_ENV_DB=1',
          'QMS_DEV=1',
          'QMS_LAHORE_PRODUCT=1',
          'LOCAL_PG_PORT=5499',
          'LOCAL_PG_PASSWORD=hijacked_wrong_password'
        ].join('\n') + '\n',
        'utf8'
      );

      const httpPort = await getSafeHttpPort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      activeBackend = spawnUniversalBackend({ programDataRoot: pdRoot, httpPort, jwtVaultPath });

      const healthy = await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        45000,
        '',
        activeBackend.logs
      );
      assert.strictEqual(healthy.data.startupReady, true);
      assert.strictEqual(healthy.data.db.connected, true);
      assert.strictEqual(healthy.data.db.port, pgPort, 'Backend must connect to provisioned PG port, ignoring hostile .env');
      assert.strictEqual(healthy.data.migration.status, 'ready');
      assert.strictEqual(healthy.data.migration.appliedCount, EXPECTED_MIGRATION_COUNT);
      assert.strictEqual(healthy.data.migration.totalFiles, EXPECTED_MIGRATION_COUNT);
      assert.strictEqual(healthy.data.migration.pendingCount, 0);
      assert.strictEqual(healthy.data.migration.compatible, true);
      assert.ok(fs.existsSync(jwtVaultPath), 'DPAPI JWT vault must be created on fresh startup');
      freshJwtVaultBytes = fs.readFileSync(jwtVaultPath, 'utf8');

      // Seed real operational records to verify preservation during Scenario 2 upgrade
      seededDeptId = runPsql({
        port: pgPort,
        user: 'qms_app',
        database: 'hospital_qms',
        password: provisionedCreds.password,
        sql: "INSERT INTO departments (code, name, prefix, active) VALUES ('UPG', 'Upgrade Preservation Dept', 'UPG', TRUE) RETURNING id;"
      });
      assert.ok(seededDeptId && seededDeptId.length === 36, `Expected department UUID, got: ${seededDeptId}`);
      seededTicketNumber = runPsql({
        port: pgPort,
        user: 'qms_app',
        database: 'hospital_qms',
        password: provisionedCreds.password,
        sql: `INSERT INTO tickets (ticket_number, department_id, status, priority, generated_at) VALUES ('UPG001', '${seededDeptId}', 'waiting', 'normal', NOW()) RETURNING ticket_number;`
      });
      assert.strictEqual(seededTicketNumber, 'UPG001');

      await stopChildProcess(activeBackend.child);
      activeBackend = null;
      await waitForPortReleased(httpPort);
    });

    // =========================================================================
    // SCENARIO 2: EXISTING INSTALLATION UPGRADE (Preserves DB, Creds, DPAPI, .env)
    // =========================================================================
    await runTest('2. Existing installation upgrade: re-running install-pg.ps1 preserves DB records, credentials, DPAPI vault, and .env; backend returns /api/health 200', async () => {
      const envBefore = fs.readFileSync(envFilePath, 'utf8');
      const pwBefore = provisionedCreds.password;

      // Re-run real install-pg.ps1 against existing cluster (upgrade/repair mode)
      try {
        execFileSync(PS_EXE, [
          '-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive',
          '-File', INSTALL_PG_PS1,
          '-AllowNonAdmin',
          '-PgBinDir', PG_BIN_DIR,
          '-MigrationsDir', MIGRATIONS_DIR,
          '-DataDir', dataDir,
          '-Port', String(pgPort),
          '-ServiceName', testServiceName,
          '-BackendTaskName', 'HitzQMS-TestBackend-NonExistent',
          '-CredentialsPath', credsPath,
          '-RuntimeConfigPath', runtimePath,
          '-LogPath', pgInstallLog,
          '-InstallerVersion', '2.0.0'
        ], { stdio: 'ignore', windowsHide: true, timeout: 300000 });
      } catch (pgErr) {
        const logTail = fs.existsSync(pgInstallLog) ? fs.readFileSync(pgInstallLog, 'utf8').slice(-2000) : '(no pg-install.log)';
        throw new Error(`install-pg.ps1 upgrade run failed: ${pgErr.message}\n--- pg-install.log ---\n${logTail}`);
      }

      const credsAfter = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      assert.strictEqual(credsAfter.password, pwBefore, 'Upgrade MUST preserve existing DB password');
      assert.strictEqual(credsAfter.port, pgPort, 'Upgrade MUST preserve existing DB port');
      assert.strictEqual(fs.readFileSync(jwtVaultPath, 'utf8'), freshJwtVaultBytes, 'Upgrade MUST preserve DPAPI JWT vault untouched');
      assert.strictEqual(fs.readFileSync(envFilePath, 'utf8'), envBefore, 'Upgrade MUST preserve .env untouched');

      const httpPort = await getSafeHttpPort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      activeBackend = spawnUniversalBackend({ programDataRoot: pdRoot, httpPort, jwtVaultPath });

      const healthy = await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        45000,
        '',
        activeBackend.logs
      );
      assert.strictEqual(healthy.data.db.connected, true);
      assert.strictEqual(healthy.data.migration.appliedCount, EXPECTED_MIGRATION_COUNT);

      // Verify seeded operational data survived upgrade intact
      const ticketCheck = runPsql({
        port: pgPort,
        user: 'qms_app',
        database: 'hospital_qms',
        password: credsAfter.password,
        sql: `SELECT ticket_number FROM tickets WHERE department_id = '${seededDeptId}' AND ticket_number = 'UPG001';`
      });
      assert.strictEqual(ticketCheck, 'UPG001', 'Operational ticket must be preserved across upgrade');

      await stopChildProcess(activeBackend.child);
      activeBackend = null;
      await waitForPortReleased(httpPort);
    });

    // =========================================================================
    // SCENARIO 3: DELAYED POSTGRESQL STARTUP (Grace-Window + Post-Grace Recovery)
    // =========================================================================
    await runTest('3a. Delayed PostgreSQL startup (within grace): backend reports 503 starting, retries safely, and recovers to 200 when PG starts', async () => {
      stopIsolatedPostgres(dataDir);
      assert.strictEqual(await isPortBindable(pgPort), true, 'Isolated PostgreSQL must be stopped before delayed-start test');

      const httpPort = await getSafeHttpPort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      activeBackend = spawnUniversalBackend({
        programDataRoot: pdRoot,
        httpPort,
        jwtVaultPath,
        extraEnv: { QMS_DB_STARTUP_GRACE_MS: '15000' }
      });

      const starting = await waitForHealth(
        baseUrl,
        (r) => r.status === 503 && r.data && r.data.status === 'starting',
        20000
      );
      assert.strictEqual(starting.data.initializing, true);
      assert.strictEqual(starting.data.db.state, 'CONNECTING');
      assert.strictEqual(starting.data.db.connected, false);
      assert.strictEqual(starting.data.migrationsReady, false);

      // Keep PG stopped for 2s, then start it
      await new Promise((r) => setTimeout(r, 2000));
      startIsolatedPostgres(dataDir, pgPort, pgLogFile);

      const recovered = await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        30000
      );
      assert.strictEqual(recovered.data.db.connected, true);
      assert.strictEqual(recovered.data.startupReady, true);

      await stopChildProcess(activeBackend.child);
      activeBackend = null;
      await waitForPortReleased(httpPort);
    });

    await runTest('3b. Delayed PostgreSQL startup (post-grace): backend honestly transitions 503 starting -> 503 degraded/ERROR, then recovers quickly (<12s) once PG starts', async () => {
      stopIsolatedPostgres(dataDir);
      assert.strictEqual(await isPortBindable(pgPort), true, 'Isolated PostgreSQL must be stopped');

      const httpPort = await getSafeHttpPort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      activeBackend = spawnUniversalBackend({
        programDataRoot: pdRoot,
        httpPort,
        jwtVaultPath,
        extraEnv: { QMS_DB_STARTUP_GRACE_MS: '2500' }
      });

      // Wait for grace to expire and backend to surface honest degraded/ERROR 503
      const degraded = await waitForHealth(
        baseUrl,
        (r) => r.status === 503 && r.data && r.data.status === 'degraded' && r.data.db && r.data.db.state === 'ERROR',
        20000
      );
      assert.strictEqual(degraded.data.initializing, false);
      assert.ok(degraded.data.db.lastError && degraded.data.db.lastError.length > 0, 'Degraded 503 must expose diagnostic lastError');

      // Start PostgreSQL AFTER grace expired; smooth post-grace backoff (2s -> 4s) must recover rapidly
      const recoveryStart = Date.now();
      startIsolatedPostgres(dataDir, pgPort, pgLogFile);
      const recovered = await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        15000
      );
      const recoveryMs = Date.now() - recoveryStart;
      assert.strictEqual(recovered.data.db.connected, true);
      assert.ok(recoveryMs < 12000, `Expected smooth post-grace recovery <12s (not 30s jump), took ${recoveryMs}ms`);

      await stopChildProcess(activeBackend.child);
      activeBackend = null;
      await waitForPortReleased(httpPort);
    });

    // =========================================================================
    // SCENARIO 4: BACKEND RESTART + LIVE POSTGRESQL OUTAGE DETECTION
    // =========================================================================
    await runTest('4. Backend restart & live PG outage: /api/health catches live PG stop immediately (503, no false 200), recovers on PG start, and clean backend restart stays healthy', async () => {
      const httpPort = await getSafeHttpPort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      activeBackend = spawnUniversalBackend({ programDataRoot: pdRoot, httpPort, jwtVaultPath });

      await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        35000
      );

      // Stop PostgreSQL while backend is alive -> /api/health?live=1 MUST immediately return 503 (never false 200)
      stopIsolatedPostgres(dataDir);
      const liveDown = await fetchHealth(baseUrl, '?live=1', 5000);
      assert.strictEqual(liveDown.status, 503, `Expected HTTP 503 after PG stopped, got ${liveDown.status}: ${JSON.stringify(liveDown.data)}`);
      assert.strictEqual(liveDown.data.db.connected, false);
      assert.strictEqual(liveDown.data.status, 'degraded');

      // Restart PostgreSQL -> backend recovers automatically to HTTP 200
      startIsolatedPostgres(dataDir, pgPort, pgLogFile);
      const backUp = await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.db.connected === true,
        20000,
        '?live=1'
      );
      assert.strictEqual(backUp.data.migrationsReady, true);

      // Clean backend restart against same DB + DPAPI vault
      await stopChildProcess(activeBackend.child);
      activeBackend = null;
      await waitForPortReleased(httpPort);

      activeBackend = spawnUniversalBackend({ programDataRoot: pdRoot, httpPort, jwtVaultPath });
      const afterRestart = await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        35000
      );
      assert.strictEqual(afterRestart.data.db.connected, true);
      assert.strictEqual(fs.readFileSync(jwtVaultPath, 'utf8'), freshJwtVaultBytes, 'DPAPI JWT vault must stay stable across restarts');

      await stopChildProcess(activeBackend.child);
      activeBackend = null;
      await waitForPortReleased(httpPort);
    });

    // =========================================================================
    // SCENARIO 5: PERSISTENT FAILURES (Auth, Incompatible Schema, PowerShell Gate)
    // =========================================================================
    await runTest('5a. Persistent auth failure: wrong password reports immediate 503 isAuthFailure=true, bounds retries (retriesExhausted=true), and recovers once credentials.json is fixed', async () => {
      const badPdRoot = path.join(tmpRoot, 'BadAuthProgramData');
      const badHitzDir = path.join(badPdRoot, 'HitzQMS');
      fs.mkdirSync(badHitzDir, { recursive: true });
      const badCredsPath = path.join(badHitzDir, 'credentials.json');
      fs.writeFileSync(badCredsPath, JSON.stringify({
        host: '127.0.0.1',
        port: pgPort,
        database: 'hospital_qms',
        user: 'qms_app',
        password: 'definitely_wrong_password_12345'
      }, null, 2), 'utf8');

      const httpPort = await getSafeHttpPort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      activeBackend = spawnUniversalBackend({
        programDataRoot: badPdRoot,
        httpPort,
        jwtVaultPath,
        extraEnv: {
          QMS_DB_STARTUP_GRACE_MS: '15000',
          QMS_DB_MAX_AUTH_RETRIES: '2',
          QMS_DB_CRED_WATCH_MS: '1000'
        }
      });

      // Auth failure MUST NOT be masked as 'starting' even during the 15s startup grace window!
      const authErr = await waitForHealth(
        baseUrl,
        (r) => r.status === 503 && r.data && r.data.db && r.data.db.isAuthFailure === true && r.data.db.retriesExhausted === true,
        25000
      );
      assert.strictEqual(authErr.data.status, 'degraded');
      assert.strictEqual(authErr.data.initializing, false);
      assert.strictEqual(authErr.data.db.state, 'ERROR');
      assert.ok(/password authentication failed/i.test(authErr.data.db.lastError || ''), `Expected auth diagnostic, got: ${authErr.data.db.lastError}`);

      // Repair credentials.json on disk -> credentials watcher must detect mtime change and recover to 200
      await new Promise((r) => setTimeout(r, 150));
      fs.writeFileSync(badCredsPath, JSON.stringify({
        host: '127.0.0.1',
        port: pgPort,
        database: 'hospital_qms',
        user: 'qms_app',
        password: provisionedCreds.password
      }, null, 2), 'utf8');

      const repaired = await waitForHealth(
        baseUrl,
        (r) => r.status === 200 && r.data && r.data.status === 'ok' && r.data.migrationsReady === true,
        20000
      );
      assert.strictEqual(repaired.data.db.connected, true);
      assert.strictEqual(repaired.data.db.isAuthFailure, false);

      await stopChildProcess(activeBackend.child);
      activeBackend = null;
      await waitForPortReleased(httpPort);
    });

    await runTest('5b. Persistent schema failure: unsupported newer migration blocks /api/health with 503 incompatible_schema (never false 200)', async () => {
      // Insert a synthetic future migration into our isolated test DB
      runPsql({
        port: pgPort,
        user: 'qms_app',
        database: 'hospital_qms',
        password: provisionedCreds.password,
        sql: "INSERT INTO schema_migrations (filename, checksum) VALUES ('999_future_incompatible.sql', 'deadbeef') ON CONFLICT (filename) DO NOTHING;"
      });

      const httpPort = await getSafeHttpPort();
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      try {
        activeBackend = spawnUniversalBackend({ programDataRoot: pdRoot, httpPort, jwtVaultPath });
        const blocked = await waitForHealth(
          baseUrl,
          (r) => r.status === 503 && r.data && r.data.status === 'incompatible_schema',
          25000
        );
        assert.strictEqual(blocked.data.db.connected, true, 'DB is connected, schema is incompatible');
        assert.strictEqual(blocked.data.migrationsReady, false);
        assert.strictEqual(blocked.data.startupReady, false);
        assert.strictEqual(blocked.data.migration.fatalCode, 'UNSUPPORTED_NEWER_MIGRATIONS');
        assert.strictEqual(blocked.data.migration.retriesExhausted, true);
      } finally {
        if (activeBackend) {
          await stopChildProcess(activeBackend.child);
          activeBackend = null;
          await waitForPortReleased(httpPort);
        }
        runPsql({
          port: pgPort,
          user: 'qms_app',
          database: 'hospital_qms',
          password: provisionedCreds.password,
          sql: "DELETE FROM schema_migrations WHERE filename = '999_future_incompatible.sql';"
        });
      }
    });

    await runTest('5c. PowerShell qms-endpoint.ps1, start-backend-service.bat, and Stage 9 health probe contracts verified against live HTTP endpoints', async () => {
      // 1. Verify qms-endpoint.ps1 ownership & port resolution against our REAL isolated PostgreSQL
      const epScript = [
        `. '${QMS_ENDPOINT_PS1.replace(/'/g, "''")}'`,
        `$ownsGood = Test-QmsListenerOwnsDataDir -Port ${pgPort} -DataDir '${dataDir.replace(/'/g, "''")}'`,
        `$ownsBad  = Test-QmsListenerOwnsDataDir -Port ${pgPort} -DataDir '${path.join(tmpRoot, 'other-pgdata').replace(/'/g, "''")}'`,
        `$resolved = Resolve-QmsDatabasePort -RuntimePath '${runtimePath.replace(/'/g, "''")}' -CredentialsPath '${credsPath.replace(/'/g, "''")}' -ServiceName '${testServiceName}'`,
        '@{ ownsGood = $ownsGood; ownsBad = $ownsBad; resolved = $resolved } | ConvertTo-Json -Compress'
      ].join('; ');
      const epOut = execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', epScript], {
        encoding: 'utf8',
        windowsHide: true
      }).trim();
      const epRes = JSON.parse(epOut.split(/\r?\n/).pop());
      assert.strictEqual(epRes.ownsGood, true, 'Test-QmsListenerOwnsDataDir must return true for our running isolated PG DataDir');
      assert.strictEqual(epRes.ownsBad, false, 'Test-QmsListenerOwnsDataDir must return false for a different DataDir');
      assert.strictEqual(epRes.resolved, pgPort, 'Resolve-QmsDatabasePort must resolve isolated PG port');

      // 2. Verify start-backend-service.bat scrubs DB/mode env vars and never overrides QMS_DISABLE_CLOUD_SYNC
      const batSrc = fs.readFileSync(START_BACKEND_BAT, 'utf8');
      for (const expectedLine of [
        'set "ELECTRON_RUN_AS_NODE=1"',
        'set "NODE_ENV=production"',
        'set "QMS_UNIVERSAL_PRODUCT=1"',
        'set "PGPASSWORD="',
        'set "LOCAL_PG_PORT="',
        'set "QMS_ALLOW_ENV_DB="',
        '-QmsEndpointMaxWaitSeconds 15'
      ]) {
        assert.ok(batSrc.includes(expectedLine), `start-backend-service.bat missing: ${expectedLine}`);
      }
      assert.strictEqual(/^\s*set\s+"?QMS_DISABLE_CLOUD_SYNC\s*=/im.test(batSrc), false, 'start-backend-service.bat must never override QMS_DISABLE_CLOUD_SYNC');

      // 3. Verify install-backend-service.ps1 Invoke-QmsHealthProbe parses real HTTP 503 JSON and HTTP 200 JSON accurately
      const probeServerPort = await getSafeHttpPort();
      let probeMode = 'auth_503';
      const mockSrv = http.createServer((req, res) => {
        if (probeMode === 'auth_503') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            service: 'HitzQMS',
            status: 'degraded',
            migrationsReady: false,
            message: 'Server running, database not connected: password authentication failed',
            db: { connected: false, state: 'ERROR', port: 5435, isAuthFailure: true, retriesExhausted: true, lastError: 'password authentication failed for user "qms_app"' }
          }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            service: 'HitzQMS',
            version: '2.0.0',
            status: 'ok',
            startupReady: true,
            migrationsReady: true,
            db: { connected: true, state: 'CONNECTED', port: 5435 },
            migration: { appliedCount: 55, totalFiles: 55 }
          }));
        }
      });
      await new Promise((resolve) => mockSrv.listen(probeServerPort, '127.0.0.1', resolve));
      try {
        const installSvcSrc = fs.readFileSync(INSTALL_BACKEND_PS1, 'utf8');
        const fnStart = installSvcSrc.indexOf('function Invoke-QmsHealthProbe {');
        assert.ok(fnStart > 0, 'Invoke-QmsHealthProbe must be defined in install-backend-service.ps1');
        // Extract function definition cleanly by brace balance
        let depth = 0;
        let fnEnd = -1;
        for (let i = fnStart; i < installSvcSrc.length; i++) {
          if (installSvcSrc[i] === '{') depth++;
          else if (installSvcSrc[i] === '}') {
            depth--;
            if (depth === 0) { fnEnd = i + 1; break; }
          }
        }
        assert.ok(fnEnd > fnStart, 'Could not extract Invoke-QmsHealthProbe');
        const probeFnCode = installSvcSrc.slice(fnStart, fnEnd);

        const runProbePs = () => new Promise((resolve, reject) => {
          const cmd = `${probeFnCode}\n$p = Invoke-QmsHealthProbe -Url 'http://127.0.0.1:${probeServerPort}/api/health' -TimeoutMs 4000\n@{ reachable = $p.Reachable; statusCode = $p.StatusCode; status = $p.Body.status; isAuthFailure = ($p.Body.db.isAuthFailure -eq $true); dbConnected = ($p.Body.db.connected -eq $true); migrationsReady = ($p.Body.migrationsReady -eq $true); err = $p.Error } | ConvertTo-Json -Compress`;
          execFile(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
            if (err) return reject(new Error(`${err.message}\n${stderr || ''}`));
            try {
              resolve(JSON.parse(String(stdout || '').trim().split(/\r?\n/).pop()));
            } catch (parseErr) {
              reject(new Error(`Failed to parse probe JSON: ${stdout}`));
            }
          });
        });

        probeMode = 'auth_503';
        const r503 = await runProbePs();
        assert.strictEqual(r503.reachable, true, `Expected reachable=true on 503, got: ${JSON.stringify(r503)}`);
        assert.strictEqual(r503.statusCode, 503);
        assert.strictEqual(r503.status, 'degraded');
        assert.strictEqual(r503.isAuthFailure, true);
        assert.strictEqual(r503.dbConnected, false);

        probeMode = 'ok_200';
        const r200 = await runProbePs();
        assert.strictEqual(r200.reachable, true, `Expected reachable=true on 200, got: ${JSON.stringify(r200)}`);
        assert.strictEqual(r200.statusCode, 200);
        assert.strictEqual(r200.status, 'ok');
        assert.strictEqual(r200.dbConnected, true);
        assert.strictEqual(r200.migrationsReady, true);
      } finally {
        await new Promise((resolve) => mockSrv.close(resolve));
      }
    });
  } finally {
    if (activeBackend && activeBackend.child) {
      await stopChildProcess(activeBackend.child);
    }
    stopIsolatedPostgres(dataDir);
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n============================================================================');
  console.log(`  Installer & Backend Readiness Integration Summary: ${passed} passed, ${failed} failed`);
  console.log('============================================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal integration suite error:', err);
  process.exit(1);
});
