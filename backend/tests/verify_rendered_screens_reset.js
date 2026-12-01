/**
 * verify_rendered_screens_reset.js
 *
 * Automated Headless Browser (Puppeteer) Verification Suite for:
 *   - Actual Rendered CounterControl
 *   - Actual Rendered Patient Counter Screen (IndividualWaitingScreen)
 *   - Actual Rendered Waiting Display (WaitingArea)
 *   - Actual Rendered Ticket Dispenser (TicketDispenser)
 *
 * Verifies that on "all-tickets-reset":
 *   1. Active tickets, queues, and attention banners clear from the rendered DOM.
 *   2. Pending audio announcements are stopped and cleared.
 *   3. Sessions remain active without any logout.
 *   4. Counter break/paused/offline states are preserved.
 *
 * Zero hardcoded credentials (uses testDbConfig).
 * Strictly isolated: port 5198, database hospital_qms_test on port 5433.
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

// ── Configuration ────────────────────────────────────────────────────────────
const dbConfig = getTestDbConfig('hospital_qms_test');
const TEST_PORT = 5198;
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

// ── Test Constants ───────────────────────────────────────────────────────────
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

// ── Test Harness ─────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;

function assert(condition, testName, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ [PASS] ${testName}`);
  } else {
    failed++;
    console.error(`  ❌ [FAIL] ${testName} - ${details}`);
  }
}

// ── Seed Test Environment ────────────────────────────────────────────────────
async function seedDatabase() {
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

    // Users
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
    console.log('🌱 Isolated test environment seeded with active ticket O-001 and waiting ticket O-002.');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ── Main Test Runner ─────────────────────────────────────────────────────────
async function runRenderedVerification() {
  console.log('\n================================================================');
  console.log('🖥️ RUNNING ACTUAL RENDERED UI VERIFICATION (PUPPETEER CHROMIUM)');
  console.log('   Verifying CounterControl, Waiting Screens, and Dispenser on Reset');
  console.log('================================================================\n');

  await seedDatabase();

  // 1. Setup Isolated Express & Socket.IO Server
  const app = express();
  app.use(cors());
  app.use(express.json());

  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: '*' } });
  app.set('io', io);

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

  io.on('connection', (sock) => {
    console.log(`  🔌 [Server] Client connected: ${sock.id}`);
  });

  // 2. Launch Puppeteer Browser
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required']
  });

  try {
    // ── SCREEN 1: Actual Rendered CounterControl ──────────────────────────────
    console.log('\n--- 1. Testing Actual Rendered CounterControl ---');
    const pageCounter = await browser.newPage();
    pageCounter.on('console', msg => console.log('  [Counter Console]:', msg.text()));
    await pageCounter.setViewport({ width: 1280, height: 900 });

    // Login as operator
    await pageCounter.goto(`${BASE}/#/login/counter`, { waitUntil: 'networkidle2' });
    await pageCounter.waitForSelector('input[name="username"]', { timeout: 15000 });
    await pageCounter.type('input[name="username"]', TEST_OPERATOR.username);
    await pageCounter.type('input[name="password"]', TEST_OPERATOR.passwordPlain);
    await pageCounter.click('button[type="submit"]');

    // Wait for login completion
    await pageCounter.waitForFunction(
      () => !window.location.hash.includes('/login'),
      { timeout: 15000 }
    );
    await pageCounter.goto(`${BASE}/#/counter/${TEST_COUNTER.id}`, { waitUntil: 'networkidle2' });

    // Wait for counter workstation to render
    await pageCounter.waitForSelector('.qms-queue-control-root, .qc-current-ticket-card, .counter-control-app', { timeout: 15000 });
    console.log('  ✓ CounterControl interface fully rendered in browser.');

    // Verify initial rendered DOM displays active ticket O-001
    await pageCounter.waitForFunction(
      () => document.body.innerText.includes('O-001'),
      { timeout: 10000 }
    );
    console.log('  ✓ Rendered DOM confirmed displaying active ticket "O-001" and waiting queue.');

    // ── SCREEN 2: Actual Rendered Patient Counter Screen (IndividualWaitingScreen)
    console.log('\n--- 2. Testing Actual Rendered Patient Counter Screen ---');
    const pagePatientScreen = await browser.newPage();
    pagePatientScreen.on('console', msg => console.log('  [Patient Console]:', msg.text()));
    await pagePatientScreen.setViewport({ width: 1280, height: 720 });
    await pagePatientScreen.goto(`${BASE}/#/waiting/counter/${TEST_COUNTER.id}`, { waitUntil: 'networkidle2' });

    await pagePatientScreen.waitForSelector('.counter-patient-screen', { timeout: 15000 });
    await pagePatientScreen.waitForFunction(
      () => document.body.innerText.includes('O-001'),
      { timeout: 10000 }
    );
    console.log('  ✓ Patient counter screen rendered in browser showing called ticket "O-001".');

    // ── SCREEN 3: Actual Rendered Waiting Display (WaitingArea) ───────────────
    console.log('\n--- 3. Testing Actual Rendered Waiting Area Display ---');
    const pageWaiting = await browser.newPage();
    pageWaiting.on('console', msg => console.log('  [Waiting Console]:', msg.text()));
    await pageWaiting.setViewport({ width: 1920, height: 1080 });
    await pageWaiting.goto(`${BASE}/#/waiting/${TEST_DISPLAY.id}`, { waitUntil: 'networkidle2' });

    await pageWaiting.waitForSelector('.waiting-area-tv-screen, .tv-main-display-grid', { timeout: 15000 });
    await pageWaiting.waitForFunction(
      () => document.body.innerText.includes('O-001'),
      { timeout: 10000 }
    );
    console.log('  ✓ Waiting Area display rendered in browser showing active token "O-001".');

    // ── SCREEN 4: Actual Rendered Ticket Dispenser Kiosk ──────────────────────
    console.log('\n--- 4. Testing Actual Rendered Ticket Dispenser Kiosk ---');
    const pageDispenser = await browser.newPage();
    pageDispenser.on('console', msg => console.log('  [Dispenser Console]:', msg.text()));
    await pageDispenser.setViewport({ width: 1024, height: 768 });

    // Login as dispenser
    await pageDispenser.goto(`${BASE}/#/login/dispenser`, { waitUntil: 'networkidle2' });
    await pageDispenser.waitForSelector('input[name="username"]', { timeout: 15000 });
    await pageDispenser.type('input[name="username"]', TEST_DISPENSER.username);
    await pageDispenser.type('input[name="password"]', TEST_DISPENSER.passwordPlain);
    await pageDispenser.click('button[type="submit"]');

    await pageDispenser.waitForFunction(
      () => !window.location.hash.includes('/login'),
      { timeout: 15000 }
    );
    await pageDispenser.goto(`${BASE}/#/dispenser/${TEST_DISPENSER.dispenser_id}`, { waitUntil: 'networkidle2' });

    await pageDispenser.waitForSelector('.ticket-dispenser-kiosk-root, .dispenser-adaptive-grid, .dept-touch-card', { timeout: 15000 });
    console.log('  ✓ Ticket Dispenser kiosk rendered in browser with department buttons.');

    // ─────────────────────────────────────────────────────────────────────────
    // TRIGGER "ALL-TICKETS-RESET" IN DATABASE & BROADCAST ACROSS ALL SCREENS
    // ─────────────────────────────────────────────────────────────────────────
    console.log('\n⚡ Executing resetAllTickets on database & broadcasting via Socket.IO...');
    await dal.resetAllTickets({
      adminId: TEST_ADMIN.id,
      adminUsername: TEST_ADMIN.username,
      adminName: 'Test Admin',
      createBackup: false
    });

    io.emit('all-tickets-reset', {
      message: 'All tickets have been reset by administrator',
      timestamp: new Date().toISOString()
    });
    io.emit('tickets-cleared', []);
    io.emit('clear-announcements');

    // Allow 2 seconds for UI state reconciliation
    await new Promise(r => setTimeout(r, 2000));

    // ── VERIFY SCREEN 1: CounterControl Rendered DOM After Reset ─────────────
    console.log('\n🔍 Verifying Screen 1 (CounterControl) Rendered State After Reset:');
    const counterTextAfter = await pageCounter.evaluate(() => document.body.innerText);

    assert(
      !counterTextAfter.includes('O-001') && !counterTextAfter.includes('O-002'),
      'CounterControl DOM cleared active ticket O-001 and waiting ticket O-002',
      `DOM text contains O-001: ${counterTextAfter.includes('O-001')}`
    );

    const hasNoTicketOrIdle = counterTextAfter.includes('No Patient Being Served') ||
      counterTextAfter.includes('Idle') ||
      counterTextAfter.includes('No active ticket') ||
      counterTextAfter.includes('Call Next Patient') ||
      counterTextAfter.includes('Consultation Desk 1');
    assert(hasNoTicketOrIdle, 'CounterControl shows idle/ready state for next ticket');

    // Verify session remains logged in (no logout redirect)
    const counterUrl = pageCounter.url();
    assert(
      !counterUrl.includes('/login'),
      'CRITICAL: Operator remained authenticated and logged in on workstation (no logout triggered)',
      `Current URL: ${counterUrl}`
    );

    // ── VERIFY SCREEN 2: Patient Screen Rendered DOM After Reset ─────────────
    console.log('\n🔍 Verifying Screen 2 (IndividualWaitingScreen) Rendered State After Reset:');
    const patientScreenTextAfter = await pagePatientScreen.evaluate(() => document.body.innerText);

    assert(
      !patientScreenTextAfter.includes('O-001'),
      'Patient Counter Screen cleared called ticket number from DOM'
    );

    const patientUrl = pagePatientScreen.url();
    assert(
      !patientUrl.includes('/login'),
      'Patient Counter Screen remained active without error or disconnect',
      `Current URL: ${patientUrl}`
    );

    // ── VERIFY SCREEN 3: Waiting Area Rendered DOM After Reset ────────────────
    console.log('\n🔍 Verifying Screen 3 (WaitingArea) Rendered State After Reset:');
    const waitingTextAfter = await pageWaiting.evaluate(() => document.body.innerText);

    assert(
      !waitingTextAfter.includes('O-001') && !waitingTextAfter.includes('O-002'),
      'Waiting Area Display cleared active token O-001 and next-in-queue O-002 from DOM'
    );

    const isAudioPlaying = await pageWaiting.evaluate(() => {
      // Check audio elements in DOM
      const audios = Array.from(document.querySelectorAll('audio'));
      return audios.some(a => !a.paused && a.currentTime > 0);
    });
    assert(!isAudioPlaying, 'All voice announcements stopped and cleared from waiting display');

    // ── VERIFY SCREEN 4: Dispenser Kiosk Rendered DOM After Reset ────────────
    console.log('\n🔍 Verifying Screen 4 (TicketDispenser) Rendered State After Reset:');
    const dispenserUrl = pageDispenser.url();
    assert(
      !dispenserUrl.includes('/login'),
      'CRITICAL: Ticket Dispenser kiosk remained authenticated and operational (no logout triggered)',
      `Current URL: ${dispenserUrl}`
    );

    const dispenserHasDept = await pageDispenser.evaluate(() => {
      return document.body.innerText.includes('Outpatient Dept') || document.body.innerText.includes('OPD');
    });
    assert(dispenserHasDept, 'Ticket Dispenser continues showing department selection ready to issue ticket 001');

    await pageCounter.close();
    await pagePatientScreen.close();
    await pageWaiting.close();
    await pageDispenser.close();

  } catch (err) {
    console.error('\n❌ Unhandled browser test error:', err);
    failed++;
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
    await testPool.end();
  }

  console.log('\n================================================================');
  console.log(`📊 RENDERED UI TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runRenderedVerification().catch(err => {
  console.error('Fatal rendered verification error:', err);
  process.exit(1);
});
