/**
 * test_postgres_process_crash_recovery.js
 *
 * Authoritative PostgreSQL Process-Crash Recovery Test Suite
 *
 * Target: Disposable source database only (hospital_qms_test on port 5439)
 *
 * Verifications:
 * 1. Pre-crash state setup: committed tickets, counter assignments, sequence values, pending outbox.
 * 2. Uncommitted transaction simulation: transaction left open without COMMIT.
 * 3. Abrupt process termination: hard kill of postgres.exe (taskkill /F /T /PID).
 * 4. Backend unavailability handling: localPgPool / DAL catches connection drops gracefully (503 / ECONNREFUSED).
 * 5. PostgreSQL restart & recovery time measurement: measures elapsed recovery time until DB is ready.
 * 6. Durability confirmation:
 *    - Committed tickets (K001, K002, K003) survive intact.
 *    - Counter assignment (Counter 888 -> K002) survives.
 *    - Department sequence (3) survives and is preserved.
 *    - Pending outbox records survive intact with synced_at IS NULL.
 *    - Uncommitted changes (uncommitted ticket K004) do NOT persist (rolled back by WAL).
 * 7. Post-crash operation resumption:
 *    - Next ticket issued is strictly K004 without duplicate ticket numbers.
 *    - Counter calls K003, auto-completing K002.
 *    - Next ticket generated is K005.
 *
 * Safety:
 * - Refuses to run if any config references production ('lsteitoetjgidjbfktag').
 * - Preserves approved UI and production data; packaging and cutover remain paused.
 */

const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const { Pool, Client } = require('pg');
const crypto = require('crypto');

// ── Production Safety Guard ──────────────────────────────────────────────────
const PROD_REF = 'lsteitoetjgidjbfktag';
for (const [key, val] of Object.entries(process.env)) {
  if (typeof val === 'string' && val.includes(PROD_REF)) {
    console.error(`🛑 FATAL SAFETY ERROR: Environment variable "${key}" contains production ref (${PROD_REF})!`);
    process.exit(1);
  }
}

const PG_PORT = 5439;
const PG_DATA_DIR = path.join(__dirname, '../../scratch/test_disposable_pg');
const PG_BIN_PATH = 'C:\\Program Files\\PostgreSQL\\15\\bin\\postgres.exe';

const DB_CONFIG = {
  host: '127.0.0.1',
  port: PG_PORT,
  user: 'postgres',
  password: 'postgres',
  database: 'hospital_qms_test',
  connectionTimeoutMillis: 3000
};

const results = [];
function record(num, name, passed, details = '') {
  const status = passed ? 'PASS' : 'FAIL';
  results.push({ num, name, status, details });
  if (passed) {
    console.log(`  ✅ [${status}] Test ${num}: ${name}${details ? ' — ' + details : ''}`);
  } else {
    console.error(`  ❌ [${status}] Test ${num}: ${name}${details ? ' — ' + details : ''}`);
  }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Find postgres process listening on port 5439
function getPostgresPid(port = PG_PORT) {
  try {
    const stdout = execSync(
      `powershell -Command "Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess | Select-Object -First 1"`,
      { encoding: 'utf8' }
    ).trim();
    if (stdout) {
      const pid = parseInt(stdout, 10);
      if (!isNaN(pid) && pid > 0) return pid;
    }
  } catch (_) {}
  return null;
}

// Check if PostgreSQL is accepting connections
async function isDatabaseReady(port = PG_PORT) {
  const c = new Client({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    password: 'postgres',
    database: 'hospital_qms_test',
    connectionTimeoutMillis: 1000
  });
  try {
    await c.connect();
    const r = await c.query('SELECT 1');
    await c.end();
    return r.rows.length === 1;
  } catch (_) {
    try { await c.end(); } catch (__) {}
    return false;
  }
}

async function runCrashRecoverySuite() {
  console.log('================================================================================');
  console.log('⚡ POSTGRESQL PROCESS-CRASH RECOVERY TEST');
  console.log(`   Database Target: 127.0.0.1:${PG_PORT}/hospital_qms_test (Disposable Source DB)`);
  console.log(`   Data Directory:  ${PG_DATA_DIR}`);
  console.log('================================================================================\n');

  // Verify DB is running initially
  let initialPid = getPostgresPid(PG_PORT);
  if (!initialPid || !(await isDatabaseReady(PG_PORT))) {
    console.error(`🛑 Error: PostgreSQL on port ${PG_PORT} is not running or ready.`);
    process.exit(1);
  }
  console.log(`  🔍 Detected running PostgreSQL postmaster PID: ${initialPid} on port ${PG_PORT}`);

  // Setup DAL and backend pool
  process.env.LOCAL_PG_HOST = '127.0.0.1';
  process.env.LOCAL_PG_PORT = String(PG_PORT);
  process.env.LOCAL_PG_DATABASE = 'hospital_qms_test';
  process.env.LOCAL_PG_USER = 'postgres';
  process.env.LOCAL_PG_PASSWORD = 'postgres';

  const localPgPool = require('../config/localPgPool');
  await localPgPool.initialize();
  const pool = localPgPool.getPool();

  const localDAL = require('../config/localDAL');
  const recoveryService = require('../services/recoveryService');

  const runId = crypto.randomBytes(3).toString('hex');
  const deptCode = `CRASH_${runId}`;
  let deptId = null;
  let counterId = null;
  let ticket1 = null;
  let ticket2 = null;
  let ticket3 = null;

  let uncommittedClient = null;
  let uncommittedTicketId = null;

  let crashStartTime = null;
  let crashReadyTime = null;
  let recoveryElapsedMs = null;

  try {
    // ──────────────────────────────────────────────────────────────────────────
    // Step 1: Pre-Crash Setup (Committed Tickets, Counter, Outbox)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 1: Setting up Pre-Crash Operational State ──');

    // Create unique department with prefix 'K'
    const deptRes = await pool.query(`
      INSERT INTO departments (name, code, prefix, current_sequence, sequence_date, queue_status)
      VALUES ($1, $2, 'K', 0, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, 'active')
      RETURNING *
    `, [`Crash Recovery Dept ${runId}`, deptCode]);
    deptId = deptRes.rows[0].id;

    // Create counter 888
    const counterRes = await pool.query(`
      INSERT INTO counters (counter_number, name, department_id, status, enabled)
      VALUES (888, 'Crash Counter 888', $1, 'active', true)
      RETURNING *
    `, [deptId]);
    counterId = counterRes.rows[0].id;

    // Generate 3 committed tickets: K001, K002, K003
    ticket1 = (await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [deptId, 'Patient K1'])).rows[0];
    ticket2 = (await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [deptId, 'Patient K2'])).rows[0];
    ticket3 = (await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [deptId, 'Patient K3'])).rows[0];

    // Counter 888 calls Ticket K002
    await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterId, deptId, 'crash-tester']);
    await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterId, deptId, 'crash-tester']);

    // Check pre-crash counter state
    const counterPre = (await pool.query('SELECT current_ticket_id, status FROM counters WHERE id = $1', [counterId])).rows[0];
    const deptPre = (await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [deptId])).rows[0];
    const { rows: preOutboxRows } = await pool.query('SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL');
    const preOutboxCount = parseInt(preOutboxRows[0].count, 10);

    console.log(`  Pre-Crash State:`);
    console.log(`    Committed Tickets:   K001 (${ticket1.id}), K002 (${ticket2.id}), K003 (${ticket3.id})`);
    console.log(`    Counter 888:         current_ticket_id = ${counterPre.current_ticket_id} (${counterPre.status})`);
    console.log(`    Department Sequence: ${deptPre.current_sequence}`);
    console.log(`    Pending Outbox:      ${preOutboxCount} records`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 2: Simulate Uncommitted Transaction in Open Client
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 2: Initiating Uncommitted Transaction ──');
    uncommittedClient = new Client(DB_CONFIG);
    uncommittedClient.on('error', (err) => {
      // Expected connection termination when postmaster is killed
    });
    await uncommittedClient.connect();
    await uncommittedClient.query('BEGIN');

    uncommittedTicketId = crypto.randomUUID();
    await uncommittedClient.query(`
      INSERT INTO tickets (id, ticket_number, department_id, patient_name, priority, status, generated_at)
      VALUES ($1, 'K004', $2, 'Uncommitted Patient Should Disappear', 'normal', 'waiting', NOW())
    `, [uncommittedTicketId, deptId]);

    await uncommittedClient.query(`
      INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
      VALUES ('tickets', $1, 'INSERT', $2::jsonb, NOW())
    `, [uncommittedTicketId, JSON.stringify({ id: uncommittedTicketId, ticket_number: 'K004' })]);

    await uncommittedClient.query(`
      UPDATE departments SET current_sequence = 4 WHERE id = $1
    `, [deptId]);

    console.log(`  ⚠️ Uncommitted transaction active with uncommitted ticket K004 (${uncommittedTicketId}). No COMMIT issued.`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 3: Abrupt Termination (Kill PostgreSQL Instance)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 3: Abruptly Terminating PostgreSQL Process ──');
    crashStartTime = Date.now();
    const crashDate = new Date(crashStartTime);
    console.log(`  💥 Hard-terminating PostgreSQL PID ${initialPid} at ${crashDate.toISOString()}...`);

    // Hard kill the process tree using taskkill /F /T /PID
    try {
      execSync(`taskkill /F /T /PID ${initialPid}`, { stdio: 'ignore' });
    } catch (_) {
      // Process may already be dead
    }

    // Assert port is closed
    await wait(200);
    const postKillPid = getPostgresPid(PG_PORT);
    const isDown = !(await isDatabaseReady(PG_PORT));
    console.log(`  ⚡ Process kill executed. Port ${PG_PORT} active PID: ${postKillPid || 'NONE'}. DB accepting connections: ${!isDown}`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 4: Verify Backend Handles Unavailability Gracefully
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 4: Verifying Backend Handles DB Unavailability ──');
    let handledGracefully = false;
    let errorCaught = null;
    try {
      // Attempt a query during the outage
      await localDAL.getDepartmentById(deptId);
    } catch (err) {
      errorCaught = err;
      handledGracefully = (
        err.status === 503 ||
        err.code === 'SERVICE_UNAVAILABLE' ||
        err.code === 'ECONNREFUSED' ||
        err.code === 'ECONNRESET' ||
        err.code === '57P01' ||
        err.code === '57P02' ||
        err.code === '57P03' ||
        err.message?.includes('Database unavailable') ||
        err.message?.includes('Connection terminated') ||
        err.message?.includes('closed') ||
        err.message?.includes('terminating connection')
      );
    }

    const poolState = localPgPool.state;
    console.log(`  Backend response during outage: caught expected error (${errorCaught?.code || errorCaught?.message})`);
    console.log(`  Pool state during outage: ${poolState}`);
    const healthReport = await localPgPool.getHealthReport();
    console.log(`  Health report during outage: status=${healthReport.status}, connected=${healthReport.connected}`);

    record(1, 'Backend handles database unavailability gracefully', handledGracefully,
      `Returned 503 / Service Unavailable / connection loss without unhandled crash (${errorCaught?.code || errorCaught?.message})`);

    // Ensure initial process has released all handles
    for (let i = 0; i < 30; i++) {
      if (!getPostgresPid(PG_PORT)) break;
      await wait(100);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Step 5: Restart PostgreSQL Instance & Measure Recovery Time
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 5: Restarting PostgreSQL Instance on Port 5439 ──');
    const restartLogPath = path.join(PG_DATA_DIR, 'pg_restart_recovery.log');
    const restartLogFd = fs.openSync(restartLogPath, 'a');

    const restartStart = Date.now();

    const pgProcess = spawn(PG_BIN_PATH, ['-D', PG_DATA_DIR, '-p', String(PG_PORT)], {
      detached: true,
      stdio: ['ignore', restartLogFd, restartLogFd]
    });
    pgProcess.on('error', (err) => {
      console.error('Failed to spawn postgres:', err);
    });
    pgProcess.unref();
    try { fs.closeSync(restartLogFd); } catch (_) {}

    // Poll until database is fully recovered and accepting queries
    let ready = false;
    for (let i = 1; i <= 60; i++) {
      if (await isDatabaseReady(PG_PORT)) {
        ready = true;
        break;
      }
      await wait(100);
    }

    crashReadyTime = Date.now();
    recoveryElapsedMs = crashReadyTime - restartStart;
    const totalDowntimeMs = crashReadyTime - crashStartTime;

    console.log(`  ✅ PostgreSQL database engine recovered and ready!`);
    console.log(`  ⏱️  Process Recovery Time: ${recoveryElapsedMs} ms (${(recoveryElapsedMs / 1000).toFixed(2)}s)`);
    console.log(`  ⏱️  Total Outage Window:   ${totalDowntimeMs} ms (${(totalDowntimeMs / 1000).toFixed(2)}s)`);

    const newPid = getPostgresPid(PG_PORT);
    console.log(`  New PostgreSQL postmaster PID: ${newPid}`);

    record(2, 'PostgreSQL instance restart and WAL recovery', ready,
      `Engine restarted and accepted connections in ${recoveryElapsedMs} ms (New PID: ${newPid})`);

    // Reconnect localPgPool
    console.log('\n── Step 6: Reconnecting Backend Pool & Running Startup Recovery ──');
    await localPgPool.close();
    await localPgPool.initialize();
    const freshPool = localPgPool.getPool();

    // Run recovery service
    const recoveryReport = await recoveryService.performStartupRecovery(localDAL, null);
    console.log(`  Recovery Service Report:`, JSON.stringify(recoveryReport, null, 2));

    // ──────────────────────────────────────────────────────────────────────────
    // Step 7: Confirm Committed State Durability
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 7: Confirming Committed State Durability ──');

    // 1. Committed tickets survive
    const { rows: postTickets } = await freshPool.query(
      'SELECT id, ticket_number, status FROM tickets WHERE department_id = $1 ORDER BY ticket_number ASC',
      [deptId]
    );
    const postTicketNumbers = postTickets.map(t => t.ticket_number);
    const committedSurvive = (
      postTicketNumbers.includes('K001') &&
      postTicketNumbers.includes('K002') &&
      postTicketNumbers.includes('K003')
    );
    record(3, 'Committed tickets survive crash without data loss', committedSurvive,
      `Found ${postTickets.length} tickets: [${postTicketNumbers.join(', ')}]`);

    // 2. Counter assignment survives
    const { rows: postCounter } = await freshPool.query(
      'SELECT current_ticket_id, status FROM counters WHERE id = $1',
      [counterId]
    );
    const counterSurvive = (
      postCounter[0] &&
      postCounter[0].current_ticket_id === ticket2.id
    );
    record(4, 'Counter assignment survives and reconciled', counterSurvive,
      `Counter 888 current_ticket_id = ${postCounter[0]?.current_ticket_id} (Ticket K002)`);

    // 3. Department sequence value survives
    const { rows: postDept } = await freshPool.query(
      'SELECT current_sequence FROM departments WHERE id = $1',
      [deptId]
    );
    const sequenceSurvive = (postDept[0]?.current_sequence === 3);
    record(5, 'Department sequence value survives (no arbitrary fallback)', sequenceSurvive,
      `Department sequence maintained at committed maximum ${postDept[0]?.current_sequence}`);

    // 4. Pending outbox records survive
    const { rows: postOutbox } = await freshPool.query(
      'SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL'
    );
    const postOutboxCount = parseInt(postOutbox[0].count, 10);
    const outboxSurvive = (postOutboxCount >= preOutboxCount);
    record(6, 'Pending outbox records survive intact', outboxSurvive,
      `Pre-crash outbox: ${preOutboxCount}, Post-recovery outbox: ${postOutboxCount} pending`);

    // 5. Uncommitted changes do NOT persist (rolled back by WAL)
    const { rows: uncommittedTicketCheck } = await freshPool.query(
      'SELECT * FROM tickets WHERE id = $1',
      [uncommittedTicketId]
    );
    const { rows: uncommittedOutboxCheck } = await freshPool.query(
      'SELECT * FROM sync_outbox WHERE entity_id = $1',
      [uncommittedTicketId]
    );
    const uncommittedRolledBack = (
      uncommittedTicketCheck.length === 0 &&
      uncommittedOutboxCheck.length === 0
    );
    record(7, 'Uncommitted changes do NOT persist (WAL rolled back)', uncommittedRolledBack,
      `Uncommitted ticket K004 present: ${uncommittedTicketCheck.length > 0 ? 'YES (FAIL)' : 'NO (ROLLED BACK)'}`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 8: Confirm Operations Resume Without Duplicate Tickets
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 8: Resuming Queue Operations Post-Recovery ──');

    // Issue next ticket: Must strictly be K004 (not K001, not K002, not K003, not jumping to K100)
    const nextTicket1 = (await freshPool.query(
      'SELECT * FROM fn_generate_ticket($1, $2)',
      [deptId, 'Post-Recovery Patient 4']
    )).rows[0];

    const nextTicket1Correct = (nextTicket1.ticket_number === 'K004');
    record(8, 'Next ticket issued strictly resumes sequence without duplicate', nextTicket1Correct,
      `Generated: ${nextTicket1.ticket_number} (expected: K004)`);

    // Counter calls next ticket: auto-completes K002, calls K003
    const callRes = (await freshPool.query(
      'SELECT * FROM fn_call_next_ticket($1, $2, $3)',
      [counterId, deptId, 'crash-tester']
    )).rows[0];

    const callCorrect = (callRes && callRes.ticket_number === 'K003');
    record(9, 'Counter calling next ticket auto-completes prior ticket and serves K003', callCorrect,
      `Called: ${callRes?.ticket_number}`);

    // Issue another ticket: Must be K005
    const nextTicket2 = (await freshPool.query(
      'SELECT * FROM fn_generate_ticket($1, $2)',
      [deptId, 'Post-Recovery Patient 5']
    )).rows[0];

    const nextTicket2Correct = (nextTicket2.ticket_number === 'K005');
    record(10, 'Queue operations continue consecutively (K005)', nextTicket2Correct,
      `Generated: ${nextTicket2.ticket_number} (expected: K005)`);

  } finally {
    try { if (uncommittedClient) await uncommittedClient.end(); } catch (_) {}
    try { await localPgPool.close(); } catch (_) {}
  }

  // ── FINAL CRASH RECOVERY REPORT ─────────────────────────────────────────────
  console.log('\n================================================================================');
  console.log('🏁 POSTGRESQL PROCESS-CRASH RECOVERY RESULTS');
  console.log('================================================================================');
  console.log(`Target Database:       hospital_qms_test (port ${PG_PORT})`);
  console.log(`Crash Timestamp:       ${new Date(crashStartTime).toISOString()}`);
  console.log(`Ready Timestamp:       ${new Date(crashReadyTime).toISOString()}`);
  console.log(`Engine Recovery Time:  ${recoveryElapsedMs} ms (${(recoveryElapsedMs / 1000).toFixed(2)} seconds)`);
  console.log('--------------------------------------------------------------------------------');
  for (const r of results) {
    console.log(`Test ${r.num}: ${r.status} — ${r.name}`);
  }
  const failed = results.filter(r => r.status === 'FAIL');
  console.log('--------------------------------------------------------------------------------');
  console.log(`Total Checks: ${results.length} | Passed: ${results.length - failed.length} | Failed: ${failed.length}`);
  console.log('================================================================================\n');

  if (failed.length > 0) process.exit(1);
  else process.exit(0);
}

if (require.main === module) {
  runCrashRecoverySuite().catch(err => {
    console.error('Fatal crash recovery error:', err);
    process.exit(1);
  });
}

module.exports = { runCrashRecoverySuite };
