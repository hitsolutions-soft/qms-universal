/**
 * Real Database Integration Test: Ticket Transfer Concurrency & Idempotency
 *
 * Verifies against an isolated, disposable PostgreSQL database ('hospital_qms_test'):
 * 1. Preservation of ticket ID and printed ticket_number.
 * 2. Proper update of department_id and status='waiting'.
 * 3. Clearing of counter current_ticket_id.
 * 4. Idempotent retransmission handling with identical requestId.
 * 5. Concurrent transfer safety using separate concurrent database connections
 *    guaranteeing zero ticket duplication.
 */

const assert = require('assert');
const path = require('path');
const { Pool } = require('../backend/node_modules/pg');
const { setupIsolatedTestDatabase, teardownIsolatedTestDatabase } = require('./testDatabaseIsolation');
const { LocalDAL } = require('../backend/config/localDAL');
const localPgPool = require('../backend/config/localPgPool');

async function run() {
  console.log('===============================================================');
  console.log('  REAL POSTGRESQL INTEGRATION: TRANSFER CONCURRENCY & IDEMPOTENCY');
  console.log('===============================================================');

  // 1. Setup disposable database
  const ctx = await setupIsolatedTestDatabase();
  console.log(`\n1. Connected to disposable test database: ${ctx.testDbName}`);

  // Initialize pool against test database
  await localPgPool.initialize();
  const pool = localPgPool.getPool();

  const dal = new LocalDAL();

  try {
    // 2. Seed departments
    const deptSrcId = '11111111-1111-4111-8111-111111111111';
    const deptDstId = '22222222-2222-4222-8222-222222222222';
    const counterId = '33333333-3333-4333-8333-333333333333';

    await pool.query(`
      INSERT INTO departments (id, name, code, prefix, active)
      VALUES 
        ('${deptSrcId}', 'Attestation Department', 'ATT', 'ATT', TRUE),
        ('${deptDstId}', 'Equivalence Department', 'EQU', 'EQU', TRUE)
      ON CONFLICT (id) DO UPDATE SET active = TRUE;
    `);

    // Seed Counter
    await pool.query(`
      INSERT INTO counters (id, counter_number, name, department_id, status, enabled, is_deleted)
      VALUES ('${counterId}', 1, 'Counter 1', '${deptSrcId}', 'active', TRUE, FALSE)
      ON CONFLICT (id) DO NOTHING;
    `);

    // --------------------------------------------------------------------------
    // Test Part A: Single Transfer - Identity & Field Retention
    // --------------------------------------------------------------------------
    console.log('\n2. Executing Test A: Single Transfer Identity & Field Retention...');
    const ticketId1 = '44444444-4444-4444-8444-444444444441';
    const ticketNumber1 = 'ATT-101';

    await pool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, assigned_counter_id, assigned_counter_number, status, called_at, served_at)
      VALUES ('${ticketId1}', '${ticketNumber1}', '${deptSrcId}', '${counterId}', 1, 'serving', NOW(), NOW());
    `);
    await pool.query(`UPDATE counters SET current_ticket_id = '${ticketId1}', status = 'serving' WHERE id = '${counterId}';`);

    const transferRes1 = await dal.transferTicket(counterId, deptDstId, 'test_operator', 'req-idemp-101');
    const transferredTicket = transferRes1.newTicket || transferRes1.ticket;

    assert.strictEqual(transferredTicket.id, ticketId1, 'Ticket ID must be strictly preserved');
    assert.strictEqual(transferredTicket.ticket_number, ticketNumber1, 'Printed ticket number must be strictly retained');
    assert.strictEqual(transferredTicket.department_id, deptDstId, 'Department ID must be updated to destination department');
    assert.strictEqual(transferredTicket.status, 'waiting', 'Transferred ticket status must be reset to waiting');
    console.log('   ✅ Ticket ID preserved:', transferredTicket.id);
    console.log('   ✅ Printed Number retained:', transferredTicket.ticket_number);
    console.log('   ✅ Destination department updated:', transferredTicket.department_id);
    console.log('   ✅ Ticket status set to:', transferredTicket.status);

    const { rows: counterRowsAfter1 } = await pool.query('SELECT current_ticket_id, status FROM counters WHERE id = $1', [counterId]);
    assert.strictEqual(counterRowsAfter1[0].current_ticket_id, null, 'Counter current_ticket_id must be cleared');
    console.log('   ✅ Counter current_ticket_id cleared to NULL');

    // --------------------------------------------------------------------------
    // Test Part B: Idempotency with Identical Request ID
    // --------------------------------------------------------------------------
    console.log('\n3. Executing Test B: Idempotent Retransmission with Identical Request ID...');
    const retryRes = await dal.transferTicket(counterId, deptDstId, 'test_operator', 'req-idemp-101');
    assert.strictEqual(retryRes.idempotent, true, 'Subsequent call with identical requestId must return idempotent: true');
    assert.strictEqual(retryRes.newTicket.id, ticketId1, 'Idempotent response must return the same ticket');
    console.log('   ✅ Idempotent retry returned successfully without error or duplication');

    // --------------------------------------------------------------------------
    // Test Part C: Concurrent Transfer Race across Separate Pool Connections
    // --------------------------------------------------------------------------
    console.log('\n4. Executing Test C: Concurrent Transfer Race with Separate Database Connections...');
    const ticketId2 = '44444444-4444-4444-8444-444444444442';
    const ticketNumber2 = 'ATT-102';

    // Seed ticket 2 at counter
    await pool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, assigned_counter_id, assigned_counter_number, status, called_at, served_at)
      VALUES ('${ticketId2}', '${ticketNumber2}', '${deptSrcId}', '${counterId}', 1, 'serving', NOW(), NOW());
    `);
    await pool.query(`UPDATE counters SET current_ticket_id = '${ticketId2}', status = 'serving' WHERE id = '${counterId}';`);

    // Instantiate two distinct DAL instances simulating separate worker requests
    const dalClient1 = new LocalDAL();
    const dalClient2 = new LocalDAL();

    // Fire both transfer requests simultaneously
    const [p1, p2] = await Promise.allSettled([
      dalClient1.transferTicket(counterId, deptDstId, 'operator_alpha', 'req-concurrent-A'),
      dalClient2.transferTicket(counterId, deptDstId, 'operator_beta', 'req-concurrent-B')
    ]);

    const successes = [p1, p2].filter(p => p.status === 'fulfilled');
    const failures = [p1, p2].filter(p => p.status === 'rejected');

    assert.strictEqual(successes.length, 1, `Expected exactly 1 transfer request to succeed, got ${successes.length}`);
    assert.strictEqual(failures.length, 1, `Expected exactly 1 transfer request to fail, got ${failures.length}`);
    assert.ok(
      failures[0].reason.message.includes('No active ticket to transfer on this counter') ||
      failures[0].reason.message.includes('Queue maintenance in progress'),
      `Failure message should indicate no active ticket or lock hold: ${failures[0].reason.message}`
    );
    console.log(`   ✅ Concurrent Winner: Request committed successfully (${successes[0].value.newTicket.ticket_number})`);
    console.log(`   ✅ Concurrent Loser cleanly rejected: "${failures[0].reason.message}"`);

    // Verify database state: exactly 1 ticket exists with ticketNumber2, status='waiting'
    const { rows: ticketCountRows } = await pool.query('SELECT COUNT(*)::int AS count FROM tickets WHERE ticket_number = $1', [ticketNumber2]);
    assert.strictEqual(ticketCountRows[0].count, 1, 'Zero duplicate tickets must be created');

    const { rows: activityCountRows } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM activities WHERE ticket_id = $1 AND action = 'TICKET_TRANSFERRED'",
      [ticketId2]
    );
    assert.strictEqual(activityCountRows[0].count, 1, 'Exactly 1 audit activity record must be logged');
    console.log('   ✅ Verified DB state: Exactly 1 ticket and 1 transfer activity record exist.');

    console.log('\n===============================================================');
    console.log('🎉 REAL POSTGRESQL TRANSFER CONCURRENCY TEST PASSED (100%)');
    console.log('===============================================================');
  } finally {
    await localPgPool.close();
    await teardownIsolatedTestDatabase(ctx);
  }
}

run().catch(err => {
  console.error('\n❌ Test failed with error:', err);
  process.exit(1);
});
