/**
 * Real operator UI: transfer → immediate call-next + duplicate claim prevention.
 * Isolated DB/port only. Uses CounterControl selectors.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_xfer_ui_test';
const TEST_PORT = 5035;
const JWT_SECRET = 'xfer-ui-secret';
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'xfer_operator_ui');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function getCreds() {
  return JSON.parse(fs.readFileSync(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'), 'utf8'));
}
function httpJson(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port: TEST_PORT, path: p, method,
      headers: { 'Content-Type': 'application/json', ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
      timeout: 30000
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let j = d; try { j = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
function findChrome() {
  const c = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(c)) return c;
  return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
}

(async () => {
  if (!fs.existsSync(ARTIFACT)) fs.mkdirSync(ARTIFACT, { recursive: true });
  const report = { steps: [], passed: 0, failed: 0 };
  const note = (name, ok, evidence) => {
    report.steps.push({ name, result: ok ? 'PASS' : 'FAIL', evidence });
    if (ok) report.passed++; else report.failed++;
    console.log(`  ${ok ? '✅' : '❌'} ${name}: ${evidence}`);
  };

  const creds = getCreds();
  const adminPool = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await adminPool.query(`CREATE DATABASE ${TEST_DB}`);
  await adminPool.end();

  const pool = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: TEST_DB });
  if ((await pool.query('SELECT current_database() AS n')).rows[0].n !== TEST_DB) throw new Error('guard');
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('admin123', 10);
  await pool.query(`INSERT INTO users (username,password,role,is_active) VALUES ('admin',$1,'admin',TRUE) ON CONFLICT (username) DO UPDATE SET password=EXCLUDED.password`, [hash]);
  await pool.query('DELETE FROM tickets'); await pool.query('DELETE FROM counters'); await pool.query('DELETE FROM departments');
  const dA = (await pool.query(`INSERT INTO departments (name,code,prefix,active) VALUES ('OPD','OPD','A',TRUE) RETURNING id`)).rows[0];
  const dB = (await pool.query(`INSERT INTO departments (name,code,prefix,active) VALUES ('LAB','LAB','B',TRUE) RETURNING id`)).rows[0];
  const cA = (await pool.query(`INSERT INTO counters (name,counter_number,department_id,status,enabled,username) VALUES ('Counter 1',1,$1,'active',TRUE,'op1') RETURNING id`, [dA.id])).rows[0];

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env: {
      ...process.env, PORT: String(TEST_PORT), LOCAL_PG_HOST: creds.host || '127.0.0.1', LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_DATABASE: TEST_DB, LOCAL_PG_USER: creds.user, LOCAL_PG_PASSWORD: creds.password || '',
      NODE_ENV: 'test', JWT_SECRET, QMS_DISABLE_CLOUD_SYNC: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 60; i++) {
    try { if ((await httpJson('GET', '/api/health')).status === 200) break; } catch (_) {}
    await sleep(400);
  }

  const login = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123', component: 'admin' });
  const token = login.body.token || login.body.accessToken;
  const auth = { Authorization: `Bearer ${token}` };
  const crypto = require('crypto');
  const g1 = await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, requestId: crypto.randomUUID() }, auth);
  const g2 = await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, requestId: crypto.randomUUID() }, auth);
  const waitingBefore = await pool.query(`SELECT ticket_number, status FROM tickets WHERE department_id=$1 AND status='waiting' ORDER BY created_at`, [dA.id]);
  console.log('seed tickets', {
    g1: g1.body?.ticket?.ticketNumber,
    g2: g2.body?.ticket?.ticketNumber,
    waiting: waitingBefore.rows
  });
  if (waitingBefore.rows.length < 2) throw new Error('Need 2 waiting tickets for post-transfer call-next');

  const browser = await puppeteer.launch({
    executablePath: findChrome(), headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1400,900']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });

  const callNextResponses = [];
  page.on('response', async (res) => {
    try {
      const u = res.url();
      const isCall = (u.includes('/call-next') || u.includes('/tickets/call')) && res.request().method() === 'POST';
      if (isCall) {
        let body = null;
        try { body = await res.json(); } catch (_) {}
        callNextResponses.push({
          url: u.replace(BASE, ''),
          status: res.status(),
          ticket: body?.ticket?.ticketNumber || body?.ticket?.ticket_number,
          at: Date.now(),
          bodyCode: body?.code,
          error: body?.error
        });
      }
    } catch (_) {}
  });

  // Seed sessionStorage auth (product stores tokens in sessionStorage, not localStorage)
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.evaluate((tok) => {
    sessionStorage.setItem('accessToken', tok);
    sessionStorage.setItem('token', tok);
    sessionStorage.setItem('authToken', tok);
    sessionStorage.setItem('component', 'admin');
    sessionStorage.setItem('isAuthenticated', 'true');
    sessionStorage.setItem('loginTime', new Date().toISOString());
    sessionStorage.setItem('user', JSON.stringify({ username: 'admin', role: 'admin' }));
  }, token);

  await page.goto(`${BASE}/#/counter/${cA.id}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('#btn-call-next-ticket, .qc-btn-call-next', { timeout: 20000 });
  await sleep(2000);
  const btnState = await page.evaluate(() => {
    const b = document.querySelector('#btn-call-next-ticket');
    return b ? { disabled: b.disabled, text: b.textContent.trim().slice(0, 40) } : null;
  });
  await page.screenshot({ path: path.join(ARTIFACT, '01_counter_loaded.png') });
  note('UI-COUNTER-READY', !!btnState && !btnState.disabled, JSON.stringify(btnState));

  // Call next #1 via real operator button
  callNextResponses.length = 0;
  await page.click('#btn-call-next-ticket');
  await sleep(2500);
  const firstCall = callNextResponses.find((r) => r.status === 200 && r.ticket) || callNextResponses[0];
  note('UI-CALL-NEXT-1', firstCall && firstCall.status === 200 && !!firstCall.ticket,
    JSON.stringify(firstCall || 'no response'));

  // Open transfer modal
  const transferBtn = await page.$('#btn-transfer-ticket, .qc-btn-transfer');
  note('UI-TRANSFER-BTN', !!transferBtn, transferBtn ? 'visible' : 'missing');
  await transferBtn.click();
  await sleep(600);
  await page.waitForSelector('select, [data-testid="transfer-dept"], .transfer-modal select', { timeout: 8000 });

  // Select LAB department
  const selected = await page.evaluate((labId) => {
    const selects = Array.from(document.querySelectorAll('select'));
    for (const s of selects) {
      const opts = Array.from(s.options);
      const hit = opts.find((o) => (o.value === labId) || /LAB/i.test(o.textContent || ''));
      if (hit) {
        s.value = hit.value;
        s.dispatchEvent(new Event('change', { bubbles: true }));
        s.dispatchEvent(new Event('input', { bubbles: true }));
        return hit.value;
      }
    }
    return null;
  }, dB.id);
  note('UI-TRANSFER-DEPT', !!selected, `selected=${selected}`);

  // Confirm transfer
  const confirmClicked = await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const conf = buttons.find((b) => /confirm|transfer/i.test(b.textContent || '') && !b.disabled && !b.id?.includes('btn-transfer-ticket'));
    if (conf) { conf.click(); return conf.textContent.trim(); }
    return null;
  });
  await sleep(2500);
  await page.screenshot({ path: path.join(ARTIFACT, '02_after_transfer.png') });
  note('UI-TRANSFER-CONFIRM', !!confirmClicked, `btn=${confirmClicked}`);

  const dbAfterXfer = await pool.query(`SELECT status, current_ticket_id FROM counters WHERE id=$1`, [cA.id]);
  note('DB-AFTER-TRANSFER-FREE', !dbAfterXfer.rows[0].current_ticket_id,
    JSON.stringify(dbAfterXfer.rows[0]));
  const waitingAfterXfer = await pool.query(
    `SELECT ticket_number, status FROM tickets WHERE department_id=$1 AND status='waiting' ORDER BY created_at`,
    [dA.id]
  );
  note('DB-WAITING-AFTER-TRANSFER', waitingAfterXfer.rows.length >= 1,
    JSON.stringify(waitingAfterXfer.rows));
  if (waitingAfterXfer.rows.length === 0) {
    // Product should leave remaining OPD waiters; if empty, seed one (still tests immediate call-next unlock)
    await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, requestId: require('crypto').randomUUID() }, auth);
  }

  // Immediate call-next via UI — wait only for transfer toast/UI settle (~client 1.5s action gate)
  callNextResponses.length = 0;
  await sleep(1600);
  const callEnabled = await page.evaluate(() => {
    const b = document.querySelector('#btn-call-next-ticket');
    return b && !b.disabled;
  });
  note('UI-CALL-NEXT-ENABLED-POST-XFER', callEnabled, `enabled=${callEnabled}`);
  if (!callEnabled) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.evaluate((tok) => {
      sessionStorage.setItem('accessToken', tok);
      sessionStorage.setItem('token', tok);
      sessionStorage.setItem('authToken', tok);
      sessionStorage.setItem('component', 'admin');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('user', JSON.stringify({ username: 'admin', role: 'admin' }));
    }, token);
    await page.goto(`${BASE}/#/counter/${cA.id}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btn-call-next-ticket', { timeout: 15000 });
    await sleep(1500);
  }
  const t0 = Date.now();
  await page.click('#btn-call-next-ticket');
  await sleep(2500);
  const postXferCall = callNextResponses.filter((r) => r.status);
  const okPost = postXferCall.some((r) => r.status === 200 && r.ticket);
  const blocked409 = postXferCall.some((r) => r.status === 409);
  note('UI-CALL-NEXT-AFTER-TRANSFER', okPost && !blocked409,
    JSON.stringify({ msSinceClick: Date.now() - t0, responses: postXferCall }));

  const dbAfterCall = await pool.query(
    `SELECT c.status, c.current_ticket_id, t.ticket_number FROM counters c LEFT JOIN tickets t ON t.id=c.current_ticket_id WHERE c.id=$1`,
    [cA.id]
  );
  note('DB-AFTER-POST-XFER-CALL', !!dbAfterCall.rows[0].current_ticket_id,
    JSON.stringify(dbAfterCall.rows[0]));

  // Duplicate claim: complete then generate, double-click call-next rapidly
  await httpJson('POST', `/api/counters/${cA.id}/complete`, {}, auth);
  await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, requestId: require('crypto').randomUUID() }, auth);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btn-call-next-ticket', { timeout: 15000 });
  await sleep(1000);
  callNextResponses.length = 0;
  await page.evaluate(() => {
    const b = document.querySelector('#btn-call-next-ticket');
    b.click();
    b.click();
    b.click();
  });
  await sleep(2500);
  const dup = callNextResponses.slice();
  const successes = dup.filter((r) => r.status === 200 && r.ticket);
  const uniqueTickets = new Set(successes.map((r) => r.ticket));
  const has409 = dup.some((r) => r.status === 409);
  note('UI-DUPLICATE-CLAIM-PREVENTION',
    uniqueTickets.size <= 1 && (has409 || successes.length <= 1 || (successes.length > 1 && uniqueTickets.size === 1)),
    JSON.stringify({ responses: dup, uniqueTickets: [...uniqueTickets] }));

  await page.screenshot({ path: path.join(ARTIFACT, '03_after_dup.png') });
  await browser.close();
  child.kill();
  await sleep(400);
  await pool.end();
  const a2 = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await a2.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await a2.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a2.end();

  fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
  console.log('SUMMARY', { passed: report.passed, failed: report.failed });
  process.exit(report.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
