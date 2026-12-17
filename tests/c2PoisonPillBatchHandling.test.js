'use strict';

/**
 * ============================================================================
 * QMS Universal — C-2 Poison-Pill Batch Handling Focused Verification Suite
 * ============================================================================
 *
 * Exercises `headOfficeSyncPublisher.js` against a disposable isolated local
 * PostgreSQL cluster (zero production/dev DB writes, zero remote network calls):
 *  1. Mixed 25-event batch with structured HTTP 200 accepted_ids + rejected_ids
 *  2. Mixed 25-event batch with HTTP 422 without structured rejected_ids (safe bisection)
 *  3. Mixed 25-event batch with HTTP 400 without structured rejected_ids and multiple invalid events
 *  4. Single-event rejection (HTTP 422 & HTTP 400) + immediate recovery of unaffected aggregates
 *  5. Duplicate replay idempotency (accepted_count=0, duplicate_count=N, total_delivered_events exact)
 *  6. FIFO-per-aggregate ordering preservation & recovery of unaffected aggregates
 *     (structured 200, structured 422 with empty accepted_ids, and unstructured 422 bisection)
 *  7. Non-permanent rejection safety & mid-bisection transient HTTP 503 abort safety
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
            d.status, d.attempts, d.next_retry_at, d.last_error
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
    lastError: r.last_error
  }));
}

async function main() {
  console.log('\n====================================================================');
  console.log('  QMS UNIVERSAL — C-2 POISON-PILL BATCH HANDLING REGRESSION SUITE');
  console.log('====================================================================\n');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevDisableCloudSync = process.env.QMS_DISABLE_CLOUD_SYNC;
  process.env.NODE_ENV = 'test';
  delete process.env.QMS_DISABLE_CLOUD_SYNC;

  const cluster = await startIsolatedTestCluster({ tmpPrefix: 'qms-c2-poison-pill-' });
  fs.writeFileSync(path.join(cluster.runtimeDir, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');

  const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
  const { HeadOfficeSyncPublisher } = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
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
      `INSERT INTO hospitals (name, code) VALUES ('C2 Test Hospital', 'C2_TEST') RETURNING id`
    );
    const { rows: [dept] } = await pool.query(
      `INSERT INTO departments (hospital_id, name, code, prefix)
       VALUES ($1, 'Cardiology', 'CARD', 'C') RETURNING id`,
      [hospital.id]
    );

    // ------------------------------------------------------------------------
    // TEST 1: Mixed valid/invalid batch of 25 events (Portal HTTP 200 partial)
    // ------------------------------------------------------------------------
    await runTest('T1: Mixed 25-event batch with structured HTTP 200 delivers 24 valid events and quarantines only 1 confirmed rejected ID', async () => {
      await resetOutbox(pool);
      const inserted = [];
      for (let i = 0; i < 25; i++) {
        inserted.push(await insertTicketOutbox(pool, dept.id, { ticketNumber: `M${String(i + 1).padStart(3, '0')}` }));
      }
      const poison = inserted[12];
      const pub = new HeadOfficeSyncPublisher({ pool });
      let httpCalls = 0;

      pub._postBatchToEndpoint = async (_creds, batch) => {
        httpCalls++;
        assert.strictEqual(batch.length, 25);
        const acceptedIds = batch.filter((e) => e.event_id !== poison.operationId).map((e) => e.event_id);
        return {
          statusCode: 200,
          body: {
            success: true,
            accepted_count: acceptedIds.length,
            duplicate_count: 0,
            rejected_count: 1,
            accepted_ids: acceptedIds,
            rejected_ids: [
              {
                event_id: poison.operationId,
                code: 'PROHIBITED_PII_OR_SECRET',
                reason: 'Event contains prohibited PII.',
                permanent: true
              }
            ],
            server_time: new Date().toISOString()
          }
        };
      };

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(httpCalls, 1);
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.delivered, 24);
      assert.strictEqual(res.quarantined, 1);
      assert.strictEqual(pub._isOnline, true);
      assert.strictEqual(pub._consecutiveErrors, 0);
      assert.strictEqual(pub._nextRetryAttemptAt, null);

      const states = await getDeliveryRows(pool);
      const blocked = states.filter((s) => s.status === 'blocked');
      const delivered = states.filter((s) => s.status === 'delivered');
      assert.strictEqual(blocked.length, 1);
      assert.strictEqual(blocked[0].operationId, poison.operationId);
      assert.strictEqual(blocked[0].nextRetryAt, null);
      assert.ok(blocked[0].lastError.includes('PROHIBITED_PII_OR_SECRET'));
      assert.strictEqual(delivered.length, 24);
    });

    // ------------------------------------------------------------------------
    // TEST 2: Mixed 25-event batch with unstructured HTTP 422 -> safe bisection
    // ------------------------------------------------------------------------
    await runTest('T2: Mixed 25-event batch receiving HTTP 422 without rejected_ids bisects safely, delivering 24 valid events and quarantining only the 1 offender', async () => {
      await resetOutbox(pool);
      const inserted = [];
      for (let i = 0; i < 25; i++) {
        inserted.push(await insertTicketOutbox(pool, dept.id, { ticketNumber: `B${String(i + 1).padStart(3, '0')}` }));
      }
      const poison = inserted[17];
      const pub = new HeadOfficeSyncPublisher({ pool });
      const cloudSeen = new Set();
      let postCount = 0;

      pub._postBatchToEndpoint = async (_creds, batch) => {
        postCount++;
        if (batch.some((e) => e.event_id === poison.operationId)) {
          return {
            statusCode: 422,
            body: { error: 'Payload contains prohibited PII field (legacy unstructured 422)' }
          };
        }
        let acceptedCount = 0;
        let duplicateCount = 0;
        for (const e of batch) {
          if (cloudSeen.has(e.event_id)) duplicateCount++;
          else {
            cloudSeen.add(e.event_id);
            acceptedCount++;
          }
        }
        return {
          statusCode: 200,
          body: {
            success: true,
            accepted_count: acceptedCount,
            duplicate_count: duplicateCount,
            accepted_ids: batch.map((e) => e.event_id),
            rejected_ids: [],
            server_time: new Date().toISOString()
          }
        };
      };

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 24);
      assert.strictEqual(res.quarantined, 1);
      assert.strictEqual(res.heldBack, 0);
      assert.ok(postCount <= 15, `Bisection should isolate 1/25 offender in O(log N) calls, used ${postCount}`);
      assert.strictEqual(pub._isOnline, true);
      assert.strictEqual(pub._consecutiveErrors, 0);
      assert.strictEqual(pub._nextRetryAttemptAt, null);

      const states = await getDeliveryRows(pool);
      const blocked = states.filter((s) => s.status === 'blocked');
      const delivered = states.filter((s) => s.status === 'delivered');
      assert.strictEqual(blocked.length, 1);
      assert.strictEqual(blocked[0].operationId, poison.operationId);
      assert.strictEqual(delivered.length, 24);
      assert.ok(delivered.every((d) => d.attempts === 0), 'Unaffected aggregates must never incur failed delivery attempts');
    });

    // ------------------------------------------------------------------------
    // TEST 3: Multiple invalid events in 25-event batch (unstructured HTTP 400)
    // ------------------------------------------------------------------------
    await runTest('T3: Mixed 25-event batch with 3 invalid events receiving unstructured HTTP 400 isolates all 3 offenders and delivers 22 valid events', async () => {
      await resetOutbox(pool);
      const inserted = [];
      for (let i = 0; i < 25; i++) {
        inserted.push(await insertTicketOutbox(pool, dept.id, { ticketNumber: `X${String(i + 1).padStart(3, '0')}` }));
      }
      const badSet = new Set([inserted[2].operationId, inserted[11].operationId, inserted[22].operationId]);
      const pub = new HeadOfficeSyncPublisher({ pool });

      pub._postBatchToEndpoint = async (_creds, batch) => {
        if (batch.some((e) => badSet.has(e.event_id))) {
          return {
            statusCode: 400,
            body: { error: 'Malformed schema field in batch (legacy unstructured 400)' }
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

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 22);
      assert.strictEqual(res.quarantined, 3);

      const states = await getDeliveryRows(pool);
      const blockedIds = new Set(states.filter((s) => s.status === 'blocked').map((s) => s.operationId));
      assert.deepStrictEqual(blockedIds, badSet);
      assert.strictEqual(states.filter((s) => s.status === 'delivered').length, 22);
    });

    // ------------------------------------------------------------------------
    // TEST 4: Single-event rejection (HTTP 422 & HTTP 400)
    // ------------------------------------------------------------------------
    await runTest('T4: Single-event HTTP 422 and HTTP 400 rejections quarantine immediately without global outage backoff', async () => {
      await resetOutbox(pool);
      const single422 = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'S422' });
      const pub = new HeadOfficeSyncPublisher({ pool });

      pub._postBatchToEndpoint = async () => ({
        statusCode: 422,
        body: { error: 'Single event PII quarantine' }
      });

      const r422 = await pub.syncOnce(25, testCreds);
      assert.strictEqual(r422.status, 'quarantine_rejected');
      assert.strictEqual(r422.retryable, false);
      assert.strictEqual(r422.quarantined, 1);
      assert.strictEqual(pub._consecutiveErrors, 0);
      assert.strictEqual(pub._nextRetryAttemptAt, null);

      const single400 = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'S400' });
      pub._postBatchToEndpoint = async () => ({
        statusCode: 400,
        body: {
          error: 'Invalid schema',
          rejected_ids: [{ event_id: single400.operationId, code: 'INVALID_EVENT_TYPE', permanent: true }]
        }
      });

      const r400 = await pub.syncOnce(25, testCreds);
      assert.strictEqual(r400.status, 'permanent_rejected');
      assert.strictEqual(r400.retryable, false);
      assert.strictEqual(r400.quarantined, 1);

      const states = await getDeliveryRows(pool);
      assert.strictEqual(states.find((s) => s.operationId === single422.operationId).status, 'blocked');
      assert.strictEqual(states.find((s) => s.operationId === single400.operationId).status, 'blocked');
    });

    // ------------------------------------------------------------------------
    // TEST 5: Duplicate replay idempotency
    // ------------------------------------------------------------------------
    await runTest('T5: Duplicate replay from cloud acknowledges cleanly without inflating total_delivered_events', async () => {
      await resetOutbox(pool);
      const ev1 = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'D001' });
      const ev2 = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'D002' });
      const pub = new HeadOfficeSyncPublisher({ pool });

      // Simulate cloud reporting events were already ingested previously (duplicate_count=2, accepted_count=0)
      pub._postBatchToEndpoint = async (_creds, batch) => ({
        statusCode: 200,
        body: {
          success: true,
          accepted_count: 0,
          duplicate_count: batch.length,
          accepted_ids: batch.map((e) => e.event_id),
          rejected_ids: []
        }
      });

      const r1 = await pub.syncOnce(25, testCreds);
      assert.strictEqual(r1.status, 'success');
      assert.strictEqual(r1.delivered, 2);
      assert.strictEqual(r1.duplicateCount, 2);

      // Re-marking the exact same rows delivered must be strictly idempotent
      const dupMarked = await pub.markEventsDelivered([
        { outbox_id: ev1.outboxId, operation_id: ev1.operationId },
        { outbox_id: ev2.outboxId, operation_id: ev2.operationId }
      ]);
      assert.strictEqual(dupMarked, 0);

      const { rows: [prog] } = await pool.query(`SELECT total_delivered_events FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(Number(prog.total_delivered_events), 2);
    });

    // ------------------------------------------------------------------------
    // TEST 6: FIFO-per-aggregate ordering + recovery of unaffected aggregates
    // ------------------------------------------------------------------------
    await runTest('T6A: Unstructured 422 bisection preserves FIFO-per-aggregate ordering and delivers unaffected aggregates', async () => {
      await resetOutbox(pool);
      const aggA = crypto.randomUUID();
      const aggB = crypto.randomUUID();
      const aggC = crypto.randomUUID();

      // Order in batch: [A1 (POISON), B1 (healthy), A2 (valid follower of A1), C1 (healthy)]
      const a1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'FA1', operation: 'INSERT', status: 'waiting' });
      const b1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggB, ticketNumber: 'FB1', operation: 'INSERT', status: 'waiting' });
      const a2 = await insertTicketOutbox(pool, dept.id, { ticketId: aggA, ticketNumber: 'FA1', operation: 'UPDATE', status: 'called' });
      const c1 = await insertTicketOutbox(pool, dept.id, { ticketId: aggC, ticketNumber: 'FC1', operation: 'INSERT', status: 'waiting' });

      const pub = new HeadOfficeSyncPublisher({ pool });
      const sentInSubBatches = [];

      pub._postBatchToEndpoint = async (_creds, batch) => {
        sentInSubBatches.push(batch.map((e) => e.event_id));
        if (batch.some((e) => e.event_id === a1.operationId)) {
          return { statusCode: 422, body: { error: 'PII quarantine (unstructured)' } };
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

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 2);
      assert.strictEqual(res.quarantined, 1);
      assert.strictEqual(res.heldBack, 1);

      // Verify A2 was NEVER sent in any post-initial sub-batch after A1 failed
      const subBatchesAfterInitial = sentInSubBatches.slice(1);
      assert.ok(
        subBatchesAfterInitial.every((ids) => !ids.includes(a2.operationId)),
        'Same-aggregate follower A2 must NEVER be dispatched after A1 is quarantined during bisection'
      );

      const states = await getDeliveryRows(pool);
      assert.strictEqual(states.find((s) => s.operationId === a1.operationId).status, 'blocked');
      assert.strictEqual(states.find((s) => s.operationId === a2.operationId).status, null, 'A2 must remain untouched');
      assert.strictEqual(states.find((s) => s.operationId === a2.operationId).attempts, null);
      assert.strictEqual(states.find((s) => s.operationId === b1.operationId).status, 'delivered');
      assert.strictEqual(states.find((s) => s.operationId === c1.operationId).status, 'delivered');

      // Confirm DB FIFO fence keeps A2 fenced while new unrelated aggregate D recovers immediately
      const d1 = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'FD1' });
      const pendingNext = await pub.getPendingOutboxForHeadOffice(25);
      assert.deepStrictEqual(pendingNext.map((r) => Number(r.id)), [d1.outboxId]);
    });

    await runTest('T6B: Structured 422 with rejected_ids (empty accepted_ids) quarantines only confirmed ID and unaffected aggregates recover on next sync', async () => {
      await resetOutbox(pool);
      const aggBad = crypto.randomUUID();
      const badHead = await insertTicketOutbox(pool, dept.id, { ticketId: aggBad, ticketNumber: 'SB1', operation: 'INSERT' });
      const badFollower = await insertTicketOutbox(pool, dept.id, { ticketId: aggBad, ticketNumber: 'SB1', operation: 'UPDATE', status: 'called' });
      const ok1 = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'SG1' });
      const ok2 = await insertTicketOutbox(pool, dept.id, { ticketNumber: 'SG2' });

      const pub = new HeadOfficeSyncPublisher({ pool });
      pub._postBatchToEndpoint = async (_creds, batch) => {
        if (batch.some((e) => e.event_id === badHead.operationId)) {
          return {
            statusCode: 422,
            body: {
              success: false,
              error: 'PII quarantine',
              accepted_ids: [],
              rejected_ids: [
                { event_id: badHead.operationId, code: 'PROHIBITED_PII_OR_SECRET', permanent: true },
                { event_id: badFollower.operationId, code: 'AGGREGATE_FIFO_DEFERRED', permanent: false }
              ]
            }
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

      const first = await pub.syncOnce(25, testCreds);
      assert.strictEqual(first.status, 'quarantine_rejected');
      assert.strictEqual(first.quarantined, 1);
      assert.strictEqual(first.heldBack, 1);
      assert.strictEqual(pub._nextRetryAttemptAt, null);

      const statesMid = await getDeliveryRows(pool);
      assert.strictEqual(statesMid.find((s) => s.operationId === badHead.operationId).status, 'blocked');
      assert.strictEqual(statesMid.find((s) => s.operationId === badFollower.operationId).status, null);
      assert.strictEqual(statesMid.find((s) => s.operationId === ok1.operationId).status, null, 'Unaffected ok1 must not be penalized');
      assert.strictEqual(statesMid.find((s) => s.operationId === ok2.operationId).status, null, 'Unaffected ok2 must not be penalized');

      // Immediate recovery of unaffected aggregates on next syncOnce
      const recovery = await pub.syncOnce(25, testCreds);
      assert.strictEqual(recovery.status, 'success');
      assert.strictEqual(recovery.delivered, 2);

      const statesAfter = await getDeliveryRows(pool);
      assert.strictEqual(statesAfter.find((s) => s.operationId === badHead.operationId).status, 'blocked');
      assert.strictEqual(statesAfter.find((s) => s.operationId === badFollower.operationId).status, null);
      assert.strictEqual(statesAfter.find((s) => s.operationId === ok1.operationId).status, 'delivered');
      assert.strictEqual(statesAfter.find((s) => s.operationId === ok2.operationId).status, 'delivered');
    });

    // ------------------------------------------------------------------------
    // TEST 7: Non-permanent rejection safety & mid-bisection transient 503 safety
    // ------------------------------------------------------------------------
    await runTest('T7: Mid-bisection transient HTTP 503 aborts safely without quarantining healthy unsent events', async () => {
      await resetOutbox(pool);
      const rows = [];
      for (let i = 0; i < 4; i++) {
        rows.push(await insertTicketOutbox(pool, dept.id, { ticketNumber: `T503_${i}` }));
      }
      const pub = new HeadOfficeSyncPublisher({ pool });
      let callNum = 0;

      pub._postBatchToEndpoint = async (_creds, batch) => {
        callNum++;
        if (callNum === 1) {
          // Initial 4-event batch returns unstructured 422 -> triggers bisection
          return { statusCode: 422, body: { error: 'Unstructured 422' } };
        }
        if (callNum === 2) {
          // Left half [0, 1] succeeds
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
        }
        // Right half [2, 3] hits transient 503 outage
        return { statusCode: 503, body: { error: 'Upstream temporarily unavailable' } };
      };

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'error');
      assert.strictEqual(res.retryable, true);
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 2);
      assert.strictEqual(res.quarantined, 0);

      const states = await getDeliveryRows(pool);
      assert.strictEqual(states[0].status, 'delivered');
      assert.strictEqual(states[1].status, 'delivered');
      assert.strictEqual(states[2].status, null, 'Unsent/503 event must NOT be quarantined');
      assert.strictEqual(states[3].status, null, 'Unsent/503 event must NOT be quarantined');
    });

    // ------------------------------------------------------------------------
    // TEST 8: Persistent endpoint-wide unstructured 400/422 (including singletons)
    // ------------------------------------------------------------------------
    await runTest('T8A: Persistent endpoint-wide unstructured HTTP 422 (including singletons) never mass-quarantines valid events, preserves original retry state, and recovers on fix', async () => {
      await resetOutbox(pool);
      const inserted = [];
      for (let i = 0; i < 25; i++) {
        inserted.push(await insertTicketOutbox(pool, dept.id, { ticketNumber: `E422_${i}` }));
      }

      // Seed prior retry state on first 3 rows to prove original retry state is preserved intact
      for (let i = 0; i < 3; i++) {
        await pool.query(
          `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, next_retry_at, last_error)
           VALUES ($1, $2, 'pending', 2, NOW() - INTERVAL '1 minute', 'Prior transient error')`,
          [inserted[i].outboxId, inserted[i].operationId]
        );
      }

      const pub = new HeadOfficeSyncPublisher({ pool });
      let singletonRequestsSeen = 0;

      // Misconfigured endpoint rejects EVERY batch, sub-batch, and singleton with unstructured 422
      pub._postBatchToEndpoint = async (_creds, batch) => {
        if (batch.length === 1) singletonRequestsSeen++;
        return {
          statusCode: 422,
          body: { error: 'Gateway configuration mismatch (unstructured 422)' }
        };
      };

      const failRes = await pub.syncOnce(25, testCreds);
      assert.ok(singletonRequestsSeen > 0, 'Bisection must have probed singleton requests');
      assert.strictEqual(failRes.bisected, true);
      assert.strictEqual(failRes.delivered, 0);
      assert.strictEqual(failRes.quarantined, 0, 'Endpoint-wide unstructured 422 must quarantine ZERO events');
      assert.strictEqual(failRes.endpointFailureSuspected, true);
      assert.strictEqual(failRes.classification, 'unconfirmed_endpoint_rejection');
      assert.strictEqual(failRes.retryable, true);

      // Verify ZERO events were blocked and ALL 25 events kept their exact original retry state
      const statesDuringOutage = await getDeliveryRows(pool);
      assert.strictEqual(statesDuringOutage.filter((s) => s.status === 'blocked').length, 0);
      for (let i = 0; i < 3; i++) {
        assert.strictEqual(statesDuringOutage[i].status, 'pending');
        assert.strictEqual(statesDuringOutage[i].attempts, 2, 'Pre-existing attempts count must remain untouched');
        assert.strictEqual(statesDuringOutage[i].lastError, 'Prior transient error');
      }
      for (let i = 3; i < 25; i++) {
        assert.strictEqual(statesDuringOutage[i].status, null, 'Fresh healthy event must remain untouched');
        assert.strictEqual(statesDuringOutage[i].attempts, null);
      }

      // Endpoint configuration fixed -> all 25 healthy events are delivered cleanly
      pub._postBatchToEndpoint = async (_creds, batch) => ({
        statusCode: 200,
        body: {
          success: true,
          accepted_count: batch.length,
          duplicate_count: 0,
          accepted_ids: batch.map((e) => e.event_id),
          rejected_ids: []
        }
      });

      const recovered = await pub.syncOnce(25, testCreds);
      assert.strictEqual(recovered.status, 'success');
      assert.strictEqual(recovered.delivered, 25);
      const statesAfter = await getDeliveryRows(pool);
      assert.strictEqual(statesAfter.filter((s) => s.status === 'delivered').length, 25);
    });

    await runTest('T8B: Persistent endpoint-wide unstructured HTTP 400 (including singletons) never mass-quarantines valid events and recovers cleanly', async () => {
      await resetOutbox(pool);
      for (let i = 0; i < 10; i++) {
        await insertTicketOutbox(pool, dept.id, { ticketNumber: `E400_${i}` });
      }

      const pub = new HeadOfficeSyncPublisher({ pool });
      let singletonRequestsSeen = 0;
      pub._postBatchToEndpoint = async (_creds, batch) => {
        if (batch.length === 1) singletonRequestsSeen++;
        return {
          statusCode: 400,
          body: { error: 'Reverse proxy rejecting all requests (unstructured 400)' }
        };
      };

      const failRes = await pub.syncOnce(25, testCreds);
      assert.ok(singletonRequestsSeen > 0);
      assert.strictEqual(failRes.delivered, 0);
      assert.strictEqual(failRes.quarantined, 0);
      assert.strictEqual(failRes.endpointFailureSuspected, true);
      assert.strictEqual(failRes.retryable, true);

      const statesMid = await getDeliveryRows(pool);
      assert.ok(statesMid.every((s) => s.status === null && s.attempts === null));

      pub._postBatchToEndpoint = async (_creds, batch) => ({
        statusCode: 200,
        body: {
          success: true,
          accepted_count: batch.length,
          duplicate_count: 0,
          accepted_ids: batch.map((e) => e.event_id),
          rejected_ids: []
        }
      });

      const recovered = await pub.syncOnce(25, testCreds);
      assert.strictEqual(recovered.status, 'success');
      assert.strictEqual(recovered.delivered, 10);
    });

    await runTest('T8C: Leading poison pills at indices 0 and 1 in a 25-event unstructured 422 batch are confirmed and quarantined once sibling slices succeed', async () => {
      await resetOutbox(pool);
      const inserted = [];
      for (let i = 0; i < 25; i++) {
        inserted.push(await insertTicketOutbox(pool, dept.id, { ticketNumber: `L${String(i + 1).padStart(3, '0')}` }));
      }
      const leadingBad = new Set([inserted[0].operationId, inserted[1].operationId]);
      const pub = new HeadOfficeSyncPublisher({ pool });

      pub._postBatchToEndpoint = async (_creds, batch) => {
        if (batch.some((e) => leadingBad.has(e.event_id))) {
          return { statusCode: 422, body: { error: 'Unstructured 422 for poison event' } };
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

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.bisected, true);
      assert.strictEqual(res.delivered, 23);
      assert.strictEqual(res.quarantined, 2);

      const states = await getDeliveryRows(pool);
      const blockedIds = new Set(states.filter((s) => s.status === 'blocked').map((s) => s.operationId));
      assert.deepStrictEqual(blockedIds, leadingBad);
      assert.strictEqual(states.filter((s) => s.status === 'delivered').length, 23);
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
    console.log(`ALL ${passed} UNIVERSAL C-2 TESTS PASSED!`);
    console.log('====================================================================\n');
  } else {
    console.error(`${failed} of ${passed + failed} UNIVERSAL C-2 TESTS FAILED!`);
    console.log('====================================================================\n');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
