/**
 * Isolated Settings UI control verification via Puppeteer.
 * Disposable DB hospital_qms_settings_ui_test on port 5043.
 * Verifies rendered controls, save validation failure, and restart persistence
 * for affected queue/org settings. Does not repeat full persistence matrix.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');
const { getTestDbConfig } = require('../backend/tests/testDbConfig');

const TEST_DB = 'hospital_qms_settings_ui_test';
const TEST_PORT = 5043;
const ARTIFACT = path.join(__dirname, '..', 'scratch', 'settings_controls_ui');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function pgConfig(database) { return getTestDbConfig(database); }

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
      timeout: 30000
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

async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await httpJson('GET', '/api/health');
      if (r.status < 500) return true;
    } catch (_) {}
    await sleep(500);
  }
  return false;
}

async function main() {
  const results = [];
  const pass = (n, d = '') => { results.push({ name: n, status: 'PASS', detail: d }); console.log('  PASS:', n, d); };
  const fail = (n, d) => { results.push({ name: n, status: 'FAIL', detail: String(d) }); console.log('  FAIL:', n, d); };

  fs.mkdirSync(ARTIFACT, { recursive: true });
  console.log('Settings controls UI isolated verify');

  const adminPool = new Pool(pgConfig('postgres'));
  try {
    await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()`, [TEST_DB]);
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await adminPool.end();
  }

  const pool = new Pool(pgConfig(TEST_DB));
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('UiSettings!1', 10);
  await pool.query(
    `INSERT INTO users (username, password, role, is_active, permissions)
     VALUES ('ui_admin', $1, 'admin', TRUE, '{"all":true}'::jsonb)
     ON CONFLICT (username) DO UPDATE SET password=EXCLUDED.password`,
    [hash]
  );
  await pool.query(
    `UPDATE system_settings SET hospital_name='UI Settings Clinic', is_setup_complete=TRUE,
      hospital_tagline='Tagline Before', phone='111', address='Old Address',
      timezone='Asia/Karachi', auto_call=TRUE, sound_notifications=TRUE, display_announcements=TRUE`
  );

  const pg = pgConfig(TEST_DB);
  const server = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    cwd: path.join(__dirname, '../backend'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_HOST: pg.host,
      LOCAL_PG_PORT: String(pg.port),
      LOCAL_PG_USER: pg.user,
      LOCAL_PG_PASSWORD: pg.password,
      LOCAL_PG_DATABASE: TEST_DB,
      QMS_DISABLE_CLOUD_SYNC: '1',
      NODE_ENV: 'test'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let slog = '';
  server.stdout.on('data', (d) => { slog += d.toString(); });
  server.stderr.on('data', (d) => { slog += d.toString(); });

  let browser;
  try {
    assert(await waitHealth(), 'health\n' + slog.slice(-1200));
    pass('ui_server_ready');

    const chrome = findChrome();
    browser = await puppeteer.launch({
      headless: 'new',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-setuid-sandbox', `--window-size=1400,900`]
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1400, height: 900 });

    // Login
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/login`, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('input[type="password"], input[name="password"], #password', { timeout: 30000 });
    const userSel = await page.$('input[name="username"], #username, input[type="text"]');
    const passSel = await page.$('input[type="password"], input[name="password"], #password');
    assert(userSel && passSel, 'login inputs missing');
    await userSel.click({ clickCount: 3 });
    await userSel.type('ui_admin');
    await passSel.click({ clickCount: 3 });
    await passSel.type('UiSettings!1');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !window.location.hash.includes('/login'), { timeout: 30000 });
    pass('ui_admin_login');

    // Open Settings (AdminDashboard uses hash ?tab=settings; SystemSettings uses settingsTab)
    await page.evaluate(() => { sessionStorage.setItem('qms_settings_tab', 'general'); });
    await page.goto(`http://127.0.0.1:${TEST_PORT}/#/admin?tab=settings&settingsTab=general`, {
      waitUntil: 'networkidle2',
      timeout: 60000
    });
    await sleep(1200);

    if (!await page.$('#hospital-name-input')) {
      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button, a, [role="button"], .nav-item, [data-tab]'))
          .find((el) => /Settings\s*&\s*Maintenance|Settings/i.test((el.textContent || '').trim()));
        if (btn) btn.click();
      });
      await sleep(1500);
      await page.evaluate(() => {
        const tab = document.getElementById('tab-btn-general') ||
          Array.from(document.querySelectorAll('[role="tab"], button'))
            .find((el) => /Organization|General/i.test(el.textContent || ''));
        if (tab) tab.click();
      });
    }

    await page.waitForSelector('#hospital-name-input', { timeout: 45000 });
    pass('general_controls_rendered');

    // Save failure: empty name
    await page.$eval('#hospital-name-input', (el) => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.evaluate(() => {
      const save = Array.from(document.querySelectorAll('button'))
        .find((b) => /Save/i.test(b.textContent || ''));
      if (save) save.click();
    });
    await sleep(800);
    const toastText = await page.evaluate(() => document.body.innerText);
    assert(/required|Organization name/i.test(toastText), 'expected save validation toast');
    pass('save_failure_empty_name_toast');

    // Fill valid org fields + timezone
    await page.$eval('#hospital-name-input', (el) => {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.type('#hospital-name-input', 'UI Persist Branch', { delay: 10 });
    if (await page.$('#hospital-tagline-input')) {
      await page.click('#hospital-tagline-input', { clickCount: 3 });
      await page.type('#hospital-tagline-input', 'Rendered Tagline');
    }
    if (await page.$('#hospital-address-input')) {
      await page.click('#hospital-address-input', { clickCount: 3 });
      await page.type('#hospital-address-input', '42 Verify Road');
    }
    if (await page.$('#hospital-timezone-select')) {
      await page.select('#hospital-timezone-select', 'Asia/Dubai');
    }

    // Queue tab toggles
    await page.evaluate(() => {
      const tab = document.getElementById('tab-btn-queue') ||
        Array.from(document.querySelectorAll('[role="tab"], button'))
          .find((el) => /Queue Settings/i.test(el.textContent || ''));
      if (tab) tab.click();
    });
    await sleep(500);
    await page.evaluate(() => {
      const labels = Array.from(document.querySelectorAll('label, .setting-field-label'));
      const auto = labels.find((l) => /Auto-Call/i.test(l.textContent || ''));
      const input = auto?.closest('label, .setting-item-card, .custom-toggle-wrap')?.querySelector('input[type="checkbox"]');
      if (input && input.checked) input.click();
    });
    if (await page.$('#priority-rules-select')) {
      await page.select('#priority-rules-select', 'child,senior,emergency,priority,normal');
    }
    if (await page.$('#counter-queue-limit-input')) {
      await page.click('#counter-queue-limit-input', { clickCount: 3 });
      await page.type('#counter-queue-limit-input', '7');
    }
    pass('queue_controls_interacted');

    await page.evaluate(() => {
      const save = Array.from(document.querySelectorAll('button'))
        .find((b) => /Save/i.test(b.textContent || '') && !b.disabled);
      if (save) save.click();
    });
    await page.waitForFunction(() => /saved|applied|success/i.test(document.body.innerText), { timeout: 20000 });
    await page.screenshot({ path: path.join(ARTIFACT, 'settings_saved.png') });
    pass('settings_save_success_toast');

    const apiAfter = await httpJson('GET', '/api/settings');
    assert(apiAfter.body.hospitalName === 'UI Persist Branch', 'API name ' + apiAfter.body.hospitalName);
    assert((apiAfter.body.timezone || '') === 'Asia/Dubai', 'timezone');
    assert(apiAfter.body.autoCall === false, 'autoCall should be false');
    assert(Number(apiAfter.body.counterScreen?.queueLimit) === 7, 'queueLimit');
    pass('api_matches_rendered_save');

    // Restart backend and confirm persistence
    server.kill('SIGTERM');
    await sleep(1500);
    const server2 = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
      cwd: path.join(__dirname, '../backend'),
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        LOCAL_PG_HOST: pg.host,
        LOCAL_PG_PORT: String(pg.port),
        LOCAL_PG_USER: pg.user,
        LOCAL_PG_PASSWORD: pg.password,
        LOCAL_PG_DATABASE: TEST_DB,
        QMS_DISABLE_CLOUD_SYNC: '1',
        NODE_ENV: 'test'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
      for (let i = 0; i < 60; i++) {
        try {
          const h = await httpJson('GET', '/api/health');
          if (h.status < 500) break;
        } catch (_) {}
        await sleep(500);
      }
      const afterRestart = await httpJson('GET', '/api/settings');
      assert(afterRestart.body.hospitalName === 'UI Persist Branch', 'lost after restart');
      assert(afterRestart.body.autoCall === false, 'autoCall lost');
      assert(Number(afterRestart.body.counterScreen?.queueLimit) === 7, 'queueLimit lost');
      pass('restart_persistence_via_controls');
    } finally {
      try { server2.kill('SIGTERM'); } catch (_) {}
    }
  } catch (err) {
    fail('suite', err.message || err);
    try {
      if (browser) {
        const pages = await browser.pages();
        const p = pages[pages.length - 1];
        if (p) {
          await p.screenshot({ path: path.join(ARTIFACT, 'failure.png'), fullPage: true });
          const dump = await p.evaluate(() => ({
            href: location.href,
            hash: location.hash,
            text: (document.body && document.body.innerText || '').slice(0, 1200)
          }));
          fs.writeFileSync(path.join(ARTIFACT, 'failure_dump.json'), JSON.stringify(dump, null, 2));
        }
      }
    } catch (_) {}
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { server.kill('SIGTERM'); } catch (_) {}
    await sleep(500);
    await pool.end().catch(() => {});
  }

  const summary = {
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    results,
    artifact: ARTIFACT
  };
  fs.writeFileSync(path.join(__dirname, '..', 'SETTINGS_CONTROLS_UI_VERIFY_REPORT.json'), JSON.stringify(summary, null, 2));
  console.log('\nSummary PASS', summary.pass, 'FAIL', summary.fail);
  if (summary.fail) process.exit(1);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
