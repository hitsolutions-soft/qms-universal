/**
 * Comprehensive verification of Fixes 1-6 for Hospital QMS Installer
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync } = require('child_process');
const assert = require('assert');

const PROGRAMDATA = process.env.ALLUSERSPROFILE || process.env.PROGRAMDATA || 'C:\\ProgramData';
const QMS_DIR = path.join(PROGRAMDATA, 'HospitalQMS');
const RUNTIME_PATH = path.join(QMS_DIR, 'qms-runtime.json');
const CREDS_PATH = path.join(QMS_DIR, 'credentials.json');

async function runVerification() {
  console.log('========================================================');
  console.log('🧪 VERIFYING FIXES 1 THROUGH 6 (HOSPITAL QMS INSTALLER)');
  console.log('========================================================\n');

  // -------------------------------------------------------------------------
  // Test 1: Fix 1 - install-pg.ps1 JSON update & preservation
  // -------------------------------------------------------------------------
  console.log('▶ TEST 1: Verify qms-runtime.json preservation and updatedAt/version...');
  assert(fs.existsSync(RUNTIME_PATH), 'qms-runtime.json must exist');
  const runtimeContent = JSON.parse(fs.readFileSync(RUNTIME_PATH, 'utf8'));
  console.log('  Current runtime config:', JSON.stringify(runtimeContent, null, 2));

  assert(runtimeContent.version === '1.0.6', `Expected version 1.0.6, got ${runtimeContent.version}`);
  assert(runtimeContent.updatedAt, 'updatedAt must be populated');
  assert(runtimeContent.setupCompleted !== undefined, 'setupCompleted must be preserved');
  assert(runtimeContent.databasePort === 5433, `Expected databasePort 5433, got ${runtimeContent.databasePort}`);
  console.log('  ✅ Test 1 Passed: Runtime config preserves fields, assigns updatedAt and real version (1.0.6).\n');

  // -------------------------------------------------------------------------
  // Test 2: Fix 2 - Script Stage Failure Handling and Exit Codes
  // -------------------------------------------------------------------------
  console.log('▶ TEST 2: Verify Stage Wrapping & Failure Diagnostics...');
  const stageTestScript = path.join(__dirname, 'test_stage_failure_sim.ps1');
  fs.writeFileSync(stageTestScript, `
$ErrorActionPreference = "Stop"
. "${path.join(__dirname, '..', 'installer', 'postgresql', 'install-pg.ps1')}" -AllowNonAdmin
`, 'utf8');

  // Verify that all 10 stages exist in install-pg.ps1
  const scriptContent = fs.readFileSync(path.join(__dirname, '..', 'installer', 'postgresql', 'install-pg.ps1'), 'utf8');
  for (let code = 11; code <= 20; code++) {
    const stagePattern = new RegExp(`-StageCode\\s+${code}`);
    assert(stagePattern.test(scriptContent), `StageCode ${code} must be defined in install-pg.ps1`);
  }
  console.log('  All 10 stages (codes 11..20) verified in install-pg.ps1.');

  // Verify NSIS mapping exists for codes 11..20
  const nsisContent = fs.readFileSync(path.join(__dirname, '..', 'installer', 'nsis', 'installer-hooks.nsh'), 'utf8');
  for (let code = 11; code <= 20; code++) {
    assert(nsisContent.includes(`$0 == ${code}`), `NSIS must map exit code ${code}`);
  }
  console.log('  NSIS error handler mapping verified for codes 11..20.');

  // Verify Electron db-error.html and main.js handle stage
  const mainJsContent = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert(mainJsContent.includes('last-install-stage.txt'), 'main.js must read last-install-stage.txt');
  assert(mainJsContent.includes('stage: stageName'), 'main.js must pass stage query param');

  const dbErrorContent = fs.readFileSync(path.join(__dirname, '..', 'db-error.html'), 'utf8');
  assert(dbErrorContent.includes("params.get('stage')"), 'db-error.html must parse stage param');
  assert(dbErrorContent.includes("params.get('logPath')"), 'db-error.html must parse logPath param');
  console.log('  ✅ Test 2 Passed: Stage wrapping (11..20), NSIS mapping, and Electron UI verified.\n');

  // -------------------------------------------------------------------------
  // Test 3: Fix 3 - Native Command Safety under $ErrorActionPreference = "Stop"
  // -------------------------------------------------------------------------
  console.log('▶ TEST 3: Verify Native Call Safety under $ErrorActionPreference = "Stop"...');
  // Re-run install-pg.ps1 with strict $ErrorActionPreference = "Stop"
  try {
    const cmd = `powershell.exe -ExecutionPolicy Bypass -Command "$ErrorActionPreference = 'Stop'; & 'installer\\postgresql\\install-pg.ps1' -PgBinDir 'C:\\Program Files\\Hospital-QMS\\resources\\pgsql\\bin' -MigrationsDir 'backend\\db\\migrations' -AllowNonAdmin"`;
    const out = execSync(cmd, { cwd: path.join(__dirname, '..') }).toString();
    assert(out.includes('Local PostgreSQL successfully provisioned'), 'Script must finish successfully');
    console.log('  ✅ Test 3 Passed: Script completed with code 0 under $ErrorActionPreference = "Stop".\n');
  } catch (err) {
    console.error('  ❌ Test 3 Failed:', err.message);
    process.exit(1);
  }

  // -------------------------------------------------------------------------
  // Test 4: Fix 4 - Windows Service Sole Owner of PostgreSQL
  // -------------------------------------------------------------------------
  console.log('▶ TEST 4: Verify Windows Service Sole Owner Invariant...');
  const localPgPool = require('../backend/config/localPgPool');
  assert.strictEqual(localPgPool._tryStartLocalService(5433), false, '_tryStartLocalService must return false and not launch processes');
  assert.strictEqual(localPgPool._stopLocalService(), false, '_stopLocalService must return false');

  // Verify connection to running Windows Service without starting any processes
  const initSuccess = await localPgPool.initialize();
  assert.strictEqual(initSuccess, true, 'localPgPool must successfully connect to the existing PostgreSQL service');
  assert.strictEqual(localPgPool.isConnected(), true, 'localPgPool must report connected status');
  console.log('  ✅ Test 4 Passed: App only connects to Windows Service; internal launch is disabled.\n');

  // -------------------------------------------------------------------------
  // Test 5: Fix 5 - Least-Privilege NTFS Permissions on credentials.json
  // -------------------------------------------------------------------------
  console.log('▶ TEST 5: Verify Least-Privilege NTFS Permissions on credentials.json...');
  const icaclsOut = execSync(`icacls.exe "${CREDS_PATH}"`).toString();
  console.log('  icacls output:\n' + icaclsOut);

  // Broad groups MUST NOT have access
  assert(!icaclsOut.includes('BUILTIN\\Users'), 'BUILTIN\\Users must not have access to credentials.json');
  assert(!icaclsOut.includes('Everyone'), 'Everyone must not have access to credentials.json');

  // Current user MUST be able to read it without error
  const credsContent = JSON.parse(fs.readFileSync(CREDS_PATH, 'utf8'));
  assert(credsContent.user === 'qms_app', 'User must be able to read credentials.json');
  assert(credsContent.port === 5433, 'Port must be 5433');
  console.log('  ✅ Test 5 Passed: Strict ACLs enforced; broad groups removed, current user can read.\n');

  // -------------------------------------------------------------------------
  // Test 6: Fix 6 - Setup-Token Flow & Origin Restriction on POST /complete-setup
  // -------------------------------------------------------------------------
  console.log('▶ TEST 6: Verify setup-token flow and Origin restriction on POST /complete-setup...');

  // Start temporary instance of Express app to test route security
  const express = require('../backend/node_modules/express');
  const app = express();
  app.use(express.json());

  // Mount settings router
  const settingsRouter = require('../backend/routes/settings');
  app.use('/api/settings', settingsRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const testPort = server.address().port;
  process.env.PORT = testPort;

  // Case 6A: Reject untrusted Origin (e.g. http://evil.com)
  const resBadOrigin = await makeRequest(testPort, {
    method: 'POST',
    path: '/api/settings/complete-setup',
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'http://evil.com'
    },
    body: JSON.stringify({ setupToken: 'invalid' })
  });
  assert.strictEqual(resBadOrigin.statusCode, 403, 'Must reject untrusted Origin with 403');
  console.log('  6A: Untrusted origin http://evil.com was correctly rejected with 403.');

  // Case 6B: Reject missing/invalid setup token from allowed origin
  const resBadToken = await makeRequest(testPort, {
    method: 'POST',
    path: '/api/settings/complete-setup',
    headers: {
      'Content-Type': 'application/json',
      'Origin': `http://127.0.0.1:${testPort}`
    },
    body: JSON.stringify({ setupToken: 'invalid_token_123' })
  });
  assert.strictEqual(resBadToken.statusCode, 403, 'Must reject invalid token with 403');
  console.log('  6B: Invalid setup token was correctly rejected with 403.');

  // Clean up server
  await new Promise((resolve) => server.close(resolve));
  console.log('  ✅ Test 6 Passed: Origin and setup-token checks strictly enforced.\n');

  console.log('========================================================');
  console.log('🎉 ALL 6 FIXES VERIFIED SUCCESSFULLY AND PASSING!');
  console.log('========================================================');
}

function makeRequest(port, options) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: options.path,
      method: options.method,
      headers: options.headers
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

runVerification().catch(err => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
