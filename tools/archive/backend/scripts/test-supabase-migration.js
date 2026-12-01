/**
 * test-supabase-migration.js
 * Comprehensive test script for Supabase PostgreSQL migration verification.
 *
 * Verifies:
 * 1. Supabase DAL exports & function signatures
 * 2. DatabaseManager interface compliance
 * 3. Route imports and Express router mounting
 * 4. Normalization helper mapping (_id compatibility, camelCase)
 * 5. Optional live connectivity test if SUPABASE_URL and key are provided
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

async function runTests() {
  console.log('🧪 Starting Supabase Migration Verification Tests...\n');
  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  ✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${message}`);
      failed++;
    }
  }

  // ── Test 1: DAL Module & Methods ──
  console.log('📋 Test Group 1: Supabase DAL Structure & Methods');
  try {
    const dal = require('../config/supabaseDAL');
    assert(typeof dal.getDepartments === 'function', 'dal.getDepartments is defined');
    assert(typeof dal.getDepartmentById === 'function', 'dal.getDepartmentById is defined');
    assert(typeof dal.createDepartment === 'function', 'dal.createDepartment is defined');
    assert(typeof dal.updateDepartment === 'function', 'dal.updateDepartment is defined');
    assert(typeof dal.deleteDepartment === 'function', 'dal.deleteDepartment is defined');

    assert(typeof dal.getCounters === 'function', 'dal.getCounters is defined');
    assert(typeof dal.getCounterById === 'function', 'dal.getCounterById is defined');
    assert(typeof dal.createCounter === 'function', 'dal.createCounter is defined');
    assert(typeof dal.updateCounter === 'function', 'dal.updateCounter is defined');
    assert(typeof dal.deleteCounter === 'function', 'dal.deleteCounter is defined');

    assert(typeof dal.callNextTicket === 'function', 'dal.callNextTicket (RPC) is defined');
    assert(typeof dal.completeTicket === 'function', 'dal.completeTicket (RPC) is defined');
    assert(typeof dal.skipTicket === 'function', 'dal.skipTicket (RPC) is defined');
    assert(typeof dal.cancelTicket === 'function', 'dal.cancelTicket (RPC) is defined');
    assert(typeof dal.transferTicket === 'function', 'dal.transferTicket (RPC) is defined');
    assert(typeof dal.recallTicket === 'function', 'dal.recallTicket (RPC) is defined');
    assert(typeof dal.generateTicket === 'function', 'dal.generateTicket (RPC) is defined');

    assert(typeof dal.getDispensers === 'function', 'dal.getDispensers is defined');
    assert(typeof dal.getDisplays === 'function', 'dal.getDisplays is defined');
    assert(typeof dal.getUsers === 'function', 'dal.getUsers is defined');
    assert(typeof dal.getSystemSettings === 'function', 'dal.getSystemSettings is defined');
    assert(typeof dal.upsertSystemSettings === 'function', 'dal.upsertSystemSettings is defined');
    assert(typeof dal.getActivities === 'function', 'dal.getActivities is defined');
  } catch (err) {
    assert(false, `DAL require failed: ${err.message}`);
  }

  // ── Test 2: Normalization Helper ──
  console.log('\n📋 Test Group 2: normalizeRow Helper');
  try {
    const { normalizeRow } = require('../config/supabaseDAL');
    const sampleRow = {
      id: '123e4567-e89b-12d3-a456-426614174000',
      counter_number: 5,
      department_id: 'dept-1',
      tickets_served_today: 10,
      is_deleted: false,
      created_at: '2026-08-22T00:00:00Z'
    };

    const normalized = normalizeRow(sampleRow);
    assert(normalized._id === sampleRow.id, '_id alias matches id for frontend compatibility');
    assert(normalized.counterNumber === 5, 'snake_case counter_number mapped to camelCase counterNumber');
    assert(normalized.departmentId === 'dept-1', 'snake_case department_id mapped to camelCase departmentId');
    assert(normalized.ticketsServedToday === 10, 'snake_case tickets_served_today mapped to camelCase ticketsServedToday');
    assert(normalized.isDeleted === false, 'snake_case is_deleted mapped to camelCase isDeleted');
    assert(normalized.createdAt === sampleRow.created_at, 'snake_case created_at mapped to camelCase createdAt');
  } catch (err) {
    assert(false, `normalizeRow test failed: ${err.message}`);
  }

  // ── Test 3: DatabaseManager Interface Compliance ──
  console.log('\n📋 Test Group 3: DatabaseManager Interface Compliance');
  try {
    const dbManager = require('../config/database');
    assert(typeof dbManager.connect === 'function', 'dbManager.connect() exists');
    assert(typeof dbManager.isConnected === 'function', 'dbManager.isConnected() exists');
    assert(typeof dbManager.waitForConnection === 'function', 'dbManager.waitForConnection() exists');
    assert(typeof dbManager.getHealthReport === 'function', 'dbManager.getHealthReport() exists');
    assert(typeof dbManager.close === 'function', 'dbManager.close() exists');

    const report = dbManager.getHealthReport();
    assert(report.dbName === 'supabase_postgres', 'Health report reflects Supabase PostgreSQL');
    assert(report.database === 'Disconnected' || report.database === 'Connected', 'Health report has legacy database field');
  } catch (err) {
    assert(false, `DatabaseManager test failed: ${err.message}`);
  }

  // ── Test 4: Route Module Imports & Router Exports ──
  console.log('\n📋 Test Group 4: Route Module Syntax & Router Exports');
  const routeFiles = [
    'counters',
    'tickets',
    'departments',
    'auth',
    'dispensers',
    'displays',
    'settings',
    'analytics',
    'activities',
    'system',
    'backup'
  ];

  for (const file of routeFiles) {
    try {
      const routeModule = require(`../routes/${file}`);
      assert(typeof routeModule === 'function' && typeof routeModule.use === 'function', `routes/${file}.js exports an Express Router`);
    } catch (err) {
      assert(false, `routes/${file}.js failed to load: ${err.message}`);
    }
  }

  // ── Test 5: Live Connectivity (if configured in .env) ──
  console.log('\n📋 Test Group 5: Supabase Live Connectivity Check');
  const supabaseManager = require('../config/supabase');
  if (supabaseManager.isConfigured()) {
    console.log('  ℹ️ Supabase environment variables detected, testing live connection...');
    try {
      const connected = await supabaseManager.initialize();
      assert(connected, 'Live Supabase connection initialized successfully');
      if (connected) {
        const report = await supabaseManager.getHealthReport();
        assert(report.connected === true, 'Supabase live health check passed');
        console.log(`  ℹ️ Live latency: ${report.latencyMs}ms`);
      }
    } catch (err) {
      assert(false, `Live Supabase connection test failed: ${err.message}`);
    }
  } else {
    console.log('  ℹ️ Supabase credentials not set in backend/.env (skipping live query test).');
    console.log('  ℹ️ Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to enable live integration tests.');
  }

  // ── Summary ──
  console.log('\n' + '='.repeat(50));
  console.log(`📊 Test Summary: ${passed} Passed, ${failed} Failed`);
  console.log('='.repeat(50));

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('❌ Unhandled test runner error:', err);
  process.exit(1);
});
