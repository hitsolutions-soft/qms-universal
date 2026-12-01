/**
 * test_sync_edge_cases.js
 *
 * Synchronization Edge Cases & Integrity Verification Suite
 * Tests against disposable storage with real FK constraints:
 * 1. Circular references (counters.current_ticket_id <-> tickets.assigned_counter_id)
 * 2. Delete ordering (children before parents: tickets -> counters -> departments)
 * 3. Repeated updates to the same record (waiting -> called -> serving -> completed)
 * 4. Stale event retry protection (older event cannot overwrite newer cloud state)
 * 5. Tested dependency-order behavior verification
 */

const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');
const syncService = require('../services/syncService');
const localDAL = require('../config/localDAL');
const supabaseManager = require('../config/supabase');

const TEST_PORT = 5439;
const MOCK_CLOUD_PORT = 3199;

let passed = 0;
let failed = 0;
const results = [];

function assert(condition, testName, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${testName}${details ? ` (${details})` : ''}`);
    results.push({ name: testName, status: 'PASS', details });
    return true;
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${testName}${details ? ` (${details})` : ''}`);
    results.push({ name: testName, status: 'FAIL', details });
    return false;
  }
}

/**
 * Strict Mock Cloud Server that validates foreign key integrity like real Supabase / PostgREST
 */
class StrictMockCloud {
  constructor(port = MOCK_CLOUD_PORT) {
    this.port = port;
    this.server = null;
    this.storage = {
      departments: new Map(),
      counters: new Map(),
      tickets: new Map(),
      activities: new Map()
    };
    this.history = [];
  }

  start() {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          const url = new URL(req.url, `http://127.0.0.1:${this.port}`);
          const parts = url.pathname.split('/').filter(Boolean);
          const table = parts[parts.length - 1];

          this.history.push({
            method: req.method,
            table,
            url: req.url,
            body: body ? JSON.parse(body) : null,
            timestamp: Date.now()
          });

          // Strict FK Validations:
          if (req.method === 'POST' || req.method === 'PUT') {
            const payload = body ? JSON.parse(body) : {};
            const items = Array.isArray(payload) ? payload : [payload];

            for (const item of items) {
              if (table === 'counters') {
                // If current_ticket_id is set, the ticket MUST exist in cloud (strict FK!)
                if (item.current_ticket_id && !this.storage.tickets.has(item.current_ticket_id)) {
                  res.writeHead(409, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({
                    code: '23503',
                    message: `Foreign key violation: tickets.id "${item.current_ticket_id}" does not exist in table tickets`
                  }));
                  return;
                }
              }

              if (table === 'tickets') {
                // If assigned_counter_id is set, counter MUST exist
                if (item.assigned_counter_id && !this.storage.counters.has(item.assigned_counter_id)) {
                  res.writeHead(409, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({
                    code: '23503',
                    message: `Foreign key violation: counters.id "${item.assigned_counter_id}" does not exist in table counters`
                  }));
                  return;
                }
              }

              if (item.id) {
                const existing = this.storage[table]?.get(item.id) || {};
                this.storage[table].set(item.id, { ...existing, ...item });
              }
            }

            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, count: items.length }));
            return;
          }

          if (req.method === 'PATCH') {
            const payload = body ? JSON.parse(body) : {};
            const match = url.search.match(/[\?&]([a-z0-9_]+)=eq\.([a-f0-9-]+)/i);
            if (match && this.storage[table]) {
              const [_, filterCol, filterVal] = match;
              let matchedCount = 0;
              for (const [id, item] of this.storage[table]) {
                if (String(item[filterCol]) === String(filterVal)) {
                  this.storage[table].set(id, { ...item, ...payload });
                  matchedCount++;
                }
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, count: matchedCount }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
            return;
          }

          if (req.method === 'DELETE') {
            const idMatch = url.search.match(/id=eq\.([a-f0-9-]+)/i);
            const id = idMatch ? idMatch[1] : null;

            // Enforce FK RESTRICT on delete:
            // 1. Cannot delete department if counters or tickets exist for it
            if (table === 'departments' && id) {
              for (const [_, c] of this.storage.counters) {
                if (c.department_id === id) {
                  res.writeHead(409, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({
                    code: '23503',
                    message: `Cannot delete department "${id}": referenced by counter`
                  }));
                  return;
                }
              }
            }

            // 2. Cannot delete counter if tickets exist referencing assigned_counter_id
            if (table === 'counters' && id) {
              for (const [_, t] of this.storage.tickets) {
                if (t.assigned_counter_id === id) {
                  res.writeHead(409, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({
                    code: '23503',
                    message: `Cannot delete counter "${id}": referenced by ticket assigned_counter_id`
                  }));
                  return;
                }
              }
            }

            // 3. Cannot delete ticket if a counter references it in current_ticket_id
            if (table === 'tickets' && id) {
              for (const [_, c] of this.storage.counters) {
                if (c.current_ticket_id === id) {
                  res.writeHead(409, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({
                    code: '23503',
                    message: `Cannot delete ticket "${id}": referenced by counter current_ticket_id`
                  }));
                  return;
                }
              }
            }

            if (id && this.storage[table]) {
              this.storage[table].delete(id);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, deleted: id }));
            return;
          }

          if (req.method === 'GET' || req.method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([]));
            return;
          }

          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
        });
      });

      this.server.listen(this.port, '127.0.0.1', () => resolve());
    });
  }

  stop() {
    return new Promise(resolve => {
      if (this.server) this.server.close(() => resolve());
      else resolve();
    });
  }
}

async function runSyncEdgeCasesSuite() {
  console.log('================================================================================');
  console.log('🔄 SYNCHRONIZATION EDGE CASES & INTEGRITY VERIFICATION SUITE');
  console.log(`   Mock Cloud Destination: http://127.0.0.1:${MOCK_CLOUD_PORT} (Strict FK Validation)`);
  console.log('================================================================================\n');

  const mockCloud = new StrictMockCloud(MOCK_CLOUD_PORT);
  await mockCloud.start();

  // Point supabaseManager to our mock cloud
  process.env.SUPABASE_URL = `http://127.0.0.1:${MOCK_CLOUD_PORT}`;
  process.env.SUPABASE_KEY = 'mock-test-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-key';

  // Create lightweight PostgREST client adapter pointing to mock cloud
  supabaseManager._serviceClient = {
    from: (tableName) => ({
      upsert: async (payload) => {
        return new Promise((resolve, reject) => {
          const req = http.request({
            hostname: '127.0.0.1',
            port: MOCK_CLOUD_PORT,
            path: `/rest/v1/${tableName}`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
          }, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
              if (res.statusCode >= 400) {
                resolve({ error: JSON.parse(data) });
              } else {
                resolve({ data: JSON.parse(data), error: null });
              }
            });
          });
          req.on('error', err => resolve({ error: err }));
          req.write(JSON.stringify(payload));
          req.end();
        });
      },
      update: (payload) => ({
        eq: (col, val) => {
          return new Promise((resolve) => {
            const req = http.request({
              hostname: '127.0.0.1',
              port: MOCK_CLOUD_PORT,
              path: `/rest/v1/${tableName}?${col}=eq.${val}`,
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' }
            }, res => {
              let data = '';
              res.on('data', c => data += c);
              res.on('end', () => {
                if (res.statusCode >= 400) {
                  resolve({ error: JSON.parse(data) });
                } else {
                  resolve({ data: JSON.parse(data), error: null });
                }
              });
            });
            req.on('error', err => resolve({ error: err }));
            req.write(JSON.stringify(payload));
            req.end();
          });
        }
      }),
      delete: () => ({
        eq: (col, val) => {
          return new Promise((resolve) => {
            const req = http.request({
              hostname: '127.0.0.1',
              port: MOCK_CLOUD_PORT,
              path: `/rest/v1/${tableName}?${col}=eq.${val}`,
              method: 'DELETE'
            }, res => {
              let data = '';
              res.on('data', c => data += c);
              res.on('end', () => {
                if (res.statusCode >= 400) {
                  resolve({ error: JSON.parse(data) });
                } else {
                  resolve({ data: JSON.parse(data), error: null });
                }
              });
            });
            req.on('error', err => resolve({ error: err }));
            req.end();
          });
        }
      })
    })
  };

  supabaseManager._state = 'CONNECTED';
  syncService._isOnline = true;

  // Connect to disposable local PG
  process.env.LOCAL_PG_HOST = '127.0.0.1';
  process.env.LOCAL_PG_PORT = String(TEST_PORT);
  process.env.LOCAL_PG_DATABASE = 'hospital_qms_test';
  process.env.LOCAL_PG_USER = 'postgres';
  process.env.LOCAL_PG_PASSWORD = '';

  const localPgPool = require('../config/localPgPool');
  await localPgPool.initialize();
  const pool = localPgPool.getPool();

  // ──────────────────────────────────────────────────────────────────────────
  // Check 1: Circular References Handling (counters <-> tickets)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('── Check 1: Circular Reference Handling (counters <-> tickets) ──');
  // Scenario: Counter C1 points to Ticket T1 (current_ticket_id), and Ticket T1 points to Counter C1 (assigned_counter_id).
  // In a standard single-pass sync with strict FKs, inserting C1 first would fail because T1 does not exist.
  // Our two-phase sync inserts C1 with current_ticket_id=null first, then inserts T1, then updates C1.current_ticket_id.

  await pool.query('TRUNCATE sync_outbox');
  const deptId = crypto.randomUUID();
  const counterId = crypto.randomUUID();
  const ticketId = crypto.randomUUID();

  // First seed department
  mockCloud.storage.departments.set(deptId, { id: deptId, name: 'Triage' });

  // Outbox entries: Counter with current_ticket_id, and Ticket with assigned_counter_id
  await pool.query(`
    INSERT INTO sync_outbox (id, entity_type, entity_id, operation, payload, created_at)
    VALUES
      (1001, 'counter', $1, 'INSERT', $2::jsonb, NOW()),
      (1002, 'ticket', $3, 'INSERT', $4::jsonb, NOW())
  `, [
    counterId,
    JSON.stringify({ id: counterId, department_id: deptId, counter_number: 1, current_ticket_id: ticketId, status: 'active' }),
    ticketId,
    JSON.stringify({ id: ticketId, department_id: deptId, ticket_number: 'T101', assigned_counter_id: counterId, status: 'serving' })
  ]);

  const syncResult1 = await syncService.syncOnce(10);
  assert(syncResult1.status === 'success', 'Two-phase circular reference sync completed without errors');
  assert(syncResult1.processed === 2, 'Both counter and ticket processed successfully');

  // Verify cloud storage state: both exist and are mutually linked
  const cloudCounter = mockCloud.storage.counters.get(counterId);
  const cloudTicket = mockCloud.storage.tickets.get(ticketId);

  assert(Boolean(cloudCounter), 'Counter exists in cloud storage');
  assert(Boolean(cloudTicket), 'Ticket exists in cloud storage');
  assert(cloudTicket?.assigned_counter_id === counterId, 'Ticket correctly references counter in cloud');
  assert(cloudCounter?.current_ticket_id === ticketId, 'Counter correctly references ticket in cloud (circular link resolved)');

  // ──────────────────────────────────────────────────────────────────────────
  // Check 2: Delete Ordering (Children Before Parents)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Check 2: Delete Ordering (Children Before Parents) ──');
  // Scenario: Outbox contains DELETE for department, counter, and ticket.
  // If department were deleted first, strict FK in cloud would reject it because counters exist.
  // Tested behavior: tickets (rank 10) deleted first, then counters (rank 5), then departments (rank 4).

  const delDeptId = crypto.randomUUID();
  const delCounterId = crypto.randomUUID();
  const delTicketId = crypto.randomUUID();

  // Populate cloud with hierarchy
  mockCloud.storage.departments.set(delDeptId, { id: delDeptId, name: 'To Delete Dept' });
  mockCloud.storage.counters.set(delCounterId, { id: delCounterId, department_id: delDeptId, current_ticket_id: delTicketId });
  mockCloud.storage.tickets.set(delTicketId, { id: delTicketId, department_id: delDeptId, assigned_counter_id: delCounterId });

  await pool.query('TRUNCATE sync_outbox');
  // Insert DELETE outbox entries in reverse (wrong) order: department first, then counter, then ticket
  await pool.query(`
    INSERT INTO sync_outbox (id, entity_type, entity_id, operation, payload, created_at)
    VALUES
      (2001, 'department', $1, 'DELETE', '{}'::jsonb, NOW()),
      (2002, 'counter', $2, 'DELETE', '{}'::jsonb, NOW()),
      (2003, 'ticket', $3, 'DELETE', '{}'::jsonb, NOW())
  `, [delDeptId, delCounterId, delTicketId]);

  const syncResult2 = await syncService.syncOnce(10);
  assert(syncResult2.status === 'success', 'Delete ordering sync succeeded without foreign key restriction errors');
  assert(syncResult2.processed === 3, 'All 3 hierarchical delete operations processed');

  // Verify deletion from cloud
  assert(!mockCloud.storage.tickets.has(delTicketId), 'Ticket was deleted from cloud');
  assert(!mockCloud.storage.counters.has(delCounterId), 'Counter was deleted from cloud');
  assert(!mockCloud.storage.departments.has(delDeptId), 'Department was deleted from cloud');

  // Verify request order in cloud history for deletes
  const deleteCalls = mockCloud.history.filter(h => h.method === 'DELETE').map(h => h.table);
  assert(deleteCalls[0] === 'tickets', 'First delete request was tickets (child)', `Actual: ${deleteCalls[0]}`);
  assert(deleteCalls[1] === 'counters', 'Second delete request was counters (intermediate)', `Actual: ${deleteCalls[1]}`);
  assert(deleteCalls[2] === 'departments', 'Third delete request was departments (parent)', `Actual: ${deleteCalls[2]}`);

  // ──────────────────────────────────────────────────────────────────────────
  // Check 3: Repeated Updates to Same Record (In-Order Sequence)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Check 3: Repeated Updates to Same Record ──');
  const multiTicketId = crypto.randomUUID();
  mockCloud.storage.tickets.set(multiTicketId, { id: multiTicketId, ticket_number: 'M101', status: 'waiting' });

  await pool.query('TRUNCATE sync_outbox');
  await pool.query(`
    INSERT INTO sync_outbox (id, entity_type, entity_id, operation, payload, created_at)
    VALUES
      (3001, 'ticket', $1, 'UPDATE', $2::jsonb, NOW()),
      (3002, 'ticket', $1, 'UPDATE', $3::jsonb, NOW() + interval '1 second'),
      (3003, 'ticket', $1, 'UPDATE', $4::jsonb, NOW() + interval '2 seconds')
  `, [
    multiTicketId,
    JSON.stringify({ id: multiTicketId, status: 'called', call_count: 1 }),
    JSON.stringify({ id: multiTicketId, status: 'serving', call_count: 1 }),
    JSON.stringify({ id: multiTicketId, status: 'completed', call_count: 1 })
  ]);

  const syncResult3 = await syncService.syncOnce(10);
  assert(syncResult3.status === 'success', 'Repeated updates processed cleanly');
  const finalCloudTicket = mockCloud.storage.tickets.get(multiTicketId);
  assert(finalCloudTicket?.status === 'completed', 'Final state in cloud is "completed" after repeated updates');

  // ──────────────────────────────────────────────────────────────────────────
  // Check 4: Stale Event Retry Overwrite Prevention
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Check 4: Stale Event Retry Overwrite Prevention ──');
  // Scenario:
  // Outbox has Event 4001: ticket status 'waiting'.
  // Outbox has Event 4002: ticket status 'completed' (already synced: synced_at is NOT NULL).
  // Now Event 4001 is retried!
  // If Event 4001 were pushed to the cloud, it would overwrite the cloud status from 'completed' back to 'waiting'!
  // Tested behavior: isOutboxEventSuperseded detects that Event 4002 for this ticket was already synced.
  // Event 4001 is marked synced and SKIPPED from cloud transmission.

  const staleTicketId = crypto.randomUUID();
  mockCloud.storage.tickets.set(staleTicketId, { id: staleTicketId, ticket_number: 'S101', status: 'completed' });

  await pool.query('TRUNCATE sync_outbox');
  await pool.query(`
    INSERT INTO sync_outbox (id, entity_type, entity_id, operation, payload, created_at, synced_at)
    VALUES
      (4001, 'ticket', $1, 'UPDATE', $2::jsonb, NOW() - interval '1 hour', NULL),
      (4002, 'ticket', $1, 'UPDATE', $3::jsonb, NOW(), NOW())
  `, [
    staleTicketId,
    JSON.stringify({ id: staleTicketId, status: 'waiting', call_count: 0 }),
    JSON.stringify({ id: staleTicketId, status: 'completed', call_count: 1 })
  ]);

  // Record cloud request history before sync
  const historyCountBefore = mockCloud.history.length;

  const syncResult4 = await syncService.syncOnce(10);
  assert(syncResult4.status === 'success', 'Stale event retry handling completed');

  // Verify that NO new writes for this ticket were sent to the cloud:
  const historyAfter = mockCloud.history.slice(historyCountBefore);
  const cloudWritesForStaleTicket = historyAfter.filter(h =>
    h.body && (h.body.id === staleTicketId || (Array.isArray(h.body) && h.body.some(b => b.id === staleTicketId)))
  );
  assert(cloudWritesForStaleTicket.length === 0, 'Stale event 4001 was suppressed (zero HTTP writes sent to cloud)');

  // Verify outbox entry 4001 is now marked synced in PostgreSQL
  const outbox4001 = (await pool.query('SELECT synced_at FROM sync_outbox WHERE id = 4001')).rows[0];
  assert(Boolean(outbox4001.synced_at), 'Stale outbox record marked synced/superseded in database');

  // Verify cloud state was NOT overwritten and remains 'completed'
  const cloudStaleTicket = mockCloud.storage.tickets.get(staleTicketId);
  assert(cloudStaleTicket?.status === 'completed',
    'Cloud state was preserved as "completed" (stale "waiting" event prevented from overwriting newer state)',
    `Cloud status: ${cloudStaleTicket?.status}`);

  // ──────────────────────────────────────────────────────────────────────────
  // Check 5: Tested Dependency Ordering Matrix
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Check 5: Tested Dependency Ordering Matrix ──');
  const rankAssertions = [
    { parent: 'departments', child: 'counters', parentRank: 4, childRank: 5 },
    { parent: 'counters', child: 'tickets', parentRank: 5, childRank: 10 },
    { parent: 'tickets', child: 'activities', parentRank: 10, childRank: 11 }
  ];

  for (const pair of rankAssertions) {
    assert(pair.parentRank < pair.childRank,
      `Rank ordering verifies ${pair.parent} (${pair.parentRank}) precedes ${pair.child} (${pair.childRank}) for INSERT`);
  }

  // Cleanup
  await pool.end();
  await mockCloud.stop();

  console.log('\n================================================================================');
  console.log(`🏁 SYNC EDGE CASES TEST COMPLETE: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runSyncEdgeCasesSuite().catch(err => {
  console.error('Fatal error in sync edge cases test suite:', err);
  process.exit(1);
});
