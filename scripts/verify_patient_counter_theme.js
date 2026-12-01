/**
 * Isolated verification for the organization patient counter-screen theme.
 * Database hospital_qms_patient_counter_theme_test, port 5038.
 * Never uses hospital_qms or the installed service. Does not rebuild the installer.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_patient_counter_theme_test';
const TEST_PORT = 5038;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const ORG = 'Northwind Clinic Theme Verify';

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
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout ' + method + ' ' + urlPath)); });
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

function pgConfig(database) {
  const creds = getPgCredentials();
  return {
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database
  };
}

async function prepareDb() {
  const admin = new Pool(pgConfig('postgres'));
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  const pool = new Pool(pgConfig(TEST_DB));
  const guard = await pool.query('SELECT current_database() AS n');
  assert(guard.rows[0].n === TEST_DB && guard.rows[0].n !== 'hospital_qms', 'isolated database guard');
  await new Migrator(pool).migrate();
  const adminHash = await bcrypt.hash('admin123', 10);
  const opHash = await bcrypt.hash('OpTheme#1', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, role = 'admin', is_active = TRUE
  `, [adminHash]);
  await pool.query('DELETE FROM tickets');
  await pool.query(`DELETE FROM users WHERE role <> 'admin'`);
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM displays');
  await pool.query('DELETE FROM departments');
  await pool.query(
    `UPDATE system_settings SET hospital_name = $1, address = $2, is_setup_complete = TRUE`,
    [ORG, 'Annex Wing']
  );
  const dept = (await pool.query(
    `INSERT INTO departments (name, code, prefix, active) VALUES ('Theme OPD','TOPD','P',TRUE) RETURNING id`
  )).rows[0];
  const north = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username, waiting_screen_settings)
    VALUES ('Desk North', 1, $1, 'active', TRUE, 'theme_cnt_n', '{"colorTheme":"navy"}'::jsonb)
    RETURNING id
  `, [dept.id])).rows[0];
  const south = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username, waiting_screen_settings)
    VALUES ('Desk South', 2, $1, 'active', TRUE, 'theme_cnt_s', '{"colorTheme":"light","showClock":true}'::jsonb)
    RETURNING id
  `, [dept.id])).rows[0];
  await pool.query(
    `INSERT INTO users (username, password, role, counter_id, is_active) VALUES
      ('theme_cnt_n', $1, 'counter', $2, TRUE),
      ('theme_cnt_s', $1, 'counter', $3, TRUE)`,
    [opHash, north.id, south.id]
  );
  await pool.end();
  return { deptId: dept.id, northId: north.id, southId: south.id };
}

function startBackend() {
  const child = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_DATABASE: TEST_DB,
      QMS_DISABLE_CLOUD_SYNC: '1',
      NODE_ENV: 'test'
    },
    cwd: path.join(__dirname, '../backend'),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  child._log = () => log;
  return child;
}

async function waitReady(child) {
  for (let i = 0; i < 90; i += 1) {
    await sleep(500);
    const log = child._log();
    const booted = log.includes('ready for fast printing') || log.includes('Browser pre-launch failed') || log.includes('Puppeteer launch failed');
    if (!booted) continue;
    try {
      const health = await httpJson('GET', '/api/health');
      if (health.status === 200) return;
    } catch (_) {}
  }
  throw new Error('backend not ready\n' + child._log().slice(-2000));
}

async function stopBackend(child) {
  if (!child || child.killed) return;
  child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 4000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function login(username, password, component) {
  const result = await httpJson('POST', '/api/auth/login', { username, password, component });
  return { status: result.status, token: result.body?.token || result.body?.accessToken || null, body: result.body };
}

async function readScreen(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.counter-patient-screen');
    const panes = Array.from(document.querySelectorAll('.counter-patient-pane'));
    const style = root ? getComputedStyle(root) : null;
    const label = document.querySelector('.counter-patient-label');
    const boxes = panes.map((pane) => {
      const box = pane.getBoundingClientRect();
      return { w: Math.round(box.width), h: Math.round(box.height), x: Math.round(box.x) };
    });
    return {
      theme: root?.getAttribute('data-patient-theme') || '',
      source: root?.getAttribute('data-patient-theme-source') || '',
      appearance: root?.getAttribute('data-qms-appearance') || '',
      noAudio: root?.getAttribute('data-no-audio'),
      audios: document.querySelectorAll('audio,video').length,
      bg: style ? style.backgroundColor : '',
      color: style ? style.color : '',
      org: document.querySelector('.counter-patient-org-name')?.textContent?.trim() || '',
      captions: Array.from(document.querySelectorAll('.counter-patient-pane-caption')).map((el) => el.textContent.trim()),
      label: label?.textContent?.trim() || '',
      ticket: document.querySelector('.counter-patient-ticket')?.textContent?.trim() || '',
      attention: root?.getAttribute('data-attention'),
      pulse: document.querySelector('.counter-patient-ticket')?.classList.contains('is-attention')
        || document.querySelector('.counter-patient-ticket')?.classList.contains('is-attention-static'),
      fit: document.querySelector('.counter-patient-fit-btn')?.getAttribute('aria-label') || '',
      columns: getComputedStyle(document.querySelector('.counter-patient-stage') || document.body).gridTemplateColumns,
      boxes,
      overflow: document.documentElement.scrollHeight > window.innerHeight + 2
    };
  });
}

function track(page) {
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(30000);
  const original = page.waitForFunction.bind(page);
  page.waitForFunction = (fn, options = {}, ...args) => original(fn, { polling: 200, ...options }, ...args);
  return page;
}

async function waitTheme(page, theme, timeout = 20000) {
  try {
    await page.waitForFunction((expected) => {
      return document.querySelector('.counter-patient-screen')?.getAttribute('data-patient-theme') === expected;
    }, { timeout }, theme);
  } catch (error) {
    const snap = await page.evaluate(() => ({
      theme: document.querySelector('.counter-patient-screen')?.getAttribute('data-patient-theme') || null,
      source: document.querySelector('.counter-patient-screen')?.getAttribute('data-patient-theme-source') || null,
      text: (document.body?.innerText || '').slice(0, 180)
    }));
    throw new Error(`${error.message} page=${JSON.stringify(snap)}`);
  }
}

async function openCounter(page, id, theme) {
  page.on('pageerror', (err) => console.log('  PAGEERROR', err.message));
  await page.goto(`${BASE}/#/waiting/counter/${id}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  try {
    await page.waitForFunction((expected) => {
      const root = document.querySelector('.counter-patient-screen');
      const label = document.querySelector('.counter-patient-label');
      return Boolean(root && label && root.getAttribute('data-patient-theme') === expected);
    }, { timeout: 30000 }, theme);
  } catch (error) {
    const snap = await page.evaluate(() => ({
      text: (document.body?.innerText || '').slice(0, 400),
      theme: document.querySelector('.counter-patient-screen')?.getAttribute('data-patient-theme') || null,
      source: document.querySelector('.counter-patient-screen')?.getAttribute('data-patient-theme-source') || null
    }));
    throw new Error(`${error.message} page=${JSON.stringify(snap)}`);
  }
}

async function main() {
  const passed = [];
  const pass = (message) => { passed.push(message); console.log('  ✅', message); };
  let backend = null;
  let browser = null;
  try {
    const paletteMod = await import(pathToFileURL(path.join(__dirname, '../frontend/src/utils/patientCounterTheme.js')).href);
    const gray = paletteMod.readableCustomPalette('#808080');
    assert(gray.contrast >= 4.5, `gray contrast ${gray.contrast}`);
    assert(gray.textColor === '#ffffff' || gray.textColor === '#0f172a', 'gray text is black or white');
    const yellow = paletteMod.readableCustomPalette('#ffff00');
    assert(yellow.contrast >= 4.5 && yellow.textColor === '#0f172a', 'yellow uses dark text');
    pass('Custom colors keep at least 4.5:1 text contrast');

    console.log('\n[1] Isolated database and backend');
    const seeded = await prepareDb();
    backend = startBackend();
    await waitReady(backend);
    pass(`Backend on ${TEST_PORT} using ${TEST_DB}`);

    const anon = await httpJson('POST', '/api/settings/patient-counter-theme/apply', { preset: 'green' });
    assert(anon.status === 401 || anon.status === 403, `anonymous apply rejected (${anon.status})`);
    const admin = await login('admin', 'admin123', 'admin');
    assert(admin.status === 200 && admin.token, 'admin login');
    const auth = { Authorization: `Bearer ${admin.token}` };
    const before = await httpJson('GET', '/api/settings');
    const themesBefore = JSON.stringify(before.body.themes);
    const waitingBefore = JSON.stringify(before.body.waitingScreen || before.body.waiting_screen);
    const storedTheme = before.body.patientCounterScreen || before.body.patient_counter_screen;
    const themeObj = typeof storedTheme === 'string' ? JSON.parse(storedTheme) : (storedTheme || {});
    assert(themeObj.preset === 'blue', `default organization theme is blue (${JSON.stringify(storedTheme)})`);

    const bad = await httpJson('POST', '/api/settings/patient-counter-theme/apply', { preset: 'custom', customColor: 'red' }, auth);
    assert(bad.status === 400, 'invalid custom color rejected');
    const northPub = await httpJson('GET', `/api/counters/${seeded.northId}`);
    const southPub = await httpJson('GET', `/api/counters/${seeded.southId}`);
    assert(northPub.body.colorTheme === 'navy', 'north override remains navy');
    assert(southPub.body.colorTheme === 'light', 'south override remains light');
    pass('Invalid theme rejected; existing per-counter overrides kept');

    const display = await httpJson('POST', '/api/displays', {
      displayId: 'WAIT-THEME-KEEP',
      name: 'Lobby Keep',
      type: 'waiting',
      settings: { colorTheme: 'dark', showAds: true, soundNotifications: true, layout: 'standard' }
    }, auth);
    assert(display.status === 200 || display.status === 201, `display created (${display.status})`);
    const operator = await login('theme_cnt_n', 'OpTheme#1', 'counter');
    assert(operator.status === 200 && operator.token, 'operator login');
    const opAuth = { Authorization: `Bearer ${operator.token}` };
    const pref = await httpJson('PUT', '/api/auth/ui-preferences', {
      scope: 'counter',
      counterId: seeded.northId,
      appearance: 'dark'
    }, opAuth);
    assert(pref.status === 200, 'operator console theme saved');

    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: 'new',
      protocolTimeout: 90000,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const northPage = track(await browser.newPage());
    const southPage = track(await browser.newPage());
    await northPage.setViewport({ width: 1280, height: 800 });
    await southPage.setViewport({ width: 1280, height: 800 });
    await openCounter(northPage, seeded.northId, 'navy');
    await openCounter(southPage, seeded.southId, 'light');
    const northBefore = await readScreen(northPage);
    const southBefore = await readScreen(southPage);
    assert(northBefore.source === 'counter' && northBefore.bg === 'rgb(7, 21, 37)', `north stays navy ${northBefore.bg}`);
    assert(southBefore.source === 'counter' && southBefore.bg === 'rgb(248, 250, 252)', `south stays light ${southBefore.bg}`);
    assert(northBefore.org === ORG && southBefore.org === ORG, 'organization header preserved');
    assert(northBefore.captions.join('|') === 'COUNTER|NOW SERVING', 'captions preserved');
    assert(northBefore.noAudio === 'true' && northBefore.audios === 0, 'north silent');
    pass('Two counters keep their own themes before apply');

    console.log('\n[2] Admin preview and confirmed apply');
    const adminPage = track(await browser.newPage());
    await adminPage.setViewport({ width: 1440, height: 900 });
    await adminPage.goto(`${BASE}/#/login/admin`, { waitUntil: 'load', timeout: 30000 });
    await adminPage.waitForSelector('input[name="username"]', { timeout: 20000 });
    await adminPage.type('input[name="username"]', 'admin');
    await adminPage.type('input[name="password"]', 'admin123');
    await adminPage.click('button[type="submit"]');
    await adminPage.waitForFunction(() => {
      const hash = location.hash || '';
      return hash.includes('/admin') && !hash.includes('/login') && /Settings & Maintenance/i.test(document.body.innerText || '');
    }, { timeout: 20000 });
    const openedSettings = await adminPage.evaluate(() => {
      const button = Array.from(document.querySelectorAll('button, a')).find((el) => /Settings & Maintenance/i.test(el.textContent || ''));
      if (!button) return false;
      button.click();
      return true;
    });
    assert(openedSettings, 'settings navigation found');
    await adminPage.waitForFunction(() => /Theme & Styling/i.test(document.body.innerText), { timeout: 20000 });
    await adminPage.evaluate(() => {
      const button = Array.from(document.querySelectorAll('button')).find((el) => /Theme & Styling/i.test(el.textContent || ''));
      if (button) button.click();
    });
    await adminPage.waitForSelector('#patient-counter-theme-preview', { timeout: 20000 });
    await adminPage.waitForFunction(() => /Desk North/.test(document.body.innerText) && /Desk South/.test(document.body.innerText), { timeout: 20000 });
    const previewBefore = await adminPage.$eval('#patient-counter-theme-preview .counter-patient-screen', (el) => getComputedStyle(el).backgroundColor);
    assert(previewBefore === 'rgb(42, 98, 214)', `preview starts on blue ${previewBefore}`);
    await adminPage.click('[data-preset="green"]');
    await adminPage.waitForFunction(() => {
      const el = document.querySelector('#patient-counter-theme-preview .counter-patient-screen');
      return el && getComputedStyle(el).backgroundColor === 'rgb(15, 122, 69)';
    }, { timeout: 10000 });
    const stillSplit = await readScreen(northPage);
    assert(stillSplit.theme === 'navy', 'preview does not change live screens');
    pass('Preview shows Green while live overrides stay in place');

    await adminPage.click('#patient-counter-theme-apply');
    await adminPage.waitForSelector('#patient-counter-theme-confirm', { timeout: 10000 });
    const dialogText = await adminPage.$eval('.patient-counter-theme-dialog', (el) => el.innerText);
    assert(/Desk North/.test(dialogText) && /Navy/.test(dialogText), 'confirmation names the navy override');
    assert(/Desk South/.test(dialogText) && /Light/.test(dialogText), 'confirmation names the light override');
    await adminPage.click('#patient-counter-theme-confirm');
    await northPage.waitForFunction(() => document.querySelector('.counter-patient-screen')?.getAttribute('data-patient-theme') === 'green', { timeout: 15000 });
    await southPage.waitForFunction(() => document.querySelector('.counter-patient-screen')?.getAttribute('data-patient-theme') === 'green', { timeout: 15000 });
    const northLive = await readScreen(northPage);
    const southLive = await readScreen(southPage);
    assert(northLive.source === 'organization' && southLive.source === 'organization', 'both screens follow the organization theme');
    assert(northLive.bg === 'rgb(15, 122, 69)' && southLive.bg === 'rgb(15, 122, 69)', `both screens share green (${northLive.bg}, ${southLive.bg})`);
    assert(northLive.boxes.length === 2 && Math.abs(northLive.boxes[0].w - northLive.boxes[1].w) <= 2, 'equal panels remain');
    assert(northLive.captions.join('|') === 'COUNTER|NOW SERVING', 'captions remain');
    assert(northLive.fit.includes('Fit to Screen') && northLive.noAudio === 'true' && northLive.audios === 0, 'fullscreen control and silence remain');
    assert(northLive.org === ORG && !northLive.overflow, 'header remains and the page does not scroll');
    pass('Apply updates both connected screens without a reload');
    await adminPage.waitForFunction(() => !document.getElementById('patient-counter-theme-confirm'), { timeout: 15000 });

    await northPage.reload({ waitUntil: 'load' });
    await southPage.reload({ waitUntil: 'load' });
    await waitTheme(northPage, 'green', 30000);
    await waitTheme(southPage, 'green', 30000);
    pass('Green theme remains after reload');

    const created = await httpJson('POST', '/api/counters', {
      counterNumber: 3,
      name: 'Desk East',
      department: seeded.deptId,
      username: 'theme_cnt_e'
    }, auth);
    assert(created.status === 201 || created.status === 200, `new counter created (${created.status})`);
    const eastId = created.body.counter?.id || created.body.counter?._id;
    assert(eastId, 'new counter id');
    assert(!created.body.counter.colorTheme, 'new counter has no individual theme');
    const eastPage = track(await browser.newPage());
    await eastPage.setViewport({ width: 1280, height: 800 });
    await openCounter(eastPage, eastId, 'green');
    const east = await readScreen(eastPage);
    assert(east.source === 'organization' && east.bg === 'rgb(15, 122, 69)', 'new counter uses the organization theme');
    pass('A counter created after apply uses the saved theme');

    console.log('\n[3] Custom color, restart, and untouched areas');
    await adminPage.evaluate(() => {
      const button = document.querySelector('[data-preset="custom"]');
      if (!button) throw new Error('custom preset missing');
      button.click();
    });
    await adminPage.waitForSelector('#patient-counter-brand-hex', { timeout: 10000 });
    await adminPage.evaluate(() => {
      const el = document.querySelector('#patient-counter-brand-hex');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '#808080');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await adminPage.waitForFunction((bg) => {
      const el = document.querySelector('#patient-counter-theme-preview .counter-patient-screen');
      return el && getComputedStyle(el).backgroundColor.replace(/\s/g, '') === bg;
    }, { timeout: 10000 }, gray.backgroundColor.replace(/#(..)(..)(..)/, (_, r, g, b) => `rgb(${parseInt(r, 16)},${parseInt(g, 16)},${parseInt(b, 16)})`));
    const applyReady = await adminPage.evaluate(() => {
      const button = document.querySelector('#patient-counter-theme-apply');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    });
    assert(applyReady, 'custom apply button is enabled');
    await adminPage.waitForSelector('#patient-counter-theme-confirm');
    await adminPage.evaluate(() => document.querySelector('#patient-counter-theme-confirm').click());
    const expectedBg = gray.backgroundColor.replace(/#(..)(..)(..)/, (_, r, g, b) => `rgb(${parseInt(r, 16)}, ${parseInt(g, 16)}, ${parseInt(b, 16)})`);
    const expectedFg = gray.textColor.replace(/#(..)(..)(..)/, (_, r, g, b) => `rgb(${parseInt(r, 16)}, ${parseInt(g, 16)}, ${parseInt(b, 16)})`);
    await northPage.waitForFunction((bg) => getComputedStyle(document.querySelector('.counter-patient-screen')).backgroundColor.replace(/\s/g, '') === bg.replace(/\s/g, ''), { timeout: 15000 }, expectedBg);
    await southPage.waitForFunction((bg) => getComputedStyle(document.querySelector('.counter-patient-screen')).backgroundColor.replace(/\s/g, '') === bg.replace(/\s/g, ''), { timeout: 15000 }, expectedBg);
    const customNorth = await readScreen(northPage);
    assert(customNorth.color === expectedFg, `readable text ${customNorth.color} expected ${expectedFg}`);
    assert(customNorth.theme === 'custom' && customNorth.source === 'organization', 'custom theme is organization-wide');
    pass(`Custom gray is shown as ${gray.backgroundColor} with ${gray.textColor} text`);

    const gen = await httpJson('POST', '/api/tickets/generate', { departmentId: seeded.deptId, priority: 'normal' }, auth);
    assert(gen.status < 300, 'ticket generated');
    const call = await httpJson('POST', `/api/counters/${seeded.northId}/call-next`, {}, opAuth);
    assert(call.status < 300, `call-next ${call.status}`);
    const called = call.body.ticket?.ticketNumber || call.body.ticket?.ticket_number;
    await northPage.waitForFunction((num) => {
      const ticket = document.querySelector('.counter-patient-ticket');
      const root = document.querySelector('.counter-patient-screen');
      return ticket && ticket.textContent.trim() === num && root?.getAttribute('data-attention') === 'true';
    }, { timeout: 15000 }, String(called));
    const calledUi = await readScreen(northPage);
    assert(/^P0\d+$/.test(String(called)), `ticket keeps prefix ${called}`);
    assert(calledUi.pulse && calledUi.audios === 0, 'blink remains silent');
    const southUntouched = await readScreen(southPage);
    assert(southUntouched.ticket === '—', 'the other counter does not show this ticket');
    pass('Call blink, prefix, and counter isolation still work');

    for (const page of [northPage, southPage, eastPage, adminPage]) {
      await page.setOfflineMode(true);
    }
    await stopBackend(backend);
    await sleep(1500);
    backend = startBackend();
    await waitReady(backend);
    for (const page of [northPage, southPage, eastPage, adminPage]) {
      await page.setOfflineMode(false);
    }
    await northPage.reload({ waitUntil: 'domcontentloaded' });
    await waitTheme(northPage, 'custom', 40000);
    await northPage.waitForFunction((bg) => {
      const root = document.querySelector('.counter-patient-screen');
      if (!root) return false;
      return getComputedStyle(root).backgroundColor.replace(/\s/g, '') === String(bg).replace(/\s/g, '');
    }, { timeout: 20000 }, expectedBg);
    const afterRestart = await httpJson('GET', '/api/settings');
    const stored = afterRestart.body.patientCounterScreen || afterRestart.body.patient_counter_screen;
    assert(stored.preset === 'custom' && stored.customColor === '#808080', 'custom theme persisted');
    assert(JSON.stringify(afterRestart.body.themes) === themesBefore, 'admin/operator brand themes unchanged');
    assert(JSON.stringify(afterRestart.body.waitingScreen || afterRestart.body.waiting_screen) === waitingBefore, 'waiting display settings unchanged');
    const displayAfter = await httpJson('GET', '/api/displays/WAIT-THEME-KEEP');
    assert(displayAfter.body.display.settings.colorTheme === 'dark', 'waiting display theme unchanged');
    const prefAfter = await httpJson('GET', `/api/auth/ui-preferences?counterId=${seeded.northId}`, null, opAuth);
    assert(prefAfter.body.preferences.counterAppearance === 'dark', 'operator console theme unchanged');
    const southRow = await httpJson('GET', `/api/counters/${seeded.southId}`);
    assert(!southRow.body.colorTheme, 'south override was cleared');
    const check = new Pool(pgConfig(TEST_DB));
    try {
      const kept = await check.query('SELECT waiting_screen_settings FROM counters WHERE id = $1', [seeded.southId]);
      assert(kept.rows[0].waiting_screen_settings.showClock === true, 'other patient-screen settings stay');
      assert(!kept.rows[0].waiting_screen_settings.colorTheme, 'color override key removed');
    } finally {
      await check.end();
    }
    pass('Theme survives restart; other themes and the waiting display stay unchanged');

    console.log(`\nPassed ${passed.length}`);
  } catch (error) {
    console.error('\nFAILED:', error.message);
    if (backend && backend._log) console.error(backend._log().slice(-2500));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (backend) await stopBackend(backend);
  }
}

main();
