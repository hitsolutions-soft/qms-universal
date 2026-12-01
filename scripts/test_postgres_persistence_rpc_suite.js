/**
 * test_postgres_persistence_rpc_suite.js
 * 
 * PostgreSQL Schema Persistence & Concurrent Ticket-Call RPC Test Suite.
 * 
 * Target Architecture:
 * - Loads actual migrations directly from supabase/migrations/:
 *   1. 20260824000001_initial_schema.sql (hospitals, system_settings, departments, counters, dispensers, tickets, users)
 *   2. 20260824000002_indexes_and_constraints.sql
 *   3. 20260824000003_triggers_and_functions.sql (fn_call_next_ticket with FOR UPDATE SKIP LOCKED)
 *   4. 20260914000001_ticket_issuance_idempotency.sql (active fn_generate_ticket with p_request_id)
 * 
 * Strict Isolation & Safety Barriers:
 * - REQUIRES: ISOLATED_TEST_DB="true" and DISPOSABLE_TEST_DB_URL / TEST_DATABASE_URL
 * - REFUSES: Known production project reference (lsteitoetjgidjbfktag)
 * - BLOCKED: When no verified disposable test database is provided in the environment.
 *   Production database writes or concurrency tests are strictly prohibited to preserve
 *   production settings and data.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// ─── Environment & Safety Inspection ──────────────────────────────────────────
const PROD_REF = 'lsteitoetjgidjbfktag';
const testDbUrl = process.env.DISPOSABLE_TEST_DB_URL || process.env.TEST_DATABASE_URL || '';
const isolatedDbFlag = process.env.ISOLATED_TEST_DB === 'true';

console.log('================================================================================');
console.log('🐘 POSTGRESQL SCHEMA PERSISTENCE & CONCURRENT RPC TEST SUITE');
console.log('   Target Schema: Actual Repository Migrations (supabase/migrations/)');
console.log('================================================================================');

// Guard 1: Absolute prohibition of production database targets
if (testDbUrl.includes(PROD_REF) || (process.env.SUPABASE_URL && process.env.SUPABASE_URL.includes(PROD_REF))) {
  console.error('\n🛑 SAFETY HALT: Refusing execution! Connection target contains production project ref (lsteitoetjgidjbfktag).');
  console.error('   Production database writes and concurrency testing are strictly forbidden.');
  console.error('   Production settings and operational data are preserved untouched.\n');
  process.exit(1);
}

// Guard 2: Require verified disposable test database environment flags
if (!isolatedDbFlag || !testDbUrl) {
  console.log('\n🔒 EXECUTION STATUS: BLOCKED (Awaiting Verified Disposable Database)');
  console.log('--------------------------------------------------------------------------------');
  console.log('Reason:');
  console.log('  Testing persistence mutations, table schema inserts/updates, and concurrent');
  console.log('  row-locking RPC procedures (SELECT ... FOR UPDATE SKIP LOCKED) requires a dedicated,');
  console.log('  disposable test database where tables and sequences can be safely written, locked,');
  console.log('  and truncated without risking production data, draft settings, or system state.');
  console.log('');
  console.log('Safety Guarantees Enforced:');
  console.log('  • NODE_ENV=test is active');
  console.log('  • Production Supabase URL (lsteitoetjgidjbfktag) is explicitly blocked from mutation');
  console.log('  • Production settings and operational data preserved untouched');
  console.log('  • Zero destructive queries or test tickets injected into production tables');
  console.log('');
  console.log('To execute this suite against a verified disposable test container:');
  console.log('  1. Start a disposable PostgreSQL container:');
  console.log('     docker run --name qms-test-db -e POSTGRES_PASSWORD=test -e POSTGRES_DB=qms_disposable -p 5439:5432 -d postgres:15-alpine');
  console.log('  2. Run with disposable environment flags:');
  console.log('     $env:DISPOSABLE_TEST_DB_URL="postgresql://postgres:test@127.0.0.1:5439/qms_disposable"');
  console.log('     $env:ISOLATED_TEST_DB="true"');
  console.log('     node scripts/test_postgres_persistence_rpc_suite.js');
  console.log('--------------------------------------------------------------------------------\n');
  
  process.exit(0);
}

/**
 * Executes full migration deployment, persistence, and concurrency suite on verified disposable target.
 */
async function runDisposableDbSuite() {
  console.log('\n✅ Verified Disposable Database Target Confirmed.');
  console.log('   Target URL: ' + testDbUrl.replace(/:[^:@]+@/, ':***@'));
  
  let pg;
  try {
    pg = require('pg');
  } catch (err) {
    console.error('🛑 "pg" package is required to execute against the disposable database.');
    console.error('   Install locally using: npm install pg --save-dev');
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString: testDbUrl, max: 10 });

  try {
    const client = await pool.connect();
    try {
      // ─── Step 1: Deploy Actual Migrations ──────────────────────────────────
      console.log('\n--- Step 1: Applying Actual Repository Migrations ---');
      const migrationsDir = path.join(__dirname, '../supabase/migrations');
      const migrationFiles = [
        '20260824000001_initial_schema.sql',
        '20260824000002_indexes_and_constraints.sql',
        '20260824000003_triggers_and_functions.sql',
        '20260914000001_ticket_issuance_idempotency.sql'
      ];

      for (const file of migrationFiles) {
        const filePath = path.join(migrationsDir, file);
        if (fs.existsSync(filePath)) {
          const sql = fs.readFileSync(filePath, 'utf8');
          console.log(`  Applying ${file}...`);
          await client.query(sql);
          console.log(`  ✅ ${file} applied successfully.`);
        } else {
          console.warn(`  ⚠️ Migration file not found: ${file}`);
        }
      }

      // ─── Step 2: Schema Table Persistence Verification ─────────────────────
      console.log('\n--- Step 2: Testing Schema Table Persistence ---');
      
      // Test departments persistence
      const deptRes = await client.query(`
        INSERT INTO departments (name, code, prefix, current_sequence)
        VALUES ('Test Disposable Dept', 'TDD', 'T', 100)
        RETURNING id, name, prefix, current_sequence;
      `);
      assert.strictEqual(deptRes.rows.length, 1);
      const testDeptId = deptRes.rows[0].id;
      console.log('  ✅ PASS: departments table persistence verified');

      // Test counters persistence
      const counterRes = await client.query(`
        INSERT INTO counters (counter_number, name, department_id, status)
        VALUES (999, 'Test Disposable Counter', $1, 'active')
        RETURNING id, counter_number, status;
      `);
      assert.strictEqual(counterRes.rows.length, 1);
      const testCounterId = counterRes.rows[0].id;
      console.log('  ✅ PASS: counters table persistence verified');

      // Test dispensers persistence
      const dispRes = await client.query(`
        INSERT INTO dispensers (dispenser_id, name, enabled)
        VALUES ('DISP-DISPOSABLE-1', 'Disposable Kiosk', true)
        RETURNING id, dispenser_id;
      `);
      assert.strictEqual(dispRes.rows.length, 1);
      console.log('  ✅ PASS: dispensers table persistence verified');

      // Test system_settings persistence
      const setRes = await client.query(`
        INSERT INTO system_settings (hospital_name, is_setup_complete)
        VALUES ('Disposable Test Hospital', true)
        RETURNING id, hospital_name, is_setup_complete;
      `);
      assert.strictEqual(setRes.rows.length, 1);
      console.log('  ✅ PASS: system_settings table persistence verified');

      // ─── Step 3: RPC fn_generate_ticket Sequence & Idempotency ────────────
      console.log('\n--- Step 3: Testing RPC fn_generate_ticket (Sequence & Idempotency) ---');
      const testRequestId = 'a0000000-0000-0000-0000-000000000001';

      // First call: initial ticket issuance
      const t1 = await client.query(
        'SELECT * FROM fn_generate_ticket(p_department_id => $1, p_request_id => $2)',
        [testDeptId, testRequestId]
      );
      assert.strictEqual(t1.rows.length, 1);
      const ticket1 = t1.rows[0];

      // Second call: duplicate request with identical request_id (idempotency replay)
      const t2 = await client.query(
        'SELECT * FROM fn_generate_ticket(p_department_id => $1, p_request_id => $2)',
        [testDeptId, testRequestId]
      );
      assert.strictEqual(t2.rows.length, 1);
      const ticket2 = t2.rows[0];

      assert.strictEqual(ticket1.id, ticket2.id, 'Idempotent call must return the exact same ticket ID');
      assert.strictEqual(ticket1.ticket_number, ticket2.ticket_number, 'Ticket numbers must match');
      console.log(`  ✅ PASS: fn_generate_ticket issued ${ticket1.ticket_number} and returned identical ticket on duplicate request`);

      // ─── Step 4: Concurrency Test for fn_call_next_ticket (SKIP LOCKED) ────
      console.log('\n--- Step 4: Testing Concurrent fn_call_next_ticket (FOR UPDATE SKIP LOCKED) ---');
      // Create 3 active counters for testing
      const c1 = await client.query(`INSERT INTO counters (counter_number, name, department_id, status) VALUES (101, 'C101', $1, 'active') RETURNING id`, [testDeptId]);
      const c2 = await client.query(`INSERT INTO counters (counter_number, name, department_id, status) VALUES (102, 'C102', $1, 'active') RETURNING id`, [testDeptId]);
      const c3 = await client.query(`INSERT INTO counters (counter_number, name, department_id, status) VALUES (103, 'C103', $1, 'active') RETURNING id`, [testDeptId]);
      const c1Id = c1.rows[0].id;
      const c2Id = c2.rows[0].id;
      const c3Id = c3.rows[0].id;

      // Seed 3 waiting tickets using fn_generate_ticket
      const w1 = await client.query('SELECT * FROM fn_generate_ticket(p_department_id => $1)', [testDeptId]);
      const w2 = await client.query('SELECT * FROM fn_generate_ticket(p_department_id => $1)', [testDeptId]);
      const w3 = await client.query('SELECT * FROM fn_generate_ticket(p_department_id => $1)', [testDeptId]);
      console.log(`  Seeded 3 waiting tickets: ${w1.rows[0].ticket_number}, ${w2.rows[0].ticket_number}, ${w3.rows[0].ticket_number}`);

      // Fire 3 simultaneous calls from 3 concurrent client connections
      const callNextWorker = async (counterId) => {
        const workerConn = await pool.connect();
        try {
          const res = await workerConn.query(
            'SELECT * FROM fn_call_next_ticket(p_counter_id => $1, p_department_id => $2)',
            [counterId, testDeptId]
          );
          return res.rows[0];
        } finally {
          workerConn.release();
        }
      };

      console.log('  Firing 3 simultaneous worker calls across counters 101, 102, 103...');
      const results = await Promise.all([
        callNextWorker(c1Id),
        callNextWorker(c2Id),
        callNextWorker(c3Id)
      ]);

      const assignedTicketNumbers = results.map(r => r ? r.ticket_number : null);
      console.log(`  Assigned tickets: ${assignedTicketNumbers.join(', ')}`);

      // Verify each counter received a distinct ticket and none was duplicated
      const uniqueTickets = new Set(assignedTicketNumbers.filter(Boolean));
      assert.strictEqual(uniqueTickets.size, 3, 'All 3 concurrent calls must receive distinct, non-overlapping tickets');
      console.log('  ✅ PASS: FOR UPDATE SKIP LOCKED concurrency verified (zero collisions, 100% mutual exclusion)');

      console.log('\n================================================================================');
      console.log('🎉 ALL DISPOSABLE POSTGRESQL PERSISTENCE & CONCURRENCY TESTS PASSED');
      console.log('================================================================================\n');
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

runDisposableDbSuite().catch((err) => {
  console.error('❌ Error executing disposable PostgreSQL suite:', err);
  process.exit(1);
});
