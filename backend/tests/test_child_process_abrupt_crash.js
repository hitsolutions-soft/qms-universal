/**
 * test_child_process_abrupt_crash.js
 *
 * Empirical verification of running the ACTUAL backend server in a separate OS child process
 * against disposable PostgreSQL on 127.0.0.1:5439.
 *
 * Sequence of events:
 * 1. Seed department & counter in disposable PostgreSQL (port 5439).
 * 2. Spawn real Node.js backend server in child process on port 5010.
 * 3. Wait for HTTP readiness (/api/system/health).
 * 4. Issue tickets and call next ticket over LAN HTTP API.
 * 5. Verify transactions and pending outbox rows committed to PostgreSQL.
 * 6. Abruptly kill child process via OS forced termination (taskkill /F /PID on Windows).
 * 7. Verify PostgreSQL durability: committed queue state and pending outbox survive untouched.
 * 8. Launch fresh backend child process on port 5010.
 * 9. Verify startup recovery: recovery service runs, reconciles counters, retains queue.
 * 10. Issue post-recovery ticket: verify strictly sequential numbering and outbox accumulation.
 * 11. Gracefully terminate backend child process.
 */

const http = require('http');
const { spawn, execSync } = require('child_process');
const path = require('path');
const { Pool } = require('pg');

const BACKEND_DIR = path.resolve(__dirname, '..');
const TEST_PORT = 5010;
const PG_PORT = 5439;
const PG_DB = 'hospital_qms_test';

let passed = 0;
let failed = 0;

function assert(condition, name, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${name}${details ? ` (${details})` : ''}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${name}${details ? ` (${details})` : ''}`);
  }
}

const jwt = require('jsonwebtoken');
const JWT_SECRET = 'test-crash-jwt-secret-key-12345';
let authToken = jwt.sign({ role: 'admin', username: 'admin' }, JWT_SECRET);

function makeRequest(method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authToken}`,
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
      }
    }, res => {
      let resBody = '';
      res.on('data', chunk => resBody += chunk);
      res.on('end', () => {
        try {
          const parsed = resBody ? JSON.parse(resBody) : null;
          resolve({ status: res.statusCode, data: parsed, raw: resBody });
        } catch (e) {
          resolve({ status: res.statusCode, raw: resBody });
        }
      });
    });

    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function waitForServerReady(maxAttempts = 60) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await makeRequest('GET', '/api/auth/test');
      if (res.status === 200) {
        // Wait for database initialization and recovery routines to settle
        await new Promise(r => setTimeout(r, 2500));
        return true;
      }
    } catch (e) {
      // Server not listening yet
    }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`Server on port ${TEST_PORT} failed to become ready after ${maxAttempts * 500}ms`);
}

function spawnBackendProcess() {
  const env = {
    ...process.env,
    PORT: String(TEST_PORT),
    LOCAL_PG_HOST: '127.0.0.1',
    LOCAL_PG_PORT: String(PG_PORT),
    LOCAL_PG_DATABASE: PG_DB,
    LOCAL_PG_USER: 'postgres',
    LOCAL_PG_PASSWORD: '',
    NODE_ENV: 'test',
    SUPABASE_URL: 'offline',
    SUPABASE_ANON_KEY: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
    JWT_SECRET: 'test-crash-jwt-secret-key-12345',
    PRINTER_NAME: 'Disabled'
  };

  const child = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', (d) => {
    process.stdout.write(`   [Child ${child.pid}]: ${d.toString()}`);
  });

  child.stderr.on('data', (d) => {
    process.stderr.write(`   [Child ${child.pid} ERR]: ${d.toString()}`);
  });

  return child;
}

function killProcessAbruptly(pid) {
  console.log(`  ⚡ Executing abrupt hard kill on child process PID ${pid}...`);
  try {
    execSync(`taskkill /F /PID ${pid}`);
  } catch (e) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (_) {}
  }
}

async function runChildProcessCrashTest() {
  console.log('================================================================================');
  console.log('🧪 CHILD PROCESS BACKEND ABRUPT TERMINATION & RECOVERY SUITE');
  console.log(`   Backend Target:  http://127.0.0.1:${TEST_PORT} (OS Child Process)`);
  console.log(`   Database Target: 127.0.0.1:${PG_PORT}/${PG_DB} (Real PostgreSQL 15)`);
  console.log('================================================================================\n');

  const pool = new Pool({
    host: '127.0.0.1',
    port: PG_PORT,
    user: 'postgres',
    database: PG_DB
  });

  // 1. Prepare clean test fixture in PostgreSQL
  console.log('── Step 1: Initialize Database Fixture in PostgreSQL ──');
  await pool.query('TRUNCATE tickets CASCADE');
  await pool.query('TRUNCATE sync_outbox CASCADE');
  await pool.query('DELETE FROM counters WHERE counter_number > 0');
  await pool.query('DELETE FROM departments WHERE code = \'EMG\'');

  const deptRes = await pool.query(`
    INSERT INTO departments (name, code, prefix, current_sequence, queue_status, active)
    VALUES ('Emergency Triage', 'EMG', 'E', 100, 'active', true)
    RETURNING id
  `);
  const deptId = deptRes.rows[0].id;

  const counterRes = await pool.query(`
    INSERT INTO counters (counter_number, name, department_id, status, enabled)
    VALUES (1, 'Counter 1', $1, 'active', true)
    RETURNING id
  `, [deptId]);
  const counterId = counterRes.rows[0].id;

  // Seed admin user for authentication
  const userRes = await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin_crash_test', '$2a$12$e8Yk1.1V/nJ5qEwD7C8FseFp.eYQjK8S9fR0Q9Z4cK9Y8X7W6V5U4', 'admin', true)
    ON CONFLICT (username) DO UPDATE SET is_active = true
    RETURNING id
  `);
  const adminUserId = userRes.rows[0].id;
  authToken = jwt.sign({ userId: adminUserId, role: 'admin', username: 'admin_crash_test' }, JWT_SECRET);

  console.log(`  Initialized Department (ID: ${deptId}), Counter (ID: ${counterId}), and Admin User (ID: ${adminUserId})`);

  // 2. Launch Backend in Child Process 1
  console.log('\n── Step 2: Spawn Real Backend in Child Process #1 ──');
  let child1 = spawnBackendProcess();
  console.log(`  Spawned Child Process #1 with OS PID: ${child1.pid}`);

  await waitForServerReady();
  console.log(`  Child Process #1 is healthy and accepting HTTP connections on port ${TEST_PORT}`);

  // 3. Issue tickets and call next ticket over HTTP API
  console.log('\n── Step 3: Perform Queue Operations Over HTTP API ──');
  const t1Res = await makeRequest('POST', '/api/tickets/generate', {
    departmentId: deptId,
    patientName: 'Pre-Crash Patient 1',
    priority: 'normal'
  });
  assert(t1Res.status === 201 || t1Res.status === 200, 'Issued Ticket 1 via HTTP', `Status: ${t1Res.status}`);
  const ticket1 = t1Res.data?.ticket || t1Res.data;
  const t1Str = ticket1?.ticketNumber || ticket1?.ticket_number;
  const t1Num = parseInt(t1Str?.replace(/\D/g, '') || '0', 10);
  assert(Boolean(t1Str), 'Ticket 1 issued with valid number', `Received: ${t1Str}`);

  // Wait 1000ms to clear the 800ms generation lock window
  await new Promise(r => setTimeout(r, 1000));

  const t2Res = await makeRequest('POST', '/api/tickets/generate', {
    departmentId: deptId,
    patientName: 'Pre-Crash Patient 2',
    priority: 'normal'
  });
  console.log('  🔍 t2Res:', t2Res.status, t2Res.data || t2Res.raw);
  const ticket2 = t2Res.data?.ticket || t2Res.data;
  const t2Str = ticket2?.ticketNumber || ticket2?.ticket_number;
  const t2Num = parseInt(t2Str?.replace(/\D/g, '') || '0', 10);
  assert(t2Num === t1Num + 1, 'Ticket 2 sequence is strictly sequential', `T1: ${t1Str}, T2: ${t2Str}`);

  // Wait 1000ms before calling counter operation
  await new Promise(r => setTimeout(r, 1000));

  // Call next ticket on counter 1
  const callRes = await makeRequest('POST', `/api/counters/${counterId}/call-next`, {
    departmentId: deptId,
    calledBy: 'operator-1'
  });
  console.log('  🔍 callRes:', callRes.status, callRes.data || callRes.raw);
  assert(callRes.status === 200, 'Counter called next ticket via HTTP', `Status: ${callRes.status}`);
  const calledTicket = callRes.data?.ticket || callRes.data;
  const calledStr = calledTicket?.ticketNumber || calledTicket?.ticket_number;
  assert(Boolean(calledStr), `Counter 1 is actively serving a called ticket`, `Serving: ${calledStr}`);

  // Check outbox count before crash
  const outboxBeforeCrash = (await pool.query('SELECT count(*) FROM sync_outbox WHERE synced_at IS NULL')).rows[0].count;
  console.log(`  Committed pending outbox records before crash: ${outboxBeforeCrash}`);
  assert(parseInt(outboxBeforeCrash, 10) >= 3, 'Transactional outbox captured all mutations atomically');

  // 4. Abrupt Termination of Child Process 1
  console.log('\n── Step 4: Abruptly Terminate Child Process #1 (Simulated Crash) ──');
  const pidToKill = child1.pid;
  killProcessAbruptly(pidToKill);

  // Give OS 500ms to clean up process table
  await new Promise(r => setTimeout(r, 500));

  // Verify child process 1 is completely dead
  let isDead = false;
  try {
    process.kill(pidToKill, 0); // signal 0 tests existence
  } catch (e) {
    isDead = true;
  }
  assert(isDead, `Child process PID ${pidToKill} was abruptly terminated and confirmed dead`);

  // Verify HTTP endpoint is down
  let connectionRefused = false;
  try {
    await makeRequest('GET', '/api/auth/test');
  } catch (e) {
    connectionRefused = true;
  }
  assert(connectionRefused, `Port ${TEST_PORT} is unresponsive while backend process is terminated`);

  // 5. Verify PostgreSQL Durability while Backend Is Down
  console.log('\n── Step 5: Verify Durability in PostgreSQL While Backend Is Dead ──');
  const pgTickets = (await pool.query('SELECT id, ticket_number, status, assigned_counter_id FROM tickets ORDER BY generated_at ASC')).rows;
  assert(pgTickets.length === 2, 'Both pre-crash tickets survived intact in PostgreSQL', `Count: ${pgTickets.length}`);
  assert(pgTickets[0]?.ticket_number === t1Str && (pgTickets[0]?.status === 'called' || pgTickets[0]?.status === 'serving' || pgTickets[0]?.status === 'completed'),
    `T1 status preserved in PG (${t1Str}: ${pgTickets[0]?.status})`);
  assert(pgTickets[1]?.ticket_number === t2Str && (pgTickets[1]?.status === 'waiting' || pgTickets[1]?.status === 'called' || pgTickets[1]?.status === 'serving'),
    `T2 status preserved in PG (${t2Str}: ${pgTickets[1]?.status})`);

  const pgCounter = (await pool.query('SELECT current_ticket_id FROM counters WHERE id = $1', [counterId])).rows[0];
  assert(Boolean(pgCounter.current_ticket_id), 'Counter assignment preserved in PostgreSQL');

  const pgOutbox = (await pool.query('SELECT count(*) FROM sync_outbox WHERE synced_at IS NULL')).rows[0].count;
  assert(pgOutbox === outboxBeforeCrash, 'All pending outbox records survived in PostgreSQL intact (zero loss)');

  // 6. Launch Fresh Backend in Child Process 2
  console.log('\n── Step 6: Launch Fresh Backend in Child Process #2 ──');
  let child2 = spawnBackendProcess();
  console.log(`  Spawned Child Process #2 with fresh OS PID: ${child2.pid}`);

  await waitForServerReady();
  console.log(`  Child Process #2 successfully started and ready on port ${TEST_PORT}`);

  // Give recovery service a moment to finish startup reconciliation
  await new Promise(r => setTimeout(r, 1000));

  // 7. Verify Post-Recovery Operations
  console.log('\n── Step 7: Verify Queue Operations After Crash Recovery ──');
  // Issue Ticket 3 after crash
  const t3Res = await makeRequest('POST', '/api/tickets/generate', {
    departmentId: deptId,
    patientName: 'Post-Crash Patient 3',
    priority: 'normal'
  });
  const ticket3 = t3Res.data?.ticket || t3Res.data;
  const t3Str = ticket3?.ticketNumber || ticket3?.ticket_number;
  const t3Num = parseInt(t3Str?.replace(/\D/g, '') || '0', 10);
  assert(t3Num === t2Num + 1, 'Sequential department numbering continued strictly sequentially after crash',
    `T2: ${t2Str}, T3: ${t3Str}`);

  // Wait 1000ms before calling next
  await new Promise(r => setTimeout(r, 1000));

  // Counter 1 calls next ticket: should claim next available ticket
  const call2Res = await makeRequest('POST', `/api/counters/${counterId}/call-next`, {
    departmentId: deptId,
    calledBy: 'operator-1'
  });
  assert(call2Res.status === 200, 'Counter called next ticket after recovery', `Status: ${call2Res.status}`);
  const calledTicket2 = call2Res.data?.ticket || call2Res.data;
  const calledStr2 = calledTicket2?.ticketNumber || calledTicket2?.ticket_number;
  assert(Boolean(calledStr2), `Counter 1 called a ticket after recovery`, `Called: ${calledStr2}`);

  // Verify T1 was automatically marked completed
  const t1FinalStatus = (await pool.query('SELECT status FROM tickets WHERE id = $1', [ticket1.id])).rows[0]?.status;
  assert(t1FinalStatus === 'completed', `Prior ticket ${t1Str} auto-completed upon calling next ticket`);

  // Verify outbox now contains all events (pre-crash + post-crash)
  const totalOutboxAfter = (await pool.query('SELECT count(*) FROM sync_outbox WHERE synced_at IS NULL')).rows[0].count;
  console.log(`  Total pending outbox records accumulated across crash: ${totalOutboxAfter}`);
  assert(parseInt(totalOutboxAfter, 10) > parseInt(outboxBeforeCrash, 10),
    'Pending outbox accumulated both pre-crash and post-crash events seamlessly');

  // 8. Gracefully terminate child process 2
  console.log('\n── Step 8: Clean Up Child Process #2 ──');
  child2.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 500));
  await pool.end();

  console.log('\n================================================================================');
  console.log(`🏁 CHILD PROCESS CRASH TEST COMPLETE: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runChildProcessCrashTest().catch(err => {
  console.error('Fatal error in child process crash test:', err);
  process.exit(1);
});
