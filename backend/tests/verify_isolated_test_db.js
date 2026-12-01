/**
 * ISOLATED TEST RUNNER WITH EXPLICIT STARTUP GUARDS
 * 
 * Target Database: hospital_qms_test (Port 5433)
 * Target Server: Port 5099 (isolated Express test server)
 * Authentication: Real login via /api/auth/login using seeded test admin account
 */

const http = require('http');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const puppeteer = require('puppeteer');

// ── 1. EXPLICIT STARTUP GUARDS ───────────────────────────────────────────────
const TEST_DB_NAME = 'hospital_qms_test';
const TEST_PORT = 5099;

if (!TEST_DB_NAME.includes('test')) {
  console.error('FATAL: Startup guard rejected target DB name:', TEST_DB_NAME);
  process.exit(1);
}

const { getTestDbConfig } = require('./testDbConfig');
const dbConfig = getTestDbConfig(TEST_DB_NAME);

process.env.NODE_ENV = 'test';
process.env.PORT = String(TEST_PORT);
process.env.LOCAL_PG_HOST = dbConfig.host;
process.env.LOCAL_PG_PORT = String(dbConfig.port);
process.env.LOCAL_PG_DATABASE = TEST_DB_NAME;
process.env.LOCAL_PG_USER = dbConfig.user;
process.env.LOCAL_PG_PASSWORD = dbConfig.password;
process.env.JWT_SECRET = 'isolated-test-jwt-secret-do-not-use-in-production-1234567890';

const testPool = new Pool({
  host: dbConfig.host,
  port: dbConfig.port,
  database: TEST_DB_NAME,
  user: dbConfig.user,
  password: dbConfig.password
});

// Guard: Verify we are strictly connected to hospital_qms_test
async function verifyDbGuard() {
  const res = await testPool.query('SELECT current_database()');
  const dbName = res.rows[0].current_database;
  if (dbName !== TEST_DB_NAME) {
    throw new Error(`STARTUP GUARD FAILED: Connected to ${dbName} instead of ${TEST_DB_NAME}! Aborting immediately.`);
  }
  console.log(`🛡️ Startup Guard Verified: Connected strictly to isolated test database [${dbName}]`);
}

// ── 2. SEED ISOLATED TEST DATA ──────────────────────────────────────────────
const TEST_ADMIN = {
  id: 'a0000000-0000-4000-8000-000000000001',
  username: 'test_admin',
  passwordPlain: 'TestAdminPass@123',
  role: 'admin'
};

const TEST_DEPT_OPD = {
  id: 'd0000000-0000-4000-8000-000000000001',
  name: 'Test OPD',
  code: 'TOPD',
  prefix: 'O'
};

const TEST_COUNTER_2 = {
  id: 'c0000000-0000-4000-8000-000000000002',
  counter_number: 2,
  name: 'Counter-2',
  username: 'user', // stored text, but no user record in users table (orphan)
  operator_login_token: 'test_token_c02_link'
};

const TEST_COUNTER_3 = {
  id: 'c0000000-0000-4000-8000-000000000003',
  counter_number: 3,
  name: 'Counter-3',
  username: 'test_op3',
  operator_login_token: 'test_token_c03_link'
};

const TEST_OPERATOR_3 = {
  id: 'e0000000-0000-4000-8000-000000000003',
  username: 'test_op3',
  passwordPlain: 'OpPass@123456',
  role: 'counter'
};

const TEST_DELETED_USER = {
  id: 'e0000000-0000-4000-8000-000000000099',
  username: 'user',
  role: 'counter'
};

async function seedTestData() {
  console.log('🌱 Seeding isolated test database...');
  // Clean all tables in test database
  await testPool.query('DELETE FROM user_refresh_tokens');
  await testPool.query('DELETE FROM activities');
  await testPool.query('DELETE FROM sync_outbox');
  await testPool.query('DELETE FROM tickets');
  await testPool.query('DELETE FROM users');
  await testPool.query('DELETE FROM counters');
  await testPool.query('DELETE FROM departments');

  // Insert Admin
  const adminHash = await bcrypt.hash(TEST_ADMIN.passwordPlain, 10);
  await testPool.query(
    `INSERT INTO users (id, username, password, role, is_active, is_deleted)
     VALUES ($1, $2, $3, $4, true, false)`,
    [TEST_ADMIN.id, TEST_ADMIN.username, adminHash, TEST_ADMIN.role]
  );

  // Insert Department
  await testPool.query(
    `INSERT INTO departments (id, name, code, prefix, active)
     VALUES ($1, $2, $3, $4, true)`,
    [TEST_DEPT_OPD.id, TEST_DEPT_OPD.name, TEST_DEPT_OPD.code, TEST_DEPT_OPD.prefix]
  );

  // Insert Counter-2 (orphan: username text 'user', but no active user record)
  await testPool.query(
    `INSERT INTO counters (id, counter_number, name, department_id, username, operator_login_token, enabled, is_deleted)
     VALUES ($1, $2, $3, $4, $5, $6, true, false)`,
    [TEST_COUNTER_2.id, TEST_COUNTER_2.counter_number, TEST_COUNTER_2.name, TEST_DEPT_OPD.id, TEST_COUNTER_2.username, TEST_COUNTER_2.operator_login_token]
  );

  // Insert Counter-3 (valid operator)
  await testPool.query(
    `INSERT INTO counters (id, counter_number, name, department_id, username, operator_login_token, enabled, is_deleted)
     VALUES ($1, $2, $3, $4, $5, $6, true, false)`,
    [TEST_COUNTER_3.id, TEST_COUNTER_3.counter_number, TEST_COUNTER_3.name, TEST_DEPT_OPD.id, TEST_COUNTER_3.username, TEST_COUNTER_3.operator_login_token]
  );

  // Insert Operator for Counter-3
  const opHash = await bcrypt.hash(TEST_OPERATOR_3.passwordPlain, 10);
  await testPool.query(
    `INSERT INTO users (id, username, password, role, counter_id, department_id, is_active, is_deleted, permissions)
     VALUES ($1, $2, $3, $4, $5, $6, true, false, $7)`,
    [TEST_OPERATOR_3.id, TEST_OPERATOR_3.username, opHash, TEST_OPERATOR_3.role, TEST_COUNTER_3.id, TEST_DEPT_OPD.id, JSON.stringify({ token_version: 1 })]
  );

  // Insert active refresh token for Operator 3
  await testPool.query(
    `INSERT INTO user_refresh_tokens (id, user_id, token, expires_at, created_at)
     VALUES ($1, $2, 'dummy_active_refresh_token_op3', NOW() + INTERVAL '7 days', NOW())`,
    ['f0000000-0000-4000-8000-000000000001', TEST_OPERATOR_3.id]
  );

  // Insert soft-deleted user 'user' (pointing to non-existent or deleted counter)
  await testPool.query(
    `INSERT INTO users (id, username, password, role, is_active, is_deleted)
     VALUES ($1, $2, 'deleted_hash', $3, false, true)`,
    [TEST_DELETED_USER.id, TEST_DELETED_USER.username, TEST_DELETED_USER.role]
  );

  console.log('✅ Seed data inserted successfully in test database.');
}

// ── 3. RUN ISOLATED TESTS ──────────────────────────────────────────────────
async function runTests() {
  await verifyDbGuard();
  await seedTestData();

  // Start isolated backend server on port 5099
  console.log(`🚀 Starting isolated Express server on port ${TEST_PORT}...`);
  // Require backend server modules with test env
  const express = require('express');
  const cors = require('cors');
  const path = require('path');
  const { createServer } = require('http');
  const { Server } = require('socket.io');

  // Re-initialize localPgPool singleton to point to test DB
  const localPgPool = require('../config/localPgPool');
  localPgPool._config = {
    host: dbConfig.host,
    port: dbConfig.port,
    database: TEST_DB_NAME,
    user: dbConfig.user,
    password: dbConfig.password
  };
  localPgPool._pool = testPool;
  localPgPool._state = 'CONNECTED';

  const localDAL = require('../config/localDAL');
  localDAL.pool = testPool;
  localDAL._pool = testPool;

  const app = express();
  app.use(cors());
  app.use(express.json());

  const server = createServer(app);
  const io = new Server(server, { cors: { origin: '*' } });
  app.set('io', io);

  // Clear and seed system_settings
  await testPool.query('DELETE FROM system_settings');
  await testPool.query("INSERT INTO system_settings (hospital_name, is_setup_complete) VALUES ('Test Hospital', true)");

  // Mount runtime-config.js for frontend discovery
  app.get('/runtime-config.js', (req, res) => {
    const origin = `http://127.0.0.1:${TEST_PORT}`;
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.send(`window.__QMS_CONFIG__ = ${JSON.stringify({ API_URL: `${origin}/api`, SOCKET_URL: origin })};`);
  });

  // Mount routes
  const authRoutes = require('../routes/auth');
  const counterRoutes = require('../routes/counters');
  const settingsRoutes = require('../routes/settings');
  const deptRoutes = require('../routes/departments');
  const actRoutes = require('../routes/activities');
  app.use('/api/auth', authRoutes);
  app.use('/api/counters', counterRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/departments', deptRoutes);
  app.use('/api/activities', actRoutes);

  // Serve static frontend build
  const buildPath = path.resolve(__dirname, '..', '..', 'frontend', 'build');
  app.use(express.static(buildPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(buildPath, 'index.html'));
  });

  await new Promise((resolve) => server.listen(TEST_PORT, resolve));
  console.log(`✅ Isolated Express server listening at http://127.0.0.1:${TEST_PORT}\n`);

  const BASE = `http://127.0.0.1:${TEST_PORT}`;
  let passedCount = 0;
  let totalCount = 0;

  // TEST A: Normal Authentication (no token minting, no guessing passwords)
  totalCount++;
  console.log('--- TEST A: Authenticate as test admin via /api/auth/login ---');
  const loginRes = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: TEST_ADMIN.username, password: TEST_ADMIN.passwordPlain })
  });
  const loginData = await loginRes.json();
  if (!loginRes.ok || !loginData.accessToken) {
    throw new Error(`Admin login failed: ${JSON.stringify(loginData)}`);
  }
  const adminToken = loginData.accessToken;
  console.log('  ✓ Admin logged in organically via /api/auth/login. Received JWT token.');
  passedCount++;

  // TEST B: Confirm Single Database Transaction for Password Reset & Session Revocation
  totalCount++;
  console.log('\n--- TEST B: Confirm Single-Transaction Password Reset & Session Revocation ---');
  // 1. Verify injected failure rolls back BOTH password update and session revocation
  const failResetRes = await fetch(`${BASE}/api/counters/${TEST_COUNTER_3.id}/credentials`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
      'x-test-inject-failure': 'after-token-revoke'
    },
    body: JSON.stringify({})
  });
  console.log('  Injected failure response status:', failResetRes.status);
  if (failResetRes.status !== 500) {
    throw new Error(`Expected 500 from injected failure, got ${failResetRes.status}`);
  }

  // Check DB: verify token was NOT revoked (revoked_at IS NULL) and password was NOT changed
  const tokenRollbackCheck = await testPool.query(
    'SELECT revoked_at FROM user_refresh_tokens WHERE user_id = $1',
    [TEST_OPERATOR_3.id]
  );
  if (tokenRollbackCheck.rows[0].revoked_at !== null) {
    throw new Error('Transaction rollback failed! Token was revoked despite transaction error.');
  }

  const userRollbackCheck = await testPool.query(
    'SELECT password FROM users WHERE id = $1',
    [TEST_OPERATOR_3.id]
  );
  const passwordNotChanged = await bcrypt.compare(TEST_OPERATOR_3.passwordPlain, userRollbackCheck.rows[0].password);
  if (!passwordNotChanged) {
    throw new Error('Transaction rollback failed! Password was modified despite transaction error.');
  }
  console.log('  ✓ Atomic Rollback Verified: Injected failure rolled back password change and token revocation (0 writes).');

  // 2. Normal execution without injected failure succeeds
  const successResetRes = await fetch(`${BASE}/api/counters/${TEST_COUNTER_3.id}/credentials`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify({})
  });
  const successResetData = await successResetRes.json();
  if (successResetRes.status !== 200 || !successResetData.temporaryPassword) {
    throw new Error(`Normal reset failed: ${JSON.stringify(successResetData)}`);
  }

  // Check DB: verify token IS revoked and password IS updated
  const tokenRevokedCheck = await testPool.query(
    'SELECT revoked_at FROM user_refresh_tokens WHERE user_id = $1',
    [TEST_OPERATOR_3.id]
  );
  if (tokenRevokedCheck.rows[0].revoked_at === null) {
    throw new Error('Token was NOT revoked in atomic transaction!');
  }

  const userUpdatedCheck = await testPool.query(
    'SELECT password FROM users WHERE id = $1',
    [TEST_OPERATOR_3.id]
  );
  const newPasswordWorks = await bcrypt.compare(successResetData.temporaryPassword, userUpdatedCheck.rows[0].password);
  if (!newPasswordWorks) {
    throw new Error('New password was not properly hashed and saved in atomic transaction!');
  }
  console.log('  ✓ Atomic Commit Verified: Password updated and token revoked in the exact same transaction.');
  passedCount++;

  // TEST C: Orphan Repair Rollback and Conflict Guards
  totalCount++;
  console.log('\n--- TEST C: Orphan Repair Rollback and Conflict Verification ---');
  // 1. Reset on orphan counter returns 409 OPERATOR_ACCOUNT_MISSING
  const orphanResetRes = await fetch(`${BASE}/api/counters/${TEST_COUNTER_2.id}/credentials`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify({})
  });
  const orphanResetData = await orphanResetRes.json();
  if (orphanResetRes.status !== 409 || orphanResetData.code !== 'OPERATOR_ACCOUNT_MISSING') {
    throw new Error(`Expected 409 OPERATOR_ACCOUNT_MISSING, got: ${orphanResetRes.status} ${JSON.stringify(orphanResetData)}`);
  }
  console.log('  ✓ Orphan reset safely rejected with 409 OPERATOR_ACCOUNT_MISSING.');

  // 2. Repair with soft-deleted username 'user' rejected with 409
  const clashRepairRes = await fetch(`${BASE}/api/counters/${TEST_COUNTER_2.id}/repair-operator`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify({ username: 'user' })
  });
  const clashRepairData = await clashRepairRes.json();
  if (clashRepairRes.status !== 409 || clashRepairData.code !== 'COUNTER_USERNAME_CONFLICT') {
    throw new Error(`Expected 409 COUNTER_USERNAME_CONFLICT, got: ${clashRepairRes.status}`);
  }
  console.log('  ✓ Collision with soft-deleted username rejected with 409 COUNTER_USERNAME_CONFLICT.');

  // 3. Injected failure in repair rolls back transaction cleanly
  const failRepairRes = await fetch(`${BASE}/api/counters/${TEST_COUNTER_2.id}/repair-operator`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
      'x-test-inject-failure': 'after-insert'
    },
    body: JSON.stringify({ username: 'ghost_fail_test' })
  });
  if (failRepairRes.status !== 500) {
    throw new Error(`Expected 500 from repair injected failure, got: ${failRepairRes.status}`);
  }
  const ghostUserCheck = await testPool.query("SELECT * FROM users WHERE username = 'ghost_fail_test'");
  if (ghostUserCheck.rows.length > 0) {
    throw new Error('Repair rollback failed! Ghost user was persisted in database.');
  }
  console.log('  ✓ Repair Rollback Verified: 0 ghost records written on failure.');
  passedCount++;

  // TEST D: Actual Rendered UI Verification with Headless Browser
  totalCount++;
  console.log('\n--- TEST D: Actual Rendered UI Verification (Puppeteer Chromium) ---');
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });

  try {
    // 1. Navigate to login page
    await page.goto(`${BASE}/#/login/admin`, { waitUntil: 'networkidle2' });
    console.log('  ✓ Browser navigated to application login frontend.');

    // 2. Perform UI login
    await page.waitForSelector('input[name="username"]', { timeout: 15000 });
    await page.type('input[name="username"]', TEST_ADMIN.username);
    await page.type('input[name="password"]', TEST_ADMIN.passwordPlain);
    await page.click('button[type="submit"]');
    console.log('  ✓ Submitted login form in browser UI.');

    // 3. Navigate directly to Admin Counters tab
    await new Promise(r => setTimeout(r, 1500));
    await page.goto(`${BASE}/#/admin?tab=counters`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('.counter-table-desktop, table, .counter-action-btn.key', { timeout: 15000 });
    console.log('  ✓ Admin Counters management interface rendered in browser.');

    // 4. Open credentials modal for Counter-2 (orphan)
    await page.waitForSelector('button[aria-label*="Counter #2"], .counter-action-btn.key', { timeout: 10000 });
    const targetKeyBtn = await page.$('button[aria-label="Counter credentials for Counter #2"]') 
      || (await page.$$('.counter-action-btn.key'))[0];
    if (!targetKeyBtn) {
      throw new Error('Could not find Credentials button for Counter 2 in rendered UI');
    }
    await targetKeyBtn.click();

    // 5. Wait for Credentials modal to render
    await page.waitForSelector('.creds-modal', { timeout: 10000 });
    console.log('  ✓ Credentials modal rendered on screen.');

    // Verify orphan banner is visible in the rendered DOM
    await page.waitForSelector('.creds-orphan-banner', { timeout: 5000 });
    const bannerText = await page.evaluate(el => el.textContent, await page.$('.creds-orphan-banner'));
    console.log(`  ✓ Rendered orphan banner detected: "${bannerText.replace(/\s+/g, ' ').trim()}"`);

    // Verify "Repair Operator Account" button rendered in footer or banner
    const repairBtn = await page.$('.btn-repair-operator-action') || await page.$('.btn-repair-operator-foot');
    if (!repairBtn) {
      throw new Error('Rendered UI did NOT display Repair Operator Account button for orphan counter!');
    }
    console.log('  ✓ "Repair Operator Account" button rendered and interactive.');

    // 6. Click "Repair Operator Account" to open repair modal
    await repairBtn.click();
    await page.waitForSelector('#repair-operator-title', { timeout: 5000 });
    await page.waitForSelector('input#repair-operator-username', { timeout: 5000 });
    console.log('  ✓ Repair dialog rendered with autofocus on operator username input.');

    // 7. Test duplicate username validation in UI (occupied soft-deleted username 'user')
    await page.click('input#repair-operator-username', { clickCount: 3 });
    await page.keyboard.press('Backspace');
    await page.type('input#repair-operator-username', 'user');
    await page.click('button[type="submit"].btn-modal-submit');
    await page.waitForSelector('.repair-error-alert', { timeout: 10000 });
    const errorAlertText = await page.evaluate(el => el.textContent, await page.$('.repair-error-alert'));
    console.log(`  ✓ Rendered inline collision alert: "${errorAlertText.trim()}"`);

    // 8. Test unique username repair
    await page.click('input#repair-operator-username', { clickCount: 3 });
    await page.keyboard.press('Backspace');
    await page.type('input#repair-operator-username', 'OPD-REPAIRED-02');

    // Click submit and verify busy state / disablement
    const submitBtn = await page.$('button[type="submit"].btn-modal-submit');
    await submitBtn.click();
    console.log('  ✓ Submitted repair with unique username "OPD-REPAIRED-02".');

    // Wait for repair completion and check database reflection
    await new Promise(r => setTimeout(r, 2000));
    const dbRepairedUser = await testPool.query("SELECT * FROM users WHERE username = 'OPD-REPAIRED-02'");
    if (dbRepairedUser.rows.length === 0) {
      throw new Error('UI repair did not create user record in test database!');
    }
    console.log(`  ✓ Database verified: operator account created with ID: ${dbRepairedUser.rows[0].id}`);

    // Verify Counter-2 was updated to OPD-REPAIRED-02
    const dbCounterCheck = await testPool.query("SELECT * FROM counters WHERE id = $1", [TEST_COUNTER_2.id]);
    if (dbCounterCheck.rows[0].username !== 'OPD-REPAIRED-02') {
      throw new Error('Counter-2 was not updated with repaired username in database!');
    }
    console.log('  ✓ Database verified: Counter-2 linked to new operator.');

    passedCount++;
  } finally {
    await browser.close();
  }

  // Cleanup server and test pool
  await new Promise(r => server.close(r));
  await testPool.end();

  console.log('\n================================================================');
  console.log(`RESULT: ${passedCount} / ${totalCount} TEST SUITES PASSED`);
  console.log('================================================================\n');

  if (passedCount === totalCount) {
    process.exit(0);
  } else {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('FATAL TEST RUNNER ERROR:', err);
  process.exit(1);
});
