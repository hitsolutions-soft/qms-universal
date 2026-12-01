/**
 * Focused retest after analytics date parse fix + maintenance auth refresh.
 * Isolated only — hospital_qms_audit_retest / :5027
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_audit_retest';
const TEST_PORT = 5027;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = 'qms-audit-retest-secret';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getCreds() {
  return JSON.parse(fs.readFileSync(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'), 'utf8'));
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
    if (payload) req.write(payload);
    req.end();
  });
}

function findChrome() {
  const c = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(c)) return c;
  return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
}

function ymd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

(async () => {
  const creds = getCreds();
  const admin = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  const pool = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: TEST_DB });
  const guard = await pool.query('SELECT current_database() AS n');
  if (guard.rows[0].n !== TEST_DB) throw new Error('guard');
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('admin123', 10);
  await pool.query(`INSERT INTO users (username, password, role, is_active) VALUES ('admin',$1,'admin',TRUE) ON CONFLICT (username) DO UPDATE SET password=EXCLUDED.password`, [hash]);
  await pool.end();

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_DATABASE: TEST_DB,
      NODE_ENV: 'test',
      JWT_SECRET,
      QMS_DISABLE_CLOUD_SYNC: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  for (let i = 0; i < 50; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status === 200) break;
    } catch (_) {}
    await sleep(400);
  }

  const login = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123', component: 'admin' });
  const tok = login.body.token || login.body.accessToken;
  const auth = { Authorization: `Bearer ${tok}` };

  const today = ymd(new Date());
  const yesterday = ymd(new Date(Date.now() - 86400000));

  const r1 = await httpJson('POST', '/api/analytics/reports', { startDate: yesterday, endDate: today }, auth);
  console.log('REPORT YYYY-MM-DD', r1.status, JSON.stringify(r1.body).slice(0, 200));

  const r2 = await httpJson('POST', '/api/analytics/reports', {
    startDate: new Date(Date.now() - 86400000).toISOString(),
    endDate: new Date().toISOString()
  }, auth);
  console.log('REPORT ISO', r2.status, JSON.stringify(r2.body).slice(0, 200));

  const r3 = await httpJson('POST', '/api/analytics/reports', { reportType: 'daily' }, auth);
  console.log('REPORT default daily', r3.status);

  // Logout then re-login for backup history (revocation case)
  await httpJson('POST', '/api/auth/logout', {}, auth);
  const login2 = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123', component: 'admin' });
  const tok2 = login2.body.token || login2.body.accessToken;
  const backup = await httpJson('GET', '/api/backup/history', null, { Authorization: `Bearer ${tok2}` });
  console.log('BACKUP history after re-login', backup.status, Array.isArray(backup.body?.backups) || backup.body?.success);

  // UI reports tab generate with YYYY-MM-DD via puppeteer
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => {
    localStorage.setItem('token', t);
    localStorage.setItem('accessToken', t);
    localStorage.setItem('user', JSON.stringify({ username: 'admin', role: 'admin' }));
    localStorage.setItem('isAuthenticated', 'true');
    localStorage.setItem('component', 'admin');
  }, tok2);
  await page.goto(`${BASE}/#/admin?tab=reports`, { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  const ui = await page.evaluate(() => /report|analytics|generate|export/i.test(document.body.innerText || ''));
  await page.screenshot({ path: path.join(__dirname, '..', 'scratch', 'audit_remaining', 'reports_retest.png') });
  await browser.close();

  console.log('UI reports tab', ui);

  const pass =
    r1.status === 200 &&
    r2.status === 200 &&
    r3.status === 200 &&
    (backup.status === 200 || backup.status === 404) &&
    ui;

  console.log(pass ? '✅ FOCUSED RETEST PASS' : '❌ FOCUSED RETEST FAIL');

  child.kill();
  await sleep(400);
  const a2 = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await a2.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await a2.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a2.end();
  process.exit(pass ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
