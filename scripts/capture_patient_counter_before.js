/**
 * Capture BEFORE screenshots of patient counter screen (stacked layout).
 * Isolated DB only — does not touch hospital_qms or rebuild installer.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_patient_counter_layout_test';
const TEST_PORT = 5027;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'patient_counter_layout_verify');
const ORG_NAME = 'Apex Community Clinic Layout Verify';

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
  await pool.query(`UPDATE system_settings SET hospital_name = $1, is_setup_complete = TRUE`, [ORG_NAME]);
  await pool.query('DELETE FROM tickets');
  await pool.query(`DELETE FROM users WHERE role = 'counter'`);
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM departments');

  const dept = (await pool.query(
    `INSERT INTO departments (name, code, prefix, active) VALUES ('OPD Layout','OPDL','L',TRUE) RETURNING id`
  )).rows[0];
  const passA = 'LayoutCntA#1';
  const hashA = await bcrypt.hash(passA, 10);
  const counterA = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Consultation Room 3', 3, $1, 'active', TRUE, 'layout_cnt_a')
    RETURNING id
  `, [dept.id])).rows[0];
  await pool.query(
    `INSERT INTO users (username, password, role, counter_id, is_active)
     VALUES ('layout_cnt_a', $1, 'counter', $2, TRUE)`,
    [hashA, counterA.id]
  );
  return { pool, dept, counterA, passA };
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
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const r = await httpJson('GET', '/api/health');
      if (r.status === 200) return { proc };
    } catch (_) {}
  }
  throw new Error('backend not ready');
}

async function main() {
  if (!fs.existsSync(ARTIFACT)) fs.mkdirSync(ARTIFACT, { recursive: true });
  let info = null;
  let backend = null;
  let browser = null;
  try {
    info = await prepareDb();
    backend = await startBackend();

    const adminLogin = await httpJson('POST', '/api/auth/login', {
      username: 'admin', password: 'admin123', component: 'admin'
    });
    const adminAuth = { Authorization: `Bearer ${adminLogin.body.token || adminLogin.body.accessToken}` };
    const opLogin = await httpJson('POST', '/api/auth/login', {
      username: 'layout_cnt_a', password: info.passA, component: 'counter'
    });
    const authA = { Authorization: `Bearer ${opLogin.body.token || opLogin.body.accessToken}` };

    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1280,800']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${BASE}/#/waiting/counter/${info.counterA.id}`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('.counter-patient-screen', { timeout: 20000 });
    await sleep(1800);
    await page.screenshot({ path: path.join(ARTIFACT, 'before_idle.png') });

    await httpJson('POST', '/api/tickets/generate', { departmentId: info.dept.id, priority: 'normal' }, adminAuth);
    await httpJson('POST', `/api/counters/${info.counterA.id}/call-next`, {}, authA);
    await sleep(1200);
    await page.screenshot({ path: path.join(ARTIFACT, 'before_call.png') });

    const meta = await page.evaluate(() => ({
      hasOrg: !!document.querySelector('.counter-patient-org-name'),
      label: document.querySelector('.counter-patient-label')?.textContent?.trim(),
      ticket: document.querySelector('.counter-patient-ticket')?.textContent?.trim(),
      paneCount: document.querySelectorAll('.counter-patient-pane').length
    }));
    fs.writeFileSync(path.join(ARTIFACT, 'before_meta.json'), JSON.stringify(meta, null, 2));
    console.log('BEFORE captured:', meta);
    console.log('Artifacts:', ARTIFACT);
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (backend?.proc) backend.proc.kill(); } catch (_) {}
    try { if (info?.pool) await info.pool.end(); } catch (_) {}
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
