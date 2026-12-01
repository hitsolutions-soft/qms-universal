/**
 * Verification of Issuance Tracing, Schema Migration Enforcement, and Legacy Compatibility
 * Runs strictly against isolated in-memory stubs (ZERO live network / Supabase writes).
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-key-12345';

const assert = require('assert');
const supabaseManager = require('../config/supabase');
const createMockSupabaseClient = require('../config/mockSupabaseClient');
const dal = require('../config/supabaseDAL');

async function runTraceSuite() {
  console.log('🧪 Starting Issuance Trace & Schema Migration Enforcement Test Suite...\n');

  // Inject fresh mock client
  const mockClient = createMockSupabaseClient();
  supabaseManager._serviceClient = mockClient;
  supabaseManager._anonClient = mockClient;
  supabaseManager._isOfflineMode = true;
  supabaseManager._state = 'CONNECTED';

  // ==========================================================================
  // Test 1: Trace against unmigrated 6-parameter schema with updated requestId
  // ==========================================================================
  console.log('--- Test 1: Updated Dispenser Issuance against Unmigrated 6-Parameter Schema ---');
  mockClient.setIdempotencyMigrationApplied(false);
  dal.setIdempotencySupport(null); // Clear cache

  const updatedDispenserPayload = {
    departmentId: 'dept-opd-01',
    patientName: 'Test Patient',
    patientPhone: '03001234567',
    priority: 'normal',
    dispenserId: 'disp-01',
    requestId: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'
  };

  console.log('Tracing updated dispenser issuance payload:');
  console.log('  Frontend arguments:', JSON.stringify(updatedDispenserPayload, null, 2));

  let migrationErrorThrown = false;
  try {
    await dal.generateTicket(updatedDispenserPayload);
  } catch (err) {
    migrationErrorThrown = true;
    console.log(`  Captured expected error: [${err.code}] ${err.message}`);
    assert.strictEqual(err.code, 'SCHEMA_MIGRATION_REQUIRED', 'Error code must be SCHEMA_MIGRATION_REQUIRED');
    assert.strictEqual(err.status, 503, 'HTTP status must be 503');
  }

  assert.ok(migrationErrorThrown, 'Issuance with requestId MUST fail when migration is missing');
  console.log('✅ PASS: Issuance halted before RPC. Did not silently discard requestId or falsely claim duplicate protection.\n');

  // ==========================================================================
  // Test 2: Unmigrated schema recovery attempt
  // ==========================================================================
  console.log('--- Test 2: Recovery Attempt against Unmigrated Schema ---');
  let recoveryErrorThrown = false;
  try {
    await dal.getTicketByRequestId('9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d');
  } catch (err) {
    recoveryErrorThrown = true;
    assert.strictEqual(err.code, 'SCHEMA_MIGRATION_REQUIRED');
  }
  assert.ok(recoveryErrorThrown, 'Recovery lookup MUST reject with SCHEMA_MIGRATION_REQUIRED when request_id column is missing');
  console.log('✅ PASS: Recovery route rejects with SCHEMA_MIGRATION_REQUIRED on unmigrated schema.\n');

  // ==========================================================================
  // Test 3: Legacy Caller Compatibility against 6-Parameter Schema
  // ==========================================================================
  console.log('--- Test 3: Legacy Caller Compatibility without requestId ---');
  const legacyPayload = {
    departmentId: 'dept-opd-01',
    patientName: 'Legacy Caller',
    priority: 'normal'
  };

  // Legacy callers do not provide requestId; DAL should not mandate idempotency migration
  const legacyTicket = await dal.generateTicket(legacyPayload);
  assert.ok(legacyTicket, 'Legacy caller without requestId must successfully generate ticket');
  assert.strictEqual(legacyTicket.patientName, 'Legacy Caller');
  console.log(`✅ PASS: Legacy caller issued ticket ${legacyTicket.ticketNumber} cleanly without requestId.\n`);

  // ==========================================================================
  // Test 4: Migrated 7-Parameter Schema Trace (Full Idempotency Pipeline)
  // ==========================================================================
  console.log('--- Test 4: Migrated Schema Trace (Full Idempotency Pipeline) ---');
  mockClient.setIdempotencyMigrationApplied(true);
  dal.setIdempotencySupport(null); // Clear cache

  const reqId = 'c73a038b-4d43-4ba9-9fa2-86927d14d2e8';
  const ticket1 = await dal.generateTicket({
    departmentId: 'dept-opd-01',
    patientName: 'Idempotent Patient',
    requestId: reqId
  });

  assert.ok(ticket1, 'Migrated schema creates ticket');
  console.log(`  Generated initial ticket: ${ticket1.ticketNumber} (ID: ${ticket1.id})`);

  // Concurrent/duplicate retry with identical requestId
  const ticket2 = await dal.generateTicket({
    departmentId: 'dept-opd-01',
    patientName: 'Idempotent Patient',
    requestId: reqId
  });

  assert.strictEqual(ticket1.id, ticket2.id, 'Duplicate request must return exact same ticket ID');
  assert.strictEqual(ticket1.ticketNumber, ticket2.ticketNumber, 'Duplicate request must return exact same ticket number');
  console.log(`✅ PASS: Retry with identical requestId returned original ticket without advancing sequence.\n`);

  // Conflicting parameters test
  console.log('--- Test 5: Parameter Conflict Rejection ---');
  let conflictCaught = false;
  try {
    await dal.generateTicket({
      departmentId: 'dept-lab-02', // Conflicting department
      patientName: 'Different Patient',
      requestId: reqId
    });
  } catch (err) {
    conflictCaught = true;
    assert.strictEqual(err.code, '23505', 'Conflicting parameter error code must be 23505');
  }
  assert.ok(conflictCaught, 'Conflicting parameter with same requestId must be rejected');
  console.log('✅ PASS: Parameter conflict rejected with code 23505.\n');

  // Recovery lookup test
  console.log('--- Test 6: Lost-Response Recovery ---');
  const recoveredTicket = await dal.getTicketByRequestId(reqId);
  assert.ok(recoveredTicket, 'Recovery returns committed ticket');
  assert.strictEqual(recoveredTicket.id, ticket1.id);
  console.log(`✅ PASS: Recovery lookup returned original committed ticket ${recoveredTicket.ticketNumber}.\n`);

  console.log('🎉 ALL ISSUANCE TRACE & SCHEMA MIGRATION TESTS PASSED!');
}

runTraceSuite().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
