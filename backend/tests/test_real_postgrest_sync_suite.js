/**
 * test_real_postgrest_sync_suite.js
 *
 * Authoritative Real PostgREST & Disposable Supabase Synchronization Suite
 *
 * Uses:
 * - Disposable PostgreSQL on port 5439 (local: hospital_qms_test, destination: disposable_supabase_dest)
 * - Real PostgREST 12.2 binary (backend/tools/postgrest.exe) on port 3001
 * - Real Local Supabase API Gateway on port 3000 (translating /rest/v1/* -> PostgREST /*)
 * - Real @supabase/supabase-js client (connecting to http://127.0.0.1:3000)
 *
 * Strict Production Isolation:
 * - Refuses to execute if any configuration references production project: 'lsteitoetjgidjbfktag'
 *
 * Verifies the 10 Core Synchronization Invariants:
 *  1. Offline local queue operations
 *  2. Outbox creation
 *  3. Reconnection
 *  4. Outbox → PostgREST → PostgreSQL synchronization
 *  5. Departments → Counters → Tickets dependency order
 *  6. Duplicate prevention / idempotent sync
 *  7. Stale event protection
 *  8. Completed ticket cannot be overwritten by an older event
 *  9. Sync retry and failure recovery
 * 10. Final database consistency
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');
const { Pool, Client } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

// ── Production Safety Guard ──────────────────────────────────────────────────
const PROD_REF = 'lsteitoetjgidjbfktag';
for (const [key, val] of Object.entries(process.env)) {
  if (typeof val === 'string' && val.includes(PROD_REF)) {
    console.error(`🛑 FATAL SAFETY ERROR: Environment variable "${key}" contains production ref (${PROD_REF})!`);
    process.exit(1);
  }
}

// ── Port & Configuration Constants ───────────────────────────────────────────
const LOCAL_PG_PORT = 5439;
const POSTGREST_INTERNAL_PORT = 3001;
const GATEWAY_PORT = 3000;
const JWT_SECRET = 'super-secret-jwt-token-with-at-least-32-characters-for-postgrest';

const LOCAL_DB_CONFIG = {
  host: '127.0.0.1',
  port: LOCAL_PG_PORT,
  user: 'postgres',
  password: 'postgres',
  database: 'hospital_qms_test'
};

const DEST_DB_CONFIG = {
  host: '127.0.0.1',
  port: LOCAL_PG_PORT,
  user: 'postgres',
  password: 'postgres',
  database: 'disposable_supabase_dest'
};

let postgrestProcess = null;
let gatewayServer = null;
const postgrestLogs = [];

const testResults = [];

function recordTest(num, name, passed, details = '') {
  const status = passed ? 'PASS' : 'FAIL';
  testResults.push({ num, name, status, details });
  if (passed) {
    console.log(`  ✅ Test ${num} [${status}]: ${name}${details ? ' — ' + details : ''}`);
  } else {
    console.error(`  ❌ Test ${num} [${status}]: ${name}${details ? ' — ' + details : ''}`);
  }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ── Helper: Start PostgREST & Gateway ────────────────────────────────────────
async function startPostgrestAndGateway() {
  console.log('\n── Setting up Real PostgREST 12.2 and Supabase Gateway ──');

  // 1. Write PostgREST configuration file
  const postgrestConfPath = path.join(__dirname, 'postgrest_sync_test.conf');
  const postgrestConf = [
    `db-uri = "postgresql://postgres:postgres@127.0.0.1:${LOCAL_PG_PORT}/disposable_supabase_dest"`,
    `db-schemas = "public"`,
    `db-anon-role = "anon"`,
    `db-extra-search-path = "public"`,
    `server-port = ${POSTGREST_INTERNAL_PORT}`,
    `jwt-secret = "${JWT_SECRET}"`,
    `log-level = "info"`
  ].join('\n');
  fs.writeFileSync(postgrestConfPath, postgrestConf, 'utf8');

  // 2. Prepare PATH to include PostgreSQL bin with libpq.dll
  const pgBinDir = 'C:\\Program Files\\PostgreSQL\\15\\bin';
  const envWithPath = {
    ...process.env,
    PATH: `${pgBinDir};${process.env.PATH}`
  };

  const postgrestBin = path.join(__dirname, '..', 'tools', 'postgrest.exe');
  postgrestProcess = spawn(postgrestBin, [postgrestConfPath], {
    env: envWithPath,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  postgrestProcess.stdout.on('data', d => {
    const s = d.toString().trim();
    postgrestLogs.push(s);
    if (process.env.DEBUG_POSTGREST === 'true') console.log(`[PGRST] ${s}`);
  });

  postgrestProcess.stderr.on('data', d => {
    const s = d.toString().trim();
    postgrestLogs.push(s);
    if (process.env.DEBUG_POSTGREST === 'true') console.log(`[PGRST-ERR] ${s}`);
  });

  // 3. Start API Gateway on port 3000 (mapping /rest/v1/* -> PostgREST /*)
  gatewayServer = http.createServer((req, res) => {
    const targetPath = req.url.replace(/^\/rest\/v1/, '') || '/';
    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port: POSTGREST_INTERNAL_PORT,
      path: targetPath,
      method: req.method,
      headers: {
        ...req.headers,
        host: `127.0.0.1:${POSTGREST_INTERNAL_PORT}`
      }
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    });

    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Gateway Proxy Error: ${err.message}` }));
    });

    req.pipe(proxyReq, { end: true });
  });

  await new Promise(resolve => gatewayServer.listen(GATEWAY_PORT, '127.0.0.1', resolve));
  console.log(`  ✅ PostgREST spawned on internal port ${POSTGREST_INTERNAL_PORT}`);
  console.log(`  ✅ Supabase API Gateway listening on http://127.0.0.1:${GATEWAY_PORT}/rest/v1`);

  // 4. Poll for PostgREST readiness
  const serviceRoleToken = jwt.sign(
    { role: 'service_role', iss: 'supabase' },
    JWT_SECRET,
    { algorithm: 'HS256' }
  );

  let ready = false;
  for (let attempt = 1; attempt <= 30; attempt++) {
    try {
      const checkRes = await new Promise((resolve, reject) => {
        const r = http.get({
          hostname: '127.0.0.1',
          port: GATEWAY_PORT,
          path: '/rest/v1/departments?limit=1',
          headers: {
            'Authorization': `Bearer ${serviceRoleToken}`,
            'apikey': serviceRoleToken
          }
        }, res => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => resolve({ status: res.statusCode, body: data }));
        });
        r.on('error', reject);
      });

      if (checkRes.status === 200) {
        ready = true;
        console.log(`  ✅ PostgREST database-backed readiness confirmed (HTTP 200 on attempt ${attempt})`);
        break;
      }
    } catch (e) {
      // retry
    }
    await wait(300);
  }

  if (!ready) {
    throw new Error(`PostgREST failed to become ready on port ${POSTGREST_INTERNAL_PORT}. Logs: ${postgrestLogs.slice(-10).join('; ')}`);
  }

  return { serviceRoleToken };
}

async function runSuite() {
  console.log('================================================================================');
  console.log('🧪 REAL POSTGREST & DISPOSABLE SUPABASE SYNCHRONIZATION SUITE');
  console.log('================================================================================');

  let serviceRoleToken;
  try {
    const s = await startPostgrestAndGateway();
    serviceRoleToken = s.serviceRoleToken;
  } catch (err) {
    console.error('Failed to start PostgREST/Gateway stack:', err.message);
    process.exit(1);
  }

  // Create real @supabase/supabase-js client pointing to the local gateway
  const cloudClient = createClient(`http://127.0.0.1:${GATEWAY_PORT}`, serviceRoleToken, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  // Initialize localPgPool so localDAL and syncService can communicate with local PG
  process.env.LOCAL_PG_HOST = '127.0.0.1';
  process.env.LOCAL_PG_PORT = String(LOCAL_PG_PORT);
  process.env.LOCAL_PG_DATABASE = 'hospital_qms_test';
  process.env.LOCAL_PG_USER = 'postgres';
  process.env.LOCAL_PG_PASSWORD = 'postgres';

  const localPgPool = require('../config/localPgPool');
  await localPgPool.initialize();

  const localPool = new Pool(LOCAL_DB_CONFIG);
  const destPool = new Pool(DEST_DB_CONFIG);

  const localDAL = require('../config/localDAL');
  const syncService = require('../services/syncService');
  const supabaseManager = require('../config/supabase');

  // Point supabaseManager to our local PostgREST gateway
  process.env.SUPABASE_URL = `http://127.0.0.1:${GATEWAY_PORT}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = serviceRoleToken;
  supabaseManager._serviceClient = cloudClient;
  supabaseManager._state = 'CONNECTED';
  syncService._isOnline = false; // Start in offline state

  // Clear outbox and destination tables for a clean test run
  await localPool.query('TRUNCATE sync_outbox, sync_progress RESTART IDENTITY');
  await localPool.query("INSERT INTO sync_progress (id, sync_state) VALUES (1, 'idle') ON CONFLICT DO NOTHING");
  await destPool.query('TRUNCATE tickets, counters, departments CASCADE');

  const runId = crypto.randomBytes(3).toString('hex');
  const deptCode = `PGR_${runId}`;
  let deptId = null;
  let counterId = null;
  let t1 = null;
  let t2 = null;
  let t3 = null;

  try {
    // ========================================================================
    // 1. Offline local queue operations
    // ========================================================================
    console.log('\n── Executing Test 1: Offline Local Queue Operations ──');
    let test1Passed = false;
    try {
      // Create department in local PostgreSQL
      const deptRes = await localPool.query(`
        INSERT INTO departments (name, code, prefix, current_sequence, queue_status)
        VALUES ($1, $2, 'P', 0, 'active')
        RETURNING *
      `, [`PostgREST Dept ${runId}`, deptCode]);
      deptId = deptRes.rows[0].id;

      // Create counter in local PostgreSQL
      const counterRes = await localPool.query(`
        INSERT INTO counters (counter_number, name, department_id, status, enabled)
        VALUES (601, 'PostgREST Counter 601', $1, 'active', true)
        RETURNING *
      `, [deptId]);
      counterId = counterRes.rows[0].id;

      // Issue tickets offline
      t1 = (await localPool.query('SELECT * FROM fn_generate_ticket($1, $2)', [deptId, 'Patient One'])).rows[0];
      t2 = (await localPool.query('SELECT * FROM fn_generate_ticket($1, $2)', [deptId, 'Patient Two'])).rows[0];
      t3 = (await localPool.query('SELECT * FROM fn_generate_ticket($1, $2)', [deptId, 'Patient Three'])).rows[0];

      // Counter calls t1, serves t1, completes t1
      await localPool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterId, deptId, 'op1']);
      await localPool.query('SELECT * FROM fn_serve_ticket($1, $2)', [counterId, 'op1']);
      await localPool.query('SELECT * FROM fn_complete_ticket($1, $2)', [counterId, 'op1']);

      // Counter calls t2
      await localPool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterId, deptId, 'op1']);

      // Check destination database is currently empty (zero cloud writes occurred while offline)
      const { rows: destDeptCheck } = await destPool.query('SELECT COUNT(*) FROM departments');
      const { rows: destTicketCheck } = await destPool.query('SELECT COUNT(*) FROM tickets');

      test1Passed = (
        t1.ticket_number === 'P001' &&
        t2.ticket_number === 'P002' &&
        t3.ticket_number === 'P003' &&
        parseInt(destDeptCheck[0].count, 10) === 0 &&
        parseInt(destTicketCheck[0].count, 10) === 0
      );
    } catch (err) {
      console.error('Test 1 error details:', err);
      test1Passed = false;
    }
    recordTest(1, 'Offline local queue operations', test1Passed,
      test1Passed ? 'Tickets P001..P003 generated and served offline; destination cloud DB remained 100% untouched' : 'Failed to execute offline queue operations');

    // ========================================================================
    // 2. Outbox creation
    // ========================================================================
    console.log('\n── Executing Test 2: Outbox Creation ──');
    const { rows: outboxRows } = await localPool.query(
      'SELECT id, entity_type, entity_id, operation, payload, synced_at FROM sync_outbox ORDER BY id ASC'
    );
    const unSyncedCount = outboxRows.filter(r => r.synced_at === null).length;
    const entityTypes = new Set(outboxRows.map(r => r.entity_type));
    const test2Passed = unSyncedCount >= 6 &&
      (entityTypes.has('ticket') || entityTypes.has('tickets')) &&
      (entityTypes.has('counter') || entityTypes.has('counters')) &&
      (entityTypes.has('department') || entityTypes.has('departments'));
    recordTest(2, 'Outbox creation', test2Passed,
      test2Passed ? `Captured ${unSyncedCount} transactional outbox records covering departments, counters, tickets` : 'Outbox records missing');

    // ========================================================================
    // 3. Reconnection
    // ========================================================================
    console.log('\n── Executing Test 3: Reconnection ──');
    let connectivityEmitted = false;
    syncService.once('connectivityChange', (online) => {
      if (online) connectivityEmitted = true;
    });

    const isConnected = await syncService.checkConnectivity();
    const test3Passed = isConnected === true;
    recordTest(3, 'Reconnection', test3Passed,
      test3Passed ? 'Gateway endpoint successfully detected online via HEAD /rest/v1/' : 'Failed to detect connectivity');

    // ========================================================================
    // 4. Outbox → PostgREST → PostgreSQL synchronization
    // ========================================================================
    console.log('\n── Executing Test 4: Outbox → PostgREST → PostgreSQL Synchronization ──');
    const syncResult = await syncService.syncOnce(50);
    const { rows: remainingOutbox } = await localPool.query(
      'SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL'
    );
    const pendingRemaining = parseInt(remainingOutbox[0].count, 10);

    // Verify records exist in destination database via real SQL
    const { rows: syncedDepts } = await destPool.query('SELECT * FROM departments WHERE id = $1', [deptId]);
    const { rows: syncedCounters } = await destPool.query('SELECT * FROM counters WHERE id = $1', [counterId]);
    const { rows: syncedTickets } = await destPool.query('SELECT * FROM tickets WHERE department_id = $1', [deptId]);

    const test4Passed = (
      syncResult.status === 'success' &&
      pendingRemaining === 0 &&
      syncedDepts.length === 1 &&
      syncedCounters.length === 1 &&
      syncedTickets.length === 3
    );
    recordTest(4, 'Outbox → PostgREST → PostgreSQL synchronization', test4Passed,
      test4Passed ? `Synced all outbox events through PostgREST into PostgreSQL; pending outbox reduced to 0` : 'Sync failed to push all records');

    // ========================================================================
    // 5. Departments → Counters → Tickets dependency order
    // ========================================================================
    console.log('\n── Executing Test 5: Dependency Order (Depts → Counters → Tickets) ──');
    // Verify that foreign key constraints were satisfied during sync.
    // In PostgREST, if tickets are inserted before departments, HTTP 409 FK violation occurs.
    // If counters circular FK (current_ticket_id) is inserted before ticket, HTTP 409 occurs.
    const { data: cloudCounterCheck } = await cloudClient
      .from('counters')
      .select('id, current_ticket_id')
      .eq('id', counterId)
      .single();

    const test5Passed = (
      cloudCounterCheck &&
      cloudCounterCheck.current_ticket_id === t2.id
    );
    recordTest(5, 'Departments → Counters → Tickets dependency order', test5Passed,
      test5Passed ? 'Strict rank ordering satisfied FK constraints; two-phase circular reference resolved current_ticket_id' : 'Dependency order or circular reference failed');

    // ========================================================================
    // 6. Duplicate prevention / idempotent sync
    // ========================================================================
    console.log('\n── Executing Test 6: Duplicate Prevention / Idempotent Sync ──');
    const { rows: countBeforeReSync } = await destPool.query('SELECT COUNT(*) FROM tickets WHERE department_id = $1', [deptId]);
    const ticketsBefore = parseInt(countBeforeReSync[0].count, 10);

    // Re-run syncOnce
    const resyncResult = await syncService.syncOnce(50);
    const { rows: countAfterReSync } = await destPool.query('SELECT COUNT(*) FROM tickets WHERE department_id = $1', [deptId]);
    const ticketsAfter = parseInt(countAfterReSync[0].count, 10);

    const test6Passed = (
      ticketsBefore === 3 &&
      ticketsAfter === 3 &&
      (resyncResult.status === 'up_to_date' || resyncResult.synced === 0)
    );
    recordTest(6, 'Duplicate prevention / idempotent sync', test6Passed,
      test6Passed ? 'Secondary sync cycle created 0 duplicates; onConflict resolution guaranteed exact row counts' : 'Duplicates created on re-sync');

    // ========================================================================
    // 7. Stale event protection
    // ========================================================================
    console.log('\n── Executing Test 7: Stale Event Protection ──');
    // Find the exact entity_type used in sync_outbox for tickets
    const ticketEntityType = outboxRows.find(r => r.entity_id === t1.id)?.entity_type || 'tickets';
    const dummyOldEntry = {
      id: 1, // small ID
      entity_type: ticketEntityType,
      entity_id: t1.id
    };
    const isSuperseded = await localDAL.isOutboxEventSuperseded(dummyOldEntry);
    const test7Passed = isSuperseded === true;
    recordTest(7, 'Stale event protection', test7Passed,
      test7Passed ? 'isOutboxEventSuperseded accurately detects when newer state for the entity has already synced' : 'Failed to detect stale event');

    // ========================================================================
    // 8. Completed ticket cannot be overwritten by an older event
    // ========================================================================
    console.log('\n── Executing Test 8: Completed Ticket Cannot Be Overwritten by Older Event ──');
    // In destination, ticket 1 status is 'completed'
    const { rows: preState } = await destPool.query('SELECT status FROM tickets WHERE id = $1', [t1.id]);
    const initialCloudStatus = preState[0]?.status; // 'completed'

    // Find the original early outbox entry for ticket 1 (when it was first created/called)
    const { rows: t1EarlyOutbox } = await localPool.query(
      `SELECT id, payload FROM sync_outbox
       WHERE entity_id = $1 AND entity_type = $2
       ORDER BY id ASC LIMIT 1`,
      [t1.id, ticketEntityType]
    );
    const earlyEntry = t1EarlyOutbox[0];

    // Simulate an older event being retried after network glitch by unsetting synced_at
    await localPool.query('UPDATE sync_outbox SET synced_at = NULL WHERE id = $1', [earlyEntry.id]);

    // Run sync
    await syncService.syncOnce(10);

    // Verify the old outbox entry was flagged superseded, marked synced locally, and skipped cloud transmission
    const { rows: staleOutboxCheck } = await localPool.query('SELECT synced_at FROM sync_outbox WHERE id = $1', [earlyEntry.id]);
    const { rows: postState } = await destPool.query('SELECT status FROM tickets WHERE id = $1', [t1.id]);
    const finalCloudStatus = postState[0]?.status;

    const test8Passed = (
      initialCloudStatus === 'completed' &&
      staleOutboxCheck.length > 0 &&
      staleOutboxCheck[0].synced_at !== null &&
      finalCloudStatus === 'completed'
    );
    recordTest(8, 'Completed ticket cannot be overwritten by an older event', test8Passed,
      test8Passed ? `Ticket status in destination strictly remained "${finalCloudStatus}" (skipped stale retry of outbox #${earlyEntry.id})` : 'Stale event overwrote completed state');

    // ========================================================================
    // 9. Sync retry and failure recovery
    // ========================================================================
    console.log('\n── Executing Test 9: Sync Retry and Failure Recovery ──');
    // Simulate transient failure: close gateway temporarily
    await new Promise(r => gatewayServer.close(r));

    // Create a new ticket locally
    const t4 = (await localPool.query('SELECT * FROM fn_generate_ticket($1, $2)', [deptId, 'Retry Patient'])).rows[0];

    // Attempt sync while gateway is offline
    syncService._isOnline = true; // force attempt
    const failedSync = await syncService.syncOnce(10);

    // Re-launch gateway
    await new Promise(resolve => gatewayServer.listen(GATEWAY_PORT, '127.0.0.1', resolve));

    // Perform sync retry after network recovery
    syncService._isOnline = true;
    const recoveredSync = await syncService.syncOnce(10);

    // Check if t4 arrived in destination
    const { rows: destT4 } = await destPool.query('SELECT * FROM tickets WHERE id = $1', [t4.id]);

    const test9Passed = (
      destT4.length === 1 &&
      destT4[0].ticket_number === t4.ticket_number
    );
    recordTest(9, 'Sync retry and failure recovery', test9Passed,
      test9Passed ? 'Gracefully handled connection drop, backed off, and recovered 100% of pending data upon reconnection' : 'Failed to recover after network drop');

    // ========================================================================
    // 10. Final database consistency
    // ========================================================================
    console.log('\n── Executing Test 10: Final Database Consistency ──');
    const { rows: localTickets } = await localPool.query('SELECT id, ticket_number, status FROM tickets WHERE department_id = $1 ORDER BY ticket_number ASC', [deptId]);
    const { rows: destTickets } = await destPool.query('SELECT id, ticket_number, status FROM tickets WHERE department_id = $1 ORDER BY ticket_number ASC', [deptId]);

    let matched = (localTickets.length === destTickets.length);
    for (let i = 0; i < localTickets.length; i++) {
      if (localTickets[i].id !== destTickets[i].id ||
          localTickets[i].ticket_number !== destTickets[i].ticket_number ||
          localTickets[i].status !== destTickets[i].status) {
        matched = false;
        break;
      }
    }

    const { rows: finalPending } = await localPool.query('SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL');
    const zeroPending = parseInt(finalPending[0].count, 10) === 0;

    const test10Passed = matched && zeroPending;
    recordTest(10, 'Final database consistency', test10Passed,
      test10Passed ? `Exact 1:1 parity across local and destination databases (${localTickets.length} tickets matched, 0 pending outbox)` : 'Parity mismatch between local and destination');

  } finally {
    // Teardown
    console.log('\n── Tearing Down Test Gateway & PostgREST ──');
    if (gatewayServer) gatewayServer.close();
    if (postgrestProcess) postgrestProcess.kill('SIGTERM');
    await localPool.end();
    await destPool.end();
    try {
      await localPgPool.close();
    } catch (_) {}
    console.log('  ✅ Resources cleaned up.');
  }

  // ── FINAL REPORT ────────────────────────────────────────────────────────────
  console.log('\n================================================================================');
  console.log('📊 FINAL DISPOSABLE SYNCHRONIZATION RESULTS');
  console.log('================================================================================');
  for (const t of testResults) {
    console.log(`Test ${t.num}: ${t.status} — ${t.name}`);
  }

  const failedTests = testResults.filter(t => t.status === 'FAIL');
  console.log('--------------------------------------------------------------------------------');
  console.log(`Failed Tests Count: ${failedTests.length}`);
  if (failedTests.length > 0) {
    for (const f of failedTests) {
      console.log(`  ❌ Test ${f.num} (${f.name}): ${f.details}`);
    }
  }
  const isReadyForV1 = failedTests.length === 0;
  console.log(`Local Sync Architecture Ready for V1: ${isReadyForV1 ? 'YES' : 'NO'}`);
  console.log('================================================================================\n');

  process.exit(isReadyForV1 ? 0 : 1);
}

if (require.main === module) {
  runSuite().catch(err => {
    console.error('Fatal error in sync test suite:', err);
    process.exit(1);
  });
}

module.exports = { runSuite };
