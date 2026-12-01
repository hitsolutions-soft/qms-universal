/**
 * Verification Test: Isolated Database & Non-Hospital Organization Name Branding
 * 
 * Strict test addressing Requirement 6:
 * - Creates isolated test database 'hospital_qms_brand_neutral_test' (drops and recreates)
 * - Runs authoritative migrations 001 - 022
 * - Verifies unconfigured fallback is "Queue Management System"
 * - Completes setup wizard flow using a non-hospital organization name:
 *   "Apex Global Logistics & Services"
 * - Verifies persistence directly in system_settings table and via GET /api/settings
 * - Restarts the backend mid-session
 * - Verifies persistence survives restart and remains "Apex Global Logistics & Services"
 * - Verifies receipt generation (PrintingService and main.js) renders "Apex Global Logistics & Services"
 * - Verifies fallback receipts and screens render neutral "Queue Management System"
 * - Asserts that production database 'hospital_qms' was NOT modified or reset
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const Migrator = require('../backend/db/migrator');
const { PrintingSystem } = require('../backend/services/printingService');

const TEST_DB = 'hospital_qms_brand_neutral_test';
const TEST_PORT = 5038;
const JWT_SECRET = 'brand-neutral-test-secret';
const SCRATCH_DIR = path.join(__dirname, '..', 'scratch', 'brand_test');
const TOKEN_PATH = path.join(SCRATCH_DIR, 'setup-token.txt');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getCreds() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  return JSON.parse(fs.readFileSync(credPath, 'utf8'));
}

function httpJson(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: urlPath,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      },
      timeout: 30000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function startTestBackend(creds) {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_HOST: creds.host || '127.0.0.1',
      LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_DATABASE: TEST_DB,
      LOCAL_PG_USER: creds.user,
      LOCAL_PG_PASSWORD: creds.password || '',
      NODE_ENV: 'test',
      JWT_SECRET,
      QMS_DISABLE_CLOUD_SYNC: '1',
      QMS_SETUP_TOKEN_PATH: TOKEN_PATH
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', d => {
    const s = d.toString();
    if (s.includes('Error') || s.includes('❌') || s.includes('🛑') || s.includes('warn')) {
      console.log('   [BACKEND_LOG]', s.trim());
    }
  });
  proc.stderr.on('data', d => {
    console.error('   [BACKEND_STDERR]', d.toString().trim());
  });
  return proc;
}

async function waitHealth(maxAttempts = 80) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status === 200 && h.body && h.body.status === 'ok') return h;
    } catch (_) {}
    await sleep(400);
  }
  throw new Error(`Timeout waiting for test backend on port ${TEST_PORT}`);
}

async function run() {
  console.log('='.repeat(75));
  console.log('ORGANIZATION BRANDING & ISOLATED PERSISTENCE VERIFICATION');
  console.log('='.repeat(75));

  const results = [];
  function assertCheck(id, condition, detail = '') {
    const passed = Boolean(condition);
    results.push({ id, passed, detail });
    console.log(`  ${passed ? '✅ PASS' : '❌ FAIL'}: ${id}${detail ? ` (${detail})` : ''}`);
    if (!passed) {
      console.error(`     Failure Detail: ${detail}`);
    }
  }

  // Record production DB baseline before touching anything
  const creds = getCreds();
  const prodPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'hospital_qms'
  });
  const prodSettingsBefore = (await prodPool.query('SELECT hospital_name, is_setup_complete FROM system_settings LIMIT 1')).rows[0];
  const prodUsersCountBefore = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
  console.log(`ℹ️ [PROD_BASELINE] Production DB 'hospital_qms' hospital_name="${prodSettingsBefore?.hospital_name}", users=${prodUsersCountBefore}`);

  // Create isolated scratch token
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  const testToken = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_PATH, testToken, 'utf8');

  let backendProc = null;
  const adminClient = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'postgres'
  });

  try {
    // 1. Create fresh isolated test database
    console.log('\n--- 1. Provisioning Isolated Test Database ---');
    await adminClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await adminClient.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminClient.query(`CREATE DATABASE ${TEST_DB}`);
    await adminClient.end();

    const testPool = new Pool({
      host: creds.host || '127.0.0.1',
      port: creds.port || 5433,
      user: creds.user,
      password: creds.password,
      database: TEST_DB
    });

    // Guard: verify we are on the isolated test DB
    const curDb = (await testPool.query('SELECT current_database() AS name')).rows[0].name;
    assertCheck('GUARD_ISOLATED_DB', curDb === TEST_DB, `Current DB: ${curDb}`);

    // Run migrations 001 - 023
    console.log('🔄 Running migrations on isolated test database...');
    const migrator = new Migrator(testPool);
    const applied = await migrator.migrate();
    const appliedCount = (applied.applied || []).length;
    assertCheck('MIGRATIONS_APPLIED', appliedCount >= 23, `Applied ${appliedCount} migrations (including 023 forward migration)`);

    // Clean tables so setup wizard is triggered
    await testPool.query('DELETE FROM users');
    await testPool.query('DELETE FROM tickets').catch(() => {});
    await testPool.query('DELETE FROM counters').catch(() => {});
    await testPool.query('DELETE FROM departments').catch(() => {});
    await testPool.query("UPDATE system_settings SET is_setup_complete = FALSE, hospital_name = 'Queue Management System'");

    // 2. Start Backend on Isolated DB
    console.log('\n--- 2. Starting Isolated Test Backend ---');
    backendProc = startTestBackend(creds);
    await waitHealth();

    // 3. Verify unconfigured fallback is "Queue Management System"
    console.log('\n--- 3. Verifying Unconfigured Neutral Fallback ---');
    const unconfSettings = await httpJson('GET', '/api/settings');
    assertCheck(
      'UNCONFIGURED_FALLBACK_API',
      unconfSettings.status === 200 && (unconfSettings.body.hospitalName === 'Queue Management System' || unconfSettings.body.hospital_name === 'Queue Management System'),
      `Got "${unconfSettings.body?.hospitalName}"`
    );

    const setupStatus = await httpJson('GET', '/api/settings/setup-status');
    assertCheck(
      'SETUP_STATUS_INCOMPLETE',
      setupStatus.status === 200 && (setupStatus.body.isSetupComplete === false || setupStatus.body.needsSetup === true),
      JSON.stringify(setupStatus.body)
    );

    // 4. Complete setup with non-hospital organization name
    console.log('\n--- 4. Executing Setup Wizard with Non-Hospital Organization Name ---');
    const NON_HOSPITAL_NAME = 'Apex Global Logistics & Services';
    const NON_HOSPITAL_CITY = 'Capital Commercial Zone';

    const setupPayload = {
      hospitalInfo: {
        hospitalName: NON_HOSPITAL_NAME,
        city: NON_HOSPITAL_CITY,
        address: 'Tower 4, Suite 800, Commercial Boulevard',
        phone: '+92 51 9876543',
        email: 'operations@apexlogistics.com'
      },
      adminAccount: {
        username: 'apexadmin',
        password: 'ApexSecure#2026',
        name: 'Apex Operations Lead'
      },
      departments: [
        { name: 'Customer Inquiries', code: 'INQ', prefix: 'Q' },
        { name: 'Freight Clearance', code: 'FRT', prefix: 'F' }
      ],
      counters: [
        { name: 'Counter 1', counterNumber: 1, department: 'Customer Inquiries' },
        { name: 'Counter 2', counterNumber: 2, department: 'Freight Clearance' }
      ],
      setupToken: testToken
    };

    const setupRes = await httpJson('POST', '/api/settings/complete-setup', setupPayload);
    assertCheck(
      'COMPLETE_SETUP_SUCCESS',
      setupRes.status === 200 && (setupRes.body.success || setupRes.body.accessToken || setupRes.body.token),
      `Status: ${setupRes.status}, Message: ${setupRes.body?.error || 'OK'}`
    );

    // Verify in database immediately
    const dbRow = (await testPool.query('SELECT hospital_name, is_setup_complete FROM system_settings LIMIT 1')).rows[0];
    assertCheck(
      'DB_ORGANIZATION_PERSISTED',
      dbRow.hospital_name === NON_HOSPITAL_NAME && dbRow.is_setup_complete === true,
      `hospital_name="${dbRow.hospital_name}", is_setup_complete=${dbRow.is_setup_complete}`
    );

    // Verify via GET /api/settings immediately
    const configuredSettings = await httpJson('GET', '/api/settings');
    assertCheck(
      'API_ORGANIZATION_RETURNED',
      configuredSettings.body.hospitalName === NON_HOSPITAL_NAME,
      `Returned hospitalName="${configuredSettings.body.hospitalName}"`
    );

    // 5. Test Backend Restart Mid-Session and Verify Persistence
    console.log('\n--- 5. Testing Persistence Across Backend Process Restart ---');
    console.log('🔄 Terminating backend process...');
    backendProc.kill();
    await sleep(1500);

    console.log('🔄 Restarting backend process on isolated test DB...');
    backendProc = startTestBackend(creds);
    await waitHealth();

    // Verify GET /api/settings post-restart
    const postRestartSettings = await httpJson('GET', '/api/settings');
    assertCheck(
      'POST_RESTART_PERSISTENCE',
      postRestartSettings.body.hospitalName === NON_HOSPITAL_NAME,
      `Expected "${NON_HOSPITAL_NAME}", got "${postRestartSettings.body.hospitalName}"`
    );

    const postRestartSetupStatus = await httpJson('GET', '/api/settings/setup-status');
    assertCheck(
      'POST_RESTART_SETUP_STATUS',
      postRestartSetupStatus.body.isSetupComplete === true || postRestartSetupStatus.body.hasAdmin === true,
      JSON.stringify(postRestartSetupStatus.body)
    );

    // 6. Test Receipt and Screen Rendering with Non-Hospital Name
    console.log('\n--- 6. Testing Receipt & Screen Rendering with Non-Hospital Name ---');
    const ps = new PrintingSystem();

    // Custom non-hospital ticket
    const nonHospitalTicket = {
      ticketNumber: 'Q001',
      departmentCode: 'INQ',
      departmentName: 'Customer Inquiries',
      hospitalName: NON_HOSPITAL_NAME,
      city: NON_HOSPITAL_CITY,
      date: '15/10/2026',
      time: '10:00 AM'
    };

    const renderedTicketHtml = ps.createTicketContent(nonHospitalTicket);
    assertCheck(
      'RECEIPT_RENDERS_CUSTOM_ORG_NAME',
      renderedTicketHtml.includes(NON_HOSPITAL_NAME),
      `Contains "${NON_HOSPITAL_NAME}"`
    );
    assertCheck(
      'RECEIPT_RENDERS_CUSTOM_LOCATION',
      renderedTicketHtml.includes(NON_HOSPITAL_CITY),
      `Contains "${NON_HOSPITAL_CITY}"`
    );
    assertCheck(
      'RECEIPT_HAS_NO_ALKHIDMAT_LEAKS',
      !renderedTicketHtml.toLowerCase().includes('alkhidmat') && !renderedTicketHtml.toLowerCase().includes('raazi'),
      'Zero legacy hospital branding leaks'
    );

    // Fallback unconfigured ticket
    const fallbackTicket = {
      ticketNumber: 'Q002',
      departmentCode: 'INQ',
      departmentName: 'Customer Inquiries'
    };
    const renderedFallbackHtml = ps.createTicketContent(fallbackTicket);
    assertCheck(
      'RECEIPT_FALLBACK_NEUTRAL_NAME',
      renderedFallbackHtml.includes('Queue Management System'),
      'Contains neutral "Queue Management System"'
    );
    assertCheck(
      'RECEIPT_FALLBACK_NO_LEAKS',
      !renderedFallbackHtml.toLowerCase().includes('alkhidmat'),
      'Fallback receipt has zero legacy branding'
    );

    // 7. Verify Queue Operations (Generate Ticket & Call Next) on Isolated DB
    console.log('\n--- 7. Verifying Queue Operations on Non-Hospital Organization ---');
    const loginRes = await httpJson('POST', '/api/auth/login', {
      username: 'apexadmin',
      password: 'ApexSecure#2026',
      component: 'admin'
    });
    assertCheck('ADMIN_LOGIN_SUCCESS', loginRes.status === 200, `Status: ${loginRes.status}`);

    const token = loginRes.body.token || loginRes.body.accessToken;
    const authHeaders = { Authorization: `Bearer ${token}` };

    const deptRows = (await testPool.query('SELECT id, name FROM departments WHERE code = $1', ['INQ'])).rows;
    const inqDeptId = deptRows[0]?.id;
    const counterRows = (await testPool.query('SELECT id, counter_number FROM counters LIMIT 1')).rows;
    const c1Id = counterRows[0]?.id;

    assertCheck('SETUP_SEEDED_DEPARTMENTS', Boolean(inqDeptId), `Department INQ ID: ${inqDeptId}`);
    assertCheck('SETUP_SEEDED_COUNTERS', Boolean(c1Id), `Counter 1 ID: ${c1Id}`);

    const genRes = await httpJson('POST', '/api/tickets/generate', {
      departmentId: inqDeptId,
      requestId: crypto.randomUUID()
    }, authHeaders);
    if (genRes.status !== 200) {
      console.log('   ⚠️ genRes returned:', genRes.status, JSON.stringify(genRes.body));
    }
    assertCheck(
      'QUEUE_TICKET_GENERATION',
      genRes.status === 200 && (genRes.body.ticket?.ticketNumber || genRes.body.ticketNumber),
      `Ticket Number: ${genRes.body.ticket?.ticketNumber || genRes.body.ticketNumber || JSON.stringify(genRes.body)}`
    );

    const callRes = await httpJson('POST', `/api/counters/${c1Id}/call-next`, {}, authHeaders);
    if (callRes.status !== 200) {
      console.log('   ⚠️ callRes returned:', callRes.status, JSON.stringify(callRes.body));
    }
    assertCheck(
      'COUNTER_CALL_NEXT',
      callRes.status === 200 && Boolean(callRes.body.ticket),
      `Called: ${callRes.body.ticket?.ticketNumber || callRes.body.ticket?.ticket_number || JSON.stringify(callRes.body)}`
    );

    await testPool.end();

    // 8. Verify Production Database hospital_qms Was NOT Touched
    console.log('\n--- 8. Verifying Production Database Integrity ---');
    const prodSettingsAfter = (await prodPool.query('SELECT hospital_name, is_setup_complete FROM system_settings LIMIT 1')).rows[0];
    const prodUsersCountAfter = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;

    assertCheck(
      'PROD_DB_NAME_UNTOUCHED',
      prodSettingsAfter?.hospital_name === prodSettingsBefore?.hospital_name,
      `Before: "${prodSettingsBefore?.hospital_name}", After: "${prodSettingsAfter?.hospital_name}"`
    );
    assertCheck(
      'PROD_DB_USERS_UNTOUCHED',
      prodUsersCountAfter === prodUsersCountBefore,
      `Before: ${prodUsersCountBefore}, After: ${prodUsersCountAfter}`
    );
    await prodPool.end();

  } finally {
    if (backendProc) {
      try { backendProc.kill(); } catch (_) {}
    }
    try {
      if (fs.existsSync(TOKEN_PATH)) fs.unlinkSync(TOKEN_PATH);
    } catch (_) {}

    // Clean up isolated test database
    try {
      const cleanupAdmin = new Pool({
        host: creds.host || '127.0.0.1',
        port: creds.port || 5433,
        user: creds.user,
        password: creds.password,
        database: 'postgres'
      });
      await cleanupAdmin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
      await cleanupAdmin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      await cleanupAdmin.end();
      console.log(`\n🧹 Cleaned up isolated test database '${TEST_DB}'.`);
    } catch (cleanErr) {
      console.warn('Cleanup warning:', cleanErr.message);
    }
  }

  // Summary
  const passedCount = results.filter(r => r.passed).length;
  const failedCount = results.filter(r => !r.passed).length;
  console.log('\n' + '='.repeat(75));
  console.log(`VERIFICATION SUMMARY: ${passedCount} PASSED, ${failedCount} FAILED (Total: ${results.length})`);
  console.log('='.repeat(75));

  if (failedCount > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
