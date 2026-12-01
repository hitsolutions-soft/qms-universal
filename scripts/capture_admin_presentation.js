/**
 * Isolated admin-portal screenshots. Never uses hospital_qms.
 * Usage: node scripts/capture_admin_presentation.js before|after
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');

const PHASE = process.argv[2] === 'after' ? 'after' : 'before';
const TEST_DB = 'hospital_qms_admin_ui_test';
const TEST_PORT = 5037;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = 'qms-admin-ui-isolated-secret';
const ADMIN_PASSWORD = 'Admin#Portal1';
const OUT = path.join(__dirname, '../scratch/admin_presentation', PHASE);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getPgCredentials() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try { return JSON.parse(fs.readFileSync(credPath, 'utf8')); } catch (_) {}
  }
  return { host: '127.0.0.1', port: 5433, user: 'postgres', password: '' };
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
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

const PAGES = [
  ['dashboard', 'dashboard'],
  ['queue', 'queue-control'],
  ['departments', 'departments'],
  ['counters', 'counters'],
  ['connections', 'connections'],
  ['dispensers', 'dispenser'],
  ['displays', 'waiting'],
  ['users', 'users'],
  ['reports', 'reports'],
  ['settings', 'settings'],
  ['settings-maintenance', 'settings', 'maintenance']
];

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const adminPool = new Pool(pgConfig('postgres'));
  await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await adminPool.query(`CREATE DATABASE ${TEST_DB}`);
  await adminPool.end();

  const pool = new Pool(pgConfig(TEST_DB));
  const guard = await pool.query('SELECT current_database() AS n');
  if (guard.rows[0].n !== TEST_DB) throw new Error('wrong database');
  const Migrator = require('../backend/db/migrator');
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash(ADMIN_PASSWORD, 10);
  await pool.query(`INSERT INTO users (username, password, role, is_active) VALUES ('portal_admin', $1, 'admin', TRUE)`, [hash]);

  const creds = getPgCredentials();
  const server = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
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
    stdio: ['ignore', 'ignore', 'inherit']
  });

  let browser = null;
  try {
    for (let i = 0; i < 60; i++) {
      try {
        const h = await httpJson('GET', '/api/health');
        if (h.status && h.status < 500) break;
      } catch (_) {}
      if (i === 59) throw new Error('server not ready');
      await sleep(400);
    }
    const login = await httpJson('POST', '/api/auth/login', { username: 'portal_admin', password: ADMIN_PASSWORD, component: 'admin' });
    if (login.status !== 200) throw new Error('login failed ' + login.status);
    const session = {
      accessToken: login.body.accessToken || login.body.token,
      refreshToken: login.body.refreshToken,
      user: login.body.user
    };
    const auth = { Authorization: `Bearer ${session.accessToken}` };
    const dept = await httpJson('POST', '/api/departments', { name: 'Portal Lab', code: 'PLB', prefix: 'P' }, auth);
    const deptId = dept.body.department?.id || dept.body.id || dept.body.data?.id;
    await httpJson('POST', '/api/counters', {
      name: 'Portal Desk', counterNumber: 11, department: deptId, username: 'op_portal', password: 'Op#Portal1'
    }, auth);
    await httpJson('POST', '/api/dispensers', {
      name: 'Portal Kiosk', dispenserId: 'PK9', username: 'disp_portal', password: 'Disp#Portal1', departments: deptId ? [deptId] : []
    }, auth);
    await httpJson('POST', '/api/displays', {
      displayId: 'PD1', name: 'Portal Lobby', type: 'waiting', departments: deptId ? [deptId] : [],
      settings: { layout: 'standard', colorTheme: 'navy', soundNotifications: true, videoSound: false }
    }, auth);

    const puppeteer = require('../backend/node_modules/puppeteer');
    const chrome = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
    browser = await puppeteer.launch({
      headless: true,
      executablePath: fs.existsSync(chrome) ? chrome : undefined,
      args: ['--no-sandbox']
    });

    async function openPage(theme, width, height) {
      const page = await browser.newPage();
      await page.setViewport({ width, height });
      await page.evaluateOnNewDocument((stored, appearance) => {
        sessionStorage.setItem('token', stored.accessToken);
        sessionStorage.setItem('accessToken', stored.accessToken);
        sessionStorage.setItem('authToken', stored.accessToken);
        sessionStorage.setItem('refreshToken', stored.refreshToken);
        sessionStorage.setItem('user', JSON.stringify(stored.user));
        sessionStorage.setItem('component', 'admin');
        sessionStorage.setItem('isAuthenticated', 'true');
        sessionStorage.setItem('loginTime', String(Date.now()));
        const userId = stored.user?.id || stored.user?._id;
        if (userId) localStorage.setItem(`qms_ui_pref_admin_${userId}`, appearance);
      }, session, theme);
      return page;
    }

    const themes = PHASE === 'after' ? ['light', 'dark', 'navy', 'teal'] : ['light'];
    for (const theme of themes) {
      if (theme !== 'light') {
        await httpJson('PUT', '/api/auth/ui-preferences', { scope: 'admin', appearance: theme }, auth);
      }
      const page = await openPage(theme, 1366, 768);
      for (const [name, tab, settingsTab] of PAGES) {
        if (theme !== 'light' && !['dashboard', 'settings', 'settings-maintenance'].includes(name)) continue;
        const settingsQuery = settingsTab ? `&settingsTab=${settingsTab}` : '';
        await page.goto(`${BASE}/?boot=${Date.now()}#/admin?tab=${tab}${settingsQuery}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForSelector('.admin-panel-theme', { timeout: 20000 });
        await sleep(900);
        const shot = path.join(OUT, `${theme}-${name}.png`);
        await page.screenshot({ path: shot });
        console.log('saved', shot);
      }
      if (theme === 'light') {
        await page.setViewport({ width: 390, height: 844 });
        await page.goto(`${BASE}/?boot=${Date.now()}#/admin?tab=dashboard`, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await sleep(800);
        const narrow = path.join(OUT, 'light-dashboard-narrow.png');
        await page.screenshot({ path: narrow });
        console.log('saved', narrow);
      }
      await page.close();
    }

    if (PHASE === 'after') {
      await httpJson('PUT', '/api/auth/ui-preferences', { scope: 'admin', appearance: 'light' }, auth);
      const page = await openPage('light', 1366, 768);
      await page.goto(`${BASE}/?boot=${Date.now()}#/admin?tab=settings&settingsTab=maintenance`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('.admin-panel-theme', { timeout: 20000 });
      await sleep(800);
      const advanced = await page.evaluate(() => {
        const summaries = [...document.querySelectorAll('.settings-collapsible summary')];
        const summary = summaries.find((node) => /Advanced/i.test(node.textContent || '') && /Sync queue/i.test(node.textContent || ''))
          || summaries[summaries.length - 1];
        if (!summary) return { found: false };
        summary.scrollIntoView({ block: 'center' });
        summary.focus();
        return { found: true, focused: document.activeElement === summary };
      });
      await page.keyboard.press('Enter');
      await sleep(200);
      const opened = await page.evaluate(() => {
        const summaries = [...document.querySelectorAll('.settings-collapsible summary')];
        const summary = summaries.find((node) => /Sync queue/i.test(node.textContent || ''));
        return Boolean(summary && summary.parentElement.open);
      });
      await page.screenshot({ path: path.join(OUT, 'light-maintenance-advanced-open.png') });
      const queueNav = await page.$('#tab-btn-queue');
      if (queueNav) {
        await queueNav.focus();
        await page.keyboard.press('Enter');
        await sleep(300);
      }
      const queueSelected = await page.evaluate(() => document.querySelector('#tab-btn-queue')?.getAttribute('aria-selected') === 'true');
      const search = await page.$('input[placeholder*="Search"], input[type="search"]');
      let searchTyped = false;
      if (search) {
        await search.focus();
        await page.keyboard.type('backup');
        searchTyped = await page.evaluate(() => {
          const field = document.querySelector('input[placeholder*="Search"], input[type="search"]');
          return field && field.value === 'backup';
        });
      }
      const keyboard = { advancedFocused: advanced.focused, advancedOpen: opened, queueSelected, searchTyped };
      if (!keyboard.advancedFocused || !keyboard.advancedOpen || !keyboard.queueSelected) {
        throw new Error('keyboard check failed ' + JSON.stringify(keyboard));
      }
      console.log('keyboard', keyboard);
      await page.close();
    }
    console.log('capture', PHASE, 'done');
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
    try { server.kill(); } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
