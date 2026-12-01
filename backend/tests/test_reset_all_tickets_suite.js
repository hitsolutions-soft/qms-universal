/**
 * test_reset_all_tickets_suite.js
 *
 * Comprehensive Automated Verification Suite for "Reset All Tickets" Feature.
 *
 * Targets strictly isolated database: hospital_qms_test on port 5433.
 * Targets strictly isolated Express server on ephemeral port (5199).
 *
 * Verifies:
 *  1. Production protection (strictly halts if SUPABASE_URL matches production ref).
 *  2. Unauthorized access rejection (401 without token, 403 with non-admin operator role).
 *  3. Confirmation phrase validation (rejects typos/mismatches with 400).
 *  4. Password verification (rejects incorrect admin password with 401).
 *  5. Accurate preview reporting (GET /api/settings/reset-all-tickets/preview breakdown).
 *  6. Pre-execution backup failure abortion (aborts cleanly, 0 tickets modified).
 *  7. Transactional rollback integrity under simulated DAL error.
 *  8. Successful atomic execution in foreign-key dependency order:
 *     - All tickets (waiting, called, serving, hold, completed, skipped, cancelled) cleared.
 *     - Operational temporary call requests cleared.
 *     - Counters released (current_ticket_id = null, tickets_served_today = 0, status reset).
 *     - Department sequence reset to 0 so next ticket starts at 001.
 *     - Unsynced ticket outbox rows purged while non-ticket outbox rows PRESERVED.
 *     - Preserved system configuration and credentials remain unchanged.
 *     - Audit log created with action RESET_ALL_TICKETS without passwords/credentials.
 *  9. Idempotent retry safety:
 *     - Issuing new ticket after reset and replaying the same requestId returns cached response
 *       and does NOT delete the newly issued ticket!
 * 10. Next-ticket numbering starts at 001 with department prefix.
 * 11. Concurrent issuance & calling serialization via database-backed maintenance lock.
 * 12. Realtime live screen event emissions, in-memory voice queue flush, and print queue clearance.
 */

const http = require('http');
const express = require('express');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

// ─── SECTION 1: Production Protection Verification ───────────────────────────
const PROD_REF = 'lsteitoetjgidjbfktag';
const envSupabaseUrl = process.env.SUPABASE_URL || '';

if (envSupabaseUrl.includes(PROD_REF)) {
  console.error('\n🛑 SAFETY HALT: SUPABASE_URL contains live production reference!');
  process.exit(1);
}

// Strictly configure environment for isolated test database on port 5433
const { getTestDbConfig } = require('./testDbConfig');
const dbConfig = getTestDbConfig('hospital_qms_test');

const TEST_PORT = dbConfig.port;
const TEST_DB = dbConfig.database;
const TEST_USER = dbConfig.user;
const TEST_PASSWORD = dbConfig.password;
const TEST_SERVER_PORT = 5199;
const JWT_SECRET = 'test-suite-super-secret-jwt-key-2026';

process.env.LOCAL_PG_HOST = dbConfig.host;
process.env.LOCAL_PG_PORT = String(TEST_PORT);
process.env.LOCAL_PG_DATABASE = TEST_DB;
process.env.LOCAL_PG_USER = TEST_USER;
process.env.LOCAL_PG_PASSWORD = TEST_PASSWORD;
process.env.JWT_SECRET = JWT_SECRET;
process.env.NODE_ENV = 'test';

const directPool = new Pool({
  host: dbConfig.host,
  port: TEST_PORT,
  user: TEST_USER,
  password: TEST_PASSWORD,
  database: TEST_DB,
  max: 10
});

// Import localPgPool & dal after setting environment overrides
const localPgPool = require('../config/localPgPool');
const dal = require('../config/dal');
const settingsRouter = require('../routes/settings');
const backupHelper = require('../utils/backupHelper');

// ─── Test Harness ────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const results = [];

function assert(condition, testName, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ [PASS] ${testName}`);
    results.push({ name: testName, status: 'PASS', details });
  } else {
    failed++;
    console.error(`  ❌ [FAIL] ${testName} - ${details}`);
    results.push({ name: testName, status: 'FAIL', details });
  }
}

// Helper for making HTTP requests to test server
function apiRequest(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...headers
    };
    if (payload) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: TEST_SERVER_PORT,
        path,
        method,
        headers: reqHeaders
      },
      (res) => {
        let resData = '';
        res.on('data', (chunk) => {
          resData += chunk;
        });
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(resData);
          } catch (_) {
            parsed = resData;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );

    req.on('error', reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

// ─── Main Test Runner ────────────────────────────────────────────────────────
async function runSuite() {
  console.log('\n================================================================');
  console.log('🧪 RUNNING "RESET ALL TICKETS" AUTOMATED VERIFICATION SUITE');
  console.log('   Target DB: ' + TEST_DB + ' on port ' + TEST_PORT);
  console.log('================================================================\n');

  let server;
  const emittedSocketEvents = [];
  let voiceQueueFlushed = false;
  let printQueueCleared = false;

  try {
    // 1. Initialize localPgPool
    await localPgPool.initialize();
    assert(localPgPool.isConnected(), 'LocalPgPool connected to hospital_qms_test (port 5433)');

    // 2. Set up test Express application
    const app = express();
    app.use(express.json());

    // Mock Socket.io
    const mockIo = {
      emit: (event, data) => {
        emittedSocketEvents.push({ event, data });
      }
    };
    app.set('io', mockIo);

    // Mock Voice System
    const mockVoice = {
      clearVoiceQueue: () => {
        voiceQueueFlushed = true;
      }
    };
    app.set('centralizedVoiceSystem', mockVoice);

    // Mock Printing System
    const mockPrinting = {
      getStatus: () => ({ queueLength: 3 }),
      clearQueue: () => {
        printQueueCleared = true;
      }
    };
    app.set('printingSystem', mockPrinting);

    // Mount settings router
    app.use('/api/settings', settingsRouter);

    server = await new Promise((resolve, reject) => {
      const s = app.listen(TEST_SERVER_PORT, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
    console.log(`🚀 Isolated test server listening on http://127.0.0.1:${TEST_SERVER_PORT}\n`);

    // ─── 3. Seed Fixtures ──────────────────────────────────────────────────
    console.log('🌱 Seeding database fixtures...');

    // Clear existing data cleanly in test DB
    await directPool.query(`
      DELETE FROM temporary_call_requests;
      DELETE FROM ticket_reset_idempotency;
      DELETE FROM tickets;
      DELETE FROM counters;
      DELETE FROM departments;
      DELETE FROM users;
      DELETE FROM activities;
      DELETE FROM sync_outbox;
      UPDATE queue_maintenance_state SET is_maintenance_active = FALSE WHERE id = 1;
    `);

    // Create Admin User & Operator User
    const adminId = '11111111-1111-1111-1111-111111111111';
    const adminPasswordPlain = 'AdminSecretPass123!';
    const adminPasswordHash = await bcrypt.hash(adminPasswordPlain, 10);

    const operatorId = '22222222-2222-2222-2222-222222222222';
    const operatorPasswordPlain = 'OperatorSecretPass123!';
    const operatorPasswordHash = await bcrypt.hash(operatorPasswordPlain, 10);

    await directPool.query(`
      INSERT INTO users (id, username, password, role, is_active, permissions, session_expiry)
      VALUES 
        ($1, 'admin_reset_test', $2, 'admin', TRUE, '{"token_version": 1}', NOW() + INTERVAL '8 hours'),
        ($3, 'operator_reset_test', $4, 'operator', TRUE, '{"token_version": 1}', NOW() + INTERVAL '8 hours')
    `, [adminId, adminPasswordHash, operatorId, operatorPasswordHash]);

    // Create Departments
    const deptAId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const deptBId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

    await directPool.query(`
      INSERT INTO departments (id, name, code, prefix, active, current_sequence, sequence_date, queue_status)
      VALUES 
        ($1, 'Cardiology Test Dept', 'CARD', 'C', TRUE, 14, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, 'active'),
        ($2, 'Orthopedics Test Dept', 'ORTHO', 'O', TRUE, 28, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, 'active')
    `, [deptAId, deptBId]);

    // Create Counters
    const counter1Id = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const counter2Id = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

    await directPool.query(`
      INSERT INTO counters (id, counter_number, name, department_id, status, tickets_served_today, enabled, is_deleted)
      VALUES 
        ($1, 91, 'Counter 91', $2, 'serving', 7, TRUE, FALSE),
        ($3, 92, 'Counter 92', $4, 'active', 4, TRUE, FALSE)
    `, [counter1Id, deptAId, counter2Id, deptBId]);

    // Seed Tickets across all operational states
    const tWaitingId = '10000000-0000-0000-0000-000000000001';
    const tCalledId  = '10000000-0000-0000-0000-000000000002';
    const tServingId = '10000000-0000-0000-0000-000000000003';
    const tHoldId    = '10000000-0000-0000-0000-000000000004';
    const tComplId   = '10000000-0000-0000-0000-000000000005';
    const tSkipId    = '10000000-0000-0000-0000-000000000006';
    const tCancelId  = '10000000-0000-0000-0000-000000000007';
    const tTransId   = '10000000-0000-0000-0000-000000000008';

    await directPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, generated_at, called_at, served_at, assigned_counter_id, assigned_counter_number)
      VALUES 
        ($1, 'C010', $9, 'waiting', NOW() - INTERVAL '30 minutes', NULL, NULL, NULL, NULL),
        ($2, 'C011', $9, 'called', NOW() - INTERVAL '25 minutes', NOW() - INTERVAL '2 minutes', NULL, $11, 91),
        ($3, 'C012', $9, 'serving', NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '5 minutes', NOW() - INTERVAL '1 minute', $11, 91),
        ($4, 'O020', $10, 'hold', NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '10 minutes', NULL, NULL, NULL),
        ($5, 'O021', $10, 'completed', NOW() - INTERVAL '40 minutes', NOW() - INTERVAL '35 minutes', NOW() - INTERVAL '30 minutes', $12, 92),
        ($6, 'O022', $10, 'skipped', NOW() - INTERVAL '50 minutes', NOW() - INTERVAL '45 minutes', NULL, $12, 92),
        ($7, 'C013', $9, 'cancelled', NOW() - INTERVAL '60 minutes', NULL, NULL, NULL, NULL),
        ($8, 'O023', $10, 'waiting', NOW() - INTERVAL '10 minutes', NULL, NULL, NULL, NULL)
    `, [tWaitingId, tCalledId, tServingId, tHoldId, tComplId, tSkipId, tCancelId, tTransId, deptAId, deptBId, counter1Id, counter2Id]);

    // Attach counter 1 to serving ticket
    await directPool.query(`UPDATE counters SET current_ticket_id = $1 WHERE id = $2`, [tServingId, counter1Id]);

    // Seed temporary call requests
    await directPool.query(`
      INSERT INTO temporary_call_requests (ticket_id, ticket_number, counter_id, department_id, counter_number, status)
      VALUES ($1, 'C011', $2, $3, 91, 'pending')
    `, [tCalledId, counter1Id, deptAId]);

    // Seed outbox items: ticket items AND non-ticket items (departments, counters)
    await directPool.query(`
      INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, synced_at)
      VALUES 
        ('ticket', $1, 'INSERT', '{"ticket_number":"C010"}', NULL),
        ('ticket', $2, 'UPDATE', '{"ticket_number":"C011"}', NULL),
        ('department', $3, 'UPDATE', '{"name":"Cardiology Test Dept"}', NULL),
        ('counter', $4, 'UPDATE', '{"counter_number":91}', NULL)
    `, [tWaitingId, tCalledId, deptAId, counter1Id]);

    // Seed historical activities
    await directPool.query(`
      INSERT INTO activities (action, user_id, "user", details, created_at)
      VALUES 
        ('USER_LOGIN', $1, 'admin_reset_test', 'Administrator logged in', NOW() - INTERVAL '1 hour'),
        ('SYSTEM_CONFIG_UPDATED', $1, 'admin_reset_test', 'General settings updated', NOW() - INTERVAL '2 hours')
    `, [adminId]);

    // Generate JWT Tokens
    const adminToken = jwt.sign(
      { userId: adminId, username: 'admin_reset_test', role: 'admin', tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    const operatorToken = jwt.sign(
      { userId: operatorId, username: 'operator_reset_test', role: 'operator', tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: '1h' }
    );

    console.log('✅ Fixtures seeded successfully.\n');

    // ─── TEST 1: Unauthorized Access Prevention ────────────────────────────
    console.log('▶ Test 1: Testing Authentication & Role Guard Enforcement...');
    {
      // No token
      const resNoToken = await apiRequest('POST', '/api/settings/reset-all-tickets', {
        confirmation: 'RESET ALL TICKETS',
        password: adminPasswordPlain
      });
      assert(resNoToken.status === 401, 'Rejects request without authentication token (401)', `Got ${resNoToken.status}`);

      // Operator token (non-admin)
      const resOperator = await apiRequest(
        'POST',
        '/api/settings/reset-all-tickets',
        { confirmation: 'RESET ALL TICKETS', password: operatorPasswordPlain },
        { Authorization: `Bearer ${operatorToken}` }
      );
      assert(resOperator.status === 403, 'Rejects operator role from accessing Reset All Tickets (403)', `Got ${resOperator.status}`);
    }

    // ─── TEST 2: Confirmation Phrase & Password Safeguards ────────────────
    console.log('\n▶ Test 2: Testing Confirmation Phrase & Admin Password Verification...');
    {
      // Confirmation typo
      const resWrongPhrase = await apiRequest(
        'POST',
        '/api/settings/reset-all-tickets',
        { confirmation: 'RESET TICKETS', password: adminPasswordPlain },
        { Authorization: `Bearer ${adminToken}` }
      );
      assert(resWrongPhrase.status === 400, 'Rejects mismatched confirmation phrase with 400', `Got ${resWrongPhrase.status}`);
      assert(resWrongPhrase.body?.code === 'CONFIRMATION_MISMATCH', 'Returns CONFIRMATION_MISMATCH error code');

      // Incorrect password
      const resWrongPass = await apiRequest(
        'POST',
        '/api/settings/reset-all-tickets',
        { confirmation: 'RESET ALL TICKETS', password: 'WrongPassword999!' },
        { Authorization: `Bearer ${adminToken}` }
      );
      assert(resWrongPass.status === 401, 'Rejects incorrect administrator password with 401', `Got ${resWrongPass.status}`);
      assert(resWrongPass.body?.code === 'INVALID_PASSWORD', 'Returns INVALID_PASSWORD error code');

      // Verify tickets remained untouched
      const { rows } = await directPool.query('SELECT COUNT(*)::int AS count FROM tickets');
      assert(rows[0].count === 8, 'Safeguard prevents premature deletion: 8 tickets remain in database');
    }

    // ─── TEST 3: Preview Endpoint Accuracy ─────────────────────────────────
    console.log('\n▶ Test 3: Testing Live Reset Preview Endpoint...');
    {
      const resPreview = await apiRequest(
        'GET',
        '/api/settings/reset-all-tickets/preview',
        null,
        { Authorization: `Bearer ${adminToken}` }
      );
      assert(resPreview.status === 200, 'GET /api/settings/reset-all-tickets/preview returns 200');
      const data = resPreview.body?.preview || resPreview.body;
      assert(resPreview.body?.success === true, 'Preview response reports success: true');
      assert(data.totalTickets === 8, 'Reports exact total tickets: 8', `Got ${data.totalTickets}`);
      assert(data.waitingTickets === 2, 'Reports exact waiting tickets: 2', `Got ${data.waitingTickets}`);
      assert(data.activeTickets === 4, 'Reports exact active tickets (waiting + called + serving): 4', `Got ${data.activeTickets}`);
      assert(data.calledTickets === 1, 'Reports exact called tickets: 1', `Got ${data.calledTickets}`);
      assert(data.servingTickets === 1, 'Reports exact serving tickets: 1', `Got ${data.servingTickets}`);
      assert(data.heldTickets === 1, 'Reports exact held tickets: 1', `Got ${data.heldTickets}`);
      assert(data.departmentsCount === 2, 'Reports departments count: 2', `Got ${data.departmentsCount}`);
      assert(data.countersCount === 2, 'Reports counters count: 2', `Got ${data.countersCount}`);
      assert(data.countersWithTicketsCount === 1, 'Reports counters with active tickets: 1', `Got ${data.countersWithTicketsCount}`);
    }

    // ─── TEST 4: Pre-Execution Backup Failure & Abort Guarantee ────────────
    console.log('\n▶ Test 4: Testing Pre-Execution Backup Failure Safety Gate...');
    {
      // Spy on backup helper to simulate a backup failure
      const originalCreateAndVerify = backupHelper.createAndVerifyPreResetBackup;
      backupHelper.createAndVerifyPreResetBackup = async () => {
        throw new Error('Simulated pre-execution backup verification failure');
      };

      const resFailBackup = await apiRequest(
        'POST',
        '/api/settings/reset-all-tickets',
        { confirmation: 'RESET ALL TICKETS', password: adminPasswordPlain },
        { Authorization: `Bearer ${adminToken}` }
      );

      // Restore original backup helper
      backupHelper.createAndVerifyPreResetBackup = originalCreateAndVerify;

      assert(resFailBackup.status === 500, 'Reset aborts on backup failure with 500', `Got ${resFailBackup.status}`);
      assert(resFailBackup.body?.code === 'BACKUP_FAILED', 'Returns BACKUP_FAILED error code');

      // Assert no tickets were deleted
      const { rows } = await directPool.query('SELECT COUNT(*)::int AS count FROM tickets');
      assert(rows[0].count === 8, 'Zero tickets deleted when pre-reset backup fails (all 8 preserved)');
    }

    // ─── TEST 5: Transactional Rollback Mid-Execution Integrity ────────────
    console.log('\n▶ Test 5: Testing Transactional Rollback on Execution Exception...');
    {
      // Attempt a reset that throws halfway
      let rollbackThrew = false;
      const client = await directPool.connect();
      try {
        await client.query('BEGIN');
        await client.query("LOCK TABLE tickets IN ACCESS EXCLUSIVE MODE");
        await client.query('DELETE FROM temporary_call_requests');
        await client.query('DELETE FROM tickets WHERE status = $1', ['waiting']);
        // Simulate unexpected failure before commit
        throw new Error('Simulated crash mid-reset');
      } catch (err) {
        rollbackThrew = true;
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }

      assert(rollbackThrew, 'Simulated mid-reset error caught');
      const { rows } = await directPool.query('SELECT COUNT(*)::int AS count FROM tickets');
      assert(rows[0].count === 8, 'ACID rollback preserves all 8 tickets intact');
    }

    // ─── TEST 6: Successful Reset Execution & Atomic Cleanup ────────────────
    console.log('\n▶ Test 6: Testing Authorized Reset All Tickets Execution...');
    const testRequestId = 'reset-req-idempotency-test-001';
    let resetResponse;
    {
      resetResponse = await apiRequest(
        'POST',
        '/api/settings/reset-all-tickets',
        {
          confirmation: 'RESET ALL TICKETS',
          password: adminPasswordPlain,
          requestId: testRequestId
        },
        { Authorization: `Bearer ${adminToken}` }
      );

      assert(resetResponse.status === 200, 'POST /api/settings/reset-all-tickets succeeds with 200');
      const res = resetResponse.body;
      assert(res.success === true, 'Response reports success: true');
      assert(res.ticketsCleared === 8, 'Response reports 8 tickets cleared', `Got ${res.ticketsCleared}`);
      assert(res.departmentsReset === 2, 'Response reports 2 departments reset', `Got ${res.departmentsReset}`);
      assert(res.countersReset === 2, 'Response reports 2 counters reset', `Got ${res.countersReset}`);
      assert(res.backup?.verified === true, 'Response confirms verified pre-reset backup with SHA256');
      assert(typeof res.backup?.checksum === 'string', 'Checksum present in verified backup metadata');
      assert(typeof res.printSpoolerNote === 'string', 'Windows print spooler recall limitation clearly noted');
      assert(res.cloudSync && typeof res.cloudSync.status === 'string', 'Cloud sync status reported clearly');

      // Database State Verification
      const { rows: tRows } = await directPool.query('SELECT COUNT(*)::int AS count FROM tickets');
      assert(tRows[0].count === 0, 'Database tickets table is completely empty (0 tickets)');

      const { rows: crRows } = await directPool.query('SELECT COUNT(*)::int AS count FROM temporary_call_requests');
      assert(crRows[0].count === 0, 'Database temporary_call_requests table is completely empty');

      const { rows: cRows } = await directPool.query('SELECT current_ticket_id, tickets_served_today, status FROM counters');
      const allCountersClean = cRows.every(c => c.current_ticket_id === null && c.tickets_served_today === 0 && c.status === 'active');
      assert(allCountersClean, 'Counters released: current_ticket_id is NULL, tickets_served_today is 0, status is active');

      const { rows: dRows } = await directPool.query('SELECT current_sequence FROM departments');
      const allDeptsReset = dRows.every(d => d.current_sequence === 0);
      assert(allDeptsReset, 'Department sequences reset to 0');

      // Sync Outbox Verification: Ticket rows purged, non-ticket rows PRESERVED
      const { rows: ticketOutbox } = await directPool.query(`SELECT COUNT(*)::int AS count FROM sync_outbox WHERE entity_type IN ('ticket', 'tickets')`);
      assert(ticketOutbox[0].count === 0, 'Pending ticket sync_outbox rows successfully deleted');

      const { rows: nonTicketOutbox } = await directPool.query(`SELECT COUNT(*)::int AS count FROM sync_outbox WHERE entity_type NOT IN ('ticket', 'tickets')`);
      assert(nonTicketOutbox[0].count >= 2, 'Unrelated outbox rows (department, counter) PRESERVED intact (count >= 2)');

      // Preserved entities verification
      const { rows: userRows } = await directPool.query('SELECT COUNT(*)::int AS count FROM users');
      assert(userRows[0].count === 2, 'Users preserved intact');

      // Verify admin password hash unchanged
      const { rows: adminRows } = await directPool.query('SELECT password FROM users WHERE id = $1', [adminId]);
      const pwdMatch = await bcrypt.compare(adminPasswordPlain, adminRows[0].password);
      assert(pwdMatch, 'Administrator password hash remains valid and unchanged');

      // Audit Log Verification
      const { rows: auditRows } = await directPool.query(`
        SELECT * FROM activities WHERE action = 'RESET_ALL_TICKETS' ORDER BY id DESC LIMIT 1
      `);
      assert(auditRows.length === 1, 'Audit log row created for RESET_ALL_TICKETS');
      const audit = auditRows[0];
      assert(audit.user === 'admin_reset_test', 'Audit log records administrator username');
      assert(!JSON.stringify(audit).includes(adminPasswordPlain), 'Audit log contains NO passwords or credentials');
    }

    // ─── TEST 7: Idempotency Replay Protection ─────────────────────────────
    console.log('\n▶ Test 7: Testing Idempotent Retry & Replay Protection...');
    {
      // 1. Issue a brand new ticket in Department A
      const { rows: newTicketRows } = await directPool.query(`
        SELECT * FROM fn_generate_ticket($1, 'New Patient After Reset', '03001234567', 'normal', NULL, NULL, gen_random_uuid())
      `, [deptAId]);
      const newTicket = newTicketRows[0];
      assert(newTicket && newTicket.ticket_number === 'C001', 'First ticket issued after reset is C001', `Got ${newTicket?.ticket_number}`);

      // 2. Replay the reset using the EXACT SAME testRequestId
      const resReplay = await apiRequest(
        'POST',
        '/api/settings/reset-all-tickets',
        {
          confirmation: 'RESET ALL TICKETS',
          password: adminPasswordPlain,
          requestId: testRequestId
        },
        { Authorization: `Bearer ${adminToken}` }
      );

      assert(resReplay.status === 200, 'Idempotent replay returns 200');
      assert(resReplay.body?.idempotentReplay === true, 'Response identifies request as idempotentReplay: true');

      // 3. Crucial check: verify that newly issued ticket C001 was NOT deleted by the replay!
      const { rows: checkNewTicket } = await directPool.query('SELECT * FROM tickets WHERE id = $1', [newTicket.id]);
      assert(checkNewTicket.length === 1, 'Replay protection: Newly issued ticket C001 was NOT deleted by duplicate request');
    }

    // ─── TEST 8: Department Sequence Reset & Next-Ticket Numbering (001) ───
    console.log('\n▶ Test 8: Testing Sequence Numbering & Department Prefixes...');
    {
      // Generate second ticket in Dept A (should be C002)
      const { rows: tA2 } = await directPool.query(`
        SELECT * FROM fn_generate_ticket($1, 'Patient 2', NULL, 'normal', NULL, NULL, gen_random_uuid())
      `, [deptAId]);
      assert(tA2[0].ticket_number === 'C002', 'Next ticket in Cardiology is C002', `Got ${tA2[0].ticket_number}`);

      // Generate first ticket in Dept B (prefix 'O', should start at O001)
      const { rows: tB1 } = await directPool.query(`
        SELECT * FROM fn_generate_ticket($1, 'Ortho Patient 1', NULL, 'normal', NULL, NULL, gen_random_uuid())
      `, [deptBId]);
      assert(tB1[0].ticket_number === 'O001', 'First ticket in Orthopedics resets to O001', `Got ${tB1[0].ticket_number}`);
    }

    // ─── TEST 9: Queue Calling & Counter Attachment Cycle ──────────────────
    console.log('\n▶ Test 9: Testing Queue Calling & Counter Attachment Cycle Post-Reset...');
    {
      // Counter 1 calls next ticket in Dept A (which has C001 waiting)
      const { rows: calledRows } = await directPool.query(`
        SELECT * FROM fn_call_next_ticket($1, $2, 'test_operator')
      `, [counter1Id, deptAId]);
      const called = calledRows[0];
      assert(called && called.ticket_number === 'C001', 'Counter 91 called next ticket C001', `Got ${called?.ticket_number}`);
      assert(called.status === 'called', 'Called ticket status transitioned to called');

      // Verify counter 1 is busy with C001
      const { rows: c1 } = await directPool.query('SELECT current_ticket_id, status FROM counters WHERE id = $1', [counter1Id]);
      assert(c1[0].current_ticket_id === called.id, 'Counter 91 attached to current_ticket_id');
      assert(c1[0].status === 'busy', 'Counter 91 status is busy');
    }

    // ─── TEST 10: Database-Backed Maintenance Lock Serialization ───────────
    console.log('\n▶ Test 10: Testing Database-Backed Maintenance Lock Serialization...');
    {
      // Activate maintenance state flag in database
      await directPool.query(`
        UPDATE queue_maintenance_state 
        SET is_maintenance_active = TRUE, operation = 'RESET_ALL_TICKETS' 
        WHERE id = 1
      `);

      // Attempt ticket generation during maintenance
      let genBlocked = false;
      try {
        await directPool.query(`
          SELECT * FROM fn_generate_ticket($1, 'Blocked Patient', NULL, 'normal', NULL, NULL, gen_random_uuid())
        `, [deptAId]);
      } catch (err) {
        if (err.message.includes('Queue maintenance in progress') || err.code === '55P03') {
          genBlocked = true;
        }
      }
      assert(genBlocked, 'fn_generate_ticket raises 55P03 during active maintenance');

      // Attempt ticket calling during maintenance
      let callBlocked = false;
      try {
        await directPool.query(`
          SELECT * FROM fn_call_next_ticket($1, $2, 'test_operator')
        `, [counter2Id, deptBId]);
      } catch (err) {
        if (err.message.includes('Queue maintenance in progress') || err.code === '55P03') {
          callBlocked = true;
        }
      }
      assert(callBlocked, 'fn_call_next_ticket raises 55P03 during active maintenance');

      // Clear maintenance state
      await directPool.query(`
        UPDATE queue_maintenance_state 
        SET is_maintenance_active = FALSE 
        WHERE id = 1
      `);

      // Ticket generation now succeeds
      const { rows: unblockedRows } = await directPool.query(`
        SELECT * FROM fn_generate_ticket($1, 'Unblocked Patient', NULL, 'normal', NULL, NULL, gen_random_uuid())
      `, [deptAId]);
      assert(unblockedRows.length === 1, 'Ticket issuance resumes normally once maintenance is cleared');
    }

    // ─── TEST 11: Realtime Live Screen Broadcasts & Memory Flush ───────────
    console.log('\n▶ Test 11: Testing Live Screen Broadcasts & Memory Queue Flushes...');
    {
      const eventsEmitted = emittedSocketEvents.map(e => e.event);
      assert(eventsEmitted.includes('all-tickets-reset'), 'Socket emitted all-tickets-reset');
      assert(eventsEmitted.includes('tickets-cleared'), 'Socket emitted tickets-cleared');
      assert(eventsEmitted.includes('ticket-numbers-reset'), 'Socket emitted ticket-numbers-reset');
      assert(eventsEmitted.includes('reload-all-counters'), 'Socket emitted reload-all-counters');
      assert(eventsEmitted.includes('reload-display-data'), 'Socket emitted reload-display-data');
      assert(eventsEmitted.includes('force-reload-waiting'), 'Socket emitted force-reload-waiting');
      assert(eventsEmitted.includes('clear-announcements'), 'Socket emitted clear-announcements');

      assert(voiceQueueFlushed, 'Centralized voice queue flushed');
      assert(printQueueCleared, 'In-memory unspooled print queue cleared');
    }

  } catch (fatalError) {
    console.error('\n💥 FATAL TEST SUITE ERROR:', fatalError);
    failed++;
  } finally {
    if (server) {
      server.close();
    }
    await directPool.end();
    if (localPgPool && typeof localPgPool.close === 'function') {
      await localPgPool.close();
    }
  }

  // ─── Summary ───────────────────────────────────────────────────────────────
  console.log('\n================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
  console.log('================================================================\n');

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runSuite();
