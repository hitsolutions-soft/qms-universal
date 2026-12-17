'use strict';

/**
 * ============================================================================
 * QMS Universal — C-4 Ticket Event Sequencing & Outbox Ordering Regression Suite
 * ============================================================================
 *
 * Exercises migration 054 (`sync_aggregate_sequences` + `sync_outbox.aggregate_sequence`),
 * `fn_capture_sync_outbox`, `branchEventMapper.js`, and `headOfficeSyncPublisher.js`
 * against a disposable isolated local PostgreSQL 15 cluster (zero prod/dev writes,
 * zero remote calls):
 *
 *  1. Called -> Held -> Resumed (strictly increasing sequences, ticket.resumed + status parity)
 *  2. Served -> Transferred -> Recalled in destination department (strictly increasing sequences,
 *     accurate destination department_id and call_count, plus hold/resume after transfer!)
 *  3. Multiple rapid transitions within the same second (strictly monotonic per-aggregate sequences
 *     for both tickets and counters, zero collisions)
 *  4. Concurrent transactions modifying the same aggregate (serialized per-aggregate sequence
 *     allocation matches transaction commit order, AND inverted `sync_outbox.id` rows are
 *     ordered and fenced strictly by `aggregate_sequence` in `getPendingOutboxForHeadOffice`)
 *  5. Clock moving backwards (explicit backwards timestamps in payload/outbox never regress
 *     `aggregate_sequence` or break ordering)
 *  6. Non-created event payload completeness for safe cloud UPSERT + `ticket.updated` mapping
 *  7. Duplicate and out-of-order event replay preservation + idempotent delivery accounting
 *  8. Restart & recovery (and delivered outbox pruning) without losing transitions or resetting
 *     per-aggregate sequences
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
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

let seedCounter = 0;

async function seedBranchEntities(pool) {
  seedCounter++;
  const tag = `${seedCounter}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const { rows: deptARows } = await pool.query(
    `INSERT INTO departments (name, code, prefix, estimated_wait_time, active, queue_status)
     VALUES ($1, $2, $3, 10, TRUE, 'active')
     RETURNING id, name, code, prefix`,
    [`Cardiology-${tag}`, `CARD-${tag}`, `C${tag}`]
  );
  const { rows: deptBRows } = await pool.query(
    `INSERT INTO departments (name, code, prefix, estimated_wait_time, active, queue_status)
     VALUES ($1, $2, $3, 15, TRUE, 'active')
     RETURNING id, name, code, prefix`,
    [`Radiology-${tag}`, `RAD-${tag}`, `R${tag}`]
  );
  const deptA = deptARows[0];
  const deptB = deptBRows[0];

  const counterNumA = 100 + seedCounter * 10;
  const counterNumB = counterNumA + 1;
  const { rows: cARows } = await pool.query(
    `INSERT INTO counters (counter_number, name, department_id, status, enabled)
     VALUES ($1, 'Counter A1', $2, 'active', TRUE)
     RETURNING id, counter_number, department_id`,
    [counterNumA, deptA.id]
  );
  const { rows: cBRows } = await pool.query(
    `INSERT INTO counters (counter_number, name, department_id, status, enabled)
     VALUES ($1, 'Counter B1', $2, 'active', TRUE)
     RETURNING id, counter_number, department_id`,
    [counterNumB, deptB.id]
  );

  return { deptA, deptB, counterA: cARows[0], counterB: cBRows[0] };
}

/**
 * In-memory faithful mirror of Head Office Portal's C-4 `branch_current_tickets`
 * projection engine (including deduplication by event_id, sequence guards, safe
 * UPSERT for non-created events, and `ticket.updated` handling) so we can verify
 * end-to-end parity between committed branch DB rows and cloud projections.
 */
function createCloudProjectionMirror() {
  const seenEventIds = new Set();
  const tickets = new Map();

  function ingestBatch(events) {
    const acceptedIds = [];
    let acceptedCount = 0;
    let duplicateCount = 0;

    for (const ev of events) {
      acceptedIds.push(ev.event_id);
      if (seenEventIds.has(ev.event_id)) {
        duplicateCount++;
        continue;
      }
      seenEventIds.add(ev.event_id);
      acceptedCount++;

      if (ev.aggregate_type !== 'ticket') continue;
      const key = `${ev.branch_id}:${ev.aggregate_id}`;
      const existing = tickets.get(key) || null;
      const seq = Number(ev.aggregate_sequence || 0);
      const p = ev.payload || {};

      if (ev.event_type === 'ticket.created') {
        if (!existing) {
          tickets.set(key, {
            ticket_id: ev.aggregate_id,
            ticket_number: p.ticket_number || 'UNKNOWN',
            department_id: p.department_id || null,
            counter_id: null,
            status: 'waiting',
            priority: p.priority || 'normal',
            call_count: 0,
            aggregate_sequence: seq,
            qr_token_hash: p.qr_token_hash || null
          });
        } else {
          if (existing.ticket_number === 'UNKNOWN' && p.ticket_number) {
            existing.ticket_number = p.ticket_number;
          }
          if (!existing.qr_token_hash && p.qr_token_hash) {
            existing.qr_token_hash = p.qr_token_hash;
          }
          existing.aggregate_sequence = Math.max(existing.aggregate_sequence, seq);
        }
        continue;
      }

      if (existing && existing.aggregate_sequence > seq) {
        // Stale out-of-order event rejected
        continue;
      }

      const row = existing || {
        ticket_id: ev.aggregate_id,
        ticket_number: p.ticket_number || 'UNKNOWN',
        department_id: p.to_department_id || p.department_id || null,
        counter_id: null,
        status: 'waiting',
        priority: p.priority || 'normal',
        call_count: 0,
        aggregate_sequence: seq,
        qr_token_hash: p.qr_token_hash || null
      };

      if (p.ticket_number) row.ticket_number = p.ticket_number;
      if (p.priority) row.priority = p.priority;
      if (p.qr_token_hash && !row.qr_token_hash) row.qr_token_hash = p.qr_token_hash;

      switch (ev.event_type) {
        case 'ticket.called':
        case 'ticket.recalled':
          row.status = 'called';
          if (p.department_id) row.department_id = p.department_id;
          if (p.counter_id) row.counter_id = p.counter_id;
          row.call_count = Number.isInteger(p.call_count) ? p.call_count : row.call_count + 1;
          break;
        case 'ticket.serving':
          row.status = 'serving';
          if (p.department_id) row.department_id = p.department_id;
          if (p.counter_id) row.counter_id = p.counter_id;
          if (Number.isInteger(p.call_count)) row.call_count = p.call_count;
          break;
        case 'ticket.completed':
          row.status = 'completed';
          if (p.department_id) row.department_id = p.department_id;
          if (p.counter_id) row.counter_id = p.counter_id;
          break;
        case 'ticket.skipped':
          row.status = 'skipped';
          if (p.department_id) row.department_id = p.department_id;
          break;
        case 'ticket.held':
          row.status = 'held';
          if (p.department_id) row.department_id = p.department_id;
          row.counter_id = p.counter_id || null;
          if (Number.isInteger(p.call_count)) row.call_count = p.call_count;
          break;
        case 'ticket.resumed':
          row.status = 'waiting';
          if (p.department_id) row.department_id = p.department_id;
          row.counter_id = null;
          if (Number.isInteger(p.call_count)) row.call_count = p.call_count;
          break;
        case 'ticket.transferred':
          row.status = 'waiting';
          row.department_id = p.to_department_id || p.department_id || row.department_id;
          row.counter_id = null;
          if (Number.isInteger(p.call_count)) row.call_count = p.call_count;
          break;
        case 'ticket.cancelled':
          row.status = 'cancelled';
          break;
        case 'ticket.cleared_pending':
          row.status = 'cleared';
          row.counter_id = null;
          break;
        case 'ticket.updated': {
          const st = String(p.status || '').toLowerCase();
          row.status = st === 'hold' ? 'held' : (st === 'resumed' ? 'waiting' : (st || row.status));
          if (p.department_id) row.department_id = p.department_id;
          if (p.counter_id) row.counter_id = p.counter_id;
          else if (['waiting', 'held', 'cleared'].includes(row.status)) row.counter_id = null;
          if (Number.isInteger(p.call_count)) row.call_count = p.call_count;
          break;
        }
        default:
          break;
      }

      row.aggregate_sequence = seq;
      tickets.set(key, row);
    }

    return {
      statusCode: 200,
      headers: {},
      body: {
        success: true,
        accepted_count: acceptedCount,
        duplicate_count: duplicateCount,
        accepted_ids: acceptedIds,
        server_time: new Date().toISOString()
      }
    };
  }

  return { ingestBatch, tickets, seenEventIds };
}

function normalizeBranchStatusForCloud(branchStatus) {
  return branchStatus === 'hold' ? 'held' : branchStatus;
}

async function main() {
  console.log('\n====================================================================');
  console.log('  QMS UNIVERSAL — C-4 TICKET EVENT SEQUENCING REGRESSION SUITE');
  console.log('====================================================================\n');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevDisableCloudSync = process.env.QMS_DISABLE_CLOUD_SYNC;
  process.env.NODE_ENV = 'test';
  delete process.env.QMS_DISABLE_CLOUD_SYNC;

  const cluster = await startIsolatedTestCluster({ tmpPrefix: 'qms-c4-seq-' });
  const pool = new Pool(cluster.appCfg);
  const superPool = new Pool(cluster.superCfg);

  const { HeadOfficeSyncPublisher } = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
  const { mapOutboxToDomainEvent } = require(path.join(ROOT, 'backend', 'services', 'branchEventMapper'));

  const creds = {
    branchId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    portalUrl: 'https://portal.example.test',
    apiKey: 'test-key-c4-not-real'
  };

  function makePublisher(cloudMirror, capturedBatches = []) {
    const pub = new HeadOfficeSyncPublisher({ pool });
    pub.setPolicyBlocked(false);
    pub._fetchWatermarksFromEndpoint = async (c) => ({
      statusCode: 200,
      headers: {},
      body: {
        success: true,
        installation_id: c.installationId,
        branch_id: c.branchId,
        sync_protocol_version: 1,
        watermarks: { counters: {}, departments: {}, tickets: {}, questionnaires: {}, feedback_complaints: {} },
        server_time: new Date().toISOString()
      }
    });
    pub._postBatchToEndpoint = async (_creds, batch) => {
      capturedBatches.push(batch);
      return cloudMirror.ingestBatch(batch);
    };
    return pub;
  }

  async function drainPublisher(pub) {
    for (let i = 0; i < 20; i++) {
      const res = await pub.syncOnce(25, creds);
      if (res.status === 'up_to_date') break;
    }
  }

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Called -> Held -> Resumed
    // ------------------------------------------------------------------------
    await runTest('1. Called -> Held -> Resumed preserves strict sequence & final cloud status parity', async () => {
      const { deptA, counterA } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();
      const batches = [];
      const pub = makePublisher(cloud, batches);

      const { rows: genRows } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [deptA.id]);
      const ticketId = genRows[0].id;
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterA.id, deptA.id, 'op1']);
      await pool.query('SELECT * FROM fn_hold_ticket($1, $2)', [counterA.id, 'op1']);
      const { rows: resumedRows } = await pool.query('SELECT * FROM fn_resume_ticket($1, $2)', [ticketId, 'op1']);

      assert.strictEqual(resumedRows[0].status, 'waiting');

      await drainPublisher(pub);

      const ticketEvents = batches.flat().filter((e) => e.aggregate_type === 'ticket' && e.aggregate_id === ticketId);
      assert.deepStrictEqual(
        ticketEvents.map((e) => e.event_type),
        ['ticket.created', 'ticket.called', 'ticket.held', 'ticket.resumed']
      );
      assert.deepStrictEqual(
        ticketEvents.map((e) => e.aggregate_sequence),
        [1, 2, 3, 4],
        'Sequences must strictly increase through hold -> resume (never drop back to 1 or 3)'
      );

      const { rows: dbRows } = await pool.query('SELECT status, department_id, assigned_counter_id, call_count FROM tickets WHERE id = $1', [ticketId]);
      const projected = cloud.tickets.get(`${creds.branchId}:${ticketId}`);
      assert.ok(projected, 'Ticket projection must exist');
      assert.strictEqual(projected.status, normalizeBranchStatusForCloud(dbRows[0].status));
      assert.strictEqual(projected.status, 'waiting');
      assert.strictEqual(projected.counter_id, null);
      assert.strictEqual(projected.aggregate_sequence, 4);
    });

    // ------------------------------------------------------------------------
    // TEST 2: Served -> Transferred -> Recalled in destination department (+ Hold/Resume after Transfer)
    // ------------------------------------------------------------------------
    await runTest('2. Served -> Transferred -> Recalled in destination department preserves strict ordering and department', async () => {
      const { deptA, deptB, counterA, counterB } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();
      const batches = [];
      const pub = makePublisher(cloud, batches);

      const { rows: genRows } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [deptA.id]);
      const ticketId = genRows[0].id;
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterA.id, deptA.id, 'opA']);
      await pool.query('SELECT * FROM fn_serve_ticket($1, $2)', [counterA.id, 'opA']);
      await pool.query('SELECT * FROM fn_transfer_ticket($1, $2, $3)', [counterA.id, deptB.id, 'opA']);
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterB.id, deptB.id, 'opB']);

      await drainPublisher(pub);

      const ticketEvents = batches.flat().filter((e) => e.aggregate_type === 'ticket' && e.aggregate_id === ticketId);
      assert.deepStrictEqual(
        ticketEvents.map((e) => e.event_type),
        ['ticket.created', 'ticket.called', 'ticket.serving', 'ticket.transferred', 'ticket.recalled']
      );
      assert.deepStrictEqual(
        ticketEvents.map((e) => e.aggregate_sequence),
        [1, 2, 3, 4, 5]
      );
      assert.strictEqual(ticketEvents[3].payload.from_department_id, deptA.id);
      assert.strictEqual(ticketEvents[3].payload.to_department_id, deptB.id);

      const { rows: dbRows } = await pool.query('SELECT status, department_id, assigned_counter_id, call_count FROM tickets WHERE id = $1', [ticketId]);
      const projected = cloud.tickets.get(`${creds.branchId}:${ticketId}`);
      assert.strictEqual(projected.status, normalizeBranchStatusForCloud(dbRows[0].status));
      assert.strictEqual(projected.status, 'called');
      assert.strictEqual(projected.department_id, deptB.id);
      assert.strictEqual(projected.counter_id, counterB.id);
      assert.strictEqual(projected.call_count, 2);
      assert.strictEqual(projected.aggregate_sequence, 5);

      // Bonus: Hold -> Resume AFTER an earlier transfer must emit ticket.resumed (NOT ticket.transferred!)
      await pool.query('SELECT * FROM fn_hold_ticket($1, $2)', [counterB.id, 'opB']);
      await pool.query('SELECT * FROM fn_resume_ticket($1, $2)', [ticketId, 'opB']);
      await drainPublisher(pub);

      const allTicketEvents = batches.flat().filter((e) => e.aggregate_type === 'ticket' && e.aggregate_id === ticketId);
      assert.deepStrictEqual(
        allTicketEvents.slice(-2).map((e) => e.event_type),
        ['ticket.held', 'ticket.resumed']
      );
      assert.deepStrictEqual(
        allTicketEvents.slice(-2).map((e) => e.aggregate_sequence),
        [6, 7]
      );
      assert.strictEqual(cloud.tickets.get(`${creds.branchId}:${ticketId}`).status, 'waiting');
      assert.strictEqual(cloud.tickets.get(`${creds.branchId}:${ticketId}`).department_id, deptB.id);
    });

    // ------------------------------------------------------------------------
    // TEST 3: Multiple rapid transitions within the same second
    // ------------------------------------------------------------------------
    await runTest('3. Multiple rapid transitions within the same second yield strictly increasing sequences', async () => {
      const { deptA, counterA } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();
      const batches = [];
      const pub = makePublisher(cloud, batches);

      // Execute 7 transitions inside a single PostgreSQL transaction (identical NOW()!)
      const client = await pool.connect();
      let ticketId;
      try {
        await client.query('BEGIN');
        const g = await client.query('SELECT * FROM fn_generate_ticket($1)', [deptA.id]);
        ticketId = g.rows[0].id;
        await client.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterA.id, deptA.id, 'op1']);
        await client.query('SELECT * FROM fn_recall_ticket($1, $2)', [counterA.id, 'op1']);
        await client.query('SELECT * FROM fn_hold_ticket($1, $2)', [counterA.id, 'op1']);
        await client.query('SELECT * FROM fn_resume_ticket($1, $2)', [ticketId, 'op1']);
        await client.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterA.id, deptA.id, 'op1']);
        await client.query('SELECT * FROM fn_serve_ticket($1, $2)', [counterA.id, 'op1']);
        await client.query('SELECT * FROM fn_complete_ticket($1, $2)', [counterA.id, 'op1']);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }

      await drainPublisher(pub);

      const ticketEvents = batches.flat().filter((e) => e.aggregate_type === 'ticket' && e.aggregate_id === ticketId);
      assert.strictEqual(ticketEvents.length, 8);
      // All occurred_at timestamps are identical (same tx NOW()), yet sequences are strictly 1..8!
      const uniqueTimestamps = new Set(ticketEvents.map((e) => e.occurred_at));
      assert.strictEqual(uniqueTimestamps.size, 1, 'All 8 transitions occurred at the exact same DB timestamp');
      assert.deepStrictEqual(ticketEvents.map((e) => e.aggregate_sequence), [1, 2, 3, 4, 5, 6, 7, 8]);

      // Counter events within the exact same second also received strictly increasing sequences (no epoch collisions!)
      const counterEvents = batches.flat().filter((e) => e.aggregate_type === 'counter' && e.aggregate_id === counterA.id);
      assert.ok(counterEvents.length >= 2);
      for (let i = 1; i < counterEvents.length; i++) {
        assert.ok(
          counterEvents[i].aggregate_sequence > counterEvents[i - 1].aggregate_sequence,
          'Counter aggregate_sequence must strictly increase even within the same millisecond'
        );
      }

      const { rows: dbRows } = await pool.query('SELECT status FROM tickets WHERE id = $1', [ticketId]);
      const projected = cloud.tickets.get(`${creds.branchId}:${ticketId}`);
      assert.strictEqual(projected.status, dbRows[0].status);
      assert.strictEqual(projected.status, 'completed');
      assert.strictEqual(projected.aggregate_sequence, 8);
    });

    // ------------------------------------------------------------------------
    // TEST 4: Concurrent transactions modifying the same aggregate + inverted sync_outbox.id
    // ------------------------------------------------------------------------
    await runTest('4. Concurrent transactions match commit order & publisher orders by aggregate_sequence even when sync_outbox.id is inverted', async () => {
      const { deptA } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();
      const batches = [];
      const pub = makePublisher(cloud, batches);

      // 4A: True concurrent DB transactions modifying the same ticket row
      const { rows: genRows } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [deptA.id]);
      const ticketId = genRows[0].id;

      const c1 = await pool.connect();
      const c2 = await pool.connect();
      try {
        await c1.query('BEGIN');
        await c2.query('BEGIN');

        // T1 updates ticket to 'called' and holds the lock before committing
        await c1.query(
          `UPDATE tickets SET status = 'called', call_count = 1, called_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [ticketId]
        );

        // T2 concurrently attempts to update the same ticket to 'hold' (blocks until T1 commits!)
        let t2Resolved = false;
        const t2Promise = c2.query(
          `UPDATE tickets SET status = 'hold', hold_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [ticketId]
        ).then(() => { t2Resolved = true; });

        await new Promise((r) => setTimeout(r, 120));
        assert.strictEqual(t2Resolved, false, 'T2 must block until T1 commits');

        // Commit T1 -> T2 unblocks, executes against T1's committed state, gets next sequence, then commits
        await c1.query('COMMIT');
        await t2Promise;
        await c2.query('COMMIT');
      } finally {
        c1.release();
        c2.release();
      }

      const { rows: concurrentOutbox } = await pool.query(
        `SELECT id, aggregate_sequence, payload ->> 'status' AS st
         FROM sync_outbox
         WHERE entity_id = $1
         ORDER BY aggregate_sequence ASC`,
        [ticketId]
      );
      assert.deepStrictEqual(
        concurrentOutbox.map((r) => ({ seq: Number(r.aggregate_sequence), st: r.st })),
        [
          { seq: 1, st: 'waiting' },
          { seq: 2, st: 'called' },
          { seq: 3, st: 'hold' }
        ]
      );

      // 4B: Explicitly verify inverted sync_outbox.id (e.g. T4 woke before T3 on lock queue:
      // id_higher has lower aggregate_sequence and committed BEFORE id_lower which has higher aggregate_sequence)
      const invertedTicketId = crypto.randomUUID();
      const tLowId = await pool.connect();
      const tHighId = await pool.connect();
      const tBlocker = await pool.connect();
      try {
        // Blocker acquires sequence 1 (created) and holds lock on sync_aggregate_sequences
        await tBlocker.query('BEGIN');
        await tBlocker.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('tickets', $1, 'INSERT', $2::jsonb)`,
          [invertedTicketId, JSON.stringify({ id: invertedTicketId, ticket_number: 'INV01', department_id: deptA.id, status: 'waiting' })]
        );

        // Manually pre-allocate an outbox ID BEFORE waiting, simulating nextval inversion:
        // tLowId gets LOWER outbox.id, tHighId gets HIGHER outbox.id,
        // then we commit tHighId BEFORE tLowId!
        const { rows: lowIdSeq } = await tLowId.query(`SELECT nextval(pg_get_serial_sequence('sync_outbox', 'id')) AS id`);
        const { rows: highIdSeq } = await tHighId.query(`SELECT nextval(pg_get_serial_sequence('sync_outbox', 'id')) AS id`);
        const lowerOutboxId = Number(lowIdSeq[0].id);
        const higherOutboxId = Number(highIdSeq[0].id);
        assert.ok(lowerOutboxId < higherOutboxId);

        await tBlocker.query('COMMIT');

        // Commit higherOutboxId FIRST -> gets aggregate_sequence = 2 ('called')
        await tHighId.query('BEGIN');
        await tHighId.query(
          `INSERT INTO sync_outbox (id, entity_type, entity_id, operation, payload)
           VALUES ($1, 'tickets', $2, 'UPDATE', $3::jsonb)`,
          [higherOutboxId, invertedTicketId, JSON.stringify({ id: invertedTicketId, ticket_number: 'INV01', department_id: deptA.id, status: 'called', call_count: 1 })]
        );
        await tHighId.query('COMMIT');

        // Commit lowerOutboxId SECOND -> gets aggregate_sequence = 3 ('completed')
        await tLowId.query('BEGIN');
        await tLowId.query(
          `INSERT INTO sync_outbox (id, entity_type, entity_id, operation, payload)
           VALUES ($1, 'tickets', $2, 'UPDATE', $3::jsonb)`,
          [lowerOutboxId, invertedTicketId, JSON.stringify({ id: invertedTicketId, ticket_number: 'INV01', department_id: deptA.id, status: 'completed', call_count: 1 })]
        );
        await tLowId.query('COMMIT');

        // Verify publisher fetches in aggregate_sequence order (1 -> 2 -> 3), NOT raw outbox.id order!
        const pending = await pub.getPendingOutboxForHeadOffice(50);
        const invPending = pending.filter((r) => r.entity_id === invertedTicketId);
        assert.strictEqual(invPending.length, 3);
        assert.deepStrictEqual(
          invPending.map((r) => Number(r.aggregate_sequence)),
          [1, 2, 3],
          'Publisher must order same-aggregate rows by aggregate_sequence ASC even when outbox.id is inverted'
        );
        assert.strictEqual(Number(invPending[1].id), higherOutboxId);
        assert.strictEqual(Number(invPending[2].id), lowerOutboxId);

        // Also verify LIMIT 1 never returns lowerOutboxId (seq 3) before higherOutboxId (seq 2)!
        await pub.markEventsDelivered([{ outbox_id: Number(invPending[0].id), operation_id: invPending[0].operation_id }]);
        const nextOne = await pub.getPendingOutboxForHeadOffice(1, [lowerOutboxId, higherOutboxId]);
        assert.strictEqual(nextOne.length, 1);
        assert.strictEqual(Number(nextOne[0].aggregate_sequence), 2, 'LIMIT 1 must select seq 2 before seq 3');
        assert.strictEqual(Number(nextOne[0].id), higherOutboxId);

        // Also verify per-aggregate FIFO fencing uses aggregate_sequence: if seq 2 (higherOutboxId)
        // is blocked, seq 3 (lowerOutboxId) MUST be fenced even though lowerOutboxId < higherOutboxId!
        await pub.recordEventDeliveryFailure(higherOutboxId, invPending[1].operation_id, 'test block', { permanent: true });
        const fenced = await pub.getPendingOutboxForHeadOffice(50);
        assert.strictEqual(
          fenced.some((r) => r.entity_id === invertedTicketId),
          false,
          'seq 3 (lower id) MUST be fenced when seq 2 (higher id) is blocked'
        );

        // Unblock seq 2 and deliver all
        await pool.query('DELETE FROM head_office_sync_delivery WHERE outbox_id = $1', [higherOutboxId]);
        await drainPublisher(pub);

        const invEvents = batches.flat().filter((e) => e.aggregate_id === invertedTicketId);
        assert.deepStrictEqual(invEvents.map((e) => e.aggregate_sequence), [2, 3]);
        assert.strictEqual(cloud.tickets.get(`${creds.branchId}:${invertedTicketId}`).status, 'completed');
      } finally {
        tLowId.release();
        tHighId.release();
        tBlocker.release();
      }
    });

    // ------------------------------------------------------------------------
    // TEST 5: Clock moving backwards
    // ------------------------------------------------------------------------
    await runTest('5. Clock moving backwards still produces strictly increasing sequences & accurate cloud status', async () => {
      const { deptA } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();
      const batches = [];
      const pub = makePublisher(cloud, batches);
      const ticketId = crypto.randomUUID();

      const tFuture = '2026-12-14T15:00:00.000Z';
      const tBack1 = '2026-12-14T14:00:00.000Z'; // -1 hour!
      const tBack2 = '2026-12-14T12:00:00.000Z'; // -3 hours!
      const tBack3 = '2026-12-14T10:00:00.000Z'; // -5 hours!

      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
         VALUES
           ('tickets', $1, 'INSERT', $2::jsonb, $3::timestamptz)`,
        [ticketId, JSON.stringify({ id: ticketId, ticket_number: 'CLK01', department_id: deptA.id, status: 'waiting', created_at: tFuture }), tFuture]
      );
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
         VALUES
           ('tickets', $1, 'UPDATE', $2::jsonb, $3::timestamptz)`,
        [ticketId, JSON.stringify({ id: ticketId, ticket_number: 'CLK01', department_id: deptA.id, status: 'called', call_count: 1, called_at: tBack1 }), tBack1]
      );
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
         VALUES
           ('tickets', $1, 'UPDATE', $2::jsonb, $3::timestamptz)`,
        [ticketId, JSON.stringify({ id: ticketId, ticket_number: 'CLK01', department_id: deptA.id, status: 'hold', call_count: 1, hold_at: tBack2 }), tBack2]
      );
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
         VALUES
           ('tickets', $1, 'UPDATE', $2::jsonb, $3::timestamptz)`,
        [ticketId, JSON.stringify({ id: ticketId, ticket_number: 'CLK01', department_id: deptA.id, previous_status: 'hold', status: 'waiting', call_count: 1, resumed_at: tBack3 }), tBack3]
      );

      await drainPublisher(pub);

      const events = batches.flat().filter((e) => e.aggregate_id === ticketId);
      assert.deepStrictEqual(events.map((e) => e.aggregate_sequence), [1, 2, 3, 4]);
      assert.deepStrictEqual(events.map((e) => e.event_type), ['ticket.created', 'ticket.called', 'ticket.held', 'ticket.resumed']);
      assert.strictEqual(cloud.tickets.get(`${creds.branchId}:${ticketId}`).status, 'waiting');
      assert.strictEqual(cloud.tickets.get(`${creds.branchId}:${ticketId}`).aggregate_sequence, 4);

      // Also verify counter aggregate with backwards clock (formerly used Math.floor(epoch/1000))
      const counterId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
         VALUES ('counters', $1, 'UPDATE', $2::jsonb, $3::timestamptz)`,
        [counterId, JSON.stringify({ id: counterId, counter_number: 1, status: 'online' }), tFuture]
      );
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
         VALUES ('counters', $1, 'UPDATE', $2::jsonb, $3::timestamptz)`,
        [counterId, JSON.stringify({ id: counterId, counter_number: 1, status: 'serving' }), tBack3]
      );
      const { rows: cRows } = await pool.query(
        `SELECT id, operation_id, entity_type, entity_id, operation, payload, created_at, aggregate_sequence
         FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
        [counterId]
      );
      const mappedCounters = cRows.map((r) => mapOutboxToDomainEvent(r, creds));
      assert.deepStrictEqual(mappedCounters.map((e) => e.aggregate_sequence), [1, 2]);
    });

    // ------------------------------------------------------------------------
    // TEST 6: Non-created event payload & ticket.updated mapping
    // ------------------------------------------------------------------------
    await runTest('6. Non-created ticket events & generic ticket.updated carry full UPSERT fields and strictly increasing sequences', async () => {
      const { deptA } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();
      const ticketId = crypto.randomUUID();

      const { rows: insRows } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('tickets', $1, 'UPDATE', $2::jsonb)
         RETURNING *`,
        [
          ticketId,
          JSON.stringify({
            id: ticketId,
            ticket_number: 'UPD09',
            department_id: deptA.id,
            status: 'waiting',
            previous_status: 'waiting',
            previous_department_id: deptA.id,
            priority: 'emergency',
            call_count: 0,
            qr_token_hash: 'a'.repeat(64)
          })
        ]
      );

      const ev = mapOutboxToDomainEvent(insRows[0], creds);
      assert.strictEqual(ev.event_type, 'ticket.updated');
      assert.strictEqual(ev.aggregate_sequence, 1);
      assert.strictEqual(ev.payload.ticket_number, 'UPD09');
      assert.strictEqual(ev.payload.priority, 'emergency');
      assert.strictEqual(ev.payload.department_id, deptA.id);
      assert.strictEqual(ev.payload.qr_token_hash, 'a'.repeat(64));

      // Ingest directly when no projection exists yet -> safe UPSERT succeeds
      cloud.ingestBatch([ev]);
      const projected = cloud.tickets.get(`${creds.branchId}:${ticketId}`);
      assert.ok(projected);
      assert.strictEqual(projected.status, 'waiting');
      assert.strictEqual(projected.priority, 'emergency');
    });

    // ------------------------------------------------------------------------
    // TEST 7: Duplicate and out-of-order event replay
    // ------------------------------------------------------------------------
    await runTest('7. Duplicate and out-of-order replay preserves final state and idempotent counts', async () => {
      const { deptA, counterA } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();

      const { rows: genRows } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [deptA.id]);
      const ticketId = genRows[0].id;
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterA.id, deptA.id, 'op1']);
      await pool.query('SELECT * FROM fn_hold_ticket($1, $2)', [counterA.id, 'op1']);
      await pool.query('SELECT * FROM fn_resume_ticket($1, $2)', [ticketId, 'op1']);

      const { rows: outboxRows } = await pool.query(
        `SELECT * FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
        [ticketId]
      );
      const events = outboxRows.map((r) => mapOutboxToDomainEvent(r, creds));
      assert.deepStrictEqual(events.map((e) => e.aggregate_sequence), [1, 2, 3, 4]);

      // Replay completely out of order + duplicates: [seq 4, seq 2, seq 4 (dup), seq 1, seq 3, seq 2 (dup)]
      const replayOrder = [events[3], events[1], events[3], events[0], events[2], events[1]];
      const res = cloud.ingestBatch(replayOrder);
      assert.strictEqual(res.body.accepted_count, 4);
      assert.strictEqual(res.body.duplicate_count, 2);

      const projected = cloud.tickets.get(`${creds.branchId}:${ticketId}`);
      assert.strictEqual(projected.status, 'waiting');
      assert.strictEqual(projected.aggregate_sequence, 4);
    });

    // ------------------------------------------------------------------------
    // TEST 8: Restart and recovery (plus outbox pruning) without losing transitions or resetting sequences
    // ------------------------------------------------------------------------
    await runTest('8. Restart, recovery, and outbox pruning preserve per-aggregate sequence continuity', async () => {
      const { deptA, counterA } = await seedBranchEntities(pool);
      const cloud = createCloudProjectionMirror();
      const batches1 = [];
      const pub1 = makePublisher(cloud, batches1);

      const { rows: genRows } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [deptA.id]);
      const ticketId = genRows[0].id;
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counterA.id, deptA.id, 'op1']);
      await drainPublisher(pub1);

      // Simulate old delivered rows being pruned from sync_outbox
      await pool.query(
        `UPDATE head_office_sync_delivery SET delivered_at = NOW() - INTERVAL '30 days'
         WHERE outbox_id IN (SELECT id FROM sync_outbox WHERE entity_id = $1)`,
        [ticketId]
      );
      const pruned = await pub1.pruneDeliveredOutbox({ retentionDays: 7 });
      assert.ok(pruned >= 2, 'Delivered outbox rows for ticket should be pruned');

      // Simulate full publisher restart with fresh instance (and transient failure before recovery)
      await pub1.shutdown();
      await pool.query('SELECT * FROM fn_hold_ticket($1, $2)', [counterA.id, 'op1']);
      await pool.query('SELECT * FROM fn_resume_ticket($1, $2)', [ticketId, 'op1']);

      const batches2 = [];
      const pub2 = new HeadOfficeSyncPublisher({ pool });
      pub2.setPolicyBlocked(false);
      pub2._fetchWatermarksFromEndpoint = async (c) => ({
        statusCode: 200,
        headers: {},
        body: {
          success: true,
          installation_id: c.installationId,
          branch_id: c.branchId,
          sync_protocol_version: 2,
          watermarks: { counters: {}, departments: {}, tickets: {}, questionnaires: {}, feedback_complaints: {} },
          server_time: new Date().toISOString()
        }
      });
      let failFirst = true;
      pub2._postBatchToEndpoint = async (_creds, batch) => {
        if (failFirst) {
          failFirst = false;
          return { statusCode: 503, headers: {}, body: { error: 'Transient outage' } };
        }
        batches2.push(batch);
        return cloud.ingestBatch(batch);
      };

      const failRes = await pub2.syncOnce(25, creds);
      assert.strictEqual(failRes.retryable, true);

      // Simulate second restart after transient failure and force recovery
      await pub2.shutdown();
      const pub3 = makePublisher(cloud, batches2);
      await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NOW() - INTERVAL '1 second'`);
      await drainPublisher(pub3);

      const recoveredTicketEvents = batches2.flat().filter((e) => e.aggregate_type === 'ticket' && e.aggregate_id === ticketId);
      assert.deepStrictEqual(recoveredTicketEvents.map((e) => e.event_type), ['ticket.held', 'ticket.resumed']);
      // Must continue strictly at 3, 4 (NOT reset to 1, 2 after pruning + restart!)
      assert.deepStrictEqual(recoveredTicketEvents.map((e) => e.aggregate_sequence), [3, 4]);

      const { rows: dbRows } = await pool.query('SELECT status FROM tickets WHERE id = $1', [ticketId]);
      const projected = cloud.tickets.get(`${creds.branchId}:${ticketId}`);
      assert.strictEqual(projected.status, normalizeBranchStatusForCloud(dbRows[0].status));
      assert.strictEqual(projected.status, 'waiting');
      assert.strictEqual(projected.aggregate_sequence, 4);
    });
  } finally {
    await pool.end().catch(() => {});
    await superPool.end().catch(() => {});
    cluster.stop();
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDisableCloudSync === undefined) delete process.env.QMS_DISABLE_CLOUD_SYNC;
    else process.env.QMS_DISABLE_CLOUD_SYNC = prevDisableCloudSync;
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in C-4 QMS Universal test suite:', err);
  process.exit(1);
});
