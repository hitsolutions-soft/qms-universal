/**
 * Isolated verification of per-user / per-counter UI appearance preferences.
 * Uses hospital_qms_appearance_test on an ephemeral port — never hospital_qms / :5000.
 */
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_appearance_test';
const TEST_PORT = 5031;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = 'qms-appearance-isolated-secret';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getPgCredentials() {
  const fs = require('fs');
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try {
      return JSON.parse(fs.readFileSync(credPath, 'utf8'));
    } catch (_) {}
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
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: TEST_PORT,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        },
        timeout: 20000
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed = data;
          try { parsed = JSON.parse(data); } catch (_) {}
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✅', msg);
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
  const guard = await pool.query('SELECT current_database() AS n');
  assert(guard.rows[0].n === TEST_DB && guard.rows[0].n !== 'hospital_qms', 'Isolated DB guard');
  await new Migrator(pool).migrate();

  const hashA = await bcrypt.hash('OperatorA#Test1', 10);
  const hashB = await bcrypt.hash('OperatorB#Test1', 10);
  const hashAdmin = await bcrypt.hash('AdminAppear#1', 10);

  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin_appear', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE
  `, [hashAdmin]);

  await pool.query('DELETE FROM tickets');
  await pool.query("DELETE FROM users WHERE role <> 'admin'");
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM departments');

  const dept = (await pool.query(`
    INSERT INTO departments (name, code, prefix, active) VALUES ('Lab','LAB','L',TRUE) RETURNING id
  `)).rows[0];

  const cA = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter A', 1, $1, 'active', TRUE, 'op_a') RETURNING id
  `, [dept.id])).rows[0];
  const cB = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter B', 2, $1, 'active', TRUE, 'op_b') RETURNING id
  `, [dept.id])).rows[0];

  await pool.query(`
    INSERT INTO users (username, password, role, counter_id, is_active)
    VALUES ('op_a', $1, 'counter', $2, TRUE)
  `, [hashA, cA.id]);
  await pool.query(`
    INSERT INTO users (username, password, role, counter_id, is_active)
    VALUES ('op_b', $1, 'counter', $2, TRUE)
  `, [hashB, cB.id]);

  // Ensure column exists from migration 018
  const col = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_name='users' AND column_name='ui_preferences'
  `);
  assert(col.rows.length === 1, 'users.ui_preferences column present');

  await pool.end();
  return { counterA: cA.id, counterB: cB.id };
}

async function startServer() {
  const creds = getPgCredentials();
  const env = {
    ...process.env,
    PORT: String(TEST_PORT),
    LOCAL_PG_DATABASE: TEST_DB,
    LOCAL_PG_HOST: creds.host || '127.0.0.1',
    LOCAL_PG_PORT: String(creds.port || 5433),
    LOCAL_PG_USER: creds.user || 'postgres',
    LOCAL_PG_PASSWORD: creds.password || '',
    JWT_SECRET,
    JWT_REFRESH_SECRET: JWT_SECRET + '-refresh',
    NODE_ENV: 'test',
    QMS_SKIP_VOICE: '1'
  };
  const child = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    env,
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let ready = false;
  child.stdout.on('data', (d) => {
    const s = d.toString();
    if (/listening|Server running|port/i.test(s)) ready = true;
  });
  child.stderr.on('data', (d) => {
    const s = d.toString();
    if (!/DeprecationWarning|ExperimentalWarning/.test(s)) {
      // keep quiet unless useful
    }
  });
  for (let i = 0; i < 60; i++) {
    try {
      const h = await httpJson('GET', '/api/system/status');
      if (h.status < 500) {
        ready = true;
        break;
      }
    } catch (_) {}
    await sleep(500);
  }
  if (!ready) {
    child.kill();
    throw new Error('Isolated server failed to start');
  }
  return child;
}

async function login(username, password) {
  const res = await httpJson('POST', '/api/auth/login', { username, password, component: 'counter' });
  assert(res.status === 200, `login ${username}`);
  const token = res.body.token || res.body.accessToken;
  assert(Boolean(token), `token for ${username}`);
  return { token, user: res.body.user };
}

async function main() {
  console.log('=== UI Appearance isolated verification ===');
  console.log('DB:', TEST_DB, 'port:', TEST_PORT);
  if (TEST_PORT === 5000 || TEST_DB === 'hospital_qms') {
    throw new Error('Refusing production target');
  }

  const ids = await prepareDb();
  const server = await startServer();

  try {
    const a = await login('op_a', 'OperatorA#Test1');
    const b = await login('op_b', 'OperatorB#Test1');
    const authA = { Authorization: `Bearer ${a.token}` };
    const authB = { Authorization: `Bearer ${b.token}` };

    // Default light
    let gA = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterA}`, null, authA);
    assert(gA.status === 200, 'GET prefs A');
    assert((gA.body.preferences.counterAppearance || 'light') === 'light', 'A default light');

    // A → dark for counter A
    let pA = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter',
      counterId: ids.counterA,
      appearance: 'dark'
    }, authA);
    assert(pA.status === 200, 'PUT A dark');
    assert(pA.body.preferences.counters[ids.counterA] === 'dark', 'A stored dark');

    // B remains light for counter B
    let gB = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterB}`, null, authB);
    assert(gB.status === 200, 'GET prefs B');
    assert((gB.body.preferences.counterAppearance || 'light') === 'light', 'B still light after A changed');

    // B cannot write A's counter
    let deny = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter',
      counterId: ids.counterA,
      appearance: 'system'
    }, authB);
    assert(deny.status === 403, 'B cannot update A counter (403)');

    // Reject client-supplied userId
    let bad = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter',
      counterId: ids.counterA,
      appearance: 'light',
      userId: '00000000-0000-0000-0000-000000000099'
    }, authA);
    assert(bad.status === 400, 'Reject client userId');

    // Reload simulation: GET again
    gA = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterA}`, null, authA);
    assert(gA.body.preferences.counterAppearance === 'dark', 'A dark survives re-fetch (reload)');

    // Re-login persistence (new JWT, same user)
    const a2 = await login('op_a', 'OperatorA#Test1');
    const authA2 = { Authorization: `Bearer ${a2.token}` };
    gA = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterA}`, null, authA2);
    assert(gA.body.preferences.counterAppearance === 'dark', 'A dark survives re-login');
    gB = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterB}`, null, authB);
    assert((gB.body.preferences.counterAppearance || 'light') === 'light', 'B still light after A re-login');

    // Admin appearance independent
    const adminLogin = await httpJson('POST', '/api/auth/login', {
      username: 'admin_appear',
      password: 'AdminAppear#1',
      component: 'admin'
    });
    assert(adminLogin.status === 200, 'admin login');
    const authAdmin = { Authorization: `Bearer ${adminLogin.body.token || adminLogin.body.accessToken}` };
    const adminPut = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'admin',
      appearance: 'dark'
    }, authAdmin);
    assert(adminPut.status === 200, 'admin appearance dark');
    const adminGet = await httpJson('GET', '/api/auth/ui-preferences', null, authAdmin);
    assert(adminGet.body.preferences.admin === 'dark', 'admin pref persisted');

    // Counter A still dark and B still light
    gA = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterA}`, null, authA2);
    gB = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterB}`, null, authB);
    assert(gA.body.preferences.counterAppearance === 'dark', 'A unaffected by admin pref');
    assert(gB.body.preferences.counterAppearance === 'light', 'B unaffected by admin pref');

    // Unauthenticated rejection
    const noAuth = await httpJson('GET', `/api/auth/ui-preferences?counterId=${ids.counterA}`);
    assert(noAuth.status === 401, 'GET without token → 401');
    const noAuthPut = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter',
      counterId: ids.counterA,
      appearance: 'light'
    });
    assert(noAuthPut.status === 401, 'PUT without token → 401');

    console.log('\nAPI isolation checks passed. Restarting isolated backend for DB persistence…');
  } finally {
    try { server.kill(); } catch (_) {}
  }

  // Persistence across backend process restart (DB-backed, not in-memory)
  await sleep(800);
  const server2 = await startServer();
  try {
    const a3 = await login('op_a', 'OperatorA#Test1');
    const b3 = await login('op_b', 'OperatorB#Test1');
    const gA3 = await httpJson(
      'GET',
      `/api/auth/ui-preferences?counterId=${ids.counterA}`,
      null,
      { Authorization: `Bearer ${a3.token}` }
    );
    const gB3 = await httpJson(
      'GET',
      `/api/auth/ui-preferences?counterId=${ids.counterB}`,
      null,
      { Authorization: `Bearer ${b3.token}` }
    );
    assert(gA3.status === 200 && gA3.body.preferences.counterAppearance === 'dark', 'A dark survives backend restart');
    assert(gB3.status === 200 && (gB3.body.preferences.counterAppearance || 'light') === 'light', 'B light survives backend restart');

    const admin3 = await httpJson('POST', '/api/auth/login', {
      username: 'admin_appear',
      password: 'AdminAppear#1',
      component: 'admin'
    });
    const gAdmin3 = await httpJson('GET', '/api/auth/ui-preferences', null, {
      Authorization: `Bearer ${admin3.body.token || admin3.body.accessToken}`
    });
    assert(gAdmin3.body.preferences.admin === 'dark', 'admin dark survives backend restart');

    console.log('\nAll isolated appearance API checks passed (including restart persistence).');
  } finally {
    try { server2.kill(); } catch (_) {}
  }
}

main().catch((e) => {
  console.error('❌', e);
  process.exit(1);
});
