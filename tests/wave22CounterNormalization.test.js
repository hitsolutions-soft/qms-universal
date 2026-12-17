'use strict';

/**
 * ============================================================================
 * QMS Universal — Wave 2.2 Counter Heartbeat Normalization & Mapping Tests
 * ============================================================================
 *
 * Verifies:
 *  1. `normalizeCounterStatus` maps all legacy & current counter statuses cleanly:
 *       active / available / online -> online
 *       busy / serving              -> serving
 *       break / paused              -> paused
 *       disabled / offline          -> offline
 *       closed                      -> closed
 *  2. Exact parity between `counter.heartbeat` and `counter.status_changed`
 *     across all statuses, casing/whitespace variants, enabled/is_deleted flags,
 *     and current_ticket_id presence.
 *  3. `counter.department_assigned` emits department reassignment fields cleanly
 *     without fabricating status/ticket/operator overwrite fields.
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const {
  mapOutboxToDomainEvent,
  normalizeCounterStatus
} = require('../backend/services/branchEventMapper');

const CONTEXT = {
  branchId: '11111111-1111-4111-8111-111111111111',
  installationId: 'a0000001-0000-4000-8000-000000000001',
  timezone: 'Asia/Karachi'
};

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n    ${err && err.stack ? err.stack : err}`);
  }
}

console.log('\n======================================================================');
console.log(' QMS UNIVERSAL — WAVE 2.2 COUNTER NORMALIZATION TEST SUITE');
console.log('======================================================================\n');

const STATUS_CASES = [
  ['active', 'online'],
  ['available', 'online'],
  ['online', 'online'],
  ['  Active  ', 'online'],
  ['AVAILABLE', 'online'],
  ['busy', 'serving'],
  ['serving', 'serving'],
  ['BUSY', 'serving'],
  ['break', 'paused'],
  ['paused', 'paused'],
  ['Break', 'paused'],
  ['disabled', 'offline'],
  ['offline', 'offline'],
  ['DISABLED', 'offline'],
  ['closed', 'closed'],
  ['CLOSED', 'closed'],
  [undefined, 'online'],
  ['', 'online']
];

runTest('1. normalizeCounterStatus maps every supported legacy and canonical status consistently', () => {
  for (const [raw, expected] of STATUS_CASES) {
    const actual = normalizeCounterStatus({ status: raw }, null);
    assert.strictEqual(actual, expected, `Expected ${JSON.stringify(raw)} -> ${expected}, got ${actual}`);
  }

  // Flag overrides
  assert.strictEqual(normalizeCounterStatus({ status: 'active', enabled: false }, null), 'offline');
  assert.strictEqual(normalizeCounterStatus({ status: 'busy', is_deleted: true }, null), 'offline');

  // current_ticket_id promotion on active/available/online, but never overriding offline/disabled/paused/break/closed
  const tkId = crypto.randomUUID();
  assert.strictEqual(normalizeCounterStatus({ status: 'active' }, tkId), 'serving');
  assert.strictEqual(normalizeCounterStatus({ status: 'available' }, tkId), 'serving');
  assert.strictEqual(normalizeCounterStatus({ status: 'online' }, tkId), 'serving');
  assert.strictEqual(normalizeCounterStatus({ status: 'break' }, tkId), 'paused');
  assert.strictEqual(normalizeCounterStatus({ status: 'paused' }, tkId), 'paused');
  assert.strictEqual(normalizeCounterStatus({ status: 'disabled' }, tkId), 'offline');
  assert.strictEqual(normalizeCounterStatus({ status: 'offline' }, tkId), 'offline');
  assert.strictEqual(normalizeCounterStatus({ status: 'closed' }, tkId), 'closed');
});

runTest('2. counter.heartbeat and counter.status_changed produce identical normalized statuses for every input', () => {
  const counterId = crypto.randomUUID();
  const deptId = crypto.randomUUID();

  for (const [raw, expected] of STATUS_CASES) {
    const hbEv = mapOutboxToDomainEvent({
      id: 101,
      operation_id: crypto.randomUUID(),
      entity_type: 'counter_heartbeat',
      entity_id: counterId,
      operation: 'HEARTBEAT',
      aggregate_sequence: 1,
      created_at: '2026-12-15T14:00:00.000Z',
      payload: {
        id: counterId,
        counter_number: 2,
        name: 'Counter 2',
        department_id: deptId,
        status: raw,
        heartbeat_at: '2026-12-15T14:00:00.000Z'
      }
    }, CONTEXT);

    const statusEv = mapOutboxToDomainEvent({
      id: 102,
      operation_id: crypto.randomUUID(),
      entity_type: 'counters',
      entity_id: counterId,
      operation: 'UPDATE',
      aggregate_sequence: 2,
      created_at: '2026-12-15T14:00:01.000Z',
      payload: {
        id: counterId,
        counter_number: 2,
        name: 'Counter 2',
        department_id: deptId,
        status: raw
      }
    }, CONTEXT);

    assert.strictEqual(hbEv.event_type, 'counter.heartbeat');
    assert.strictEqual(statusEv.event_type, 'counter.status_changed');
    assert.strictEqual(hbEv.payload.status, expected, `counter.heartbeat failed for ${JSON.stringify(raw)}`);
    assert.strictEqual(statusEv.payload.status, expected, `counter.status_changed failed for ${JSON.stringify(raw)}`);
    assert.strictEqual(hbEv.payload.status, statusEv.payload.status, `Heartbeat vs status_changed mismatch for ${JSON.stringify(raw)}`);
  }

  // Heartbeat with enabled=false or current_ticket_id also matches status_changed
  const tkId = crypto.randomUUID();
  const hbDisabled = mapOutboxToDomainEvent({
    id: 103,
    operation_id: crypto.randomUUID(),
    entity_type: 'counter_heartbeat',
    entity_id: counterId,
    operation: 'HEARTBEAT',
    payload: { id: counterId, counter_number: 2, status: 'active', enabled: false, heartbeat_at: '2026-12-15T14:01:00.000Z' }
  }, CONTEXT);
  assert.strictEqual(hbDisabled.payload.status, 'offline');

  const hbServing = mapOutboxToDomainEvent({
    id: 104,
    operation_id: crypto.randomUUID(),
    entity_type: 'counter_heartbeat',
    entity_id: counterId,
    operation: 'HEARTBEAT',
    payload: { id: counterId, counter_number: 2, status: 'active', current_ticket_id: tkId, current_ticket_number: 'A101', heartbeat_at: '2026-12-15T14:02:00.000Z' }
  }, CONTEXT);
  assert.strictEqual(hbServing.payload.status, 'serving');
  assert.strictEqual(hbServing.payload.current_ticket_id, tkId);
  assert.strictEqual(hbServing.payload.current_ticket_number, 'A101');
});

runTest('3. counter.department_assigned emits department assignment without status or ticket overwrite fields', () => {
  const counterId = crypto.randomUUID();
  const deptA = crypto.randomUUID();
  const deptB = crypto.randomUUID();

  const assignEv = mapOutboxToDomainEvent({
    id: 201,
    operation_id: crypto.randomUUID(),
    entity_type: 'counters',
    entity_id: counterId,
    operation: 'ASSIGN_DEPARTMENT',
    aggregate_sequence: 5,
    created_at: '2026-12-15T14:05:00.000Z',
    payload: {
      id: counterId,
      counter_number: 4,
      name: 'Express Counter 4',
      previous_department_id: deptA,
      new_department_id: deptB
    }
  }, CONTEXT);

  assert.strictEqual(assignEv.event_type, 'counter.department_assigned');
  assert.strictEqual(assignEv.payload.previous_department_id, deptA);
  assert.strictEqual(assignEv.payload.new_department_id, deptB);
  assert.strictEqual(assignEv.payload.department_id, deptB);
  assert.strictEqual(assignEv.payload.status, undefined);
  assert.strictEqual(assignEv.payload.current_ticket_id, undefined);
  assert.strictEqual(assignEv.payload.current_ticket_number, undefined);
  assert.strictEqual(assignEv.payload.operator_username, undefined);
});

console.log('\n======================================================================');
if (failed === 0) {
  console.log(` ALL ${passed} QMS UNIVERSAL WAVE 2.2 COUNTER TESTS PASSED!`);
} else {
  console.error(` ${failed} of ${passed + failed} QMS UNIVERSAL WAVE 2.2 TESTS FAILED!`);
  process.exitCode = 1;
}
console.log('======================================================================\n');
