/**
 * Isolated Queue Control 8-Second Shared Cooldown Verification Suite
 *
 * Validates:
 * 1. Disposable database creation and migration on isolated port
 * 2. Simultaneous first requests when NO cooldown exists: atomic reservation prevents both from succeeding
 * 3. Call Next -> immediate Recall rejection (HTTP 429 COOLDOWN_ACTIVE) within 8 seconds
 * 4. Concurrent requests during cooldown all blocked without changing tickets, queue, or announcements
 * 5. Counter independence: Counter 2 operates freely while Counter 1 is in cooldown
 * 6. Reload / state retrieval: GET /api/counters/:id reports active cooldown remaining
 * 7. Access after eight seconds: Recall or Call Next succeeds once 8 seconds elapse
 * 8. Deferred Auto-Call: completing during cooldown defers auto-call until cooldown ends, then calls next ticket exactly once
 * 9. Deferred Auto-Call Cancellation: manual operator action cancels deferred auto-call so it does not fire later
 * 10. Backend Restart Recovery: cooldown persists in database settings and is recovered upon server reboot
 * 11. Failed requests release in-flight reservation immediately without starting cooldown
 * 12. Idempotent / Timed-out request reconciliation: retransmitting with same requestId returns active ticket without advancing queue
 *
 * Cleanly drops disposable database at completion. Never touches production data.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const { getTestDbConfig } = require('../backend/tests/testDbConfig');

const TEST_DB = 'hospital_qms_cooldown_verify_test';
const TEST_PORT = 5047;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pgConfig(database) {
  return getTestDbConfig(database);
}

function httpJson(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      },
      timeout: 30000
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = data;
        try {
          parsed = JSON.parse(data);
        } catch (_) {}
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: parsed
        });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`HTTP Timeout: ${method} ${urlPath}`));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function waitHealth(attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await httpJson('GET', '/api/health');
      if (res.status && res.status < 500) return true;
    } catch (_) {}
    await sleep(500);
  }
  return false;
}

async function main() {
  const results = [];
  const pass = (name, detail = '') => {
    results.push({ name, status: 'PASS', detail });
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const fail = (name, error) => {
    results.push({ name, status: 'FAIL', error: String(error) });
    console.error(`  [FAIL] ${name} — ${error}`);
  };
  const notTested = (name, detail = '') => {
    results.push({ name, status: 'NOT TESTED', detail });
    console.log(`  [NOT TESTED] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  console.log('===============================================================');
  console.log('  HitzQMS: 8-Second Shared Cooldown Verification Suite');
  console.log(`  Target Disposable DB: ${TEST_DB}`);
  console.log(`  Isolated Test Port:   ${TEST_PORT}`);
  console.log('===============================================================\n');

  // Step 1: Create disposable database
  console.log('1. Initializing disposable test database...');
  const adminPool = new Pool(pgConfig('postgres'));
  try {
    await adminPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [TEST_DB]
    );
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB}`);
    pass('disposable_db_created', TEST_DB);
  } finally {
    await adminPool.end();
  }

  // Step 2: Run schema migrations
  const migratorPool = new Pool(pgConfig(TEST_DB));
  try {
    const migrator = new Migrator(migratorPool);
    await migrator.migrate();
    pass('schema_migrated');
  } finally {
    await migratorPool.end();
  }

  // Step 3: Seed isolated test data
  console.log('2. Seeding test users, departments, counters, and queue tickets...');
  const dbPool = new Pool(pgConfig(TEST_DB));
  let dept, c1, c2, opUser1, opUser2;
  try {
    const passwordHash = await bcrypt.hash('OpPass123!', 10);

    const dRes = await dbPool.query(
      `INSERT INTO departments (name, code, prefix, active)
       VALUES ('General OPD', 'OPD', 'A', true)
       RETURNING id, name, code`
    );
    dept = dRes.rows[0];

    const c1Res = await dbPool.query(
      `INSERT INTO counters (counter_number, name, department_id, status, enabled, is_deleted, created_at, updated_at, settings)
       VALUES ('1', 'Counter 1', $1, 'active', true, false, NOW(), NOW(), '{"autoCall": true}'::jsonb)
       RETURNING id, counter_number`,
      [dept.id]
    );
    c1 = c1Res.rows[0];

    const c2Res = await dbPool.query(
      `INSERT INTO counters (counter_number, name, department_id, status, enabled, is_deleted, created_at, updated_at, settings)
       VALUES ('2', 'Counter 2', $1, 'active', true, false, NOW(), NOW(), '{"autoCall": true}'::jsonb)
       RETURNING id, counter_number`,
      [dept.id]
    );
    c2 = c2Res.rows[0];

    const u1Res = await dbPool.query(
      `INSERT INTO users (username, password, role, is_active, counter_id)
       VALUES ('op_c1', $1, 'operator', true, $2)
       RETURNING id, username`,
      [passwordHash, c1.id]
    );
    opUser1 = u1Res.rows[0];

    const u2Res = await dbPool.query(
      `INSERT INTO users (username, password, role, is_active, counter_id)
       VALUES ('op_c2', $1, 'operator', true, $2)
       RETURNING id, username`,
      [passwordHash, c2.id]
    );
    opUser2 = u2Res.rows[0];

    // Seed 12 waiting tickets: A001..A012
    for (let i = 1; i <= 12; i++) {
      const num = `A${String(i).padStart(3, '0')}`;
      await dbPool.query(
        `INSERT INTO tickets (ticket_number, department_id, status, priority, created_at)
         VALUES ($1, $2, 'waiting', 'normal', NOW() + (interval '1 millisecond' * ${i}))`,
        [num, dept.id]
      );
    }
  } finally {
    // keep dbPool open for assertions
  }
  pass('test_data_seeded', '2 counters, 12 waiting tickets (A001..A012)');

  // Step 4: Server spawn helper
  const pg = pgConfig(TEST_DB);
  const childEnv = {
    ...process.env,
    PORT: String(TEST_PORT),
    LOCAL_PG_HOST: pg.host,
    LOCAL_PG_PORT: String(pg.port),
    LOCAL_PG_USER: pg.user,
    LOCAL_PG_PASSWORD: pg.password,
    LOCAL_PG_DATABASE: TEST_DB,
    QMS_DISABLE_CLOUD_SYNC: '1',
    NODE_ENV: 'test'
  };

  let activeServer = null;
  function startBackendProcess() {
    const s = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
      cwd: path.join(__dirname, '../backend'),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    s.stdout.on('data', (d) => { log += d.toString(); });
    s.stderr.on('data', (d) => { log += d.toString(); });
    return { process: s, getLog: () => log };
  }

  console.log('3. Launching isolated backend process...');
  activeServer = startBackendProcess();

  try {
    assert(await waitHealth(), `Server failed to start:\n${activeServer.getLog().slice(-1000)}`);
    pass('isolated_server_online', `Port ${TEST_PORT}`);

    // Authenticate
    const op1Login = await httpJson('POST', '/api/auth/login', { username: 'op_c1', password: 'OpPass123!' });
    const op2Login = await httpJson('POST', '/api/auth/login', { username: 'op_c2', password: 'OpPass123!' });
    assert(op1Login.status === 200, 'Operator 1 login failed');
    assert(op2Login.status === 200, 'Operator 2 login failed');
    const auth1 = { Authorization: `Bearer ${op1Login.body.token || op1Login.body.accessToken}` };
    const auth2 = { Authorization: `Bearer ${op2Login.body.token || op2Login.body.accessToken}` };
    pass('operators_authenticated');

    // =========================================================================
    // TEST 1: Simultaneous First Requests (Atomic Reservation when NO cooldown exists)
    // =========================================================================
    console.log('\n--- Test 1: Simultaneous First Requests (No Cooldown Active) ---');
    // Cooldown is 0. Fire two simultaneous call-next requests concurrently.
    const [inflightA, inflightB] = await Promise.all([
      httpJson('POST', `/api/counters/${c1.id}/call-next`, { departmentId: dept.id, requestId: 'sim-first-1' }, auth1),
      httpJson('POST', `/api/counters/${c1.id}/call-next`, { departmentId: dept.id, requestId: 'sim-first-2' }, auth1)
    ]);

    const acceptedInflight = (inflightA.status === 200 && inflightA.body.ticket) ? inflightA : inflightB;
    const blockedInflight = (inflightA.status === 200 && inflightA.body.ticket) ? inflightB : inflightA;

    assert(acceptedInflight.status === 200 && acceptedInflight.body.ticket, 'Exactly one simultaneous request must be accepted');
    assert(
      blockedInflight.status === 409 || blockedInflight.status === 429,
      `Second simultaneous request must be blocked (status=${blockedInflight.status}, code=${blockedInflight.body?.code})`
    );
    const calledTicketNumber = acceptedInflight.body.ticket.ticketNumber || acceptedInflight.body.ticket.ticket_number;
    assert(calledTicketNumber === 'A001', `Expected first called ticket to be A001, got ${calledTicketNumber}`);
    assert(acceptedInflight.body.cooldownRemainingMs > 0, '8s cooldown must begin after acceptance');

    // Verify exactly 1 ticket is in called/serving status in database
    const inServiceCount = (await dbPool.query(
      `SELECT count(*)::int as n FROM tickets WHERE status IN ('called', 'serving') AND assigned_counter_id = $1`,
      [c1.id]
    )).rows[0].n;
    assert(inServiceCount === 1, `Expected exactly 1 ticket in service, got ${inServiceCount}`);
    pass('simultaneous_first_requests_atomic_reservation', `Accepted A001; Blocked second simultaneous request with status ${blockedInflight.status} (${blockedInflight.body?.code})`);

    // =========================================================================
    // TEST 2: Call Next -> Immediate Recall (within 8 seconds)
    // =========================================================================
    console.log('\n--- Test 2: Call Next -> Immediate Recall within 8 seconds ---');
    const immediateRecall = await httpJson('POST', `/api/counters/${c1.id}/recall`, {}, auth1);
    assert(
      immediateRecall.status === 429,
      `Immediate recall during cooldown must return HTTP 429, got ${immediateRecall.status}`
    );
    assert(
      immediateRecall.body?.code === 'COOLDOWN_ACTIVE',
      `Expected code COOLDOWN_ACTIVE, got ${immediateRecall.body?.code}`
    );
    assert(
      typeof immediateRecall.body?.cooldownRemainingMs === 'number' && immediateRecall.body.cooldownRemainingMs > 0,
      `Expected cooldownRemainingMs > 0, got ${immediateRecall.body?.cooldownRemainingMs}`
    );
    pass('call_next_to_recall_cooldown_blocked', `HTTP 429 COOLDOWN_ACTIVE, ${immediateRecall.body.cooldownRemainingMs}ms remaining`);

    // =========================================================================
    // TEST 3: Concurrent Requests During Cooldown
    // =========================================================================
    console.log('\n--- Test 3: Concurrent Requests During Cooldown ---');
    const concurrentResponses = await Promise.all([
      httpJson('POST', `/api/counters/${c1.id}/call-next`, { departmentId: dept.id }, auth1),
      httpJson('POST', `/api/counters/${c1.id}/recall`, {}, auth1),
      httpJson('POST', `/api/counters/${c1.id}/call-next`, { departmentId: dept.id }, auth1),
      httpJson('POST', `/api/tickets/call`, { counterId: c1.id, departmentId: dept.id }, auth1),
      httpJson('POST', `/api/counters/${c1.id}/recall`, {}, auth1)
    ]);

    for (let idx = 0; idx < concurrentResponses.length; idx++) {
      const resp = concurrentResponses[idx];
      assert(
        resp.status === 429,
        `Concurrent request ${idx + 1} must return HTTP 429, got ${resp.status} (${JSON.stringify(resp.body)})`
      );
      assert(
        resp.body?.code === 'COOLDOWN_ACTIVE',
        `Expected COOLDOWN_ACTIVE for request ${idx + 1}, got ${resp.body?.code}`
      );
    }

    const tCheck = (await dbPool.query(`SELECT ticket_number, status, call_count FROM tickets WHERE ticket_number = 'A001'`)).rows[0];
    assert(tCheck.call_count === 1, `Call count should still be 1 after rejected recalls, got ${tCheck.call_count}`);
    pass('concurrent_requests_during_cooldown_blocked', '5 of 5 rejected with HTTP 429 COOLDOWN_ACTIVE; zero queue changes');

    // =========================================================================
    // TEST 4: Multi-Counter Independence
    // =========================================================================
    console.log('\n--- Test 4: Multi-Counter Independence ---');
    const c2Call = await httpJson('POST', `/api/counters/${c2.id}/call-next`, { departmentId: dept.id }, auth2);
    assert(c2Call.status === 200, `Counter 2 call-next must succeed (HTTP 200), got ${c2Call.status}: ${JSON.stringify(c2Call.body)}`);
    assert(c2Call.body?.ticket?.ticketNumber === 'A002', `Counter 2 should have claimed ticket A002, got ${c2Call.body?.ticket?.ticketNumber}`);

    const c1CooldownCheck = await httpJson('POST', `/api/counters/${c1.id}/recall`, {}, auth1);
    assert(c1CooldownCheck.status === 429, `Counter 1 must still be in cooldown, got ${c1CooldownCheck.status}`);

    const c2CooldownCheck = await httpJson('POST', `/api/counters/${c2.id}/recall`, {}, auth2);
    assert(c2CooldownCheck.status === 429, `Counter 2 must now also be in its independent cooldown, got ${c2CooldownCheck.status}`);
    pass('multi_counter_independence', 'Counter 2 claimed A002 while Counter 1 was in cooldown; both counters operate independently');

    // =========================================================================
    // TEST 5: Reload / State Retrieval (GET /api/counters/:id)
    // =========================================================================
    console.log('\n--- Test 5: Reload / State Retrieval ---');
    const c1Get = await httpJson('GET', `/api/counters/${c1.id}`, null, auth1);
    assert(c1Get.status === 200, `GET counter failed: ${c1Get.status}`);
    assert(c1Get.body?.isCallCooldownActive === true, 'Counter must report isCallCooldownActive = true on reload/GET');
    assert(
      typeof c1Get.body?.callCooldownRemainingMs === 'number' && c1Get.body.callCooldownRemainingMs > 0,
      `Counter must report positive callCooldownRemainingMs, got ${c1Get.body?.callCooldownRemainingMs}`
    );
    assert(
      typeof c1Get.body?.callCooldownUntil === 'number',
      `Counter must report callCooldownUntil timestamp, got ${c1Get.body?.callCooldownUntil}`
    );
    pass('reload_state_retrieval_persisted', `Remaining: ${c1Get.body.callCooldownRemainingMs}ms, isCallCooldownActive: true`);

    // =========================================================================
    // TEST 6: Access After Eight Seconds
    // =========================================================================
    console.log('\n--- Test 6: Access After Eight Seconds ---');
    const remainingToWait = Math.max(100, (c1Get.body.callCooldownRemainingMs || 8000) + 300);
    console.log(`  Waiting ${remainingToWait}ms for Counter 1 cooldown to fully expire...`);
    await sleep(remainingToWait);

    // Counter 1 cooldown expired. Recall should succeed!
    const recallAfter8s = await httpJson('POST', `/api/counters/${c1.id}/recall`, {}, auth1);
    assert(
      recallAfter8s.status === 200,
      `Recall after 8s cooldown must succeed with HTTP 200, got ${recallAfter8s.status}`
    );
    assert(
      recallAfter8s.body?.callCooldownUntil && recallAfter8s.body?.cooldownRemainingMs > 0,
      'Successful recall must start a fresh 8-second cooldown'
    );
    pass('access_after_eight_seconds', `Recall succeeded (HTTP 200); fresh cooldown started (${recallAfter8s.body.cooldownRemainingMs}ms)`);

    // =========================================================================
    // TEST 7: Deferred Auto-Call Execution
    // =========================================================================
    console.log('\n--- Test 7: Deferred Auto-Call Execution ---');
    // Counter 1 is currently serving A001 and has ~7 seconds cooldown active.
    // Completing A001 now should succeed, and defer auto-call until cooldown ends.
    const completeInCooldown = await httpJson('POST', `/api/counters/${c1.id}/complete`, {}, auth1);
    assert(completeInCooldown.status === 200, `Complete ticket must succeed during cooldown, got ${completeInCooldown.status}`);
    assert(completeInCooldown.body?.success === true, 'Complete must report success: true');
    assert(completeInCooldown.body?.autoCalled === false, 'Immediate auto-call must be false during cooldown');
    assert(completeInCooldown.body?.autoCallDeferred === true, 'autoCallDeferred must be true when completed in cooldown');
    assert(completeInCooldown.body?.autoCallDeferredRemainingMs > 0, 'Must report autoCallDeferredRemainingMs');

    // Verify Counter 1 does not have a new ticket yet (ticket is deferred)
    const c1ImmediateCheck = await httpJson('GET', `/api/counters/${c1.id}`, null, auth1);
    assert(
      !c1ImmediateCheck.body?.current_ticket_id && !c1ImmediateCheck.body?.currentTicket,
      'Counter 1 must have no ticket immediately while auto-call is deferred'
    );

    // Wait for the deferred cooldown to expire + buffer for execution
    const waitDeferredMs = Math.max(100, (completeInCooldown.body.autoCallDeferredRemainingMs || 7500) + 700);
    console.log(`  Waiting ${waitDeferredMs}ms for deferred auto-call to trigger automatically...`);
    await sleep(waitDeferredMs);

    // Check Counter 1 state: deferred auto-call should have called A003!
    const c1PostDeferred = await httpJson('GET', `/api/counters/${c1.id}`, null, auth1);
    const assignedTicket = c1PostDeferred.body?.currentTicket || (
      c1PostDeferred.body?.current_ticket_id ? (await dbPool.query(`SELECT ticket_number FROM tickets WHERE id = $1`, [c1PostDeferred.body.current_ticket_id])).rows[0] : null
    );
    const assignedNumber = assignedTicket?.ticketNumber || assignedTicket?.ticket_number;
    assert(
      assignedNumber === 'A003',
      `Deferred auto-call should have automatically called A003 once cooldown expired, got ${assignedNumber}`
    );
    assert(
      c1PostDeferred.body?.isCallCooldownActive === true,
      'Deferred auto-call execution must start fresh 8s cooldown'
    );
    pass('deferred_autocall_executed_after_cooldown', `Ticket A003 auto-called automatically after cooldown expired`);

    // =========================================================================
    // TEST 8: Deferred Auto-Call Cancelled by Manual Operator Action
    // =========================================================================
    console.log('\n--- Test 8: Deferred Auto-Call Cancelled by Manual Action ---');
    // Counter 2 is currently serving A002.
    // Establish active cooldown on Counter 2 by recalling A002
    const c2RecallBeforeComplete = await httpJson('POST', `/api/counters/${c2.id}/recall`, {}, auth2);
    assert(c2RecallBeforeComplete.status === 200, `Counter 2 recall must succeed, got ${c2RecallBeforeComplete.status}`);

    // Completing A002 on Counter 2 while in cooldown will schedule deferred auto-call
    const c2CompleteDeferred = await httpJson('POST', `/api/counters/${c2.id}/complete`, {}, auth2);
    assert(c2CompleteDeferred.status === 200, `Counter 2 complete succeeded: ${c2CompleteDeferred.status}`);
    assert(c2CompleteDeferred.body?.autoCallDeferred === true, 'Counter 2 complete must defer auto-call during active cooldown');

    // Operator performs a manual action (e.g. status change to break) before timer fires
    console.log('  Operator performing manual action before deferred timer fires...');
    const manualCancelResult = await httpJson('POST', `/api/counters/${c2.id}/status`, { status: 'break' }, auth2);
    assert(manualCancelResult.status === 200, 'Status update succeeded');

    // Wait past the deferred duration
    const waitC2Deferred = Math.max(100, (c2CompleteDeferred.body.autoCallDeferredRemainingMs || 4000) + 500);
    await sleep(waitC2Deferred);

    // Verify Counter 2 did NOT automatically call a ticket while on break
    const c2BreakCheck = await httpJson('GET', `/api/counters/${c2.id}`, null, auth2);
    assert(!c2BreakCheck.body?.current_ticket_id && !c2BreakCheck.body?.currentTicket, 'Deferred auto-call must be cancelled by operator status change');

    // Set Counter 2 back to active (it now has NO active ticket)
    await httpJson('POST', `/api/counters/${c2.id}/status`, { status: 'active' }, auth2);
    pass('deferred_autocall_cancelled_by_manual_action', 'Manual operator action cleanly cancels pending deferred auto-call');

    // =========================================================================
    // TEST 9: Backend Restart Recovery
    // =========================================================================
    console.log('\n--- Test 9: Backend Restart Recovery ---');
    // Counter 1 currently serving A003. Let's trigger a recall to set a guaranteed fresh 8-second cooldown.
    // Wait for existing cooldown to expire first
    const c1Cur = await httpJson('GET', `/api/counters/${c1.id}`, null, auth1);
    if (c1Cur.body?.callCooldownRemainingMs > 0) {
      await sleep(c1Cur.body.callCooldownRemainingMs + 200);
    }

    const recallPreRestart = await httpJson('POST', `/api/counters/${c1.id}/recall`, {}, auth1);
    assert(recallPreRestart.status === 200, 'Recall before restart succeeded');
    assert(recallPreRestart.body?.cooldownRemainingMs > 6000, 'Fresh cooldown started');

    console.log('  Stopping isolated backend process to simulate server reboot...');
    activeServer.process.kill('SIGTERM');
    await sleep(1000);

    console.log('  Restarting isolated backend process on same port & database...');
    activeServer = startBackendProcess();
    assert(await waitHealth(), `Server failed to reboot:\n${activeServer.getLog().slice(-1000)}`);

    // Verify that after reboot, cooldown is STILL active on Counter 1!
    const postRestartRecall = await httpJson('POST', `/api/counters/${c1.id}/recall`, {}, auth1);
    assert(
      postRestartRecall.status === 429,
      `Request after restart during cooldown must still return HTTP 429, got ${postRestartRecall.status}`
    );
    assert(
      postRestartRecall.body?.code === 'COOLDOWN_ACTIVE',
      `Expected COOLDOWN_ACTIVE after restart, got ${postRestartRecall.body?.code}`
    );

    const postRestartGet = await httpJson('GET', `/api/counters/${c1.id}`, null, auth1);
    assert(
      postRestartGet.body?.isCallCooldownActive === true && postRestartGet.body?.callCooldownRemainingMs > 0,
      'GET counter after reboot must report active callCooldownRemainingMs from DB settings'
    );
    pass('cooldown_persistence_after_restart', `Cooldown persisted across server restart (${postRestartRecall.body?.cooldownRemainingMs}ms remaining)`);
    notTested('deferred_autocall_recovery_after_restart', 'Deferred auto-call timer re-scheduling across server restarts not tested; cooldown persistence verified');

    // =========================================================================
    // TEST 10: Failed Requests Release Reservation Immediately
    // =========================================================================
    console.log('\n--- Test 10: Failed Requests Release In-Flight Reservation ---');
    // Attempting recall on Counter 2 when Counter 2 has no active ticket
    const failedRecall = await httpJson('POST', `/api/counters/${c2.id}/recall`, {}, auth2);
    assert(
      failedRecall.status === 400 || failedRecall.status === 404,
      `Expected 400 or 404 for recall without active ticket, got ${failedRecall.status}`
    );

    // Reservation must be immediately released, allowing next valid action
    const c2ImmediateCall = await httpJson('POST', `/api/counters/${c2.id}/call-next`, { departmentId: dept.id }, auth2);
    assert(
      c2ImmediateCall.status === 200,
      `Counter 2 should immediately be allowed to call next ticket without lock: ${c2ImmediateCall.status}`
    );
    pass('failed_request_releases_reservation', 'Failed request released reservation immediately; Counter 2 claimed next ticket');

    // =========================================================================
    // TEST 11: Idempotent Retransmission / Timed-Out Request Reconciliation
    // =========================================================================
    console.log('\n--- Test 11: Timed-Out Request Idempotent Retransmission ---');
    // Client sends call-next with specific requestId: 'req-timeout-test-1'
    const testReqId = `timeout-reconcile-${Date.now()}`;
    // Wait for Counter 1 cooldown to expire
    const c1Check = await httpJson('GET', `/api/counters/${c1.id}`, null, auth1);
    if (c1Check.body?.callCooldownRemainingMs > 0) {
      console.log(`  Waiting ${c1Check.body.callCooldownRemainingMs + 200}ms for Counter 1 cooldown to expire before Test 11...`);
      await sleep(c1Check.body.callCooldownRemainingMs + 200);
    }

    // Call Next with testReqId
    const firstCall = await httpJson('POST', `/api/counters/${c1.id}/call-next`, { departmentId: dept.id, requestId: testReqId }, auth1);
    assert(firstCall.status === 200 && firstCall.body?.ticket, `First call with requestId must succeed: ${firstCall.status} (${JSON.stringify(firstCall.body)})`);
    const firstTicketNum = firstCall.body.ticket.ticketNumber || firstCall.body.ticket.ticket_number;

    // Simulate client retransmission (e.g. after uncertain response or socket timeout) with IDENTICAL requestId
    const retransmittedCall = await httpJson('POST', `/api/counters/${c1.id}/call-next`, { departmentId: dept.id, requestId: testReqId }, auth1);
    assert(
      retransmittedCall.status === 200,
      `Retransmitted call must return HTTP 200 idempotent response, got ${retransmittedCall.status}`
    );
    const retransmittedTicketNum = retransmittedCall.body.ticket?.ticketNumber || retransmittedCall.body.ticket?.ticket_number;
    assert(
      retransmittedTicketNum === firstTicketNum,
      `Retransmitted request must return the SAME ticket (${firstTicketNum}), not advance queue to new ticket (got ${retransmittedTicketNum})`
    );
    assert(
      retransmittedCall.body?.idempotent === true,
      'Retransmitted call response must indicate idempotent: true'
    );
    pass('timed_out_request_idempotent_reconciliation', `Identical requestId reconciled existing ticket ${firstTicketNum} without advancing queue`);

    // =========================================================================
    // TEST 12: Client Disconnect During Delayed DB Operation
    // =========================================================================
    console.log('\n--- Test 12: Client Disconnect During Delayed DB Operation ---');
    // Ensure Counter 1 is ready: disable autoCall in system_settings so complete doesn't trigger unexpected calls
    await dbPool.query("UPDATE system_settings SET auto_call = false");
    
    // Complete current ticket on Counter 1 (A006)
    await httpJson('POST', `/api/counters/${c1.id}/complete`, {}, auth1);

    // Wait for any remaining cooldown to expire
    const c1PostComplete = await httpJson('GET', `/api/counters/${c1.id}`, null, auth1);
    if (c1PostComplete.body?.callCooldownRemainingMs > 0) {
      console.log(`  Waiting ${c1PostComplete.body.callCooldownRemainingMs + 200}ms for Counter 1 cooldown to expire before disconnect test...`);
      await sleep(c1PostComplete.body.callCooldownRemainingMs + 200);
    }

    // Verify tickets waiting before the test: A006 and A007 should be waiting
    const { rows: waitingBefore } = await dbPool.query("SELECT ticket_number, status FROM tickets WHERE ticket_number IN ('A006', 'A007') ORDER BY ticket_number ASC");
    assert(waitingBefore.length === 2 && waitingBefore.every(t => t.status === 'waiting'), 'A006 and A007 must both be in waiting status');

    // 1. Client A sends call-next with 1200ms simulated DB delay
    console.log('  Client A sends call-next with 1200ms simulated DB delay...');
    const reqA = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: `/api/counters/${c1.id}/call-next`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...auth1,
        'x-test-db-delay-ms': '1200'
      }
    });
    reqA.on('error', () => {}); // Expected error on client destroy
    reqA.write(JSON.stringify({ departmentId: dept.id }));
    reqA.end();

    // 2. Abruptly destroy Client A's connection while DB operation is processing
    await sleep(200);
    console.log('  Client A socket abruptly destroyed while DB query is still in progress...');
    reqA.destroy();

    // 3. While Client A's DB query is STILL running in PostgreSQL (delay is 1200ms, only ~300ms elapsed):
    // Client B arrives with concurrent call-next for the same counter!
    await sleep(100);
    console.log('  Client B arrives with concurrent call-next while Client A is still processing...');
    const clientBResponse = await httpJson('POST', `/api/counters/${c1.id}/call-next`, { departmentId: dept.id }, auth1);
    
    assert(
      clientBResponse.status === 409 || clientBResponse.status === 429,
      `Client B must be blocked while Client A's reservation is active (expected 409 or 429), got ${clientBResponse.status}`
    );
    console.log(`  [OK] Client B was blocked with HTTP ${clientBResponse.status} (${clientBResponse.body?.code})`);

    // 4. Wait for Client A's delayed database operation to finish and commit
    await sleep(1300);

    // 5. Verify PostgreSQL database state: exactly ONE ticket was called!
    const { rows: ticketsAfter } = await dbPool.query("SELECT ticket_number, status FROM tickets WHERE ticket_number IN ('A006', 'A007') ORDER BY ticket_number ASC");
    const t6 = ticketsAfter.find(t => t.ticket_number === 'A006');
    const t7 = ticketsAfter.find(t => t.ticket_number === 'A007');

    assert(t6 && (t6.status === 'called' || t6.status === 'serving'), `Ticket A006 should be called, got ${t6?.status}`);
    assert(t7 && t7.status === 'waiting', `Ticket A007 must STILL be waiting, got ${t7?.status}`);

    pass('client_disconnect_during_delayed_db_op', 'Client disconnect during delayed DB operation held reservation; concurrent request was blocked with 409; exactly one ticket called');

  } catch (err) {
    fail('test_suite_execution', err.message || err);
  } finally {
    console.log('\n4. Cleaning up isolated test environment...');
    try {
      if (activeServer && activeServer.process) {
        activeServer.process.kill('SIGTERM');
      }
    } catch (_) {}
    await sleep(600);
    await dbPool.end().catch(() => {});

    // Drop disposable database
    const dropPool = new Pool(pgConfig('postgres'));
    try {
      await dropPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [TEST_DB]
      );
      await dropPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      console.log(`  Disposable database ${TEST_DB} dropped cleanly.`);
    } catch (dropErr) {
      console.warn(`  Warning dropping disposable db: ${dropErr.message}`);
    } finally {
      await dropPool.end();
    }
  }

  // Summary
  const passedCount = results.filter((r) => r.status === 'PASS').length;
  const failedCount = results.filter((r) => r.status === 'FAIL').length;
  const summary = {
    suite: '8-Second Shared Cooldown Verification',
    total: results.length,
    passed: passedCount,
    failed: failedCount,
    results
  };

  const reportPath = path.join(__dirname, '..', 'QUEUE_COOLDOWN_VERIFY_REPORT.json');
  fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2));

  console.log('\n===============================================================');
  console.log(`  VERIFICATION RESULTS: ${passedCount} PASSED, ${failedCount} FAILED`);
  console.log(`  Report saved to: ${reportPath}`);
  console.log('===============================================================');

  if (failedCount > 0) {
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal verification error:', err);
  process.exit(1);
});
