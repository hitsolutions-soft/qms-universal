/**
 * Screenshots and layout checks for admin, patient-counter, and waiting-display themes.
 * Reuses hospital_qms_screen_theme_test. Does not touch hospital_qms.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_screen_theme_test';
const TEST_PORT = 5033;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const OUT = path.join(__dirname, '..', 'scratch', 'screen_theme_verify');
const JWT_SECRET = 'qms-screen-theme-isolated-secret';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getPgCredentials() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try { return JSON.parse(fs.readFileSync(credPath, 'utf8')); } catch (_) {}
  }
  return { host: '127.0.0.1', port: 5433, user: 'postgres', password: '' };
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
  const candidate = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  const sys = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(sys)) return sys;
  return undefined;
}

function startServer() {
  const creds = getPgCredentials();
  return spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_DATABASE: TEST_DB,
      LOCAL_PG_HOST: creds.host || '127.0.0.1',
      LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_USER: creds.user || 'postgres',
      LOCAL_PG_PASSWORD: creds.password || '',
      JWT_SECRET,
      JWT_REFRESH_SECRET: JWT_SECRET + '-refresh',
      NODE_ENV: 'test',
      QMS_DISABLE_CLOUD_SYNC: '1',
      QMS_SKIP_VOICE: '1'
    },
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function waitReady(child) {
  for (let i = 0; i < 60; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status && h.status < 500) return;
    } catch (_) {}
    await sleep(400);
  }
  try { child.kill(); } catch (_) {}
  throw new Error('server not ready');
}

async function login(username, password, component) {
  const res = await httpJson('POST', '/api/auth/login', { username, password, component });
  if (res.status !== 200) throw new Error('login failed ' + username + ' ' + res.status);
  return {
    token: res.body.token || res.body.accessToken,
    refreshToken: res.body.refreshToken,
    user: res.body.user
  };
}

async function bootWithSession(page, hash, session) {
  await page.evaluateOnNewDocument((t, u, c, refresh) => {
    sessionStorage.setItem('token', t);
    sessionStorage.setItem('accessToken', t);
    sessionStorage.setItem('authToken', t);
    if (refresh) sessionStorage.setItem('refreshToken', refresh);
    sessionStorage.setItem('user', JSON.stringify(u));
    sessionStorage.setItem('component', c);
    sessionStorage.setItem('isAuthenticated', 'true');
    sessionStorage.setItem('loginTime', String(Date.now()));
  }, session.token, session.user, 'admin', session.refreshToken || null);
  const bust = `boot=${Date.now()}`;
  await page.goto(`${BASE}/?${bust}#${hash}`, { waitUntil: 'networkidle2', timeout: 60000 });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const server = startServer();
  const notes = [];
  const fail = (msg) => { notes.push('FAIL ' + msg); throw new Error(msg); };
  const pass = (msg) => { notes.push('PASS ' + msg); console.log('  ✅', msg); };
  try {
    await waitReady(server);
    const counters = await httpJson('GET', '/api/counters');
    const list = counters.body.counters || counters.body || [];
    const desk1 = list.find((c) => c.name === 'Theme Desk 1');
    const desk2 = list.find((c) => c.name === 'Theme Desk 2');
    if (!desk1 || !desk2) fail('isolated counters missing; run verify_screen_themes_isolated.js first');

    const browser = await puppeteer.launch({
      headless: true,
      executablePath: findChrome(),
      args: ['--no-sandbox', '--window-size=1440,900']
    });
    const page = await browser.newPage();

    async function shot(name) {
      await page.screenshot({ path: path.join(OUT, name) });
      console.log('  📸', name);
    }

    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${BASE}/#/waiting/counter/${desk1.id}`, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(1200);
    const patientTeal = await page.evaluate(() => {
      const root = document.querySelector('.counter-patient-screen');
      const panes = [...document.querySelectorAll('.counter-patient-pane')];
      const widths = panes.map((el) => Math.round(el.getBoundingClientRect().width));
      const stage = document.querySelector('.counter-patient-stage');
      const stageBox = stage ? stage.getBoundingClientRect() : null;
      const ticket = document.querySelector('.counter-patient-ticket');
      const cs = ticket ? getComputedStyle(ticket) : null;
      const bg = root ? getComputedStyle(root).backgroundColor : null;
      return {
        theme: root && root.getAttribute('data-qms-appearance'),
        silent: root && root.getAttribute('data-no-audio'),
        widths,
        row: stage ? getComputedStyle(stage).flexDirection : null,
        ticketColor: cs && cs.color,
        bg
      };
    });
    if (patientTeal.theme !== 'teal') fail('patient desk 1 theme ' + patientTeal.theme);
    if (patientTeal.silent !== 'true') fail('patient screen not marked silent');
    if (patientTeal.row !== 'row') fail('landscape stage is ' + patientTeal.row);
    if (Math.abs(patientTeal.widths[0] - patientTeal.widths[1]) > 2) fail('panes not 50/50 ' + patientTeal.widths.join(','));
    pass('Patient teal screen is silent and split 50/50');
    await shot('patient_teal_landscape.png');

    await page.setViewport({ width: 390, height: 844 });
    await sleep(400);
    const portrait = await page.evaluate(() => {
      const stage = document.querySelector('.counter-patient-stage');
      const panes = [...document.querySelectorAll('.counter-patient-pane')];
      const heights = panes.map((el) => Math.round(el.getBoundingClientRect().height));
      return {
        dir: stage ? getComputedStyle(stage).flexDirection : null,
        heights,
        overflow: document.documentElement.scrollHeight > window.innerHeight + 4
      };
    });
    if (portrait.dir !== 'column') fail('portrait direction ' + portrait.dir);
    if (Math.abs(portrait.heights[0] - portrait.heights[1]) > 4) fail('portrait panes not equal ' + portrait.heights.join(','));
    pass('Patient teal portrait stacks equal panes');
    await shot('patient_teal_portrait.png');

    await page.setViewport({ width: 1366, height: 768 });
    await page.goto(`${BASE}/#/waiting/counter/${desk2.id}`, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(800);
    const patientLight = await page.evaluate(() => {
      const root = document.querySelector('.counter-patient-screen');
      return root && root.getAttribute('data-qms-appearance');
    });
    if (patientLight !== 'light') fail('patient desk 2 theme ' + patientLight);
    pass('Patient light screen is independent of the teal screen');
    await shot('patient_light_landscape.png');

    await page.goto(`${BASE}/#/waiting/WAIT-THEME-A`, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(1000);
    const waitA = await page.evaluate(() => {
      const root = document.querySelector('.waiting-area-tv-screen, .universal-display-root, .tv-display-paused-screen');
      return {
        theme: root && root.getAttribute('data-qms-appearance'),
        cls: root && root.className
      };
    });
    if (waitA.theme !== 'light') fail('waiting A theme ' + JSON.stringify(waitA));
    pass('Waiting display A is light');
    await shot('waiting_light_1366.png');

    await page.setViewport({ width: 768, height: 1024 });
    await sleep(300);
    await shot('waiting_light_narrow.png');

    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${BASE}/#/waiting/WAIT-THEME-B`, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(800);
    const waitB = await page.evaluate(() => {
      const root = document.querySelector('.waiting-area-tv-screen, .universal-display-root, .tv-display-paused-screen');
      return root && root.getAttribute('data-qms-appearance');
    });
    if (waitB !== 'dark') fail('waiting B theme ' + waitB);
    pass('Waiting display B stayed dark');
    await shot('waiting_dark_1440.png');

    const adminA = await login('admin_theme_a', 'AdminA#Theme1', 'admin');
    await bootWithSession(page, '/admin', adminA);
    try {
      await page.waitForFunction(() => {
        const root = document.querySelector('.admin-panel-theme');
        return root && root.getAttribute('data-qms-appearance') === 'navy';
      }, { timeout: 12000 });
    } catch (err) {
      const diag = await page.evaluate(async () => {
        const root = document.querySelector('.admin-panel-theme');
        let pref = null;
        try {
          const res = await fetch('/api/auth/ui-preferences', {
            headers: { Authorization: 'Bearer ' + (sessionStorage.getItem('accessToken') || '') }
          });
          pref = { status: res.status, body: await res.json() };
        } catch (e) {
          pref = { error: String(e) };
        }
        return {
          url: location.href,
          theme: root && root.getAttribute('data-qms-appearance'),
          user: sessionStorage.getItem('user'),
          pref
        };
      });
      fail('admin A appearance ' + JSON.stringify(diag));
    }
    const adminNavy = await page.evaluate(() => document.querySelector('.admin-panel-theme').getAttribute('data-qms-appearance'));
    pass('Admin A portal is navy');
    await shot('admin_navy.png');

    const adminB = await login('admin_theme_b', 'AdminB#Theme1', 'admin');
    await bootWithSession(page, '/admin?tab=waiting', adminB);
    await page.waitForFunction(() => {
      const root = document.querySelector('.admin-panel-theme');
      return root && root.getAttribute('data-qms-appearance') === 'teal';
    }, { timeout: 12000 });
    const adminTeal = await page.evaluate(() => {
      const root = document.querySelector('.admin-panel-theme');
      return root && root.getAttribute('data-qms-appearance');
    });
    if (adminTeal !== 'teal') fail('admin B appearance ' + adminTeal);
    pass('Admin B portal is teal and did not change admin A');
    await page.setViewport({ width: 390, height: 844 });
    await sleep(400);
    await shot('admin_teal_narrow.png');
    await page.setViewport({ width: 1440, height: 900 });
    await shot('admin_teal.png');

    const stillA = await httpJson('GET', '/api/auth/ui-preferences', null, { Authorization: `Bearer ${adminA.token}` });
    if (stillA.body.preferences.admin !== 'navy') fail('admin A changed while viewing admin B');
    pass('Admin A preference remained navy after admin B loaded');

    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ notes, patientTeal, portrait }, null, 2));
    await browser.close();
    console.log('Screenshots in', OUT);
  } finally {
    try { server.kill(); } catch (_) {}
  }
}

main().catch((e) => {
  console.error('❌', e);
  process.exit(1);
});
