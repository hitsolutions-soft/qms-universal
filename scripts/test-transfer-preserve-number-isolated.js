#!/usr/bin/env node
/**
 * Isolated transfer identity tests (Peshawar .peshawar-dev only).
 * Never connects to Branch 1 hospital_qms / 5433.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WORKSPACE = path.resolve(__dirname, '..');
const RUNTIME = path.join(WORKSPACE, '.peshawar-dev', 'runtime');
const CREDENTIALS = path.join(RUNTIME, 'credentials.json');
const MIGRATIONS = path.join(WORKSPACE, 'backend', 'db', 'migrations');

function fail(msg) {
  console.error('❌ ' + msg);
  process.exit(1);
}

if (!fs.existsSync(CREDENTIALS)) {
  fail('Missing .peshawar-dev/runtime/credentials.json. Run: npm run dev:peshawar:init-db');
}

const creds = JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8'));
if (Number(creds.port) === 5433 || creds.database === 'hospital_qms') {
  fail('Credentials point at Branch 1. Aborting.');
}

process.env.QMS_PESHAWAR_DEV = '1';
process.env.QMS_RUNTIME_ROOT = RUNTIME;
process.env.LOCAL_PG_HOST = creds.host;
process.env.LOCAL_PG_PORT = String(creds.port);
process.env.LOCAL_PG_DATABASE = creds.database;
process.env.LOCAL_PG_USER = creds.user;
process.env.LOCAL_PG_PASSWORD = creds.password;
process.env.QMS_DISABLE_CLOUD_SYNC = '1';

const { Pool } = require(path.join(WORKSPACE, 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(WORKSPACE, 'backend', 'db', 'migrator'));

let passed = 0;
let failed = 0;
function assert(cond, name, detail = '') {
  if (cond) {
    passed += 1;
    console.log('  ✅ ' + name);
  } else {
    failed += 1;
    console.error('  ❌ ' + name + (detail ? ' — ' + detail : ''));
  }
}

async function main() {
  console.log('\n🧪 Isolated transfer ticket-number preservation tests');
  console.log(`   DB ${creds.database}@${creds.host}:${creds.port}\n`);

  const pool = new Pool({
    host: creds.host,
    port: Number(creds.port),
    database: creds.database,
    user: creds.user,
    password: creds.password,
  });

  try {
    const migrator = new Migrator(pool, MIGRATIONS);
    const migrateResult = await migrator.migrate();
    assert(migrateResult.errors.length === 0, 'Migrations apply cleanly (includes 035)');

    // Re-apply 035 body so already-applied DBs pick up post-apply corrections
    const sql035 = fs.readFileSync(
      path.join(MIGRATIONS, '035_transfer_preserve_ticket_number.sql'),
      'utf8'
    );
    await pool.query(sql035);
    assert(true, 'Re-applied 035_transfer_preserve_ticket_number.sql function body');

    // Disposable departments / counters / tickets
    const prefixA = 'O';
    const prefixB = 'D';
    const marker = crypto.randomBytes(3).toString('hex');
    const { rows: depts } = await pool.query(`
      INSERT INTO departments (id, name, code, prefix, current_sequence, sequence_date, active, estimated_wait_time)
      VALUES
        ($1, $5, $6, $3, 1001, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE, 5),
        ($2, $7, $8, $4, 50, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE, 5)
      RETURNING id, name, prefix, current_sequence
    `, [
      crypto.randomUUID(), crypto.randomUUID(), prefixA, prefixB,
      `Transfer Source Clinic ${marker}`, `XFER-SRC-${marker}`,
      `Dentist Destination ${marker}`, `XFER-DST-${marker}`,
    ]);

    const srcDept = depts[0];
    const dstDept = depts[1];

    // Existing tickets already waiting in destination queue
    await pool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, patient_name, generated_at)
      VALUES
        ($1, 'D0050', $3, 'waiting', 'Existing Dest Patient', NOW()),
        ($2, 'D0051', $3, 'waiting', 'Existing Dest Patient 2', NOW())
    `, [crypto.randomUUID(), crypto.randomUUID(), dstDept.id]);

    const { rows: counters } = await pool.query(`
      INSERT INTO counters (id, counter_number, name, department_id, status, enabled)
      VALUES ($1, 901, 'Xfer Counter', $2, 'busy', TRUE)
      RETURNING id
    `, [crypto.randomUUID(), srcDept.id]);
    const counterId = counters[0].id;

    const ticketId = crypto.randomUUID();
    const issuedNumber = 'O1001';
    await pool.query(`
      INSERT INTO tickets (
        id, ticket_number, department_id, status, patient_name,
        assigned_counter_id, assigned_counter_number, called_at, generated_at
      ) VALUES ($1, $2, $3, 'called', 'Transfer Patient', $4, 901, NOW(), NOW())
    `, [ticketId, issuedNumber, srcDept.id, counterId]);
    await pool.query(`UPDATE counters SET current_ticket_id = $1, status = 'busy' WHERE id = $2`, [ticketId, counterId]);

    // ── SQL path: fn_transfer_ticket ────────────────────────────────────────
    const { rows: sqlTransfer } = await pool.query(
      'SELECT * FROM fn_transfer_ticket($1, $2, $3)',
      [counterId, dstDept.id, 'isolated-test']
    );
    const sqlTicket = sqlTransfer[0];
    assert(sqlTicket && sqlTicket.id === ticketId, 'SQL transfer returns same ticket id');
    assert(sqlTicket.ticket_number === issuedNumber, 'SQL transfer retains complete number O1001', sqlTicket?.ticket_number);
    assert(sqlTicket.department_id === dstDept.id, 'SQL transfer moves department to Dentist');
    assert(sqlTicket.status === 'waiting', 'SQL transfer re-queues as waiting');

    const { rows: seqAfterSql } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dstDept.id]);
    assert(seqAfterSql[0].current_sequence === 50, 'SQL transfer does not bump destination sequence', String(seqAfterSql[0].current_sequence));

    const { rows: destWaiting } = await pool.query(
      `SELECT ticket_number FROM tickets WHERE department_id = $1 AND status = 'waiting' ORDER BY ticket_number`,
      [dstDept.id]
    );
    assert(destWaiting.some((r) => r.ticket_number === 'O1001'), 'O1001 present in destination waiting queue with existing D tickets');
    assert(destWaiting.some((r) => r.ticket_number === 'D0050'), 'Existing destination tickets preserved');

    // Call again at destination then transfer back (repeated transfer)
    await pool.query(`UPDATE tickets SET status = 'serving', assigned_counter_id = $1, assigned_counter_number = 901, called_at = NOW() WHERE id = $2`, [counterId, ticketId]);
    await pool.query(`UPDATE counters SET current_ticket_id = $1, status = 'busy' WHERE id = $2`, [ticketId, counterId]);
    // Need counter in destination dept for assignment consistency — reassign counter dept temporarily
    await pool.query(`UPDATE counters SET department_id = $1 WHERE id = $2`, [dstDept.id, counterId]);

    const { rows: sqlTransfer2 } = await pool.query(
      'SELECT * FROM fn_transfer_ticket($1, $2, $3)',
      [counterId, srcDept.id, 'isolated-test-2']
    );
    assert(sqlTransfer2[0].ticket_number === issuedNumber, 'Repeated SQL transfer still retains O1001');
    assert(sqlTransfer2[0].id === ticketId, 'Repeated SQL transfer keeps same row id');

    // ── Application path: localDAL.transferTicket ───────────────────────────
    // Reset state: ticket called at source counter
    await pool.query(`UPDATE counters SET department_id = $1, current_ticket_id = $2, status = 'busy' WHERE id = $3`, [srcDept.id, ticketId, counterId]);
    await pool.query(`
      UPDATE tickets SET department_id = $1, status = 'called',
        assigned_counter_id = $2, assigned_counter_number = 901, called_at = NOW(),
        served_at = NULL, completed_at = NULL
      WHERE id = $3
    `, [srcDept.id, counterId, ticketId]);

    // Clear module caches so env isolation applies
    const dalPath = require.resolve(path.join(WORKSPACE, 'backend', 'config', 'localDAL'));
    const poolPath = require.resolve(path.join(WORKSPACE, 'backend', 'config', 'localPgPool'));
    delete require.cache[dalPath];
    delete require.cache[poolPath];
    delete require.cache[require.resolve(path.join(WORKSPACE, 'backend', 'config', 'database'))];

    const localPgPool = require(path.join(WORKSPACE, 'backend', 'config', 'localPgPool'));
    await localPgPool.initialize();
    const LocalDAL = require(path.join(WORKSPACE, 'backend', 'config', 'localDAL'));
    // localDAL exports singleton instance typically
    const dal = LocalDAL.default || LocalDAL;
    if (typeof dal.transferTicket !== 'function') {
      fail('localDAL.transferTicket not available as expected export');
    }

    const appResult = await dal.transferTicket(counterId, dstDept.id, 'app-path-test', 'req-xfer-1');
    assert(appResult?.newTicket?.id === ticketId || appResult?.newTicket?.ticket_number === issuedNumber
      || appResult?.newTicket?.ticketNumber === issuedNumber,
      'App path transfer returns same ticket');
    const appNumber = appResult.newTicket.ticket_number || appResult.newTicket.ticketNumber;
    assert(appNumber === issuedNumber, 'App path retains complete number O1001', appNumber);

    // Idempotent retry with same request id
    const appRetry = await dal.transferTicket(counterId, dstDept.id, 'app-path-test', 'req-xfer-1');
    assert(appRetry.idempotent === true || appRetry.recovered === true, 'App path idempotent recovery works');
    const retryNumber = appRetry.newTicket.ticket_number || appRetry.newTicket.ticketNumber;
    assert(retryNumber === issuedNumber, 'Idempotent recovery still shows O1001');

    // Cleanup disposable rows
    await pool.query('DELETE FROM activities WHERE ticket_id = $1', [ticketId]);
    await pool.query('DELETE FROM tickets WHERE department_id IN ($1, $2)', [srcDept.id, dstDept.id]);
    await pool.query('DELETE FROM counters WHERE id = $1', [counterId]);
    await pool.query('DELETE FROM departments WHERE id IN ($1, $2)', [srcDept.id, dstDept.id]);

    try { await localPgPool.close(); } catch (_) {}
  } finally {
    await pool.end();
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('❌ Transfer isolation test crashed:', err);
  process.exit(1);
});
