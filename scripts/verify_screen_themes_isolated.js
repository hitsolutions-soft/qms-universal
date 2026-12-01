/**
 * Isolated checks for per-user admin themes and per-screen display themes.
 * Database hospital_qms_screen_theme_test, port 5033. Never hospital_qms / :5000.
 */
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_screen_theme_test';
const TEST_PORT = 5033;
const JWT_SECRET = 'qms-screen-theme-isolated-secret';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getPgCredentials() {
  const fs = require('fs');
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
      timeout: 20000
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
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout ' + method + ' ' + urlPath)); });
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
  const hashA = await bcrypt.hash('AdminA#Theme1', 10);
  const hashB = await bcrypt.hash('AdminB#Theme1', 10);
  const hashOp = await bcrypt.hash('OpTheme#1', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active) VALUES
      ('admin_theme_a', $1, 'admin', TRUE),
      ('admin_theme_b', $2, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, role = 'admin', is_active = TRUE
  `, [hashA, hashB]);
  await pool.query('DELETE FROM tickets');
  await pool.query("DELETE FROM users WHERE role <> 'admin'");
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM displays');
  await pool.query('DELETE FROM departments');
  const dept = (await pool.query(`
    INSERT INTO departments (name, code, prefix, active) VALUES ('Theme Lab','TL','T',TRUE) RETURNING id
  `)).rows[0];
  await pool.end();
  return { deptId: dept.id, hashOp };
}

function startServer() {
  const creds = getPgCredentials();
  const child = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    env: {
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
      QMS_DISABLE_CLOUD_SYNC: '1',
      QMS_SKIP_VOICE: '1'
    },
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return child;
}

async function waitReady(child) {
  for (let i = 0; i < 60; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status && h.status < 500) return;
    } catch (_) {}
    await sleep(400);
  }
  try { child.kill(); } catch (_) {}
  throw new Error('Isolated server failed to start');
}

async function login(username, password, component) {
  const res = await httpJson('POST', '/api/auth/login', { username, password, component });
  assert(res.status === 200, `login ${username} (${component})`);
  const token = res.body.token || res.body.accessToken;
  assert(Boolean(token), `token for ${username}`);
  return token;
}

async function main() {
  if (TEST_PORT === 5000 || TEST_DB === 'hospital_qms') throw new Error('Refusing production target');
  console.log('=== Screen theme isolation ===');
  const ids = await prepareDb();
  let server = startServer();
  await waitReady(server);
  try {
    const tokenA = await login('admin_theme_a', 'AdminA#Theme1', 'admin');
    const tokenB = await login('admin_theme_b', 'AdminB#Theme1', 'admin');
    const authA = { Authorization: `Bearer ${tokenA}` };
    const authB = { Authorization: `Bearer ${tokenB}` };

    const putA = await httpJson('PUT', '/api/auth/ui-preferences', { scope: 'admin', appearance: 'navy' }, authA);
    assert(putA.status === 200 && putA.body.preferences.admin === 'navy', 'Admin A saved navy');
    const putB = await httpJson('PUT', '/api/auth/ui-preferences', { scope: 'admin', appearance: 'teal' }, authB);
    assert(putB.status === 200 && putB.body.preferences.admin === 'teal', 'Admin B saved teal');
    const getA = await httpJson('GET', '/api/auth/ui-preferences', null, authA);
    const getB = await httpJson('GET', '/api/auth/ui-preferences', null, authB);
    assert(getA.body.preferences.admin === 'navy', 'Admin A reload still navy');
    assert(getB.body.preferences.admin === 'teal', 'Admin B reload still teal');

    const badAdmin = await httpJson('PUT', '/api/auth/ui-preferences', { scope: 'admin', appearance: 'pink' }, authA);
    assert(badAdmin.status === 400, 'Admin rejects an unknown theme');

    const c1 = await httpJson('POST', '/api/counters', {
      name: 'Theme Desk 1', counterNumber: 11, department: ids.deptId, username: 'op_theme', password: 'OpTheme#1'
    }, authA);
    assert(c1.status === 201, 'create counter 1');
    const c2 = await httpJson('POST', '/api/counters', {
      name: 'Theme Desk 2', counterNumber: 12, department: ids.deptId, username: 'op_theme_b', password: 'OpTheme#1'
    }, authA);
    assert(c2.status === 201, 'create counter 2');
    const id1 = c1.body.counter.id || c1.body.counter._id;
    const id2 = c2.body.counter.id || c2.body.counter._id;

    const opToken = await login('op_theme', 'OpTheme#1', 'counter');
    const authOp = { Authorization: `Bearer ${opToken}` };
    const opDark = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter', counterId: id1, appearance: 'dark'
    }, authOp);
    assert(opDark.status === 200 && opDark.body.preferences.counters[id1] === 'dark', 'Operator dark preference kept');
    const opNavy = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter', counterId: id1, appearance: 'navy'
    }, authOp);
    assert(opNavy.status === 400, 'Operator cannot store navy on the counter-operator preference');
    const opStill = await httpJson('GET', `/api/auth/ui-preferences?counterId=${id1}`, null, authOp);
    assert(opStill.body.preferences.counterAppearance === 'dark', 'Operator preference remains dark');
    const opOther = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter', counterId: id2, appearance: 'light'
    }, authOp);
    assert(opOther.status === 403, 'Operator cannot change the other counter preference');

    const theme1 = await httpJson('PUT', `/api/counters/${id1}`, {
      name: 'Theme Desk 1',
      waitingScreenSettings: { colorTheme: 'teal' }
    }, authA);
    assert(theme1.status === 200, 'Save patient theme on counter 1');
    const theme2 = await httpJson('PUT', `/api/counters/${id2}`, {
      waitingScreenSettings: { colorTheme: 'light' }
    }, authA);
    assert(theme2.status === 200, 'Save patient theme on counter 2');
    const pub1 = await httpJson('GET', `/api/counters/${id1}`);
    const pub2 = await httpJson('GET', `/api/counters/${id2}`);
    assert(pub1.body.colorTheme === 'teal', 'Public counter 1 theme is teal');
    assert(pub2.body.colorTheme === 'light', 'Public counter 2 theme is light');
    assert(!pub1.body.password && !pub1.body.username, 'Public counter payload has no credentials');
    const badTheme = await httpJson('PUT', `/api/counters/${id1}`, {
      waitingScreenSettings: { colorTheme: 'pink' }
    }, authA);
    assert(badTheme.status === 400, 'Invalid patient theme rejected');
    const pub1b = await httpJson('GET', `/api/counters/${id1}`);
    assert(pub1b.body.colorTheme === 'teal', 'Rejected theme did not replace counter 1');

    const dA = await httpJson('POST', '/api/displays', {
      displayId: 'WAIT-THEME-A',
      name: 'Lobby A',
      type: 'waiting',
      settings: { colorTheme: 'navy', showAds: true, soundNotifications: true, layout: 'standard', theme: 'default' }
    }, authA);
    assert(dA.status === 201 || dA.status === 200, `create display A (${dA.status})`);
    const dB = await httpJson('POST', '/api/displays', {
      displayId: 'WAIT-THEME-B',
      name: 'Lobby B',
      type: 'waiting',
      settings: { colorTheme: 'dark', showAds: false, soundNotifications: true, layout: 'standard' }
    }, authA);
    assert(dB.status === 201 || dB.status === 200, `create display B (${dB.status})`);
    const dispA = dA.body.display || dA.body;
    const dispB = dB.body.display || dB.body;
    const dispAId = dispA.id || dispA._id;
    const changed = await httpJson('PUT', `/api/displays/${dispAId}`, {
      settings: { colorTheme: 'light', showAds: true }
    }, authA);
    assert(changed.status === 200, 'Update display A theme');
    const readA = await httpJson('GET', '/api/displays/WAIT-THEME-A');
    const readB = await httpJson('GET', '/api/displays/WAIT-THEME-B');
    assert(readA.body.display.settings.colorTheme === 'light', 'Display A is light');
    assert(readA.body.display.settings.showAds === true, 'Display A advertisements stay enabled');
    assert(readB.body.display.settings.colorTheme === 'dark', 'Display B stayed dark');
    assert(readB.body.display.settings.showAds === false, 'Display B advertisement setting stayed off');

    const creds = getPgCredentials();
    const pool = new Pool({
      host: creds.host || '127.0.0.1',
      port: parseInt(creds.port || '5433', 10),
      user: creds.user || 'postgres',
      password: creds.password,
      database: TEST_DB
    });
    const hashes = await pool.query(`SELECT username, password FROM users WHERE username IN ('op_theme','op_theme_b')`);
    for (const row of hashes.rows) {
      assert(String(row.password).startsWith('$2'), `${row.username} password still hashed`);
      const ok = await bcrypt.compare('OpTheme#1', row.password);
      assert(ok, `${row.username} password unchanged after theme save`);
    }
    await pool.end();
    console.log('API checks passed. Restarting backend…');
  } finally {
    try { server.kill(); } catch (_) {}
  }

  await sleep(800);
  server = startServer();
  await waitReady(server);
  try {
    const tokenA = await login('admin_theme_a', 'AdminA#Theme1', 'admin');
    const tokenB = await login('admin_theme_b', 'AdminB#Theme1', 'admin');
    const a = await httpJson('GET', '/api/auth/ui-preferences', null, { Authorization: `Bearer ${tokenA}` });
    const b = await httpJson('GET', '/api/auth/ui-preferences', null, { Authorization: `Bearer ${tokenB}` });
    assert(a.body.preferences.admin === 'navy', 'Admin A navy survives restart');
    assert(b.body.preferences.admin === 'teal', 'Admin B teal survives restart');
    const readA = await httpJson('GET', '/api/displays/WAIT-THEME-A');
    const readB = await httpJson('GET', '/api/displays/WAIT-THEME-B');
    assert(readA.body.display.settings.colorTheme === 'light', 'Display A light survives restart');
    assert(readB.body.display.settings.colorTheme === 'dark', 'Display B dark survives restart');
    const counters = await httpJson('GET', '/api/counters');
    const list = counters.body.counters || counters.body || [];
    const byName = {};
    for (const c of list) byName[c.name] = c.colorTheme;
    assert(byName['Theme Desk 1'] === 'teal', 'Counter 1 teal survives restart');
    assert(byName['Theme Desk 2'] === 'light', 'Counter 2 light survives restart');
    console.log('\nAll screen-theme isolation checks passed.');
  } finally {
    try { server.kill(); } catch (_) {}
  }
}

main().catch((e) => {
  console.error('❌', e);
  process.exit(1);
});
