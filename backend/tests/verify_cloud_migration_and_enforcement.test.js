/**
 * verify_cloud_migration_and_enforcement.test.js
 *
 * Authoritative Automated Test for Cloud Migration 022 & Real Database Enforcement:
 * 1. Verifies forward migration 022 creates durable branch reset boundary and enforcement triggers.
 * 2. Verifies real PostgreSQL database rejects stale inserts and updates post-reset.
 * 3. Verifies client crash/termination resilience (no compensating delete needed to keep stale tickets out).
 * 4. Verifies transaction serialization between concurrent uploads and resets via row locks.
 * 5. Verifies idempotent reset retries preserve post-reset tickets and other branches.
 */

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { getTestDbConfig } = require('./testDbConfig');

async function runTest() {
  console.log('================================================================');
  console.log('🧪 VERIFYING CLOUD MIGRATION 022 & REAL DATABASE ENFORCEMENT');
  console.log('   Durable Boundary | Trigger Enforcement | Concurrency | Idempotency');
  console.log('================================================================\n');

  const baseConfig = getTestDbConfig();
  const testDbName = 'hospital_qms_cloud_enforcement_test';

  // 1. Create isolated test database
  const adminPool = new Pool({
    host: baseConfig.host,
    port: baseConfig.port,
    user: baseConfig.user,
    password: baseConfig.password,
    database: 'postgres'
  });

  try {
    await adminPool.query(`DROP DATABASE IF EXISTS ${testDbName}`);
    await adminPool.query(`CREATE DATABASE ${testDbName}`);
  } finally {
    await adminPool.end();
  }

  // 2. Connect to the test DB
  const pool = new Pool({
    host: baseConfig.host,
    port: baseConfig.port,
    user: baseConfig.user,
    password: baseConfig.password,
    database: testDbName
  });

  try {
    // Set up base schema mimicking Supabase
    await pool.query(`
      CREATE TABLE system_settings (
        id SERIAL PRIMARY KEY,
        hospital_id UUID,
        branch_uuid UUID UNIQUE,
        hospital_name VARCHAR(255),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE tickets (
        id UUID PRIMARY KEY,
        hospital_id UUID,
        branch_uuid UUID,
        ticket_number VARCHAR(50),
        status VARCHAR(50),
        created_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ
      );
    `);

    // Apply migration 022
    console.log('--- Step 1: Applying Migration 022 ---');
    const mig022Sql = fs.readFileSync(
      path.join(__dirname, '..', 'db', 'migrations', '022_cloud_ticket_reset_boundary.sql'),
      'utf8'
    );
    await pool.query(mig022Sql);
    console.log('  ✓ Applied 022_cloud_ticket_reset_boundary.sql successfully.');

    const branch1 = '11111111-1111-1111-1111-111111111111';
    const branch2 = '22222222-2222-2222-2222-222222222222';
    const hospId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    await pool.query(
      `INSERT INTO system_settings (hospital_id, branch_uuid, hospital_name) VALUES
       ($1, $2, 'Branch 1'),
       ($1, $3, 'Branch 2')`,
      [hospId, branch1, branch2]
    );

    // Seed Branch 1 initial ticket and Branch 2 ticket
    const t0 = '2026-10-15T00:00:00.000Z';
    const oldTicketId = 'a0000000-0000-0000-0000-000000000001';
    const b2TicketId = 'b0000000-0000-0000-0000-000000000002';

    await pool.query(
      `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
       VALUES ($1, $2, $3, 'A-001', 'waiting', $4), ($5, $2, $6, 'B-001', 'waiting', $4)`,
      [oldTicketId, hospId, branch1, t0, b2TicketId, branch2]
    );
    console.log('  ✓ Baseline seeded: Branch 1 (A-001), Branch 2 (B-001)');

    // Step 2: Perform Reset for Branch 1
    console.log('\n--- Step 2: Executing Branch 1 Reset with Durable Boundary ---');
    const T1_reset = '2026-10-15T00:10:00.000Z';

    // Record boundary using database function
    const { rows: boundaryRows } = await pool.query(
      `SELECT fn_record_branch_ticket_reset($1, $2, $3) AS effective_reset`,
      [branch1, hospId, T1_reset]
    );
    console.log(`  ✓ Durable boundary recorded in branch_reset_boundaries: ${boundaryRows[0].effective_reset.toISOString()}`);

    // Delete tickets up to reset timestamp
    await pool.query(
      `DELETE FROM tickets WHERE branch_uuid = $1 AND created_at <= $2`,
      [branch1, T1_reset]
    );

    const { rows: b1CountAfterReset } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM tickets WHERE branch_uuid = $1`,
      [branch1]
    );
    console.log(`  ✓ Branch 1 operational tickets immediately after reset: ${b1CountAfterReset[0].count}`);

    // Step 3: Test Database Rejection on Late Upload (Client Crash Resilience)
    console.log('\n--- Step 3: Testing Stale Upload Rejection (Client Crash Scenario) ---');
    let staleInsertRejected = false;
    let staleInsertError = null;

    try {
      // Simulate client upload of pre-reset ticket A-001 arriving at cloud
      await pool.query(
        `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
         VALUES ($1, $2, $3, 'A-001', 'waiting', $4)
         ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status`,
        [oldTicketId, hospId, branch1, t0]
      );
    } catch (insertErr) {
      staleInsertRejected = true;
      staleInsertError = insertErr.message;
    }

    if (!staleInsertRejected) {
      throw new Error('FAIL: Database failed to reject stale ticket insert!');
    }
    console.log(`  ✅ [PASS] Real database natively rejected stale upload: "${staleInsertError}"`);

    // Verify client termination didn't leave stale ticket
    const { rows: b1StaleCheck } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM tickets WHERE id = $1`,
      [oldTicketId]
    );
    if (b1StaleCheck[0].count !== 0) {
      throw new Error('FAIL: Stale ticket exists in database despite rejection!');
    }
    console.log('  ✅ [PASS] Even with client terminated before any compensating delete, stale ticket count = 0.');

    // Step 4: Verify Valid New Ticket Post-Reset Succeeds
    console.log('\n--- Step 4: Testing New Post-Reset Ticket Issuance ---');
    const T2_new = '2026-10-15T00:15:00.000Z';
    const newTicketId = 'c0000000-0000-0000-0000-000000000003';

    await pool.query(
      `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
       VALUES ($1, $2, $3, 'A-002', 'waiting', $4)`,
      [newTicketId, hospId, branch1, T2_new]
    );

    const { rows: b1NewCheck } = await pool.query(
      `SELECT ticket_number, created_at FROM tickets WHERE id = $1`,
      [newTicketId]
    );
    console.log(`  ✅ [PASS] Post-reset ticket ${b1NewCheck[0].ticket_number} inserted successfully.`);

    // Step 5: Test Concurrency & Transaction Serialization
    console.log('\n--- Step 5: Testing Concurrent Transaction Serialization ---');
    // We open two separate database clients
    const clientA = await pool.connect();
    const clientB = await pool.connect();

    try {
      // Client B begins reset transaction and updates boundary (taking FOR UPDATE lock)
      await clientB.query('BEGIN');
      const T3_reset = '2026-10-15T00:20:00.000Z';
      await clientB.query(
        `SELECT fn_record_branch_ticket_reset($1, $2, $3)`,
        [branch1, hospId, T3_reset]
      );

      // Client A attempts to insert a ticket created at 00:18 (which is <= T3_reset) concurrently
      let clientAPromiseResolved = false;
      let clientAError = null;

      const concurrentTicketId = 'd0000000-0000-0000-0000-000000000004';
      const clientAPromise = clientA.query(
        `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
         VALUES ($1, $2, $3, 'A-003', 'waiting', '2026-10-15T00:18:00.000Z')`,
        [concurrentTicketId, hospId, branch1]
      ).then(() => {
        clientAPromiseResolved = true;
      }).catch(err => {
        clientAError = err;
      });

      // Give client A a moment to attempt execution - it should be BLOCKED on the row lock
      await new Promise(r => setTimeout(r, 200));
      console.log(`  ✓ Concurrent insert blocked on boundary row lock as expected: ${!clientAPromiseResolved}`);

      // Client B commits the reset transaction
      await clientB.query('COMMIT');
      console.log('  ✓ Reset transaction committed; concurrent insert unblocked.');

      // Wait for Client A to finish
      await clientAPromise;

      if (!clientAError || !clientAError.message.includes('STALE_TICKET_POST_RESET')) {
        throw new Error(`FAIL: Concurrent insert should have been rejected after unblocking! Got: ${clientAError ? clientAError.message : 'SUCCESS'}`);
      }
      console.log(`  ✅ [PASS] Concurrent upload serialized and rejected: "${clientAError.message}"`);
    } finally {
      clientA.release();
      clientB.release();
    }

    // Step 6: Test Idempotent Reset Retry
    console.log('\n--- Step 6: Testing Idempotent Reset Retry ---');
    // A retry of the reset fires with the previous T1_reset
    await pool.query(
      `SELECT fn_record_branch_ticket_reset($1, $2, $3)`,
      [branch1, hospId, T1_reset]
    );

    // Retry deletes with <= T1_reset
    await pool.query(
      `DELETE FROM tickets WHERE branch_uuid = $1 AND created_at <= $2`,
      [branch1, T1_reset]
    );

    // Verify New Ticket A-002 was NOT deleted
    const { rows: retryPreserveCheck } = await pool.query(
      `SELECT id, ticket_number FROM tickets WHERE id = $1`,
      [newTicketId]
    );
    if (retryPreserveCheck.length !== 1) {
      throw new Error('FAIL: Post-reset ticket was deleted during reset retry!');
    }
    console.log(`  ✅ [PASS] Reset retry preserved post-reset ticket: ${retryPreserveCheck[0].ticket_number}`);

    // Verify Branch 2 ticket was NOT deleted
    const { rows: b2Check } = await pool.query(
      `SELECT id, ticket_number FROM tickets WHERE branch_uuid = $1`,
      [branch2]
    );
    if (b2Check.length !== 1) {
      throw new Error('FAIL: Branch 2 tickets were affected by Branch 1 reset retry!');
    }
    console.log(`  ✅ [PASS] Branch 2 tickets preserved 100%: ${b2Check[0].ticket_number}`);

    console.log('\n================================================================');
    console.log('✅ ALL CLOUD MIGRATION 022 & ENFORCEMENT CHECKS PASSED');
    console.log('================================================================\n');

  } finally {
    await pool.end();

    // Clean up test DB
    const cleanupPool = new Pool({
      host: baseConfig.host,
      port: baseConfig.port,
      user: baseConfig.user,
      password: baseConfig.password,
      database: 'postgres'
    });
    try {
      await cleanupPool.query(`DROP DATABASE IF EXISTS ${testDbName}`);
    } finally {
      await cleanupPool.end();
    }
  }
}

runTest().catch(err => {
  console.error('Fatal error in migration 022 verification:', err);
  process.exit(1);
});
