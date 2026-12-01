/**
 * Live Browser Verification of Rebuilt Application Against Isolated Database
 * 
 * Verifies:
 * 1. Express serves the rebuilt frontend bundle from frontend/build (main.88468f60.js).
 * 2. Connects to isolated database 'hospital_qms_brand_ui_verify' migrated with 001-023.
 * 3. Saved organization name ("Apex Global Logistics & Services") appears on:
 *    - Login screen (#/login)
 *    - Admin dashboard (#/admin)
 *    - Ticket dispenser screen (#/dispenser)
 *    - Waiting display screen (#/waiting)
 * 4. Captures high-resolution screenshots for visual evidence and copies them to artifact directory.
 * 5. Production DB 'hospital_qms' is verified untouched.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const bcrypt = require('../backend/node_modules/bcryptjs');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_brand_ui_verify';
const TEST_PORT = 5039;
const ORG_NAME = 'Apex Global Logistics & Services';
const ORG_LOCATION = 'Capital Commercial Zone';
const ARTIFACT_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\baa52f08-a4e9-4d6f-b3ac-01338e2834e9';
const SCREENSHOT_DIR = path.join(__dirname, '..', 'scratch', 'branding_live_screenshots');

function getCreds() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  return JSON.parse(fs.readFileSync(credPath, 'utf8'));
}

function findChrome() {
  const candidate = path.join(__dirname, '..', 'backend', 'dist', 'puppeteer', 'win64-143.0.7499.40', 'chrome-win64', 'chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  return puppeteer.executablePath();
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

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
  return spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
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
      JWT_SECRET: 'branding-ui-verify-secret',
      QMS_DISABLE_CLOUD_SYNC: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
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
  console.log('LIVE BROWSER BRANDING VERIFICATION ON REBUILT APPLICATION');
  console.log('='.repeat(75));

  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  const creds = getCreds();
  const prodPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'hospital_qms'
  });
  prodPool.on('error', () => {});

  const prodSettingsBefore = (await prodPool.query('SELECT hospital_name FROM system_settings LIMIT 1')).rows[0];
  const prodUsersBefore = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
  console.log(`ℹ️ Production DB Baseline: hospital_name="${prodSettingsBefore?.hospital_name}", users=${prodUsersBefore}`);

  const adminClient = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'postgres'
  });
  adminClient.on('error', () => {});

  let backendProc = null;
  let browser = null;

  try {
    // 1. Provision fresh isolated test database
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
    testPool.on('error', () => {});

    // Run migrations 001 - 023
    console.log('🔄 Running migrations on isolated test database...');
    const migrator = new Migrator(testPool);
    const migResult = await migrator.migrate();
    console.log(`  ✓ Applied ${migResult.applied.length} migrations (001 through 023).`);

    // Seed Organization Settings
    const branchUuid = '33333333-4444-5555-6666-777777777777';
    await testPool.query(`
      UPDATE system_settings
      SET hospital_name = $1,
          is_setup_complete = TRUE,
          branch_uuid = $2,
          address = $3
    `, [ORG_NAME, branchUuid, ORG_LOCATION]);

    // Seed Department
    const deptRes = await testPool.query(`
      INSERT INTO departments (name, code, prefix, estimated_wait_time, active, current_sequence)
      VALUES ('Logistics Desk', 'LOG', 'L', 15, TRUE, 1)
      RETURNING id
    `);
    const deptId = deptRes.rows[0].id;

    // Seed Counter
    await testPool.query(`
      INSERT INTO counters (counter_number, name, department_id, status, enabled, is_deleted)
      VALUES (1, 'Counter 1', $1, 'active', TRUE, FALSE)
    `, [deptId]);

    // Seed Dispenser
    const dispRes = await testPool.query(`
      INSERT INTO dispensers (dispenser_id, name, enabled, is_deleted)
      VALUES ('D1', 'Main Kiosk', TRUE, FALSE)
      RETURNING id
    `);
    const dispId = dispRes.rows[0].id;

    await testPool.query(`
      INSERT INTO dispenser_departments (dispenser_id, department_id, sort_order)
      VALUES ($1, $2, 1)
    `, [dispId, deptId]);

    // Seed default waiting display
    await testPool.query(`
      INSERT INTO displays (display_id, name, type, enabled, is_deleted, settings)
      VALUES ('main-waiting', 'Main Waiting Area', 'waiting', TRUE, FALSE, $1)
      ON CONFLICT (display_id) DO UPDATE SET enabled = TRUE, is_deleted = FALSE
    `, [JSON.stringify({ showAds: true, showClockDate: true, showBranding: true })]);

    // Seed a waiting ticket
    await testPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, patient_name, created_at)
      VALUES ($1, 'L001', $2, $3, 'waiting', 'Global Logistics Client', NOW())
    `, [crypto.randomUUID(), deptId, branchUuid]);

    // Seed Admin User
    const hashedPassword = await bcrypt.hash('ApexSecure#2026', 10);
    const adminUserRes = await testPool.query(`
      INSERT INTO users (username, password, role, is_active, is_deleted, permissions)
      VALUES ('apexadmin', $1, 'admin', TRUE, FALSE, $2)
      RETURNING id, username, role
    `, [hashedPassword, JSON.stringify({
      canGenerateTickets: true, canCallTokens: true, canManageCounters: true, canViewReports: true,
      canManageUsers: true, canManageSettings: true, token_version: 1, token_valid_after: Math.floor(Date.now() / 1000)
    })]);
    const adminUser = adminUserRes.rows[0];

    await testPool.end();

    // 2. Start Backend Serving Rebuilt Frontend
    console.log('\n--- 2. Starting Test Backend on Port ' + TEST_PORT + ' ---');
    backendProc = startTestBackend(creds);
    await waitHealth();

    // Verify Served Bundle
    const assetManifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'frontend', 'build', 'asset-manifest.json'), 'utf8'));
    console.log(`  ✓ Served JS Bundle: ${assetManifest.files['main.js']}`);
    console.log(`  ✓ Served CSS Bundle: ${assetManifest.files['main.css']}`);

    // Verify Settings API reflects saved organization
    const apiSettings = await httpJson('GET', '/api/settings');
    console.log(`  ✓ GET /api/settings returned hospitalName: "${apiSettings.body.hospitalName}"`);
    if (apiSettings.body.hospitalName !== ORG_NAME) {
      throw new Error(`Settings mismatch! Expected "${ORG_NAME}", got "${apiSettings.body.hospitalName}"`);
    }

    // Authenticate admin to get token for dashboard
    const loginRes = await httpJson('POST', '/api/auth/login', {
      username: 'apexadmin',
      password: 'ApexSecure#2026',
      component: 'admin'
    });
    const authToken = loginRes.body.accessToken || loginRes.body.token;

    // 3. Launch Puppeteer Browser
    console.log('\n--- 3. Launching Chromium Browser ---');
    const chromePath = findChrome();
    console.log(`  Using executable: ${chromePath}`);

    browser = await puppeteer.launch({
      headless: true,
      executablePath: chromePath,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1440,900']
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    const results = [];
    function recordCheck(name, passed, detail) {
      results.push({ name, passed, detail });
      console.log(`  ${passed ? '✅ PASS' : '❌ FAIL'}: ${name} (${detail})`);
    }

    // ── Screen 1: Login Screen ──────────────────────────────────────────────
    console.log('\n--- Checking Screen 1: Login Screen ---');
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/login`, { waitUntil: 'networkidle0', timeout: 30000 });
    await sleep(1500);

    const loginText = await page.evaluate(() => document.body.innerText);
    const loginHasOrg = loginText.includes(ORG_NAME);
    const loginScreenshotPath = path.join(SCREENSHOT_DIR, '01_login_screen.png');
    const loginArtifactPath = path.join(ARTIFACT_DIR, 'branding_login_screen.png');
    await page.screenshot({ path: loginScreenshotPath, fullPage: true });
    fs.copyFileSync(loginScreenshotPath, loginArtifactPath);
    recordCheck('LOGIN_SCREEN_BRANDING', loginHasOrg, `Contains "${ORG_NAME}"`);

    // ── Screen 2: Admin Dashboard ───────────────────────────────────────────
    console.log('\n--- Checking Screen 2: Admin Dashboard ---');
    // Pre-populate sessionStorage with valid admin auth
    await page.evaluate((tok, usr) => {
      sessionStorage.setItem('token', tok);
      sessionStorage.setItem('accessToken', tok);
      sessionStorage.setItem('authToken', tok);
      sessionStorage.setItem('user', JSON.stringify(usr));
      sessionStorage.setItem('component', 'admin');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('loginTime', String(Date.now()));
    }, authToken, adminUser);

    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/admin`, { waitUntil: 'networkidle0', timeout: 30000 });
    await sleep(2500);

    const adminText = await page.evaluate(() => document.body.innerText);
    const adminHasOrg = adminText.includes(ORG_NAME);
    const adminScreenshotPath = path.join(SCREENSHOT_DIR, '02_admin_dashboard.png');
    const adminArtifactPath = path.join(ARTIFACT_DIR, 'branding_admin_dashboard.png');
    await page.screenshot({ path: adminScreenshotPath, fullPage: true });
    fs.copyFileSync(adminScreenshotPath, adminArtifactPath);
    recordCheck('ADMIN_DASHBOARD_BRANDING', adminHasOrg, `Contains "${ORG_NAME}"`);

    // ── Screen 3: Ticket Dispenser Screen ────────────────────────────────────
    console.log('\n--- Checking Screen 3: Ticket Dispenser Screen ---');
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/dispenser`, { waitUntil: 'networkidle0', timeout: 30000 });
    await sleep(2000);

    const dispenserText = await page.evaluate(() => document.body.innerText);
    const dispenserHasOrg = dispenserText.includes(ORG_NAME);
    const dispenserScreenshotPath = path.join(SCREENSHOT_DIR, '03_dispenser_screen.png');
    const dispenserArtifactPath = path.join(ARTIFACT_DIR, 'branding_dispenser_screen.png');
    await page.screenshot({ path: dispenserScreenshotPath, fullPage: true });
    fs.copyFileSync(dispenserScreenshotPath, dispenserArtifactPath);
    recordCheck('DISPENSER_SCREEN_BRANDING', dispenserHasOrg, `Contains "${ORG_NAME}"`);

    // ── Screen 4: Waiting Display Screen ────────────────────────────────────
    console.log('\n--- Checking Screen 4: Waiting Display Screen ---');
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/waiting`, { waitUntil: 'networkidle0', timeout: 30000 });
    await sleep(2000);

    const waitingText = await page.evaluate(() => document.body.innerText);
    const waitingHasOrg = waitingText.includes(ORG_NAME);
    const waitingScreenshotPath = path.join(SCREENSHOT_DIR, '04_waiting_screen.png');
    const waitingArtifactPath = path.join(ARTIFACT_DIR, 'branding_waiting_screen.png');
    await page.screenshot({ path: waitingScreenshotPath, fullPage: true });
    fs.copyFileSync(waitingScreenshotPath, waitingArtifactPath);
    recordCheck('WAITING_SCREEN_BRANDING', waitingHasOrg, `Contains "${ORG_NAME}"`);

    // 4. Verify Production Database Integrity
    console.log('\n--- 4. Verifying Production Database Integrity ---');
    const prodSettingsAfter = (await prodPool.query('SELECT hospital_name FROM system_settings LIMIT 1')).rows[0];
    const prodUsersAfter = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
    const prodUntouched = prodSettingsAfter.hospital_name === prodSettingsBefore.hospital_name && prodUsersAfter === prodUsersBefore;
    recordCheck('PROD_DB_NAME_PRESERVED', prodUntouched, `Before: "${prodSettingsBefore.hospital_name}", After: "${prodSettingsAfter.hospital_name}"`);
    recordCheck('PROD_DB_USERS_PRESERVED', prodUsersAfter === prodUsersBefore, `Count: ${prodUsersAfter}`);

    await prodPool.end();

    console.log('\n' + '='.repeat(75));
    const allPassed = results.every(r => r.passed);
    console.log(`LIVE BROWSER BRANDING SUMMARY: ${results.filter(r => r.passed).length} PASSED, ${results.filter(r => !r.passed).length} FAILED (Total: ${results.length})`);
    console.log('='.repeat(75));

    if (!allPassed) {
      process.exit(1);
    }

  } finally {
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
    if (backendProc) {
      try { backendProc.kill(); } catch (_) {}
    }

    // Cleanup isolated DB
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
    } catch (_) {}
    process.exit(0);
  }
}

run().catch(err => {
  console.error('\n❌ ERROR:', err);
  process.exit(1);
});
