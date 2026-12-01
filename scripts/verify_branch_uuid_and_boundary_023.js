/**
 * Verification Test: Migration 023 Branch UUID Persistence & Reset-Boundary Invariants
 *
 * Verifies:
 * 1. Existing rows with NULL branch_uuid are backfilled by migration 023 from system_settings.
 * 2. Newly issued tickets automatically and permanently receive the system's branch_uuid on insert.
 * 3. Replacement trigger in 023 preserves stale-write rejection (rejects tickets created <= last_ticket_reset_at).
 * 4. Replacement trigger preserves branch isolation (resetting Branch 1 does not reject Branch 2 tickets).
 * 5. Production database 'hospital_qms' is untouched.
 */

const { Pool } = require('../backend/node_modules/pg');
const fs = require('fs');
const path = require('path');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_branch_uuid_023_test';

function getCreds() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  return JSON.parse(fs.readFileSync(credPath, 'utf8'));
}

async function run() {
  console.log('='.repeat(75));
  console.log('VERIFYING MIGRATION 023: PERMANENT BRANCH UUID & RESET BOUNDARY');
  console.log('='.repeat(75));

  const creds = getCreds();
  const prodPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'hospital_qms'
  });

  const prodSettingsBefore = (await prodPool.query('SELECT hospital_name FROM system_settings LIMIT 1')).rows[0];
  const prodUsersBefore = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;

  const adminClient = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'postgres'
  });

  try {
    // 1. Provision fresh isolated test DB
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

    testPool.on('error', (err) => console.warn('testPool suppressed warning:', err.message));
    prodPool.on('error', (err) => console.warn('prodPool suppressed warning:', err.message));

    // Run migrations 001 - 021 first
    console.log('\n--- 1. Applying Migrations 001 to 021 ---');
    const migrator = new Migrator(testPool);
    await migrator._ensureTrackingTable();
    const files001to021 = migrator._getMigrationFiles().filter(f => f <= '021_queue_maintenance_operations.sql');
    const client = await testPool.connect();
    try {
      for (const f of files001to021) {
        const sql = fs.readFileSync(path.join(__dirname, '..', 'backend', 'db', 'migrations', f), 'utf8');
        const hash = migrator._checksum(sql);
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [f, hash]);
        await client.query('COMMIT');
      }
    } finally {
      client.release();
    }
    console.log(`  ✓ Applied ${files001to021.length} baseline migrations.`);

    // Set known branch_uuid in system_settings
    const TEST_BRANCH_1 = '11111111-2222-3333-4444-555555555555';
    await testPool.query(`UPDATE system_settings SET branch_uuid = $1`, [TEST_BRANCH_1]);

    // Seed department
    const deptRes = await testPool.query(`
      INSERT INTO departments (name, code, prefix, estimated_wait_time, active, current_sequence)
      VALUES ('Logistics Desk', 'LOG', 'L', 15, TRUE, 0)
      RETURNING id
    `);
    const deptId = deptRes.rows[0].id;

    // Seed existing pre-022/pre-023 ticket without branch_uuid column
    const oldTicketId = 'aaaaaaaa-1111-2222-3333-444444444444';
    await testPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, created_at)
      VALUES ($1, 'L-001', $2, 'waiting', '2026-10-15T00:01:00Z')
    `, [oldTicketId, deptId]);
    console.log('  ✓ Seeded baseline ticket L-001 before 022/023.');

    // Now apply migration 022
    console.log('\n--- 2. Applying Migration 022 (Cloud Reset Boundary) ---');
    const mig022Sql = fs.readFileSync(path.join(__dirname, '..', 'backend', 'db', 'migrations', '022_cloud_ticket_reset_boundary.sql'), 'utf8');
    await testPool.query(mig022Sql);
    await testPool.query(
      `INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)`,
      ['022_cloud_ticket_reset_boundary.sql', migrator._checksum(mig022Sql)]
    );
    console.log('  ✓ Migration 022 applied.');

    // Now run forward migration 023
    console.log('\n--- 3. Applying Forward Migration 023 (Local/Cloud Schema Compatibility) ---');
    const mig023Sql = fs.readFileSync(path.join(__dirname, '..', 'backend', 'db', 'migrations', '023_local_cloud_schema_compatibility.sql'), 'utf8');
    await testPool.query(mig023Sql);
    await testPool.query(
      `INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)`,
      ['023_local_cloud_schema_compatibility.sql', migrator._checksum(mig023Sql)]
    );
    console.log('  ✓ Forward migration 023 applied successfully.');

    // 3. Verify existing row was backfilled
    console.log('\n--- 3. Verifying Existing Rows Backfilled ---');
    const oldTicketRow = (await testPool.query('SELECT id, ticket_number, branch_uuid FROM tickets WHERE id = $1', [oldTicketId])).rows[0];
    console.log(`  Old ticket L-001 branch_uuid: ${oldTicketRow.branch_uuid}`);
    if (oldTicketRow.branch_uuid !== TEST_BRANCH_1) {
      throw new Error(`FAIL: Existing ticket branch_uuid mismatch! Expected ${TEST_BRANCH_1}, got ${oldTicketRow.branch_uuid}`);
    }
    console.log('  ✅ PASS: Existing ticket backfilled with system branch_uuid.');

    // 4. Verify newly issued ticket gets permanent branch_uuid stamped automatically
    console.log('\n--- 4. Verifying Newly Issued Ticket Receives Permanent Branch UUID ---');
    const crypto = require('crypto');
    const newGenRes = await testPool.query(
      `SELECT * FROM fn_generate_ticket($1, 'Alice Smith', '+923001234567', 'normal', NULL, NULL, $2)`,
      [deptId, crypto.randomUUID()]
    );
    const newTicket = newGenRes.rows[0];
    console.log(`  Issued ticket number: ${newTicket.ticket_number}, id: ${newTicket.id}`);

    const newTicketRow = (await testPool.query('SELECT id, ticket_number, branch_uuid FROM tickets WHERE id = $1', [newTicket.id])).rows[0];
    console.log(`  Newly issued ticket row branch_uuid: ${newTicketRow.branch_uuid}`);
    if (newTicketRow.branch_uuid !== TEST_BRANCH_1) {
      throw new Error(`FAIL: Newly issued ticket does not have permanent branch_uuid! Got: ${newTicketRow.branch_uuid}`);
    }
    console.log('  ✅ PASS: Newly issued ticket has permanent branch_uuid stored in database.');

    // 5. Verify Stale-Write Rejection and Branch Isolation
    console.log('\n--- 5. Verifying Stale-Write Rejection and Branch Isolation ---');
    const T_RESET = '2026-10-15T01:00:00Z';
    const hospId = '00000000-0000-0000-0000-000000000001';

    // Record boundary for Branch 1
    await testPool.query(
      `SELECT fn_record_branch_ticket_reset($1, $2, $3::timestamptz)`,
      [TEST_BRANCH_1, hospId, T_RESET]
    );
    console.log(`  ✓ Recorded Branch 1 reset boundary at ${T_RESET}`);

    // Try to insert a stale ticket for Branch 1 (created before T_RESET)
    let staleRejected = false;
    try {
      await testPool.query(`
        INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
        VALUES ('bbbbbbbb-1111-2222-3333-444444444444', 'L-STALE', $1, $2, 'waiting', '2026-10-15T00:30:00Z')
      `, [deptId, TEST_BRANCH_1]);
    } catch (err) {
      if (err.message && err.message.includes('STALE_TICKET_POST_RESET')) {
        staleRejected = true;
        console.log(`  ✓ Stale write correctly rejected: ${err.message}`);
      } else {
        throw err;
      }
    }
    if (!staleRejected) {
      throw new Error('FAIL: Stale ticket for Branch 1 was NOT rejected!');
    }
    console.log('  ✅ PASS: Stale-write rejection verified.');

    // Verify post-reset ticket for Branch 1 is accepted
    const postResetTicketId = 'cccccccc-1111-2222-3333-444444444444';
    await testPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
      VALUES ($1, 'L-POST', $2, $3, 'waiting', '2026-10-15T02:00:00Z')
    `, [postResetTicketId, deptId, TEST_BRANCH_1]);
    console.log('  ✅ PASS: Post-reset ticket accepted for Branch 1.');

    // Verify Branch Isolation: Branch 2 ticket created at 00:30:00 is NOT rejected
    const TEST_BRANCH_2 = '22222222-3333-4444-5555-666666666666';
    const b2TicketId = 'dddddddd-1111-2222-3333-444444444444';
    await testPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
      VALUES ($1, 'L-B2', $2, $3, 'waiting', '2026-10-15T00:30:00Z')
    `, [b2TicketId, deptId, TEST_BRANCH_2]);
    console.log('  ✅ PASS: Branch 2 ticket accepted without interference (branch isolation preserved).');

    await testPool.end();

    // 6. Verify Production DB was untouched
    console.log('\n--- 6. Verifying Production Database Integrity ---');
    const prodSettingsAfter = (await prodPool.query('SELECT hospital_name FROM system_settings LIMIT 1')).rows[0];
    const prodUsersAfter = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;

    if (prodSettingsAfter.hospital_name !== prodSettingsBefore.hospital_name || prodUsersAfter !== prodUsersBefore) {
      throw new Error(`FAIL: Production DB modified!`);
    }
    console.log(`  ✅ PASS: Production DB untouched (hospital_name: "${prodSettingsAfter.hospital_name}", users: ${prodUsersAfter}).`);

    await prodPool.end();

  } finally {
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
  }

  console.log('\n================================================================');
  console.log('✅ ALL MIGRATION 023 BRANCH UUID & RESET-BOUNDARY INVARIANTS PASSED');
  console.log('================================================================');
}

run().catch(err => {
  console.error('\n❌ ERROR:', err);
  process.exit(1);
});
