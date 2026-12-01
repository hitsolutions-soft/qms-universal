/**
 * Isolated session continuity checks.
 * Database hospital_qms_session_continuity_test, port 5034.
 * Never touches hospital_qms or production credentials.
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_session_continuity_test';
const TEST_PORT = 5034;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = 'qms-session-continuity-isolated-secret';
const ADMIN_PASSWORD = 'Admin#Session1';
const OPERATOR_PASSWORD = 'Op#Session1';
const DISPENSER_PASSWORD = 'Disp#Session1';
const RESET_PASSWORD = 'Op#Session2';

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

function attemptProof() {
  return require('crypto').randomBytes(32).toString('hex');
}

function refresh(refreshToken, refreshProof) {
  const body = { refreshToken };
  if (refreshProof) body.refreshProof = refreshProof;
  return httpJson('POST', '/api/auth/refresh-token', body);
}

function pgConfig(database) {
  const creds = getPgCredentials();
  return {
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database
  };
}

async function prepareDb() {
  const admin = new Pool(pgConfig('postgres'));
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  const pool = new Pool(pgConfig(TEST_DB));
  const guard = await pool.query('SELECT current_database() AS n');
  assert(guard.rows[0].n === TEST_DB && guard.rows[0].n !== 'hospital_qms', 'Isolated database guard');
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash(ADMIN_PASSWORD, 10);
  await pool.query(
    `INSERT INTO users (username, password, role, is_active) VALUES ('admin_session', $1, 'admin', TRUE)`,
    [hash]
  );
  await pool.end();
}

function startServer() {
  const creds = getPgCredentials();
  return spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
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
      JWT_EXPIRES_IN: '8s',
      NODE_ENV: 'test',
      QMS_DISABLE_CLOUD_SYNC: '1',
      QMS_SKIP_VOICE: '1'
    },
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'ignore', 'inherit']
  });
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
  throw new Error('server not ready');
}

async function login(username, password, component) {
  const res = await httpJson('POST', '/api/auth/login', { username, password, component });
  if (res.status !== 200) throw new Error('login failed ' + username + ' ' + res.status + ' ' + JSON.stringify(res.body));
  return {
    accessToken: res.body.accessToken || res.body.token,
    refreshToken: res.body.refreshToken,
    user: res.body.user
  };
}

async function main() {
  if (TEST_PORT === 5000 || TEST_DB === 'hospital_qms') throw new Error('Refusing production target');
  console.log('=== Session continuity (isolated) ===');
  await prepareDb();
  let server = startServer();
  await waitReady(server);
  const pool = new Pool(pgConfig(TEST_DB));
  try {
    const admin = await login('admin_session', ADMIN_PASSWORD, 'admin');
    const authAdmin = { Authorization: `Bearer ${admin.accessToken}` };

    const dept = await httpJson('POST', '/api/departments', {
      name: 'Session Lab', code: 'SL', prefix: 'S'
    }, authAdmin);
    assert(dept.status === 201 || dept.status === 200, 'department created');
    const deptId = dept.body.department?.id || dept.body.id || dept.body.data?.id;

    const counterRes = await httpJson('POST', '/api/counters', {
      name: 'Session Desk',
      counterNumber: 21,
      department: deptId,
      username: 'op_session',
      password: OPERATOR_PASSWORD
    }, authAdmin);
    assert(counterRes.status === 201, 'counter and operator created ' + counterRes.status);
    const counterId = counterRes.body.counter.id || counterRes.body.counter._id;
    await pool.query(`UPDATE counters SET status = 'available', enabled = TRUE WHERE id = $1`, [counterId]);

    const dispRes = await httpJson('POST', '/api/dispensers', {
      name: 'Session Kiosk',
      dispenserId: 'SK1',
      username: 'disp_session',
      password: DISPENSER_PASSWORD,
      departments: deptId ? [deptId] : []
    }, authAdmin);
    assert(dispRes.status === 201 || dispRes.status === 200, 'dispenser created ' + dispRes.status);
    const dispenserRowId = dispRes.body.dispenser?.id || dispRes.body.id;

    const operator = await login('op_session', OPERATOR_PASSWORD, 'counter');
    const dispenser = await login('disp_session', DISPENSER_PASSWORD, 'dispenser');
    assert(operator.user.id !== admin.user.id, 'operator identity differs from admin');
    assert(dispenser.user.id !== operator.user.id, 'dispenser identity differs from operator');
    assert(String(operator.user.counterId || operator.user.counter_id || operator.user.counter?.id) === String(counterId), 'operator bound to this counter');
    const dispenserBound = dispenser.user.dispenserId || dispenser.user.dispenser_id || dispenser.user.dispenser?.id;
    assert(dispenserBound && String(dispenserBound) === String(dispenserRowId), 'dispenser bound to this kiosk ' + dispenserBound);

    console.log('  … waiting for 8s access tokens to expire');
    await sleep(9000);

    const expired = await httpJson('GET', '/api/auth/validate', null, { Authorization: `Bearer ${operator.accessToken}` });
    assert(expired.status === 401 && expired.body.code === 'TOKEN_EXPIRED', 'expired access token is rejected');

    const opRefresh = await refresh(operator.refreshToken, attemptProof());
    assert(opRefresh.status === 200, 'operator refresh after expiry ' + (opRefresh.body && opRefresh.body.code || opRefresh.status));
    assert(opRefresh.body.user.id === operator.user.id, 'operator id unchanged after refresh');
    assert(String(opRefresh.body.user.counterId) === String(counterId), 'operator counter unchanged after refresh');
    assert(opRefresh.body.refreshToken !== operator.refreshToken, 'operator refresh token rotated');

    const dispRefresh = await refresh(dispenser.refreshToken, attemptProof());
    assert(dispRefresh.status === 200, 'dispenser refresh after expiry');
    assert(dispRefresh.body.user.id === dispenser.user.id, 'dispenser id unchanged after refresh');
    assert(String(dispRefresh.body.user.dispenserId) === String(dispenserRowId), 'dispenser device unchanged after refresh ' + dispRefresh.body.user.dispenserId);
    assert(dispRefresh.body.refreshToken !== opRefresh.body.refreshToken, 'dispenser token is not the operator token');

    const adminStill = await refresh(admin.refreshToken, attemptProof());
    assert(adminStill.status === 200 && adminStill.body.user.role === 'admin', 'admin session renewed independently');

    const shared = adminStill.body.refreshToken;
    const sharedProof = attemptProof();
    const parallel = await Promise.all([
      refresh(shared, sharedProof),
      refresh(shared, sharedProof),
      refresh(shared, sharedProof),
      refresh(shared, sharedProof),
      refresh(shared, sharedProof),
      refresh(shared, sharedProof)
    ]);
    assert(parallel.every((r) => r.status === 200), 'six concurrent refreshes succeeded');
    const rotatedValues = new Set(parallel.map((r) => r.body.refreshToken));
    assert(rotatedValues.size === 1, 'concurrent refreshes share one replacement token');
    let adminRefresh = parallel[0].body.refreshToken;
    let adminAccess = parallel[0].body.accessToken;

    const beforeRestart = opRefresh.body.refreshToken;
    const restartProof = attemptProof();
    const rotatedOp = await refresh(beforeRestart, restartProof);
    assert(rotatedOp.status === 200, 'operator rotated before restart');
    const oldOpRefresh = beforeRestart;
    const activeOpRefresh = rotatedOp.body.refreshToken;

    server.kill();
    await sleep(800);
    server = startServer();
    await waitReady(server);
    const afterRestart = await refresh(oldOpRefresh, restartProof);
    assert(afterRestart.status === 200, 'rotated token recovers within grace after backend restart');
    assert(afterRestart.body.refreshToken === activeOpRefresh, 'restart recovery returns the active refresh token');
    assert(afterRestart.body.user.id === operator.user.id, 'restart recovery keeps the operator');

    await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [TEST_DB]);
    let transient = null;
    try {
      transient = await refresh(adminRefresh, attemptProof());
    } catch (err) {
      transient = { status: 0, body: { message: err.message } };
    }
    assert(!transient.body || transient.body.code !== 'SESSION_REVOKED', 'database blip does not revoke the session (' + transient.status + ' ' + (transient.body && transient.body.code) + ')');
    let recovered = null;
    const tokenAfterBlip = transient.body && transient.body.refreshToken ? transient.body.refreshToken : adminRefresh;
    for (let attempt = 0; attempt < 8; attempt++) {
      await sleep(1000);
      try {
        recovered = await refresh(tokenAfterBlip, attemptProof());
      } catch (err) {
        recovered = { status: 0, body: { code: err.message } };
      }
      if (recovered.status === 200) break;
    }
    assert(recovered && recovered.status === 200, 'refresh succeeds after the database blip ' + (recovered && recovered.status) + ' ' + (recovered && recovered.body && recovered.body.code));
    adminRefresh = recovered.body.refreshToken;
    adminAccess = recovered.body.accessToken;

    const freshOp = await refresh(activeOpRefresh, attemptProof());
    assert(freshOp.status === 200, 'operator token refreshed before queue action');
    const opAccess = freshOp.body.accessToken;

    const ticket = await httpJson('POST', '/api/tickets/generate', {
      departmentId: deptId,
      dispenserId: 'SK1',
      priority: 'normal'
    });
    assert(ticket.status === 200 || ticket.status === 201, 'one ticket issued ' + ticket.status + ' ' + (ticket.body && (ticket.body.error || ticket.body.code || '')));
    const ticketNumber = ticket.body.ticket?.ticketNumber || ticket.body.data?.ticketNumber || ticket.body.ticketNumber;
    const beforeCall = await pool.query(`SELECT status FROM tickets WHERE ticket_number = $1`, [ticketNumber]);
    const expiredCall = await httpJson('POST', '/api/tickets/call', { counterId }, { Authorization: `Bearer ${operator.accessToken}` });
    assert(expiredCall.status === 401, 'expired call is rejected');
    const afterExpired = await pool.query(`SELECT status FROM tickets WHERE ticket_number = $1`, [ticketNumber]);
    assert(afterExpired.rows[0].status === beforeCall.rows[0].status, 'rejected call did not change the ticket');
    const liveCall = await httpJson('POST', '/api/tickets/call', { counterId }, { Authorization: `Bearer ${opAccess}` });
    assert(liveCall.status === 200, 'one authorized call succeeds ' + JSON.stringify(liveCall.body).slice(0, 180));
    const called = await pool.query(`SELECT count(*)::int AS n FROM tickets WHERE ticket_number = $1 AND status IN ('called','serving')`, [ticketNumber]);
    assert(called.rows[0].n === 1, 'ticket was called once');

    const disable = await httpJson('PATCH', `/api/auth/users/${dispenser.user.id}/status`, { isActive: false }, { Authorization: `Bearer ${adminAccess}` });
    assert(disable.status === 200, 'dispenser account disabled');
    const disabledRefresh = await refresh(dispRefresh.body.refreshToken, attemptProof());
    assert(disabledRefresh.status === 401 && ['USER_DISABLED', 'SESSION_REVOKED', 'TOKEN_REVOKED'].includes(disabledRefresh.body.code), 'disabled dispenser cannot refresh');
    const operatorStill = await httpJson('GET', '/api/auth/validate', null, { Authorization: `Bearer ${opAccess}` });
    assert(operatorStill.status === 200, 'operator session survives dispenser revocation');

    const reset = await httpJson('POST', `/api/auth/users/${operator.user.id}/reset-password`, { password: RESET_PASSWORD }, { Authorization: `Bearer ${adminAccess}` });
    assert(reset.status === 200, 'operator password changed by admin');
    const revoked = await refresh(activeOpRefresh, attemptProof());
    assert(revoked.status === 401 && ['TOKEN_REVOKED', 'SESSION_REVOKED'].includes(revoked.body.code), 'old operator refresh rejected after password change');
    const oldAccess = await httpJson('GET', '/api/auth/validate', null, { Authorization: `Bearer ${opAccess}` });
    assert(oldAccess.status === 401, 'old operator access token rejected after password change');
    const relogin = await login('op_session', RESET_PASSWORD, 'counter');
    assert(relogin.user.id === operator.user.id, 'explicit new password logs in as the same operator');
    const oldPassword = await httpJson('POST', '/api/auth/login', { username: 'op_session', password: OPERATOR_PASSWORD, component: 'counter' });
    assert(oldPassword.status === 401, 'previous operator password is rejected');

    const logout = await httpJson('POST', '/api/auth/logout', { refreshToken: adminRefresh }, { Authorization: `Bearer ${adminAccess}` });
    assert(logout.status === 200, 'explicit admin logout');
    const loggedOut = await refresh(adminRefresh, attemptProof());
    assert(loggedOut.status === 401 && loggedOut.body.code === 'SESSION_REVOKED', 'logged-out admin refresh stays revoked');

    const admin2 = await login('admin_session', ADMIN_PASSWORD, 'admin');
    assert(admin2.accessToken !== adminAccess, 'a new login is a new session');

    if (process.env.SKIP_BROWSER === '1') {
      console.log('Browser checks skipped');
    } else {
      await browserChecks({ admin: admin2, counterId });
    }

    console.log('Session continuity checks passed');
  } finally {
    try { await pool.end(); } catch (_) {}
    try { server.kill(); } catch (_) {}
  }
}

async function browserChecks({ admin }) {
  const puppeteer = require('../backend/node_modules/puppeteer');
  const chrome = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: fs.existsSync(chrome) ? chrome : undefined,
    args: ['--no-sandbox']
  });
  try {
    const page = await browser.newPage();
    const calls = [];
    page.on('request', (req) => {
      calls.push(req.method() + ' ' + req.url());
    });
    await page.evaluateOnNewDocument((session) => {
      sessionStorage.setItem('token', session.accessToken);
      sessionStorage.setItem('accessToken', session.accessToken);
      sessionStorage.setItem('authToken', session.accessToken);
      sessionStorage.setItem('refreshToken', session.refreshToken);
      sessionStorage.setItem('user', JSON.stringify(session.user));
      sessionStorage.setItem('component', 'admin');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('loginTime', String(Date.now()));
    }, admin);
    await page.goto(`${BASE}/?boot=${Date.now()}#/admin`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.setOfflineMode(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await sleep(400);
    const during = await page.evaluate(() => ({
      banner: document.querySelector('.qms-session-reconnect') ? document.querySelector('.qms-session-reconnect').textContent : '',
      user: sessionStorage.getItem('user')
    }));
    assert(during.banner.includes('Reconnecting'), 'offline session shows reconnecting');
    assert(during.user && during.user.includes(admin.user.username), 'offline session keeps the signed-in user');
    await page.setOfflineMode(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await sleep(1200);
    const back = await page.evaluate(() => ({
      user: sessionStorage.getItem('user'),
      refresh: sessionStorage.getItem('refreshToken')
    }));
    assert(back.user && back.refresh, 'session remains after the network returns');

    const before = calls.filter((c) => c.startsWith('POST') && c.includes('/tickets/call')).length;
    await page.evaluate(async (counterId) => {
      await fetch('/api/tickets/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sessionStorage.getItem('accessToken') },
        body: JSON.stringify({ counterId })
      });
    }, '00000000-0000-0000-0000-000000000000');
    await sleep(500);
    const callPosts = calls.filter((c) => c.startsWith('POST') && c.includes('/tickets/call')).length - before;
    assert(callPosts === 1, 'a queue call was not replayed (' + callPosts + ')');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
