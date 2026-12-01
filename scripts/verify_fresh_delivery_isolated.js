/**
 * Isolated verification for fresh client delivery.
 * Uses hospital_qms_delivery_isolated_test ONLY — never mutates delivery DB permanently.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client, Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(__dirname, '..', 'backend', 'db', 'migrator'));
const bcrypt = require(path.join(__dirname, '..', 'backend', 'node_modules', 'bcryptjs'));

const ROOT = path.join(__dirname, '..');
const ISOLATED_DB = 'hospital_qms_delivery_isolated_test';
const DELIVERY_DB = 'hospital_qms';

const results = [];
function record(id, name, ok, detail = '') {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${detail ? ' — ' + detail : ''}`);
}

function loadCreds() {
  const p = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  const c = JSON.parse(fs.readFileSync(p, 'utf8'));
  return {
    host: c.host || '127.0.0.1',
    port: Number(c.port || 5433),
    user: c.user || 'qms_app',
    password: c.password || '',
  };
}

async function adminConnect(creds) {
  // Connect to postgres DB to create/drop isolated DB
  return new Client({ ...creds, database: 'postgres' });
}

async function recreateIsolatedDb(creds) {
  const admin = await adminConnect(creds);
  await admin.connect();
  await admin.query(`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = $1 AND pid <> pg_backend_pid()
  `, [ISOLATED_DB]).catch(() => {});
  await admin.query(`DROP DATABASE IF EXISTS ${ISOLATED_DB}`);
  await admin.query(`CREATE DATABASE ${ISOLATED_DB} OWNER ${creds.user}`);
  await admin.end();
}

async function countDeliveryTickets(creds) {
  const c = new Client({ ...creds, database: DELIVERY_DB });
  await c.connect();
  const { rows } = await c.query('SELECT COUNT(*)::int AS c FROM tickets');
  const users = await c.query('SELECT COUNT(*)::int AS c FROM users');
  const settings = await c.query('SELECT hospital_name, is_setup_complete FROM system_settings LIMIT 1');
  await c.end();
  return { tickets: rows[0].c, users: users.rows[0].c, settings: settings.rows[0] };
}

async function main() {
  const creds = loadCreds();
  console.log('=== Fresh Delivery Isolated Verification ===');

  const beforeDelivery = await countDeliveryTickets(creds);
  record('DEL-01', 'Delivery DB clean before tests', beforeDelivery.tickets === 0 && beforeDelivery.users === 0 && beforeDelivery.settings.is_setup_complete === false,
    JSON.stringify(beforeDelivery));

  console.log(`Recreating ${ISOLATED_DB}...`);
  await recreateIsolatedDb(creds);

  const pool = new Pool({ ...creds, database: ISOLATED_DB });
  const migrator = new Migrator(pool, path.join(ROOT, 'backend', 'db', 'migrations'));

  // Fresh migration path
  const mig = await migrator.migrate();
  record('MIG-01', 'Fresh DB applies all migrations', mig.errors.length === 0 && mig.applied.length >= 20,
    `applied=${mig.applied.length} errors=${JSON.stringify(mig.errors)}`);

  const { rows: migRows } = await pool.query('SELECT filename FROM schema_migrations ORDER BY filename');
  record('MIG-02', 'schema_migrations populated', migRows.length >= 20, `count=${migRows.length}`);

  // Idempotent re-run (upgrade path no-op)
  const mig2 = await migrator.migrate();
  record('MIG-03', 'Re-migrate is no-op on current schema', mig2.applied.length === 0 && mig2.errors.length === 0,
    `applied=${mig2.applied.length}`);

  // Simulate partial upgrade: create second DB with only early migrations then forward
  const PARTIAL = 'hospital_qms_delivery_upgrade_test';
  {
    const admin = await adminConnect(creds);
    await admin.connect();
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [PARTIAL]).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${PARTIAL}`);
    await admin.query(`CREATE DATABASE ${PARTIAL} OWNER ${creds.user}`);
    await admin.end();

    const partialPool = new Pool({ ...creds, database: PARTIAL });
    const partialMigrator = new Migrator(partialPool, path.join(ROOT, 'backend', 'db', 'migrations'));
    // Apply first 8 only by temporarily filtering — use migrator on empty then stop early via manual apply
    await partialMigrator._ensureTrackingTable();
    const files = partialMigrator._getMigrationFiles();
    const early = files.slice(0, 8);
    for (const filename of early) {
      const sql = fs.readFileSync(path.join(ROOT, 'backend', 'db', 'migrations', filename), 'utf8');
      const client = await partialPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [
          filename,
          crypto.createHash('md5').update(sql).digest('hex'),
        ]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }
    const forward = await partialMigrator.migrate();
    record('MIG-04', 'Forward upgrade from partial schema succeeds', forward.errors.length === 0 && forward.applied.length > 0,
      `forwardApplied=${forward.applied.length} errors=${JSON.stringify(forward.errors)}`);
    const { rows: allMig } = await partialPool.query('SELECT COUNT(*)::int AS c FROM schema_migrations');
    record('MIG-05', 'Upgrade reaches full migration count', allMig[0].c === migRows.length,
      `partial=${allMig[0].c} full=${migRows.length}`);
    await partialPool.end();
    const admin2 = await adminConnect(creds);
    await admin2.connect();
    await admin2.query(`DROP DATABASE IF EXISTS ${PARTIAL}`);
    await admin2.end();
  }

  // Seed roles/hospital if seed migration didn't (005 should)
  const { rows: roles } = await pool.query('SELECT name FROM roles ORDER BY name');
  record('SEED-01', 'System roles present', roles.length >= 6, roles.map((r) => r.name).join(','));

  // Fresh setup simulation: create admin + dept + counter + dispenser + display
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: adminRole } = await client.query(`SELECT id FROM roles WHERE name = 'admin' LIMIT 1`);
    const { rows: counterRole } = await client.query(`SELECT id FROM roles WHERE name = 'counter' OR name = 'operator' LIMIT 1`);
    const { rows: hospitals } = await client.query(`SELECT id FROM hospitals LIMIT 1`);
    let hospitalId = hospitals[0]?.id;
    if (!hospitalId) {
      const h = await client.query(`INSERT INTO hospitals (name) VALUES ('Delivery Verify Hospital') RETURNING id`);
      hospitalId = h.rows[0].id;
    }

    const hash = await bcrypt.hash('DeliveryVerifyAdmin!23', 10);
    const admin = await client.query(
      `INSERT INTO users (hospital_id, role_id, username, password, role, is_active)
       VALUES ($1, $2, 'delivery_admin', $3, 'admin', true) RETURNING id, username`,
      [hospitalId, adminRole[0].id, hash]
    );
    record('SETUP-01', 'Administrator creation', Boolean(admin.rows[0]?.id), admin.rows[0]?.username);

    await client.query(`
      UPDATE system_settings
      SET hospital_name = 'Delivery Verify Hospital',
          is_setup_complete = TRUE,
          updated_at = NOW()
    `);

    const dept = await client.query(
      `INSERT INTO departments (hospital_id, name, code, prefix, active)
       VALUES ($1, 'Outpatient', 'OPD', 'O', true) RETURNING id, code`,
      [hospitalId]
    );
    const counter = await client.query(
      `INSERT INTO counters (hospital_id, department_id, counter_number, name, status)
       VALUES ($1, $2, 1, 'Counter 1', 'active') RETURNING id, counter_number`,
      [hospitalId, dept.rows[0].id]
    );
    const dispenser = await client.query(
      `INSERT INTO dispensers (hospital_id, dispenser_id, name, enabled, status)
       VALUES ($1, 'DISP-VERIFY', 'Verify Dispenser', true, 'online') RETURNING id, dispenser_id`,
      [hospitalId]
    );
    await client.query(
      `INSERT INTO dispenser_departments (dispenser_id, department_id) VALUES ($1, $2)`,
      [dispenser.rows[0].id, dept.rows[0].id]
    );
    const display = await client.query(
      `INSERT INTO displays (hospital_id, display_id, name, type, status)
       VALUES ($1, 'WAIT-VERIFY', 'Verify Display', 'universal', 'online') RETURNING id, name`,
      [hospitalId]
    );
    await client.query(
      `INSERT INTO display_departments (display_id, department_id) VALUES ($1, $2)`,
      [display.rows[0].id, dept.rows[0].id]
    );
    await client.query(
      `INSERT INTO display_counters (display_id, counter_id) VALUES ($1, $2)`,
      [display.rows[0].id, counter.rows[0].id]
    );
    record('SETUP-02', 'Department/counter/dispenser/display + links', true,
      `dept=${dept.rows[0].code} counter=${counter.rows[0].counter_number} disp=${dispenser.rows[0].dispenser_id}`);

    // Issue ticket
    const ticket = await client.query(
      `INSERT INTO tickets (hospital_id, department_id, ticket_number, status, dispenser_id, generated_at)
       VALUES ($1, $2, 'O001', 'waiting', $3, NOW()) RETURNING id, ticket_number, status`,
      [hospitalId, dept.rows[0].id, dispenser.rows[0].id]
    );
    record('QUEUE-01', 'Ticket issuance', ticket.rows[0].status === 'waiting', ticket.rows[0].ticket_number);

    // Call next
    await client.query(
      `UPDATE tickets SET status = 'called', assigned_counter_id = $1, assigned_counter_number = $2, called_at = NOW() WHERE id = $3`,
      [counter.rows[0].id, counter.rows[0].counter_number, ticket.rows[0].id]
    );
    await client.query(`UPDATE counters SET status = 'busy', current_ticket_id = $1 WHERE id = $2`, [
      ticket.rows[0].id,
      counter.rows[0].id,
    ]);
    const called = await client.query(`SELECT status FROM tickets WHERE id = $1`, [ticket.rows[0].id]);
    record('QUEUE-02', 'Call next transitions to called', called.rows[0].status === 'called');

    // Complete
    await client.query(
      `UPDATE tickets SET status = 'completed', served_at = NOW() WHERE id = $1`,
      [ticket.rows[0].id]
    );
    await client.query(`UPDATE counters SET status = 'active', current_ticket_id = NULL WHERE id = $1`, [
      counter.rows[0].id,
    ]);
    const done = await client.query(`SELECT status FROM tickets WHERE id = $1`, [ticket.rows[0].id]);
    record('QUEUE-03', 'Complete ticket', done.rows[0].status === 'completed');

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    record('SETUP-ERR', 'Setup/queue transaction', false, e.message);
    throw e;
  } finally {
    client.release();
  }

  // Receipt rendering (HTML template path — no physical printer)
  try {
    const { createReceiptHtml } = require(path.join(ROOT, 'backend', 'utils', 'receiptTemplates'));
    const html = createReceiptHtml(
      {
        ticketNumber: 'O001',
        departmentName: 'Outpatient',
        hospitalName: 'Delivery Verify Hospital',
        issuedAt: new Date().toISOString(),
      },
      { paperWidthMm: 80, receiptTemplate: 'standard' }
    );
    record('PRINT-01', 'Receipt HTML rendering', typeof html === 'string' && html.includes('O001') && html.length > 50,
      `bytes=${html && html.length}`);
  } catch (e) {
    record('PRINT-01', 'Receipt HTML rendering', false, e.message);
  }
  record('PRINT-02', 'Physical printer output/cutting/speed', false, 'NOT TESTED — no hardware');

  // Branding metadata checks (source)
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  record('BRAND-01', 'package version is 1.0.0', pkg.version === '1.0.0', pkg.version);
  record('BRAND-02', 'productName is HitzQMS', pkg.build.productName === 'HitzQMS', pkg.build.productName);
  record('BRAND-03', 'appId preserved', pkg.build.appId === 'com.hospital.queuemanagement', pkg.build.appId);
  record('BRAND-04', 'executableName preserved', pkg.build.win.executableName === 'Hospital-QMS', pkg.build.win.executableName);
  record('BRAND-05', 'artifactName uses HitzQMS 1.0.0',
    pkg.build.nsis.artifactName.includes('HitzQMS-Setup-') && pkg.build.nsis.artifactName.includes('${version}'),
    pkg.build.nsis.artifactName);
  record('BRAND-06', 'downgrade guard present in NSIS hooks',
    fs.readFileSync(path.join(ROOT, 'installer', 'nsis', 'installer-hooks.nsh'), 'utf8').includes('VersionCompare'),
    'customInit VersionCompare');

  await pool.end();

  // Drop isolated DB
  const admin3 = await adminConnect(creds);
  await admin3.connect();
  await admin3.query(`DROP DATABASE IF EXISTS ${ISOLATED_DB}`);
  await admin3.end();

  const afterDelivery = await countDeliveryTickets(creds);
  record('DEL-02', 'Delivery DB still clean after isolated tests',
    afterDelivery.tickets === 0 && afterDelivery.users === 0 && afterDelivery.settings.is_setup_complete === false,
    JSON.stringify(afterDelivery));

  const failed = results.filter((r) => !r.ok && r.id !== 'PRINT-02');
  const report = {
    executedAt: new Date().toISOString(),
    results,
    passed: results.filter((r) => r.ok).length,
    failed: failed.length,
    knownLimitations: results.filter((r) => r.id === 'PRINT-02'),
  };
  fs.writeFileSync(path.join(ROOT, 'FRESH_DELIVERY_VERIFY_REPORT.json'), JSON.stringify(report, null, 2));
  console.log(`\nSummary: ${report.passed} passed, ${failed.length} failed (excluding known NOT TESTED)`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
