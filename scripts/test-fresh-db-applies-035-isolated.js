#!/usr/bin/env node
/**
 * Fresh disposable DB on isolated Peshawar Postgres (5434) — proves migrator
 * applies 035_transfer_preserve_ticket_number.sql automatically.
 * Does not touch Branch 1 or the main hospital_qms_peshawar_dev data beyond CREATE/DROP of a temp DB.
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

if (!fs.existsSync(CREDENTIALS)) fail('Missing isolated credentials');
const creds = JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8'));
if (Number(creds.port) === 5433 || creds.database === 'hospital_qms') fail('Refusing Branch 1');

const { Pool } = require(path.join(WORKSPACE, 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(WORKSPACE, 'backend', 'db', 'migrator'));

let passed = 0;
let failed = 0;
function assert(cond, name, detail = '') {
  if (cond) { passed += 1; console.log('  ✅ ' + name); }
  else { failed += 1; console.error('  ❌ ' + name + (detail ? ' — ' + detail : '')); }
}

async function main() {
  const tempDb = `qms_pesh_fresh035_${crypto.randomBytes(3).toString('hex')}`;
  console.log(`\n🧪 Fresh DB migration-035 auto-apply (temp DB ${tempDb} @ ${creds.port})\n`);

  // Isolated cluster: postgres superuser password matches credentials.password
  // (same pattern as scripts/launch-peshawar-dev.js). App role has no CREATEDB.
  const adminPool = new Pool({
    host: creds.host, port: Number(creds.port), database: 'postgres',
    user: 'postgres', password: creds.password,
  });

  let appPool = null;
  try {
    await adminPool.query(`CREATE DATABASE "${tempDb}" OWNER "${creds.user}"`);
    assert(true, `Created disposable database ${tempDb}`);

    appPool = new Pool({
      host: creds.host, port: Number(creds.port), database: tempDb,
      user: creds.user, password: creds.password,
    });

    const migrator = new Migrator(appPool, MIGRATIONS);
    const result = await migrator.migrate();
    assert(result.errors.length === 0, 'Migrator completed without errors on fresh DB');

    const { rows: mig } = await appPool.query(
      `SELECT filename FROM schema_migrations WHERE filename = $1`,
      ['035_transfer_preserve_ticket_number.sql']
    );
    assert(mig.length === 1, 'schema_migrations records 035_transfer_preserve_ticket_number.sql');

    const { rows: fn } = await appPool.query(`
      SELECT pg_get_functiondef(p.oid) AS def
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'fn_transfer_ticket'
    `);
    assert(fn.length >= 1, 'fn_transfer_ticket exists after fresh migrate');
    const def = fn[0]?.def || '';
    assert(/v_retained_number|issued number retained|ticket_number = v_retained_number/i.test(def),
      'Fresh fn_transfer_ticket body retains issued number (035 semantics)',
      def.slice(0, 120));
    assert(!/v_new_ticket_number\s*:=/.test(def),
      'Fresh fn_transfer_ticket does not allocate v_new_ticket_number (003/021 path overridden)');

    // Runtime proof on the fresh DB
    const marker = crypto.randomBytes(2).toString('hex');
    const srcId = crypto.randomUUID();
    const dstId = crypto.randomUUID();
    const counterId = crypto.randomUUID();
    const ticketId = crypto.randomUUID();
    await appPool.query(`
      INSERT INTO departments (id, name, code, prefix, current_sequence, sequence_date, active)
      VALUES
        ($1, $3, $5, 'O', 1001, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE),
        ($2, $4, $6, 'D', 10, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE)
    `, [srcId, dstId, `Fresh Src ${marker}`, `Fresh Dst ${marker}`, `FSRC-${marker}`, `FDST-${marker}`]);
    await appPool.query(`
      INSERT INTO counters (id, counter_number, name, department_id, status, enabled)
      VALUES ($1, 1, 'Fresh Counter', $2, 'busy', TRUE)
    `, [counterId, srcId]);
    await appPool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, assigned_counter_id, assigned_counter_number, called_at, generated_at)
      VALUES ($1, 'O1001', $2, 'called', $3, 1, NOW(), NOW())
    `, [ticketId, srcId, counterId]);
    await appPool.query(`UPDATE counters SET current_ticket_id = $1 WHERE id = $2`, [ticketId, counterId]);

    const { rows: xfer } = await appPool.query(
      'SELECT * FROM fn_transfer_ticket($1, $2, $3)',
      [counterId, dstId, 'fresh-db-test']
    );
    assert(xfer[0]?.id === ticketId && xfer[0]?.ticket_number === 'O1001',
      'Fresh-DB transfer keeps O1001 / same id',
      `${xfer[0]?.ticket_number} ${xfer[0]?.id}`);
    assert(String(xfer[0]?.department_id) === String(dstId) && xfer[0]?.status === 'waiting',
      'Fresh-DB transfer lands in destination waiting queue');

    const { rows: seq } = await appPool.query('SELECT current_sequence FROM departments WHERE id = $1', [dstId]);
    assert(seq[0].current_sequence === 10, 'Fresh-DB transfer does not bump destination sequence');
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    try {
      await adminPool.query(`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()
      `, [tempDb]);
      await adminPool.query(`DROP DATABASE IF EXISTS "${tempDb}"`);
      assert(true, `Dropped disposable database ${tempDb}`);
    } catch (e) {
      assert(false, `Cleanup DROP DATABASE ${tempDb}`, e.message);
    }
    await adminPool.end().catch(() => {});
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error('❌ Fresh DB 035 test crashed:', e);
  process.exit(1);
});
