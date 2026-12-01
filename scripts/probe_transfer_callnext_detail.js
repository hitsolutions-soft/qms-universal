/**
 * Capture exact HTTP + DB state for transfer → immediate call-next (no harness retry).
 * Isolated DB only.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_transfer_callnext_probe';
const TEST_PORT = 5031;
const JWT_SECRET = 'transfer-callnext-probe-secret';
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'transfer_callnext_probe');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function getCreds() {
  return JSON.parse(fs.readFileSync(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'), 'utf8'));
}
function httpJson(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const t0 = Date.now();
    const req = http.request({
      hostname: '127.0.0.1', port: TEST_PORT, path: p, method,
      headers: { 'Content-Type': 'application/json', ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
      timeout: 20000
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let j = d; try { j = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, body: j, ms: Date.now() - t0 });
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

async function counterDbState(pool, counterId) {
  const r = await pool.query(`
    SELECT id, status, enabled, current_ticket_id,
           (SELECT ticket_number FROM tickets WHERE id = counters.current_ticket_id) AS current_ticket_number,
           (SELECT status FROM tickets WHERE id = counters.current_ticket_id) AS current_ticket_status
    FROM counters WHERE id = $1
  `, [counterId]);
  const waiting = await pool.query(`
    SELECT ticket_number, status FROM tickets
    WHERE department_id = (SELECT department_id FROM counters WHERE id = $1)
      AND status = 'waiting' ORDER BY generated_at
  `, [counterId]);
  return { counter: r.rows[0], waiting: waiting.rows };
}

(async () => {
  if (!fs.existsSync(ARTIFACT)) fs.mkdirSync(ARTIFACT, { recursive: true });
  const creds = getCreds();
  const admin = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  const pool = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: TEST_DB });
  const g = await pool.query('SELECT current_database() AS n');
  if (g.rows[0].n !== TEST_DB) throw new Error('guard');
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('admin123', 10);
  const opHash = await bcrypt.hash('OpPass#1', 10);
  await pool.query(`INSERT INTO users (username,password,role,is_active) VALUES ('admin',$1,'admin',TRUE) ON CONFLICT (username) DO UPDATE SET password=EXCLUDED.password`, [hash]);
  await pool.query('DELETE FROM tickets'); await pool.query('DELETE FROM counters'); await pool.query('DELETE FROM departments');
  const dA = (await pool.query(`INSERT INTO departments (name,code,prefix,active) VALUES ('OPD','OPD','A',TRUE) RETURNING id`)).rows[0];
  const dB = (await pool.query(`INSERT INTO departments (name,code,prefix,active) VALUES ('LAB','LAB','B',TRUE) RETURNING id`)).rows[0];
  const cA = (await pool.query(`INSERT INTO counters (name,counter_number,department_id,status,enabled,username) VALUES ('C1',1,$1,'active',TRUE,'op_a') RETURNING id, operator_login_token`, [dA.id])).rows[0];
  await pool.query(`INSERT INTO users (username,password,role,counter_id,is_active) VALUES ('op_a',$1,'counter',$2,TRUE)`, [opHash, cA.id]);

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env: { ...process.env, PORT: String(TEST_PORT), LOCAL_PG_HOST: creds.host || '127.0.0.1', LOCAL_PG_PORT: String(creds.port || 5433), LOCAL_PG_DATABASE: TEST_DB, LOCAL_PG_USER: creds.user, LOCAL_PG_PASSWORD: creds.password || '', NODE_ENV: 'test', JWT_SECRET, QMS_DISABLE_CLOUD_SYNC: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await httpJson('GET', '/api/health')).status === 200) break; } catch (_) {}
    await sleep(400);
  }

  const login = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123', component: 'admin' });
  const auth = { Authorization: `Bearer ${login.body.token || login.body.accessToken}` };
  const report = { steps: [] };

  const gen1 = await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, priority: 'normal' }, auth);
  report.steps.push({ step: 'gen1', status: gen1.status, ticket: gen1.body?.ticket?.ticketNumber || gen1.body?.ticketNumber });

  const call1 = await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth);
  report.steps.push({ step: 'call1', status: call1.status, body: call1.body, ms: call1.ms, db: await counterDbState(pool, cA.id) });

  const transfer = await httpJson('POST', `/api/counters/${cA.id}/transfer`, { newDepartmentId: dB.id }, auth);
  const dbAfterTransfer = await counterDbState(pool, cA.id);
  report.steps.push({ step: 'transfer', status: transfer.status, body: transfer.body, ms: transfer.ms, db: dbAfterTransfer });

  // IMMEDIATE call-next — no delay, no retry (product behavior under test)
  const gen2 = await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, priority: 'normal' }, auth);
  report.steps.push({ step: 'gen2', status: gen2.status, ticket: gen2.body?.ticket?.ticketNumber || gen2.body?.ticketNumber, code: gen2.body?.code });

  const call2Immediate = await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth);
  const dbAfterCall2 = await counterDbState(pool, cA.id);
  report.steps.push({ step: 'call2_immediate_0ms', status: call2Immediate.status, body: call2Immediate.body, ms: call2Immediate.ms, db: dbAfterCall2 });

  if (dbAfterCall2.counter?.current_ticket_id) {
    await httpJson('POST', `/api/counters/${cA.id}/complete`, {}, auth);
  }

  // Delayed call-next matrix after new transfer (characterize product vs debounce)
  const matrix = [];
  for (const delayMs of [0, 100, 300, 600, 800]) {
    const st = await counterDbState(pool, cA.id);
    if (st.counter.current_ticket_id) {
      await httpJson('POST', `/api/counters/${cA.id}/complete`, {}, auth);
    }
    await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, priority: 'normal' }, auth);
    const c = await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth);
    const tr = await httpJson('POST', `/api/counters/${cA.id}/transfer`, { newDepartmentId: dB.id }, auth);
    const g2 = await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, priority: 'normal' }, auth);
    if (delayMs > 0) await sleep(delayMs);
    const tCall = Date.now();
    const c2 = await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth);
    const db = await counterDbState(pool, cA.id);
    matrix.push({
      delayMs,
      genTicket: g2.body?.ticket?.ticketNumber || g2.body?.ticketNumber,
      genStatus: g2.status,
      callStatus: c2.status,
      callCode: c2.body?.code,
      callError: c2.body?.error || c2.body?.message,
      calledTicket: c2.body?.ticket?.ticketNumber || c2.body?.ticket?.ticket_number || null,
      callHttpMs: c2.ms,
      elapsedSinceTransferEndApprox: delayMs,
      transferOk: tr.status < 300,
      firstCallOk: c.status < 300 && !!c.body?.ticket,
      dbCounterStatus: db.counter?.status,
      dbCurrentTicket: db.counter?.current_ticket_number,
      waitingCount: db.waiting?.length
    });
    if (db.counter?.current_ticket_id) {
      await httpJson('POST', `/api/counters/${cA.id}/complete`, {}, auth);
    }
    await sleep(50);
  }
  report.delayMatrix = matrix;

  // Duplicate claim: two concurrent call-next after transfer+gen
  {
    const st = await counterDbState(pool, cA.id);
    if (st.counter.current_ticket_id) await httpJson('POST', `/api/counters/${cA.id}/complete`, {}, auth);
    await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id }, auth);
    await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth);
    await httpJson('POST', `/api/counters/${cA.id}/transfer`, { newDepartmentId: dB.id }, auth);
    await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id }, auth);
    await sleep(800); // use known-safe delay for concurrency test of claim, not transfer race
    const [a, b] = await Promise.all([
      httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth),
      httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth)
    ]);
    report.concurrentCallNext = {
      a: { status: a.status, ticket: a.body?.ticket?.ticketNumber, code: a.body?.code, idempotent: a.body?.idempotent },
      b: { status: b.status, ticket: b.body?.ticket?.ticketNumber, code: b.body?.code, idempotent: b.body?.idempotent },
      sameTicket: (a.body?.ticket?.ticketNumber || a.body?.ticket?.id) &&
        (a.body?.ticket?.ticketNumber === b.body?.ticket?.ticketNumber || a.body?.ticket?.id === b.body?.ticket?.id),
      db: await counterDbState(pool, cA.id)
    };
  }

  // Operator UI: transfer then immediate Call Next click
  const opLogin = await httpJson('POST', '/api/auth/login', {
    username: 'op_a', password: 'OpPass#1', component: 'counter', loginToken: cA.operator_login_token
  });
  const opTok = opLogin.body.token || opLogin.body.accessToken;
  const browser = await puppeteer.launch({
    executablePath: findChrome(), headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1400,900']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  const apiLog = [];
  page.on('response', async (res) => {
    const u = res.url();
    if (u.includes('/call-next') || u.includes('/transfer')) {
      let body = null;
      try { body = await res.json(); } catch (_) {}
      apiLog.push({ url: u, status: res.status(), body });
    }
  });

  // prepare ticket called state via API then open UI
  if ((await counterDbState(pool, cA.id)).counter.current_ticket_id) {
    await httpJson('POST', `/api/counters/${cA.id}/complete`, {}, auth);
  }
  await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id }, auth);
  await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth);

  await page.goto(`http://127.0.0.1:${TEST_PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((tok, user, cid) => {
    const u = user || { username: 'op_a', role: 'counter', counterId: cid };
    localStorage.setItem('token', tok);
    localStorage.setItem('accessToken', tok);
    localStorage.setItem('user', JSON.stringify(u));
    localStorage.setItem('isAuthenticated', 'true');
    localStorage.setItem('component', 'counter');
    sessionStorage.setItem('token', tok);
    sessionStorage.setItem('accessToken', tok);
    sessionStorage.setItem('user', JSON.stringify(u));
    sessionStorage.setItem('isAuthenticated', 'true');
    sessionStorage.setItem('component', 'counter');
  }, opTok, opLogin.body.user, cA.id);
  await page.goto(`http://127.0.0.1:${TEST_PORT}/#/counter/${cA.id}`, { waitUntil: 'domcontentloaded' });
  await sleep(2500);

  // Open transfer modal / transfer via UI if possible, else API then immediate UI call-next
  const uiBefore = await page.evaluate(() => (document.body.innerText || '').slice(0, 400));
  // Use API transfer then immediately click Call Next in UI (0ms gap from operator perspective)
  await httpJson('POST', `/api/counters/${cA.id}/transfer`, { newDepartmentId: dB.id }, { Authorization: `Bearer ${opTok}` });
  await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id }, auth);
  // Force reload counter state
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(1500);
  apiLog.length = 0;
  const clickResult = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const call = btns.find((b) => /call\s*next/i.test(b.textContent || ''));
    if (!call) return { found: false, disabled: null };
    const disabled = call.disabled || call.getAttribute('aria-disabled') === 'true';
    if (!disabled) call.click();
    return { found: true, disabled, text: call.textContent.trim() };
  });
  await sleep(1500);
  const dbUi = await counterDbState(pool, cA.id);
  report.operatorUi = { uiBefore: uiBefore.slice(0, 200), clickResult, apiLog, db: dbUi };
  await page.screenshot({ path: path.join(ARTIFACT, 'after_transfer_callnext.png') });
  await browser.close();

  fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    immediate: report.steps.find((s) => s.step === 'call2_immediate_0ms'),
    matrix: report.delayMatrix,
    concurrent: report.concurrentCallNext,
    operatorUi: report.operatorUi
  }, null, 2));

  child.kill();
  await sleep(400);
  await pool.end();
  const a2 = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await a2.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await a2.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a2.end();
})().catch((e) => { console.error(e); process.exit(1); });
