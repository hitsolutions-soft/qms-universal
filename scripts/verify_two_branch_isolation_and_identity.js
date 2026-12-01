/**
 * Comprehensive Verification: Two Distinct Branches Identity & Reset Boundary Isolation
 * 
 * Verifies:
 * 1. Single-branch local behavior:
 *    - Unspecified branch_uuid on local ticket issuance is stamped with the installation's permanent branch identity.
 *    - If installation branch identity is unavailable, insertion fails with an actionable error (no guessing, no fallback).
 * 2. Multi-branch cloud ingestion:
 *    - Tickets ingested with explicit branch_uuid (Branch 2) are NEVER silently overwritten by the local branch identity (Branch 1).
 *    - Stored branch_uuid remains exactly what was supplied.
 * 3. Reset boundary isolation:
 *    - Resetting Branch 1 rejects Branch 1 stale writes while completely preserving Branch 2 tickets.
 *    - Resetting Branch 2 rejects Branch 2 stale writes while completely preserving Branch 1 tickets.
 * 4. Two-Stage Migration Verification:
 *    - Stage 1: Explicitly tested immediately after applying migration 023.
 *    - Stage 2: Tested after applying forward migration 024.
 * 5. Production database 'hospital_qms' is verified untouched.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('../backend/node_modules/pg');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_two_branch_test';
const BRANCH_1 = '11111111-1111-4111-8111-111111111111';
const BRANCH_2 = '22222222-2222-4222-8222-222222222222';

function getCreds() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  return JSON.parse(fs.readFileSync(credPath, 'utf8'));
}

async function runTwoBranchVerificationSuite(testPool, stageName, recordCheck) {
  console.log(`\n=== Running Two-Branch Identity & Isolation Suite: [${stageName}] ===`);

  await testPool.query('DELETE FROM branch_reset_boundaries');
  await testPool.query('DELETE FROM tickets');

  // Seed baseline department for queue operations
  const is023 = stageName.includes('023');
  const deptCode = is023 ? 'LG1' : 'LG2';
  const deptPrefix = is023 ? 'L' : 'M';
  const deptRes = await testPool.query(`
    INSERT INTO departments (name, code, prefix, estimated_wait_time, active, current_sequence)
    VALUES ($1, $2, $3, 15, TRUE, 1)
    RETURNING id
  `, [`Logistics Desk ${stageName}`, deptCode, deptPrefix]);
  const deptId = deptRes.rows[0].id;

  const existingSettings = (await testPool.query('SELECT hospital_id FROM system_settings LIMIT 1')).rows[0];
  const realHospId = existingSettings?.hospital_id || null;

  // 1. Configure Installation Permanent Branch Identity (Branch 1)
  await testPool.query(`
    UPDATE system_settings
    SET branch_uuid = $1,
        hospital_name = 'Branch 1 Facility',
        is_setup_complete = TRUE
  `, [BRANCH_1]);

  // 2. Test Local Single-Branch Ticket Issuance (No branch_uuid supplied)
  const localTicketId = crypto.randomUUID();
  await testPool.query(`
    INSERT INTO tickets (id, ticket_number, department_id, status, patient_name, created_at)
    VALUES ($1, 'L001', $2, 'waiting', 'Local Customer', NOW())
  `, [localTicketId, deptId]);

  const localTicketRow = (await testPool.query('SELECT id, ticket_number, branch_uuid FROM tickets WHERE id = $1', [localTicketId])).rows[0];
  const localStampedCorrectly = localTicketRow.branch_uuid === BRANCH_1;
  recordCheck(`${stageName}_LOCAL_ISSUANCE_STAMPS_BRANCH_1`, localStampedCorrectly, `Stored branch_uuid: ${localTicketRow.branch_uuid}`);

  // 3. Test Multi-Branch Cloud Ingestion (Explicit Branch 2 UUID supplied)
  const cloudTicketId = crypto.randomUUID();
  await testPool.query(`
    INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, patient_name, created_at)
    VALUES ($1, 'B001', $2, $3, 'waiting', 'Cloud Ingestion Customer', NOW())
  `, [cloudTicketId, deptId, BRANCH_2]);

  const cloudTicketRow = (await testPool.query('SELECT id, ticket_number, branch_uuid FROM tickets WHERE id = $1', [cloudTicketId])).rows[0];
  const cloudUuidPreserved = cloudTicketRow.branch_uuid === BRANCH_2;
  recordCheck(`${stageName}_CLOUD_INGESTION_NEVER_OVERWRITTEN`, cloudUuidPreserved, `Expected ${BRANCH_2}, Stored: ${cloudTicketRow.branch_uuid}`);

  // 4. Test Actionable Error when Local Branch Identity is Unavailable
  await testPool.query('UPDATE system_settings SET branch_uuid = NULL');
  let localErrorCaught = false;
  let localErrorMessage = '';
  try {
    await testPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, patient_name, created_at)
      VALUES ($1, 'L002', $2, 'waiting', 'Unstamped Customer', NOW())
    `, [crypto.randomUUID(), deptId]);
  } catch (err) {
    localErrorCaught = true;
    localErrorMessage = err.message;
  }
  const actionableErrorExpected = localErrorCaught && localErrorMessage.includes('BRANCH_IDENTITY_UNAVAILABLE');
  recordCheck(`${stageName}_ACTIONABLE_ERROR_ON_MISSING_IDENTITY`, actionableErrorExpected, `Error: "${localErrorMessage}"`);

  // Restore Branch 1 permanent identity
  await testPool.query('UPDATE system_settings SET branch_uuid = $1', [BRANCH_1]);

  // 5. Test Branch Reset Boundary Isolation Between Branch 1 and Branch 2
  const b1ResetTime = '2026-10-15T02:00:00.000Z';
  await testPool.query('SELECT fn_record_branch_ticket_reset($1, $2, $3)', [BRANCH_1, realHospId, b1ResetTime]);

  // Step A: Branch 1 stale write (created before boundary) must be rejected
  let b1StaleRejected = false;
  let b1StaleError = '';
  try {
    await testPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
      VALUES ($1, 'L-STALE', $2, $3, 'waiting', '2026-10-15T01:50:00.000Z')
    `, [crypto.randomUUID(), deptId, BRANCH_1]);
  } catch (err) {
    b1StaleRejected = true;
    b1StaleError = err.message;
  }
  recordCheck(`${stageName}_BRANCH_1_STALE_WRITE_REJECTED`, b1StaleRejected && b1StaleError.includes('STALE_TICKET_POST_RESET'), `Error: "${b1StaleError}"`);

  // Step B: Branch 1 post-reset write (created after boundary) must succeed
  const b1PostId = crypto.randomUUID();
  await testPool.query(`
    INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
    VALUES ($1, 'L-POST', $2, $3, 'waiting', '2026-10-15T02:10:00.000Z')
  `, [b1PostId, deptId, BRANCH_1]);
  const b1PostRow = (await testPool.query('SELECT id, branch_uuid FROM tickets WHERE id = $1', [b1PostId])).rows[0];
  recordCheck(`${stageName}_BRANCH_1_POST_RESET_ACCEPTED`, b1PostRow?.branch_uuid === BRANCH_1, `Stored: ${b1PostRow?.branch_uuid}`);

  // Step C: Branch 2 ticket created before Branch 1 boundary must SUCCEED (Branch Isolation)
  const b2DuringB1ResetId = crypto.randomUUID();
  await testPool.query(`
    INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
    VALUES ($1, 'B-PARALLEL', $2, $3, 'waiting', '2026-10-15T01:50:00.000Z')
  `, [b2DuringB1ResetId, deptId, BRANCH_2]);
  const b2DuringRow = (await testPool.query('SELECT id, branch_uuid FROM tickets WHERE id = $1', [b2DuringB1ResetId])).rows[0];
  const b2PreservedFromB1Reset = b2DuringRow?.branch_uuid === BRANCH_2;
  recordCheck(`${stageName}_BRANCH_2_PRESERVED_ON_BRANCH_1_RESET`, b2PreservedFromB1Reset, `Branch 2 ticket accepted and stored UUID: ${b2DuringRow?.branch_uuid}`);

  // Step D: Reset Branch 2 boundary at 2026-10-15T03:00:00Z
  const b2ResetTime = '2026-10-15T03:00:00.000Z';
  await testPool.query('SELECT fn_record_branch_ticket_reset($1, $2, $3)', [BRANCH_2, realHospId, b2ResetTime]);

  // Step E: Branch 2 stale write must be rejected
  let b2StaleRejected = false;
  let b2StaleError = '';
  try {
    await testPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
      VALUES ($1, 'B-STALE', $2, $3, 'waiting', '2026-10-15T02:50:00.000Z')
    `, [crypto.randomUUID(), deptId, BRANCH_2]);
  } catch (err) {
    b2StaleRejected = true;
    b2StaleError = err.message;
  }
  recordCheck(`${stageName}_BRANCH_2_STALE_WRITE_REJECTED`, b2StaleRejected && b2StaleError.includes('STALE_TICKET_POST_RESET'), `Error: "${b2StaleError}"`);

  // Step F: Branch 1 ticket created between 02:00 and 03:00 must SUCCEED (Branch 2 reset does not affect Branch 1)
  const b1BetweenResetsId = crypto.randomUUID();
  await testPool.query(`
    INSERT INTO tickets (id, ticket_number, department_id, branch_uuid, status, created_at)
    VALUES ($1, 'L-BETWEEN', $2, $3, 'waiting', '2026-10-15T02:40:00.000Z')
  `, [b1BetweenResetsId, deptId, BRANCH_1]);
  const b1BetweenRow = (await testPool.query('SELECT id, branch_uuid FROM tickets WHERE id = $1', [b1BetweenResetsId])).rows[0];
  recordCheck(`${stageName}_BRANCH_1_PRESERVED_ON_BRANCH_2_RESET`, b1BetweenRow?.branch_uuid === BRANCH_1, `Stored: ${b1BetweenRow?.branch_uuid}`);

  // 6. Assert stored UUIDs remain unchanged across all tickets in this department
  const b1Tickets = (await testPool.query('SELECT id, ticket_number, branch_uuid FROM tickets WHERE department_id = $1 AND branch_uuid = $2', [deptId, BRANCH_1])).rows;
  const b2Tickets = (await testPool.query('SELECT id, ticket_number, branch_uuid FROM tickets WHERE department_id = $1 AND branch_uuid = $2', [deptId, BRANCH_2])).rows;
  const otherTickets = (await testPool.query('SELECT id, ticket_number, branch_uuid FROM tickets WHERE department_id = $1 AND branch_uuid NOT IN ($2, $3)', [deptId, BRANCH_1, BRANCH_2])).rows;

  recordCheck(`${stageName}_BRANCH_1_STORED_UUIDS_MATCH`, b1Tickets.length === 3 && b1Tickets.every(t => t.branch_uuid === BRANCH_1), `Count: ${b1Tickets.length}`);
  recordCheck(`${stageName}_BRANCH_2_STORED_UUIDS_MATCH`, b2Tickets.length === 2 && b2Tickets.every(t => t.branch_uuid === BRANCH_2), `Count: ${b2Tickets.length}`);
  recordCheck(`${stageName}_NO_CORRUPT_OR_FALLBACK_UUIDS`, otherTickets.length === 0, `Unexpected tickets: ${otherTickets.length}`);
}

async function run() {
  console.log('='.repeat(80));
  console.log('VERIFYING TWO-BRANCH IDENTITY PERSISTENCE & RESET BOUNDARY ISOLATION');
  console.log('STAGE 1: AFTER MIGRATION 023 | STAGE 2: AFTER FORWARD MIGRATION 024');
  console.log('='.repeat(80));

  const creds = getCreds();
  const prodPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'hospital_qms'
  });
  prodPool.on('error', () => {});

  const prodSettingsBefore = (await prodPool.query('SELECT hospital_name FROM system_settings LIMIT 1')).rows[0];
  const prodUsersBefore = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
  console.log(`ℹ️ Production DB Baseline: hospital_name="${prodSettingsBefore?.hospital_name}", users=${prodUsersBefore}`);

  const adminClient = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'postgres'
  });
  adminClient.on('error', () => {});

  let testPool = null;
  const results = [];

  function recordCheck(name, passed, detail) {
    results.push({ name, passed, detail });
    console.log(`  ${passed ? '✅ PASS' : '❌ FAIL'}: ${name} (${detail})`);
  }

  try {
    // 1. Provision fresh isolated test database
    console.log('\n--- 1. Provisioning Isolated Test Database ---');
    await adminClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await adminClient.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminClient.query(`CREATE DATABASE ${TEST_DB}`);
    await adminClient.end();

    testPool = new Pool({
      host: creds.host || '127.0.0.1',
      port: creds.port || 5433,
      user: creds.user,
      password: creds.password,
      database: TEST_DB
    });
    testPool.on('error', () => {});

    const migrationsDir = path.join(__dirname, '..', 'backend', 'db', 'migrations');
    const mig001to023Files = fs.readdirSync(migrationsDir)
      .filter(f => f.endsWith('.sql') && f <= '023_local_cloud_schema_compatibility.sql')
      .sort();

    // Apply migrations 001 through 023
    console.log(`\n--- 2. Applying Migrations 001 through 023 (${mig001to023Files.length} files) ---`);
    for (const f of mig001to023Files) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
      await testPool.query(sql);
    }
    console.log(`  ✓ Successfully applied 001 through 023.`);

    // STAGE 1: Test immediately after applying migration 023
    await runTwoBranchVerificationSuite(testPool, 'STAGE_1_AFTER_023', recordCheck);

    // STAGE 2: Apply forward migration 024 and test
    console.log(`\n--- 3. Applying Forward Migration 024_branch_identity_and_ingestion_safety.sql ---`);
    const mig024Sql = fs.readFileSync(path.join(migrationsDir, '024_branch_identity_and_ingestion_safety.sql'), 'utf8');
    await testPool.query(mig024Sql);
    console.log(`  ✓ Successfully applied forward migration 024.`);

    await runTwoBranchVerificationSuite(testPool, 'STAGE_2_AFTER_024', recordCheck);

    // 4. Verify Production Database Integrity
    console.log('\n--- 4. Verifying Production Database Integrity ---');
    const prodSettingsAfter = (await prodPool.query('SELECT hospital_name FROM system_settings LIMIT 1')).rows[0];
    const prodUsersAfter = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
    recordCheck('PROD_DB_NAME_PRESERVED', prodSettingsAfter?.hospital_name === prodSettingsBefore?.hospital_name, `Before: "${prodSettingsBefore?.hospital_name}", After: "${prodSettingsAfter?.hospital_name}"`);
    recordCheck('PROD_DB_USERS_PRESERVED', prodUsersAfter === prodUsersBefore, `Count: ${prodUsersAfter}`);

    await prodPool.end();

    console.log('\n' + '='.repeat(80));
    const allPassed = results.every(r => r.passed);
    console.log(`SUMMARY: ${results.filter(r => r.passed).length} PASSED, ${results.filter(r => !r.passed).length} FAILED (Total: ${results.length})`);
    console.log('='.repeat(80));

    if (!allPassed) {
      process.exit(1);
    }
    process.exit(0);
  } finally {
    if (testPool) {
      await testPool.end();
    }
    try {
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
    } catch (_) {}
  }
}

run().catch(err => {
  console.error('\n❌ ERROR:', err);
  process.exit(1);
});
