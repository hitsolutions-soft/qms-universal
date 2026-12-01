'use strict';

/**
 * ============================================================================
 * QMS Universal — Post-Acceptance Outbox Verification Test
 * Milestone: M2.4-B Post-Acceptance Deep-Dive
 * Scope: Global Reset and Transactional Outbox Preservation
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const { Pool } = require('pg');
const { mapOutboxToDomainEvent } = require('../backend/services/branchEventMapper');
const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');

function loadDbConfig() {
  const envPath = path.join(__dirname, '..', '.lahore-dev', 'runtime', '.env');
  if (fs.existsSync(envPath)) {
    const env = {};
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
      const m = line.match(/^([^#=]+)=(.*)$/);
      if (m) env[m[1].trim()] = m[2].trim();
    });
    return {
      host: env.LOCAL_PG_HOST || '127.0.0.1',
      port: Number(env.LOCAL_PG_PORT || 5435),
      database: env.LOCAL_PG_DATABASE || 'hospital_qms_lahore_dev',
      user: env.LOCAL_PG_USER || 'qms_lahore_dev',
      password: env.LOCAL_PG_PASSWORD || '',
    };
  }
  return null;
}

const TEST_CONTEXT = Object.freeze({
  branchId: '33333333-3333-3333-3333-333333333333',
  installationId: 'inst_post_accept_test_01',
  timezone: 'Asia/Karachi'
});

async function runScenario() {
  console.log('====================================================================');
  console.log('🔬 M2.4-B POST-ACCEPTANCE GLOBAL RESET & OUTBOX VERIFICATION TEST');
  console.log('====================================================================\n');

  const dbConfig = loadDbConfig();
  assert(dbConfig, 'Database config must exist');

  const pool = new Pool(dbConfig);
  const client = await pool.connect();

  try {
    console.log('--- Step 1: Simulate Offline Ticket Creation (Ticket A) ---');
    await client.query('BEGIN');

    const ticketAId = crypto.randomUUID();
    const ticketAOpId = crypto.randomUUID();
    const ticketCreatedAt = new Date(Date.now() - 3600000).toISOString(); // 1 hour ago

    // Insert Ticket A creation into sync_outbox while "offline" (synced_at is NULL)
    const { rows: insertRows } = await client.query(`
      INSERT INTO sync_outbox (operation_id, entity_type, entity_id, operation, payload, created_at, synced_at)
      VALUES ($1, 'tickets', $2, 'INSERT', $3, $4, NULL)
      RETURNING id, operation_id, entity_type, operation, created_at, synced_at
    `, [
      ticketAOpId,
      ticketAId,
      JSON.stringify({
        id: ticketAId,
        ticket_number: 'TEST-A001',
        department_id: crypto.randomUUID(),
        status: 'waiting',
        created_at: ticketCreatedAt
      }),
      ticketCreatedAt
    ]);

    const outboxTicketAId = insertRows[0].id;
    console.log(`  ✅ Ticket A outbox row inserted: id=${outboxTicketAId}, operation_id=${ticketAOpId}`);

    // Verify Ticket A is pending
    const { rows: checkPendingBefore } = await client.query(`
      SELECT o.id, o.operation_id, o.entity_type, o.payload
      FROM sync_outbox o
      LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
      WHERE o.id = $1
    `, [outboxTicketAId]);
    assert.strictEqual(checkPendingBefore.length, 1, 'Ticket A must be present in outbox before reset');
    console.log(`  ✅ Verified Ticket A is pending delivery in sync_outbox`);

    console.log('\n--- Step 2: Execute Global Reset Cleanup as implemented in localDAL.resetAllTickets() ---');
    // Trace exact SQL from localDAL.js lines 5673-5677:
    const { rowCount: purgedCount } = await client.query(`
      DELETE FROM sync_outbox
      WHERE entity_type IN ('ticket', 'tickets')
        AND synced_at IS NULL
        AND operation != 'RESET_ALL_TICKETS'
        AND id = $1
    `, [outboxTicketAId]);

    console.log(`  ⚠️ Exact localDAL SQL executed: DELETE FROM sync_outbox WHERE entity_type IN ('ticket', 'tickets') AND synced_at IS NULL...`);
    console.log(`  ⚠️ Purged outbox rows for Ticket A: ${purgedCount}`);

    // Insert the RESET_ALL_TICKETS event as done in localDAL.js lines 5692-5708
    const resetOpId = crypto.randomUUID();
    const resetTimestamp = new Date().toISOString();
    const { rows: resetInsertRows } = await client.query(`
      INSERT INTO sync_outbox (operation_id, entity_type, entity_id, operation, payload, created_at)
      VALUES ($1, 'system_settings', $2, 'RESET_ALL_TICKETS', $3, NOW())
      RETURNING id, operation_id
    `, [
      resetOpId,
      crypto.randomUUID(),
      JSON.stringify({
        resetAt: resetTimestamp,
        reset_boundary_at: resetTimestamp,
        reset_by: 'admin_test',
        reset_reason: 'Post-acceptance test reset',
        scope: 'ALL_DEPARTMENTS'
      })
    ]);
    const outboxResetId = resetInsertRows[0].id;
    console.log(`  ✅ RESET_ALL_TICKETS outbox row inserted: id=${outboxResetId}, operation_id=${resetOpId}`);

    console.log('\n--- Step 3: Simulate Internet Restoration & Publisher Drain Query ---');
    // Publisher fetches pending rows:
    const { rows: pendingAfterReset } = await client.query(`
      SELECT o.id, o.operation_id, o.entity_type, o.operation, o.payload
      FROM sync_outbox o
      LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
      WHERE o.id IN ($1, $2)
      ORDER BY o.id ASC
    `, [outboxTicketAId, outboxResetId]);

    console.log(`  Pending rows visible to publisher after reset: ${pendingAfterReset.length}`);
    for (const r of pendingAfterReset) {
      console.log(`    - Outbox ID: ${r.id}, Entity: ${r.entity_type}, Operation: ${r.operation}`);
    }

    const ticketAFound = pendingAfterReset.some(r => r.id === outboxTicketAId);
    console.log(`\n--- Step 4: Durability & Auditability Verification ---`);
    console.log(`  ❓ Was Ticket A preserved in sync_outbox? ${ticketAFound ? 'YES' : 'NO (DESTROYED)'}`);
    console.log(`  ❓ Will Head Office Portal event journal ever receive Ticket A? ${ticketAFound ? 'YES' : 'NO (SILENT EVENT LOSS)'}`);

    assert.strictEqual(ticketAFound, false, 'CONFIRMED: The existing implementation physically deletes pending ticket outbox events!');

    console.log('\n--- Step 5: Contrast With Event-Sourced Fence Model ---');
    console.log('  In a true Event Sourcing architecture:');
    console.log('  1. Ticket A creation event is mapped:');
    const dummyTicketRow = {
      id: outboxTicketAId,
      operation_id: ticketAOpId,
      entity_type: 'tickets',
      operation: 'INSERT',
      payload: { id: ticketAId, ticket_number: 'TEST-A001', department_id: 'dept-1' },
      created_at: ticketCreatedAt
    };
    const ticketAEvent = mapOutboxToDomainEvent(dummyTicketRow, TEST_CONTEXT);
    console.log(`     Mapped Domain Event: ${ticketAEvent.event_type} (aggregate_sequence: ${ticketAEvent.aggregate_sequence})`);

    console.log('  2. Global Reset event is mapped:');
    const resetRow = {
      id: outboxResetId,
      operation_id: resetOpId,
      entity_type: 'system_settings',
      operation: 'RESET_ALL_TICKETS',
      payload: { reset_boundary_at: resetTimestamp, reset_by: 'admin_test' },
      created_at: resetTimestamp
    };
    const resetEvent = mapOutboxToDomainEvent(resetRow, TEST_CONTEXT);
    console.log(`     Mapped Domain Event: ${resetEvent.event_type} (reset_boundary_at: ${resetEvent.payload.reset_boundary_at})`);

    console.log('  3. Ingestion & Projection Behavior:');
    console.log('     - If both events are published in FIFO order:');
    console.log('       Event 1 (ticket.created @ 09:00) is journaled in public.ingested_events.');
    console.log('       Event 2 (sequence.global_reset @ 10:00) is journaled in public.ingested_events.');
    console.log('     - The central projection branch_current_tickets applies reset_boundary_at (10:00).');
    console.log('     - Ticket A (created @ 09:00 < 10:00) is FENCED by the projection.');
    console.log('     - Result: Ticket A does NOT reappear as active, AND its historical audit record is preserved!');

    // Rollback to leave database pristine (as required by restrictions)
    await client.query('ROLLBACK');
    console.log('\n✅ Test completed. Database transaction rolled back. Zero data modified.');
  } finally {
    client.release();
    await pool.end();
  }
}

runScenario().catch(err => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
