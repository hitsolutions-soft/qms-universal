/**
 * Isolated verification: dispenser + waiting-display stable links, bound login,
 * wrong-link rejection, credential permanence, and device isolation.
 * Uses hospital_qms_device_identity_test — never hospital_qms.
 * Does not rebuild the installer.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_device_identity_test';
const TEST_PORT = 5031;
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'device_identity_verify');

const DISP_A_PASS = 'DispA#Bound1';
const DISP_B_PASS = 'DispB#Bound2';
const DISP_A_NEXT = 'DispA#Changed9';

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
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout ' + method + ' ' + urlPath)); });
    if (payload) req.write(payload);
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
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
  assert(rows[0].n === TEST_DB && rows[0].n !== 'hospital_qms', 'refusing to use production database');

  const migrator = new Migrator(pool);
  await migrator.migrate();

  // Ensure admin user exists for API login
  const adminHash = await bcrypt.hash('admin123', 10);
  await pool.query(
    `INSERT INTO users (username, password, role, permissions, is_active, is_deleted, login_attempts)
     VALUES ('admin', $1, 'admin', '{"token_version":1}'::jsonb, TRUE, FALSE, 0)
     ON CONFLICT DO NOTHING`,
    [adminHash]
  ).catch(async () => {
    // Some schemas lack unique on username — try plain insert if missing
    const { rows: existing } = await pool.query(`SELECT id FROM users WHERE username = 'admin' LIMIT 1`);
    if (!existing[0]) {
      await pool.query(
        `INSERT INTO users (username, password, role, permissions, is_active, is_deleted, login_attempts)
         VALUES ('admin', $1, 'admin', '{"token_version":1}'::jsonb, TRUE, FALSE, 0)`,
        [adminHash]
      );
    }
  });

  const dept = (await pool.query(
    `INSERT INTO departments (name, code, prefix, active)
     VALUES ('Identity Lab', 'IDLAB', 'ID', TRUE)
     RETURNING id, name, code`
  )).rows[0];

  return { pool, dept, creds };
}

function startBackend() {
  const env = {
    ...process.env,
    PORT: String(TEST_PORT),
    LOCAL_PG_DATABASE: TEST_DB,
    NODE_ENV: 'test',
    JWT_SECRET: 'device-identity-test-secret',
    JWT_REFRESH_SECRET: 'device-identity-test-refresh'
  };
  const log = [];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => log.push(d.toString()));
  child.stderr.on('data', (d) => log.push(d.toString()));
  child.log = () => log.join('');
  return child;
}

async function waitReady(backend, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await httpJson('GET', '/api/health');
      if (r.status && r.status < 500) return;
    } catch (_) {}
    if (backend.exitCode != null) throw new Error('backend exited early:\n' + backend.log().slice(-2000));
    await sleep(500);
  }
  throw new Error('backend not ready:\n' + backend.log().slice(-2000));
}

async function stopBackend(backend) {
  if (!backend || backend.exitCode != null) return;
  backend.kill('SIGTERM');
  await sleep(800);
  if (backend.exitCode == null) backend.kill('SIGKILL');
}

async function login(username, password, component, extra = {}) {
  const res = await httpJson('POST', '/api/auth/login', {
    username, password, component, ...extra
  });
  return {
    status: res.status,
    code: res.body?.code,
    token: res.body?.accessToken || res.body?.token,
    body: res.body
  };
}

async function main() {
  fs.mkdirSync(ARTIFACT, { recursive: true });
  const report = { success: false, passed: [], failed: [], startedAt: new Date().toISOString() };
  const pass = (m) => { report.passed.push(m); console.log('✓', m); };

  let info = null;
  let backend = null;

  try {
    info = await prepareDb();
    backend = startBackend();
    await waitReady(backend);
    pass(`Backend on ${TEST_PORT} using ${TEST_DB}`);

    const admin = await login('admin', 'admin123', 'admin');
    assert(admin.status === 200 && admin.token, 'admin login');
    const auth = { Authorization: `Bearer ${admin.token}` };

    console.log('\n[1] Create two dispensers with distinct opaque login tokens');
    const aRes = await httpJson('POST', '/api/dispensers', {
      dispenserId: 'DISP-IDA',
      name: 'Kiosk A',
      departments: [info.dept.id],
      enabled: true,
      username: 'disp_ida',
      password: DISP_A_PASS,
      idSource: 'manual'
    }, auth);
    assert(aRes.status === 201, `create dispenser A: ${JSON.stringify(aRes.body)}`);
    const dispA = aRes.body.dispenser;
    assert(dispA.deviceLoginToken && dispA.deviceLoginToken.length >= 16, 'dispenser A has opaque token');
    assert(dispA.loginUrl && dispA.loginUrl.includes('/login/dispenser?t='), 'dispenser A loginUrl present');
    assert(dispA.kioskUrl && dispA.kioskUrl.includes('/#/dispenser/DISP-IDA'), 'legacy kiosk path preserved');

    const bRes = await httpJson('POST', '/api/dispensers', {
      dispenserId: 'DISP-IDB',
      name: 'Kiosk B',
      departments: [info.dept.id],
      enabled: true,
      username: 'disp_idb',
      password: DISP_B_PASS,
      idSource: 'manual'
    }, auth);
    assert(bRes.status === 201, 'create dispenser B');
    const dispB = bRes.body.dispenser;
    assert(dispB.deviceLoginToken !== dispA.deviceLoginToken, 'distinct dispenser tokens');
    pass('Dispenser opaque login links created and distinct');

    console.log('\n[2] Bound login + wrong-link rejection');
    const okA = await login('disp_ida', DISP_A_PASS, 'dispenser', { loginToken: dispA.deviceLoginToken });
    assert(okA.status === 200 && okA.token, `bound login A: ${okA.status} ${okA.code}`);
    const wrongLink = await login('disp_ida', DISP_A_PASS, 'dispenser', { loginToken: dispB.deviceLoginToken });
    assert(wrongLink.status === 403 && wrongLink.code === 'DISPENSER_ASSIGNMENT_MISMATCH',
      `A credentials rejected on B link: ${wrongLink.status} ${wrongLink.code}`);
    const wrongPass = await login('disp_idb', DISP_A_PASS, 'dispenser', { loginToken: dispB.deviceLoginToken });
    assert(wrongPass.status === 401, 'wrong password rejected');
    const adminOnDisp = await login('admin', 'admin123', 'dispenser', { loginToken: dispA.deviceLoginToken });
    assert(adminOnDisp.status === 403, 'admin blocked from dispenser bound login');
    pass('Wrong-link and cross-account dispenser logins rejected before session');

    console.log('\n[3] Ticket issuance device binding');
    const issueWrong = await httpJson('POST', '/api/tickets/generate', {
      departmentId: info.dept.id,
      dispenserId: dispB.dispenserId || dispB.id,
      priority: 'normal'
    }, { Authorization: `Bearer ${okA.token}` });
    assert(issueWrong.status === 403 && issueWrong.body?.code === 'DISPENSER_IDENTITY_MISMATCH',
      `A session cannot issue as B: ${issueWrong.status} ${issueWrong.body?.code}`);
    const issueOk = await httpJson('POST', '/api/tickets/generate', {
      departmentId: info.dept.id,
      dispenserId: dispA.dispenserId || dispA.id,
      priority: 'normal'
    }, { Authorization: `Bearer ${okA.token}` });
    assert(issueOk.status === 200 || issueOk.status === 201, `A issues on A: ${issueOk.status} ${JSON.stringify(issueOk.body)}`);
    assert(issueOk.body?.printToken, 'printToken issued with ticket');
    pass('Ticket issuance enforces dispenser device binding');

    console.log('\n[4] Credential permanence across edits / link reset / regenerate');
    const { rows: beforeHash } = await info.pool.query(
      `SELECT password FROM users WHERE username = 'disp_ida' AND is_deleted = FALSE`
    );
    const hashBefore = beforeHash[0].password;

    await httpJson('PUT', `/api/dispensers/${dispA.id}`, {
      name: 'Kiosk A Renamed',
      username: 'disp_ida',
      password: DISP_A_PASS,
      location: 'Lobby'
    }, auth);
    const { rows: afterEdit } = await info.pool.query(
      `SELECT password FROM users WHERE username = 'disp_ida' AND is_deleted = FALSE`
    );
    assert(afterEdit[0].password === hashBefore, 'detail save did not rewrite password hash');
    assert((await login('disp_ida', DISP_A_PASS, 'dispenser', { loginToken: dispA.deviceLoginToken })).status === 200,
      'password still works after detail edit');

    const resetLink = await httpJson('POST', `/api/dispensers/${dispA.id}/reset-device-link`, {}, auth);
    assert(resetLink.status === 200 && resetLink.body.deviceLoginToken, 'reset device link');
    assert(resetLink.body.deviceLoginToken !== dispA.deviceLoginToken, 'token rotated');
    const { rows: afterLink } = await info.pool.query(
      `SELECT password FROM users WHERE username = 'disp_ida' AND is_deleted = FALSE`
    );
    assert(afterLink[0].password === hashBefore, 'link reset did not change password');
    assert((await login('disp_ida', DISP_A_PASS, 'dispenser', { loginToken: dispA.deviceLoginToken })).status === 404,
      'old login link unavailable');
    assert((await login('disp_ida', DISP_A_PASS, 'dispenser', { loginToken: resetLink.body.deviceLoginToken })).status === 200,
      'same password works on new link');

    const pwChange = await httpJson('PUT', `/api/dispensers/${dispA.id}`, {
      name: 'Kiosk A Renamed',
      username: 'disp_ida',
      password: DISP_A_NEXT,
      passwordChanged: true
    }, auth);
    assert(pwChange.status === 200, 'explicit password change');
    assert((await login('disp_ida', DISP_A_PASS, 'dispenser', { loginToken: resetLink.body.deviceLoginToken })).status === 401,
      'old password rejected after intentional change');
    assert((await login('disp_ida', DISP_A_NEXT, 'dispenser', { loginToken: resetLink.body.deviceLoginToken })).status === 200,
      'new password accepted');
    assert(resetLink.body.deviceLoginToken === (await httpJson('GET', `/api/dispensers/${dispA.id}`, null, auth)).body.dispenser.deviceLoginToken,
      'password change did not rotate device login link');
    pass('Credentials permanent until intentional change; link reset is independent');

    console.log('\n[5] Waiting display stable view links + isolation');
    const d1 = await httpJson('POST', '/api/displays', {
      displayId: 'WAIT-IDA',
      name: 'Waiting A',
      type: 'waiting',
      departments: [info.dept.id],
      enabled: true,
      settings: { colorTheme: 'navy', showAds: true, soundNotifications: true }
    }, auth);
    assert(d1.status === 201, `create display A: ${JSON.stringify(d1.body)}`);
    const waitA = d1.body.display;
    assert(waitA.viewToken && waitA.viewToken.length >= 16, 'display A view token');
    assert(waitA.deviceLink && waitA.deviceLink.includes(waitA.viewToken), 'deviceLink uses view token');

    const d2 = await httpJson('POST', '/api/displays', {
      displayId: 'WAIT-IDB',
      name: 'Waiting B',
      type: 'waiting',
      enabled: true
    }, auth);
    assert(d2.status === 201, 'create display B');
    const waitB = d2.body.display;
    assert(waitB.viewToken !== waitA.viewToken, 'distinct view tokens');

    const byToken = await httpJson('GET', `/api/displays/${encodeURIComponent(waitA.viewToken)}`);
    assert(byToken.status === 200 && byToken.body.display?.displayId === 'WAIT-IDA', 'resolve by view token');
    const byLegacy = await httpJson('GET', '/api/displays/WAIT-IDA');
    assert(byLegacy.status === 200 && byLegacy.body.display?.displayId === 'WAIT-IDA', 'legacy displayId link preserved');

    const resolveOk = await httpJson('GET', `/api/displays/view-link/${encodeURIComponent(waitA.viewToken)}`);
    assert(resolveOk.status === 200 && resolveOk.body.success, 'public view-link resolve');

    await httpJson('PATCH', `/api/displays/${waitA.id}/toggle`, { enabled: false }, auth);
    const disabledData = await httpJson('GET', `/api/displays/${encodeURIComponent(waitA.viewToken)}/data`);
    assert(disabledData.body?.display?.enabled === false || disabledData.body?.error === 'DISPLAY_DISABLED',
      'disabled display does not serve another device live data');

    await httpJson('DELETE', `/api/displays/${waitA.id}`, null, auth);
    const deleted = await httpJson('GET', `/api/displays/${encodeURIComponent(waitA.viewToken)}`);
    assert(deleted.status === 404, `deleted view token unavailable: ${deleted.status}`);
    const deletedResolve = await httpJson('GET', `/api/displays/view-link/${encodeURIComponent(waitA.viewToken)}`);
    assert(deletedResolve.status === 404, 'deleted view-link resolve unavailable');
    const otherStill = await httpJson('GET', `/api/displays/${encodeURIComponent(waitB.viewToken)}`);
    assert(otherStill.status === 200 && otherStill.body.display?.displayId === 'WAIT-IDB',
      'deleted display does not fall back to another display');
    pass('Waiting display view links isolate disabled/deleted devices');

    console.log('\n[6] Migration re-run does not wipe tokens or passwords');
    const mig = await new Migrator(info.pool).migrate();
    assert(Array.isArray(mig.applied) && mig.applied.length === 0, 'no migrations re-applied');
    const { rows: tokenRows } = await info.pool.query(
      `SELECT device_login_token FROM dispensers WHERE dispenser_id = 'DISP-IDA' AND is_deleted = FALSE`
    );
    assert(tokenRows[0].device_login_token === resetLink.body.deviceLoginToken, 'device login token survived migration re-run');
    assert((await login('disp_ida', DISP_A_NEXT, 'dispenser', { loginToken: resetLink.body.deviceLoginToken })).status === 200,
      'password survived migration re-run');
    pass('Upgrade re-run preserves credentials and device links');

    report.success = true;
  } catch (err) {
    report.success = false;
    report.failed.push(err.message);
    console.error('\n❌', err.message);
    if (backend) console.error((backend.log?.() || '').slice(-2500));
  } finally {
    try { await stopBackend(backend); } catch (_) {}
    try { if (info?.pool) await info.pool.end(); } catch (_) {}
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(`\nReport: ${path.join(ARTIFACT, 'report.json')}`);
    console.log(`Passed: ${report.passed.length}; Failed: ${report.failed.length}`);
  }

  if (!report.success) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
