'use strict';

/**
 * ============================================================================
 * QMS Universal — C-3 Prolonged Cloud Outage & Transient Retry Test Suite
 * ============================================================================
 *
 * Exercises `headOfficeSyncPublisher.js` against a disposable isolated local
 * PostgreSQL cluster (zero production/dev DB writes, zero remote network calls):
 *  1. >10 consecutive HTTP 503 failures: zero permanent blocking, capped
 *     exponential backoff with jitter, prolonged-retry operational visibility,
 *     and full FIFO recovery when cloud becomes available.
 *  2. Repeated HTTP 429 with `Retry-After` (delay-seconds and HTTP-date formats,
 *     case-insensitive headers, >5-minute server-requested delays, malformed-header
 *     safety) across >10 attempts.
 *  3. HTTP 408 Request Timeout and network failures/timeouts across >10 attempts
 *     with persisted retry scheduling and full recovery.
 *  4. Application restart during prolonged outage: persisted retry window honored
 *     immediately on restart, exponential backoff continues from persisted
 *     attempts (never resets to attempt #1), and full FIFO recovery on cloud return.
 *  5. Per-aggregate FIFO ordering preserved while unrelated aggregates continue
 *     delivering freely (including across restarts).
 *  6. Permanent quarantine remains strictly limited to confirmed individual
 *     semantic rejections while transient failures remain recoverable.
 *  7. Extended `Retry-After` (60s, 600s, HTTP-date > 5 min), restart persistence,
 *     unrelated aggregate delivery during extended Retry-After, fake-clock proof
 *     of zero premature retries before server-requested time, and malformed
 *     header fallback safety.
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const { startIsolatedTestCluster } = require(path.join(ROOT, 'tests', 'helpers', 'isolatedTestPg'));

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`    ${err.stack || err.message}`);
  }
}

async function resetOutbox(pool) {
  await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
  await pool.query(`INSERT INTO head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  await pool.query(
    `UPDATE head_office_sync_progress
     SET last_delivered_outbox_id = 0,
         total_delivered_events = 0,
         sync_state = 'idle',
         watermarks_reconciled_at = NOW(),
         watermarks_reconciled_branch_id = 'bbbbbbbb-2222-4222-8222-222222222222',
         watermarks_reconciled_installation_id = 'aaaaaaaa-1111-4111-8111-111111111111',
         sync_protocol_version = 2,
         required_protocol_version = NULL,
         updated_at = NOW()
     WHERE id = 1`
  );
}

async function insertTicketOutbox(pool, deptId, {
  ticketId = crypto.randomUUID(),
  ticketNumber = 'A001',
  operation = 'INSERT',
  status = 'waiting'
} = {}) {
  const { rows } = await pool.query(
    `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
     VALUES ('tickets', $1, $2, $3::jsonb)
     RETURNING id, operation_id, entity_id`,
    [
      ticketId,
      operation,
      JSON.stringify({
        id: ticketId,
        ticket_number: ticketNumber,
        department_id: deptId,
        department_name: 'Cardiology',
        status,
        priority: 'normal',
        created_at: new Date().toISOString()
      })
    ]
  );
  return {
    outboxId: Number(rows[0].id),
    operationId: rows[0].operation_id,
    ticketId
  };
}

async function getDeliveryRows(pool) {
  const { rows } = await pool.query(
    `SELECT o.id AS outbox_id, o.operation_id, o.entity_id,
            d.status, d.attempts, d.next_retry_at, d.last_attempt_at, d.last_error
     FROM sync_outbox o
     LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
     ORDER BY o.id ASC`
  );
  return rows.map((r) => ({
    outboxId: Number(r.outbox_id),
    operationId: r.operation_id,
    entityId: r.entity_id,
    status: r.status,
    attempts: r.attempts === null ? null : Number(r.attempts),
    nextRetryAt: r.next_retry_at,
    lastAttemptAt: r.last_attempt_at,
    lastError: r.last_error
  }));
}

async function expireRetryWindows(pool, pub) {
  await pool.query(
    `UPDATE head_office_sync_delivery
     SET next_retry_at = NOW() - INTERVAL '1 second'
     WHERE status = 'pending'`
  );
  if (pub) {
    pub._nextRetryAttemptAt = null;
  }
}

function installFakeClock(initialNowMs = 1_750_000_000_000) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const tasks = new Map();

  const origNow = Date.now;
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;

  Date.now = () => nowMs;
  global.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++;
    const safeDelay = Math.max(0, Number(delay) || 0);
    tasks.set(id, { id, fn, args, runAt: nowMs + safeDelay, intervalMs: null });
    return id;
  };
  global.clearTimeout = (id) => {
    tasks.delete(id);
  };
  global.setInterval = (fn, delay = 0, ...args) => {
    const id = nextId++;
    const safeDelay = Math.max(1, Number(delay) || 1);
    tasks.set(id, { id, fn, args, runAt: nowMs + safeDelay, intervalMs: safeDelay });
    return id;
  };
  global.clearInterval = (id) => {
    tasks.delete(id);
  };

  async function flushMicrotasks(rounds = 4) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  async function waitFor(predicate, timeoutMs = 5000) {
    const startReal = Date.prototype.getTime.call(new Date());
    while (!predicate()) {
      await new Promise((resolve) => origSetTimeout(resolve, 10));
      if (Date.prototype.getTime.call(new Date()) - startReal > timeoutMs) {
        throw new Error('Timed out waiting for async condition under fake clock');
      }
    }
    await flushMicrotasks();
  }

  async function advanceBy(ms) {
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (
          task.runAt <= target &&
          (!earliest || task.runAt < earliest.runAt || (task.runAt === earliest.runAt && task.id < earliest.id))
        ) {
          earliest = task;
        }
      }
      if (!earliest) break;

      nowMs = Math.max(nowMs, earliest.runAt);
      if (earliest.intervalMs !== null) {
        earliest.runAt = nowMs + earliest.intervalMs;
      } else {
        tasks.delete(earliest.id);
      }

      const ret = earliest.fn(...earliest.args);
      if (ret && typeof ret.then === 'function') {
        await ret;
      }
      await flushMicrotasks();
    }
    nowMs = Math.max(nowMs, target);
    await flushMicrotasks();
  }

  function restore() {
    Date.now = origNow;
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
    tasks.clear();
  }

  return { advanceBy, flushMicrotasks, waitFor, getNow: () => nowMs, restore };
}

async function main() {
  console.log('\n====================================================================');
  console.log('  QMS UNIVERSAL — C-3 TRANSIENT OUTAGE RESILIENCE TEST SUITE');
  console.log('====================================================================\n');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevDisableCloudSync = process.env.QMS_DISABLE_CLOUD_SYNC;
  process.env.NODE_ENV = 'test';
  delete process.env.QMS_DISABLE_CLOUD_SYNC;

  const cluster = await startIsolatedTestCluster({ tmpPrefix: 'qms-c3-outbox-outage-' });
  fs.writeFileSync(path.join(cluster.runtimeDir, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');

  const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
  const {
    HeadOfficeSyncPublisher,
    MAX_BACKOFF_MS,
    PROLONGED_RETRY_WARNING_THRESHOLD
  } = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
  branchVault.resetCache();

  const pool = new Pool(cluster.superCfg);

  const testCreds = {
    installationId: 'aaaaaaaa-1111-4111-8111-111111111111',
    branchId: 'bbbbbbbb-2222-4222-8222-222222222222',
    apiKey: 'inst_live_' + 'c'.repeat(32),
    endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
  };

  try {
    const { rows: [hospital] } = await pool.query(
      `INSERT INTO hospitals (name, code) VALUES ('C3 Test Hospital', 'C3_TEST') RETURNING id`
    );
    const { rows: [dept] } = await pool.query(
      `INSERT INTO departments (hospital_id, name, code, prefix)
       VALUES ($1, 'Cardiology', 'CARD', 'C') RETURNING id`,
      [hospital.id]
    );

    // ------------------------------------------------------------------------
    // TEST 1: >10 consecutive HTTP 503 failures, capped exponential backoff
    //         with jitter, prolonged retry visibility, and full recovery
    // ------------------------------------------------------------------------
    await runTest('T1: 15 consecutive HTTP 503 failures never permanently block valid events, enforce capped exponential backoff with jitter, expose prolonged-retry visibility, and recover cleanly', async () => {
      await resetOutbox(pool);
      const aggA = crypto.randomUUID();
      const aggB = crypto.randomUUID();
      const a1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'O503A', operation: 'INSERT', status: 'waiting' });
      const a2 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'O503A', operation: 'UPDATE', status: 'called' });
      const b1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggB, ticketNumber: 'O503B', operation: 'INSERT', status: 'waiting' });

      const pub = new HeadOfficeSyncPublisher({ pool });
      const prolongedNotifications = [];
      pub.on('prolongedRetry', (ev) => prolongedNotifications.push(ev));

      pub._postBatchToEndpoint = async () => ({
        statusCode: 503,
        body: { error: 'Cloud portal temporarily unavailable (maintenance)' }
      });

      const recordedDelays = [];
      for (let attempt = 1; attempt <= 15; attempt++) {
        if (attempt > 1) {
          await expireRetryWindows(pool, pub);
        }
        const res = await pub.syncOnce(25, testCreds);
        assert.strictEqual(res.status, 'error');
        assert.strictEqual(res.classification, 'transient_http_error');
        assert.strictEqual(res.retryable, true);
        assert.strictEqual(res.httpStatus, 503);
        assert.ok(res.backoffDelayMs > 0 && res.backoffDelayMs <= MAX_BACKOFF_MS, `Attempt #${attempt} delay ${res.backoffDelayMs} must be within (0, ${MAX_BACKOFF_MS}]`);
        assert.strictEqual(res.prolongedRetryWarning, attempt >= PROLONGED_RETRY_WARNING_THRESHOLD);
        recordedDelays.push(res.backoffDelayMs);
      }

      // Exponential growth on early attempts and cap at MAX_BACKOFF_MS on later attempts
      assert.ok(recordedDelays[0] >= 2000 && recordedDelays[0] <= 2500, `Attempt #1 expected [2000,2500], got ${recordedDelays[0]}`);
      assert.ok(recordedDelays[1] >= 4000 && recordedDelays[1] <= 5000, `Attempt #2 expected [4000,5000], got ${recordedDelays[1]}`);
      assert.ok(recordedDelays[2] >= 8000 && recordedDelays[2] <= 10000, `Attempt #3 expected [8000,10000], got ${recordedDelays[2]}`);
      assert.ok(recordedDelays[7] >= 256000 && recordedDelays[7] <= MAX_BACKOFF_MS, `Attempt #8 expected [256000,${MAX_BACKOFF_MS}], got ${recordedDelays[7]}`);
      assert.ok(recordedDelays[14] >= 256000 && recordedDelays[14] <= MAX_BACKOFF_MS, `Attempt #15 expected [256000,${MAX_BACKOFF_MS}], got ${recordedDelays[14]}`);

      // Verify zero blocking, zero event loss, and follower A2 untouched
      const statesMid = await getDeliveryRows(pool);
      assert.strictEqual(statesMid.filter((s) => s.status === 'blocked').length, 0, 'Zero events may be permanently blocked by 503s');
      assert.strictEqual(statesMid.find((s) => s.operationId === a1.operationId).status, 'pending');
      assert.strictEqual(statesMid.find((s) => s.operationId === a1.operationId).attempts, 15);
      assert.ok(statesMid.find((s) => s.operationId === a1.operationId).nextRetryAt !== null);
      assert.strictEqual(statesMid.find((s) => s.operationId === a2.operationId).status, null, 'Same-aggregate follower A2 must stay untouched');
      assert.strictEqual(statesMid.find((s) => s.operationId === b1.operationId).status, 'pending');
      assert.strictEqual(statesMid.find((s) => s.operationId === b1.operationId).attempts, 15);

      // Operational visibility checks
      assert.strictEqual(prolongedNotifications.length, 6, 'prolongedRetry should emit for attempts 10..15');
      assert.strictEqual(pub.getStatus().prolongedRetryWarning, true);
      assert.ok(pub.getStatus().prolongedRetrySince !== null);

      const diagMid = await pub.getDiagnostics();
      assert.strictEqual(diagMid.prolongedRetryWarning, true);
      assert.strictEqual(diagMid.outboxStats.blockedCount, 0);
      assert.strictEqual(diagMid.outboxStats.pendingCount, 3);
      assert.strictEqual(diagMid.outboxStats.retryingCount, 2);
      assert.strictEqual(diagMid.outboxStats.prolongedRetryCount, 2);
      assert.strictEqual(diagMid.outboxStats.maxPendingAttempts, 15);
      assert.ok(diagMid.outboxStats.earliestNextRetryAt !== null);

      const prolongedList = await pub.getProlongedRetryEvents();
      assert.strictEqual(prolongedList.total, 2);
      assert.strictEqual(prolongedList.items.length, 2);
      assert.ok(!JSON.stringify(prolongedList).includes('O503A'), 'Prolonged retry inspection must not leak raw payload fields');

      // Cloud recovers -> all 3 events deliver in strict FIFO order
      await expireRetryWindows(pool, pub);
      const deliveredOrder = [];
      pub._postBatchToEndpoint = async (_creds, batch) => {
        deliveredOrder.push(...batch.map((e) => e.event_id));
        return {
          statusCode: 200,
          body: {
            success: true,
            accepted_count: batch.length,
            duplicate_count: 0,
            accepted_ids: batch.map((e) => e.event_id),
            rejected_ids: []
          }
        };
      };

      const recovered = await pub.syncOnce(25, testCreds);
      assert.strictEqual(recovered.status, 'success');
      assert.strictEqual(recovered.delivered, 3);
      assert.deepStrictEqual(deliveredOrder, [a1.operationId, a2.operationId, b1.operationId]);
      assert.strictEqual(pub.getStatus().prolongedRetryWarning, false);
      assert.strictEqual(pub.getStatus().prolongedRetrySince, null);

      const diagAfter = await pub.getDiagnostics();
      assert.strictEqual(diagAfter.prolongedRetryWarning, false);
      assert.strictEqual(diagAfter.outboxStats.pendingCount, 0);
      assert.strictEqual(diagAfter.outboxStats.blockedCount, 0);
      assert.strictEqual(diagAfter.outboxStats.prolongedRetryCount, 0);
      assert.strictEqual(diagAfter.outboxStats.deliveredCount, 3);
      assert.strictEqual(diagAfter.outboxStats.totalDeliveredEvents, 3);
    });

    // ------------------------------------------------------------------------
    // TEST 2: Repeated HTTP 429 with Retry-After (delay-seconds & HTTP-date)
    // ------------------------------------------------------------------------
    await runTest('T2: Repeated HTTP 429 respects Retry-After in delay-seconds and HTTP-date formats across >10 attempts with zero permanent blocking', async () => {
      await resetOutbox(pool);
      const ev = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'RL429' });
      const pub = new HeadOfficeSyncPublisher({ pool });

      // Direct parser checks for valid delay-seconds, HTTP-dates (>5 min), and malformed headers
      assert.strictEqual(pub._parseRetryAfterMs({ 'RETRY-AFTER': ' 45 ' }), 45000);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': ['18'] }), 18000);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '60' }), 60000);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '600' }), 600000);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '999999' }), 999999000);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '0' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '-10' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '+60' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '60s' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': 'not-a-date' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': 'abc 2099' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': 'Mon, 31 Feb 2027 12:00:00 GMT' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': '99999999999999999999999' }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': {} }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': Symbol('bad') }), 0);
      assert.strictEqual(pub._parseRetryAfterMs({ 'retry-after': 'Mon, 01 Jan 2020 00:00:00 GMT' }), 0);
      const futureDateDelay = pub._parseRetryAfterMs({
        'Retry-After': new Date(Date.now() + 35000).toUTCString()
      });
      assert.ok(futureDateDelay >= 33000 && futureDateDelay <= 36000, `Expected HTTP-date delay ~35s, got ${futureDateDelay}`);
      const extendedDateDelay = pub._parseRetryAfterMs({
        'Retry-After': new Date(Date.now() + 600000).toUTCString()
      });
      assert.ok(extendedDateDelay >= 598000 && extendedDateDelay <= 601000, `Expected HTTP-date delay ~600s (>5 min), got ${extendedDateDelay}`);

      // Execute 12 consecutive HTTP 429 responses alternating delay-seconds and HTTP-date
      for (let attempt = 1; attempt <= 12; attempt++) {
        if (attempt > 1) {
          await expireRetryWindows(pool, pub);
        }
        const useHttpDate = attempt % 2 === 0;
        const requestedSeconds = useHttpDate ? 35 : 25;
        const headers = useHttpDate
          ? { 'Retry-After': new Date(Date.now() + requestedSeconds * 1000).toUTCString() }
          : { 'retry-after': String(requestedSeconds) };

        pub._postBatchToEndpoint = async () => ({
          statusCode: 429,
          headers,
          body: { error: 'Too many requests' }
        });

        const res = await pub.syncOnce(25, testCreds);
        assert.strictEqual(res.status, 'error');
        assert.strictEqual(res.classification, 'transient_http_error');
        assert.strictEqual(res.retryable, true);
        assert.strictEqual(res.httpStatus, 429);
        const minExpectedMs = (requestedSeconds - 2) * 1000;
        assert.ok(res.backoffDelayMs >= minExpectedMs, `Attempt #${attempt} must respect Retry-After >= ${minExpectedMs}ms, got ${res.backoffDelayMs}`);
        assert.ok(res.backoffDelayMs <= MAX_BACKOFF_MS, `Attempt #${attempt} with Retry-After <= 5min must stay <= ${MAX_BACKOFF_MS}`);
      }

      const [rowMid] = await getDeliveryRows(pool);
      assert.strictEqual(rowMid.status, 'pending', '12 consecutive 429s must never permanently block');
      assert.strictEqual(rowMid.attempts, 12);
      assert.ok(rowMid.nextRetryAt !== null && new Date(rowMid.nextRetryAt).getTime() > Date.now() + 20000);

      // Recovery on 200 OK
      await expireRetryWindows(pool, pub);
      pub._postBatchToEndpoint = async (_creds, batch) => ({
        statusCode: 200,
        body: { success: true, accepted_count: batch.length, duplicate_count: 0, accepted_ids: batch.map((e) => e.event_id), rejected_ids: [] }
      });
      const ok = await pub.syncOnce(25, testCreds);
      assert.strictEqual(ok.status, 'success');
      assert.strictEqual(ok.delivered, 1);

      const [rowAfter] = await getDeliveryRows(pool);
      assert.strictEqual(rowAfter.status, 'delivered');
      assert.strictEqual(rowAfter.operationId, ev.operationId);
    });

    // ------------------------------------------------------------------------
    // TEST 3: HTTP 408 Request Timeout & network/socket timeouts (>10 failures)
    // ------------------------------------------------------------------------
    await runTest('T3: HTTP 408, request timeouts (QMS_REQUEST_TIMEOUT/ETIMEDOUT), and network errors remain transient across >10 failures and recover cleanly', async () => {
      await resetOutbox(pool);
      const ev = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'TO408' });
      const pub = new HeadOfficeSyncPublisher({ pool });

      for (let attempt = 1; attempt <= 12; attempt++) {
        if (attempt > 1) {
          await expireRetryWindows(pool, pub);
        }

        if (attempt <= 4) {
          pub._postBatchToEndpoint = async () => ({
            statusCode: 408,
            body: { error: 'Request Timeout at edge gateway' }
          });
          const res = await pub.syncOnce(25, testCreds);
          assert.strictEqual(res.status, 'error');
          assert.strictEqual(res.classification, 'transient_http_error');
          assert.strictEqual(res.httpStatus, 408);
          assert.strictEqual(res.retryable, true);
        } else if (attempt <= 8) {
          pub._postBatchToEndpoint = async () => {
            const err = new Error('Connection timed out to Head Office ingestion gateway');
            err.code = attempt % 2 === 0 ? 'ETIMEDOUT' : 'QMS_REQUEST_TIMEOUT';
            throw err;
          };
          const res = await pub.syncOnce(25, testCreds);
          assert.strictEqual(res.status, 'network_error');
          assert.strictEqual(res.classification, 'transient_network_error');
          assert.strictEqual(res.isTimeout, true);
          assert.strictEqual(res.retryable, true);
        } else {
          pub._postBatchToEndpoint = async () => {
            const err = new Error('connect ECONNREFUSED 203.0.113.10:443');
            err.code = 'ECONNREFUSED';
            throw err;
          };
          const res = await pub.syncOnce(25, testCreds);
          assert.strictEqual(res.status, 'network_error');
          assert.strictEqual(res.classification, 'transient_network_error');
          assert.strictEqual(res.isTimeout, false);
          assert.strictEqual(res.retryable, true);
        }
      }

      const [stateMid] = await getDeliveryRows(pool);
      assert.strictEqual(stateMid.status, 'pending', 'HTTP 408 + timeouts + network failures must stay pending beyond 10 attempts');
      assert.strictEqual(stateMid.attempts, 12, 'All 12 transient failures (HTTP 408 + timeouts + ECONNREFUSED) must be persisted');
      assert.ok(stateMid.nextRetryAt !== null && new Date(stateMid.nextRetryAt).getTime() > Date.now());
      assert.strictEqual(pub.getStatus().prolongedRetryWarning, true);

      // Recovery
      await expireRetryWindows(pool, pub);
      pub._postBatchToEndpoint = async (_creds, batch) => ({
        statusCode: 200,
        body: { success: true, accepted_count: batch.length, duplicate_count: 0, accepted_ids: batch.map((e) => e.event_id), rejected_ids: [] }
      });
      const recovered = await pub.syncOnce(25, testCreds);
      assert.strictEqual(recovered.status, 'success');
      assert.strictEqual(recovered.delivered, 1);

      const [stateAfter] = await getDeliveryRows(pool);
      assert.strictEqual(stateAfter.status, 'delivered');
      assert.strictEqual(stateAfter.operationId, ev.operationId);
    });

    // ------------------------------------------------------------------------
    // TEST 4: Application restart during prolonged outage
    // ------------------------------------------------------------------------
    await runTest('T4: Application restart during prolonged outage preserves retry schedule, continues capped exponential backoff, and recovers in FIFO order', async () => {
      await resetOutbox(pool);
      const aggA = crypto.randomUUID();
      const a1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'RST1', operation: 'INSERT', status: 'waiting' });
      const a2 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'RST1', operation: 'UPDATE', status: 'called' });

      // Phase 1: Original publisher process hits 12 transient failures (503 + 429 Retry-After + timeout)
      const pubBeforeRestart = new HeadOfficeSyncPublisher({ pool });
      for (let attempt = 1; attempt <= 12; attempt++) {
        if (attempt > 1) {
          await expireRetryWindows(pool, pubBeforeRestart);
        }
        if (attempt === 11) {
          pubBeforeRestart._postBatchToEndpoint = async () => ({
            statusCode: 429,
            headers: { 'retry-after': '60' },
            body: { error: 'Rate limit exceeded' }
          });
        } else if (attempt === 12) {
          pubBeforeRestart._postBatchToEndpoint = async () => {
            const err = new Error('Connection timed out');
            err.code = 'QMS_REQUEST_TIMEOUT';
            throw err;
          };
        } else {
          pubBeforeRestart._postBatchToEndpoint = async () => ({
            statusCode: 503,
            body: { error: 'Cloud unavailable' }
          });
        }
        await pubBeforeRestart.syncOnce(25, testCreds);
      }
      await pubBeforeRestart.shutdown({ drainTimeoutMs: 500 });

      // Phase 2: Fresh publisher instance simulating full application restart
      const pubAfterRestart = new HeadOfficeSyncPublisher({ pool });
      let prematureCalls = 0;
      pubAfterRestart._postBatchToEndpoint = async () => {
        prematureCalls++;
        return { statusCode: 503, body: { error: 'Still down' } };
      };

      // Diagnostics immediately after restart must still surface prolonged retry visibility
      const diagOnBoot = await pubAfterRestart.getDiagnostics();
      assert.strictEqual(diagOnBoot.prolongedRetryWarning, true);
      assert.strictEqual(diagOnBoot.outboxStats.blockedCount, 0);
      assert.strictEqual(diagOnBoot.outboxStats.prolongedRetryCount, 1);
      assert.strictEqual(diagOnBoot.outboxStats.maxPendingAttempts, 12);
      assert.ok(diagOnBoot.outboxStats.earliestNextRetryAt !== null);

      // Persisted retry window must block premature outbound HTTP calls right after restart
      const earlyRes = await pubAfterRestart.syncOnce(25, testCreds);
      assert.strictEqual(earlyRes.status, 'backoff_active');
      assert.strictEqual(earlyRes.pendingBackedOffCount, 1);
      assert.ok(earlyRes.retryAfterMs > 0);
      assert.strictEqual(prematureCalls, 0, 'Restarted publisher must honor persisted next_retry_at without premature HTTP calls');

      const scheduledDelayMs = await pubAfterRestart._getEarliestRetryDelayMs();
      assert.ok(scheduledDelayMs > 5000 && scheduledDelayMs <= MAX_BACKOFF_MS, `Expected persisted delay > 5000ms, got ${scheduledDelayMs}`);

      // Phase 3: Retry window expires while outage continues -> backoff MUST continue from attempt #13 (capped >= 256s), NOT reset to 2s!
      await expireRetryWindows(pool, pubAfterRestart);
      const stillDownRes = await pubAfterRestart.syncOnce(25, testCreds);
      assert.strictEqual(stillDownRes.status, 'error');
      assert.strictEqual(stillDownRes.httpStatus, 503);
      assert.strictEqual(pubAfterRestart._consecutiveErrors, 13, 'Restarted publisher must continue attempt progression from persisted attempts');
      assert.ok(stillDownRes.backoffDelayMs >= 256000 && stillDownRes.backoffDelayMs <= MAX_BACKOFF_MS, `Expected capped backoff [256000,${MAX_BACKOFF_MS}], got ${stillDownRes.backoffDelayMs}`);
      assert.strictEqual(stillDownRes.prolongedRetryWarning, true);

      const statesStillDown = await getDeliveryRows(pool);
      assert.strictEqual(statesStillDown.find((s) => s.operationId === a1.operationId).status, 'pending');
      assert.strictEqual(statesStillDown.find((s) => s.operationId === a1.operationId).attempts, 13);
      assert.strictEqual(statesStillDown.find((s) => s.operationId === a2.operationId).status, null);

      // Phase 4: Cloud recovers -> restarted publisher delivers [a1, a2] in FIFO order
      await expireRetryWindows(pool, pubAfterRestart);
      const deliveredIds = [];
      pubAfterRestart._postBatchToEndpoint = async (_creds, batch) => {
        deliveredIds.push(...batch.map((e) => e.event_id));
        return {
          statusCode: 200,
          body: { success: true, accepted_count: batch.length, duplicate_count: 0, accepted_ids: batch.map((e) => e.event_id), rejected_ids: [] }
        };
      };

      const recovered = await pubAfterRestart.syncOnce(25, testCreds);
      assert.strictEqual(recovered.status, 'success');
      assert.strictEqual(recovered.delivered, 2);
      assert.deepStrictEqual(deliveredIds, [a1.operationId, a2.operationId]);

      const diagFinal = await pubAfterRestart.getDiagnostics();
      assert.strictEqual(diagFinal.prolongedRetryWarning, false);
      assert.strictEqual(diagFinal.outboxStats.blockedCount, 0);
      assert.strictEqual(diagFinal.outboxStats.pendingCount, 0);
      assert.strictEqual(diagFinal.outboxStats.deliveredCount, 2);
    });

    // ------------------------------------------------------------------------
    // TEST 5: Unrelated aggregates continue delivery while one aggregate
    //         endures >10 transient retries (preserving per-aggregate FIFO)
    // ------------------------------------------------------------------------
    await runTest('T5: Per-aggregate FIFO ordering holds back followers during >10 transient retries while unrelated aggregates continue syncing (including across restart)', async () => {
      await resetOutbox(pool);
      const aggA = crypto.randomUUID();
      const a1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'FA1', operation: 'INSERT', status: 'waiting' });
      const a2 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'FA1', operation: 'UPDATE', status: 'called' });
      const a3 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'FA1', operation: 'UPDATE', status: 'completed' });

      const pub = new HeadOfficeSyncPublisher({ pool });
      const unrelatedDelivered = [];
      let allowAggA = false;
      const deliveredOrderA = [];
      const batchesObserved = [];

      pub._postBatchToEndpoint = async (_creds, batch) => {
        batchesObserved.push(batch.map((e) => e.event_id));
        const acceptedIds = [];
        const rejectedIds = [];
        const failedAggs = new Set();
        for (const ev of batch) {
          const tId = ev.payload && ev.payload.ticket_id;
          if (tId === aggA && !allowAggA) {
            if (!failedAggs.has(aggA)) {
              failedAggs.add(aggA);
              rejectedIds.push({
                event_id: ev.event_id,
                code: 'TEMPORARY_LOCK_CONFLICT',
                reason: 'Upstream lock contention (retryable)',
                permanent: false
              });
            }
          } else {
            acceptedIds.push(ev.event_id);
            if (tId === aggA) {
              deliveredOrderA.push(ev.event_id);
            } else {
              unrelatedDelivered.push(ev.event_id);
            }
          }
        }
        return {
          statusCode: 200,
          body: {
            success: true,
            accepted_count: acceptedIds.length,
            duplicate_count: 0,
            accepted_ids: acceptedIds,
            rejected_ids: rejectedIds
          }
        };
      };

      // 12 consecutive transient failures on A1; after EACH failure (while A1 is backed off),
      // an unrelated ticket arrives and MUST deliver immediately while A2 & A3 stay FIFO-fenced.
      const unrelatedInserted = [];
      for (let cycle = 1; cycle <= 12; cycle++) {
        if (cycle > 1) {
          await expireRetryWindows(pool, pub);
        }

        const aFailRes = await pub.syncOnce(25, testCreds);
        assert.strictEqual(aFailRes.status, 'partial_failure');
        assert.strictEqual(aFailRes.delivered, 0);
        assert.strictEqual(aFailRes.heldBack, 2, 'Followers A2 and A3 must be held back in-batch without penalty');

        // While A1 is in backoff, insert an unrelated aggregate and deliver it immediately
        const u = await insertTicketOutbox(pool, dept.id, { ticketNumber: `UNR${cycle}` });
        unrelatedInserted.push(u.operationId);

        const batchIdxBefore = batchesObserved.length;
        const uRes = await pub.syncOnce(25, testCreds);
        assert.strictEqual(uRes.status, 'success');
        assert.strictEqual(uRes.delivered, 1, `Cycle #${cycle} must deliver unrelated aggregate while A1 is backed off`);
        assert.deepStrictEqual(
          batchesObserved[batchIdxBefore],
          [u.operationId],
          'Backed-off A1 and its FIFO followers A2/A3 must NOT be dispatched while A1 is in backoff'
        );
      }

      assert.deepStrictEqual(unrelatedDelivered, unrelatedInserted, 'Every unrelated aggregate must deliver without waiting on A1');

      // While A1 is backed off after 12 attempts, simulate restart and insert another unrelated event -> must STILL deliver immediately!
      const pubRestarted = new HeadOfficeSyncPublisher({ pool });
      pubRestarted._postBatchToEndpoint = pub._postBatchToEndpoint;
      const uAfterRestart = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'UNR_RST' });
      const batchIdxRestart = batchesObserved.length;
      const resRestartedUnrelated = await pubRestarted.syncOnce(25, testCreds);
      assert.strictEqual(resRestartedUnrelated.status, 'success');
      assert.strictEqual(resRestartedUnrelated.delivered, 1);
      assert.deepStrictEqual(batchesObserved[batchIdxRestart], [uAfterRestart.operationId]);

      const statesBeforeRecovery = await getDeliveryRows(pool);
      assert.strictEqual(statesBeforeRecovery.find((s) => s.operationId === a1.operationId).status, 'pending');
      assert.strictEqual(statesBeforeRecovery.find((s) => s.operationId === a1.operationId).attempts, 12);
      assert.strictEqual(statesBeforeRecovery.find((s) => s.operationId === a2.operationId).status, null);
      assert.strictEqual(statesBeforeRecovery.find((s) => s.operationId === a3.operationId).status, null);
      assert.strictEqual(statesBeforeRecovery.find((s) => s.operationId === uAfterRestart.operationId).status, 'delivered');

      // Now aggregate A recovers -> A1, A2, A3 deliver in exact FIFO order
      allowAggA = true;
      await expireRetryWindows(pool, pubRestarted);
      const recoveryRes = await pubRestarted.syncOnce(25, testCreds);
      assert.strictEqual(recoveryRes.status, 'success');
      assert.strictEqual(recoveryRes.delivered, 3);
      assert.deepStrictEqual(deliveredOrderA, [a1.operationId, a2.operationId, a3.operationId]);

      const diagFinal = await pubRestarted.getDiagnostics();
      assert.strictEqual(diagFinal.outboxStats.blockedCount, 0);
      assert.strictEqual(diagFinal.outboxStats.pendingCount, 0);
      assert.strictEqual(diagFinal.outboxStats.deliveredCount, 16);
    });

    // ------------------------------------------------------------------------
    // TEST 6: Permanent quarantine stays limited to confirmed semantic rejections
    // ------------------------------------------------------------------------
    await runTest('T6: Confirmed individual semantic rejection quarantines only the bad event while transiently-retried valid events remain recoverable', async () => {
      await resetOutbox(pool);
      const validTransient = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'VT01' });
      const badSemantic = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'BS01' });
      const validSibling = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'VS01' });

      const pub = new HeadOfficeSyncPublisher({ pool });

      // 11 transient 503 outages affect the batch without blocking any row
      pub._postBatchToEndpoint = async () => ({
        statusCode: 503,
        body: { error: 'Temporary outage' }
      });
      for (let i = 1; i <= 11; i++) {
        if (i > 1) await expireRetryWindows(pool, pub);
        await pub.syncOnce(25, testCreds);
      }

      const statesAfter503 = await getDeliveryRows(pool);
      assert.strictEqual(statesAfter503.filter((s) => s.status === 'blocked').length, 0);

      // Cloud recovers and returns structured 200 accepting valid events while permanently rejecting ONLY badSemantic
      await expireRetryWindows(pool, pub);
      pub._postBatchToEndpoint = async (_creds, batch) => {
        const acceptedIds = batch.filter((e) => e.event_id !== badSemantic.operationId).map((e) => e.event_id);
        return {
          statusCode: 200,
          body: {
            success: true,
            accepted_count: acceptedIds.length,
            duplicate_count: 0,
            accepted_ids: acceptedIds,
            rejected_ids: [
              {
                event_id: badSemantic.operationId,
                code: 'PROHIBITED_PII_OR_SECRET',
                reason: 'Confirmed semantic rejection',
                permanent: true
              }
            ]
          }
        };
      };

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.delivered, 2);
      assert.strictEqual(res.quarantined, 1);

      const finalStates = await getDeliveryRows(pool);
      assert.strictEqual(finalStates.find((s) => s.operationId === validTransient.operationId).status, 'delivered');
      assert.strictEqual(finalStates.find((s) => s.operationId === validSibling.operationId).status, 'delivered');
      assert.strictEqual(finalStates.find((s) => s.operationId === badSemantic.operationId).status, 'blocked');
      assert.strictEqual(finalStates.find((s) => s.operationId === badSemantic.operationId).nextRetryAt, null);
    });

    // ------------------------------------------------------------------------
    // TEST 7: Final Retry-After Correction (60s, 600s, HTTP-date >5min,
    //         restart persistence, unrelated aggregates, zero early retries,
    //         and malformed-header safety)
    // ------------------------------------------------------------------------
    await runTest('T7A: HTTP 429 respects Retry-After 60s, 600s, and HTTP-date >5 minutes without 5-minute truncation, while malformed headers fall back safely', async () => {
      await resetOutbox(pool);
      const ev = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'RA600' });
      const pub = new HeadOfficeSyncPublisher({ pool });

      // 1. HTTP 429 with Retry-After: 60
      pub._postBatchToEndpoint = async () => ({
        statusCode: 429,
        headers: { 'Retry-After': '60' },
        body: { error: 'Rate limit exceeded (60s)' }
      });
      const before60 = Date.now();
      const res60 = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res60.status, 'error');
      assert.strictEqual(res60.httpStatus, 429);
      assert.strictEqual(res60.retryAfterMs, 60000);
      assert.strictEqual(res60.backoffDelayMs, 60000, 'Retry-After: 60 must schedule >= 60s');
      assert.ok(Date.parse(res60.nextRetryAttemptAt) >= before60 + 60000);

      let [row] = await getDeliveryRows(pool);
      assert.strictEqual(row.status, 'pending');
      assert.ok(new Date(row.nextRetryAt).getTime() >= before60 + 58000, 'Persisted next_retry_at must reflect 60s Retry-After');
      const delay60 = await pub._getEarliestRetryDelayMs();
      assert.ok(delay60 >= 58000 && delay60 <= 61000, `Expected earliest retry delay ~60s, got ${delay60}`);

      // 2. HTTP 429 with Retry-After: 600 (10 minutes — must NOT be truncated to 5 minutes)
      await expireRetryWindows(pool, pub);
      pub._postBatchToEndpoint = async () => ({
        statusCode: 429,
        headers: { 'Retry-After': '600' },
        body: { error: 'Rate limit exceeded (600s)' }
      });
      const before600 = Date.now();
      const res600 = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res600.status, 'error');
      assert.strictEqual(res600.httpStatus, 429);
      assert.strictEqual(res600.retryAfterMs, 600000);
      assert.strictEqual(res600.backoffDelayMs, 600000, 'Retry-After: 600 must NOT be truncated to 5-minute local cap');
      assert.ok(res600.backoffDelayMs > MAX_BACKOFF_MS);
      assert.ok(Date.parse(res600.nextRetryAttemptAt) >= before600 + 600000);

      [row] = await getDeliveryRows(pool);
      assert.strictEqual(row.status, 'pending');
      assert.ok(new Date(row.nextRetryAt).getTime() >= before600 + 595000, 'Persisted next_retry_at must preserve full 600s delay');
      const delay600 = await pub._getEarliestRetryDelayMs();
      assert.ok(delay600 >= 595000 && delay600 <= 601000, `Expected earliest retry delay ~600s (>5 min), got ${delay600}`);

      // 3. HTTP 429 with HTTP-date requesting a delay longer than 5 minutes (12 minutes = 720s)
      await expireRetryWindows(pool, pub);
      const targetHttpDateMs = Math.ceil((Date.now() + 720000) / 1000) * 1000;
      const targetHttpDateHeader = new Date(targetHttpDateMs).toUTCString();
      pub._postBatchToEndpoint = async () => ({
        statusCode: 429,
        headers: { 'Retry-After': targetHttpDateHeader },
        body: { error: 'Rate limit exceeded (HTTP-date > 5 min)' }
      });
      const resDate = await pub.syncOnce(25, testCreds);
      assert.strictEqual(resDate.status, 'error');
      assert.strictEqual(resDate.httpStatus, 429);
      assert.ok(resDate.retryAfterMs > MAX_BACKOFF_MS, `Expected HTTP-date Retry-After > ${MAX_BACKOFF_MS}ms, got ${resDate.retryAfterMs}`);
      assert.ok(resDate.backoffDelayMs >= resDate.retryAfterMs);
      assert.ok(Date.parse(resDate.nextRetryAttemptAt) >= targetHttpDateMs, 'Scheduled nextRetryAttemptAt must never be earlier than HTTP-date');

      [row] = await getDeliveryRows(pool);
      assert.strictEqual(row.status, 'pending');
      assert.ok(new Date(row.nextRetryAt).getTime() >= targetHttpDateMs - 2000, 'Persisted next_retry_at must preserve HTTP-date > 5 min');
      const delayDate = await pub._getEarliestRetryDelayMs();
      assert.ok(delayDate > MAX_BACKOFF_MS && delayDate >= 715000, `Expected earliest retry delay ~720s, got ${delayDate}`);

      // 4. Malformed Retry-After headers must never break retry scheduling and must fall back to capped local backoff
      for (const badHeader of ['not-a-date', 'abc 2099', '-300', '99999999999999999999999', 'Mon, 31 Feb 2027 12:00:00 GMT']) {
        await expireRetryWindows(pool, pub);
        pub._postBatchToEndpoint = async () => ({
          statusCode: 429,
          headers: { 'Retry-After': badHeader },
          body: { error: 'Rate limit with malformed header' }
        });
        const badRes = await pub.syncOnce(25, testCreds);
        assert.strictEqual(badRes.status, 'error');
        assert.strictEqual(badRes.retryable, true);
        assert.strictEqual(badRes.retryAfterMs, 0, `Malformed Retry-After (${badHeader}) must parse to 0`);
        assert.ok(badRes.backoffDelayMs > 0 && badRes.backoffDelayMs <= MAX_BACKOFF_MS, `Malformed header fallback must stay within local 5-min cap, got ${badRes.backoffDelayMs}`);
      }

      // Clean recovery
      await expireRetryWindows(pool, pub);
      pub._postBatchToEndpoint = async (_creds, batch) => ({
        statusCode: 200,
        body: { success: true, accepted_count: batch.length, duplicate_count: 0, accepted_ids: batch.map((e) => e.event_id), rejected_ids: [] }
      });
      const ok = await pub.syncOnce(25, testCreds);
      assert.strictEqual(ok.status, 'success');
      assert.strictEqual(ok.delivered, 1);
      const [after] = await getDeliveryRows(pool);
      assert.strictEqual(after.operationId, ev.operationId);
      assert.strictEqual(after.status, 'delivered');
    });

    await runTest('T7B: Restart during extended 600s Retry-After preserves persisted delay, blocks premature retry of affected aggregate, and allows unrelated aggregates to sync', async () => {
      await resetOutbox(pool);
      const aggA = crypto.randomUUID();
      const a1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'EXT_A', operation: 'INSERT', status: 'waiting' });
      const a2 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'EXT_A', operation: 'UPDATE', status: 'called' });

      // Phase 1: Original publisher hits HTTP 429 with Retry-After: 600 (10 minutes)
      const pubBefore = new HeadOfficeSyncPublisher({ pool });
      pubBefore._postBatchToEndpoint = async () => ({
        statusCode: 429,
        headers: { 'Retry-After': '600' },
        body: { error: 'Rate limit exceeded for 10 minutes' }
      });

      const beforeMs = Date.now();
      const r429 = await pubBefore.syncOnce(25, testCreds);
      assert.strictEqual(r429.status, 'error');
      assert.strictEqual(r429.httpStatus, 429);
      assert.strictEqual(r429.backoffDelayMs, 600000);
      await pubBefore.shutdown({ drainTimeoutMs: 500 });

      // Phase 2: Fresh publisher instance simulating restart during extended Retry-After period
      const pubAfter = new HeadOfficeSyncPublisher({ pool });
      const batchesObserved = [];
      pubAfter._postBatchToEndpoint = async (_creds, batch) => {
        batchesObserved.push(batch.map((e) => e.event_id));
        return {
          statusCode: 200,
          body: {
            success: true,
            accepted_count: batch.length,
            duplicate_count: 0,
            accepted_ids: batch.map((e) => e.event_id),
            rejected_ids: []
          }
        };
      };

      // Immediately after restart: no HTTP call, full extended delay preserved (>5 min)
      const earlyRes = await pubAfter.syncOnce(25, testCreds);
      assert.strictEqual(earlyRes.status, 'backoff_active');
      assert.strictEqual(earlyRes.pendingBackedOffCount, 1);
      assert.ok(earlyRes.retryAfterMs > MAX_BACKOFF_MS && earlyRes.retryAfterMs >= 590000, `Restart must preserve ~600s Retry-After, got ${earlyRes.retryAfterMs}`);
      assert.strictEqual(batchesObserved.length, 0, 'Restarted publisher must NOT send HTTP request before persisted Retry-After');

      const scheduledAfterRestart = await pubAfter._getEarliestRetryDelayMs();
      assert.ok(scheduledAfterRestart > MAX_BACKOFF_MS && scheduledAfterRestart >= 590000, `Expected persisted delay ~600s after restart, got ${scheduledAfterRestart}`);

      const diagAfterRestart = await pubAfter.getDiagnostics();
      assert.ok(
        diagAfterRestart.outboxStats.earliestNextRetryAt &&
        new Date(diagAfterRestart.outboxStats.earliestNextRetryAt).getTime() >= beforeMs + 590000,
        'Diagnostics must reflect extended next_retry_at across restart'
      );

      // Phase 3: While Aggregate A is still inside its 600s Retry-After window, unrelated Aggregate B arrives -> MUST sync immediately!
      const aggB = crypto.randomUUID();
      const b1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggB, ticketNumber: 'EXT_B', operation: 'INSERT', status: 'waiting' });
      const bRes = await pubAfter.syncOnce(25, testCreds);
      assert.strictEqual(bRes.status, 'success');
      assert.strictEqual(bRes.delivered, 1);
      assert.deepStrictEqual(batchesObserved, [[b1.operationId]], 'Only unrelated Aggregate B may sync while Aggregate A is inside extended Retry-After');

      // Calling syncOnce again while Aggregate A's 600s Retry-After is still active must NOT retry A1/A2
      const stillBackedOff = await pubAfter.syncOnce(25, testCreds);
      assert.strictEqual(stillBackedOff.status, 'backoff_active');
      assert.ok(stillBackedOff.retryAfterMs > MAX_BACKOFF_MS && stillBackedOff.retryAfterMs >= 590000);
      assert.strictEqual(batchesObserved.length, 1, 'Aggregate A must remain deferred until its server-requested Retry-After expires');

      const midStates = await getDeliveryRows(pool);
      assert.strictEqual(midStates.find((s) => s.operationId === b1.operationId).status, 'delivered');
      assert.strictEqual(midStates.find((s) => s.operationId === a1.operationId).status, 'pending');
      assert.ok(new Date(midStates.find((s) => s.operationId === a1.operationId).nextRetryAt).getTime() >= beforeMs + 590000);
      assert.strictEqual(midStates.find((s) => s.operationId === a2.operationId).status, null, 'Same-aggregate follower A2 must stay FIFO-fenced');

      // Phase 4: Once Aggregate A's Retry-After window expires, [a1, a2] deliver in exact FIFO order
      await expireRetryWindows(pool, pubAfter);
      const recoverA = await pubAfter.syncOnce(25, testCreds);
      assert.strictEqual(recoverA.status, 'success');
      assert.strictEqual(recoverA.delivered, 2);
      assert.deepStrictEqual(batchesObserved[1], [a1.operationId, a2.operationId]);
    });

    await runTest('T7C: Fake clock proves publisher timers never retry before server-requested Retry-After (600s delay-seconds and HTTP-date >5 min)', async () => {
      await resetOutbox(pool);
      await insertTicketOutbox(pool, dept.id, { ticketNumber: 'CLK429' });

      const clock = installFakeClock(1_750_000_000_000);
      const origHasCreds = branchVault.hasCredentials;
      const origGetCreds = branchVault.getCredentials;
      branchVault.hasCredentials = () => true;
      branchVault.getCredentials = () => testCreds;

      const pub = new HeadOfficeSyncPublisher({ pool });
      pub.reconcileHistoricalDepartments = async () => ({ status: 'ok', requeued: 0, enqueued: 0 });
      try {
        let postAttempts = 0;
        let secondHttpDateTargetMs = null;

        pub._postBatchToEndpoint = async (_creds, batch) => {
          if (batch.length === 0) {
            return { statusCode: 200, body: { success: true } };
          }
          postAttempts++;
          if (postAttempts === 1) {
            return {
              statusCode: 429,
              headers: { 'Retry-After': '600' },
              body: { error: 'Rate limit 600s' }
            };
          }
          if (postAttempts === 2) {
            secondHttpDateTargetMs = clock.getNow() + 660000; // 11 minutes in future
            return {
              statusCode: 429,
              headers: { 'Retry-After': new Date(secondHttpDateTargetMs).toUTCString() },
              body: { error: 'Rate limit 11 minutes HTTP-date' }
            };
          }
          return {
            statusCode: 200,
            body: {
              success: true,
              accepted_count: batch.length,
              duplicate_count: 0,
              accepted_ids: batch.map((e) => e.event_id),
              rejected_ids: []
            }
          };
        };

        pub.start(1000);
        await clock.waitFor(() => postAttempts === 1 && !pub._isSyncing && pub._nextRetryAttemptAt !== null);
        assert.strictEqual(postAttempts, 1, 'Initial sync should execute attempt #1 and receive 429 Retry-After: 600');
        assert.strictEqual(pub._backoffDelayMs, 600000);

        // Clear DB next_retry_at so timer + publisher-level Retry-After enforcement is isolated cleanly against fake clock
        await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NULL`);

        // Advance past the 5-minute local exponential backoff cap (300s) -> MUST NOT retry!
        await clock.advanceBy(300000);
        assert.strictEqual(postAttempts, 1, 'Publisher must NOT retry at 5-minute mark during Retry-After: 600');

        // Advance to 599s (1 second before server-requested 600s) -> STILL MUST NOT retry!
        await clock.advanceBy(299000);
        assert.strictEqual(postAttempts, 1, 'Publisher must NOT retry even 1s before Retry-After: 600 expires');

        // Direct syncOnce before deadline must also be blocked
        const prematureDirect = await pub.syncOnce();
        assert.strictEqual(prematureDirect.status, 'backoff_active');
        assert.strictEqual(postAttempts, 1);

        // Cross the 600s deadline -> attempt #2 fires and receives HTTP-date 660s (11 min) in the future
        await clock.advanceBy(1500);
        assert.strictEqual(postAttempts, 2, 'Publisher must retry once 600s Retry-After expires');
        assert.ok(pub._backoffDelayMs >= 659000, `Expected HTTP-date backoff ~660s, got ${pub._backoffDelayMs}`);
        assert.ok(Date.parse(pub._nextRetryAttemptAt) >= secondHttpDateTargetMs);

        await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NULL`);

        // Advance past 5 minutes (300s) -> MUST NOT retry!
        await clock.advanceBy(300000);
        assert.strictEqual(postAttempts, 2, 'Publisher must NOT retry at 5-minute mark during 11-minute HTTP-date Retry-After');

        // Advance to 1s before the HTTP-date deadline -> STILL MUST NOT retry!
        const remainingBeforeDate = secondHttpDateTargetMs - clock.getNow();
        assert.ok(remainingBeforeDate > 300000, `Expected >300s remaining before HTTP-date, got ${remainingBeforeDate}`);
        await clock.advanceBy(remainingBeforeDate - 1000);
        assert.strictEqual(postAttempts, 2, 'Publisher must NOT retry before server-requested HTTP-date');

        // Cross the HTTP-date deadline -> attempt #3 fires and delivers cleanly!
        await clock.advanceBy(2000);
        assert.strictEqual(postAttempts, 3, 'Publisher must retry and recover once server-requested HTTP-date expires');
        assert.strictEqual(pub._nextRetryAttemptAt, null);
        assert.strictEqual(pub._consecutiveErrors, 0);

        const [deliveredRow] = await getDeliveryRows(pool);
        assert.strictEqual(deliveredRow.status, 'delivered');
      } finally {
        pub.stop();
        clock.restore();
        branchVault.hasCredentials = origHasCreds;
        branchVault.getCredentials = origGetCreds;
      }
    });
  } finally {
    await pool.end().catch(() => {});
    cluster.stop();
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDisableCloudSync === undefined) delete process.env.QMS_DISABLE_CLOUD_SYNC;
    else process.env.QMS_DISABLE_CLOUD_SYNC = prevDisableCloudSync;
  }

  console.log('\n====================================================================');
  if (failed === 0) {
    console.log(`ALL ${passed} UNIVERSAL C-3 TESTS PASSED!`);
    console.log('====================================================================\n');
  } else {
    console.error(`${failed} of ${passed + failed} UNIVERSAL C-3 TESTS FAILED!`);
    console.log('====================================================================\n');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal C-3 test error:', err);
  process.exit(1);
});
