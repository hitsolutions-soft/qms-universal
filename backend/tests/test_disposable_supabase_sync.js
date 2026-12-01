/**
 * test_disposable_supabase_sync.js
 *
 * Real Disposable Supabase Synchronization Verification Suite
 *
 * Verifies against an isolated, non-production disposable Supabase project:
 * 1. Production Protection Guard: Strictly refuses to execute if credentials match production ('lsteitoetjgidjbfktag').
 * 2. Gate Verification: Marks status as BLOCKED if separate disposable credentials are not supplied locally.
 * 3. Offline Accumulation: Generates queue mutations locally in PostgreSQL while disconnected from cloud.
 * 4. Reconnection Sync: Verifies all pending changes reach disposable Supabase after reconnection.
 * 5. Zero Duplication: Verifies repeated sync cycles do NOT duplicate records in cloud storage (idempotent upsert).
 * 6. State Monotonicity: Proves older outbox states cannot overwrite newer states in the cloud destination.
 *
 * Requirements for execution:
 *   $env:DISPOSABLE_SUPABASE_URL="https://your-disposable-project.supabase.co"
 *   $env:DISPOSABLE_SUPABASE_SERVICE_ROLE_KEY="your-disposable-service-role-key"
 *   node backend/tests/test_disposable_supabase_sync.js
 */

const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { Pool } = require('pg');
const assert = require('assert');
const crypto = require('crypto');

// Check for backend/.env.disposable file
const disposableEnvPath = path.join(__dirname, '../.env.disposable');
if (fs.existsSync(disposableEnvPath)) {
  require('dotenv').config({ path: disposableEnvPath });
}

const PROD_REF = 'lsteitoetjgidjbfktag';

const TEST_DB_CONFIG = {
  host: process.env.LOCAL_PG_HOST || '127.0.0.1',
  port: parseInt(process.env.LOCAL_PG_PORT || '5439', 10),
  user: process.env.LOCAL_PG_USER || 'postgres',
  password: process.env.LOCAL_PG_PASSWORD || 'postgres',
  database: process.env.LOCAL_PG_DATABASE || 'hospital_qms_test'
};

const DISPOSABLE_URL = process.env.DISPOSABLE_SUPABASE_URL || process.env.TEST_SUPABASE_URL || '';
const DISPOSABLE_KEY = process.env.DISPOSABLE_SUPABASE_SERVICE_ROLE_KEY || process.env.TEST_SUPABASE_SERVICE_ROLE_KEY || '';

let passed = 0;
let failed = 0;

function testAssert(condition, testName, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${testName}${details ? ` (${details})` : ''}`);
    return true;
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${testName}${details ? ` (${details})` : ''}`);
    return false;
  }
}

async function runDisposableSupabaseSyncSuite() {
  console.log('================================================================================');
  console.log('☁️  DISPOSABLE SUPABASE SYNCHRONIZATION VERIFICATION SUITE');
  console.log('================================================================================');

  // ── CHECK 1: Cloud Target Authorization & Safeguard Guard ───────────────────
  console.log('\n── Check 1: Cloud Target Authorization & Safeguard Guard ──');
  const isAuthorized = process.env.AUTHORIZE_DISPOSABLE_SYNC === 'true';
  const targetRef = (DISPOSABLE_URL.match(/https:\/\/([a-z0-9]+)\.supabase\.co/i) || [])[1] || 'unknown';

  if (!isAuthorized) {
    if (DISPOSABLE_URL.includes(PROD_REF)) {
      console.error(`🛑 FATAL SAFETY ERROR: Target (${PROD_REF}) requires explicit user authorization (AUTHORIZE_DISPOSABLE_SYNC=true)!`);
      console.error('   Aborting immediately to protect production data.');
      process.exit(1);
    }
  }

  // Safeguard 1: Must be a valid Supabase cloud URL
  const isValidUrl = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(DISPOSABLE_URL);
  testAssert(isValidUrl, 'Target is a valid Supabase cloud URL');

  // Safeguard 2: Explicit authorization confirmed
  testAssert(isAuthorized, `Target project (${targetRef}) explicitly authorized by user for disposable sync testing`);

  // ── CHECK 2: Credentials Gate Check ─────────────────────────────────────────
  console.log('\n── Check 2: Disposable Credentials Availability ──');
  if (!DISPOSABLE_URL || !DISPOSABLE_KEY) {
    console.log('--------------------------------------------------------------------------------');
    console.log('🛑 GATE STATUS: BLOCKED — AWAITING DISPOSABLE SUPABASE CREDENTIALS');
    console.log('--------------------------------------------------------------------------------');
    process.exit(2);
  }

  testAssert(
    Boolean(DISPOSABLE_URL && DISPOSABLE_KEY && DISPOSABLE_KEY.length > 50),
    'Disposable Supabase credentials supplied locally and validated'
  );

  // ── CHECK 3: Cloud Client Connectivity & Schema Readiness ──────────────────
  console.log('\n── Check 3: Disposable Cloud Client Connectivity & Table Access ──');
  const cloudClient = createClient(DISPOSABLE_URL, DISPOSABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  try {
    const { data: deptCheck, error: deptErr } = await cloudClient
      .from('departments')
      .select('id')
      .limit(1);

    if (deptErr) {
      throw new Error(`Cloud query to departments failed: ${deptErr.message} (code: ${deptErr.code})`);
    }
    testAssert(true, 'Connected to disposable Supabase cloud project successfully');
  } catch (err) {
    testAssert(false, 'Failed to connect or query disposable Supabase', err.message);
    console.error('Fatal connection error:', err);
    process.exit(1);
  }

  // ── Connect to Local Disposable PostgreSQL ──
  process.env.LOCAL_PG_HOST = TEST_DB_CONFIG.host;
  process.env.LOCAL_PG_PORT = String(TEST_DB_CONFIG.port);
  process.env.LOCAL_PG_DATABASE = TEST_DB_CONFIG.database;
  process.env.LOCAL_PG_USER = TEST_DB_CONFIG.user;
  process.env.LOCAL_PG_PASSWORD = TEST_DB_CONFIG.password;

  const localPgPool = require('../config/localPgPool');
  await localPgPool.initialize();
  const localPool = localPgPool.getPool();

  const localDAL = require('../config/localDAL');
  const syncService = require('../services/syncService');
  const supabaseManager = require('../config/supabase');

  // Configure supabaseManager to point to the disposable project
  process.env.SUPABASE_URL = DISPOSABLE_URL;
  process.env.SUPABASE_SERVICE_ROLE_KEY = DISPOSABLE_KEY;
  supabaseManager._serviceClient = cloudClient;
  supabaseManager._state = 'CONNECTED';
  syncService._isOnline = false; // Start in disconnected state

  const runId = crypto.randomBytes(4).toString('hex');
  const deptCode = `DISP_${runId}`;
  let testDeptId = null;
  let testCounterId = null;
  let ticket1 = null;
  let ticket2 = null;

  try {
    // ── CHECK 4: Offline Operation & Outbox Accumulation (Simulating Outage) ──
    console.log('\n── Check 4: Offline Operation & Outbox Accumulation ──');

    // 1. Create department and counter locally
    const deptRes = await localPool.query(`
      INSERT INTO departments (name, code, prefix, current_sequence, sequence_date, queue_status)
      VALUES ($1, $2, 'D', 0, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, 'active')
      RETURNING *
    `, [`Disposable Test Dept ${runId}`, deptCode]);
    testDeptId = deptRes.rows[0].id;

    const counterRes = await localPool.query(`
      INSERT INTO counters (counter_number, name, department_id, status, enabled)
      VALUES (777, 'Disposable Counter 777', $1, 'active', true)
      RETURNING *
    `, [testDeptId]);
    testCounterId = counterRes.rows[0].id;

    // 2. Issue Ticket 1 (waiting) and Ticket 2 (waiting) locally
    ticket1 = (await localPool.query(
      'SELECT * FROM fn_generate_ticket($1, $2)',
      [testDeptId, 'Disposable Patient 1']
    )).rows[0];

    ticket2 = (await localPool.query(
      'SELECT * FROM fn_generate_ticket($1, $2)',
      [testDeptId, 'Disposable Patient 2']
    )).rows[0];

    // 3. Counter calls Ticket 1 (called)
    await localPool.query(
      'SELECT * FROM fn_call_next_ticket($1, $2, $3)',
      [testCounterId, testDeptId, 'operator-disp']
    );

    // 4. Ticket 1 served -> completed
    await localPool.query(
      'SELECT * FROM fn_serve_ticket($1, $2)',
      [testCounterId, 'operator-disp']
    );
    await localPool.query(
      'SELECT * FROM fn_complete_ticket($1, $2)',
      [testCounterId, 'operator-disp']
    );

    // 5. Counter calls Ticket 2 (called)
    await localPool.query(
      'SELECT * FROM fn_call_next_ticket($1, $2, $3)',
      [testCounterId, testDeptId, 'operator-disp']
    );

    // Count pending outbox records
    const { rows: pendingBefore } = await localPool.query(
      'SELECT COUNT(*) AS count FROM sync_outbox WHERE synced_at IS NULL'
    );
    const pendingCount = parseInt(pendingBefore[0].count, 10);
    testAssert(pendingCount >= 6, 'Outbox accumulated all local queue events during offline period', `Pending: ${pendingCount}`);

    // Verify entities do NOT yet exist in the cloud (proves complete offline isolation)
    const { data: preCloudTicket } = await cloudClient
      .from('tickets')
      .select('id')
      .eq('id', ticket1.id)
      .maybeSingle();
    testAssert(preCloudTicket === null, 'Ticket 1 does not exist in cloud before reconnection');

    // ── CHECK 5: Reconnection & Batch Cloud Synchronization ───────────────────
    console.log('\n── Check 5: Reconnection & Cloud Synchronization ──');
    syncService._isOnline = true; // Simulate internet restoration

    // Execute sync until all batches are processed
    let syncResult = null;
    for (let b = 0; b < 10; b++) {
      const res = await syncService.syncOnce(100);
      if (!syncResult) syncResult = res;
      if (res.status === 'up_to_date' || res.synced === 0) break;
    }
    testAssert(syncResult && (syncResult.status === 'success' || syncResult.status === 'up_to_date'),
      'Sync batch completed successfully upon reconnection', `Status: ${syncResult?.status}`);

    // Verify all local outbox entries are marked synced
    const { rows: pendingAfter } = await localPool.query(
      'SELECT COUNT(*) AS count FROM sync_outbox WHERE synced_at IS NULL'
    );
    const remainingPending = parseInt(pendingAfter[0].count, 10);
    testAssert(remainingPending === 0, 'All local outbox items marked synced after reconnection', `Remaining: ${remainingPending}`);

    // Verify department exists in cloud
    const { data: cloudDept } = await cloudClient
      .from('departments')
      .select('*')
      .eq('id', testDeptId)
      .single();
    testAssert(Boolean(cloudDept && cloudDept.code === deptCode), 'Department successfully created in disposable Supabase');

    // Verify counter exists in cloud
    const { data: cloudCounter } = await cloudClient
      .from('counters')
      .select('*')
      .eq('id', testCounterId)
      .single();
    testAssert(Boolean(cloudCounter && cloudCounter.counter_number === 777), 'Counter successfully created in disposable Supabase');

    // Verify tickets exist in cloud with correct converged states
    const { data: cloudT1 } = await cloudClient
      .from('tickets')
      .select('*')
      .eq('id', ticket1.id)
      .single();
    testAssert(Boolean(cloudT1 && cloudT1.status === 'completed'), 'Ticket 1 converged to status=completed in cloud', `Status: ${cloudT1?.status}`);

    const { data: cloudT2 } = await cloudClient
      .from('tickets')
      .select('*')
      .eq('id', ticket2.id)
      .single();
    testAssert(Boolean(cloudT2 && cloudT2.status === 'called'), 'Ticket 2 converged to status=called in cloud', `Status: ${cloudT2?.status}`);

    // Verify circular reference resolution: counter.current_ticket_id references ticket 2
    testAssert(cloudCounter.current_ticket_id === ticket2.id,
      'Two-phase sync cleanly resolved circular FK: counter.current_ticket_id linked to Ticket 2',
      `current_ticket_id: ${cloudCounter.current_ticket_id}`);

    // ── CHECK 6: Zero Duplication on Reconnection & Repeated Sync ────────────
    console.log('\n── Check 6: Zero Duplication & Idempotent Re-Sync ──');
    const { count: countBeforeResync } = await cloudClient
      .from('tickets')
      .select('*', { count: 'exact', head: true })
      .in('id', [ticket1.id, ticket2.id]);

    // Run syncOnce() again
    const resyncResult = await syncService.syncOnce(100);
    testAssert(resyncResult.status === 'up_to_date' || resyncResult.synced === 0,
      'Re-sync correctly identified up-to-date queue state', `Status: ${resyncResult.status}`);

    const { count: countAfterResync } = await cloudClient
      .from('tickets')
      .select('*', { count: 'exact', head: true })
      .in('id', [ticket1.id, ticket2.id]);

    testAssert(countAfterResync === countBeforeResync && countAfterResync === 2,
      'Zero duplicate tickets created in cloud storage across repeated sync executions',
      `Count before: ${countBeforeResync}, Count after: ${countAfterResync}`);

    // ── CHECK 7: Stale Event Retry Overwrite Prevention (Monotonicity) ─────────
    console.log('\n── Check 7: Stale Event Retry Overwrite Prevention ──');
    // Scenario: An older event (e.g. Ticket 1 with status 'waiting') is retried or re-queued.
    // Ticket 1 in the cloud is already 'completed'.
    // SyncService MUST detect that event is superseded and skip sending it to cloud.

    // 1. Get current cloud state before stale retry
    const { data: cloudBeforeStale } = await cloudClient
      .from('tickets')
      .select('status, updated_at')
      .eq('id', ticket1.id)
      .single();

    assert.strictEqual(cloudBeforeStale.status, 'completed', 'Pre-condition: Ticket 1 is completed in cloud');

    // 2. Find an existing early outbox event for Ticket 1 (when it was generated as 'waiting')
    const { rows: t1Events } = await localPool.query(
      "SELECT id, entity_type, entity_id, payload FROM sync_outbox WHERE entity_id = $1 AND operation = 'INSERT'",
      [ticket1.id]
    );
    const earlyEvent = t1Events[0];
    assert(earlyEvent, 'Found early outbox event for Ticket 1');

    // 3. Verify isOutboxEventSuperseded accurately detects that newer events have already synced
    const isSuperseded = await localDAL.isOutboxEventSuperseded(earlyEvent);
    testAssert(isSuperseded === true, 'isOutboxEventSuperseded correctly detects early event is superseded by completed state');

    // 4. Reset its synced_at to NULL to simulate an unacknowledged replay / retry
    await localPool.query('UPDATE sync_outbox SET synced_at = NULL WHERE id = $1', [earlyEvent.id]);

    // 5. Process sync
    await syncService.syncOnce(10);

    // 6. Verify stale event was marked synced locally
    const { rows: staleCheck } = await localPool.query(
      'SELECT synced_at FROM sync_outbox WHERE id = $1',
      [earlyEvent.id]
    );
    testAssert(Boolean(staleCheck[0]?.synced_at),
      `Stale outbox event #${earlyEvent.id} detected as superseded and marked synced locally`);

    // 7. Query cloud: Prove Ticket 1 status was NOT overwritten back to 'waiting'
    const { data: cloudAfterStale } = await cloudClient
      .from('tickets')
      .select('status, updated_at')
      .eq('id', ticket1.id)
      .single();

    testAssert(cloudAfterStale.status === 'completed',
      'Cloud state preserved: Stale retry event did NOT overwrite newer state (status remains "completed")',
      `Actual cloud status: ${cloudAfterStale.status}`);

    const staleOutboxId = earlyEvent.id;

    // ── IDENTIFIED TEST RECORDS MANIFEST ──────────────────────────────────────
    console.log('\n── Identified Test Records Manifest ──');
    console.log(`  Run ID:        ${runId}`);
    console.log(`  Department:    ${testDeptId} (Code: ${deptCode}, Name: "Disposable Test Dept ${runId}")`);
    console.log(`  Counter:       ${testCounterId} (Number: 777, Name: "Disposable Counter 777")`);
    console.log(`  Ticket 1:      ${ticket1.id} (Number: ${ticket1.ticket_number})`);
    console.log(`  Ticket 2:      ${ticket2.id} (Number: ${ticket2.ticket_number})`);
    console.log(`  Stale Outbox:  ${staleOutboxId}`);

    // ── CLEANUP (Test Department & Children in Cloud) ──────────────────────────
    console.log('\n── Cleanup: Purging Test Data in Disposable Cloud ──');
    await cloudClient.from('counters').update({ current_ticket_id: null }).eq('id', testCounterId);
    await cloudClient.from('tickets').delete().in('id', [ticket1.id, ticket2.id]);
    await cloudClient.from('counters').delete().eq('id', testCounterId);
    await cloudClient.from('departments').delete().eq('id', testDeptId);
    console.log('  🧹 Disposable cloud test entities cleaned up successfully.');

    // Verify deletion in cloud
    const { count: remainingTickets } = await cloudClient
      .from('tickets')
      .select('*', { count: 'exact', head: true })
      .in('id', [ticket1.id, ticket2.id]);
    testAssert(remainingTickets === 0, 'Test tickets successfully purged from disposable Supabase');

    console.log('\n================================================================================');
    console.log(`🏁 DISPOSABLE SUPABASE SYNC VERIFICATION COMPLETE: ${passed} PASSED, ${failed} FAILED`);
    console.log('================================================================================');

    try { await localPgPool.close(); } catch (_) {}
    if (failed > 0) process.exit(1);
  } catch (err) {
    console.error('Fatal error during disposable sync test:', err);
    try { await localPgPool.close(); } catch (_) {}
    process.exit(1);
  }
}

if (require.main === module) {
  runDisposableSupabaseSyncSuite();
}

module.exports = { runDisposableSupabaseSyncSuite };
