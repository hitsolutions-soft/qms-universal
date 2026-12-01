/**
 * Capture Light/Dark Queue Control screenshots on the isolated appearance test server.
 * Does not touch hospital_qms or :5000.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const puppeteer = require('../backend/node_modules/puppeteer');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_appearance_ui_test';
const TEST_PORT = 5032;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const OUT = path.join(__dirname, '..', 'scratch', 'ui_verify', 'appearance');
const JWT_SECRET = 'qms-appearance-ui-secret';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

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
      hostname: '127.0.0.1', port: TEST_PORT, path: urlPath, method,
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

async function prepare() {
  const creds = getPgCredentials();
  const admin = new Pool({
    host: creds.host, port: parseInt(creds.port, 10),
    user: creds.user, password: creds.password, database: 'postgres'
  });
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally { await admin.end(); }

  const pool = new Pool({
    host: creds.host, port: parseInt(creds.port, 10),
    user: creds.user, password: creds.password, database: TEST_DB
  });
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('OperatorA#Test1', 10);
  const adminHash = await bcrypt.hash('AdminAppear#1', 10);
  await pool.query(`INSERT INTO users (username, password, role, is_active) VALUES ('admin_appear', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password`, [adminHash]);
  await pool.query('DELETE FROM counters'); await pool.query('DELETE FROM departments');
  await pool.query("DELETE FROM users WHERE username IN ('op_a','op_b')");
  const dept = (await pool.query(`INSERT INTO departments (name, code, prefix, active) VALUES ('Lab','LAB','L',TRUE) RETURNING id`)).rows[0];
  const cA = (await pool.query(`INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter A', 1, $1, 'active', TRUE, 'op_a') RETURNING id`, [dept.id])).rows[0];
  await pool.query(`INSERT INTO users (username, password, role, counter_id, is_active)
    VALUES ('op_a', $1, 'counter', $2, TRUE)`, [hash, cA.id]);
  await pool.query(`UPDATE system_settings SET is_setup_complete = TRUE, hospital_name = 'Appearance Test Hospital'`);
  await pool.end();
  return cA.id;
}

async function startServer(creds) {
  const child = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_DATABASE: TEST_DB,
      LOCAL_PG_HOST: creds.host,
      LOCAL_PG_PORT: String(creds.port),
      LOCAL_PG_USER: creds.user,
      LOCAL_PG_PASSWORD: creds.password || '',
      JWT_SECRET,
      JWT_REFRESH_SECRET: JWT_SECRET + '-r',
      QMS_SKIP_VOICE: '1',
      QMS_ALLOW_FRONTEND_BUILD_OVERRIDE: '1',
      FRONTEND_BUILD_PATH: path.join(__dirname, '../frontend/build')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 80; i++) {
    try {
      const h = await httpJson('GET', '/api/system/status');
      if (h.status < 500) return child;
    } catch (_) {}
    await sleep(400);
  }
  child.kill();
  throw new Error('server start failed');
}

async function main() {
  if (!fs.existsSync(path.join(__dirname, '../frontend/build/index.html'))) {
    throw new Error('frontend/build missing — run npm run build first');
  }
  fs.mkdirSync(OUT, { recursive: true });
  const creds = getPgCredentials();
  const counterId = await prepare();
  const server = await startServer(creds);

  try {
    const login = await httpJson('POST', '/api/auth/login', {
      username: 'op_a', password: 'OperatorA#Test1', component: 'counter'
    });
    const token = login.body.token || login.body.accessToken;
    const user = login.body.user;

    const browser = await puppeteer.launch({
      headless: true,
      executablePath: findChrome(),
      args: ['--no-sandbox', '--window-size=1440,900']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${BASE}/#/login/counter`, { waitUntil: 'domcontentloaded' });
    // Auth lives in sessionStorage only (localStorage auth keys are purged by authStorage.js)
    await page.evaluate((t, u) => {
      sessionStorage.setItem('token', t);
      sessionStorage.setItem('accessToken', t);
      sessionStorage.setItem('authToken', t);
      sessionStorage.setItem('user', JSON.stringify(u));
      sessionStorage.setItem('component', 'counter');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('loginTime', String(Date.now()));
    }, token, user);

    await page.goto(`${BASE}/#/counter/${counterId}`, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(3000);

    // Ensure light
    await page.evaluate(async (cid) => {
      await fetch('/api/auth/ui-preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (sessionStorage.getItem('accessToken') || localStorage.getItem('accessToken')) },
        body: JSON.stringify({ scope: 'counter', counterId: cid, appearance: 'light' })
      });
    }, counterId);
    await page.reload({ waitUntil: 'networkidle2' });
    await sleep(2000);
    await page.screenshot({ path: path.join(OUT, 'counter_light.png') });
    console.log('📸 counter_light.png');

    // Dark
    await page.evaluate(async (cid) => {
      await fetch('/api/auth/ui-preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (sessionStorage.getItem('accessToken') || localStorage.getItem('accessToken')) },
        body: JSON.stringify({ scope: 'counter', counterId: cid, appearance: 'dark' })
      });
    }, counterId);
    await page.reload({ waitUntil: 'networkidle2' });
    await sleep(2000);
    const appearance = await page.evaluate(() => {
      const root = document.querySelector('.qms-queue-control-root');
      return root ? root.getAttribute('data-qms-appearance') : null;
    });
    console.log('resolved appearance after dark save:', appearance);
    await page.screenshot({ path: path.join(OUT, 'counter_dark.png') });
    console.log('📸 counter_dark.png');

    // Open account menu for control evidence
    await page.click('#btn-counter-logout-menu').catch(() => {});
    await sleep(600);
    await page.screenshot({ path: path.join(OUT, 'counter_dark_appearance_menu.png') });
    console.log('📸 counter_dark_appearance_menu.png');

    // Admin light/dark
    const adminLogin = await httpJson('POST', '/api/auth/login', {
      username: 'admin_appear', password: 'AdminAppear#1', component: 'admin'
    });
    const aToken = adminLogin.body.token || adminLogin.body.accessToken;
    const aUser = adminLogin.body.user;
    await page.evaluate((t, u) => {
      sessionStorage.clear();
      sessionStorage.setItem('token', t);
      sessionStorage.setItem('accessToken', t);
      sessionStorage.setItem('authToken', t);
      sessionStorage.setItem('user', JSON.stringify(u));
      sessionStorage.setItem('component', 'admin');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('loginTime', String(Date.now()));
    }, aToken, aUser);
    await httpJson('PUT', '/api/auth/ui-preferences', { scope: 'admin', appearance: 'light' }, {
      Authorization: `Bearer ${aToken}`
    });
    await page.goto(`${BASE}/#/admin`, { waitUntil: 'networkidle2' });
    await sleep(2000);
    await page.screenshot({ path: path.join(OUT, 'admin_light.png') });
    await httpJson('PUT', '/api/auth/ui-preferences', { scope: 'admin', appearance: 'dark' }, {
      Authorization: `Bearer ${aToken}`
    });
    await page.reload({ waitUntil: 'networkidle2' });
    await sleep(2000);
    await page.screenshot({ path: path.join(OUT, 'admin_dark.png') });
    console.log('📸 admin_light.png / admin_dark.png');

    fs.writeFileSync(path.join(OUT, 'capture_meta.json'), JSON.stringify({
      counterId, appearanceAfterDark: appearance, port: TEST_PORT, db: TEST_DB
    }, null, 2));

    await browser.close();
  } finally {
    server.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
