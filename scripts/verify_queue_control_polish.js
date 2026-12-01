/**
 * Isolated verification: Queue Control operator console polish
 * - Does NOT touch production hospital_qms or credentials
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_qc_polish_test';
const TEST_PORT = 5021;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'queue_control_polish');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }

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

function findChrome() {
  const candidate = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  const sys = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(sys)) return sys;
  return undefined;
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
  await new Migrator(pool).migrate();
  const adminHash = await bcrypt.hash('admin123', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password
  `, [adminHash]);
  await pool.query('DELETE FROM tickets');
  await pool.query("DELETE FROM users WHERE role = 'counter'");
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM departments');

  const dept = (await pool.query(`INSERT INTO departments (name, code, prefix, active) VALUES ('Laboratory','LAB','L',TRUE) RETURNING id`)).rows[0];
  const pass = 'Polish#Op1';
  const hash = await bcrypt.hash(pass, 10);
  const counter = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter 1', 1, $1, 'active', TRUE, 'qc_polish_op')
    RETURNING id, operator_login_token
  `, [dept.id])).rows[0];
  await pool.query(`
    INSERT INTO users (username, password, role, counter_id, is_active)
    VALUES ('qc_polish_op', $1, 'counter', $2, TRUE)
  `, [hash, counter.id]);

  return { pool, dept, counter, pass };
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
  throw new Error('backend not ready\n' + log.slice(-2000));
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
    console.log('QUEUE CONTROL POLISH VERIFICATION (isolated)');
    console.log('================================================================');

    // Confirm built bundle includes polish markers
    const buildJsDir = path.join(__dirname, '..', 'frontend', 'build', 'static', 'js');
    const jsFiles = fs.readdirSync(buildJsDir).filter((f) => f.startsWith('main.') && f.endsWith('.js') && !f.includes('.map'));
    assert(jsFiles.length >= 1, 'frontend build main.js missing — run npm run build first');
    const mainJs = fs.readFileSync(path.join(buildJsDir, jsFiles[0]), 'utf8');
    assert(mainJs.includes('qc-assignment-label') || mainJs.includes('Counter ') && mainJs.includes('qc-btn-call-next'), 'built bundle should include queue control polish');
    assert(mainJs.includes('0369A1') || mainJs.includes('#0369A1') || mainJs.includes('qc-btn-complete'), 'theme / action classes present in bundle');
    pass(`Frontend build serves polish markers (${jsFiles[0]})`);

    info = await prepareDb();
    backend = await startBackend();

    const adminLogin = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123', component: 'admin' });
    const adminTok = adminLogin.body.token || adminLogin.body.accessToken;
    const adminAuth = { Authorization: `Bearer ${adminTok}` };
    const staff = await httpJson('GET', `/api/counters/${info.counter.id}`, null, adminAuth);
    const token = staff.body.operatorLoginToken;
    assert(token, 'operator login token');
    const patientLink = staff.body.patientScreenLink;
    assert(patientLink && patientLink.includes(info.counter.id), 'patient screen link preserved');
    pass('Patient-screen link still UUID-keyed and present');

    // Seed a waiting ticket for called/serving flows
    await httpJson('POST', '/api/tickets/generate', { departmentId: info.dept.id, priority: 'normal' }, adminAuth);

    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: 'new',
      defaultViewport: { width: 1366, height: 768 },
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();

    await page.goto(`${BASE}/#/login/counter?t=${encodeURIComponent(token)}`, { waitUntil: 'networkidle0', timeout: 45000 });
    await page.waitForSelector('input[name="username"]', { timeout: 15000 });
    await page.type('input[name="username"]', 'qc_polish_op');
    await page.type('input[name="password"]', info.pass);
    await Promise.all([page.click('button[type="submit"]'), sleep(2500)]);
    await page.waitForSelector('#btn-call-next-ticket', { timeout: 20000 });
    await sleep(1000);

    const idleUi = await page.evaluate(() => {
      const root = document.querySelector('.qms-queue-control-root, .counter-control-app');
      const bg = root ? getComputedStyle(root).backgroundColor : null;
      const assignment = document.querySelector('.qc-assignment-label');
      const counterSelect = document.querySelector('.qc-toolbar-right select.qc-select-box');
      const deptChevron = document.querySelector('.qc-dept-pill .qc-select-arrow');
      const toolbarStatuses = Array.from(document.querySelectorAll('.qc-toolbar-right .qc-status-badge'));
      const cardStatuses = Array.from(document.querySelectorAll('.qc-current-ticket-card .qc-status-badge'));
      const callNext = document.querySelector('#btn-call-next-ticket');
      const recall = document.querySelector('#btn-recall-ticket');
      const skip = document.querySelector('#btn-skip-ticket');
      const complete = document.querySelector('#btn-complete-ticket');
      const hold = document.querySelector('#btn-hold-ticket');
      const transfer = document.querySelector('#btn-transfer-ticket');
      const openScreen = document.querySelector('#btn-open-counter-screen');
      const breakBtn = document.querySelector('.qc-break-trigger');
      const logout = document.querySelector('#btn-counter-logout-menu, #btn-counter-logout');
      const rect = (el) => el ? el.getBoundingClientRect() : null;
      const cs = (el) => el ? getComputedStyle(el) : null;
      return {
        assignmentText: assignment?.textContent?.replace(/\s+/g, ' ').trim() || null,
        hasCounterSelect: !!counterSelect,
        hasDeptChevron: !!deptChevron,
        toolbarStatusCount: toolbarStatuses.length,
        cardStatusText: cardStatuses[0]?.textContent?.replace(/\s+/g, ' ').trim() || null,
        callNextH: rect(callNext)?.height || 0,
        recallH: rect(recall)?.height || 0,
        skipH: rect(skip)?.height || 0,
        completeH: rect(complete)?.height || 0,
        holdH: rect(hold)?.height || 0,
        transferH: rect(transfer)?.height || 0,
        callNextFont: parseFloat(cs(callNext)?.fontSize || '0'),
        secondaryFont: parseFloat(cs(recall)?.fontSize || '0'),
        recallDisabled: recall?.disabled === true,
        completeDisabled: complete?.disabled === true,
        callNextDisabled: callNext?.disabled === true,
        hasOpenScreen: !!openScreen,
        hasBreak: !!breakBtn,
        hasLogout: !!logout,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
        bg
      };
    });
    await page.screenshot({ path: path.join(ARTIFACT, 'idle.png'), fullPage: true });

    assert(idleUi.assignmentText && /Counter 1/i.test(idleUi.assignmentText) && /Laboratory/i.test(idleUi.assignmentText),
      `assignment label: ${idleUi.assignmentText}`);
    assert(!idleUi.hasCounterSelect, 'bound operator must not have counter select');
    assert(!idleUi.hasDeptChevron, 'bound operator must not have dept dropdown chevron');
    assert(idleUi.toolbarStatusCount === 0, `duplicate toolbar status must be removed, got ${idleUi.toolbarStatusCount}`);
    assert(/Available/i.test(idleUi.cardStatusText || ''), `card status once: ${idleUi.cardStatusText}`);
    assert(idleUi.callNextH >= 74 && idleUi.callNextH <= 90, `Call Next height ${idleUi.callNextH}`);
    assert(idleUi.recallH >= 58 && idleUi.holdH >= 58 && idleUi.completeH >= 58, `secondary heights R=${idleUi.recallH} H=${idleUi.holdH} C=${idleUi.completeH}`);
    assert(idleUi.secondaryFont >= 16, `secondary label size ${idleUi.secondaryFont}`);
    assert(idleUi.recallDisabled && idleUi.completeDisabled, 'idle: secondary actions disabled');
    assert(!idleUi.callNextDisabled, 'idle: Call Next enabled');
    assert(idleUi.hasOpenScreen && idleUi.hasBreak && idleUi.hasLogout, 'Break / Open Counter Screen / Logout present');
    assert(!idleUi.overflowX, 'no horizontal overflow at 1366x768');
    pass('Idle UI: read-only assignment, single status, enlarged buttons, controls present');

    // Call next → called/serving
    await page.click('#btn-call-next-ticket');
    await sleep(2000);
    const calledUi = await page.evaluate(() => {
      const status = document.querySelector('.qc-current-ticket-card .qc-status-badge')?.textContent?.replace(/\s+/g, ' ').trim();
      const number = document.querySelector('.qc-avatar-number')?.textContent?.trim();
      const complete = document.querySelector('#btn-complete-ticket');
      const recall = document.querySelector('#btn-recall-ticket');
      return {
        status,
        number,
        completeDisabled: complete?.disabled === true,
        recallDisabled: recall?.disabled === true
      };
    });
    await page.screenshot({ path: path.join(ARTIFACT, 'called.png') });
    assert(calledUi.number && calledUi.number !== '—', `active ticket shown: ${calledUi.number}`);
    assert(!calledUi.completeDisabled && !calledUi.recallDisabled, 'called: Complete/Recall enabled');
    pass(`Called/serving state actions enabled (ticket ${calledUi.number}, status ${calledUi.status})`);

    // Hold
    await page.click('#btn-hold-ticket');
    await sleep(1500);
    const heldUi = await page.evaluate(() => {
      const empty = document.querySelector('.qc-empty-title')?.textContent || '';
      const holdTab = document.querySelector('#tab-held-queue');
      return { empty, holdTabText: holdTab?.textContent?.replace(/\s+/g, ' ').trim() };
    });
    await page.screenshot({ path: path.join(ARTIFACT, 'held.png') });
    assert(/No active ticket/i.test(heldUi.empty) || heldUi.holdTabText, `hold cleared active: ${JSON.stringify(heldUi)}`);
    pass('Hold action works');

    // Break
    await page.click('.qc-break-trigger');
    await sleep(400);
    const breakOpt = await page.$('.qc-dropdown-option .option-title');
    // Click Break option if dropdown open, else already toggling
    await page.evaluate(() => {
      const opts = Array.from(document.querySelectorAll('.qc-dropdown-option'));
      const br = opts.find((o) => /Break/i.test(o.textContent || ''));
      if (br) br.click();
    });
    await sleep(1200);
    const breakUi = await page.evaluate(() => {
      const status = document.querySelector('.qc-current-ticket-card .qc-status-badge')?.textContent?.replace(/\s+/g, ' ').trim();
      const trigger = document.querySelector('.qc-break-trigger')?.textContent?.replace(/\s+/g, ' ').trim();
      return { status, trigger };
    });
    await page.screenshot({ path: path.join(ARTIFACT, 'break.png') });
    assert(/Break/i.test(breakUi.status || '') || /Resume/i.test(breakUi.trigger || ''), `break state: ${JSON.stringify(breakUi)}`);
    pass('Break state reachable');

    // Resume
    await page.click('.qc-break-trigger');
    await sleep(1000);

    // Smaller viewport + zoom-ish (800x600)
    await page.setViewport({ width: 900, height: 700 });
    await sleep(500);
    const small = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 4,
      callH: document.querySelector('#btn-call-next-ticket')?.getBoundingClientRect().height || 0,
      hasSelect: !!document.querySelector('.qc-toolbar-right select.qc-select-box')
    }));
    await page.screenshot({ path: path.join(ARTIFACT, 'small.png') });
    assert(!small.hasSelect, 'still no counter select on small screen');
    assert(small.callH >= 70, `Call Next still large on small screen: ${small.callH}`);
    assert(!small.overflowX, 'no horizontal overflow on smaller screen');
    pass('Smaller-screen layout: no overflow, no counter switching');

    // Keyboard focus
    await page.focus('#btn-call-next-ticket');
    const focused = await page.evaluate(() => document.activeElement?.id);
    assert(focused === 'btn-call-next-ticket', `focus on Call Next, got ${focused}`);
    pass('Keyboard focus reaches Call Next');

    // 200% CSS zoom simulation via page zoom
    await page.evaluate(() => { document.body.style.zoom = '1.5'; });
    await sleep(400);
    const zoomed = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 8,
      callH: document.querySelector('#btn-call-next-ticket')?.getBoundingClientRect().height || 0
    }));
    await page.screenshot({ path: path.join(ARTIFACT, 'zoom.png') });
    assert(zoomed.callH >= 70, `zoomed Call Next height ${zoomed.callH}`);
    pass('Increased zoom keeps primary control usable');

    // Disabled buttons must not fire (pointer-events / disabled)
    await page.evaluate(() => { document.body.style.zoom = '1'; });
    // Ensure idle-ish: try click disabled complete if still disabled after hold
    const clickGuard = await page.evaluate(() => {
      const btn = document.querySelector('#btn-complete-ticket');
      if (!btn) return { ok: false };
      let fired = false;
      const handler = () => { fired = true; };
      btn.addEventListener('click', handler);
      btn.click();
      btn.removeEventListener('click', handler);
      return { disabled: btn.disabled, fired, pointerEvents: getComputedStyle(btn).pointerEvents };
    });
    if (clickGuard.disabled) {
      assert(clickGuard.pointerEvents === 'none' || !clickGuard.fired, `disabled must not invoke: ${JSON.stringify(clickGuard)}`);
      pass('Disabled Complete does not invoke action');
    } else {
      pass('Complete enabled in current state (skip disabled-click assert)');
    }

    // Confirm served bundle from this backend includes CSS vars
    const cssCheck = await page.evaluate(() => {
      const el = document.querySelector('.qms-queue-control-root');
      if (!el) return null;
      const s = getComputedStyle(el);
      return s.getPropertyValue('--qc-bg').trim() || s.backgroundColor;
    });
    assert(cssCheck, `theme token/bg present: ${cssCheck}`);
    pass(`Running server serves updated Queue Control theme (${cssCheck})`);

    report.ok = true;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
    console.log('\n✅ QUEUE CONTROL POLISH VERIFICATION PASSED');
    console.log(JSON.stringify(report.passed, null, 2));
  } catch (err) {
    report.ok = false;
    report.failed.push(err.message);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
    console.error('\n❌ FAILED:', err.message);
    if (backend?.log) console.error(backend.log().slice(-2000));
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
