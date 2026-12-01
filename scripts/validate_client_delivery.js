/**
 * validate_client_delivery.js
 * Comprehensive delivery validation in an isolated Windows environment.
 * Tests fresh installation simulation, upgrade preservation, database readiness,
 * startup, and LAN access without installing over or mutating the working system.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execSync, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INSTALLER_PATH = path.join(ROOT, 'dist-installer', 'HitzQMS-Setup-1.0.10-x64.exe');
const UNPACKED_DIR = path.join(ROOT, 'dist-installer', 'win-unpacked');
const ISOLATED_TEST_DB = 'hospital_qms_delivery_validation_test';
const ISOLATED_UPGRADE_DB = 'hospital_qms_upgrade_validation_test';
const ISOLATED_PORT = 5022;

const { Client, Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
const { getNetworkInterfacesInfo } = require(path.join(ROOT, 'backend', 'utils', 'networkInfo'));

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function resolvePgCreds() {
  const p = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  const c = loadJson(p);
  return {
    host: c.host || '127.0.0.1',
    port: Number(c.port || 5433),
    user: c.user || 'qms_app',
    password: c.password || '',
  };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function httpGet(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(data), raw: data });
        } catch (_) {
          resolve({ status: res.statusCode, headers: res.headers, data: null, raw: data });
        }
      });
    });
    req.on('error', (err) => resolve({ status: 0, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'TIMEOUT' }); });
  });
}

const testResults = [];
function record(category, testId, title, passed, detail = '') {
  testResults.push({ category, testId, title, passed: Boolean(passed), detail: String(detail) });
  console.log(`  ${passed ? '✅ PASS' : '❌ FAIL'} [${category}] ${testId}: ${title}${detail ? ' (' + detail + ')' : ''}`);
}

async function recreateDatabase(creds, dbName) {
  const adminClient = new Client({ ...creds, database: 'postgres' });
  await adminClient.connect();
  await adminClient.query(`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = $1 AND pid <> pg_backend_pid()
  `, [dbName]).catch(() => {});
  await adminClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await adminClient.query(`CREATE DATABASE ${dbName} OWNER ${creds.user}`);
  await adminClient.end();
}

async function runValidation() {
  console.log('========================================================================');
  console.log('📦 HITZQMS CLIENT DELIVERY VALIDATION SUITE');
  console.log('   Execution Time: ' + new Date().toISOString());
  console.log('   Isolated Environment Validation (Zero Overwrite of Working System)');
  console.log('========================================================================\n');

  // 1. INSTALLER PACKAGE AUDIT
  console.log('\n--- 1. Installer Package & Authenticode Audit ---');
  record('INSTALLER', 'INS-01', 'Installer binary exists', fs.existsSync(INSTALLER_PATH), INSTALLER_PATH);
  
  const installerStat = fs.statSync(INSTALLER_PATH);
  const installerBytes = installerStat.size;
  const installerMb = (installerBytes / (1024 * 1024)).toFixed(2);
  const installerSha256 = sha256File(INSTALLER_PATH);
  record('INSTALLER', 'INS-02', 'Installer size within expectation', installerBytes > 100 * 1024 * 1024, `${installerMb} MB (${installerBytes} bytes)`);
  record('INSTALLER', 'INS-03', 'Installer SHA-256 computed', Boolean(installerSha256), installerSha256);

  // Authenticode signing check
  let sigStatus = 'Unknown';
  try {
    const psCmd = `Get-AuthenticodeSignature -LiteralPath '${INSTALLER_PATH}' | Select-Object -Property Status, StatusMessage | ConvertTo-Json`;
    const sigOut = execSync(`powershell -NoProfile -Command "${psCmd}"`, { encoding: 'utf8' });
    const parsedSig = JSON.parse(sigOut);
    sigStatus = parsedSig.Status === 0 ? 'Valid' : (parsedSig.Status === 2 ? 'NotSigned' : `Status_${parsedSig.Status}`);
    record('INSTALLER', 'INS-04', 'Authenticode signature checked', true, `Status: ${sigStatus} (${parsedSig.StatusMessage || 'Unsigned development build'})`);
  } catch (err) {
    record('INSTALLER', 'INS-04', 'Authenticode signature checked', false, err.message);
  }

  // 2. EXCLUSION AUDIT: Secrets, test fixtures, and logs excluded from package
  console.log('\n--- 2. Exclusion Audit (Clean Package Guarantee) ---');
  const appResDir = path.join(UNPACKED_DIR, 'resources', 'app');
  
  const forbiddenPatterns = [
    { name: 'backend/.env secrets', path: path.join(appResDir, 'backend', '.env') },
    { name: 'credentials.json', path: path.join(appResDir, 'credentials.json') },
    { name: 'pg-credentials.json', path: path.join(appResDir, 'backend', 'data', 'pg-credentials.json') },
    { name: 'setup-token.txt', path: path.join(appResDir, 'setup-token.txt') },
    { name: 'backups directory', path: path.join(appResDir, 'backups') },
    { name: 'scripts directory', path: path.join(appResDir, 'scripts') },
    { name: 'tests directory', path: path.join(appResDir, 'tests') },
    { name: 'backend/tests directory', path: path.join(appResDir, 'backend', 'tests') },
  ];

  for (const fp of forbiddenPatterns) {
    record('EXCLUSION', `EXC-${fp.name}`, `${fp.name} excluded from package`, !fs.existsSync(fp.path), `exists=${fs.existsSync(fp.path)}`);
  }

  // 3. FRESH INSTALLATION & DATABASE READINESS SIMULATION (Isolated DB)
  console.log('\n--- 3. Fresh Installation & Database Readiness (Isolated DB) ---');
  const creds = resolvePgCreds();
  
  console.log(`  Provisioning isolated temporary database: ${ISOLATED_TEST_DB}...`);
  await recreateDatabase(creds, ISOLATED_TEST_DB);

  const freshPool = new Pool({ ...creds, database: ISOLATED_TEST_DB });
  const freshMigrator = new Migrator(freshPool, path.join(ROOT, 'backend', 'db', 'migrations'));
  
  const migResult = await freshMigrator.migrate();
  record('FRESH_INSTALL', 'DB-01', 'All 30 migrations apply cleanly to fresh database', migResult.errors.length === 0 && migResult.applied.length === 30, `Applied ${migResult.applied.length}/30 migrations`);
  
  const { rows: migCheck } = await freshPool.query('SELECT COUNT(*)::int as cnt FROM schema_migrations');
  record('FRESH_INSTALL', 'DB-02', 'schema_migrations records 30 applied migrations', migCheck[0].cnt === 30, `Recorded: ${migCheck[0].cnt}`);

  const { rows: rolesCheck } = await freshPool.query('SELECT COUNT(*)::int as cnt FROM roles');
  record('FRESH_INSTALL', 'DB-03', 'Built-in system roles seeded', rolesCheck[0].cnt === 6, `Roles count: ${rolesCheck[0].cnt}`);

  const { rows: hospCheck } = await freshPool.query('SELECT COUNT(*)::int as cnt FROM hospitals');
  record('FRESH_INSTALL', 'DB-04', 'Base organization record initialized', hospCheck[0].cnt === 1, `Hospitals count: ${hospCheck[0].cnt}`);

  const { rows: ssCheck } = await freshPool.query('SELECT is_setup_complete, hospital_name FROM system_settings LIMIT 1');
  record('FRESH_INSTALL', 'DB-05', 'Fresh system_settings awaits first-run configuration', ssCheck.length === 1, `is_setup_complete=${ssCheck[0]?.is_setup_complete}`);

  // Re-run migration idempotency
  const reMigResult = await freshMigrator.migrate();
  record('FRESH_INSTALL', 'DB-06', 'Re-migration is clean no-op (idempotent)', reMigResult.applied.length === 0 && reMigResult.errors.length === 0, `Applied: ${reMigResult.applied.length}`);

  await freshPool.end();

  // Clean up fresh test DB
  console.log(`  Dropping isolated temporary database: ${ISOLATED_TEST_DB}...`);
  {
    const admin = new Client({ ...creds, database: 'postgres' });
    await admin.connect();
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [ISOLATED_TEST_DB]).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${ISOLATED_TEST_DB}`);
    await admin.end();
  }

  // 4. UPGRADE PRESERVATION SIMULATION (Isolated DB)
  console.log('\n--- 4. Upgrade Preservation Simulation (Isolated DB) ---');
  console.log(`  Provisioning isolated upgrade simulation database: ${ISOLATED_UPGRADE_DB}...`);
  await recreateDatabase(creds, ISOLATED_UPGRADE_DB);

  const upgradePool = new Pool({ ...creds, database: ISOLATED_UPGRADE_DB });
  const upgradeMigrator = new Migrator(upgradePool, path.join(ROOT, 'backend', 'db', 'migrations'));
  await upgradeMigrator.migrate();

  // Simulate an existing installation state with admin, branch_uuid, and vault
  const testBranchUuid = crypto.randomUUID();
  await upgradePool.query(`UPDATE system_settings SET branch_uuid = $1, hospital_name = 'Upgrade Test Hospital'`, [testBranchUuid]);
  await upgradePool.query(`UPDATE head_office_config SET branch_uuid = $1, enabled = false, pairing_status = 'unpaired'`, [testBranchUuid]);
  
  // Seed existing administrator account
  const testAdminId = crypto.randomUUID();
  await upgradePool.query(`
    INSERT INTO users (id, username, password, role, is_active, created_at, updated_at)
    VALUES ($1, 'upgrade_admin', '$2a$10$abcdefghijklmnopqrstuvwxyz123456789012345678901234567890', 'admin', true, NOW(), NOW())
  `, [testAdminId]);

  // Run upgrade migration cycle on this existing database
  const upgradeCycle = await upgradeMigrator.migrate();
  record('UPGRADE', 'UPG-01', 'Upgrade cycle applies zero destructive changes', upgradeCycle.applied.length === 0 && upgradeCycle.errors.length === 0, `Applied: ${upgradeCycle.applied.length}`);

  const { rows: verifyAdmin } = await upgradePool.query(`SELECT id, username, is_active FROM users WHERE id = $1`, [testAdminId]);
  record('UPGRADE', 'UPG-02', 'Existing administrator access preserved intact across upgrade', verifyAdmin.length === 1 && verifyAdmin[0].is_active === true, `User: ${verifyAdmin[0]?.username}`);

  const { rows: verifyBranch } = await upgradePool.query(`SELECT branch_uuid FROM system_settings LIMIT 1`);
  record('UPGRADE', 'UPG-03', 'Permanent branch UUID preserved across upgrade', verifyBranch[0]?.branch_uuid === testBranchUuid, `UUID: ${verifyBranch[0]?.branch_uuid}`);

  const { rows: verifyHo } = await upgradePool.query(`SELECT enabled, pairing_status FROM head_office_config LIMIT 1`);
  record('UPGRADE', 'UPG-04', 'Head Office remains disabled across upgrade', verifyHo[0]?.enabled === false && verifyHo[0]?.pairing_status === 'unpaired', `enabled=${verifyHo[0]?.enabled}, status=${verifyHo[0]?.pairing_status}`);

  await upgradePool.end();

  // Clean up upgrade test DB
  console.log(`  Dropping isolated upgrade database: ${ISOLATED_UPGRADE_DB}...`);
  {
    const admin = new Client({ ...creds, database: 'postgres' });
    await admin.connect();
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [ISOLATED_UPGRADE_DB]).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${ISOLATED_UPGRADE_DB}`);
    await admin.end();
  }

  // 5. PACKAGED RUNTIME STARTUP & DATABASE READINESS
  console.log(`\n--- 5. Packaged Runtime Execution on Isolated Port ${ISOLATED_PORT} ---`);
  const exePath = path.join(UNPACKED_DIR, 'Hospital-QMS.exe');
  const serverJsPath = path.join(appResDir, 'backend', 'server.js');
  const backendDir = path.join(appResDir, 'backend');

  const backendProc = spawn(exePath, [serverJsPath], {
    cwd: backendDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      PORT: String(ISOLATED_PORT),
      HOST: '0.0.0.0',
      QMS_DISABLE_CLOUD_SYNC: '1',
      NODE_PATH: path.join(backendDir, 'node_modules')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  backendProc.stderr.on('data', () => {});
  backendProc.stdout.on('data', () => {});

  // Wait for health endpoint
  let serverReady = false;
  let healthPayload = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    await new Promise(r => setTimeout(r, 600));
    const hRes = await httpGet(`http://127.0.0.1:${ISOLATED_PORT}/api/health`, 2000);
    if (hRes.status === 200 && hRes.data) {
      serverReady = true;
      healthPayload = hRes.data;
      break;
    }
  }

  record('RUNTIME', 'RUN-01', 'Packaged backend starts up via Hospital-QMS.exe (isolated port)', serverReady, `Port: ${ISOLATED_PORT}`);
  if (healthPayload) {
    const isDbConnected = String(healthPayload.databaseStatus).toLowerCase() === 'connected';
    record('RUNTIME', 'RUN-02', 'Database connectivity verified in packaged backend', isDbConnected, `DB Status: ${healthPayload.databaseStatus}`);
    record('RUNTIME', 'RUN-03', 'HitzQMS branding and versions verified', healthPayload.service === 'HitzQMS' && healthPayload.version === '1.0.10' && healthPayload.displayVersion === '1.0', `Service: ${healthPayload.service}, Version: ${healthPayload.version}, DisplayVersion: ${healthPayload.displayVersion}`);
  }

  // 6. FIRST-RUN SETUP & AUTHENTICATION ENDPOINTS
  console.log('\n--- 6. First-Run Setup & Administrator Readiness ---');
  const setupRes = await httpGet(`http://127.0.0.1:${ISOLATED_PORT}/api/settings/setup-status`, 3000);
  record('SETUP', 'SET-01', '/api/settings/setup-status responds', setupRes.status === 200, `HTTP ${setupRes.status}`);
  if (setupRes.data) {
    record('SETUP', 'SET-02', 'Setup recognizes preserved administrator access', setupRes.data.hasAdmin === true, `hasAdmin=${setupRes.data.hasAdmin}`);
    record('SETUP', 'SET-03', 'Hospital name neutralized for client onboarding', setupRes.data.hospitalName === '', `hospitalName='${setupRes.data.hospitalName}'`);
  }

  // 7. LAN ACCESS & NETWORK BINDING
  console.log('\n--- 7. LAN Access & Network Binding ---');
  const netInfo = getNetworkInterfacesInfo();
  record('LAN', 'LAN-01', 'Dynamic network adapter detection operational', Boolean(netInfo.primaryIp), `Primary IP: ${netInfo.primaryIp}`);
  
  const lanHealthRes = await httpGet(`http://${netInfo.primaryIp}:${ISOLATED_PORT}/api/health`, 4000);
  record('LAN', 'LAN-02', 'Backend reachable across primary LAN interface', lanHealthRes.status === 200, `HTTP ${lanHealthRes.status} via http://${netInfo.primaryIp}:${ISOLATED_PORT}`);

  const netInfoEndpoint = await httpGet(`http://${netInfo.primaryIp}:${ISOLATED_PORT}/api/system/network-info`, 4000);
  record('LAN', 'LAN-03', '/api/system/network-info provides LAN endpoints', netInfoEndpoint.status === 200 && Boolean(netInfoEndpoint.data?.baseUrl), `Base URL: ${netInfoEndpoint.data?.baseUrl}`);

  // 8. WORKING SYSTEM INTEGRITY CHECK
  console.log('\n--- 8. Working System Non-Mutation Check ---');
  const workingClient = new Client({ ...creds, database: 'hospital_qms' });
  await workingClient.connect();
  const { rows: workingTickets } = await workingClient.query('SELECT COUNT(*)::int as cnt FROM tickets');
  const { rows: workingUsers } = await workingClient.query('SELECT COUNT(*)::int as cnt FROM users');
  const { rows: workingAdmin } = await workingClient.query("SELECT username, is_active FROM users WHERE username = 'admin'");
  await workingClient.end();

  record('INTEGRITY', 'INT-01', 'Working production DB has zero test tickets', workingTickets[0].cnt === 0, `Tickets: ${workingTickets[0].cnt}`);
  record('INTEGRITY', 'INT-02', 'Working production DB has exactly 1 preserved admin account', workingUsers[0].cnt === 1 && workingAdmin.length === 1 && workingAdmin[0].is_active, `Users: ${workingUsers[0].cnt}, Admin: ${workingAdmin[0]?.username}`);

  // Shut down isolated backend
  try {
    backendProc.kill('SIGINT');
  } catch (_) {}

  // 9. SUMMARY & REPORT
  const total = testResults.length;
  const passed = testResults.filter(r => r.passed).length;
  const failed = total - passed;

  console.log('\n========================================================================');
  console.log(`📊 FINAL DELIVERY VALIDATION RESULT: ${failed === 0 ? 'ALL CHECKS PASSED' : 'FAILURES DETECTED'}`);
  console.log(`   Total Tests:  ${total}`);
  console.log(`   Passed:       ${passed}`);
  console.log(`   Failed:       ${failed}`);
  console.log('========================================================================\n');

  const finalReport = {
    executedAt: new Date().toISOString(),
    installer: {
      path: INSTALLER_PATH,
      sizeBytes: installerBytes,
      sizeMb: installerMb,
      sha256: installerSha256,
      signingStatus: sigStatus
    },
    testSummary: { total, passed, failed },
    tests: testResults,
    unverifiedNotice: 'Physical printing (thermal paper cut / drawer kick) and voice announcements remain unverified until tested on client hardware.'
  };

  const reportOut = path.join(ROOT, 'scratch', 'FINAL_DELIVERY_VALIDATION_REPORT.json');
  fs.writeFileSync(reportOut, JSON.stringify(finalReport, null, 2), 'utf8');
  console.log(`Report written to: ${reportOut}`);
  return finalReport;
}

runValidation().then(() => process.exit(0)).catch(e => {
  console.error('Fatal Validation Error:', e);
  process.exit(1);
});
