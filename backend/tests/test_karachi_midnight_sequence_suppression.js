/**
 * test_karachi_midnight_sequence_suppression.js
 *
 * Verifies:
 * 1. Import-Trigger Suppression: Unprivileged session-level trigger suppression (hospital_qms.suppress_outbox = 'on')
 *    leaves tables populated while generating ZERO outbox entries. Resumes outbox generation immediately after.
 * 2. Karachi Midnight Rollover (Asia/Karachi, UTC+5): Exact midnight transition from 23:59:59 PKT to 00:00:00 PKT.
 *    Validates that first ticket of new day begins strictly at E001 without manual intervention.
 * 3. Previous-Day Active Tickets: A patient who arrived before midnight (e.g. E116 at 23:50 PKT) remains active
 *    in queue across midnight and recovery, and is served FIFO before new tickets.
 * 4. Preservation of Committed Sequence Values: Verifies that after crash/recovery, department sequence is
 *    restored to the highest committed ticket number of today (no arbitrary 100 fallback, no duplicates).
 */

const { Pool } = require('pg');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const TEST_DB_CONFIG = {
  host: '127.0.0.1',
  port: 5439,
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  database: 'hospital_qms_test',
  max: 10
};

let passed = 0;
let failed = 0;

function testAssert(condition, message, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${message}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${message} ${details ? '(' + details + ')' : ''}`);
  }
}

async function runSuite() {
  console.log('================================================================================');
  console.log('🧪 VERIFICATION: IMPORT SUPPRESSION, KARACHI MIDNIGHT & SEQUENCE RECOVERY');
  console.log('================================================================================');

  const pool = new Pool(TEST_DB_CONFIG);

  try {
    // 1. Re-apply migration 003 and 007 to ensure latest triggers are active in disposable DB
    console.log('\n── Step 0: Apply Updated Migrations to Disposable PostgreSQL (Port 5439) ──');
    const mig003 = fs.readFileSync(path.join(__dirname, '../db/migrations/003_triggers_functions.sql'), 'utf8');
    const mig007 = fs.readFileSync(path.join(__dirname, '../db/migrations/007_sync_outbox.sql'), 'utf8');
    await pool.query(mig003);
    await pool.query(mig007);
    console.log('  ✅ Migrations 003 and 007 applied to test database.');

    // Create unique test department and counter
    const deptRes = await pool.query(`
      INSERT INTO departments (name, code, prefix, current_sequence, sequence_date, queue_status)
      VALUES ('Midnight Triage', 'MDT_' || substr(gen_random_uuid()::text, 1, 8), 'M', 0, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, 'active')
      RETURNING *
    `);
    const dept = deptRes.rows[0];

    const counterRes = await pool.query(`
      INSERT INTO counters (counter_number, name, department_id, status, enabled)
      VALUES (801, 'Midnight Counter 801', $1, 'active', true)
      RETURNING *
    `, [dept.id]);
    const counter = counterRes.rows[0];

    // ========================================================================
    // CHECK 1: Import-Trigger Suppression (Unprivileged Session Setting)
    // ========================================================================
    console.log('\n── Check 1: Import-Trigger Suppression (Zero Outbox during Cutover) ──');
    const outboxBeforeImport = parseInt((await pool.query('SELECT COUNT(*) FROM sync_outbox')).rows[0].count, 10);

    // Run import inside a transaction with suppress_outbox = 'on'
    const importClient = await pool.connect();
    try {
      await importClient.query('BEGIN');
      await importClient.query("SET LOCAL hospital_qms.suppress_outbox = 'on'");

      // Insert 5 historical imported tickets
      for (let i = 1; i <= 5; i++) {
        await importClient.query(`
          INSERT INTO tickets (ticket_number, department_id, patient_name, priority, status, generated_at)
          VALUES ($1, $2, $3, 'normal', 'completed', NOW() - INTERVAL '2 days')
        `, [`M${String(i).padStart(3, '0')}`, dept.id, `Imported Patient ${i}`]);
      }
      await importClient.query('COMMIT');
    } finally {
      importClient.release();
    }

    const outboxAfterImport = parseInt((await pool.query('SELECT COUNT(*) FROM sync_outbox')).rows[0].count, 10);
    testAssert(outboxAfterImport === outboxBeforeImport,
      'Suppression active: Exactly 0 outbox entries created during bulk data import',
      `Before: ${outboxBeforeImport}, After: ${outboxAfterImport}`);

    // Verify normal operation immediately resumes generating outbox records
    const normalTicket = (await pool.query(
      'SELECT * FROM fn_generate_ticket($1, $2)',
      [dept.id, 'Live Operational Patient']
    )).rows[0];

    const outboxAfterNormal = parseInt((await pool.query('SELECT COUNT(*) FROM sync_outbox')).rows[0].count, 10);
    testAssert(outboxAfterNormal > outboxAfterImport,
      'Normal operation immediately resumed outbox event capture after transaction commit',
      `New outbox entries: ${outboxAfterNormal - outboxAfterImport}`);

    // ========================================================================
    // CHECK 2: Karachi Midnight Timezone Boundary Calculation
    // ========================================================================
    console.log('\n── Check 2: Karachi Midnight (Asia/Karachi, UTC+5) Boundary Precision ──');
    const localDAL = require('../config/localDAL');

    // Test time 1: 23:59:59 PKT on 2026-09-18 -> UTC 18:59:59Z
    const preMidnightDate = new Date('2026-09-18T18:59:59.000Z');
    const preMidnightISO = localDAL.getTodayStartISO('Asia/Karachi', preMidnightDate);
    // At 23:59:59 PKT on Sept 18, today's start in Karachi is Sept 18 00:00 PKT = Sept 17 19:00 UTC
    testAssert(preMidnightISO === '2026-09-17T19:00:00.000Z',
      'Pre-midnight timestamp correctly maps to Karachi day start',
      `Result: ${preMidnightISO}`);

    // Test time 2: 00:00:01 PKT on 2026-09-19 -> UTC 19:00:01Z
    const postMidnightDate = new Date('2026-09-18T19:00:01.000Z');
    const postMidnightISO = localDAL.getTodayStartISO('Asia/Karachi', postMidnightDate);
    // At 00:00:01 PKT on Sept 19, today's start in Karachi is Sept 19 00:00 PKT = Sept 18 19:00 UTC
    testAssert(postMidnightISO === '2026-09-18T19:00:00.000Z',
      'Post-midnight timestamp immediately rolls over to new Karachi day start (19:00:00 UTC)',
      `Result: ${postMidnightISO}`);

    // ========================================================================
    // CHECK 3: Previous-Day Active Tickets Preservation Across Midnight
    // ========================================================================
    console.log('\n── Check 3: Previous-Day Active Tickets Preservation & Priority ──');

    // Simulate department reaching sequence 116 yesterday
    await pool.query(`
      UPDATE departments
      SET current_sequence = 116,
          sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE - INTERVAL '1 day'
      WHERE id = $1
    `, [dept.id]);

    // Insert an active ticket created yesterday at 23:50 PKT (still waiting, before midnight)
    const prevDayTicketRes = await pool.query(`
      INSERT INTO tickets (ticket_number, department_id, patient_name, priority, priority_score, status, generated_at)
      VALUES ('M116', $1, 'Late Night Patient from Yesterday', 'normal', 0, 'waiting', ((NOW() AT TIME ZONE 'Asia/Karachi')::DATE - INTERVAL '10 minutes') AT TIME ZONE 'Asia/Karachi')
      RETURNING *
    `, [dept.id]);
    const prevDayTicket = prevDayTicketRes.rows[0];

    // Run recovery service
    const recoveryService = require('../services/recoveryService');
    const recoveryReport = await recoveryService.performStartupRecovery({ pool, getTodayStartISO: () => localDAL.getTodayStartISO() }, null);

    // Verify recovery included previous-day active ticket
    testAssert(recoveryReport.activeTicketsRestored >= 1,
      'Recovery restored active queue including previous-day active ticket',
      `Restored: ${recoveryReport.activeTicketsRestored}`);

    // Verify previous-day ticket status remained 'waiting' (NOT skipped)
    const checkPrevTicket = (await pool.query('SELECT status FROM tickets WHERE id = $1', [prevDayTicket.id])).rows[0];
    testAssert(checkPrevTicket.status === 'waiting',
      'Previous-day active ticket remained in waiting state (not prematurely expired)',
      `Status: ${checkPrevTicket.status}`);

    // Now issue a new ticket on the new day (today)
    const newDayTicket = (await pool.query(
      'SELECT * FROM fn_generate_ticket($1, $2)',
      [dept.id, 'Early Morning Patient Today']
    )).rows[0];

    testAssert(newDayTicket.ticket_number === 'M001',
      'First ticket of new day strictly rolled over to M001 (not M117)',
      `Generated: ${newDayTicket.ticket_number}`);

    // Counter calls next ticket: Must serve previous-day ticket M116 FIRST before M001!
    const calledTicket = (await pool.query(
      'SELECT * FROM fn_call_next_ticket($1, $2, $3)',
      [counter.id, dept.id, 'operator-1']
    )).rows[0];

    testAssert(calledTicket.ticket_number === 'M116',
      'Counter called previous-day waiting ticket (M116) before newly issued ticket (M001) due to FIFO order',
      `Called: ${calledTicket.ticket_number}`);

    // ========================================================================
    // CHECK 4A: Upward Sequence Repair Fixture (1 -> 4)
    // (Note: Manual sequence alteration is a repair test fixture, not a crash test)
    // ========================================================================
    console.log('\n── Check 4A: Upward Sequence Repair Fixture (1 -> 4) ──');

    // Issue tickets M002, M003, M004 today
    await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [dept.id, 'Patient 2']);
    await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [dept.id, 'Patient 3']);
    const t4 = (await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [dept.id, 'Patient 4'])).rows[0];

    testAssert(t4.ticket_number === 'M004', 'Sequence reached M004 today');

    // Repair fixture: manually simulate sequence lag (departments.current_sequence = 1 while tickets exist up to 4)
    await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.id]);
    const lagSeq = (await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.id])).rows[0].current_sequence;
    testAssert(lagSeq === 1, 'Repair fixture applied: sequence artificially set to 1 below committed tickets (4)');

    // Run recovery sequence
    await recoveryService.performStartupRecovery({ pool, getTodayStartISO: () => localDAL.getTodayStartISO() }, null);

    // Verify recovery repaired sequence upwards to 4 (committed tickets in DB) without jumping to 100
    const recoveredSeq = (await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.id])).rows[0].current_sequence;
    testAssert(recoveredSeq === 4,
      'Recovery repaired sequence upwards to 4 based on actual committed tickets today (no arbitrary 100 fallback)',
      `Recovered sequence: ${recoveredSeq}`);

    // Next ticket must be M005
    const t5 = (await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [dept.id, 'Patient 5'])).rows[0];
    testAssert(t5.ticket_number === 'M005',
      'Next ticket generated strictly continues sequence at M005 without duplicate or jump',
      `Generated: ${t5.ticket_number}`);

    // ========================================================================
    // CHECK 4B: Monotonicity: Recovery NEVER Lowers a Higher Committed Sequence
    // ========================================================================
    console.log('\n── Check 4B: Monotonicity: Recovery Never Lowers Stored Sequence ──');

    // Repair fixture: Department sequence is set to 10 (representing tickets 6..10 were issued, and later archived/completed)
    // while remaining tickets in database only reach M005
    await pool.query('UPDATE departments SET current_sequence = 10 WHERE id = $1', [dept.id]);
    const higherSeq = (await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.id])).rows[0].current_sequence;
    testAssert(higherSeq === 10, 'Repair fixture applied: stored sequence is 10 (higher than max remaining ticket M005)');

    // Run recovery sequence
    await recoveryService.performStartupRecovery({ pool, getTodayStartISO: () => localDAL.getTodayStartISO() }, null);

    // Verify recovery did NOT lower current_sequence from 10 to 5
    const nonLoweredSeq = (await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.id])).rows[0].current_sequence;
    testAssert(nonLoweredSeq === 10,
      'Recovery strictly preserved higher stored sequence (10) and did not lower to max remaining ticket (5)',
      `Sequence: ${nonLoweredSeq}`);

    // Next ticket must be M011 (never reusing 6..10)
    const t11 = (await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [dept.id, 'Patient 11'])).rows[0];
    testAssert(t11.ticket_number === 'M011',
      'Next ticket generated after recovery strictly advances to M011 (preventing duplicate ticket numbers)',
      `Generated: ${t11.ticket_number}`);

    console.log('\n================================================================================');
    console.log(`🏁 SUITE COMPLETE: ${passed} PASSED, ${failed} FAILED`);
    console.log('================================================================================');

    await pool.end();
    if (failed > 0) process.exit(1);
  } catch (err) {
    console.error('Fatal test error:', err);
    await pool.end();
    process.exit(1);
  }
}

runSuite();
