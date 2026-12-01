/**
 * Isolated verification: counter and dispenser passwords stay as configured.
 * Detail edits, restart, migration re-run, and login-link reset must not
 * overwrite hashes. Explicit password changes must reject the previous secret.
 * Uses hospital_qms_credential_persistence_test — never hospital_qms.
 * Does not rebuild the installer.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_credential_persistence_test';
const TEST_PORT = 5028;
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'credential_persistence_verify');

const COUNTER_PASS = 'Counter#Persist1';
const COUNTER_PASS_NEXT = 'Counter#Changed2';
const DISPENSER_PASS = 'Disp#Persist1';
const DISPENSER_PASS_NEXT = 'Disp#Changed2';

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
  await new Migrator(pool).migrate();

  const adminHash = await bcrypt.hash('admin123', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, role = 'admin', is_active = TRUE
  `, [adminHash]);
  await pool.query(`UPDATE system_settings SET hospital_name = 'Credential Persistence Clinic', is_setup_complete = TRUE`);
  await pool.query('DELETE FROM tickets');
  await pool.query(`DELETE FROM users WHERE role IN ('counter', 'dispenser')`);
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM dispensers');
  await pool.query('DELETE FROM departments');

  const dept = (await pool.query(
    `INSERT INTO departments (name, code, prefix, active) VALUES ('OPD Cred','OPDC','C',TRUE) RETURNING id`
  )).rows[0];

  return { pool, dept };
}

function startBackend() {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_DATABASE: TEST_DB,
      QMS_DISABLE_CLOUD_SYNC: '1',
      NODE_ENV: 'test'
    },
    cwd: path.join(__dirname, '..', 'backend'),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d.toString(); });
  proc.stderr.on('data', (d) => { log += d.toString(); });
  return { proc, log: () => log };
}

async function waitReady(backend) {
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const r = await httpJson('GET', '/api/health');
      if (r.status === 200) return;
    } catch (_) {}
  }
  console.error((backend.log?.() || '').slice(-2000));
  throw new Error('backend not ready');
}

async function stopBackend(backend) {
  if (!backend?.proc || backend.proc.killed) return;
  backend.proc.kill();
  await sleep(800);
}

async function login(username, password, component, extra = {}) {
  const r = await httpJson('POST', '/api/auth/login', { username, password, component, ...extra });
  return {
    status: r.status,
    token: r.body?.token || r.body?.accessToken || null,
    code: r.body?.code || null,
    body: r.body
  };
}

async function passwordMap(pool) {
  const { rows } = await pool.query(
    `SELECT username, password, role FROM users WHERE role IN ('counter', 'dispenser') AND is_deleted = FALSE ORDER BY username`
  );
  const map = {};
  for (const row of rows) {
    map[row.username] = { password: row.password, role: row.role };
  }
  return map;
}

function assertHashesUnchanged(before, after, usernames, label) {
  for (const name of usernames) {
    assert(before[name] && after[name], `${label}: account ${name} missing`);
    assert(before[name].password === after[name].password, `${label}: ${name} password hash changed`);
    assert(String(before[name].password).startsWith('$2'), `${label}: ${name} hash is not bcrypt`);
    assert(before[name].password !== COUNTER_PASS && before[name].password !== DISPENSER_PASS, `${label}: plaintext stored as login secret`);
  }
}

async function main() {
  if (!fs.existsSync(ARTIFACT)) fs.mkdirSync(ARTIFACT, { recursive: true });
  const report = { passed: [], failed: [], startedAt: new Date().toISOString() };
  const pass = (m) => { report.passed.push(m); console.log('  ✅', m); };
  let info = null;
  let backend = null;

  try {
    console.log('\n[1] Isolated database');
    info = await prepareDb();
    backend = startBackend();
    await waitReady(backend);
    pass(`Backend on ${TEST_PORT} using ${TEST_DB}`);

    const admin = await login('admin', 'admin123', 'admin');
    assert(admin.status === 200 && admin.token, 'admin login');
    const auth = { Authorization: `Bearer ${admin.token}` };

    const counterRes = await httpJson('POST', '/api/counters', {
      name: 'Desk Persist',
      counterNumber: 4,
      department: info.dept.id,
      username: 'persist_cnt',
      password: COUNTER_PASS
    }, auth);
    assert(counterRes.status === 201, `create counter: ${JSON.stringify(counterRes.body)}`);
    const counter = counterRes.body.counter;
    const counterId = counter.id || counter._id;
    const linkToken = counter.operatorLoginToken;

    const counterBRes = await httpJson('POST', '/api/counters', {
      name: 'Desk Other',
      counterNumber: 5,
      department: info.dept.id,
      username: 'persist_cnt_b',
      password: 'OtherCounter#9'
    }, auth);
    assert(counterBRes.status === 201, 'create second counter');
    const counterB = counterBRes.body.counter;

    const dispRes = await httpJson('POST', '/api/dispensers', {
      dispenserId: 'DISP-CRED',
      name: 'Kiosk Persist',
      location: 'Lobby',
      departments: [info.dept.id],
      enabled: true,
      username: 'persist_disp',
      password: DISPENSER_PASS,
      idSource: 'manual'
    }, auth);
    assert(dispRes.status === 201, `create dispenser: ${JSON.stringify(dispRes.body)}`);
    const dispenser = dispRes.body.dispenser;
    const dispenserId = dispenser.id || dispenser._id;

    let hashes = await passwordMap(info.pool);
    assert(await bcrypt.compare(COUNTER_PASS, hashes.persist_cnt.password), 'counter hash matches configured password');
    assert(await bcrypt.compare(DISPENSER_PASS, hashes.persist_disp.password), 'dispenser hash matches configured password');
    const baseline = JSON.parse(JSON.stringify(hashes));
    pass('Explicit passwords stored as bcrypt hashes');

    const cntLogin = await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: linkToken });
    assert(cntLogin.status === 200 && cntLogin.token, `counter bound login: ${cntLogin.status} ${cntLogin.code}`);
    const dispLogin = await login('persist_disp', DISPENSER_PASS, 'dispenser');
    assert(dispLogin.status === 200 && dispLogin.token, 'dispenser login');
    const crossRole = await login('persist_disp', DISPENSER_PASS, 'counter');
    assert(crossRole.status === 403, `dispenser account rejected on counter login: ${crossRole.status}`);
    const crossDesk = await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: counterB.operatorLoginToken });
    assert(crossDesk.status === 403, `counter A rejected on counter B link: ${crossDesk.status} ${crossDesk.code}`);
    pass('Login binding and cross-account restrictions hold');

    console.log('\n[2] Detail edits must not overwrite passwords');
    const echo = await httpJson('PUT', `/api/dispensers/${dispenserId}`, {
      name: 'Kiosk Persist Renamed',
      location: 'Side lobby',
      username: 'persist_disp',
      password: DISPENSER_PASS,
      enabled: true
    }, auth);
    assert(echo.status === 200, `dispenser detail save: ${echo.status} ${JSON.stringify(echo.body)}`);
    hashes = await passwordMap(info.pool);
    assertHashesUnchanged(baseline, hashes, ['persist_cnt', 'persist_disp'], 'echoed dispenser password');
    assert((await login('persist_disp', DISPENSER_PASS, 'dispenser')).status === 200, 'original dispenser password still works after echoed save');
    pass('Editing dispenser details while echoing the stored password does not rewrite the hash');

    const renamed = await httpJson('PUT', `/api/dispensers/${dispenserId}`, {
      name: 'Kiosk Persist Renamed',
      username: 'persist_disp_renamed',
      location: 'Side lobby'
    }, auth);
    assert(renamed.status === 200, `username edit: ${renamed.status}`);
    hashes = await passwordMap(info.pool);
    assert(!hashes.persist_disp, 'old dispenser username was updated in place');
    assert(hashes.persist_disp_renamed, 'renamed dispenser account exists');
    assert(hashes.persist_disp_renamed.password === baseline.persist_disp.password, 'username edit kept the same password hash');
    const accountCount = Object.keys(hashes).filter((n) => n.startsWith('persist_disp')).length;
    assert(accountCount === 1, `username edit did not create a second dispenser account (${accountCount})`);
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser')).status === 200, 'renamed dispenser keeps original password');
    assert((await login('persist_disp', DISPENSER_PASS, 'dispenser')).status === 401, 'old dispenser username no longer logs in');
    pass('Renaming a dispenser keeps the configured password and does not mint a new account');

    const toggled = await httpJson('PATCH', `/api/dispensers/${dispenserId}/toggle`, { enabled: false }, auth);
    assert(toggled.status === 200, 'disable dispenser');
    await httpJson('PATCH', `/api/dispensers/${dispenserId}/toggle`, { enabled: true }, auth);
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_disp_renamed.password === baseline.persist_disp.password, 'enable/disable left dispenser hash unchanged');
    pass('Enable/disable does not regenerate the dispenser password');

    const counterEdit = await httpJson('PUT', `/api/counters/${counterId}`, {
      name: 'Desk Persist Renamed',
      counterNumber: 4,
      department: info.dept.id,
      username: 'persist_cnt',
      enabled: true,
      password: COUNTER_PASS
    }, auth);
    assert(counterEdit.status === 200, `counter detail save: ${counterEdit.status} ${JSON.stringify(counterEdit.body)}`);
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_cnt.password === baseline.persist_cnt.password, 'counter detail save left hash unchanged');
    assert((await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: linkToken })).status === 200, 'counter password still works after edit');
    pass('Editing counter details, even with a password field echoed, does not rewrite the hash');

    console.log('\n[3] Login-link reset, migration re-run, and restart');
    const reset = await httpJson('POST', `/api/counters/${counterId}/reset-operator-link`, {}, auth);
    assert(reset.status === 200 && reset.body.operatorLoginToken, 'link reset response');
    assert(reset.body.operatorLoginToken !== linkToken, 'link token rotated');
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_cnt.password === baseline.persist_cnt.password, 'link reset left counter hash unchanged');
    assert(hashes.persist_disp_renamed.password === baseline.persist_disp.password, 'link reset left dispenser hash unchanged');
    const oldLink = await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: linkToken });
    assert(oldLink.status === 404, `old link rejected: ${oldLink.status}`);
    const newLink = await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken });
    assert(newLink.status === 200, 'same password works on the new login link');
    pass('Resetting the operator login link rotates the link only');

    const mig = await new Migrator(info.pool).migrate();
    assert(Array.isArray(mig.applied) && mig.applied.length === 0, `upgrade re-run applied ${mig.applied?.length} migrations`);
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_cnt.password === baseline.persist_cnt.password, 'migration re-run left counter hash unchanged');
    assert(hashes.persist_disp_renamed.password === baseline.persist_disp.password, 'migration re-run left dispenser hash unchanged');
    pass('Re-running migrations does not overwrite credentials');

    await stopBackend(backend);
    backend = startBackend();
    await waitReady(backend);
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_cnt.password === baseline.persist_cnt.password, 'restart left counter hash unchanged');
    assert(hashes.persist_disp_renamed.password === baseline.persist_disp.password, 'restart left dispenser hash unchanged');
    const admin2 = await login('admin', 'admin123', 'admin');
    assert(admin2.status === 200 && admin2.token, 'admin login after restart');
    const auth2 = { Authorization: `Bearer ${admin2.token}` };
    assert((await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 200, 'counter password works after restart');
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser')).status === 200, 'dispenser password works after restart');
    pass('Restart leaves configured passwords working');

    console.log('\n[3b] Expired session, logout, next-day / multi-day — hash must not change');
    const preExpiryHashes = await passwordMap(info.pool);
    const cntSession = await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken });
    assert(cntSession.status === 200 && cntSession.token, 'counter session for expiry simulation');
    const dispSession = await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser');
    assert(dispSession.status === 200 && dispSession.token, 'dispenser session for expiry simulation');

    // Simulate idle / next-day expiry on the server-side session clock without touching password hashes
    await info.pool.query(
      `UPDATE users SET session_expiry = NOW() - INTERVAL '2 days' WHERE username IN ('persist_cnt', 'persist_disp_renamed')`
    );
    const idleCnt = await httpJson('GET', '/api/auth/validate', null, { Authorization: `Bearer ${cntSession.token}` });
    assert(idleCnt.status === 401, `expired counter session rejected by middleware: ${idleCnt.status}`);
    const idleDisp = await httpJson('GET', '/api/auth/validate', null, { Authorization: `Bearer ${dispSession.token}` });
    assert(idleDisp.status === 401, `expired dispenser session rejected by middleware: ${idleDisp.status}`);
    hashes = await passwordMap(info.pool);
    assertHashesUnchanged(preExpiryHashes, hashes, ['persist_cnt', 'persist_disp_renamed'], 'after forcing session_expiry into the past');
    assert((await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 200, 'same counter password logs in after expired session');
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser')).status === 200, 'same dispenser password logs in after expired session');
    pass('Expired sessions reject the old token but allow login again with the same password; hashes unchanged');

    // Several-day rollover simulation: advance session clocks and re-login
    await info.pool.query(
      `UPDATE users SET session_expiry = NOW() - INTERVAL '5 days', last_login = NOW() - INTERVAL '5 days' WHERE username IN ('persist_cnt', 'persist_disp_renamed')`
    );
    hashes = await passwordMap(info.pool);
    assertHashesUnchanged(preExpiryHashes, hashes, ['persist_cnt', 'persist_disp_renamed'], 'after several-day clock simulation');
    assert((await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 200, 'counter password works after several-day gap');
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser')).status === 200, 'dispenser password works after several-day gap');
    pass('Several-day gap does not overwrite credentials or block password login');

    const beforeLogout = await passwordMap(info.pool);
    const cntLogoutLogin = await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken });
    const dispLogoutLogin = await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser');
    await httpJson('POST', '/api/auth/logout', { refreshToken: cntLogoutLogin.body?.refreshToken }, {
      Authorization: `Bearer ${cntLogoutLogin.token}`
    });
    await httpJson('POST', '/api/auth/logout', { refreshToken: dispLogoutLogin.body?.refreshToken }, {
      Authorization: `Bearer ${dispLogoutLogin.token}`
    });
    hashes = await passwordMap(info.pool);
    assertHashesUnchanged(beforeLogout, hashes, ['persist_cnt', 'persist_disp_renamed'], 'after logout');
    assert((await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 200, 'counter password works after logout');
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser')).status === 200, 'dispenser password works after logout');
    pass('Logout revokes the session family only; passwords remain valid');

    // Cross-device isolation must still hold after expiry/logout cycles
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 403, 'dispenser credentials still rejected on counter login');
    assert((await login('persist_cnt', COUNTER_PASS, 'dispenser')).status === 403, 'counter credentials still rejected on dispenser login');
    assert((await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: counterB.operatorLoginToken })).status === 403, 'counter A still rejected on counter B link');
    pass('Counter/dispenser isolation remains enforced after expiry and logout');

    console.log('\n[4] Explicit password changes reject the previous secret');
    const counterChange = await httpJson('POST', `/api/counters/${counterId}/credentials`, {
      password: COUNTER_PASS_NEXT
    }, auth2);
    assert(counterChange.status === 200, `counter password change: ${counterChange.status} ${JSON.stringify(counterChange.body)}`);
    assert(counterChange.body.password === COUNTER_PASS_NEXT || counterChange.body.temporaryPassword === COUNTER_PASS_NEXT, 'requested counter password applied');
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_cnt.password !== baseline.persist_cnt.password, 'counter hash changed only after explicit reset');
    assert(await bcrypt.compare(COUNTER_PASS_NEXT, hashes.persist_cnt.password), 'new counter hash matches the requested password');
    assert((await login('persist_cnt', COUNTER_PASS, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 401, 'old counter password rejected');
    assert((await login('persist_cnt', COUNTER_PASS_NEXT, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 200, 'new counter password accepted');
    assert(hashes.persist_disp_renamed.password === baseline.persist_disp.password, 'counter password change did not touch the dispenser');
    pass('Explicit counter password change replaces the hash and rejects the old password');

    const dispChange = await httpJson('PUT', `/api/dispensers/${dispenserId}`, {
      name: 'Kiosk Persist Renamed',
      username: 'persist_disp_renamed',
      password: DISPENSER_PASS_NEXT,
      passwordChanged: true
    }, auth2);
    assert(dispChange.status === 200, `explicit dispenser password: ${dispChange.status}`);
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_disp_renamed.password !== baseline.persist_disp.password, 'dispenser hash changed after explicit password');
    assert(await bcrypt.compare(DISPENSER_PASS_NEXT, hashes.persist_disp_renamed.password), 'new dispenser hash matches');
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser')).status === 401, 'old dispenser password rejected');
    assert((await login('persist_disp_renamed', DISPENSER_PASS_NEXT, 'dispenser')).status === 200, 'new dispenser password accepted');
    const afterExplicit = hashes.persist_disp_renamed.password;

    const staleEcho = await httpJson('PUT', `/api/dispensers/${dispenserId}`, {
      name: 'Kiosk Persist Final',
      username: 'persist_disp_renamed',
      password: DISPENSER_PASS
    }, auth2);
    assert(staleEcho.status === 200, 'stale password echo save');
    hashes = await passwordMap(info.pool);
    assert(hashes.persist_disp_renamed.password === afterExplicit, 'stale echoed password did not restore the old secret');
    assert((await login('persist_disp_renamed', DISPENSER_PASS_NEXT, 'dispenser')).status === 200, 'current dispenser password still works');
    assert((await login('persist_disp_renamed', DISPENSER_PASS, 'dispenser')).status === 401, 'previous dispenser password stays rejected');
    pass('A later detail save cannot put the previous dispenser password back');

    const rotated = await httpJson('POST', `/api/dispensers/${dispenserId}/regenerate-credentials`, {}, auth2);
    assert(rotated.status === 200 && rotated.body.password, 'regenerate credentials');
    assert(rotated.body.password !== DISPENSER_PASS_NEXT, 'regenerated password is a new secret');
    hashes = await passwordMap(info.pool);
    assert(await bcrypt.compare(rotated.body.password, hashes.persist_disp_renamed.password), 'regenerated secret matches hash');
    assert((await login('persist_disp_renamed', DISPENSER_PASS_NEXT, 'dispenser')).status === 401, 'password from before regenerate is rejected');
    assert((await login('persist_disp_renamed', rotated.body.password, 'dispenser')).status === 200, 'regenerated password works');
    assert(hashes.persist_cnt.password !== baseline.persist_cnt.password, 'counter hash remains the explicit new value');
    assert((await login('persist_cnt', COUNTER_PASS_NEXT, 'counter', { loginToken: reset.body.operatorLoginToken })).status === 200, 'counter password unaffected by dispenser regenerate');
    pass('Explicit credential regeneration replaces only the targeted dispenser password');

    report.success = true;
    report.hashChangedWithoutExplicitReset = false;
    report.rootCause = 'Dispenser detail saves forwarded any echoed password into syncDispenserUser, which re-hashed users.password (and could mint a second account via username-only lookup / dispenser123 fallback). Login authenticates only against users.password — when that hash was overwritten, the configured secret failed until an admin reset. Counter detail PUT already avoided the user hash. Expired sessionExpiry, logout, link rotation, restart, and migrations do not rewrite hashes; they only invalidate tokens. Hardening: passwordChanged/allowPasswordChange gates, dispenser_id account binding, nested device plaintext stripped from login lookup, dispenser bound-login path preserved across logout/expiry, and authorized auth password resets keep dispensers.password aligned.';
  } catch (err) {
    report.success = false;
    report.failed.push(err.message);
    console.error('\n❌', err.message);
    if (backend) console.error((backend.log?.() || '').slice(-2000));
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
