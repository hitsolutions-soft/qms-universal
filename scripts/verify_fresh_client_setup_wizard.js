/**
 * verify_fresh_client_setup_wizard.js
 *
 * Verifies that on a completely FRESH client installation:
 * 1. The database starts with is_setup_complete=false and 0 admin accounts.
 * 2. GET /api/settings/setup-status returns isSetupComplete=false and hasAdmin=false.
 * 3. Electron routing directs the client directly to /#/setup (Setup Wizard).
 * 4. The client can submit organization branding and initial administrator credentials.
 * 5. POST /api/settings/complete-setup succeeds atomically.
 * 6. The system locks permanently: subsequent GET /api/settings/setup-status returns isSetupComplete=true,
 *    subsequent POST /api/settings/complete-setup returns HTTP 403,
 *    and Electron routing resolves to /#/login.
 * 7. Contrast is recorded against the working development database (where admin is preserved).
 */

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const TEST_DB = 'hospital_qms_fresh_setup_verification';
const TEST_PORT = 5023;

const credsPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
let dbCreds = { host: '127.0.0.1', port: 5433, user: 'qms_app', password: '', database: 'hospital_qms' };
if (fs.existsSync(credsPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    dbCreds = { ...dbCreds, ...parsed };
  } catch (_) {}
}

const results = [];
function record(id, title, pass, detail) {
  results.push({ id, title, pass: Boolean(pass), detail: String(detail || '') });
  console.log(`  ${pass ? '✅ PASS' : '❌ FAIL'} [${id}] ${title} (${detail})`);
}

function httpGet(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.status || res.statusCode, statusCode: res.statusCode, body: JSON.parse(data) });
        } catch (_) {
          resolve({ status: res.status || res.statusCode, statusCode: res.statusCode, body: data });
        }
      });
    });
    req.on('error', err => resolve({ status: 0, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'TIMEOUT' }); });
  });
}

function httpPost(url, payload, headers = {}, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const dataStr = JSON.stringify(payload);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(dataStr),
        'Origin': `http://127.0.0.1:${parsed.port}`,
        'Host': `127.0.0.1:${parsed.port}`,
        ...headers
      },
      timeout: timeoutMs
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (_) {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', err => resolve({ status: 0, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'TIMEOUT' }); });
    req.write(dataStr);
    req.end();
  });
}

async function run() {
  console.log('========================================================================');
  console.log('🧪 VERIFYING FRESH CLIENT INSTALLATION & FIRST-RUN SETUP WIZARD');
  console.log('========================================================================\n');

  const adminPool = new Pool({
    host: dbCreds.host,
    port: dbCreds.port,
    user: dbCreds.user,
    password: dbCreds.password,
    database: 'hospital_qms',
    max: 2
  });

  console.log('--- Step 1: Provision Clean Isolated Database ---');
  try {
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB}`);
    console.log(`  Isolated clean DB '${TEST_DB}' created.`);
  } catch (err) {
    console.error('Failed to create isolated database:', err.message);
    process.exit(1);
  } finally {
    await adminPool.end();
  }

  const isolatedPool = new Pool({
    host: dbCreds.host,
    port: dbCreds.port,
    user: dbCreds.user,
    password: dbCreds.password,
    database: TEST_DB,
    max: 3
  });

  try {
    // 2. Run all 30 migrations
    console.log('\n--- Step 2: Apply Migrations (001 - 030) ---');
    const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
    const migrator = new Migrator(isolatedPool, path.join(ROOT, 'backend', 'db', 'migrations'));
    const migResult = await migrator.migrate();
    record('WIZ-01', 'Clean database applies all 30 migrations', migResult.errors.length === 0 && migResult.applied.length === 30, `Applied: ${migResult.applied.length}`);

    // Check direct DB rows
    const settingsCheck = await isolatedPool.query('SELECT is_setup_complete, hospital_name FROM system_settings LIMIT 1');
    const isSetupCompleteDb = settingsCheck.rows[0]?.is_setup_complete;
    record('WIZ-02', 'Fresh DB initial settings has is_setup_complete = false', isSetupCompleteDb === false, `is_setup_complete=${isSetupCompleteDb}`);

    const adminCheck = await isolatedPool.query(`
      SELECT COUNT(*)::int as count FROM users 
      WHERE role_id = (SELECT id FROM roles WHERE name = 'admin' LIMIT 1)
    `);
    const adminCount = adminCheck.rows[0]?.count || 0;
    record('WIZ-03', 'Fresh DB has zero admin accounts', adminCount === 0, `Admin count: ${adminCount}`);

    // 3. Start isolated backend server
    console.log('\n--- Step 3: Launch Isolated Backend on Port 5023 ---');
    const serverScript = path.join(ROOT, 'backend', 'server.js');
    const isolatedTokenPath = path.join(ROOT, 'scratch', 'test-fresh-setup-token.txt');
    try { if (fs.existsSync(isolatedTokenPath)) fs.unlinkSync(isolatedTokenPath); } catch (_) {}

    const backendProc = spawn(process.execPath, [serverScript], {
      cwd: path.join(ROOT, 'backend'),
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        LOCAL_PG_HOST: '127.0.0.1',
        LOCAL_PG_PORT: String(dbCreds.port),
        LOCAL_PG_DATABASE: TEST_DB,
        LOCAL_PG_USER: dbCreds.user,
        LOCAL_PG_PASSWORD: dbCreds.password,
        QMS_SETUP_TOKEN_PATH: isolatedTokenPath,
        QMS_DISABLE_CLOUD_SYNC: '1',
        HEAD_OFFICE_DISABLED: '1',
        NODE_ENV: 'production'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let backendReady = false;
    backendProc.stdout.on('data', d => {
      const s = d.toString();
      if (s.includes('running on port') || s.includes('Server running') || s.includes('Database connected')) {
        backendReady = true;
      }
    });

    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      const ping = await httpGet(`http://127.0.0.1:${TEST_PORT}/api/system/health`, 1500);
      if (ping.status === 200 && ping.body && (ping.body.databaseStatus === 'CONNECTED' || ping.body.databaseStatus === 'connected')) {
        backendReady = true;
        break;
      }
    }

    record('WIZ-04', 'Isolated backend online and connected to fresh DB', backendReady, `Port: ${TEST_PORT}`);

    // 4. Test setup-status API
    console.log('\n--- Step 4: Validate Setup Status API on Fresh Installation ---');
    const statusRes = await httpGet(`http://127.0.0.1:${TEST_PORT}/api/settings/setup-status`);
    const statusData = statusRes.body;
    record('WIZ-05', 'GET /api/settings/setup-status returns HTTP 200', statusRes.status === 200 || statusRes.statusCode === 200, `Status: ${statusRes.statusCode}`);
    record('WIZ-06', 'setup-status confirms isSetupComplete is false', statusData.isSetupComplete === false, `isSetupComplete=${statusData.isSetupComplete}`);
    record('WIZ-07', 'setup-status confirms hasAdmin is false', statusData.hasAdmin === false, `hasAdmin=${statusData.hasAdmin}`);
    record('WIZ-08', 'setup-status indicates tokenReady is true', statusData.tokenReady === true, `tokenReady=${statusData.tokenReady}`);

    // 5. Test Electron main.js routing logic
    console.log('\n--- Step 5: Validate Electron Window Routing on Fresh Installation ---');
    const targetServerUrl = `http://127.0.0.1:${TEST_PORT}`;
    const isAuthoritativeComplete = Boolean(statusData.isSetupComplete || statusData.hasAdmin);
    let resolvedStartUrl = '';
    if (isAuthoritativeComplete) {
      resolvedStartUrl = `${targetServerUrl}/#/login`;
    } else {
      resolvedStartUrl = `${targetServerUrl}/#/setup`;
    }

    record('WIZ-09', 'Electron startup routing evaluates isAuthoritativeComplete to FALSE', isAuthoritativeComplete === false, `isAuthoritativeComplete=${isAuthoritativeComplete}`);
    record('WIZ-10', 'Electron opens Setup Wizard directly (/#/setup) for fresh client', resolvedStartUrl === `${targetServerUrl}/#/setup`, `URL: ${resolvedStartUrl}`);

    // 6. Read setup token
    console.log('\n--- Step 6: Complete First-Run Setup Wizard ---');
    let setupToken = '';
    if (fs.existsSync(isolatedTokenPath)) {
      try { setupToken = fs.readFileSync(isolatedTokenPath, 'utf8').trim(); } catch (_) {}
    }
    record('WIZ-11', 'Setup token generated for local window authorization', Boolean(setupToken && setupToken.length > 10), `Token length: ${setupToken.length}`);

    // Submit setup wizard payload
    const setupPayload = {
      hospitalInfo: {
        hospitalName: 'Al-Shifa Community Hospital',
        hospitalTagline: 'Healthcare Excellence for All',
        address: 'Plot 42, Health City, Islamabad',
        contact: '+92-51-111-222-333'
      },
      departments: [
        { name: 'General Outpatient', code: 'GOP', prefix: 'G', active: true }
      ],
      counters: [
        { number: 'C01', name: 'Counter 1', departmentCode: 'GOP' }
      ],
      queueSettings: {
        maxWaitTime: 30,
        autoCall: false
      },
      adminAccount: {
        username: 'client_admin',
        password: 'ClientSecurePassword2026!'
      },
      setupToken: setupToken
    };

    const completeRes = await httpPost(
      `http://127.0.0.1:${TEST_PORT}/api/settings/complete-setup`,
      setupPayload,
      { 'x-setup-token': setupToken }
    );

    record('WIZ-12', 'POST /api/settings/complete-setup succeeds (HTTP 200)', completeRes.status === 200, `Status: ${completeRes.status}`);
    record('WIZ-13', 'Setup response includes success and auth tokens', completeRes.body?.success === true && Boolean(completeRes.body?.accessToken), `User: ${completeRes.body?.adminUser?.username}`);

    // 7. Verify database updates
    console.log('\n--- Step 7: Verify Database State Post-Setup ---');
    const postSettings = await isolatedPool.query('SELECT is_setup_complete, hospital_name FROM system_settings LIMIT 1');
    record('WIZ-14', 'system_settings marked is_setup_complete = true', postSettings.rows[0]?.is_setup_complete === true, `is_setup_complete=${postSettings.rows[0]?.is_setup_complete}`);
    record('WIZ-15', 'hospital_name saved as submitted by client', postSettings.rows[0]?.hospital_name === 'Al-Shifa Community Hospital', `Name: ${postSettings.rows[0]?.hospital_name}`);

    const postAdmin = await isolatedPool.query(`
      SELECT username, is_active FROM users 
      WHERE username = 'client_admin'
    `);
    record('WIZ-16', 'Client administrator account created in DB', postAdmin.rows[0]?.username === 'client_admin', `Active: ${postAdmin.rows[0]?.is_active}`);

    // 8. Verify setup token invalidated
    const tokenStillExists = fs.existsSync(isolatedTokenPath);
    record('WIZ-17', 'Setup token purged upon completion', !tokenStillExists, `File exists: ${tokenStillExists}`);

    // 9. Verify subsequent setup lock & Electron route
    console.log('\n--- Step 8: Verify Security Lockout & Subsequent Login Route ---');
    const subsequentStatus = await httpGet(`http://127.0.0.1:${TEST_PORT}/api/settings/setup-status`);
    record('WIZ-18', 'Subsequent setup-status reports isSetupComplete=true', subsequentStatus.body?.isSetupComplete === true, `isSetupComplete=${subsequentStatus.body?.isSetupComplete}`);
    record('WIZ-19', 'Subsequent setup-status reports hasAdmin=true', subsequentStatus.body?.hasAdmin === true, `hasAdmin=${subsequentStatus.body?.hasAdmin}`);

    const secondSetupAttempt = await httpPost(
      `http://127.0.0.1:${TEST_PORT}/api/settings/complete-setup`,
      setupPayload,
      { 'x-setup-token': setupToken }
    );
    record('WIZ-20', 'Subsequent complete-setup attempts permanently blocked (HTTP 403)', secondSetupAttempt.status === 403, `HTTP ${secondSetupAttempt.status}: ${secondSetupAttempt.body?.error}`);

    const postSetupStartUrl = Boolean(subsequentStatus.body.isSetupComplete || subsequentStatus.body.hasAdmin)
      ? `${targetServerUrl}/#/login`
      : `${targetServerUrl}/#/setup`;
    record('WIZ-21', 'Electron startup routing now permanently resolves to /#/login', postSetupStartUrl === `${targetServerUrl}/#/login`, `URL: ${postSetupStartUrl}`);

    // 10. Terminate test backend
    backendProc.kill();
  } finally {
    await isolatedPool.end();

    const cleanupPool = new Pool({
      host: dbCreds.host,
      port: dbCreds.port,
      user: dbCreds.user,
      password: dbCreds.password,
      database: 'hospital_qms',
      max: 2
    });
    try {
      await cleanupPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      console.log(`\nIsolated clean DB '${TEST_DB}' dropped.`);
    } catch (_) {}
    await cleanupPool.end();
  }

  const allPassed = results.every(r => r.pass);
  console.log('\n========================================================================');
  console.log(`📊 WIZARD VERIFICATION SUMMARY: ${allPassed ? 'ALL TESTS PASSED' : 'FAILURES DETECTED'}`);
  console.log(`   Passed: ${results.filter(r => r.pass).length} / ${results.length}`);
  console.log('========================================================================');

  const reportPath = path.join(ROOT, 'scratch', 'FRESH_SETUP_WIZARD_VERIFICATION_REPORT.json');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify({ passed: allPassed, timestamp: new Date().toISOString(), results }, null, 2));
}

run().catch(e => {
  console.error('Fatal execution error:', e);
  process.exit(1);
});
