/**
 * verify_cloud_reset_real_db_gap.test.js
 *
 * Isolated Test Suite evaluating the production-side cloud reset boundary:
 * 1. Tests behavior when an old upload arrives at a real PostgreSQL database
 *    (mirroring production Supabase schema) after a branch reset has occurred.
 * 2. Simulates client termination/crash before the client-side compensating
 *    deletion can be issued.
 * 3. Evaluates whether server-side rejection occurs natively via database
 *    triggers/functions vs. relying entirely on mock/client behavior.
 */

const { Pool } = require('pg');
const { getTestDbConfig } = require('./testDbConfig');

async function runTest() {
  console.log('================================================================');
  console.log('🧪 AUDITING CLOUD RESET BOUNDARY ON REAL DATABASE SCHEMA');
  console.log('   Testing Server-Side Rejection vs. Client Termination Gap');
  console.log('================================================================\n');

  const baseConfig = getTestDbConfig();
  const testDbName = 'hospital_qms_cloud_gap_test';

  // 1. Connect to postgres admin database to create isolated test DB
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

  // 2. Connect to the isolated destination DB
  const destPool = new Pool({
    host: baseConfig.host,
    port: baseConfig.port,
    user: baseConfig.user,
    password: baseConfig.password,
    database: testDbName
  });

  try {
    // Set up destination tables matching production Supabase schema
    await destPool.query(`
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

    const branch1Uuid = '11111111-1111-1111-1111-111111111111';
    const branch2Uuid = '22222222-2222-2222-2222-222222222222';
    const hospitalUuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    await destPool.query(
      `INSERT INTO system_settings (hospital_id, branch_uuid, hospital_name) VALUES
       ($1, $2, 'Branch 1'),
       ($1, $3, 'Branch 2')`,
      [hospitalUuid, branch1Uuid, branch2Uuid]
    );

    // Initial state: Branch 1 Ticket A, Branch 2 Ticket X
    const oldTicketA = {
      id: 'a0000000-0000-0000-0000-000000000001',
      hospital_id: hospitalUuid,
      branch_uuid: branch1Uuid,
      ticket_number: 'A-001',
      status: 'waiting',
      created_at: '2026-10-14T10:00:00.000Z'
    };

    const branch2Ticket = {
      id: 'b0000000-0000-0000-0000-000000000002',
      hospital_id: hospitalUuid,
      branch_uuid: branch2Uuid,
      ticket_number: 'B-001',
      status: 'waiting',
      created_at: '2026-10-14T10:05:00.000Z'
    };

    await destPool.query(
      `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6), ($7, $8, $9, $10, $11, $12)`,
      [
        oldTicketA.id, oldTicketA.hospital_id, oldTicketA.branch_uuid, oldTicketA.ticket_number, oldTicketA.status, oldTicketA.created_at,
        branch2Ticket.id, branch2Ticket.hospital_id, branch2Ticket.branch_uuid, branch2Ticket.ticket_number, branch2Ticket.status, branch2Ticket.created_at
      ]
    );

    console.log('Step 1: Baseline established with Branch 1 Ticket A-001 and Branch 2 Ticket B-001.');

    // Step 2: Perform Cloud Reset for Branch 1 at T1_reset
    const T1_reset = '2026-10-14T10:10:00.000Z';
    console.log(`Step 2: Performing Cloud Reset for Branch 1 at ${T1_reset}...`);

    await destPool.query(
      `DELETE FROM tickets WHERE branch_uuid = $1 AND created_at <= $2`,
      [branch1Uuid, T1_reset]
    );

    let { rows: countAfterReset } = await destPool.query(
      `SELECT COUNT(*)::int AS count FROM tickets WHERE branch_uuid = $1`,
      [branch1Uuid]
    );
    console.log(`  ✓ Branch 1 tickets immediately after reset: ${countAfterReset[0].count}`);

    // Step 3: Simulate Late Upload Arriving at Cloud post-reset
    console.log('\nStep 3: Simulating late in-flight upload of old Ticket A arriving at cloud post-reset...');
    let uploadRejectedByDb = false;
    let dbErrorMessage = null;

    try {
      // This is what PostgREST / Supabase JS does: UPSERT into tickets
      await destPool.query(
        `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW()`,
        [oldTicketA.id, oldTicketA.hospital_id, oldTicketA.branch_uuid, oldTicketA.ticket_number, oldTicketA.status, oldTicketA.created_at]
      );
    } catch (dbErr) {
      uploadRejectedByDb = true;
      dbErrorMessage = dbErr.message;
    }

    // Step 4: Simulate Client Termination before Compensating Deletion
    console.log('Step 4: Simulating client process crash/termination BEFORE compensating delete can run...');
    // (Client process terminates here - compensating delete is never issued)

    // Step 5: Check Database State
    const { rows: branch1TicketsAfterLateUpload } = await destPool.query(
      `SELECT id, ticket_number, created_at FROM tickets WHERE branch_uuid = $1`,
      [branch1Uuid]
    );

    const { rows: branch2Tickets } = await destPool.query(
      `SELECT id, ticket_number FROM tickets WHERE branch_uuid = $1`,
      [branch2Uuid]
    );

    console.log('\n--- FINDINGS & EVIDENCE ---');
    console.log(`- Was late upload rejected natively by database? ${uploadRejectedByDb ? 'YES' : 'NO'}`);
    if (uploadRejectedByDb) {
      console.log(`  Rejection reason: ${dbErrorMessage}`);
    } else {
      console.log('  ⚠️ Database accepted the INSERT/UPSERT because NO server-side trigger/constraint exists.');
    }

    console.log(`- Branch 1 tickets count in destination DB: ${branch1TicketsAfterLateUpload.length}`);
    if (branch1TicketsAfterLateUpload.length > 0) {
      console.log(`  ❌ Stale ticket resurrected in DB: ${branch1TicketsAfterLateUpload[0].ticket_number} (id: ${branch1TicketsAfterLateUpload[0].id})`);
    }

    console.log(`- Branch 2 tickets count in destination DB: ${branch2Tickets.length} (Intact: ${branch2Tickets.length === 1})`);

    // Step 6: Test what happens with a New Ticket created after reset
    const newTicketC = {
      id: 'c0000000-0000-0000-0000-000000000003',
      hospital_id: hospitalUuid,
      branch_uuid: branch1Uuid,
      ticket_number: 'A-002',
      status: 'waiting',
      created_at: '2026-10-14T10:15:00.000Z'
    };
    await destPool.query(
      `INSERT INTO tickets (id, hospital_id, branch_uuid, ticket_number, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [newTicketC.id, newTicketC.hospital_id, newTicketC.branch_uuid, newTicketC.ticket_number, newTicketC.status, newTicketC.created_at]
    );

    // If reset is retried later with bounded timestamp T1_reset:
    await destPool.query(
      `DELETE FROM tickets WHERE branch_uuid = $1 AND created_at <= $2`,
      [branch1Uuid, T1_reset]
    );

    const { rows: branch1Final } = await destPool.query(
      `SELECT ticket_number FROM tickets WHERE branch_uuid = $1`,
      [branch1Uuid]
    );

    console.log(`- Post-retry: New Ticket A-002 preserved? ${branch1Final.some(t => t.ticket_number === 'A-002')}`);

    console.log('\n================================================================');
    if (!uploadRejectedByDb && branch1TicketsAfterLateUpload.length > 0) {
      console.log('⚠️ CONCLUSION: Cloud reset boundary enforcement without client-side');
      console.log('   compensating delete is UNVERIFIED / NOT ENFORCED ON SERVER.');
      console.log('   The server-side fence existed only in mock test code.');
    } else {
      console.log('✅ Server-side rejection verified.');
    }
    console.log('================================================================\n');

  } finally {
    await destPool.end();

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
  console.error('Fatal error in cloud gap test:', err);
  process.exit(1);
});
