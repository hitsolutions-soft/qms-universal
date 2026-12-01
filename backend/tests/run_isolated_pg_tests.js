/**
 * Isolated PostgreSQL Integration Test Runner
 * 
 * Self-contained script that:
 * 1. Connects to local PostgreSQL using PG_TEST_PASSWORD env var
 * 2. Creates the qms_test database if it doesn't exist
 * 3. Loads the base schema and applies the actual migration file
 * 4. Runs true concurrency tests using SEPARATE connections (not serialized on one)
 * 5. Verifies function permissions from pg_catalog
 * 6. Reports measured results
 * 
 * SAFETY: Refuses to connect to known production references.
 * 
 * Usage:
 *   $env:PG_TEST_PASSWORD="your_postgres_password"
 *   node backend/tests/run_isolated_pg_tests.js
 */

process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
const { Client, Pool } = require('pg');

// ─── Safety Guards ───────────────────────────────────────────────────────────
const PROD_REF = 'lsteitoetjgidjbfktag';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
if (SUPABASE_URL.includes(PROD_REF)) {
  console.error('🛑 SAFETY HALT: Refusing — SUPABASE_URL contains production project ref.');
  process.exit(1);
}

// ─── Configuration ───────────────────────────────────────────────────────────
const PG_HOST = process.env.PG_TEST_HOST || 'localhost';
const PG_PORT = parseInt(process.env.PG_TEST_PORT || '5432', 10);
const PG_USER = process.env.PG_TEST_USER || 'postgres';
const PG_PASSWORD = process.env.PG_TEST_PASSWORD;
const PG_TEST_DB = 'qms_test';

if (!PG_PASSWORD) {
  console.error('🛑 PG_TEST_PASSWORD environment variable is required.');
  console.error('   Set it before running:');
  console.error('   $env:PG_TEST_PASSWORD="your_postgres_password"');
  console.error('   node backend/tests/run_isolated_pg_tests.js');
  process.exit(1);
}

// Structured connection configs — never interpolated into URLs
const adminConfig = {
  host: '127.0.0.1',
  port: PG_PORT,
  user: PG_USER,
  password: PG_PASSWORD,
  database: 'postgres',
};

const testDbConfig = {
  host: '127.0.0.1',
  port: PG_PORT,
  user: PG_USER,
  password: PG_PASSWORD,
  database: PG_TEST_DB,
};

// Sanitize errors to prevent credential leaks
function safeErrorMessage(err) {
  if (!err) return 'Unknown error';
  let msg = err.message || String(err);
  if (PG_PASSWORD) msg = msg.replace(new RegExp(PG_PASSWORD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '***');
  return msg;
}

// ─── Test Counters ───────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const failures = [];

function assert(condition, label) {
  if (!condition) {
    failed++;
    failures.push(label);
    console.error(`  ❌ FAIL: ${label}`);
    return false;
  }
  passed++;
  console.log(`  ✅ PASS: ${label}`);
  return true;
}

function assertEqual(actual, expected, label) {
  return assert(actual === expected, `${label} (expected: ${expected}, got: ${actual})`);
}

// ─── Database Setup ──────────────────────────────────────────────────────────
async function ensureTestDatabase() {
  const admin = new Client(adminConfig);
  try {
    await admin.connect();
    console.log('✅ Connected to PostgreSQL admin database.');

    const dbCheck = await admin.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`, [PG_TEST_DB]
    );
    if (dbCheck.rows.length === 0) {
      await admin.query(`CREATE DATABASE ${PG_TEST_DB};`);
      console.log(`✅ Created database: ${PG_TEST_DB}`);
    } else {
      console.log(`ℹ️  Database ${PG_TEST_DB} already exists.`);
    }
  } finally {
    await admin.end();
  }
}

// ─── Schema Setup ────────────────────────────────────────────────────────────
async function setupSchema(client) {
  console.log('\n━━━ Step A: Loading Base Schema ━━━');

  await client.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');

  // Create Supabase-equivalent NOLOGIN roles referenced by migration GRANTs.
  // These are test stubs — they do not grant login or superuser privileges.
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
          CREATE ROLE ${role} NOLOGIN;
        END IF;
      END $$;
    `);
  }
  console.log('  ✅ Supabase stub roles ensured (anon, authenticated, service_role).');

  // Drop existing objects for a clean slate (handles partially-applied migration)
  await client.query(`
    DROP FUNCTION IF EXISTS fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID, UUID);
    DROP FUNCTION IF EXISTS fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID);
    DROP INDEX IF EXISTS idx_tickets_request_id;
    DROP TABLE IF EXISTS activities CASCADE;
    DROP TABLE IF EXISTS tickets CASCADE;
    DROP TABLE IF EXISTS dispensers CASCADE;
    DROP TABLE IF EXISTS departments CASCADE;
  `);

  // Create base tables matching the live schema
  await client.query(`
    CREATE TABLE departments (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      name VARCHAR(100) NOT NULL,
      code VARCHAR(20) NOT NULL,
      prefix VARCHAR(5) DEFAULT 'A',
      current_sequence INTEGER DEFAULT 100,
      estimated_wait_time INTEGER DEFAULT 10,
      queue_status VARCHAR(20) DEFAULT 'active',
      active BOOLEAN DEFAULT TRUE,
      is_deleted BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE dispensers (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      dispenser_id VARCHAR(50) NOT NULL,
      name VARCHAR(100) NOT NULL,
      enabled BOOLEAN DEFAULT TRUE,
      is_deleted BOOLEAN DEFAULT FALSE,
      status VARCHAR(20) DEFAULT 'online',
      last_ping TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE tickets (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      ticket_number VARCHAR(20) NOT NULL,
      department_id UUID NOT NULL REFERENCES departments(id),
      patient_id UUID,
      patient_name VARCHAR(100),
      patient_phone VARCHAR(20),
      priority VARCHAR(20) DEFAULT 'normal',
      estimated_wait_time INTEGER DEFAULT 10,
      status VARCHAR(20) DEFAULT 'waiting',
      generated_at TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE activities (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      action VARCHAR(50) NOT NULL,
      ticket_id UUID,
      department_id UUID,
      details TEXT,
      "user" VARCHAR(50) DEFAULT 'system',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Apply the verified legacy 6-parameter function (what's currently live)
  await client.query(`
    CREATE OR REPLACE FUNCTION fn_generate_ticket(
        p_department_id UUID,
        p_patient_name TEXT DEFAULT NULL,
        p_patient_phone TEXT DEFAULT NULL,
        p_priority TEXT DEFAULT 'normal',
        p_dispenser_id UUID DEFAULT NULL,
        p_patient_id UUID DEFAULT NULL
    )
    RETURNS tickets AS $$
    DECLARE
        v_dept departments%ROWTYPE;
        v_new_ticket tickets%ROWTYPE;
        v_ticket_number TEXT;
    BEGIN
        SELECT * INTO v_dept FROM departments WHERE id = p_department_id FOR UPDATE;
        UPDATE departments SET current_sequence = current_sequence + 1, updated_at = NOW()
        WHERE id = p_department_id RETURNING * INTO v_dept;
        v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, 3, '0');
        INSERT INTO tickets (ticket_number, department_id, patient_id, patient_name, patient_phone, priority, status, generated_at)
        VALUES (v_ticket_number, p_department_id, p_patient_id, p_patient_name, p_patient_phone, COALESCE(p_priority, 'normal'), 'waiting', NOW())
        RETURNING * INTO v_new_ticket;
        RETURN v_new_ticket;
    END;
    $$ LANGUAGE plpgsql;
  `);

  // Seed test department
  const deptRes = await client.query(`
    INSERT INTO departments (name, code, prefix, current_sequence)
    VALUES ('Outpatient Clinic', 'OPD', 'A', 100)
    RETURNING id;
  `);

  console.log('  ✅ Base schema and legacy function loaded.');
  return deptRes.rows[0].id;
}

// ─── Migration Application ──────────────────────────────────────────────────
async function applyMigration(client) {
  console.log('\n━━━ Step B: Applying Actual Migration File ━━━');

  const migrationPath = path.resolve(__dirname, '../../supabase/migrations/20260914000001_ticket_issuance_idempotency.sql');
  if (!fs.existsSync(migrationPath)) {
    console.error(`  🛑 Migration file not found: ${migrationPath}`);
    process.exit(1);
  }

  const migrationSql = fs.readFileSync(migrationPath, 'utf8');
  console.log(`  Applying: ${path.basename(migrationPath)}`);
  await client.query(migrationSql);
  console.log('  ✅ Migration applied successfully.');

  // Verify request_id column
  const colCheck = await client.query(`
    SELECT column_name, data_type 
    FROM information_schema.columns 
    WHERE table_name = 'tickets' AND column_name = 'request_id';
  `);
  assertEqual(colCheck.rows.length, 1, 'request_id column exists');
  assertEqual(colCheck.rows[0].data_type, 'uuid', 'request_id is UUID type');
}

// ─── Test 1: Old Caller Named-Argument Compatibility ─────────────────────────
async function testOldCallerCompatibility(client, deptId) {
  console.log('\n━━━ Test 1: Old Caller Named-Argument Compatibility ━━━');

  const res = await client.query(`
    SELECT * FROM fn_generate_ticket(
      p_department_id => $1::UUID,
      p_patient_name => $2::TEXT,
      p_patient_phone => $3::TEXT,
      p_priority => $4::TEXT,
      p_dispenser_id => NULL
    );
  `, [deptId, 'Legacy Patient', '03001112233', 'normal']);

  assert(res.rows.length === 1, 'Old caller returns one row');
  assertEqual(res.rows[0].ticket_number, 'A101', 'First ticket is A101');
  assert(res.rows[0].request_id === null, 'request_id is NULL for old callers');
}

// ─── Test 2: True Concurrent Identical Requests ──────────────────────────────
async function testConcurrentIdempotency(deptId) {
  console.log('\n━━━ Test 2: True Concurrency (10 Separate Connections) ━━━');

  const testRequestId = 'a0000000-0000-0000-0000-000000000001';
  const CONCURRENCY = 10;

  // Create a connection pool for true concurrent execution
  const pool = new Pool({
    ...testDbConfig,
    max: CONCURRENCY,
  });

  const startTime = Date.now();

  // Each promise uses its OWN connection from the pool
  const concurrentCalls = Array.from({ length: CONCURRENCY }).map(async (_, i) => {
    const poolClient = await pool.connect();
    try {
      const res = await poolClient.query(`
        SELECT * FROM fn_generate_ticket(
          p_department_id => $1::UUID,
          p_patient_name => $2::TEXT,
          p_patient_phone => $3::TEXT,
          p_priority => $4::TEXT,
          p_dispenser_id => NULL,
          p_request_id => $5::UUID
        );
      `, [deptId, 'Concurrent Patient', '03009998877', 'normal', testRequestId]);
      return { index: i, ticket: res.rows[0], error: null };
    } catch (err) {
      return { index: i, ticket: null, error: err };
    } finally {
      poolClient.release();
    }
  });

  const results = await Promise.all(concurrentCalls);
  const elapsed = Date.now() - startTime;
  console.log(`  ⏱️  ${CONCURRENCY} concurrent requests completed in ${elapsed}ms`);

  // Analyze results
  const successes = results.filter(r => r.ticket !== null);
  const errors = results.filter(r => r.error !== null);

  assert(successes.length === CONCURRENCY, `All ${CONCURRENCY} concurrent requests succeeded (got ${successes.length} successes, ${errors.length} errors)`);

  if (errors.length > 0) {
    errors.forEach(e => console.error(`    Connection ${e.index} error: ${e.error.message}`));
  }

  if (successes.length > 0) {
    const firstTicketId = successes[0].ticket.id;
    const firstTicketNum = successes[0].ticket.ticket_number;
    let allSame = true;

    for (const s of successes) {
      if (s.ticket.id !== firstTicketId || s.ticket.ticket_number !== firstTicketNum) {
        allSame = false;
        console.error(`    Mismatch: Connection ${s.index} got ticket ${s.ticket.ticket_number} (${s.ticket.id}), expected ${firstTicketNum} (${firstTicketId})`);
      }
    }

    assert(allSame, `All ${successes.length} results returned the identical ticket (${firstTicketNum})`);

    // Verify sequence advanced only once
    const seqClient = await pool.connect();
    try {
      const seqRes = await seqClient.query('SELECT current_sequence FROM departments WHERE id = $1', [deptId]);
      // A101 was old caller (sequence 101), concurrent batch should be A102 (sequence 102)
      assertEqual(seqRes.rows[0].current_sequence, 102, 'Sequence advanced exactly once for concurrent batch');
    } finally {
      seqClient.release();
    }
  }

  await pool.end();
  return results;
}

// ─── Test 3: Conflicting Parameters Rejection ────────────────────────────────
async function testConflictingParameters(client, deptId) {
  console.log('\n━━━ Test 3: Conflicting Parameters Rejection ━━━');

  const testRequestId = 'a0000000-0000-0000-0000-000000000001';
  let conflictError = null;

  try {
    await client.query(`
      SELECT * FROM fn_generate_ticket(
        p_department_id => $1::UUID,
        p_patient_name => $2::TEXT,
        p_patient_phone => $3::TEXT,
        p_priority => $4::TEXT,
        p_dispenser_id => NULL,
        p_request_id => $5::UUID
      );
    `, [deptId, 'DIFFERENT Name', '03009998877', 'normal', testRequestId]);
  } catch (err) {
    conflictError = err;
  }

  assert(conflictError !== null, 'Conflicting parameters raise an error');
  if (conflictError) {
    assertEqual(conflictError.code, '23505', 'Error code is 23505 (unique_violation)');
    assert(
      conflictError.message.includes('conflicting parameters'),
      `Error message mentions conflicting parameters: "${conflictError.message}"`
    );
  }
}

// ─── Test 4: Lost-Response Recovery ──────────────────────────────────────────
async function testLostResponseRecovery(client) {
  console.log('\n━━━ Test 4: Lost-Response Recovery ━━━');

  const testRequestId = 'a0000000-0000-0000-0000-000000000001';

  const recoveryRes = await client.query(`
    SELECT * FROM tickets WHERE request_id = $1::UUID;
  `, [testRequestId]);

  assertEqual(recoveryRes.rows.length, 1, 'Exactly one ticket for request_id');
  assert(recoveryRes.rows[0].ticket_number !== null, `Recovered ticket: ${recoveryRes.rows[0].ticket_number}`);
}

// ─── Test 5: New Request ID Creates New Ticket ───────────────────────────────
async function testNewRequestId(client, deptId) {
  console.log('\n━━━ Test 5: New Request ID Creates New Ticket ━━━');

  const newRequestId = 'b0000000-0000-0000-0000-000000000002';

  const res = await client.query(`
    SELECT * FROM fn_generate_ticket(
      p_department_id => $1::UUID,
      p_patient_name => $2::TEXT,
      p_patient_phone => $3::TEXT,
      p_priority => $4::TEXT,
      p_dispenser_id => NULL,
      p_request_id => $5::UUID
    );
  `, [deptId, 'New Patient', '03005556677', 'normal', newRequestId]);

  assertEqual(res.rows[0].ticket_number, 'A103', 'New request ID creates ticket A103');
  assertEqual(res.rows[0].request_id, newRequestId, 'request_id stored correctly');
}

// ─── Test 6: NULL Request ID (Legacy Behavior) ──────────────────────────────
async function testNullRequestIdLegacy(client, deptId) {
  console.log('\n━━━ Test 6: NULL Request ID Allows Multiple Tickets ━━━');

  const res1 = await client.query(`
    SELECT * FROM fn_generate_ticket(
      p_department_id => $1::UUID,
      p_patient_name => $2::TEXT,
      p_patient_phone => $3::TEXT,
      p_priority => $4::TEXT
    );
  `, [deptId, 'Walk-in A', '03001111111', 'normal']);

  const res2 = await client.query(`
    SELECT * FROM fn_generate_ticket(
      p_department_id => $1::UUID,
      p_patient_name => $2::TEXT,
      p_patient_phone => $3::TEXT,
      p_priority => $4::TEXT
    );
  `, [deptId, 'Walk-in B', '03002222222', 'normal']);

  assertEqual(res1.rows[0].ticket_number, 'A104', 'First NULL request_id ticket is A104');
  assertEqual(res2.rows[0].ticket_number, 'A105', 'Second NULL request_id ticket is A105');
  assert(res1.rows[0].id !== res2.rows[0].id, 'Two distinct tickets created');
}

// ─── Test 7: Function Permission Verification ───────────────────────────────
async function testFunctionPermissions(client) {
  console.log('\n━━━ Test 7: Function Permissions from pg_catalog ━━━');

  // Check function signature in pg_catalog
  const funcRes = await client.query(`
    SELECT 
      p.proname,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
      pg_catalog.pg_get_function_result(p.oid) AS return_type,
      p.prosecdef AS security_definer,
      p.provolatile AS volatility,
      array_to_string(p.proacl, ', ') AS acl
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'fn_generate_ticket' AND n.nspname = 'public';
  `);

  assertEqual(funcRes.rows.length, 1, 'Exactly one fn_generate_ticket in public schema (no ambiguous overloads)');

  if (funcRes.rows.length === 1) {
    const func = funcRes.rows[0];
    console.log(`  Function: ${func.proname}(${func.identity_args})`);
    console.log(`  Returns: ${func.return_type}`);
    console.log(`  Security Definer: ${func.security_definer}`);
    console.log(`  Volatility: ${func.volatility}`);
    console.log(`  ACL: ${func.acl || '(default — owner only)'}`);

    assert(
      func.identity_args.includes('p_request_id'),
      'Function signature includes p_request_id parameter'
    );
    assertEqual(func.return_type, 'tickets', 'Function returns tickets row type');

    // Verify the 7-parameter signature
    const paramCount = func.identity_args.split(',').length;
    assertEqual(paramCount, 7, 'Function has exactly 7 parameters');
  }

  // Verify no duplicate overloads exist
  const overloadRes = await client.query(`
    SELECT COUNT(*) AS count
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'fn_generate_ticket' AND n.nspname = 'public';
  `);
  assertEqual(parseInt(overloadRes.rows[0].count), 1, 'No duplicate function overloads (42725 risk eliminated)');
}

// ─── Test 8: Unique Index Verification ───────────────────────────────────────
async function testUniqueIndex(client) {
  console.log('\n━━━ Test 8: Unique Index on request_id ━━━');

  const idxRes = await client.query(`
    SELECT indexname, indexdef 
    FROM pg_indexes 
    WHERE tablename = 'tickets' AND indexname = 'idx_tickets_request_id';
  `);

  assertEqual(idxRes.rows.length, 1, 'Partial unique index idx_tickets_request_id exists');
  if (idxRes.rows.length === 1) {
    const def = idxRes.rows[0].indexdef;
    assert(def.includes('UNIQUE'), 'Index is UNIQUE');
    assert(def.includes('WHERE'), 'Index has WHERE clause (partial — excludes NULLs)');
    console.log(`  Index definition: ${def}`);
  }
}

// ─── Main Runner ─────────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' QMS Isolated PostgreSQL Integration Test Suite');
  console.log(' Target: localhost:' + PG_PORT + '/' + PG_TEST_DB);
  console.log('═══════════════════════════════════════════════════════════════');

  // Step 0: Create test database
  await ensureTestDatabase();

  // Connect to test database
  const client = new Client(testDbConfig);
  await client.connect();
  console.log(`✅ Connected to ${PG_TEST_DB}.`);

  try {
    // Step A: Load base schema
    const deptId = await setupSchema(client);

    // Step B: Apply actual migration
    await applyMigration(client);

    // Run tests
    await testOldCallerCompatibility(client, deptId);
    await testConcurrentIdempotency(deptId); // Uses Pool for true concurrency
    await testConflictingParameters(client, deptId);
    await testLostResponseRecovery(client);
    await testNewRequestId(client, deptId);
    await testNullRequestIdLegacy(client, deptId);
    await testFunctionPermissions(client);
    await testUniqueIndex(client);

    // ─── Summary ─────────────────────────────────────────────────────────
    console.log('\n═══════════════════════════════════════════════════════════════');
    console.log(` Results: ${passed} passed, ${failed} failed`);
    if (failures.length > 0) {
      console.log(' Failures:');
      failures.forEach(f => console.log(`   ❌ ${f}`));
    }
    console.log('═══════════════════════════════════════════════════════════════');

    // PostgREST verification gap notice
    console.log('\n⚠️  POSTGREST VERIFICATION GAP:');
    console.log('   These tests verify PostgreSQL named-argument calls (p_param => value).');
    console.log('   They do NOT verify PostgREST HTTP JSON-body dispatch.');
    console.log('   PostgREST named-argument resolution via {"p_department_id": "..."} JSON');
    console.log('   requires a running PostgREST instance or Supabase staging environment.');
    console.log('   This gap must be verified before applying the migration to live Supabase.');

  } finally {
    await client.end();
  }

  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('❌ Unhandled error:', safeErrorMessage(err));
  process.exit(1);
});
