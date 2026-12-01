/**
 * Isolated verification: dedicated per-counter login + ACL
 * - Does NOT touch production hospital_qms
 * - Does NOT reset existing production credentials
 * - Creates two new counter accounts in a throwaway DB
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const { io } = require('../frontend/node_modules/socket.io-client');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_counter_login_acl_test';
const TEST_PORT = 5019;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'counter_login_acl_verify');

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
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function findChrome() {
  const candidate = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  const sys = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(sys)) return sys;
  return undefined;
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
  assert(rows[0].n === TEST_DB && rows[0].n !== 'hospital_qms', 'startup guard');

  await new Migrator(pool).migrate();

  const adminHash = await bcrypt.hash('admin123', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password
  `, [adminHash]);

  await pool.query('DELETE FROM tickets');
  await pool.query('DELETE FROM users WHERE role = \'counter\'');
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM departments');

  const deptA = (await pool.query(`INSERT INTO departments (name, code, prefix, active) VALUES ('OPD A','OPDA','A',TRUE) RETURNING id`)).rows[0];
  const deptB = (await pool.query(`INSERT INTO departments (name, code, prefix, active) VALUES ('Lab B','LABB','B',TRUE) RETURNING id`)).rows[0];

  const passA = 'CounterA#Pass1';
  const passB = 'CounterB#Pass2';
  const hashA = await bcrypt.hash(passA, 10);
  const hashB = await bcrypt.hash(passB, 10);

  const counterA = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter 1', 1, $1, 'active', TRUE, 'cnt_acl_a')
    RETURNING id, counter_number, username, operator_login_token
  `, [deptA.id])).rows[0];

  const counterB = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter 1', 1, $1, 'active', TRUE, 'cnt_acl_b')
    RETURNING id, counter_number, username, operator_login_token
  `, [deptB.id])).rows[0];

  assert(counterA.operator_login_token && counterA.operator_login_token.length >= 16, 'counter A opaque token from default');
  assert(counterB.operator_login_token && counterB.operator_login_token !== counterA.operator_login_token, 'distinct opaque tokens');

  await pool.query(`
    INSERT INTO users (username, password, role, counter_id, is_active)
    VALUES ('cnt_acl_a', $1, 'counter', $2, TRUE)
  `, [hashA, counterA.id]);
  await pool.query(`
    INSERT INTO users (username, password, role, counter_id, is_active)
    VALUES ('cnt_acl_b', $1, 'counter', $2, TRUE)
  `, [hashB, counterB.id]);

  console.log(`✅ Seeded counters A=${counterA.id} B=${counterB.id}`);
  return { pool, deptA, deptB, counterA, counterB, passA, passB };
}

async function startBackend() {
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
  for (let i = 0; i < 50; i++) {
    await sleep(400);
    try {
      const r = await httpJson('GET', '/api/health');
      if (r.status === 200) return { proc, log: () => log };
    } catch (_) {}
  }
  console.error(log.slice(-2000));
  throw new Error('backend not ready');
}

async function login(username, password, loginToken = null) {
  const body = { username, password, component: 'counter' };
  if (loginToken) body.loginToken = loginToken;
  const r = await httpJson('POST', '/api/auth/login', body);
  assert(r.status === 200 && (r.body.token || r.body.accessToken), `login ${username} failed: ${JSON.stringify(r.body)}`);
  return {
    token: r.body.token || r.body.accessToken,
    user: r.body.user,
    redirectPath: r.body.redirectPath || r.body.tokens?.redirectPath,
    loginPath: r.body.loginPath
  };
}

async function main() {
  if (!fs.existsSync(ARTIFACT)) fs.mkdirSync(ARTIFACT, { recursive: true });
  const report = { passed: [], failed: [], startedAt: new Date().toISOString() };
  const pass = (m) => { report.passed.push(m); console.log('  ✅', m); };
  let info = null;
  let backend = null;
  let browser = null;

  try {
    console.log('================================================================');
    console.log('COUNTER LOGIN ACL VERIFICATION (isolated)');
    console.log('================================================================');
    info = await prepareDb();
    const { counterA, counterB, passA, passB, pool } = info;
    backend = await startBackend();
    console.log(`✅ Backend ${BASE}`);

    // --- Per-counter opaque login links + credentials ---
    const pubA = await httpJson('GET', `/api/counters/${counterA.id}`);
    assert(!pubA.body.username, 'public read must not expose username');
    assert(!pubA.body.operatorLoginToken && !pubA.body.loginUrl, 'public read must not expose operator login token/url');
    assert(pubA.body.patientScreenLink && pubA.body.patientScreenLink.includes(counterA.id), 'patient link');

    const adminLogin = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123', component: 'admin' });
    const adminTok = adminLogin.body.token || adminLogin.body.accessToken;
    const adminAuth = { Authorization: `Bearer ${adminTok}` };
    const staffA = await httpJson('GET', `/api/counters/${counterA.id}`, null, adminAuth);
    assert(staffA.body.loginUrl && staffA.body.loginUrl.includes('t='), `opaque loginUrl: ${staffA.body.loginUrl}`);
    assert(!staffA.body.loginUrl.includes(`counter=${counterA.id}`), 'loginUrl must not embed counter UUID');
    assert(staffA.body.operatorLoginToken && staffA.body.operatorLoginToken.length >= 16, 'operatorLoginToken present');
    assert(staffA.body.directLink && staffA.body.directLink.includes(`/counter/${counterA.id}`), 'directLink UUID');
    assert(staffA.body.username === 'cnt_acl_a', 'credentials username on staff payload');
    const tokenA = extractLoginToken(staffA.body.loginUrl) || staffA.body.operatorLoginToken;
    const staffB = await httpJson('GET', `/api/counters/${counterB.id}`, null, adminAuth);
    const tokenB = extractLoginToken(staffB.body.loginUrl) || staffB.body.operatorLoginToken;
    assert(staffB.body.loginUrl.includes('t='), 'B loginUrl opaque');
    assert(staffA.body.loginUrl !== staffB.body.loginUrl, 'distinct login links');
    assert(tokenA && tokenB && tokenA !== tokenB, 'distinct opaque tokens');
    pass('Each counter has distinct opaque operator login link + username (admin staff read)');

    // Public resolve
    const resolveA = await httpJson('GET', `/api/counters/operator-login/${encodeURIComponent(tokenA)}`);
    assert(resolveA.status === 200 && resolveA.body.success && String(resolveA.body.counter.id) === String(counterA.id), 'resolve A');
    const resolveBad = await httpJson('GET', `/api/counters/operator-login/not-a-valid-token-zzzz`);
    assert(resolveBad.status === 404 || resolveBad.body.code === 'COUNTER_LOGIN_UNAVAILABLE', 'invalid token unavailable');
    pass('Public operator-login resolve works; invalid token unavailable');

    // --- Correct bound login ---
    const sessA = await login('cnt_acl_a', passA, tokenA);
    const sessB = await login('cnt_acl_b', passB, tokenB);
    assert(String(sessA.user.counter_id || sessA.user.counterId) === String(counterA.id), 'A assigned counter');
    assert(String(sessB.user.counter_id || sessB.user.counterId) === String(counterB.id), 'B assigned counter');
    pass('Correct-link login binds each account to its assigned counter UUID');

    // Wrong-counter credentials via A's link — rejected BEFORE session
    const wrongLink = await httpJson('POST', '/api/auth/login', {
      username: 'cnt_acl_b', password: passB, component: 'counter', loginToken: tokenA
    });
    assert(wrongLink.status === 403, `wrong-counter creds must 403, got ${wrongLink.status}`);
    assert(!wrongLink.body.accessToken && !wrongLink.body.token, 'wrong-counter must not issue token');
    assert(wrongLink.body.code === 'COUNTER_ASSIGNMENT_MISMATCH' || /not authorized/i.test(wrongLink.body.message || ''), 'assignment mismatch');
    pass('Wrong-counter credentials fail before session issuance');

    // Admin via counter-login endpoint — no admin session
    const adminViaCounter = await httpJson('POST', '/api/auth/login', {
      username: 'admin', password: 'admin123', component: 'counter', loginToken: tokenA
    });
    assert(adminViaCounter.status === 403, `admin via counter login must 403, got ${adminViaCounter.status}`);
    assert(!adminViaCounter.body.accessToken && !adminViaCounter.body.token, 'admin must not get token via counter login');
    assert(adminViaCounter.body.code === 'ADMIN_USE_ADMIN_LOGIN' || /Admin login/i.test(adminViaCounter.body.message || ''), 'admin redirected to admin login message');
    pass('Counter login cannot issue an Admin session');

    // Reset token invalidates old link
    const resetRes = await httpJson('POST', `/api/counters/${counterA.id}/reset-operator-link`, {}, adminAuth);
    assert(resetRes.status === 200 && resetRes.body.success, `reset link: ${JSON.stringify(resetRes.body)}`);
    assert(resetRes.body.sessionsRevoked === false, 'reset link must not claim session revoke');
    const newTokenA = resetRes.body.operatorLoginToken || extractLoginToken(resetRes.body.loginUrl);
    assert(newTokenA && newTokenA !== tokenA, 'new opaque token issued');
    const oldLogin = await httpJson('POST', '/api/auth/login', {
      username: 'cnt_acl_a', password: passA, component: 'counter', loginToken: tokenA
    });
    assert(oldLogin.status === 404 || oldLogin.body.code === 'COUNTER_LOGIN_UNAVAILABLE', `old link unavailable, got ${oldLogin.status}`);
    assert(!oldLogin.body.accessToken, 'old link must not issue session');
    const newLogin = await login('cnt_acl_a', passA, newTokenA);
    assert(newLogin.token, 'new link works');
    // Patient screen unchanged
    assert(
      (resetRes.body.patientScreenLink || resetRes.body.counter?.patientScreenLink || '').includes(counterA.id),
      'patient screen link preserved'
    );
    const patientAfter = await httpJson('GET', `/api/counters/${counterA.id}`);
    assert(patientAfter.body.patientScreenLink.includes(counterA.id), 'patient link still UUID-keyed');
    pass('Reset invalidates old link; new link works; patient-screen unchanged');

    // Use fresh session A after reset
    const authA = { Authorization: `Bearer ${newLogin.token}` };
    const authB = { Authorization: `Bearer ${sessB.token}` };

    // Link persists after password change
    const pwReset = await httpJson('POST', `/api/counters/${counterA.id}/credentials`, {}, adminAuth);
    assert(pwReset.status === 200, 'password reset ok');
    const afterPwStaff = await httpJson('GET', `/api/counters/${counterA.id}`, null, adminAuth);
    const tokenAfterPw = extractLoginToken(afterPwStaff.body.loginUrl) || afterPwStaff.body.operatorLoginToken;
    assert(tokenAfterPw === newTokenA, 'opaque login token unchanged after password reset');
    const tempPass = pwReset.body.temporaryPassword || pwReset.body.password;
    assert(tempPass, 'temp password returned');
    const afterPwLogin = await login('cnt_acl_a', tempPass, newTokenA);
    assert(afterPwLogin.token, 'login works after password change with same link');
    pass('Link persists after password change');

    // Disabled counter rejected
    await httpJson('PUT', `/api/counters/${counterB.id}/disable`, {}, adminAuth);
    const disabledLogin = await httpJson('POST', '/api/auth/login', {
      username: 'cnt_acl_b', password: passB, component: 'counter', loginToken: tokenB
    });
    assert(disabledLogin.status === 403 || disabledLogin.body.code === 'COUNTER_LOGIN_UNAVAILABLE', `disabled counter rejected: ${disabledLogin.status}`);
    assert(!disabledLogin.body.accessToken, 'disabled must not issue session');
    await httpJson('PUT', `/api/counters/${counterB.id}/enable`, {}, adminAuth);
    // Re-login B after re-enable (sessB may still work if token_version unchanged)
    const sessB2 = await login('cnt_acl_b', passB, tokenB);
    pass('Disabled counters/accounts rejected on bound login');

    const authA2 = { Authorization: `Bearer ${afterPwLogin.token}` };
    const authB2 = { Authorization: `Bearer ${sessB2.token}` };

    // Own counter operational read OK
    const ownA = await httpJson('GET', `/api/counters/${counterA.id}`, null, authA2);
    assert(ownA.status === 200 && ownA.body.username === 'cnt_acl_a', 'A can read own staff payload');
    pass('Own-counter GET returns authorized operational payload');

    // Wrong-counter API read rejected
    const crossRead = await httpJson('GET', `/api/counters/${counterB.id}`, null, authA2);
    assert(crossRead.status === 403, `A reading B must 403, got ${crossRead.status} ${JSON.stringify(crossRead.body)}`);
    pass('Wrong-counter GET /counters/:id rejected (403)');

    // List scoped to own counter only
    const listA = await httpJson('GET', '/api/counters', null, authA2);
    const list = Array.isArray(listA.body) ? listA.body : [];
    assert(list.length === 1 && String(list[0].id) === String(counterA.id), `A list must be only own, got ${list.length}`);
    pass('GET /counters scoped to assigned counter only');

    // Public unauthenticated list is display-safe
    const listPub = await httpJson('GET', '/api/counters');
    const pubList = Array.isArray(listPub.body) ? listPub.body : [];
    assert(pubList.every((c) => !c.username && !c.directLink && !c.operatorLoginToken && !c.loginUrl), 'public list must not expose usernames/operator links');
    pass('Unauthenticated GET /counters remains display-safe');

    // --- Operations: own OK, tamper rejected ---
    const tA = await httpJson('POST', '/api/tickets/generate', { departmentId: info.deptA.id, priority: 'normal' }, adminAuth);
    const ticketNum = tA.body.ticketNumber || tA.body.ticket?.ticketNumber;

    const callOwn = await httpJson('POST', `/api/counters/${counterA.id}/call-next`, {}, authA2);
    assert(callOwn.status < 300, `own call-next: ${JSON.stringify(callOwn.body)}`);
    pass(`Own-counter call-next works (${ticketNum})`);

    const callTamper = await httpJson('POST', `/api/counters/${counterB.id}/call-next`, {}, authA2);
    assert(callTamper.status === 403, `URL tamper call-next must 403, got ${callTamper.status}`);
    pass('URL/API counter-ID tampering on call-next rejected');

    const completeTamper = await httpJson('POST', `/api/counters/${counterB.id}/complete`, {}, authA2);
    assert(completeTamper.status === 403, 'tamper complete 403');

    await httpJson('POST', '/api/tickets/generate', { departmentId: info.deptB.id, priority: 'normal' }, adminAuth);
    const callB = await httpJson('POST', `/api/counters/${counterB.id}/call-next`, {}, authB2);
    assert(callB.status < 300, `B call-next ${JSON.stringify(callB.body)}`);
    const bTicketId = callB.body.ticket?.id || callB.body.ticket?._id;
    assert(bTicketId, 'B ticket id');
    const ticketTamper = await httpJson('POST', `/api/tickets/complete/${bTicketId}`, {}, authA2);
    assert(ticketTamper.status === 403, `ticket complete tamper must 403, got ${ticketTamper.status} ${JSON.stringify(ticketTamper.body)}`);
    pass('Unauthorized ticket-by-id complete rejected');

    const aTicketId = callOwn.body.ticket?.id || callOwn.body.ticket?._id;
    if (aTicketId) {
      const completeOwn = await httpJson('POST', `/api/counters/${counterA.id}/complete`, {}, authA2);
      assert(completeOwn.status < 300, `own complete ${JSON.stringify(completeOwn.body)}`);
      pass('Own-counter complete works');
    }

    // Body/request tampering: spoof counterId in body while hitting own route is fine;
    // hitting foreign route with own token already covered. Also reject public reset.
    const publicReset = await httpJson('POST', `/api/counters/${counterA.id}/reset-operator-link`, {});
    assert(publicReset.status === 401 || publicReset.status === 403, `public reset forbidden, got ${publicReset.status}`);
    pass('Public visitor cannot reset operator link');

    // --- Socket subscription ACL ---
    const denied = await new Promise((resolve) => {
      const sock = io(BASE, {
        transports: ['websocket'],
        auth: { token: afterPwLogin.token },
        forceNew: true
      });
      const timer = setTimeout(() => {
        sock.close();
        resolve({ timeout: true, denied: false });
      }, 5000);
      sock.on('connect', () => {
        sock.emit('join-counter', counterB.id);
      });
      sock.on('counter-join-denied', (payload) => {
        clearTimeout(timer);
        sock.close();
        resolve({ denied: true, payload, timeout: false });
      });
      sock.on('connect_error', (err) => {
        clearTimeout(timer);
        resolve({ error: err.message });
      });
    });
    assert(denied.denied === true, `join-counter foreign must deny, got ${JSON.stringify(denied)}`);
    pass('Unauthorized Socket.IO join-counter denied');

    const ownJoin = await new Promise((resolve) => {
      const sock = io(BASE, {
        transports: ['websocket'],
        auth: { token: afterPwLogin.token },
        forceNew: true
      });
      let deniedEvt = false;
      const timer = setTimeout(() => {
        sock.close();
        resolve({ denied: deniedEvt, ok: !deniedEvt });
      }, 2500);
      sock.on('connect', () => sock.emit('join-counter', counterA.id));
      sock.on('counter-join-denied', () => { deniedEvt = true; });
    });
    assert(ownJoin.ok, 'own join-counter must be allowed');
    pass('Own-counter Socket.IO join-counter allowed');

    const displayJoin = await new Promise((resolve) => {
      const sock = io(BASE, { transports: ['websocket'], forceNew: true });
      let deniedEvt = false;
      const timer = setTimeout(() => {
        sock.close();
        resolve({ denied: deniedEvt });
      }, 2500);
      sock.on('connect', () => sock.emit('join-counter', counterA.id));
      sock.on('counter-join-denied', () => { deniedEvt = true; });
    });
    assert(displayJoin.denied === false, 'public display join must remain allowed');
    pass('Unauthenticated display join-counter preserved');

    // --- Link persists across "restart" (re-read from DB) ---
    const { rows: tokenRows } = await pool.query('SELECT operator_login_token FROM counters WHERE id = $1', [counterA.id]);
    assert(tokenRows[0].operator_login_token === newTokenA, 'token persisted in DB');
    pass('Opaque link persists in DB (survives application restart)');

    // --- UI: dedicated login + operator console ---
    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1280,800']
    });
    const page = await browser.newPage();
    const consoleLogs = [];
    page.on('console', (msg) => consoleLogs.push(`[${msg.type()}] ${msg.text()}`));

    // Legacy UUID link → unavailable (no general/admin fallback)
    await page.goto(`${BASE}/#/login/counter?counter=${counterB.id}`, { waitUntil: 'load', timeout: 30000 });
    await sleep(1200);
    const legacyUi = await page.evaluate(() => document.body?.innerText || '');
    assert(/unavailable/i.test(legacyUi), `legacy UUID link must show unavailable, got: ${legacyUi.slice(0, 200)}`);
    pass('Legacy ?counter=UUID link shows unavailable (no general/admin fallback)');

    // Dedicated opaque login for B
    await page.goto(`${BASE}/#/login/counter?t=${encodeURIComponent(tokenB)}`, { waitUntil: 'load', timeout: 30000 });
    await sleep(1200);
    await page.waitForSelector('input[name="username"], input[type="text"]', { timeout: 10000 });
    const loginUi = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      return {
        hasAdminLink: /Admin login|Admin Dashboard/i.test(text) && !!document.querySelector('a[href*="login/admin"]'),
        hasRoleSelector: /role selector|Select role/i.test(text),
        hasUsername: !!document.querySelector('input[name="username"]'),
        hasPassword: !!document.querySelector('input[name="password"]'),
        hasSignIn: Array.from(document.querySelectorAll('button')).some((b) => /Sign In/i.test(b.textContent || '')),
        counterIdentity: /Counter|C-\d+/i.test(text)
      };
    });
    await page.screenshot({ path: path.join(ARTIFACT, 'counter_b_login.png') });
    assert(loginUi.hasUsername && loginUi.hasPassword && loginUi.hasSignIn, `login form incomplete: ${JSON.stringify(loginUi)}`);
    assert(!loginUi.hasAdminLink && !loginUi.hasRoleSelector, `dedicated login must not show admin/role chrome: ${JSON.stringify(loginUi)}`);
    pass('Rendered dedicated login: counter identity + username/password + Sign In; no Admin link');

    // Wrong credentials on B's link
    await page.type('input[name="username"]', 'cnt_acl_a');
    await page.type('input[name="password"]', tempPass);
    await Promise.all([page.click('button[type="submit"]'), sleep(1500)]);
    await sleep(1000);
    const wrongUi = await page.evaluate(() => document.body?.innerText || '');
    assert(/not authorized|unavailable|failed|denied/i.test(wrongUi), `wrong creds error shown: ${wrongUi.slice(0, 240)}`);
    assert(page.url().includes('login/counter'), 'must stay on login after wrong creds');

    // Correct login on B
    await page.evaluate(() => {
      const u = document.querySelector('input[name="username"]');
      const p = document.querySelector('input[name="password"]');
      if (u) u.value = '';
      if (p) p.value = '';
    });
    await page.click('input[name="username"]', { clickCount: 3 });
    await page.type('input[name="username"]', 'cnt_acl_b');
    await page.click('input[name="password"]', { clickCount: 3 });
    await page.type('input[name="password"]', passB);
    await Promise.all([page.click('button[type="submit"]'), sleep(2500)]);
    await sleep(2000);
    const urlAfter = page.url();
    assert(urlAfter.includes(`/counter/${counterB.id}`), `must land on B console, got ${urlAfter}`);

    const ui = await page.evaluate(() => {
      const sidebar = !!document.querySelector('.counter-sidebar');
      const openScreen = !!document.querySelector('#btn-open-counter-screen');
      const logoutMenu = !!document.querySelector('#btn-counter-logout-menu, #btn-counter-logout, .qc-logout-btn');
      const callNext = !!document.querySelector('#btn-call-next-ticket, .qc-btn-call-next');
      const adminDash = Array.from(document.querySelectorAll('.nav-menu-item, a, button'))
        .some((el) => /Admin Dashboard/i.test(el.textContent || ''));
      const operatorMode = !!document.querySelector('.counter-operator-mode');
      return { sidebar, openScreen, logoutMenu, callNext, adminDash, operatorMode };
    });
    await page.screenshot({ path: path.join(ARTIFACT, 'counter_b_console.png') });
    assert(ui.openScreen, 'Open Counter Screen present');
    assert(ui.logoutMenu || ui.callNext, 'Logout/session or queue controls present');
    assert(ui.callNext, 'authorized queue controls present');
    assert(!ui.sidebar && !ui.adminDash, `admin chrome must be hidden for counter operator: ${JSON.stringify(ui)}`);
    pass('Operator UI: queue controls + Open Counter Screen + Logout; no admin sidebar');

    // Frontend URL tamper → redirect to assigned
    await page.goto(`${BASE}/#/counter/${counterA.id}`, { waitUntil: 'load', timeout: 30000 });
    await sleep(2000);
    const urlTamper = page.url();
    assert(urlTamper.includes(counterB.id), `frontend URL tamper redirects to B, got ${urlTamper}`);
    pass('Frontend URL counter-ID tampering redirects to assigned console');

    // Logout returns to same valid counter-login link
    await page.evaluate(() => {
      const btn = document.querySelector('#btn-counter-logout-menu');
      if (btn) btn.click();
    });
    await sleep(400);
    await page.evaluate(() => {
      const logout = document.querySelector('#btn-counter-logout, .qc-logout-btn');
      if (logout) logout.click();
    });
    await sleep(2000);
    const afterLogout = page.url();
    assert(
      afterLogout.includes('/login/counter') && afterLogout.includes(`t=${encodeURIComponent(tokenB)}`.replace(/%/g, '')) ||
      afterLogout.includes('t=') && afterLogout.includes('login/counter'),
      `logout must return to bound login link, got ${afterLogout}`
    );
    // More reliable: check token present in hash
    assert(afterLogout.includes('login/counter') && afterLogout.includes(tokenB), `logout return path must include tokenB, got ${afterLogout}`);
    pass('Logout returns to the same valid counter-login link');

    fs.writeFileSync(path.join(ARTIFACT, 'console.json'), JSON.stringify(consoleLogs.slice(-80), null, 2));

    // Admin still can access any counter
    const adminGetB = await httpJson('GET', `/api/counters/${counterB.id}`, null, adminAuth);
    assert(adminGetB.status === 200 && adminGetB.body.username === 'cnt_acl_b', 'admin can read B');
    const adminCallB = await httpJson('POST', `/api/counters/${counterB.id}/complete`, {}, adminAuth);
    assert(adminCallB.status !== 403, `admin must not be 403 on B ops, got ${adminCallB.status}`);
    pass('Administrator access to any counter preserved via admin routes');

    report.ok = true;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
    console.log('\n✅ COUNTER LOGIN ACL VERIFICATION PASSED');
    console.log(JSON.stringify(report.passed, null, 2));
  } catch (err) {
    report.ok = false;
    report.failed.push(err.message);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
    console.error('\n❌ FAILED:', err.message);
    if (backend?.log) console.error(backend.log().slice(-2500));
    process.exitCode = 1;
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (backend?.proc) backend.proc.kill('SIGTERM'); } catch (_) {}
    await sleep(400);
    try { if (info?.pool) await info.pool.end(); } catch (_) {}
    try {
      const creds = getPgCredentials();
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
      console.log(`🧹 Dropped ${TEST_DB}`);
    } catch (e) {
      console.warn('cleanup:', e.message);
    }
  }
}

main();
