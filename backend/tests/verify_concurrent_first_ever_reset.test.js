/**
 * verify_concurrent_first_ever_reset.test.js
 *
 * Dedicated Race Condition Test:
 * Concurrent Upload vs. First-Ever Branch Reset with NO existing boundary row.
 *
 * Verifies:
 * 1. reset-boundary recording and deletion are coordinated atomically via fn_execute_branch_ticket_reset.
 * 2. Stale uploads concurrent with first-ever reset CANNOT survive (either blocked and rejected by trigger,
 *    or deleted by the atomic reset execution).
 * 3. Newer tickets created post-reset remain 100% intact.
 * 4. Other branches remain completely untouched.
 */

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { getTestDbConfig } = require('./testDbConfig');

async function testFirstEverResetRace() {
  console.log('================================================================');
  console.log('🧪 CONCURRENT UPLOAD VS. FIRST-EVER BRANCH RESET RACE TEST');
  console.log('   No Pre-Existing Boundary Row | Transactional Advisory Locks');
  console.log('================================================================\n');

  const baseConfig = getTestDbConfig();
  const testDbName = 'hospital_qms_first_reset_race_test';

  // 1. Create isolated DB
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

  const pool = new Pool({
    host: baseConfig.host,
    port: baseConfig.port,
    user: baseConfig.user,
    password: baseConfig.password,
    database: testDbName
  });

  try {
    // 2. Set up base schema & migration 022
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

    const mig022Sql = fs.readFileSync(
      path.join(__dirname, '..', 'db', 'migrations', '022_cloud_ticket_reset_boundary.sql'),
      'utf8'
    );
    await pool.query(mig022Sql);

    const branch1 = '11111111-1111-1111-1111-111111111111';
    const branch2 = '22222222-2222-2222-2222-222222222222';
    const hospId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    await pool.query(
      `INSERT INTO system_settings (hospital_id, branch_uuid, hospital_name) VALUES
       ($1, $2, 'Branch 1'),
       ($1, $3, 'Branch 2')`,
      [hospId, branch1, branch2]
    );

    // Initial state: Verify 0 rows exist in branch_reset_boundaries!
    const { rows: initialBoundaries } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM branch_reset_boundaries WHERE branch_uuid = $1`,
      [branch1]
    );
    if (initialBoundaries[0].count !== 0) {
      throw new Error('Initial boundary rows must be 0 for this test');
    }
    console.log('✓ Verified: branch_reset_boundaries contains 0 rows for Branch 1 (first-ever reset state).');

    // Seed pre-reset ticket in Branch 1 and ticket in Branch 2
    const ticketA001Id = 'a0000000-0000-0000-0000-000000000001';
    const ticketB001Id = 'b0000000-0000-0000-0000-000000000002';
    const t0 = '2026-10-15T00:00:00.000Z';

    await pool.query(
      `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
       VALUES ($1, $2, $3, 'A-001', 'waiting', $4), ($5, $2, $6, 'B-001', 'waiting', $4)`,
      [ticketA001Id, hospId, branch1, t0, ticketB001Id, branch2]
    );
    console.log('✓ Baseline tickets seeded: Branch 1 (A-001), Branch 2 (B-001).');

    // 3. Race Execution: Concurrent Upload vs. First-Ever Reset
    console.log('\n--- Initiating High-Concurrency Race: Upload vs. First-Ever Reset ---');
    const T_reset = '2026-10-15T00:10:00.000Z';
    const staleUploadId = 'a0000000-0000-0000-0000-000000000002';
    const staleUploadTime = '2026-10-15T00:05:00.000Z'; // older than T_reset!

    // Connect two independent clients
    const uploadClient = await pool.connect();
    const resetClient = await pool.connect();

    let uploadOutcome = null;
    let resetOutcome = null;

    // Run both operations with simulated network interleaving
    const uploadPromise = (async () => {
      try {
        await uploadClient.query('BEGIN');
        // Simulate a slight jitter inside the upload transaction
        await new Promise(r => setTimeout(r, 20));
        await uploadClient.query(
          `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
           VALUES ($1, $2, $3, 'A-002', 'waiting', $4)`,
          [staleUploadId, hospId, branch1, staleUploadTime]
        );
        await uploadClient.query('COMMIT');
        uploadOutcome = { success: true };
      } catch (err) {
        await uploadClient.query('ROLLBACK').catch(() => {});
        uploadOutcome = { success: false, error: err.message };
      } finally {
        uploadClient.release();
      }
    })();

    const resetPromise = (async () => {
      try {
        // Atomic coordinated reset
        const res = await resetClient.query(
          `SELECT * FROM fn_execute_branch_ticket_reset($1, $2, $3)`,
          [branch1, hospId, T_reset]
        );
        resetOutcome = { success: true, data: res.rows[0] };
      } catch (err) {
        resetOutcome = { success: false, error: err.message };
      } finally {
        resetClient.release();
      }
    })();

    await Promise.all([uploadPromise, resetPromise]);

    console.log('\n--- Race Results ---');
    console.log('Reset execution outcome:', resetOutcome);
    console.log('Upload execution outcome:', uploadOutcome);

    // 4. Verify Database State
    const { rows: survivingBranch1Tickets } = await pool.query(
      `SELECT id, ticket_number, created_at FROM tickets WHERE branch_uuid = $1`,
      [branch1]
    );

    console.log(`Branch 1 surviving ticket count: ${survivingBranch1Tickets.length}`);
    for (const t of survivingBranch1Tickets) {
      console.log(`  - Ticket ${t.ticket_number} (id: ${t.id}, created_at: ${t.created_at.toISOString()})`);
    }

    // Invariant 1: No stale ticket (created_at <= T_reset) must survive
    const staleSurvivors = survivingBranch1Tickets.filter(t => new Date(t.created_at) <= new Date(T_reset));
    if (staleSurvivors.length > 0) {
      throw new Error(`CRITICAL DEFECT: ${staleSurvivors.length} stale ticket(s) survived first-ever reset race!`);
    }
    console.log('✅ [PASS] Invariant 1: Zero stale tickets survived the first-ever reset race.');

    // 5. Test Valid Post-Reset Ticket Creation
    console.log('\n--- Step 5: Testing Valid Post-Reset Ticket Issuance ---');
    const validPostResetId = 'a0000000-0000-0000-0000-000000000003';
    const validPostResetTime = '2026-10-15T00:15:00.000Z'; // Newer than T_reset

    await pool.query(
      `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
       VALUES ($1, $2, $3, 'A-003', 'waiting', $4)`,
      [validPostResetId, hospId, branch1, validPostResetTime]
    );

    const { rows: postResetCheck } = await pool.query(
      `SELECT ticket_number FROM tickets WHERE id = $1`,
      [validPostResetId]
    );
    if (postResetCheck.length !== 1) {
      throw new Error('Valid post-reset ticket was not found');
    }
    console.log(`✅ [PASS] Invariant 2: Newer post-reset ticket ${postResetCheck[0].ticket_number} successfully created and intact.`);

    // 6. Test Branch 2 Isolation
    const { rows: branch2Check } = await pool.query(
      `SELECT id, ticket_number FROM tickets WHERE branch_uuid = $1`,
      [branch2]
    );
    if (branch2Check.length !== 1 || branch2Check[0].ticket_number !== 'B-001') {
      throw new Error('Branch 2 ticket was modified or deleted during Branch 1 reset race!');
    }
    console.log(`✅ [PASS] Invariant 3: Branch 2 tickets completely preserved (Ticket ${branch2Check[0].ticket_number}).`);

    console.log('\n================================================================');
    console.log('✅ FIRST-EVER RESET RACE TEST PASSED 100%');
    console.log('   Advisory locks + fn_execute_branch_ticket_reset prevent stale survivals.');
    console.log('================================================================\n');

  } finally {
    await pool.end();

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

testFirstEverResetRace().catch(err => {
  console.error('\n❌ First-ever reset race test failed:', err);
  process.exit(1);
});
