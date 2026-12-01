/**
 * Verify migration 017 allows reception + waiting + universal display seeds.
 */
const path = require('path');
const fs = require('fs');
const { Pool } = require('../backend/node_modules/pg');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_displays_type_test';

function getCreds() {
  return JSON.parse(fs.readFileSync(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'), 'utf8'));
}

(async () => {
  const creds = getCreds();
  const admin = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  const pool = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: TEST_DB });
  if ((await pool.query('SELECT current_database() AS n')).rows[0].n !== TEST_DB) throw new Error('guard');
  const mig = await new Migrator(pool).migrate();
  console.log('migrations applied', mig.applied.map((a) => a.name || a).slice(-3));

  const def = await pool.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='displays_type_check'`);
  console.log('constraint', def.rows[0]?.def);

  const types = ['waiting', 'universal', 'department', 'counter', 'central', 'reception'];
  const results = [];
  for (const t of types) {
    try {
      await pool.query(
        `INSERT INTO displays (display_id, name, type, enabled) VALUES ($1, $2, $3, TRUE)`,
        [`T-${t}`, `Test ${t}`, t]
      );
      results.push({ type: t, ok: true });
    } catch (e) {
      results.push({ type: t, ok: false, error: e.message });
    }
  }

  // Reject unsupported
  let rejectedBogus = false;
  try {
    await pool.query(`INSERT INTO displays (display_id, name, type, enabled) VALUES ('T-bogus','Bogus','kiosk',TRUE)`);
  } catch (_) {
    rejectedBogus = true;
  }

  console.log(JSON.stringify({ results, rejectedBogus }, null, 2));
  const pass = types.every((t) => results.find((r) => r.type === t)?.ok) && rejectedBogus && /reception/.test(def.rows[0]?.def || '');
  console.log(pass ? '✅ DISPLAYS TYPE CONSTRAINT PASS' : '❌ FAIL');

  await pool.end();
  const a2 = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await a2.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await a2.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a2.end();
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
