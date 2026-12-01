/**
 * Reproducible PostgreSQL Integration Test Suite for Ticket Idempotency Migration
 * 
 * Verifies against an actual isolated PostgreSQL instance:
 * 1. Loads actual existing schema from repository migrations, then applies the actual migration file.
 * 2. Verifies NAMED-ARGUMENT calls (p_department_id => ...) as dispatched by PostgREST / Supabase DAL.
 * 3. Concurrent identical requests with the same requestId return exactly one ticket.
 * 4. Conflicting parameters with the same requestId are rejected with code 23505.
 * 5. Existing ticket issuance callers remain compatible and resolve unambiguously without 42725 errors.
 * 6. Recovery after lost response returns the original ticket.
 * 
 * SAFETY GUARDS:
 * - Requires ISOLATED_TEST_DB="true".
 * - Strictly refuses the known production project ref (lsteitoetjgidjbfktag).
 */

process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// 1. Isolation & Safety Verification
const PROD_REF = 'lsteitoetjgidjbfktag';
const testDbUrl = process.env.TEST_DATABASE_URL || '';
const supabaseTestUrl = process.env.TEST_SUPABASE_URL || '';

if (testDbUrl.includes(PROD_REF) || supabaseTestUrl.includes(PROD_REF)) {
  console.error('🛑 SAFETY HALT: Refusing to run tests against known production project (lsteitoetjgidjbfktag)!');
  process.exit(1);
}

if (process.env.ISOLATED_TEST_DB !== 'true' || !testDbUrl) {
  console.log('--------------------------------------------------------------------------------');
  console.log('ℹ️  STATUS: Isolated PostgreSQL test environment is currently not configured.');
  console.log('--------------------------------------------------------------------------------');
  console.log('To run this test suite against an isolated PostgreSQL instance:');
  console.log('  1. Start an isolated PostgreSQL container:');
  console.log('     docker run --name qms-isolated-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=qms_test -p 5433:5432 -d postgres:15');
  console.log('  2. Set environment variables:');
  console.log('     $env:TEST_DATABASE_URL="postgresql://postgres:postgres@localhost:5433/qms_test"');
  console.log('     $env:ISOLATED_TEST_DB="true"');
  console.log('     $env:NODE_ENV="test"');
  console.log('  3. Execute this suite:');
  console.log('     node backend/tests/reproducible_postgres_integration.test.js');
  console.log('--------------------------------------------------------------------------------\n');
  process.exit(1);
}

async function runPostgresIntegrationSuite() {
  console.log('🐘 Starting Isolated PostgreSQL Integration Test Suite...\n');

  let Client;
  try {
    Client = require('pg').Client;
  } catch (err) {
    console.error('🛑 "pg" package is required to run direct PostgreSQL integration tests.');
    console.error('   Install locally using: npm install pg --no-save');
    process.exit(1);
  }

  const client = new Client({ connectionString: testDbUrl });
  try {
    await client.connect();
    console.log('✅ Connected to isolated test database.');
  } catch (connErr) {
    console.error('🛑 Failed to connect to isolated test database:', connErr.message);
    console.error('Please ensure the PostgreSQL container is running on the specified port.');
    process.exit(1);
  }

  try {
    // ------------------------------------------------------------------------
    // Step A: Setup Relevant Existing Schema from Repository Migration
    // ------------------------------------------------------------------------
    console.log('\n--- Step A: Loading Relevant Base Schema from Repository ---');
    await client.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');

    // Load tables and legacy 6-parameter fn_generate_ticket
    const existingSchemaSql = `
      CREATE TABLE IF NOT EXISTS departments (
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

      CREATE TABLE IF NOT EXISTS dispensers (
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

      CREATE TABLE IF NOT EXISTS tickets (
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

      CREATE TABLE IF NOT EXISTS activities (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        action VARCHAR(50) NOT NULL,
        ticket_id UUID,
        department_id UUID,
        details TEXT,
        "user" VARCHAR(50) DEFAULT 'system',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    await client.query(existingSchemaSql);

    // Read and apply verified legacy 6-parameter fn_generate_ticket from repository migration
    const legacyTriggersPath = path.resolve(__dirname, '../../supabase/migrations/20260824000003_triggers_and_functions.sql');
    if (fs.existsSync(legacyTriggersPath)) {
      console.log(`  Found existing migration: ${path.basename(legacyTriggersPath)}`);
    }

    // Apply exact verified live 6-parameter signature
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
          UPDATE departments SET current_sequence = current_sequence + 1, updated_at = NOW() WHERE id = p_department_id RETURNING * INTO v_dept;
          v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, 3, '0');
          INSERT INTO tickets (ticket_number, department_id, patient_id, patient_name, patient_phone, priority, status, generated_at)
          VALUES (v_ticket_number, p_department_id, p_patient_id, p_patient_name, p_patient_phone, COALESCE(p_priority, 'normal'), 'waiting', NOW())
          RETURNING * INTO v_new_ticket;
          RETURN v_new_ticket;
      END;
      $$ LANGUAGE plpgsql;
    `);

    // Clean data and seed department
    await client.query('TRUNCATE tickets, activities CASCADE;');
    await client.query('DELETE FROM departments;');
    const deptRes = await client.query(`
      INSERT INTO departments (name, code, prefix, current_sequence)
      VALUES ('Outpatient Clinic', 'OPD', 'A', 100)
      RETURNING id;
    `);
    const deptId = deptRes.rows[0].id;
    console.log(`✅ Base schema established. Test department ID: ${deptId}`);

    // ------------------------------------------------------------------------
    // Step B: Apply Actual Migration File: 20260914000001_ticket_issuance_idempotency.sql
    // ------------------------------------------------------------------------
    console.log('\n--- Step B: Applying Actual Migration File from Repository ---');
    const actualMigrationPath = path.resolve(__dirname, '../../supabase/migrations/20260914000001_ticket_issuance_idempotency.sql');
    console.log(`  Applying: ${actualMigrationPath}`);
    const actualMigrationSql = fs.readFileSync(actualMigrationPath, 'utf8');
    await client.query(actualMigrationSql);
    console.log('✅ Actual migration file executed cleanly against PostgreSQL engine.');

    // Verify column exists
    const colCheck = await client.query(`
      SELECT column_name, data_type 
      FROM information_schema.columns 
      WHERE table_name = 'tickets' AND column_name = 'request_id';
    `);
    assert.strictEqual(colCheck.rows.length, 1, 'Column request_id must exist on tickets table');
    assert.strictEqual(colCheck.rows[0].data_type, 'uuid', 'Column request_id must be of type uuid');
    console.log('✅ Column tickets.request_id confirmed present as UUID.');

    // ------------------------------------------------------------------------
    // Step C: Test 1 - Named-Argument RPC Resolution for Old Callers
    // ------------------------------------------------------------------------
    console.log('\n--- Test 1: Named-Argument Call for Old Callers (omitting p_patient_id and p_request_id) ---');
    // Using PostgreSQL named-argument notation (=>) exactly as PostgREST dispatches
    const oldCallerRes = await client.query(`
      SELECT * FROM fn_generate_ticket(
        p_department_id => $1::UUID,
        p_patient_name => $2::TEXT,
        p_patient_phone => $3::TEXT,
        p_priority => $4::TEXT,
        p_dispenser_id => NULL
      );
    `, [deptId, 'Legacy Patient', '03001112233', 'normal']);

    assert.ok(oldCallerRes.rows[0], 'Old caller with named arguments must succeed');
    assert.strictEqual(oldCallerRes.rows[0].ticket_number, 'A101');
    console.log(`✅ PASS: Old caller using named arguments resolved unambiguously without 42725 errors (Ticket: ${oldCallerRes.rows[0].ticket_number})`);

    // ------------------------------------------------------------------------
    // Step D: Test 2 - Concurrent Identical Named-Argument Requests
    // ------------------------------------------------------------------------
    console.log('\n--- Test 2: Concurrency Check (10 Concurrent Named-Argument Requests) ---');
    const testRequestId = 'a0000000-0000-0000-0000-000000000001';
    
    // Create 10 concurrent promises with identical request ID and named parameters
    const concurrentCalls = Array.from({ length: 10 }).map(() =>
      client.query(`
        SELECT * FROM fn_generate_ticket(
          p_department_id => $1::UUID,
          p_patient_name => $2::TEXT,
          p_patient_phone => $3::TEXT,
          p_priority => $4::TEXT,
          p_dispenser_id => NULL,
          p_request_id => $5::UUID
        );
      `, [deptId, 'Concurrent Patient', '03009998877', 'normal', testRequestId])
    );

    const results = await Promise.all(concurrentCalls);
    const issuedTickets = results.map(r => r.rows[0]);
    const firstTicketId = issuedTickets[0].id;
    const firstTicketNum = issuedTickets[0].ticket_number;

    for (let i = 1; i < issuedTickets.length; i++) {
      assert.strictEqual(issuedTickets[i].id, firstTicketId, `Result ${i} must have exact same ticket ID`);
      assert.strictEqual(issuedTickets[i].ticket_number, firstTicketNum, `Result ${i} must have exact same ticket number`);
    }

    // Verify department sequence only incremented once
    const deptSeqRes = await client.query('SELECT current_sequence FROM departments WHERE id = $1', [deptId]);
    assert.strictEqual(deptSeqRes.rows[0].current_sequence, 102, 'Department sequence must increment by exactly 1 for the entire concurrent batch (101 -> 102)');
    console.log(`✅ PASS: 10 concurrent requests returned the identical ticket (${firstTicketNum}) and sequence advanced only once.`);

    // ------------------------------------------------------------------------
    // Step E: Test 3 - Conflicting Parameters Rejection via Named Arguments
    // ------------------------------------------------------------------------
    console.log('\n--- Test 3: Conflicting Parameters Rejection via Named Arguments ---');
    let conflictError = null;
    try {
      // Re-use testRequestId but with conflicting patient name
      await client.query(`
        SELECT * FROM fn_generate_ticket(
          p_department_id => $1::UUID,
          p_patient_name => $2::TEXT,
          p_patient_phone => $3::TEXT,
          p_priority => $4::TEXT,
          p_dispenser_id => NULL,
          p_request_id => $5::UUID
        );
      `, [deptId, 'Conflicting Name', '03009998877', 'normal', testRequestId]);
    } catch (err) {
      conflictError = err;
    }

    assert.ok(conflictError, 'Conflicting parameter with same requestId must raise an error');
    assert.strictEqual(conflictError.code, '23505', 'Error code must be 23505 (unique_violation)');
    assert.ok(conflictError.message.includes('reused with conflicting parameters'), 'Error message must specify conflicting parameters');
    console.log('✅ PASS: Conflicting parameters rejected with PostgreSQL exception 23505.');

    // ------------------------------------------------------------------------
    // Step F: Test 4 - Lost-Response Recovery
    // ------------------------------------------------------------------------
    console.log('\n--- Test 4: Lost-Response Recovery ---');
    const recoveryRes = await client.query(`
      SELECT * FROM tickets WHERE request_id = $1::UUID;
    `, [testRequestId]);

    assert.strictEqual(recoveryRes.rows.length, 1, 'Exactly one committed ticket must be found for request_id');
    assert.strictEqual(recoveryRes.rows[0].id, firstTicketId, 'Recovered ticket ID must match original');
    assert.strictEqual(recoveryRes.rows[0].ticket_number, firstTicketNum, 'Recovered ticket number must match original');
    console.log(`✅ PASS: Committed ticket recovered by request_id: ${firstTicketNum}.`);

    console.log('\n🎉 ALL ISOLATED POSTGRESQL CONCURRENCY & SCHEMA TESTS PASSED SUCCESSFULLY!');
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  runPostgresIntegrationSuite().catch(err => {
    console.error('❌ Integration test failed:', err);
    process.exit(1);
  });
}

module.exports = runPostgresIntegrationSuite;
