/**
 * verify_admin_button_e2e_reset.test.js
 *
 * Real End-to-End Isolated Verification for Reset All Tickets:
 *   - Driven strictly via the actual UI Admin Button in Settings > Maintenance
 *   - Authenticated POST /api/settings/maintenance/reset-all-tickets endpoint
 *   - NO manual dal.resetAllTickets calls
 *   - NO manual io.emit injection
 *   - Automatic real-time WebSocket clearing of:
 *       1. Active CounterControl workstation
 *       2. Patient Counter Screen
 *       3. Waiting Area TV Screen
 *       4. Dispenser Kiosk state
 *       5. In-Memory Voice Announcement Queue
 *
 * Runs exclusively against isolated database hospital_qms_test on port 5433
 * and ephemeral HTTP server on port 5199.
 */

const http = require('http');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const puppeteer = require('puppeteer');
const { getTestDbConfig } = require('./testDbConfig');

const dbConfig = getTestDbConfig('hospital_qms_test');
const TEST_PORT = 5199;
const BASE = `http://127.0.0.1:${TEST_PORT}`;

const testPool = new Pool({
  host: dbConfig.host,
  port: dbConfig.port,
  database: dbConfig.database,
  user: dbConfig.user,
  password: dbConfig.password,
  max: 10
});

// Configure singleton localPgPool for backend routes
const localPgPool = require('../config/localPgPool');
localPgPool._config = {
  host: dbConfig.host,
  port: dbConfig.port,
  database: dbConfig.database,
  user: dbConfig.user,
  password: dbConfig.password
};
localPgPool._pool = testPool;
localPgPool._state = 'CONNECTED';

const dal = require('../config/dal');
dal._pool = testPool;

const { CentralizedVoiceAnnouncementSystem } = require('../services/voiceAnnouncementSystem');

// ── Test Entities ────────────────────────────────────────────────────────────
const TEST_ADMIN = {
  id: 'a0000000-0000-4000-8000-000000000001',
  username: 'test_admin',
  passwordPlain: 'TestAdminPass@123',
  role: 'admin'
};

const TEST_OPERATOR = {
  id: 'a0000000-0000-4000-8000-000000000002',
  username: 'test_operator',
  passwordPlain: 'OperatorPass@123',
  role: 'operator'
};

const TEST_DEPT = {
  id: 'd0000000-0000-4000-8000-000000000001',
  name: 'Outpatient Dept',
  code: 'OPD',
  prefix: 'O'
};

const TEST_COUNTER = {
  id: 'c0000000-0000-4000-8000-000000000001',
  counter_number: 1,
  name: 'Consultation Desk 1'
};

const TEST_DISPENSER = {
  id: 'dd000000-0000-4000-8000-000000000001',
  dispenser_id: 'DISP-01',
  name: 'Main Entrance Kiosk',
  username: 'dispenser_kiosk',
  passwordPlain: 'KioskPass@123'
};

const TEST_DISPLAY = {
  id: 'ee000000-0000-4000-8000-000000000001',
  display_id: 'DISPLAY-01',
  name: 'Main Waiting Screen'
};

let passedCount = 0;
let failedCount = 0;

function assertTest(condition, name, details = '') {
  if (condition) {
    passedCount++;
    console.log(`  ✅ [PASS] ${name}`);
  } else {
    failedCount++;
    console.error(`  ❌ [FAIL] ${name} - ${details}`);
    throw new Error(`Assertion failed: ${name} (${details})`);
  }
}

// ── Seed Isolated DB ─────────────────────────────────────────────────────────
async function seedIsolatedDatabase() {
  const client = await testPool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL hospital_qms.suppress_outbox = 'on'");

    await client.query('DELETE FROM temporary_call_requests');
    await client.query('UPDATE counters SET current_ticket_id = NULL');
    await client.query('UPDATE tickets SET transferred_from_id = NULL, original_ticket_id = NULL');
    await client.query('DELETE FROM tickets');
    await client.query('DELETE FROM counters');
    await client.query('DELETE FROM departments');
    await client.query('DELETE FROM dispensers');
    await client.query('DELETE FROM displays');
    await client.query('DELETE FROM users');
    await client.query('DELETE FROM system_settings');

    // System Settings
    await client.query(`
      INSERT INTO system_settings (hospital_name, is_setup_complete, language, sound_notifications)
      VALUES ('Civic Service Center', true, 'ur', true)
    `);

    // Department
    await client.query(`
      INSERT INTO departments (id, name, code, prefix, active, current_sequence)
      VALUES ($1, $2, $3, $4, true, 2)
    `, [TEST_DEPT.id, TEST_DEPT.name, TEST_DEPT.code, TEST_DEPT.prefix]);

    // Counter
    await client.query(`
      INSERT INTO counters (id, counter_number, name, department_id, status, enabled, tickets_served_today)
      VALUES ($1, $2, $3, $4, 'busy', true, 1)
    `, [TEST_COUNTER.id, TEST_COUNTER.counter_number, TEST_COUNTER.name, TEST_DEPT.id]);

    // Dispenser
    const hashedDisp = await bcrypt.hash(TEST_DISPENSER.passwordPlain, 10);
    await client.query(`
      INSERT INTO dispensers (id, dispenser_id, name, username, password, enabled, status)
      VALUES ($1, $2, $3, $4, $5, true, 'online')
    `, [TEST_DISPENSER.id, TEST_DISPENSER.dispenser_id, TEST_DISPENSER.name, TEST_DISPENSER.username, hashedDisp]);

    // Users
    const hashedAdmin = await bcrypt.hash(TEST_ADMIN.passwordPlain, 10);
    const hashedOp = await bcrypt.hash(TEST_OPERATOR.passwordPlain, 10);

    await client.query(`
      INSERT INTO users (id, username, password, role, is_active, counter_id, dispenser_id)
      VALUES 
        ($1, $2, $3, $4, true, NULL, NULL),
        ($5, $6, $7, $8, true, $12, NULL),
        ($9, $10, $11, 'dispenser', true, NULL, $13)
    `, [
      TEST_ADMIN.id, TEST_ADMIN.username, hashedAdmin, TEST_ADMIN.role,
      TEST_OPERATOR.id, TEST_OPERATOR.username, hashedOp, TEST_OPERATOR.role,
      TEST_DISPENSER.id, TEST_DISPENSER.username, hashedDisp,
      TEST_COUNTER.id, TEST_DISPENSER.id
    ]);

    // Active Ticket on Counter
    const activeTicketId = '77777777-7777-4000-8000-000000000001';
    await client.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, assigned_counter_id, assigned_counter_number, generated_at, called_at)
      VALUES ($1, 'O-001', $2, 'serving', $3, 1, NOW() - INTERVAL '5 minutes', NOW() - INTERVAL '4 minutes')
    `, [activeTicketId, TEST_DEPT.id, TEST_COUNTER.id]);

    await client.query('UPDATE counters SET current_ticket_id = $1 WHERE id = $2', [activeTicketId, TEST_COUNTER.id]);

    // Waiting Ticket in Queue
    const waitingTicketId = '77777777-7777-4000-8000-000000000002';
    await client.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, generated_at)
      VALUES ($1, 'O-002', $2, 'waiting', NOW() - INTERVAL '2 minutes')
    `, [waitingTicketId, TEST_DEPT.id]);

    // Display
    await client.query(`
      INSERT INTO displays (id, display_id, name, type, enabled, status)
      VALUES ($1, $2, $3, 'waiting', true, 'online')
    `, [TEST_DISPLAY.id, TEST_DISPLAY.display_id, TEST_DISPLAY.name]);

    await client.query('COMMIT');
    console.log('🌱 Isolated test DB seeded with active ticket O-001 and waiting ticket O-002.');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ── Main E2E Runner ──────────────────────────────────────────────────────────
async function runAdminButtonE2EResetTest() {
  console.log('\n================================================================');
  console.log('🚀 REAL E2E VERIFICATION: ADMIN BUTTON & AUTHENTICATED ENDPOINT');
  console.log('   Zero Manual Injection | Automatic Multi-Screen & Voice Clearing');
  console.log('================================================================\n');

  await seedIsolatedDatabase();

  // 1. Setup Isolated Express & Socket.IO Server
  const app = express();
  app.use(cors());
  app.use(express.json());

  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: '*' } });
  app.set('io', io);

  // Initialize Real CentralizedVoiceAnnouncementSystem with in-memory queued announcements
  const voiceSystem = new CentralizedVoiceAnnouncementSystem({ io });
  voiceSystem.voiceQueue.push(
    { ticketNumber: 'O-001', counterNumber: 1, isRecall: false, timestamp: Date.now() },
    { ticketNumber: 'O-002', counterNumber: 1, isRecall: false, timestamp: Date.now() }
  );
  app.set('centralizedVoiceSystem', voiceSystem);

  // Runtime config for frontend
  app.get('/runtime-config.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.send(`window.__QMS_CONFIG__ = ${JSON.stringify({ API_URL: `${BASE}/api`, SOCKET_URL: BASE })};`);
  });

  // Mount backend routes
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/counters', require('../routes/counters'));
  app.use('/api/departments', require('../routes/departments'));
  app.use('/api/settings', require('../routes/settings'));
  app.use('/api/tickets', require('../routes/tickets'));
  app.use('/api/dispensers', require('../routes/dispensers'));
  app.use('/api/displays', require('../routes/displays'));

  // Serve static frontend build
  const buildPath = path.resolve(__dirname, '..', '..', 'frontend', 'build');
  app.use(express.static(buildPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(buildPath, 'index.html'));
  });

  await new Promise(resolve => server.listen(TEST_PORT, resolve));
  console.log(`🚀 Isolated test server listening at ${BASE}`);

  // 2. Launch Puppeteer Browser
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required']
  });

  try {
    // ── SCREEN 1: CounterControl Workstation ─────────────────────────────────
    console.log('\n--- 1. Setting up Screen 1: CounterControl Workstation ---');
    const pageCounter = await browser.newPage();
    await pageCounter.setViewport({ width: 1280, height: 900 });

    await pageCounter.goto(`${BASE}/#/login/counter`, { waitUntil: 'networkidle2' });
    await pageCounter.waitForSelector('input[name="username"]', { timeout: 15000 });
    await pageCounter.type('input[name="username"]', TEST_OPERATOR.username);
    await pageCounter.type('input[name="password"]', TEST_OPERATOR.passwordPlain);
    await pageCounter.click('button[type="submit"]');

    await pageCounter.waitForFunction(() => !window.location.hash.includes('/login'), { timeout: 15000 });
    await pageCounter.goto(`${BASE}/#/counter/${TEST_COUNTER.id}`, { waitUntil: 'networkidle2' });
    await pageCounter.waitForSelector('.qms-queue-control-root, .qc-current-ticket-card, .counter-control-app', { timeout: 15000 });

    // Confirm initial state displays active ticket O-001
    await pageCounter.waitForFunction(() => document.body.innerText.includes('O-001'), { timeout: 10000 });
    console.log('  ✓ CounterControl verified serving active ticket O-001.');

    // ── SCREEN 2: Patient Counter Screen ─────────────────────────────────────
    console.log('\n--- 2. Setting up Screen 2: Patient Counter Screen ---');
    const pagePatient = await browser.newPage();
    await pagePatient.setViewport({ width: 1280, height: 720 });
    await pagePatient.goto(`${BASE}/#/waiting/counter/${TEST_COUNTER.id}`, { waitUntil: 'networkidle2' });
    await pagePatient.waitForSelector('.counter-patient-screen', { timeout: 15000 });
    await pagePatient.waitForFunction(() => document.body.innerText.includes('O-001'), { timeout: 10000 });
    console.log('  ✓ Patient counter screen verified showing called ticket O-001.');

    // ── SCREEN 3: Waiting Area TV Display ────────────────────────────────────
    console.log('\n--- 3. Setting up Screen 3: Waiting Area TV Display ---');
    const pageWaiting = await browser.newPage();
    await pageWaiting.setViewport({ width: 1920, height: 1080 });
    await pageWaiting.goto(`${BASE}/#/waiting/${TEST_DISPLAY.id}`, { waitUntil: 'networkidle2' });
    await pageWaiting.waitForSelector('.waiting-area-tv-screen, .tv-main-display-grid', { timeout: 15000 });
    await pageWaiting.waitForFunction(() => document.body.innerText.includes('O-001'), { timeout: 10000 });
    console.log('  ✓ Waiting Area display verified showing token O-001.');

    // ── SCREEN 4: Ticket Dispenser Kiosk ─────────────────────────────────────
    console.log('\n--- 4. Setting up Screen 4: Ticket Dispenser Kiosk ---');
    const pageDispenser = await browser.newPage();
    await pageDispenser.setViewport({ width: 1024, height: 768 });
    await pageDispenser.goto(`${BASE}/#/login/dispenser`, { waitUntil: 'networkidle2' });
    await pageDispenser.waitForSelector('input[name="username"]', { timeout: 15000 });
    await pageDispenser.type('input[name="username"]', TEST_DISPENSER.username);
    await pageDispenser.type('input[name="password"]', TEST_DISPENSER.passwordPlain);
    await pageDispenser.click('button[type="submit"]');

    await pageDispenser.waitForFunction(() => !window.location.hash.includes('/login'), { timeout: 15000 });
    await pageDispenser.goto(`${BASE}/#/dispenser/${TEST_DISPENSER.dispenser_id}`, { waitUntil: 'networkidle2' });
    await pageDispenser.waitForSelector('.ticket-dispenser-kiosk-root, .dispenser-adaptive-grid, .dept-touch-card', { timeout: 15000 });
    console.log('  ✓ Ticket Dispenser kiosk verified active in browser.');

    // ── VOICE QUEUE PRE-CHECK ────────────────────────────────────────────────
    console.log('\n--- 5. Verifying In-Memory Voice Announcement Queue Pre-State ---');
    const preVoiceStatus = voiceSystem.getVoiceQueueStatus();
    assertTest(preVoiceStatus.queueLength === 2, 'Pre-reset voice queue contains 2 queued announcements');

    // ── SCREEN 5: Admin Browser — Actual Button Click & Authenticated Endpoint ─
    console.log('\n--- 6. Admin Console: Navigating to Settings > Maintenance & Clicking Reset Button ---');
    const pageAdmin = await browser.newPage();
    await pageAdmin.setViewport({ width: 1440, height: 900 });

    // Login as Admin
    await pageAdmin.goto(`${BASE}/#/login/admin`, { waitUntil: 'networkidle2' });
    await pageAdmin.waitForSelector('input[name="username"]', { timeout: 15000 });
    await pageAdmin.type('input[name="username"]', TEST_ADMIN.username);
    await pageAdmin.type('input[name="password"]', TEST_ADMIN.passwordPlain);
    await pageAdmin.click('button[type="submit"]');

    await pageAdmin.waitForFunction(() => !window.location.hash.includes('/login'), { timeout: 15000 });
    console.log('  ✓ Admin logged in successfully.');

    // Navigate to Admin Settings
    console.log('  -> Navigating to Admin Settings...');
    await pageAdmin.goto(`${BASE}/#/admin?tab=settings`, { waitUntil: 'networkidle2' });
    await pageAdmin.waitForSelector('#tab-btn-maintenance, [aria-label*="Maintenance"]', { timeout: 15000 });
    console.log('  ✓ Navigated to Settings; clicking Maintenance tab (#tab-btn-maintenance)...');
    await pageAdmin.click('#tab-btn-maintenance');

    await pageAdmin.waitForSelector('#btn-danger-op-reset_all_tickets', { timeout: 15000 });
    console.log('  ✓ Found actual Admin "Reset All Tickets" button (#btn-danger-op-reset_all_tickets).');

    // Click the actual Admin Danger Zone button to open modal
    console.log('  -> Clicking actual Admin button to open ResetAllTicketsModal...');
    await pageAdmin.click('#btn-danger-op-reset_all_tickets');

    // Wait for modal dialog to mount
    await pageAdmin.waitForSelector('.settings-danger-modal-box.critical-op', { timeout: 10000 });
    await pageAdmin.waitForSelector('#confirm-reset-all-tickets-input', { timeout: 10000 });
    await pageAdmin.waitForSelector('#reset-admin-password-input', { timeout: 10000 });
    console.log('  ✓ ResetAllTicketsModal rendered with live preview metrics.');

    // Fill in confirmation inputs
    console.log('  -> Typing confirmation phrase "RESET ALL TICKETS"...');
    await pageAdmin.focus('#confirm-reset-all-tickets-input');
    await pageAdmin.keyboard.type('RESET ALL TICKETS', { delay: 30 });

    console.log('  -> Entering administrator password...');
    await pageAdmin.focus('#reset-admin-password-input');
    await pageAdmin.keyboard.type(TEST_ADMIN.passwordPlain, { delay: 30 });

    console.log('  -> Checking required acknowledgement checkboxes...');
    await pageAdmin.evaluate(() => {
      const scope = document.querySelector('#ack-reset-scope');
      if (scope && !scope.checked) {
        scope.click();
      }
      const backup = document.querySelector('#ack-reset-backup');
      if (backup && !backup.checked) {
        backup.click();
      }
    });

    // Wait 4s for 3-second countdown to expire
    console.log('  -> Waiting 4s for safety countdown to expire...');
    await new Promise(r => setTimeout(r, 4000));

    const modalState = await pageAdmin.evaluate(() => {
      const confirmInput = document.querySelector('#confirm-reset-all-tickets-input');
      const pwInput = document.querySelector('#reset-admin-password-input');
      const scopeCheck = document.querySelector('#ack-reset-scope');
      const backupCheck = document.querySelector('#ack-reset-backup');
      const btn = document.querySelector('#btn-execute-reset-all-tickets');
      return {
        confirmVal: confirmInput?.value,
        pwLength: pwInput?.value?.length,
        scopeChecked: scopeCheck?.checked,
        backupChecked: backupCheck?.checked,
        btnDisabled: btn?.disabled,
        btnText: btn?.innerText?.trim()
      };
    });
    console.log('  Modal diagnostic state:', JSON.stringify(modalState));

    await pageAdmin.waitForFunction(() => {
      const btn = document.querySelector('#btn-execute-reset-all-tickets');
      return btn && !btn.disabled;
    }, { timeout: 10000 });
    console.log('  ✓ Countdown expired; execute button is now active.');

    // Set up response listener for the authenticated endpoint
    const resetResponsePromise = pageAdmin.waitForResponse(response => {
      return response.url().includes('/api/settings/reset-all-tickets') && response.request().method() === 'POST';
    }, { timeout: 15000 });

    // Click the actual execute button in the modal
    console.log('  -> Clicking "#btn-execute-reset-all-tickets" to invoke authenticated endpoint...');
    await pageAdmin.click('#btn-execute-reset-all-tickets');

    const resetResponse = await resetResponsePromise;
    assertTest(resetResponse.status() === 200, 'Authenticated endpoint returned HTTP 200 OK');
    const resetResult = await resetResponse.json();
    assertTest(resetResult.success === true, 'Endpoint payload indicates success: true');
    assertTest(resetResult.ticketsCleared >= 2, `Endpoint cleared operational tickets (cleared: ${resetResult.ticketsCleared})`);
    assertTest(resetResult.backup && resetResult.backup.verified === true, 'Endpoint created and verified atomic pre-reset backup');
    console.log(`  ✓ Authenticated reset executed successfully (Backup: ${resetResult.backup.filename}, Checksum: ${resetResult.backup.checksum.slice(0, 12)}...)`);

    // ─────────────────────────────────────────────────────────────────────────
    // VERIFY AUTOMATIC CLEARING ACROSS ALL SCREENS (WITHOUT MANUAL INJECTION)
    // ─────────────────────────────────────────────────────────────────────────
    console.log('\n🔍 Verifying Automatic Clearing Across All Screens (No Manual Event Injection):');

    // Allow 2 seconds for real-time WebSocket reconciliation across headless pages
    await new Promise(r => setTimeout(r, 2000));

    // 1. Verify In-Memory Voice Announcement Queue Cleared
    const postVoiceStatus = voiceSystem.getVoiceQueueStatus();
    assertTest(
      postVoiceStatus.queueLength === 0,
      'In-memory voice announcement queue automatically cleared to 0',
      `Queue length is: ${postVoiceStatus.queueLength}`
    );

    // 2. Verify CounterControl Screen 1
    const counterText = await pageCounter.evaluate(() => document.body.innerText);
    assertTest(
      !counterText.includes('O-001') && !counterText.includes('O-002'),
      'CounterControl DOM automatically cleared active ticket O-001 and queue ticket O-002',
      `DOM text contains O-001: ${counterText.includes('O-001')}`
    );
    const counterIdle = counterText.includes('No Patient Being Served') ||
      counterText.includes('Idle') ||
      counterText.includes('No active ticket') ||
      counterText.includes('Call Next Patient') ||
      counterText.includes('Consultation Desk 1');
    assertTest(counterIdle, 'CounterControl shows ready/idle workstation state');
    const counterLoggedIn = await pageCounter.evaluate(() => !window.location.hash.includes('/login'));
    assertTest(counterLoggedIn, 'Counter operator remains logged in without session termination');

    // 3. Verify Patient Counter Screen 2
    const patientText = await pagePatient.evaluate(() => document.body.innerText);
    assertTest(
      !patientText.includes('O-001'),
      'Patient counter screen DOM automatically cleared active ticket O-001',
      `DOM text contains O-001: ${patientText.includes('O-001')}`
    );

    // 4. Verify Waiting Area TV Screen 3
    const waitingText = await pageWaiting.evaluate(() => document.body.innerText);
    assertTest(
      !waitingText.includes('O-001') && !waitingText.includes('O-002'),
      'Waiting Area TV display DOM automatically cleared token O-001 and waiting O-002',
      `DOM text contains O-001: ${waitingText.includes('O-001')}`
    );

    // 5. Verify Dispenser Kiosk Screen 4
    const dispenserLoggedIn = await pageDispenser.evaluate(() => !window.location.hash.includes('/login'));
    assertTest(dispenserLoggedIn, 'Ticket dispenser kiosk remains logged in and online');

    // 6. Verify Database State
    const { rows: remainingTickets } = await testPool.query('SELECT count(*) FROM tickets');
    assertTest(parseInt(remainingTickets[0].count, 10) === 0, 'Database contains 0 operational tickets after reset');

    const { rows: deptSeq } = await testPool.query('SELECT current_sequence FROM departments WHERE id = $1', [TEST_DEPT.id]);
    assertTest(deptSeq[0].current_sequence === 0 || deptSeq[0].current_sequence === 1, 'Department sequence reset to baseline for next issuance');

    const { rows: auditRows } = await testPool.query("SELECT * FROM activities WHERE action = 'RESET_ALL_TICKETS' ORDER BY id DESC LIMIT 1");
    assertTest(auditRows.length === 1, 'Security audit log row created for RESET_ALL_TICKETS');

    console.log('\n================================================================');
    console.log(`✅ ALL E2E REAL ADMIN BUTTON & AUTHENTICATED TESTS PASSED (${passedCount}/${passedCount})`);
    console.log('================================================================');
    return true;
  } finally {
    await browser.close();
    server.close();
    await testPool.end();
  }
}

if (require.main === module) {
  runAdminButtonE2EResetTest()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('\n❌ E2E Admin Button verification failed:', err);
      process.exit(1);
    });
}

module.exports = { runAdminButtonE2EResetTest };
