/**
 * Live (port 5000) Theme & Styling admin UI check.
 * Creates throwaway admin + counter users, verifies preview/confirm without Apply,
 * confirms non-admin cannot apply, then removes the throwaway users.
 * Does not change the saved organization theme or existing credentials.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const puppeteer = require('../backend/node_modules/puppeteer');

const BASE = 'http://127.0.0.1:5000';
const ADMIN_USER = `theme_ui_admin_${Date.now().toString(36)}`;
const OP_USER = `theme_ui_op_${Date.now().toString(36)}`;
const TEMP_PASS = 'ThemeUiCheck#1';
const NOTE = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'backups', 'patient-theme-final-verify.txt');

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
      port: 5000,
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

function track(page) {
  page.setDefaultTimeout(20000);
  const original = page.waitForFunction.bind(page);
  page.waitForFunction = (fn, options = {}, ...args) => original(fn, { polling: 200, ...options }, ...args);
  return page;
}

async function main() {
  const lines = [];
  const log = (m) => { lines.push(m); console.log(m); };
  const creds = getPgCredentials();
  const pool = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: 'hospital_qms'
  });

  let browser = null;
  let adminId = null;
  let opId = null;
  let themeBefore = null;

  try {
    const dbName = (await pool.query('SELECT current_database() AS n')).rows[0].n;
    assert(dbName === 'hospital_qms', `expected hospital_qms, got ${dbName}`);

    const before = await httpJson('GET', '/api/settings');
    themeBefore = before.body.patientCounterScreen || before.body.patient_counter_screen;
    log(`THEME_BEFORE ${JSON.stringify(themeBefore)}`);

    const hash = await bcrypt.hash(TEMP_PASS, 10);
    const adminRow = (await pool.query(
      `INSERT INTO users (username, password, role, is_active)
       VALUES ($1, $2, 'admin', TRUE) RETURNING id`,
      [ADMIN_USER, hash]
    )).rows[0];
    adminId = adminRow.id;

    // Non-admin user without binding an occupied counter (unique active counter_id).
    const opRow = (await pool.query(
      `INSERT INTO users (username, password, role, is_active)
       VALUES ($1, $2, 'reception', TRUE) RETURNING id`,
      [OP_USER, hash]
    )).rows[0];
    opId = opRow.id;
    log(`TEMP_USERS created admin=${ADMIN_USER} reception=${OP_USER}`);

    const adminLogin = await httpJson('POST', '/api/auth/login', {
      username: ADMIN_USER,
      password: TEMP_PASS,
      component: 'admin'
    });
    assert(adminLogin.status === 200 && (adminLogin.body.token || adminLogin.body.accessToken), 'admin login');
    const adminToken = adminLogin.body.token || adminLogin.body.accessToken;

    const opLogin = await httpJson('POST', '/api/auth/login', {
      username: OP_USER,
      password: TEMP_PASS,
      component: 'reception'
    });
    assert(opLogin.status === 200 && (opLogin.body.token || opLogin.body.accessToken), `reception login (${opLogin.status})`);
    const opToken = opLogin.body.token || opLogin.body.accessToken;
    const opAuth = { Authorization: `Bearer ${opToken}` };

    const forbidden = await httpJson(
      'POST',
      '/api/settings/patient-counter-theme/apply',
      { preset: 'green' },
      opAuth
    );
    assert(forbidden.status === 401 || forbidden.status === 403, `non-admin apply blocked (${forbidden.status})`);
    log(`NON_ADMIN_APPLY_BLOCKED status=${forbidden.status}`);

    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: 'new',
      protocolTimeout: 90000,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const page = track(await browser.newPage());
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${BASE}/#/login/admin`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForSelector('input[name="username"], input[type="text"]', { timeout: 20000 });
    await page.type('input[name="username"], input[type="text"]', ADMIN_USER);
    await page.type('input[name="password"], input[type="password"]', TEMP_PASS);
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => {
      const hash = location.hash || '';
      return hash.includes('/admin') && !hash.includes('/login') && /Settings & Maintenance/i.test(document.body.innerText || '');
    }, { timeout: 30000 });

    await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll('button, a')).find((el) => /Settings & Maintenance/i.test(el.textContent || ''));
      if (!button) throw new Error('Settings nav missing');
      button.click();
    });
    await page.waitForFunction(() => /Theme & Styling/i.test(document.body.innerText || ''), { timeout: 20000 });
    await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll('button')).find((el) => /Theme & Styling/i.test(el.textContent || ''));
      if (!button) throw new Error('Theme tab missing');
      button.click();
    });
    await page.waitForSelector('#patient-counter-theme-preview', { timeout: 20000 });
    await page.waitForSelector('#patient-counter-theme-apply', { timeout: 10000 });

    const previewBefore = await page.$eval('#patient-counter-theme-preview .counter-patient-screen', (el) => getComputedStyle(el).backgroundColor);
    log(`PREVIEW_START_BG ${previewBefore}`);

    await page.click('[data-preset="green"]');
    await page.waitForFunction(() => {
      const el = document.querySelector('#patient-counter-theme-preview .counter-patient-screen');
      return el && getComputedStyle(el).backgroundColor === 'rgb(15, 122, 69)';
    }, { timeout: 10000 });
    log('PREVIEW_GREEN_OK');

    await page.click('#patient-counter-theme-apply');
    await page.waitForSelector('#patient-counter-theme-confirm', { timeout: 10000 });
    const dialogText = await page.$eval('.patient-counter-theme-dialog', (el) => el.innerText);
    assert(/Apply this theme to every counter screen/i.test(dialogText), 'confirmation title missing');
    log('CONFIRM_DIALOG_OK');

    // Cancel — do not apply
    await page.evaluate(() => {
      const cancel = Array.from(document.querySelectorAll('.patient-counter-theme-dialog-actions button'))
        .find((el) => /^Cancel$/i.test((el.textContent || '').trim()));
      if (!cancel) throw new Error('Cancel button missing');
      cancel.click();
    });
    await page.waitForFunction(() => !document.getElementById('patient-counter-theme-confirm'), { timeout: 10000 });
    log('CONFIRM_CANCELLED');

    const after = await httpJson('GET', '/api/settings');
    const themeAfter = after.body.patientCounterScreen || after.body.patient_counter_screen;
    assert(JSON.stringify(themeAfter) === JSON.stringify(themeBefore), `theme changed: ${JSON.stringify(themeAfter)}`);
    log(`THEME_UNCHANGED ${JSON.stringify(themeAfter)}`);

    // Record ACL note for the earlier deploy-log write failure (do not change ACLs).
    const deployLog = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'backups', 'patient-theme-deploy-20261016-171432.log');
    let aclNote = 'DEPLOY_LOG_ACL: not checked';
    try {
      fs.appendFileSync(deployLog, `\n# probe ${new Date().toISOString()}\n`);
      aclNote = 'DEPLOY_LOG_ACL: writable unexpectedly';
    } catch (err) {
      aclNote = `DEPLOY_LOG_ACL: append denied as expected (${err.code || err.message}); folder permissions left unchanged. Evidence written to patient-theme-final-verify.txt instead.`;
    }
    log(aclNote);

    fs.writeFileSync(NOTE, lines.join('\n') + '\n', 'utf8');
    log(`NOTE ${NOTE}`);
    log('PASSED');
  } catch (error) {
    console.error('FAILED:', error.message);
    try { fs.writeFileSync(NOTE, lines.concat([`FAILED ${error.message}`]).join('\n') + '\n', 'utf8'); } catch (_) {}
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    try {
      if (opId) await pool.query('DELETE FROM users WHERE id = $1', [opId]);
      if (adminId) await pool.query('DELETE FROM users WHERE id = $1', [adminId]);
      console.log('TEMP_USERS removed');
    } catch (cleanupErr) {
      console.error('cleanup warning:', cleanupErr.message);
    }
    await pool.end().catch(() => {});
  }
}

main();
