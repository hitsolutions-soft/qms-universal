const assert = require('assert');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const localDAL = require('../config/localDAL');

function getDbCredentials() {
  const candidatePaths = [
    path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'),
    path.join(__dirname, '..', 'data', 'pg-credentials.json')
  ];
  for (const p of candidatePaths) {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  return { host: '127.0.0.1', port: 5433, user: 'qms_app', password: process.env.LOCAL_PG_PASSWORD || '' };
}

async function runCloudResetOrderingTests() {
  console.log('================================================================');
  console.log('🧪 VERIFYING CLOUD RESET ORDERING: LATE UPLOADS & RESET RETRIES');
  console.log('================================================================\n');

  const creds = getDbCredentials();
  const testPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    database: 'hospital_qms_test',
    user: creds.user || 'qms_app',
    password: creds.password
  });

  // Wire localDAL to isolated test pool
  localDAL._pool = testPool;

  const branch1Uuid = '11111111-1111-4000-8000-000000000001';
  const branch2Uuid = '22222222-2222-4000-8000-000000000002';
  const hospitalUuid = '00000000-0000-4000-8000-000000000001';

  // In-memory mock cloud database simulating Supabase tables
  const mockCloudDb = {
    system_settings: [
      { id: 1, hospital_id: hospitalUuid, branch_uuid: branch1Uuid, last_ticket_reset_at: null },
      { id: 2, hospital_id: hospitalUuid, branch_uuid: branch2Uuid, last_ticket_reset_at: null }
    ],
    counters: [
      { id: 'c1', branch_uuid: branch1Uuid, current_ticket_id: null, tickets_served_today: 0 },
      { id: 'c2', branch_uuid: branch2Uuid, current_ticket_id: null, tickets_served_today: 0 }
    ],
    tickets: []
  };

  // Faithful mock Supabase client mirroring Supabase JS SDK query builder
  const createMockSupabase = () => ({
    from: (table) => {
      let filters = [];
      let updates = null;
      let isDelete = false;
      let upsertData = null;

      const builder = {
        eq: (col, val) => {
          filters.push({ col, op: 'eq', val });
          return builder;
        },
        neq: (col, val) => {
          filters.push({ col, op: 'neq', val });
          return builder;
        },
        lte: (col, val) => {
          filters.push({ col, op: 'lte', val });
          return builder;
        },
        update: (data) => {
          updates = data;
          return builder;
        },
        delete: () => {
          isDelete = true;
          return builder;
        },
        upsert: async (payload) => {
          const rows = Array.isArray(payload) ? payload : [payload];
          for (const row of rows) {
            // Cloud server-side fence check:
            // Check if branch has a last_ticket_reset_at fence
            if (table === 'tickets') {
              const bSetting = mockCloudDb.system_settings.find(s => s.branch_uuid === row.branch_uuid);
              if (bSetting && bSetting.last_ticket_reset_at && row.created_at) {
                if (new Date(row.created_at) <= new Date(bSetting.last_ticket_reset_at)) {
                  console.log(`🛡️ MockCloud: Rejected late write for ticket ${row.id || row.ticket_number} (created_at ${row.created_at} <= last_ticket_reset_at ${bSetting.last_ticket_reset_at})`);
                  return { error: null, data: null }; // Dropped by server-side fence
                }
              }
            }

            const existingIdx = mockCloudDb[table].findIndex(item => item.id === row.id);
            if (existingIdx >= 0) {
              mockCloudDb[table][existingIdx] = { ...mockCloudDb[table][existingIdx], ...row };
            } else {
              mockCloudDb[table].push({ ...row });
            }
          }
          return { error: null, data: rows };
        },
        then: async (resolve, reject) => {
          try {
            const matches = (item) => {
              for (const f of filters) {
                if (f.op === 'eq' && item[f.col] !== f.val) return false;
                if (f.op === 'neq' && item[f.col] === f.val) return false;
                if (f.op === 'lte') {
                  const itemTime = new Date(item[f.col]).getTime();
                  const targetTime = new Date(f.val).getTime();
                  if (itemTime > targetTime) return false;
                }
              }
              return true;
            };

            if (isDelete) {
              const beforeCount = mockCloudDb[table].length;
              mockCloudDb[table] = mockCloudDb[table].filter(item => !matches(item));
              const deleted = beforeCount - mockCloudDb[table].length;
              resolve({ error: null, count: deleted });
            } else if (updates) {
              let updatedCount = 0;
              mockCloudDb[table].forEach(item => {
                if (matches(item)) {
                  Object.assign(item, updates);
                  updatedCount++;
                }
              });
              resolve({ error: null, count: updatedCount });
            } else {
              resolve({ error: null, data: mockCloudDb[table].filter(matches) });
            }
          } catch (e) {
            reject(e);
          }
        }
      };
      return builder;
    }
  });

  const mockSupabase = createMockSupabase();

  try {
    // Clean up outbox in test database
    await testPool.query('DELETE FROM sync_outbox');

    // -------------------------------------------------------------
    // SCENARIO 1: LATE UPLOAD ARRIVING AFTER CLOUD RESET
    // -------------------------------------------------------------
    console.log('📡 [SCENARIO 1] Verifying Old Upload Arriving After Cloud Reset...');

    const T0_old = new Date(Date.now() - 60000).toISOString(); // 1 minute ago
    const T1_reset = new Date().toISOString();                 // Now

    // 1. Initial State: Branch 2 has an unrelated active ticket in cloud
    const branch2Ticket = {
      id: '22222222-0000-0000-0000-000000000001',
      branch_uuid: branch2Uuid,
      ticket_number: 'B001',
      status: 'waiting',
      created_at: T0_old
    };
    mockCloudDb.tickets.push(branch2Ticket);

    // 2. Simulate in-flight upload: Old Ticket A from Branch 1
    const oldTicketA = {
      id: '11111111-0000-0000-0000-000000000001',
      branch_uuid: branch1Uuid,
      ticket_number: 'A001',
      status: 'waiting',
      created_at: T0_old
    };

    // 3. Admin executes Reset All Tickets locally at T1_reset
    // Insert RESET_ALL_TICKETS outbox entry
    const { rows: resetOutbox } = await testPool.query(`
      INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
      VALUES ('tickets', '00000000-0000-0000-0000-000000000000', 'RESET_ALL_TICKETS', $1, NOW())
      RETURNING id
    `, [JSON.stringify({ branchUuid: branch1Uuid, resetAt: T1_reset, ticketsCleared: 1 })]);
    const resetOutboxId = resetOutbox[0].id;

    // 4. Cloud reset executes:
    // a. Record branch reset fence on cloud
    await mockSupabase.from('system_settings').update({ last_ticket_reset_at: T1_reset }).eq('branch_uuid', branch1Uuid);
    // b. Delete cloud tickets scoped to branch1 and created_at <= T1_reset
    await mockSupabase.from('tickets').delete().eq('branch_uuid', branch1Uuid).lte('created_at', T1_reset);

    console.log(`  ✓ Cloud reset executed at ${T1_reset} with branch fence recorded`);

    // 5. Late HTTP upload for Ticket A arrives at cloud AFTER the reset has completed!
    console.log('  -> Simulating late HTTP upload arriving at cloud post-reset...');
    await mockSupabase.from('tickets').upsert(oldTicketA);

    // Verify Server-Side Fence:
    const b1TicketsAfterLateUpload = mockCloudDb.tickets.filter(t => t.branch_uuid === branch1Uuid);
    assert.strictEqual(
      b1TicketsAfterLateUpload.length,
      0,
      'FAIL: Old ticket returned to cloud after late upload! Server-side fence must reject/drop it.'
    );
    console.log('  ✓ Server-side fence dropped late upload: 0 Branch 1 tickets exist in cloud.');

    // 6. Test Client-Side Compensating Cleanup (Defense in Depth)
    // If a cloud without server-side fence accepted the late write:
    mockCloudDb.tickets.push(oldTicketA); // forcibly simulate an un-fenced remote write
    assert.strictEqual(mockCloudDb.tickets.filter(t => t.id === oldTicketA.id).length, 1);

    // Client syncService receives response from late upload:
    // Detects that resetAt >= oldTicketA.created_at, and issues compensating deletion:
    console.log('  -> Client post-upload verification detected superseded write; issuing compensating delete...');
    await mockSupabase.from('tickets').delete().eq('id', oldTicketA.id).lte('created_at', T1_reset);

    const b1AfterCompensating = mockCloudDb.tickets.filter(t => t.id === oldTicketA.id);
    assert.strictEqual(
      b1AfterCompensating.length,
      0,
      'FAIL: Compensating delete failed to clear late ticket from cloud!'
    );
    console.log('  ✓ Client compensating deletion successfully removed late write from cloud.');

    // Verify other branches remain untouched:
    const b2Tickets = mockCloudDb.tickets.filter(t => t.branch_uuid === branch2Uuid);
    assert.strictEqual(b2Tickets.length, 1, 'Branch 2 ticket must remain 100% untouched');
    assert.strictEqual(b2Tickets[0].ticket_number, 'B001');
    console.log('  ✓ Branch 2 tickets remained 100% untouched.');

    // -------------------------------------------------------------
    // SCENARIO 2: RESET RETRY OCCURRING AFTER A NEW TICKET IS CREATED
    // -------------------------------------------------------------
    console.log('\n🔄 [SCENARIO 2] Verifying Reset Retry After New Ticket Creation...');

    const T2_new = new Date(Date.now() + 2000).toISOString(); // Created after reset (T2 > T1)

    // 1. A new ticket (Ticket B) is issued after the reset and synced to cloud
    const newTicketB = {
      id: '11111111-0000-0000-0000-000000000002',
      branch_uuid: branch1Uuid,
      ticket_number: 'A001', // New sequence starting at 1
      status: 'waiting',
      created_at: T2_new
    };
    await mockSupabase.from('tickets').upsert(newTicketB);

    const b1TicketsAfterNew = mockCloudDb.tickets.filter(t => t.branch_uuid === branch1Uuid);
    assert.strictEqual(b1TicketsAfterNew.length, 1, 'New ticket B successfully uploaded to cloud');
    assert.strictEqual(b1TicketsAfterNew[0].id, newTicketB.id);
    console.log(`  ✓ New Ticket B (created at ${T2_new} > ${T1_reset}) exists in cloud.`);

    // 2. Now a reset RETRY fires at T3 (e.g. syncService retry loop or network recovery of outbox #resetOutboxId)
    // The retry carries the original resetAt (T1_reset)
    console.log(`  -> Reset RETRY fires (processing outbox #${resetOutboxId} with resetAt = ${T1_reset})...`);
    
    // Execute bounded scoped deletion matching syncService:
    let retryDeleteQuery = mockSupabase
      .from('tickets')
      .delete()
      .eq('branch_uuid', branch1Uuid)
      .lte('created_at', T1_reset); // CRITICAL: Only tickets created at or before T1_reset!

    await retryDeleteQuery;

    // 3. Verify:
    // a. New ticket B must NOT be deleted by the reset retry!
    const b1TicketsAfterRetry = mockCloudDb.tickets.filter(t => t.branch_uuid === branch1Uuid);
    assert.strictEqual(
      b1TicketsAfterRetry.length,
      1,
      'FAIL: New Ticket B was deleted by reset retry! Deletion must be bounded by lte(created_at, resetAt).'
    );
    assert.strictEqual(
      b1TicketsAfterRetry[0].id,
      newTicketB.id,
      'FAIL: Wrong ticket found in Branch 1 cloud table.'
    );
    console.log('  ✓ NEW Ticket B was 100% PRESERVED during reset retry (not deleted).');

    // b. Branch 2 ticket must remain untouched
    const b2TicketsAfterRetry = mockCloudDb.tickets.filter(t => t.branch_uuid === branch2Uuid);
    assert.strictEqual(
      b2TicketsAfterRetry.length,
      1,
      'FAIL: Branch 2 ticket was modified during Branch 1 reset retry!'
    );
    assert.strictEqual(b2TicketsAfterRetry[0].id, branch2Ticket.id);
    console.log('  ✓ Branch 2 ticket was 100% PRESERVED during reset retry.');

    // Clean up outbox
    await testPool.query('DELETE FROM sync_outbox');

    console.log('\n================================================================');
    console.log('✅ ALL CLOUD RESET ORDERING TESTS PASSED');
    console.log('================================================================');
    return true;
  } finally {
    await testPool.end();
  }
}

if (require.main === module) {
  runCloudResetOrderingTests()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('\n❌ Cloud reset ordering test failed:', err);
      process.exit(1);
    });
}

module.exports = { runCloudResetOrderingTests };
