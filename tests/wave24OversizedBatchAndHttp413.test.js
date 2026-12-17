'use strict';

/**
 * ============================================================================
 * QMS Universal — Wave 2.4 Oversized Batch Handling & HTTP 413 Recovery Suite
 * ============================================================================
 *
 * Exercises `headOfficeSyncPublisher.js` against a disposable isolated local
 * PostgreSQL cluster and a real local HTTP loopback server mirroring Portal's
 * `branch-sync-ingest` contract (`MAX_PAYLOAD_BYTES = 2,097,152`, HTTP 413
 * `PAYLOAD_TOO_LARGE`, 100-event cap, and per-event validation responses):
 *
 *  1. Multi-event batch exceeding 2 MB (each individual event <= 64 KB):
 *     - Reactive HTTP 413 safe bisection over real HTTP
 *     - Configurable pre-send soft limit (< 2 MB) avoiding 413s
 *  2. Recursive multi-level splitting (~4.8 MB batch -> 2 MB limit) delivering every valid event
 *  3. Individual oversized event quarantine (> 2 MB, > 64 KB, > 500 keys):
 *     - Structured diagnostics without logging sensitive payload contents
 *     - Unrelated aggregates never blocked
 *     - Misconfigured proxy safety for tiny events (zero false mass-quarantine)
 *  4. HTTP 422 individual-event validation & existing C-2 poison-pill behavior
 *  5. Per-aggregate FIFO ordering preservation across bisection and chunking
 *  6. Preservation of event IDs, aggregate sequences, payload integrity, and retry metadata
 *  7. Mixed accepted and rejected siblings without unnecessary retransmission
 *  8. Network failures and HTTP 500 responses remaining strictly transient
 *  9. Exact UTF-8 multi-byte serialized byte length calculation (including JSON envelope)
 * 10. Recovery after application restart without duplicate acknowledgements
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const { startIsolatedTestCluster } = require(path.join(ROOT, 'tests', 'helpers', 'isolatedTestPg'));

const PORTAL_HARD_LIMIT_BYTES = 2_097_152; // Portal branch-sync-ingest/handler.ts MAX_PAYLOAD_BYTES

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
  await pool.query(
    `INSERT INTO head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING`
  );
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

async function insertDepartmentOutbox(pool, {
  departmentId = crypto.randomUUID(),
  name = 'Cardiology',
  code = 'CARD',
  operation = 'UPDATE',
  displaySettings = null
} = {}) {
  const payload = {
    id: departmentId,
    department_name: name,
    code,
    prefix: code.slice(0, 4),
    active: true,
    updated_at: new Date().toISOString()
  };
  if (displaySettings !== null) {
    payload.display_settings = displaySettings;
  }

  const { rows } = await pool.query(
    `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
     VALUES ('departments', $1, $2, $3::jsonb)
     RETURNING id, operation_id, entity_id, aggregate_sequence`,
    [departmentId, operation, JSON.stringify(payload)]
  );
  return {
    outboxId: Number(rows[0].id),
    operationId: rows[0].operation_id,
    entityId: rows[0].entity_id,
    aggregateSequence: Number(rows[0].aggregate_sequence)
  };
}

async function insertTicketOutbox(pool, deptId, {
  ticketId = crypto.randomUUID(),
  ticketNumber = 'A001',
  operation = 'INSERT',
  status = 'waiting',
  extraPayload = {}
} = {}) {
  const { rows } = await pool.query(
    `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
     VALUES ('tickets', $1, $2, $3::jsonb)
     RETURNING id, operation_id, entity_id, aggregate_sequence`,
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
        created_at: new Date().toISOString(),
        ...extraPayload
      })
    ]
  );
  return {
    outboxId: Number(rows[0].id),
    operationId: rows[0].operation_id,
    entityId: rows[0].entity_id,
    aggregateSequence: Number(rows[0].aggregate_sequence)
  };
}

async function getDeliveryRows(pool) {
  const { rows } = await pool.query(
    `SELECT o.id AS outbox_id, o.operation_id, o.entity_id, o.aggregate_sequence,
            d.status, d.attempts, d.next_retry_at, d.last_error
     FROM sync_outbox o
     LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
     ORDER BY o.id ASC`
  );
  return rows.map((r) => ({
    outboxId: Number(r.outbox_id),
    operationId: r.operation_id,
    entityId: r.entity_id,
    aggregateSequence: Number(r.aggregate_sequence),
    status: r.status,
    attempts: r.attempts === null ? null : Number(r.attempts),
    nextRetryAt: r.next_retry_at,
    lastError: r.last_error
  }));
}

/**
 * Start a real local HTTP server replicating Portal `branch-sync-ingest/handler.ts`:
 * - Enforces actual UTF-8 byte ceiling (default 2,097,152 bytes) on both Content-Length and body stream
 * - Returns Portal's exact HTTP 413 `{ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload exceeds maximum limit of 2 MB.' }`
 * - Enforces Portal's 100-event batch cap (`400 BATCH_LIMIT_EXCEEDED`)
 * - Tracks accepted IDs, duplicate replays, request sizes, and allows custom hooks per test
 */
function startMockPortalServer(options = {}) {
  const maxPayloadBytes = options.maxPayloadBytes ?? PORTAL_HARD_LIMIT_BYTES;
  const maxBatchEvents = options.maxBatchEvents ?? 100;
  const acceptedSet = new Set();
  const requests = [];
  let customHandler = options.onBatch || null;

  const server = http.createServer((req, res) => {
    const declaredLen = req.headers['content-length'] ? Number(req.headers['content-length']) : null;
    if (Number.isFinite(declaredLen) && declaredLen > maxPayloadBytes) {
      requests.push({
        status: 413,
        byteLength: declaredLen,
        eventCount: null,
        eventIds: null,
        reason: 'content_length_413'
      });
      // Drain unread body before closing to avoid Windows loopback TCP RST racing with the 413 response
      req.resume();
      req.once('end', () => {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Payload exceeds maximum limit of 2 MB.'
        }));
      });
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted413 = false;

    req.on('data', (chunk) => {
      if (aborted413) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxPayloadBytes) {
        aborted413 = true;
        requests.push({
          status: 413,
          byteLength: totalBytes,
          eventCount: null,
          eventIds: null,
          reason: 'stream_413'
        });
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Payload exceeds maximum limit of 2 MB.'
        }));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      if (aborted413) return;
      const bodyBuf = Buffer.concat(chunks);
      const rawText = bodyBuf.toString('utf8');
      let events;
      try {
        events = JSON.parse(rawText);
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: 'MALFORMED_JSON', error: 'Malformed JSON payload.' }));
        return;
      }

      if (!Array.isArray(events)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: 'INVALID_PAYLOAD_STRUCTURE', error: 'Expected array.' }));
        return;
      }

      if (events.length > maxBatchEvents) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: false,
          code: 'BATCH_LIMIT_EXCEEDED',
          error: 'Batch exceeds maximum limit of 100 events.',
          accepted_ids: [],
          rejected_ids: []
        }));
        return;
      }

      if (typeof customHandler === 'function') {
        const custom = await customHandler({ events, byteLength: bodyBuf.byteLength, acceptedSet, requests });
        if (custom) {
          requests.push({
            status: custom.status,
            byteLength: bodyBuf.byteLength,
            eventCount: events.length,
            eventIds: events.map((e) => e.event_id),
            sequences: events.map((e) => e.aggregate_sequence)
          });
          res.writeHead(custom.status, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(custom.body));
          return;
        }
      }

      let acceptedCount = 0;
      let duplicateCount = 0;
      const acceptedIds = [];
      for (const ev of events) {
        if (acceptedSet.has(ev.event_id)) {
          duplicateCount++;
        } else {
          acceptedSet.add(ev.event_id);
          acceptedCount++;
        }
        acceptedIds.push(ev.event_id);
      }

      requests.push({
        status: 200,
        byteLength: bodyBuf.byteLength,
        eventCount: events.length,
        eventIds: acceptedIds,
        sequences: events.map((e) => e.aggregate_sequence)
      });

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: true,
        accepted_count: acceptedCount,
        duplicate_count: duplicateCount,
        stale_count: 0,
        rejected_count: 0,
        accepted_ids: acceptedIds,
        stale_events: [],
        rejected_ids: [],
        server_time: new Date().toISOString()
      }));
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/functions/v1/branch-sync-ingest`,
        requests,
        acceptedSet,
        setHandler(fn) {
          customHandler = fn;
        },
        reset() {
          acceptedSet.clear();
          requests.length = 0;
          customHandler = null;
        },
        close() {
          return new Promise((r) => server.close(r));
        }
      });
    });
  });
}

async function main() {
  console.log('\n=============================================================================');
  console.log('  QMS UNIVERSAL — WAVE 2.4 OVERSIZED BATCH & HTTP 413 RECOVERY TEST SUITE');
  console.log('=============================================================================\n');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevDisableCloudSync = process.env.QMS_DISABLE_CLOUD_SYNC;
  const prevAllowHttp = process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
  process.env.NODE_ENV = 'test';
  process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
  delete process.env.QMS_DISABLE_CLOUD_SYNC;

  const cluster = await startIsolatedTestCluster({ tmpPrefix: 'qms-wave24-413-' });
  fs.writeFileSync(path.join(cluster.runtimeDir, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');

  const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
  const {
    HeadOfficeSyncPublisher,
    PORTAL_MAX_PAYLOAD_BYTES,
    DEFAULT_MAX_REQUEST_BYTES,
    PORTAL_MAX_EVENT_BYTES,
    PORTAL_MAX_EVENT_KEYS,
    countJsonKeys,
    inspectEventSize,
    measureSerializedBatchBytes
  } = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
  branchVault.resetCache();

  const pool = new Pool(cluster.superCfg);
  const portal = await startMockPortalServer({ maxPayloadBytes: PORTAL_HARD_LIMIT_BYTES });

  const makeCreds = (endpoint = portal.url) => ({
    installationId: 'aaaaaaaa-1111-4111-8111-111111111111',
    branchId: 'bbbbbbbb-2222-4222-8222-222222222222',
    apiKey: 'inst_live_' + 'd'.repeat(32),
    endpoint
  });

  try {
    const { rows: [hospital] } = await pool.query(
      `INSERT INTO hospitals (name, code) VALUES ('Wave24 Test Hospital', 'W24_TEST') RETURNING id`
    );
    const { rows: [dept] } = await pool.query(
      `INSERT INTO departments (hospital_id, name, code, prefix)
       VALUES ($1, 'Cardiology', 'CARD', 'C') RETURNING id`,
      [hospital.id]
    );

    // ------------------------------------------------------------------------
    // TEST 1A: Multi-event batch > 2 MB (each event <= 64 KB) -> HTTP 413 bisection
    // ------------------------------------------------------------------------
    await runTest('T1A: Multi-event batch exceeding 2 MB (40 x ~58 KB, each <= 64 KB) hits Portal HTTP 413 and bisects safely over real HTTP without retransmission', async () => {
      await resetOutbox(pool);
      portal.reset();
      assert.strictEqual(PORTAL_MAX_PAYLOAD_BYTES, 2_097_152);
      assert.ok(DEFAULT_MAX_REQUEST_BYTES > 0 && DEFAULT_MAX_REQUEST_BYTES < PORTAL_MAX_PAYLOAD_BYTES);

      const blob58KB = 'D'.repeat(58 * 1024);
      const inserted = [];
      for (let i = 0; i < 40; i++) {
        inserted.push(await insertDepartmentOutbox(pool, {
          name: `Dept ${i}`,
          code: `D${String(i).padStart(2, '0')}`,
          displaySettings: { theme_blob: blob58KB, slot: i }
        }));
      }

      // Bypass pre-send soft limit to prove reactive HTTP 413 bisection against real 2 MB Portal ceiling
      const pub = new HeadOfficeSyncPublisher({ pool, maxRequestBytes: null });
      const res = await pub.syncOnce(40, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });

      assert.strictEqual(res.status, 'success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 40);
      assert.strictEqual(res.quarantined, 0);
      assert.strictEqual(res.heldBack, 0);
      assert.strictEqual(res.duplicateCount, 0, 'Accepted siblings must never be retransmitted');
      assert.strictEqual(portal.acceptedSet.size, 40);

      // Verify first request hit actual Portal 413 > 2 MB and bisected slices succeeded under 2 MB
      assert.strictEqual(portal.requests[0].status, 413);
      assert.ok(portal.requests[0].byteLength > PORTAL_HARD_LIMIT_BYTES);
      const okRequests = portal.requests.filter((r) => r.status === 200);
      assert.strictEqual(okRequests.length, 2, '40 x ~58 KB (~2.32 MB) should bisect into two 20-event ~1.16 MB slices');
      assert.ok(okRequests.every((r) => r.byteLength <= PORTAL_HARD_LIMIT_BYTES));

      // Verify exact DB state and zero failed delivery attempts on healthy rows
      const states = await getDeliveryRows(pool);
      assert.strictEqual(states.length, 40);
      assert.ok(states.every((s) => s.status === 'delivered' && s.attempts === 0));
    });

    // ------------------------------------------------------------------------
    // TEST 1B: Configurable pre-send soft limit (< 2 MB) avoids 413s proactively
    // ------------------------------------------------------------------------
    await runTest('T1B: Default pre-send soft limit (< 2 MB) proactively chunks 40 x ~58 KB batch (~2.32 MB) with ZERO HTTP 413 responses', async () => {
      await resetOutbox(pool);
      portal.reset();

      const blob58KB = 'S'.repeat(58 * 1024);
      for (let i = 0; i < 40; i++) {
        await insertDepartmentOutbox(pool, {
          name: `SoftDept ${i}`,
          code: `S${String(i).padStart(2, '0')}`,
          displaySettings: { theme_blob: blob58KB, slot: i }
        });
      }

      const pub = new HeadOfficeSyncPublisher({ pool });
      const res = await pub.syncOnce(40, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });

      assert.strictEqual(res.status, 'success');
      assert.strictEqual(res.sizeChunked, true);
      assert.strictEqual(res.delivered, 40);
      assert.strictEqual(res.quarantined, 0);
      assert.strictEqual(portal.acceptedSet.size, 40);
      assert.strictEqual(portal.requests.filter((r) => r.status === 413).length, 0, 'Pre-send soft limit must prevent 413 responses');
      assert.ok(portal.requests.length >= 2);
      assert.ok(
        portal.requests.every((r) => r.status === 200 && r.byteLength <= DEFAULT_MAX_REQUEST_BYTES),
        'Every proactively chunked request must fit within DEFAULT_MAX_REQUEST_BYTES'
      );
    });

    // ------------------------------------------------------------------------
    // TEST 2: Recursive multi-level splitting (~4.8 MB -> 80 -> 40 -> 20)
    // ------------------------------------------------------------------------
    await runTest('T2: Recursive multi-level HTTP 413 splitting delivers all 80 valid events (~4.8 MB total) with zero duplicates', async () => {
      await resetOutbox(pool);
      portal.reset();

      const blob60KB = 'R'.repeat(60 * 1024);
      const inserted = [];
      for (let i = 0; i < 80; i++) {
        inserted.push(await insertDepartmentOutbox(pool, {
          name: `RecDept ${i}`,
          code: `R${String(i).padStart(2, '0')}`,
          displaySettings: { layout_blob: blob60KB, idx: i }
        }));
      }

      const pub = new HeadOfficeSyncPublisher({ pool, maxRequestBytes: null });
      const res = await pub.syncOnce(80, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });

      assert.strictEqual(res.status, 'success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 80);
      assert.strictEqual(res.quarantined, 0);
      assert.strictEqual(res.duplicateCount, 0);
      assert.strictEqual(portal.acceptedSet.size, 80);

      // 80 (~4.8MB) -> 413, two 40s (~2.4MB each) -> 413, four 20s (~1.2MB each) -> 200
      const count413 = portal.requests.filter((r) => r.status === 413).length;
      const count200 = portal.requests.filter((r) => r.status === 200).length;
      assert.strictEqual(count413, 3, `Expected 3 recursive 413 splits (80, 40, 40), got ${count413}`);
      assert.strictEqual(count200, 4, `Expected 4 accepted 20-event leaves, got ${count200}`);

      // Verify exact delivery order matches outbox insertion order
      const deliveredOrder = portal.requests.filter((r) => r.status === 200).flatMap((r) => r.eventIds);
      assert.deepStrictEqual(deliveredOrder, inserted.map((x) => x.operationId));
    });

    // ------------------------------------------------------------------------
    // TEST 3A: Individual oversized event (> 2 MB) quarantine via reactive 413
    //          + structured diagnostics WITHOUT leaking payload contents
    // ------------------------------------------------------------------------
    await runTest('T3A: Reactive HTTP 413 bisection quarantines ONLY individual >2 MB event, delivers siblings, and emits payload-free structured diagnostics', async () => {
      await resetOutbox(pool);
      portal.reset();

      const sensitiveCanary = 'CANARY_SENSITIVE_VALUE_DO_NOT_LOG_987654321';
      const ok1 = await insertDepartmentOutbox(pool, { name: 'Healthy 1', code: 'H01' });
      const huge = await insertDepartmentOutbox(pool, {
        name: 'Huge Dept',
        code: 'HUG',
        displaySettings: {
          note: sensitiveCanary,
          huge_blob: 'X'.repeat(PORTAL_HARD_LIMIT_BYTES + 1024)
        }
      });
      const ok2 = await insertDepartmentOutbox(pool, { name: 'Healthy 2', code: 'H02' });

      // Disable pre-send hard/soft limits to force reactive HTTP 413 bisection all the way to singleton
      const pub = new HeadOfficeSyncPublisher({ pool, maxPayloadBytes: null, maxRequestBytes: null });
      const emittedDiagnostics = [];
      pub.on('oversizedEventQuarantined', (d) => emittedDiagnostics.push(d));

      const capturedLogs = [];
      const origErr = console.error;
      const origWarn = console.warn;
      console.error = (...args) => { capturedLogs.push(args.map(String).join(' ')); };
      console.warn = (...args) => { capturedLogs.push(args.map(String).join(' ')); };

      let res;
      try {
        res = await pub.syncOnce(25, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      } finally {
        console.error = origErr;
        console.warn = origWarn;
      }

      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 2);
      assert.strictEqual(res.quarantined, 1);
      assert.strictEqual(res.heldBack, 0);
      assert.strictEqual(pub._consecutiveErrors, 0, 'Oversized event must NOT trigger transient outage backoff');
      assert.strictEqual(pub._nextRetryAttemptAt, null);

      assert.strictEqual(emittedDiagnostics.length, 1);
      const diag = emittedDiagnostics[0];
      assert.strictEqual(diag.eventId, huge.operationId);
      assert.strictEqual(diag.outboxId, huge.outboxId);
      assert.strictEqual(diag.aggregateType, 'department');
      assert.strictEqual(diag.aggregateId, huge.entityId);
      assert.strictEqual(diag.aggregateSequence, huge.aggregateSequence);
      assert.strictEqual(diag.httpStatus, 413);
      assert.strictEqual(diag.code, 'PAYLOAD_TOO_LARGE');
      assert.ok(diag.serializedBytes > PORTAL_HARD_LIMIT_BYTES);
      assert.strictEqual(diag.quarantined, true);

      // Verify zero sensitive payload contents in diagnostics, DB last_error, and logs
      const states = await getDeliveryRows(pool);
      const hugeState = states.find((s) => s.operationId === huge.operationId);
      assert.strictEqual(hugeState.status, 'blocked');
      assert.strictEqual(hugeState.nextRetryAt, null);
      assert.ok(hugeState.lastError.includes('PAYLOAD_TOO_LARGE'));
      assert.ok(hugeState.lastError.includes(huge.operationId));
      assert.ok(!hugeState.lastError.includes(sensitiveCanary), 'DB last_error must never log payload contents');
      assert.ok(!JSON.stringify(diag).includes(sensitiveCanary), 'Diagnostic object must never include payload contents');
      assert.ok(
        capturedLogs.every((line) => !line.includes(sensitiveCanary)),
        'Console diagnostics must never leak sensitive payload contents'
      );

      assert.strictEqual(states.find((s) => s.operationId === ok1.operationId).status, 'delivered');
      assert.strictEqual(states.find((s) => s.operationId === ok2.operationId).status, 'delivered');
      assert.strictEqual(pub.getStatus().recentOversizedQuarantines.length, 1);
    });

    // ------------------------------------------------------------------------
    // TEST 3B: Pre-send > 2 MB & configured 64 KB / 500-key per-event limits
    //          + all-oversized batch vs misconfigured proxy safety
    // ------------------------------------------------------------------------
    await runTest('T3B: Pre-send hard limit (>2 MB), configured 64 KB & 500-key limits, and proxy-413 false-quarantine guard behave accurately', async () => {
      await resetOutbox(pool);
      portal.reset();

      // 1) Pre-send > 2 MB quarantine without wasting network upload + unaffected sibling delivered
      const okBefore = await insertDepartmentOutbox(pool, { name: 'PreOK 1', code: 'PO1' });
      const hugePre = await insertDepartmentOutbox(pool, {
        name: 'PreHuge',
        code: 'PHG',
        displaySettings: { huge_blob: 'Z'.repeat(PORTAL_HARD_LIMIT_BYTES + 2048) }
      });
      const okAfter = await insertDepartmentOutbox(pool, { name: 'PreOK 2', code: 'PO2' });

      const pubDefault = new HeadOfficeSyncPublisher({ pool });
      const resPre = await pubDefault.syncOnce(25, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(resPre.status, 'partial_success');
      assert.strictEqual(resPre.delivered, 2);
      assert.strictEqual(resPre.quarantined, 1);
      assert.strictEqual(portal.requests.length, 1, 'Huge >2 MB event must not be transmitted over network');
      assert.strictEqual(portal.requests[0].eventCount, 2);

      // 2) Configured 64 KB per-event and 500-key validation limits
      await resetOutbox(pool);
      portal.reset();
      const over64KB = await insertDepartmentOutbox(pool, {
        name: 'Over64KB',
        code: 'O64',
        displaySettings: { data: 'K'.repeat(PORTAL_MAX_EVENT_BYTES + 512) }
      });
      const manyKeys = {};
      for (let k = 0; k < PORTAL_MAX_EVENT_KEYS + 15; k++) {
        manyKeys[`k_${k}`] = k;
      }
      assert.ok(countJsonKeys(manyKeys) > PORTAL_MAX_EVENT_KEYS);
      const over500Keys = await insertDepartmentOutbox(pool, {
        name: 'Over500Keys',
        code: 'O5K',
        displaySettings: manyKeys
      });
      const smallValid = await insertDepartmentOutbox(pool, { name: 'SmallValid', code: 'SMV' });

      const pubStrict = new HeadOfficeSyncPublisher({
        pool,
        maxEventBytes: PORTAL_MAX_EVENT_BYTES,
        maxEventKeys: PORTAL_MAX_EVENT_KEYS
      });
      const resStrict = await pubStrict.syncOnce(25, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(resStrict.status, 'partial_success');
      assert.strictEqual(resStrict.delivered, 1);
      assert.strictEqual(resStrict.quarantined, 2);
      assert.strictEqual(resStrict.quarantinedEvents.length, 2);
      const codes = new Set(resStrict.quarantinedEvents.map((d) => d.code));
      assert.ok(codes.has('EVENT_PAYLOAD_TOO_LARGE'));
      assert.ok(codes.has('EVENT_KEY_LIMIT_EXCEEDED'));

      const strictStates = await getDeliveryRows(pool);
      assert.strictEqual(strictStates.find((s) => s.operationId === over64KB.operationId).status, 'blocked');
      assert.strictEqual(strictStates.find((s) => s.operationId === over500Keys.operationId).status, 'blocked');
      assert.strictEqual(strictStates.find((s) => s.operationId === smallValid.operationId).status, 'delivered');

      // 3) Single oversized event alone -> distinct non-transient classification (payload_too_large_quarantined)
      await resetOutbox(pool);
      portal.reset();
      await insertDepartmentOutbox(pool, {
        name: 'SoloHuge',
        code: 'SLH',
        displaySettings: { blob: 'Q'.repeat(PORTAL_HARD_LIMIT_BYTES + 512) }
      });
      const soloRes = await pubDefault.syncOnce(25, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(soloRes.status, 'quarantine_rejected');
      assert.strictEqual(soloRes.classification, 'payload_too_large_quarantined');
      assert.strictEqual(soloRes.retryable, false);
      assert.strictEqual(soloRes.quarantined, 1);
      assert.strictEqual(pubDefault._lastFailureKind, 'payload_too_large');
      assert.strictEqual(pubDefault._consecutiveErrors, 0);

      // 4) Broken proxy returning 413 for ALL tiny normal events (<= 64 KB, <= 500 keys) -> zero mass quarantine
      await resetOutbox(pool);
      for (let i = 0; i < 4; i++) {
        await insertTicketOutbox(pool, dept.id, { ticketNumber: `PX${i}` });
      }
      const pubProxy = new HeadOfficeSyncPublisher({ pool });
      pubProxy._postBatchToEndpoint = async () => ({
        statusCode: 413,
        body: { error: 'Misconfigured reverse proxy 100-byte limit' }
      });
      const proxyRes = await pubProxy.syncOnce(25, makeCreds());
      assert.strictEqual(proxyRes.endpointFailureSuspected, true);
      assert.strictEqual(proxyRes.retryable, true);
      assert.strictEqual(proxyRes.quarantined, 0);
      const proxyStates = await getDeliveryRows(pool);
      assert.ok(proxyStates.every((s) => s.status === null));
    });

    // ------------------------------------------------------------------------
    // TEST 4: HTTP 422 individual-event validation & existing C-2 poison-pill
    // ------------------------------------------------------------------------
    await runTest('T4: HTTP 422 individual-event validation (64 KB / 500-key / PII) quarantines only offending event while preserving C-2 poison-pill semantics', async () => {
      await resetOutbox(pool);
      portal.reset();

      const valid1 = await insertDepartmentOutbox(pool, { name: 'Valid 422 A', code: 'V4A' });
      const bad70KB = await insertDepartmentOutbox(pool, {
        name: 'Bad 70KB',
        code: 'B70',
        displaySettings: { payload_blob: 'L'.repeat(70 * 1024) }
      });
      const valid2 = await insertDepartmentOutbox(pool, { name: 'Valid 422 B', code: 'V4B' });

      // Simulate Portal returning structured HTTP 422 for >64 KB individual event
      portal.setHandler(({ events }) => {
        const oversized = events.filter((e) => Buffer.byteLength(JSON.stringify(e), 'utf8') > PORTAL_MAX_EVENT_BYTES);
        if (oversized.length > 0 && oversized.length === events.length) {
          return {
            status: 422,
            body: {
              success: false,
              code: 'EVENT_PAYLOAD_TOO_LARGE',
              error: 'Single event exceeds 64 KB validation limit.',
              accepted_ids: [],
              rejected_ids: oversized.map((e) => ({
                event_id: e.event_id,
                code: 'EVENT_PAYLOAD_TOO_LARGE',
                reason: 'Event exceeds 64 KB per-event limit.',
                permanent: true
              }))
            }
          };
        }
        if (oversized.length > 0) {
          // Simulate unstructured 422 to exercise bisection + 422 quarantine
          return {
            status: 422,
            body: {
              success: false,
              code: 'EVENT_PAYLOAD_TOO_LARGE',
              error: 'Batch contains event exceeding 64 KB per-event limit.'
            }
          };
        }
        return null;
      });

      const pub = new HeadOfficeSyncPublisher({ pool });
      const res = await pub.syncOnce(25, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 2);
      assert.strictEqual(res.quarantined, 1);
      assert.strictEqual(res.quarantinedEvents.length, 1);
      assert.strictEqual(res.quarantinedEvents[0].eventId, bad70KB.operationId);
      assert.strictEqual(res.quarantinedEvents[0].code, 'EVENT_PAYLOAD_TOO_LARGE');

      const states = await getDeliveryRows(pool);
      assert.strictEqual(states.find((s) => s.operationId === valid1.operationId).status, 'delivered');
      assert.strictEqual(states.find((s) => s.operationId === valid2.operationId).status, 'delivered');
      assert.strictEqual(states.find((s) => s.operationId === bad70KB.operationId).status, 'blocked');
    });

    // ------------------------------------------------------------------------
    // TEST 5: Preservation of per-aggregate FIFO ordering (413 bisection + chunking)
    // ------------------------------------------------------------------------
    await runTest('T5: Per-aggregate FIFO ordering is strictly preserved across HTTP 413 bisection and pre-send chunking', async () => {
      await resetOutbox(pool);
      portal.reset();

      const aggA = crypto.randomUUID();
      const aggB = crypto.randomUUID();
      const aggC = crypto.randomUUID();

      // Order: [A1 (normal), B1 (oversized >2MB), A2 (normal follower of A1), B2 (normal follower of B1), C1 (normal)]
      const a1 = await insertDepartmentOutbox(pool, { departmentId: aggA, name: 'AggA v1', code: 'AA1' });
      const b1 = await insertDepartmentOutbox(pool, {
        departmentId: aggB,
        name: 'AggB Huge',
        code: 'BB1',
        displaySettings: { huge: 'F'.repeat(PORTAL_HARD_LIMIT_BYTES + 1024) }
      });
      const a2 = await insertDepartmentOutbox(pool, { departmentId: aggA, name: 'AggA v2', code: 'AA2' });
      const b2 = await insertDepartmentOutbox(pool, { departmentId: aggB, name: 'AggB Follower', code: 'BB2' });
      const c1 = await insertDepartmentOutbox(pool, { departmentId: aggC, name: 'AggC v1', code: 'CC1' });

      // Reactive 413 bisection path
      const pub = new HeadOfficeSyncPublisher({ pool, maxPayloadBytes: null, maxRequestBytes: null });
      const res = await pub.syncOnce(25, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });

      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 3);
      assert.strictEqual(res.quarantined, 1);
      assert.strictEqual(res.heldBack, 1);

      // Verify A1 was delivered strictly before A2, and B2 was NEVER sent in any accepted slice
      const acceptedSeq = portal.requests.filter((r) => r.status === 200).flatMap((r) => r.eventIds);
      assert.ok(acceptedSeq.indexOf(a1.operationId) >= 0 && acceptedSeq.indexOf(a2.operationId) >= 0);
      assert.ok(acceptedSeq.indexOf(a1.operationId) < acceptedSeq.indexOf(a2.operationId), 'A1 must be delivered strictly before A2');
      assert.ok(acceptedSeq.includes(c1.operationId));
      assert.ok(!acceptedSeq.includes(b2.operationId), 'Same-aggregate follower B2 must NEVER be sent after B1 quarantine');

      const states = await getDeliveryRows(pool);
      assert.strictEqual(states.find((s) => s.operationId === a1.operationId).status, 'delivered');
      assert.strictEqual(states.find((s) => s.operationId === a2.operationId).status, 'delivered');
      assert.strictEqual(states.find((s) => s.operationId === c1.operationId).status, 'delivered');
      assert.strictEqual(states.find((s) => s.operationId === b1.operationId).status, 'blocked');
      assert.strictEqual(states.find((s) => s.operationId === b2.operationId).status, null, 'Held-back follower B2 must stay untouched');

      // Confirm DB FIFO fence continues holding B2 while new unrelated aggregate D1 delivers immediately
      const d1 = await insertDepartmentOutbox(pool, { name: 'AggD v1', code: 'DD1' });
      const pendingNext = await pub.getPendingOutboxForHeadOffice(25);
      assert.deepStrictEqual(pendingNext.map((r) => Number(r.id)), [d1.outboxId]);
    });

    // ------------------------------------------------------------------------
    // TEST 6: Preservation of event IDs, aggregate sequences & payload meaning
    //         during retries and bisection
    // ------------------------------------------------------------------------
    await runTest('T6: Event IDs, aggregate sequences, payload integrity, and retry metadata are preserved across 413 bisection and transient retries', async () => {
      await resetOutbox(pool);
      portal.reset();

      const aggT = crypto.randomUUID();
      const blob55KB = 'P'.repeat(55 * 1024);
      const inserted = [];
      for (let i = 0; i < 40; i++) {
        // First 3 rows share aggT to verify strictly increasing aggregate_sequence (1, 2, 3)
        const depId = i < 3 ? aggT : crypto.randomUUID();
        inserted.push(await insertDepartmentOutbox(pool, {
          departmentId: depId,
          name: `Preserve ${i}`,
          code: `P${String(i).padStart(2, '0')}`,
          displaySettings: { exact_marker: `MARKER_${i}`, pad: blob55KB }
        }));
      }

      // Seed existing retry metadata on row 0 from an earlier transient outage
      await pool.query(
        `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, next_retry_at, last_error)
         VALUES ($1, $2, 'pending', 2, NOW() - INTERVAL '1 minute', 'Prior transient timeout')`,
        [inserted[0].outboxId, inserted[0].operationId]
      );

      // First run: fail with HTTP 500 on first valid slice after 413 split, then succeed on retry
      let failOnce = true;
      const receivedEvents = new Map();
      portal.setHandler(({ events }) => {
        if (failOnce) {
          failOnce = false;
          return { status: 500, body: { success: false, error: 'Transient DB hiccup' } };
        }
        for (const ev of events) {
          receivedEvents.set(ev.event_id, ev);
        }
        return null;
      });

      const pub = new HeadOfficeSyncPublisher({ pool, maxRequestBytes: null });
      const firstRun = await pub.syncOnce(40, makeCreds(), null, { forceRetry: true, requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(firstRun.status, 'error');
      assert.strictEqual(firstRun.retryable, true);

      // Verify pre-existing retry metadata on row 0 is preserved untouched by mid-bisection 500
      const midStates = await getDeliveryRows(pool);
      assert.strictEqual(midStates[0].status, 'pending');
      assert.strictEqual(midStates[0].attempts, 2);

      // Retry (forceRetry=true) -> delivers all 40 with exact original event_id, aggregate_sequence, and unmutated payload
      const secondRun = await pub.syncOnce(40, makeCreds(), null, { forceRetry: true, requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(secondRun.status, 'success');
      assert.strictEqual(secondRun.delivered, 40);

      for (let i = 0; i < inserted.length; i++) {
        const expected = inserted[i];
        const ev = receivedEvents.get(expected.operationId);
        assert.ok(ev, `Event ${expected.operationId} must be received`);
        assert.strictEqual(ev.event_id, expected.operationId);
        assert.strictEqual(ev.aggregate_sequence, expected.aggregateSequence);
        assert.strictEqual(ev.payload.display_settings.exact_marker, `MARKER_${i}`);
        assert.strictEqual(ev.payload.display_settings.pad.length, 55 * 1024, 'Individual event payload must never be truncated');
      }
      assert.deepStrictEqual(
        [0, 1, 2].map((i) => receivedEvents.get(inserted[i].operationId).aggregate_sequence),
        [1, 2, 3]
      );
    });

    // ------------------------------------------------------------------------
    // TEST 7: Mixed accepted and rejected siblings (no unnecessary retransmission)
    // ------------------------------------------------------------------------
    await runTest('T7: Mixed batch with healthy siblings, 1 oversized event, and 1 HTTP 422 rejected sibling delivers healthy siblings once without retransmission', async () => {
      await resetOutbox(pool);
      portal.reset();

      const ok1 = await insertDepartmentOutbox(pool, { name: 'Mix OK 1', code: 'MO1' });
      const ok2 = await insertDepartmentOutbox(pool, { name: 'Mix OK 2', code: 'MO2' });
      const badOversized = await insertDepartmentOutbox(pool, {
        name: 'Mix Oversized',
        code: 'MOV',
        displaySettings: { huge: 'M'.repeat(PORTAL_HARD_LIMIT_BYTES + 1024) }
      });
      const bad422 = await insertDepartmentOutbox(pool, { name: 'Mix Bad422', code: 'MB4' });
      const ok3 = await insertDepartmentOutbox(pool, { name: 'Mix OK 3', code: 'MO3' });

      const seenDeliveriesByEventId = new Map();
      portal.setHandler(({ events }) => {
        if (events.some((e) => e.event_id === bad422.operationId)) {
          const accepted = events.filter((e) => e.event_id !== bad422.operationId);
          for (const e of accepted) {
            seenDeliveriesByEventId.set(e.event_id, (seenDeliveriesByEventId.get(e.event_id) || 0) + 1);
          }
          return {
            status: 200,
            body: {
              success: true,
              accepted_count: accepted.length,
              duplicate_count: 0,
              accepted_ids: accepted.map((e) => e.event_id),
              rejected_ids: [{
                event_id: bad422.operationId,
                code: 'PROHIBITED_PII_OR_SECRET',
                reason: 'Event contains prohibited PII.',
                permanent: true
              }]
            }
          };
        }
        for (const e of events) {
          seenDeliveriesByEventId.set(e.event_id, (seenDeliveriesByEventId.get(e.event_id) || 0) + 1);
        }
        return null;
      });

      const pub = new HeadOfficeSyncPublisher({ pool, maxPayloadBytes: null, maxRequestBytes: null });
      const res = await pub.syncOnce(25, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });

      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.delivered, 3);
      assert.strictEqual(res.quarantined, 2);

      // Every healthy sibling must have been transmitted & accepted strictly ONCE
      assert.strictEqual(seenDeliveriesByEventId.get(ok1.operationId), 1);
      assert.strictEqual(seenDeliveriesByEventId.get(ok2.operationId), 1);
      assert.strictEqual(seenDeliveriesByEventId.get(ok3.operationId), 1);

      const states = await getDeliveryRows(pool);
      assert.strictEqual(states.find((s) => s.operationId === badOversized.operationId).status, 'blocked');
      assert.strictEqual(states.find((s) => s.operationId === bad422.operationId).status, 'blocked');
      assert.strictEqual(states.filter((s) => s.status === 'delivered').length, 3);
    });

    // ------------------------------------------------------------------------
    // TEST 8: Network failures and HTTP 500 responses remain strictly transient
    // ------------------------------------------------------------------------
    await runTest('T8: Network failures and HTTP 500 responses remain transient (never quarantined), preserving already-delivered chunks', async () => {
      await resetOutbox(pool);
      portal.reset();

      const blob58KB = 'N'.repeat(58 * 1024);
      for (let i = 0; i < 40; i++) {
        await insertDepartmentOutbox(pool, {
          name: `NetDept ${i}`,
          code: `N${String(i).padStart(2, '0')}`,
          displaySettings: { pad: blob58KB, i }
        });
      }

      // 8A: First pre-send chunk succeeds (200), second chunk gets HTTP 500 -> chunk 1 stays delivered, chunk 2 stays pending (transient)
      let calls = 0;
      portal.setHandler(() => {
        calls++;
        if (calls === 2) {
          return { status: 500, body: { success: false, code: 'INGESTION_INTERNAL_ERROR', error: 'Database temporarily unavailable' } };
        }
        return null;
      });

      const pub = new HeadOfficeSyncPublisher({ pool });
      const res500 = await pub.syncOnce(40, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(res500.status, 'error');
      assert.strictEqual(res500.classification, 'transient_http_error');
      assert.strictEqual(res500.retryable, true);
      assert.strictEqual(res500.httpStatus, 500);
      assert.ok(res500.delivered > 0 && res500.delivered < 40);
      assert.strictEqual(res500.quarantined, 0);

      const statesAfter500 = await getDeliveryRows(pool);
      assert.strictEqual(statesAfter500.filter((s) => s.status === 'blocked').length, 0, 'HTTP 500 must NEVER quarantine events');
      assert.strictEqual(statesAfter500.filter((s) => s.status === 'delivered').length, res500.delivered);

      // 8B: Remaining events hit network error -> still transient, zero quarantines, recovers cleanly once online
      const origPost = pub._postBatchToEndpoint.bind(pub);
      pub._postBatchToEndpoint = async () => {
        const err = new Error('connect ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      };
      const resNet = await pub.syncOnce(40, makeCreds(), null, { forceRetry: true, requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(resNet.status, 'network_error');
      assert.strictEqual(resNet.classification, 'transient_network_error');
      assert.strictEqual(resNet.retryable, true);
      assert.strictEqual(resNet.quarantined, 0);

      const statesAfterNet = await getDeliveryRows(pool);
      assert.strictEqual(statesAfterNet.filter((s) => s.status === 'blocked').length, 0, 'Network error must NEVER quarantine events');

      // Recover cleanly
      portal.setHandler(null);
      pub._postBatchToEndpoint = origPost;
      const resRecover = await pub.syncOnce(40, makeCreds(), null, { forceRetry: true, requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(resRecover.status, 'success');
      assert.strictEqual(resRecover.delivered, 40 - res500.delivered);
      const statesFinal = await getDeliveryRows(pool);
      assert.strictEqual(statesFinal.filter((s) => s.status === 'delivered').length, 40);
    });

    // ------------------------------------------------------------------------
    // TEST 9: UTF-8 multi-byte payload size calculation (vs JS .length)
    // ------------------------------------------------------------------------
    await runTest('T9: UTF-8 multi-byte payload size calculation uses exact UTF-8 bytes (not JS char length) including JSON envelope overhead', async () => {
      // 3-byte UTF-8 char '✓' and 2-byte Urdu 'پ' and 4-byte emoji '🏥'
      const urduAndSymbols = 'پ✓🏥'.repeat(1000); // JS length = 4000 (1+1+2 per repeat), UTF-8 bytes = 9000 (2+3+4 per repeat)
      assert.strictEqual(urduAndSymbols.length, 4000);
      assert.strictEqual(Buffer.byteLength(urduAndSymbols, 'utf8'), 9000);

      const sampleEv1 = {
        event_id: crypto.randomUUID(),
        branch_id: 'bbbbbbbb-2222-4222-8222-222222222222',
        installation_id: 'aaaaaaaa-1111-4111-8111-111111111111',
        aggregate_type: 'department',
        aggregate_id: crypto.randomUUID(),
        aggregate_sequence: 1,
        event_type: 'department.updated',
        schema_version: '1.0.0',
        occurred_at: new Date().toISOString(),
        actor: { type: 'admin', username: 'admin' },
        payload: { department_name: 'کارڈیالوجی', note: urduAndSymbols },
        metadata: { timezone: 'Asia/Karachi' }
      };
      const sampleEv2 = { ...sampleEv1, event_id: crypto.randomUUID(), aggregate_sequence: 2 };

      const sizeInfo = inspectEventSize(sampleEv1);
      const rawJson1 = JSON.stringify(sampleEv1);
      assert.ok(sizeInfo.eventBytes > rawJson1.length, 'UTF-8 byte length must exceed JS string .length for multi-byte chars');
      assert.strictEqual(sizeInfo.eventBytes, Buffer.byteLength(rawJson1, 'utf8'));
      assert.strictEqual(sizeInfo.singleBatchBytes, Buffer.byteLength(JSON.stringify([sampleEv1]), 'utf8'));
      assert.strictEqual(
        measureSerializedBatchBytes([sampleEv1, sampleEv2]),
        Buffer.byteLength(JSON.stringify([sampleEv1, sampleEv2]), 'utf8'),
        'Batch byte length must exactly account for JSON array framing ([], commas) in UTF-8 bytes'
      );

      // End-to-end DB + real HTTP check:
      // 40 events each with 19,500 '✓' chars (JS length ~19.8K chars -> 792K chars total < 2M chars!,
      // but UTF-8 wire size = 19,500 * 3 = ~58.5 KB each -> ~2.35 MB > 2,097,152 UTF-8 bytes!)
      await resetOutbox(pool);
      portal.reset();
      const utf8ThreeByteBlob = '✓'.repeat(19_500); // 19,500 JS chars, 58,500 UTF-8 bytes (< 64 KB)
      assert.ok(utf8ThreeByteBlob.length < 25_000);
      assert.ok(Buffer.byteLength(utf8ThreeByteBlob, 'utf8') > 58_000 && Buffer.byteLength(utf8ThreeByteBlob, 'utf8') < PORTAL_MAX_EVENT_BYTES);

      for (let i = 0; i < 40; i++) {
        await insertDepartmentOutbox(pool, {
          name: `اردو ${i}`,
          code: `U${String(i).padStart(2, '0')}`,
          displaySettings: { banner_ur: utf8ThreeByteBlob, idx: i }
        });
      }

      // With default pre-send soft limit: must detect UTF-8 bytes > 1.5 MB even though JS char count is < 820K!
      const pub = new HeadOfficeSyncPublisher({ pool });
      const res = await pub.syncOnce(40, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(res.status, 'success');
      assert.strictEqual(res.sizeChunked, true, 'Must chunk based on UTF-8 bytes, not JS char count');
      assert.strictEqual(res.delivered, 40);
      assert.strictEqual(portal.requests.filter((r) => r.status === 413).length, 0);
      assert.ok(portal.requests.every((r) => r.byteLength <= DEFAULT_MAX_REQUEST_BYTES));
    });

    // ------------------------------------------------------------------------
    // TEST 10: Recovery after application restart without duplicate acks
    // ------------------------------------------------------------------------
    await runTest('T10: Recovery after application restart mid-split resumes cleanly without retransmitting delivered slices or double-acknowledging', async () => {
      await resetOutbox(pool);
      portal.reset();

      const blob58KB = 'K'.repeat(58 * 1024);
      const inserted = [];
      for (let i = 0; i < 40; i++) {
        inserted.push(await insertDepartmentOutbox(pool, {
          name: `RestartDept ${i}`,
          code: `K${String(i).padStart(2, '0')}`,
          displaySettings: { blob: blob58KB, i }
        }));
      }

      // Run 1 (pre-restart): reactive 413 splits 40 -> [0..19] succeeds & commits to DB,
      // then [20..39] is accepted by Portal BUT client crashes / drops socket before reading response!
      let slice200Count = 0;
      const firstHalfIds = new Set(inserted.slice(0, 20).map((x) => x.operationId));
      const secondHalfIds = new Set(inserted.slice(20).map((x) => x.operationId));

      const pubBeforeRestart = new HeadOfficeSyncPublisher({ pool, maxRequestBytes: null });
      const realPost = pubBeforeRestart._postBatchToEndpoint.bind(pubBeforeRestart);
      pubBeforeRestart._postBatchToEndpoint = async (creds, batch, opts) => {
        const res = await realPost(creds, batch, opts);
        if (res.statusCode === 200) {
          slice200Count++;
          if (slice200Count === 2) {
            // Simulate abrupt app crash / lost response AFTER cloud already ingested the second half
            const crashErr = new Error('Simulated abrupt process crash before local ACK');
            crashErr.code = 'ECONNRESET';
            throw crashErr;
          }
        }
        return res;
      };

      const preCrashRes = await pubBeforeRestart.syncOnce(40, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(preCrashRes.status, 'network_error');
      assert.strictEqual(preCrashRes.delivered, 20, 'First accepted half must already be durably committed');
      assert.strictEqual(portal.acceptedSet.size, 40, 'Portal already ingested both halves before client crash');

      const { rows: [progMid] } = await pool.query(`SELECT total_delivered_events FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(Number(progMid.total_delivered_events), 20);

      // Simulate full application restart: brand new publisher instance, fresh in-memory state
      const requestsBeforeRestart = portal.requests.length;
      const pubAfterRestart = new HeadOfficeSyncPublisher({ pool });
      const postRestartRes = await pubAfterRestart.syncOnce(40, makeCreds(), null, { forceRetry: true, requestOptions: { allowTestLoopback: true } });

      assert.strictEqual(postRestartRes.status, 'success');
      assert.strictEqual(postRestartRes.delivered, 20);
      assert.strictEqual(postRestartRes.duplicateCount, 20, 'Portal idempotently recognizes replayed second half as duplicates');

      // Verify first half was NEVER retransmitted after restart
      const postRestartRequests = portal.requests.slice(requestsBeforeRestart);
      const resentIds = postRestartRequests.flatMap((r) => r.eventIds || []);
      assert.ok(resentIds.every((id) => !firstHalfIds.has(id)), 'Already-delivered first half must NEVER be retransmitted after restart');
      assert.strictEqual(resentIds.length, 20);
      assert.ok(resentIds.every((id) => secondHalfIds.has(id)));

      // Verify exact total_delivered_events = 40 (zero duplicate acknowledgements)
      const { rows: [progFinal] } = await pool.query(`SELECT total_delivered_events FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(Number(progFinal.total_delivered_events), 40);

      // Subsequent sync is cleanly up_to_date
      const idleRes = await pubAfterRestart.syncOnce(40, makeCreds(), null, { requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(idleRes.status, 'up_to_date');
      assert.strictEqual(idleRes.delivered, 0);
    });
  } finally {
    await portal.close().catch(() => {});
    await pool.end().catch(() => {});
    cluster.stop();
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDisableCloudSync === undefined) delete process.env.QMS_DISABLE_CLOUD_SYNC;
    else process.env.QMS_DISABLE_CLOUD_SYNC = prevDisableCloudSync;
    if (prevAllowHttp === undefined) delete process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
    else process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = prevAllowHttp;
  }

  console.log('\n=============================================================================');
  if (failed === 0) {
    console.log(`ALL ${passed} WAVE 2.4 OVERSIZED BATCH & HTTP 413 TESTS PASSED!`);
    console.log('=============================================================================\n');
  } else {
    console.error(`${failed} of ${passed + failed} WAVE 2.4 TESTS FAILED!`);
    console.log('=============================================================================\n');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal Wave 2.4 test error:', err);
  process.exit(1);
});
