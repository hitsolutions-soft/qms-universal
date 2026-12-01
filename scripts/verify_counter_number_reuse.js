/**
 * Isolated verification: counter-number reuse after soft-delete
 *
 * Does NOT touch production hospital_qms.
 * Does NOT reset production credentials.
 * Does NOT modify applied migrations on production.
 *
 * Scenarios:
 * 1. Active duplicate rejected (409)
 * 2. Disabled counter still reserves its number
 * 3. Deleted number successfully reused (new UUID + fresh operator link)
 * 4. Concurrent attempts create exactly one replacement
 * 5. Editing to an occupied number is rejected (409)
 * 6. Historical records unchanged; old links cannot access replacement
 * 7. Department-based uniqueness remains intact (same number OK across depts)
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_counter_number_reuse_test';
const TEST_PORT = 5027;
const BASE = `http://127.0.0.1:${TEST_PORT}`;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getPgCredentials() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try { return JSON.parse(fs.readFileSync(credPath, 'utf8')); } catch (_) {}
  }
  return {
    host: process.env.LOCAL_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
    user: process.env.LOCAL_PG_USER || 'postgres',
    password: process.env.LOCAL_PG_PASSWORD || ''
  };
}

function httpJson(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      },
      timeout: 25000
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function extractLoginToken(loginUrl) {
  const m = String(loginUrl || '').match(/[?&]t=([^&#]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

async function prepareDb() {
  const creds = getPgCredentials();
  const admin = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: 'postgres'
  });
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }

  const pool = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: TEST_DB
  });
  const { rows } = await pool.query('SELECT current_database() AS n');
  assert(rows[0].n === TEST_DB && rows[0].n !== 'hospital_qms', 'startup guard: must use isolated DB');

  const migrateResult = await new Migrator(pool).migrate();
  assert(
    migrateResult.applied.includes('019_counter_number_soft_delete_unique.sql') ||
    (await pool.query(`SELECT 1 FROM pg_indexes WHERE indexname = 'idx_counters_dept_number_active'`)).rows.length === 1,
    'partial unique index idx_counters_dept_number_active must exist'
  );

  // Preflight must report no active conflicts on a fresh DB
  const conflicts = await pool.query(`
    SELECT department_id, counter_number, COUNT(*) AS c
    FROM counters
    WHERE is_deleted = FALSE AND department_id IS NOT NULL
    GROUP BY department_id, counter_number
    HAVING COUNT(*) > 1
  `);
  assert(conflicts.rows.length === 0, 'preflight: unexpected active duplicates on fresh DB');

  const adminHash = await bcrypt.hash('admin123', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_deleted = FALSE, is_active = TRUE
  `, [adminHash]);

  const d1 = (await pool.query(`
    INSERT INTO departments (name, code, prefix, estimated_wait_time, active)
    VALUES ('Reuse Dept A', 'RUA', 'RUA', 15, TRUE)
    RETURNING id, name, code, prefix
  `)).rows[0];
  const d2 = (await pool.query(`
    INSERT INTO departments (name, code, prefix, estimated_wait_time, active)
    VALUES ('Reuse Dept B', 'RUB', 'RUB', 15, TRUE)
    RETURNING id, name, code, prefix
  `)).rows[0];

  return { pool, creds, d1, d2 };
}

async function startServer(creds) {
  const env = {
    ...process.env,
    PORT: String(TEST_PORT),
    NODE_ENV: 'test',
    LOCAL_PG_HOST: creds.host || '127.0.0.1',
    LOCAL_PG_PORT: String(creds.port || 5433),
    LOCAL_PG_USER: creds.user || 'postgres',
    LOCAL_PG_PASSWORD: creds.password || '',
    LOCAL_PG_DATABASE: TEST_DB,
    DATABASE_URL: '',
    JWT_SECRET: 'counter-number-reuse-test-secret',
    SKIP_ELECTRON: '1'
  };

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let ready = false;
  const onData = (buf) => {
    const s = buf.toString();
    if (s.includes('Server running') || s.includes('listening') || s.includes(`port ${TEST_PORT}`)) {
      ready = true;
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  for (let i = 0; i < 60 && !ready; i++) {
    try {
      const health = await httpJson('GET', '/api/system/health');
      if (health.status && health.status < 500) {
        ready = true;
        break;
      }
    } catch (_) {}
    await sleep(500);
  }
  if (!ready) {
    // One more direct probe
    try {
      await httpJson('GET', '/api/auth/me');
      ready = true;
    } catch (_) {}
  }
  assert(ready, 'test server failed to start');
  return child;
}

async function loginAdmin() {
  const res = await httpJson('POST', '/api/auth/login', {
    username: 'admin',
    password: 'admin123',
    component: 'admin'
  });
  assert(res.status === 200 && (res.body.token || res.body.accessToken), `admin login failed: ${JSON.stringify(res.body)}`);
  return res.body.token || res.body.accessToken;
}

async function main() {
  console.log('================================================================');
  console.log(' Counter-number reuse after soft-delete — isolated verification');
  console.log(` DB=${TEST_DB}  PORT=${TEST_PORT}`);
  console.log('================================================================');

  const results = [];
  const { pool, creds, d1, d2 } = await prepareDb();
  let child = null;

  try {
    child = await startServer(creds);
    const token = await loginAdmin();
    const auth = { Authorization: `Bearer ${token}` };

    // --- Scenario 1: Active duplicate rejected ---
    const create1 = await httpJson('POST', '/api/counters', {
      counterNumber: 11,
      name: 'Desk 11',
      department: d1.id,
      type: 'department'
    }, auth);
    assert(create1.status === 201 && create1.body.counter?.id, `create1 failed: ${JSON.stringify(create1.body)}`);
    const c1Id = create1.body.counter.id;
    const c1Token = extractLoginToken(create1.body.counter.loginUrl);
    assert(c1Token, 'create1 must return operator login link token');

    const dupActive = await httpJson('POST', '/api/counters', {
      counterNumber: 11,
      name: 'Desk 11 Dup',
      department: d1.id,
      type: 'department'
    }, auth);
    assert(dupActive.status === 409, `S1 expected 409, got ${dupActive.status}`);
    assert(dupActive.body.field === 'counterNumber' || dupActive.body.fields?.counterNumber, 'S1 field-level error');
    results.push({ id: 1, name: 'Active duplicate rejected (409)', pass: true });

    // --- Scenario 2: Disabled counter still reserves number ---
    const create2 = await httpJson('POST', '/api/counters', {
      counterNumber: 12,
      name: 'Desk 12',
      department: d1.id,
      type: 'department'
    }, auth);
    assert(create2.status === 201, `create2 failed: ${JSON.stringify(create2.body)}`);
    const disable = await httpJson('PUT', `/api/counters/${create2.body.counter.id}/disable`, {}, auth);
    assert(disable.status === 200 || disable.status === 201, `disable failed: ${JSON.stringify(disable.body)}`);

    const dupDisabled = await httpJson('POST', '/api/counters', {
      counterNumber: 12,
      name: 'Desk 12 after disable',
      department: d1.id,
      type: 'department'
    }, auth);
    assert(dupDisabled.status === 409, `S2 expected 409 for disabled reservation, got ${dupDisabled.status}`);
    results.push({ id: 2, name: 'Disabled counter still reserves number', pass: true });

    // --- Scenario 6 prep: historical ticket linked to c1 before delete ---
    const ticket = (await pool.query(`
      INSERT INTO tickets (ticket_number, department_id, status, priority, assigned_counter_id, assigned_counter_number)
      VALUES ('RUA001', $1, 'completed', 'normal', $2, 11)
      RETURNING id, assigned_counter_id, assigned_counter_number, ticket_number
    `, [d1.id, c1Id])).rows[0];
    await pool.query(`
      INSERT INTO activities (action, counter_id, ticket_id, details)
      VALUES ('TICKET_COMPLETED', $1, $2, 'Historical serve at Counter 11')
    `, [c1Id, ticket.id]);

    // --- Scenario 3: Deleted number reused ---
    const del = await httpJson('DELETE', `/api/counters/${c1Id}`, null, auth);
    assert(del.status === 200, `delete c1 failed: ${JSON.stringify(del.body)}`);

    const deletedRow = (await pool.query(`SELECT id, is_deleted, operator_login_token FROM counters WHERE id = $1`, [c1Id])).rows[0];
    assert(deletedRow.is_deleted === true, 'soft-delete flag');
    assert(deletedRow.operator_login_token == null, 'operator login token cleared on delete');

    const oldLinkResolve = await httpJson('GET', `/api/counters/operator-login/${encodeURIComponent(c1Token)}`);
    assert(
      oldLinkResolve.status === 404 || oldLinkResolve.status === 400 || oldLinkResolve.body?.success === false,
      `S3/S6 old operator link must not resolve: ${JSON.stringify(oldLinkResolve)}`
    );

    const reuse = await httpJson('POST', '/api/counters', {
      counterNumber: 11,
      name: 'Desk 11 Replacement',
      department: d1.id,
      type: 'department'
    }, auth);
    assert(reuse.status === 201, `S3 reuse failed: ${JSON.stringify(reuse.body)}`);
    const replacement = reuse.body.counter;
    assert(String(replacement.id) !== String(c1Id), 'S3 replacement must have new UUID');
    const newToken = extractLoginToken(replacement.loginUrl);
    assert(newToken && newToken !== c1Token, 'S3 replacement must have fresh operator-login token');
    results.push({ id: 3, name: 'Deleted number successfully reused', pass: true });

    // --- Scenario 6: historical unchanged; old link cannot access replacement ---
    const histTicket = (await pool.query(
      `SELECT assigned_counter_id, assigned_counter_number FROM tickets WHERE id = $1`,
      [ticket.id]
    )).rows[0];
    assert(String(histTicket.assigned_counter_id) === String(c1Id), 'S6 historical ticket counter id unchanged');
    assert(Number(histTicket.assigned_counter_number) === 11, 'S6 historical ticket number unchanged');

    const histAct = (await pool.query(
      `SELECT counter_id FROM activities WHERE ticket_id = $1 AND action = 'TICKET_COMPLETED'`,
      [ticket.id]
    )).rows[0];
    assert(String(histAct.counter_id) === String(c1Id), 'S6 historical activity still points at deleted counter');

    const oldLinkAgain = await httpJson('GET', `/api/counters/operator-login/${encodeURIComponent(c1Token)}`);
    assert(
      oldLinkAgain.status === 404 || oldLinkAgain.status === 400 || oldLinkAgain.body?.success === false,
      'S6 old link still invalid after replacement'
    );
    const newLink = await httpJson('GET', `/api/counters/operator-login/${encodeURIComponent(newToken)}`);
    assert(newLink.status === 200 && String(newLink.body?.counter?.id || newLink.body?.id) === String(replacement.id),
      `S6 new link must resolve to replacement: ${JSON.stringify(newLink.body)}`);
    results.push({ id: 6, name: 'Historical records unchanged; old links cannot access replacement', pass: true });

    // --- Scenario 4: Concurrent attempts create exactly one ---
    // Soft-delete the replacement so number 11 is free again, then race two creates.
    await httpJson('DELETE', `/api/counters/${replacement.id}`, null, auth);

    const concurrentPayload = {
      counterNumber: 11,
      name: 'Concurrent Desk 11',
      department: d1.id,
      type: 'department'
    };
    const [rA, rB] = await Promise.all([
      httpJson('POST', '/api/counters', concurrentPayload, auth),
      httpJson('POST', '/api/counters', concurrentPayload, auth)
    ]);
    const statuses = [rA.status, rB.status].sort();
    assert(
      (statuses[0] === 201 && statuses[1] === 409) || (statuses[0] === 409 && statuses[1] === 201),
      `S4 expected one 201 and one 409, got ${rA.status}/${rB.status}: ${JSON.stringify([rA.body, rB.body])}`
    );
    const winners = (await pool.query(`
      SELECT id FROM counters
      WHERE department_id = $1 AND counter_number = 11 AND is_deleted = FALSE
    `, [d1.id])).rows;
    assert(winners.length === 1, `S4 expected exactly one active counter #11, found ${winners.length}`);
    results.push({ id: 4, name: 'Concurrent attempts create exactly one replacement', pass: true });

    // --- Scenario 5: Editing to occupied number rejected ---
    const create3 = await httpJson('POST', '/api/counters', {
      counterNumber: 13,
      name: 'Desk 13',
      department: d1.id,
      type: 'department'
    }, auth);
    assert(create3.status === 201, `create3 failed: ${JSON.stringify(create3.body)}`);
    const editConflict = await httpJson('PUT', `/api/counters/${create3.body.counter.id}`, {
      counterNumber: 12,
      name: 'Desk 13 trying 12',
      department: d1.id,
      type: 'department'
    }, auth);
    assert(editConflict.status === 409, `S5 expected 409, got ${editConflict.status}`);
    assert(editConflict.body.field === 'counterNumber' || editConflict.body.fields?.counterNumber, 'S5 field-level error');
    results.push({ id: 5, name: 'Editing to occupied number rejected', pass: true });

    // --- Scenario 7: Department-based uniqueness intact ---
    const otherDept = await httpJson('POST', '/api/counters', {
      counterNumber: 12,
      name: 'Desk 12 in Dept B',
      department: d2.id,
      type: 'department'
    }, auth);
    assert(otherDept.status === 201, `S7 same number in other dept should succeed: ${JSON.stringify(otherDept.body)}`);
    const cross = await pool.query(`
      SELECT department_id, counter_number, COUNT(*) FILTER (WHERE is_deleted = FALSE) AS active_count
      FROM counters
      WHERE counter_number = 12
      GROUP BY department_id, counter_number
    `);
    assert(cross.rows.length >= 2, 'S7 expected counter 12 in at least two departments');
    results.push({ id: 7, name: 'Department-based uniqueness remains intact', pass: true });

  } finally {
    if (child) {
      try { child.kill(); } catch (_) {}
      await sleep(500);
    }
    await pool.end().catch(() => {});

    // Drop throwaway DB
    try {
      const admin = new Pool({
        host: creds.host || '127.0.0.1',
        port: parseInt(creds.port || '5433', 10),
        user: creds.user || 'postgres',
        password: creds.password,
        database: 'postgres'
      });
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      await admin.end();
    } catch (e) {
      console.warn('Cleanup warning:', e.message);
    }
  }

  console.log('\n----------------------------------------------------------------');
  for (const r of results.sort((a, b) => a.id - b.id)) {
    console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.id}. ${r.name}`);
  }
  console.log('----------------------------------------------------------------');
  const failed = results.filter(r => !r.pass);
  if (failed.length || results.length < 7) {
    console.error(`FAILED: ${failed.length || (7 - results.length)} scenario(s)`);
    process.exit(1);
  }
  console.log('ALL 7 SCENARIOS PASSED');
  process.exit(0);
}

main().catch((e) => {
  console.error('\nVERIFICATION ERROR:', e.message);
  console.error(e.stack);
  process.exit(1);
});
