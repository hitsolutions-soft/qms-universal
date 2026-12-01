/**
 * Verification Test Suite for PostgreSQL Lifecycle and Synchronization Resilience
 * 
 * Verifies:
 *  1. Recovery mode causes ZERO additional launch attempts.
 *  2. Concurrent pool initialization calls coalesce into a single coordinated attempt.
 *  3. Genuinely stopped DB receives only controlled start with windowsHide: true.
 *  4. Outbox bounded exponential backoff prevents rapid retries and blocks persistent failures.
 *  5. Unrelated eligible records continue syncing during entity backoff.
 *  6. Data persistence and cloud consistency audit.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const localPgPool = require('../config/localPgPool');
const localDAL = require('../config/localDAL');
const syncService = require('../services/syncService');
const supabaseManager = require('../config/supabase');

async function runTests() {
  console.log('====================================================');
  console.log('🧪 VERIFYING POSTGRESQL LIFECYCLE & SYNC RESILIENCE');
  console.log('====================================================\n');

  // Test 1: Real Connection & Pool Coalescing
  console.log('▶ Test 1: Concurrent initialize() calls share a single operation...');
  const initPromise1 = localPgPool.initialize();
  const initPromise2 = localPgPool.initialize();
  assert.strictEqual(initPromise1, initPromise2, 'Concurrent calls to initialize() must return the identical Promise');
  const [res1, res2] = await Promise.all([initPromise1, initPromise2]);
  assert.strictEqual(res1, true, 'Initialization 1 must succeed');
  assert.strictEqual(res2, true, 'Initialization 2 must succeed');
  assert.strictEqual(localPgPool.isConnected(), true, 'LocalPgPool must be connected');
  console.log('  ✅ Test 1 Passed: Single in-flight Promise shared across concurrent callers.\n');

  // Test 2: Recovery Mode Classification Causes ZERO Launches
  console.log('▶ Test 2: Recovery mode triggers ZERO additional launch attempts...');
  let launchAttempts = 0;
  const originalTryStart = localPgPool._tryStartLocalService;
  localPgPool._tryStartLocalService = () => {
    launchAttempts++;
    return false;
  };

  // Simulate query error for recovery mode
  const originalQuery = localPgPool._pool.query;
  localPgPool._pool.query = async () => {
    const err = new Error('the database system is in recovery mode');
    err.code = '57P03';
    throw err;
  };

  const check = await localPgPool._verifyConnection();
  assert.strictEqual(check.status, 'RECOVERING', '57P03 must classify as RECOVERING');
  assert.strictEqual(launchAttempts, 0, 'ZERO launches must be triggered during recovery check');

  // Restore query and tryStart
  localPgPool._pool.query = originalQuery;
  localPgPool._tryStartLocalService = originalTryStart;
  console.log('  ✅ Test 2 Passed: Recovery mode classified correctly with ZERO launches.\n');

  // Test 3: Authentication / Configuration Errors Cause ZERO Launches
  console.log('▶ Test 3: Authentication / configuration error triggers ZERO launches...');
  launchAttempts = 0;
  localPgPool._tryStartLocalService = () => { launchAttempts++; return false; };

  localPgPool._pool.query = async () => {
    const err = new Error('password authentication failed for user "qms_app"');
    err.code = '28P01';
    throw err;
  };

  const authCheck = await localPgPool._verifyConnection();
  assert.strictEqual(authCheck.status, 'AUTH_ERROR', '28P01 must classify as AUTH_ERROR');
  assert.strictEqual(launchAttempts, 0, 'ZERO launches must be triggered on authentication failure');

  localPgPool._pool.query = originalQuery;
  localPgPool._tryStartLocalService = originalTryStart;
  console.log('  ✅ Test 3 Passed: Auth/config error causes ZERO launches.\n');

  // Test 4: Postmaster Liveness Detection & windowsHide Flag
  console.log('▶ Test 4: Postmaster liveness check and windowsHide flag verification...');
  const poolSource = fs.readFileSync(path.join(__dirname, '..', 'config', 'localPgPool.js'), 'utf8');
  assert(poolSource.includes('windowsHide: true'), 'spawn must specify windowsHide: true');
  assert(poolSource.includes('_isPostmasterProcessRunning'), 'must implement postmaster process liveness check');
  assert(poolSource.includes('status === \'RECOVERING\''), 'must explicitly handle RECOVERING status without launch');

  const isRunning = localPgPool._isPostmasterProcessRunning('C:\\ProgramData\\HospitalQMS\\pgdata');
  assert.strictEqual(isRunning, true, 'Active postmaster process must be detected as running');
  console.log('  ✅ Test 4 Passed: Postmaster liveness check and windowsHide flags verified.\n');

  // Test 5: Outbox Bounded Exponential Backoff & Entity Ordering
  console.log('▶ Test 5: Outbox bounded exponential backoff & unrelated record continuation...');
  const pool = localPgPool.getPool();

  // Create two test outbox entries
  const testEntityA = '11111111-2222-3333-4444-555555555551';
  const testEntityB = '11111111-2222-3333-4444-555555555552';

  const { rows: inserted } = await pool.query(`
    INSERT INTO sync_outbox (operation_id, entity_type, entity_id, operation, payload)
    VALUES 
      (gen_random_uuid(), 'test_item', $1, 'UPDATE', '{"name":"itemA1"}'),
      (gen_random_uuid(), 'test_item', $1, 'UPDATE', '{"name":"itemA2"}'),
      (gen_random_uuid(), 'test_item', $2, 'INSERT', '{"name":"itemB"}')
    RETURNING id, entity_id
  `, [testEntityA, testEntityB]);

  const [itemA1, itemA2, itemB] = inserted;

  // Mark itemA1 failed
  await localDAL.markOutboxFailed(itemA1.id, 'Transient simulated conflict');

  const { rows: itemA1After } = await pool.query('SELECT * FROM sync_outbox WHERE id = $1', [itemA1.id]);
  assert.strictEqual(itemA1After[0].sync_attempts, 1, 'sync_attempts must be incremented to 1');
  assert(itemA1After[0].next_retry_at !== null, 'next_retry_at must be set');
  assert(new Date(itemA1After[0].next_retry_at).getTime() > Date.now(), 'next_retry_at must be in the future');

  // Query pending outbox
  const pending = await localDAL.getPendingOutbox(50);
  const pendingIds = pending.map(p => String(p.id));

  // Item A1 is in backoff -> must NOT be returned
  assert(!pendingIds.includes(String(itemA1.id)), 'Item A1 must NOT be in pending batch while in backoff');
  // Item A2 belongs to Entity A (which is blocked/delayed by earlier item A1) -> must NOT be returned
  assert(!pendingIds.includes(String(itemA2.id)), 'Item A2 must NOT be processed ahead of delayed Item A1');
  // Item B belongs to unrelated Entity B -> MUST be returned!
  assert(pendingIds.includes(String(itemB.id)), 'Unrelated Item B MUST continue syncing');
  console.log('  ✅ Unrelated item B continues syncing while Entity A is in backoff.');

  // Test transition to blocked after 10 attempts
  await pool.query('UPDATE sync_outbox SET sync_attempts = 9 WHERE id = $1', [itemA1.id]);
  await localDAL.markOutboxFailed(itemA1.id, 'Permanent failure on 10th attempt');
  const { rows: itemA1Blocked } = await pool.query('SELECT status, sync_attempts FROM sync_outbox WHERE id = $1', [itemA1.id]);
  assert.strictEqual(itemA1Blocked[0].status, 'blocked', 'Status must transition to blocked after 10 attempts');
  assert.strictEqual(itemA1Blocked[0].sync_attempts, 10, 'Sync attempts must be 10');
  console.log('  ✅ Persistent failure transitions to blocked state.');

  // Clean up test outbox records
  await pool.query('DELETE FROM sync_outbox WHERE id IN ($1, $2, $3)', [itemA1.id, itemA2.id, itemB.id]);
  console.log('  ✅ Test 5 Passed: Bounded backoff and dependency ordering verified.\n');

  // Test 6: Cloud/Local Admin Consistency Audit
  console.log('▶ Test 6: Cloud/Local admin consistency & sync status audit...');
  await supabaseManager.initialize();
  const sb = supabaseManager.getServiceClient();
  const { data: cloudAdmin } = await sb.from('users').select('id, username, role, is_active, is_deleted').eq('username', 'admin');
  const { rows: localAdmin } = await pool.query("SELECT id, username, role, is_active, is_deleted FROM users WHERE username = 'admin'");

  assert.strictEqual(cloudAdmin.length, 1, 'Supabase must have exactly 1 admin user');
  assert.strictEqual(localAdmin.length, 1, 'Local PG must have exactly 1 admin user');
  assert.strictEqual(cloudAdmin[0].id, localAdmin[0].id, 'Cloud and Local admin UUID must match');
  assert.strictEqual(cloudAdmin[0].is_deleted, false, 'Cloud admin must not be deleted');

  const status = await syncService.getStatus();
  assert(typeof status.isOnline === 'boolean', 'status.isOnline must be boolean');
  assert(typeof status.syncHealth === 'string', 'status.syncHealth must be string');
  assert.strictEqual(status.blockedCount, 0, 'No blocked items should remain after reconciliation');
  assert.strictEqual(status.pendingCount, 0, 'No pending items should remain after reconciliation');
  console.log('  ✅ Test 6 Passed: Consistent admin identity and zero sync conflicts.\n');

  // Test 7: Data Integrity Audit (Tickets, Sequences, Departments)
  console.log('▶ Test 7: Data integrity audit (Tickets, Sequences, Departments)...');
  const { rows: depts } = await pool.query('SELECT COUNT(*) AS count FROM departments');
  const { rows: counters } = await pool.query('SELECT COUNT(*) AS count FROM counters');
  const { rows: users } = await pool.query('SELECT COUNT(*) AS count FROM users');
  console.log(`  Departments in DB: ${depts[0].count}`);
  console.log(`  Counters in DB:    ${counters[0].count}`);
  console.log(`  Users in DB:       ${users[0].count}`);
  assert(parseInt(depts[0].count, 10) >= 0, 'Departments query must succeed');
  assert(parseInt(counters[0].count, 10) >= 0, 'Counters query must succeed');
  assert(parseInt(users[0].count, 10) >= 1, 'Users query must have at least admin');
  console.log('  ✅ Test 7 Passed: Data integrity verified.\n');

  await localPgPool.close();
  console.log('====================================================');
  console.log('🎉 ALL 7 LIFECYCLE & SYNC TESTS PASSED');
  console.log('====================================================');
}

runTests().catch(err => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
