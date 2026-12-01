/**
 * Isolated verification: organization logo + name on
 * 1) Patient counter screen
 * 2) Counter Queue Control
 * 3) Ticket dispenser
 *
 * Uses a disposable DB. Does not modify production hospital_qms.
 * Confirms graceful no-logo fallback (name only, no broken-image icon).
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const bcrypt = require('../backend/node_modules/bcryptjs');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_org_brand_screens';
const TEST_PORT = 5041;
const ORG_NAME = 'Apex Global Logistics & Services';
const LOGO_REL = '/uploads/logo/verify-org-brand.png';
const SCREENSHOT_DIR = path.join(__dirname, '..', 'scratch', 'org_branding_screenshots');
const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function getCreds() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  return JSON.parse(fs.readFileSync(credPath, 'utf8'));
}

function findChrome() {
  const candidate = path.join(__dirname, '..', 'backend', 'dist', 'puppeteer', 'win64-143.0.7499.40', 'chrome-win64', 'chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  return puppeteer.executablePath();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpJson(method, urlPath, body = null, headers = {}) {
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
      timeout: 30000
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function startTestBackend(creds) {
  return spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_HOST: creds.host || '127.0.0.1',
      LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_DATABASE: TEST_DB,
      LOCAL_PG_USER: creds.user,
      LOCAL_PG_PASSWORD: creds.password || '',
      NODE_ENV: 'test',
      JWT_SECRET: 'org-brand-screens-secret',
      QMS_DISABLE_CLOUD_SYNC: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function waitHealth(maxAttempts = 80) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status === 200 && h.body && h.body.status === 'ok') return h;
    } catch (_) {}
    await sleep(400);
  }
  throw new Error(`Timeout waiting for test backend on port ${TEST_PORT}`);
}

async function inspectBrand(page, { expectLogo }) {
  return page.evaluate((opts) => {
    const text = (document.body ? document.body.innerText : '').toLowerCase();
    const orgLower = String(opts.orgName || '').toLowerCase();
    const imgs = Array.from(document.querySelectorAll('img'));
    const brandImgs = imgs.filter((img) => {
      const cls = `${img.className || ''} ${img.getAttribute('alt') || ''}`;
      const src = img.getAttribute('src') || '';
      return /org-logo|org-brand|hospital-logo|logo/i.test(cls + src) || src.includes('/uploads/logo/');
    });
    const broken = imgs.filter((img) => {
      const src = img.getAttribute('src') || '';
      if (!src || src.startsWith('data:')) return false;
      return img.naturalWidth === 0 && img.complete;
    });
    const visibleBrandImg = brandImgs.find((img) => {
      const style = window.getComputedStyle(img);
      return style.display !== 'none' && style.visibility !== 'hidden' && img.naturalWidth > 0;
    });
    const nameEl = document.querySelector(
      '.counter-patient-org-name, .qms-org-brand-name, .dispenser-hospital-title'
    );
    const nameText = nameEl ? String(nameEl.textContent || '').toLowerCase() : '';
    return {
      hasOrgName: text.includes(orgLower) || nameText.includes(orgLower),
      nameText,
      hasVisibleLogo: Boolean(visibleBrandImg),
      brokenCount: broken.length,
      logoSrc: visibleBrandImg ? visibleBrandImg.getAttribute('src') : null,
      expectLogo: opts.expectLogo
    };
  }, { orgName: ORG_NAME, expectLogo });
}

async function run() {
  console.log('='.repeat(72));
  console.log('ORG BRANDING — THREE SCREEN ISOLATED VERIFICATION');
  console.log('='.repeat(72));

  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const creds = getCreds();
  const prodPool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'hospital_qms'
  });
  prodPool.on('error', () => {});

  const prodBefore = (await prodPool.query(
    'SELECT hospital_name, hospital_logo FROM system_settings LIMIT 1'
  )).rows[0];
  const prodUsersBefore = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
  console.log(`Production baseline: name="${prodBefore?.hospital_name}", users=${prodUsersBefore}`);

  const adminClient = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'postgres'
  });
  adminClient.on('error', () => {});

  let backendProc = null;
  let browser = null;
  const results = [];
  const record = (name, passed, detail) => {
    results.push({ name, passed, detail });
    console.log(`  ${passed ? 'PASS' : 'FAIL'}: ${name} — ${detail}`);
  };

  try {
    console.log('\n--- 1. Isolated DB ---');
    await adminClient.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`
    );
    await adminClient.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminClient.query(`CREATE DATABASE ${TEST_DB}`);
    await adminClient.end();

    const testPool = new Pool({
      host: creds.host || '127.0.0.1',
      port: creds.port || 5433,
      user: creds.user,
      password: creds.password,
      database: TEST_DB
    });
    testPool.on('error', () => {});

    const migrator = new Migrator(testPool);
    const mig = await migrator.migrate();
    console.log(`  Applied ${mig.applied.length} migrations`);

    const logoDir = path.join(__dirname, '..', 'backend', 'uploads', 'logo');
    fs.mkdirSync(logoDir, { recursive: true });
    const logoFile = path.join(logoDir, 'verify-org-brand.png');
    fs.writeFileSync(logoFile, MINIMAL_PNG);

    const branchUuid = crypto.randomUUID();
    await testPool.query(`
      UPDATE system_settings
      SET hospital_name = $1,
          hospital_logo = $2,
          is_setup_complete = TRUE,
          branch_uuid = $3
    `, [ORG_NAME, LOGO_REL, branchUuid]);

    const deptRes = await testPool.query(`
      INSERT INTO departments (name, code, prefix, estimated_wait_time, active, current_sequence)
      VALUES ('Brand Desk', 'BRD', 'B', 10, TRUE, 1)
      RETURNING id
    `);
    const deptId = deptRes.rows[0].id;

    const counterRes = await testPool.query(`
      INSERT INTO counters (counter_number, name, department_id, status, enabled, is_deleted)
      VALUES (1, 'Counter 1', $1, 'active', TRUE, FALSE)
      RETURNING id
    `, [deptId]);
    const counterId = counterRes.rows[0].id;

    const dispRes = await testPool.query(`
      INSERT INTO dispensers (dispenser_id, name, enabled, is_deleted)
      VALUES ('BRAND-DISP', 'Brand Kiosk', TRUE, FALSE)
      RETURNING id
    `);
    const dispId = dispRes.rows[0].id;
    await testPool.query(`
      INSERT INTO dispenser_departments (dispenser_id, department_id, sort_order)
      VALUES ($1, $2, 1)
    `, [dispId, deptId]);

    const hashedPassword = await bcrypt.hash('BrandVerify#2026', 10);
    const adminUserRes = await testPool.query(`
      INSERT INTO users (username, password, role, is_active, is_deleted, permissions)
      VALUES ('brandadmin', $1, 'admin', TRUE, FALSE, $2)
      RETURNING id, username, role
    `, [hashedPassword, JSON.stringify({
      canGenerateTickets: true, canCallTokens: true, canManageCounters: true, canViewReports: true,
      canManageUsers: true, canManageSettings: true, token_version: 1,
      token_valid_after: Math.floor(Date.now() / 1000)
    })]);
    const adminUser = adminUserRes.rows[0];
    await testPool.end();

    console.log('\n--- 2. Start backend ---');
    backendProc = startTestBackend(creds);
    await waitHealth();

    const settingsRes = await httpJson('GET', '/api/settings');
    record(
      'SETTINGS_API',
      settingsRes.body?.hospitalName === ORG_NAME && String(settingsRes.body?.hospitalLogo || '').includes('verify-org-brand'),
      `name=${settingsRes.body?.hospitalName} logo=${settingsRes.body?.hospitalLogo}`
    );

    const unauthUpload = await new Promise((resolve) => {
      const boundary = '----BrandBoundary';
      const body = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="logo"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n` +
        MINIMAL_PNG.toString('binary') +
        `\r\n--${boundary}--\r\n`,
        'binary'
      );
      const req = http.request({
        hostname: '127.0.0.1',
        port: TEST_PORT,
        path: '/api/settings/upload-logo',
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length
        },
        timeout: 10000
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      });
      req.on('error', (e) => resolve({ status: 0, body: e.message }));
      req.write(body);
      req.end();
    });
    record(
      'UPLOAD_ADMIN_ONLY',
      unauthUpload.status === 401 || unauthUpload.status === 403,
      `status=${unauthUpload.status}`
    );

    const loginRes = await httpJson('POST', '/api/auth/login', {
      username: 'brandadmin',
      password: 'BrandVerify#2026',
      component: 'admin'
    });
    const authToken = loginRes.body.accessToken || loginRes.body.token;
    record('ADMIN_LOGIN', Boolean(authToken), `status=${loginRes.status}`);

    console.log('\n--- 3. Browser screens ---');
    browser = await puppeteer.launch({
      headless: true,
      executablePath: findChrome(),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1440,900']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    // Patient counter
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/waiting/counter/${counterId}`, {
      waitUntil: 'networkidle0',
      timeout: 45000
    });
    await sleep(2000);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01_patient_counter.png') });
    let brand = await inspectBrand(page, { expectLogo: true });
    record('PATIENT_COUNTER_NAME', brand.hasOrgName, `hasName=${brand.hasOrgName} nameText=${brand.nameText}`);
    record('PATIENT_COUNTER_LOGO', brand.hasVisibleLogo, `src=${brand.logoSrc}`);
    record('PATIENT_COUNTER_NO_BROKEN', brand.brokenCount === 0, `broken=${brand.brokenCount}`);

    // Queue Control (auth)
    await page.evaluate((tok, usr) => {
      sessionStorage.setItem('token', tok);
      sessionStorage.setItem('accessToken', tok);
      sessionStorage.setItem('authToken', tok);
      sessionStorage.setItem('user', JSON.stringify(usr));
      sessionStorage.setItem('component', 'admin');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('loginTime', String(Date.now()));
    }, authToken, adminUser);

    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/counter/${counterId}`, {
      waitUntil: 'networkidle0',
      timeout: 45000
    });
    await sleep(2500);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02_queue_control.png') });
    brand = await inspectBrand(page, { expectLogo: true });
    record('QUEUE_CONTROL_NAME', brand.hasOrgName, `hasName=${brand.hasOrgName}`);
    record('QUEUE_CONTROL_LOGO', brand.hasVisibleLogo, `src=${brand.logoSrc}`);
    record('QUEUE_CONTROL_NO_BROKEN', brand.brokenCount === 0, `broken=${brand.brokenCount}`);

    // Dispenser
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/dispenser/BRAND-DISP`, {
      waitUntil: 'networkidle0',
      timeout: 45000
    });
    await sleep(2500);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03_dispenser.png') });
    brand = await inspectBrand(page, { expectLogo: true });
    record('DISPENSER_NAME', brand.hasOrgName, `hasName=${brand.hasOrgName}`);
    record('DISPENSER_LOGO', brand.hasVisibleLogo, `src=${brand.logoSrc}`);
    record('DISPENSER_NO_BROKEN', brand.brokenCount === 0, `broken=${brand.brokenCount}`);

    // No-logo fallback on patient counter (hard reload so SettingsProvider re-fetches)
    const clearPool = new Pool({
      host: creds.host || '127.0.0.1',
      port: creds.port || 5433,
      user: creds.user,
      password: creds.password,
      database: TEST_DB
    });
    await clearPool.query(`UPDATE system_settings SET hospital_logo = ''`);
    await clearPool.end();

    await page.goto(`http://127.0.0.1:${TEST_PORT}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.evaluate(() => {
      try { localStorage.removeItem('hospitalSettings'); } catch (_) {}
    });
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/waiting/counter/${counterId}`, {
      waitUntil: 'networkidle0',
      timeout: 45000
    });
    await page.reload({ waitUntil: 'networkidle0', timeout: 45000 });
    await sleep(2500);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04_patient_counter_no_logo.png') });
    brand = await inspectBrand(page, { expectLogo: false });
    record('NO_LOGO_SHOWS_NAME', brand.hasOrgName, `hasName=${brand.hasOrgName} nameText=${brand.nameText}`);
    record('NO_LOGO_HIDES_IMG', !brand.hasVisibleLogo, `hasLogo=${brand.hasVisibleLogo} src=${brand.logoSrc}`);
    record('NO_LOGO_NO_BROKEN', brand.brokenCount === 0, `broken=${brand.brokenCount}`);

    // Production untouched
    const prodAfter = (await prodPool.query(
      'SELECT hospital_name, hospital_logo FROM system_settings LIMIT 1'
    )).rows[0];
    const prodUsersAfter = (await prodPool.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
    record(
      'PROD_UNTOUCHED',
      prodAfter?.hospital_name === prodBefore?.hospital_name &&
        prodAfter?.hospital_logo === prodBefore?.hospital_logo &&
        prodUsersAfter === prodUsersBefore,
      `name=${prodAfter?.hospital_name} users=${prodUsersAfter}`
    );
  } finally {
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
    if (backendProc) {
      try { backendProc.kill(); } catch (_) {}
    }
    try { await prodPool.end(); } catch (_) {}
  }

  const failed = results.filter((r) => !r.passed);
  console.log('\n' + '='.repeat(72));
  console.log(`RESULT: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    failed.forEach((f) => console.log(`  FAIL ${f.name}: ${f.detail}`));
    process.exitCode = 1;
  } else {
    console.log('All branding checks passed. Screenshots in scratch/org_branding_screenshots');
  }
}

run().catch((err) => {
  console.error('FATAL:', err);
  process.exitCode = 1;
});
