/**
 * Live admin portal appearance verification (runtime :5000 / hospital_qms).
 * Sets light, dark, navy, teal, and system themes; captures sidebar pages;
 * asserts dark-family themes are not near-white on key panels.
 *
 * Usage: node scripts/verify_admin_appearance_themes.js
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('../backend/node_modules/puppeteer');

const BASE = process.env.QMS_VERIFY_BASE || 'http://127.0.0.1:5000';
const OUT_ROOT = path.join(__dirname, '..', 'scratch', 'admin_appearance_verify');
const MODES = ['light', 'dark', 'navy', 'teal', 'system'];
const DARK_FAMILY = new Set(['dark', 'navy', 'teal']);

/** Sidebar labels → hash tab keys (AdminDashboard navigationGroups). */
const PAGES = [
  { slug: 'dashboard', tab: 'dashboard', label: 'Dashboard' },
  { slug: 'reports-analytics', tab: 'reports', label: 'Reports & Analytics', priority: true },
  { slug: 'departments', tab: 'departments', label: 'Departments' },
  { slug: 'counters', tab: 'counters', label: 'Counters' },
  { slug: 'displays', tab: 'waiting', label: 'Waiting Displays' },
  { slug: 'dispensers', tab: 'dispenser', label: 'Ticket Dispensers' },
  { slug: 'users', tab: 'users', label: 'User Management' },
  { slug: 'screen-connections', tab: 'connections', label: 'Screen Connections' },
  { slug: 'system-settings', tab: 'settings', label: 'Settings & Maintenance' },
  { slug: 'queue-control', tab: 'queue-control', label: 'Queue Control' }
];

const SAMPLE_SELECTORS = [
  '.admin-panel-theme',
  '.ra-filter-card',
  '.ra-kpi-card',
  '.qms-kpi-card',
  '.admin-main-content'
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function getHospitalCredentialsPath() {
  return path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
}

function readHospitalCredentialsJson() {
  const credPath = getHospitalCredentialsPath();
  if (!fs.existsSync(credPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(credPath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function getPgCredentials() {
  const fromFile = readHospitalCredentialsJson();
  if (fromFile && (fromFile.host || fromFile.user)) {
    return {
      host: fromFile.host || '127.0.0.1',
      port: parseInt(fromFile.port || process.env.LOCAL_PG_PORT || '5433', 10),
      user: fromFile.user || 'postgres',
      password: fromFile.password || process.env.LOCAL_PG_PASSWORD || ''
    };
  }
  return {
    host: process.env.LOCAL_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
    user: process.env.LOCAL_PG_USER || 'postgres',
    password: process.env.LOCAL_PG_PASSWORD || ''
  };
}

function adminLoginCandidates(hospitalCreds) {
  const pairs = [];
  const push = (u, p) => {
    if (u && p) pairs.push([String(u).trim(), String(p)]);
  };

  push(process.env.QMS_ADMIN_USER, process.env.QMS_ADMIN_PASSWORD);
  push(process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);
  push(process.env.DEFAULT_ADMIN_USERNAME, process.env.DEFAULT_ADMIN_PASSWORD);

  if (hospitalCreds) {
    push(hospitalCreds.adminUsername, hospitalCreds.adminPassword);
    push(hospitalCreds.admin?.username, hospitalCreds.admin?.password);
    push(hospitalCreds.defaultAdminUsername, hospitalCreds.defaultAdminPassword);
    push(hospitalCreds.setup?.adminUsername, hospitalCreds.setup?.adminPassword);
  }

  pairs.push(['admin', 'admin123'], ['administrator', 'admin123'], ['admin', 'admin']);

  const seen = new Set();
  return pairs.filter(([u, p]) => {
    const key = `${u}\0${p}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function httpJson(method, urlPath, body, headers = {}) {
  const port = parseInt(new URL(BASE).port || '5000', 10);
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        },
        timeout: 30000
      },
      (res) => {
        let data = '';
        res.on('data', (c) => {
          data += c;
        });
        res.on('end', () => {
          let parsed = data;
          try {
            parsed = JSON.parse(data);
          } catch (_) {}
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('HTTP timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function findChrome() {
  const candidate = path.join(
    __dirname,
    '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe'
  );
  if (fs.existsSync(candidate)) return candidate;
  const sys = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(sys)) return sys;
  return undefined;
}

async function waitForHealth(maxAttempts = 60) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status && h.status < 500) return h;
    } catch (_) {}
    await sleep(500);
  }
  throw new Error(`Runtime not healthy at ${BASE} — is Hospital-QMS running?`);
}

async function resolveAdminSession(hospitalCreds) {
  const candidates = adminLoginCandidates(hospitalCreds);
  for (const [username, password] of candidates) {
    const login = await httpJson('POST', '/api/auth/login', {
      username,
      password,
      component: 'admin'
    });
    const token = login.body?.token || login.body?.accessToken;
    if (login.status === 200 && token && login.body?.user) {
      return {
        username,
        token,
        refreshToken: login.body.refreshToken,
        user: login.body.user,
        method: 'api'
      };
    }
  }

  const pgCreds = getPgCredentials();
  let usernames = ['admin'];
  try {
    const { Pool } = require('../backend/node_modules/pg');
    const pool = new Pool({ ...pgCreds, database: 'hospital_qms' });
    const { rows } = await pool.query(
      `SELECT username FROM users
       WHERE role = 'admin' AND COALESCE(is_active, true) = true
       ORDER BY username LIMIT 5`
    );
    await pool.end();
    if (rows.length) usernames = rows.map((r) => r.username);
  } catch (_) {}

  throw new Error(
    'Could not log in as admin. Set QMS_ADMIN_USER and QMS_ADMIN_PASSWORD (admin username is typically "admin").'
  );
}

async function setAppearanceViaApi(token, mode) {
  const res = await httpJson(
    'PUT',
    '/api/auth/ui-preferences',
    { scope: 'admin', appearance: mode },
    { Authorization: `Bearer ${token}` }
  );
  assert(res.status === 200, `PUT ui-preferences (${mode}) failed: HTTP ${res.status}`);
}

async function setAppearanceViaUi(page, mode) {
  await page.click('.header-user-btn').catch(() => {});
  await sleep(400);
  const btn = `#admin-appearance-${mode}`;
  await page.waitForSelector(btn, { timeout: 10000 });
  await page.click(btn);
  await page.waitForFunction(
    (expected) => {
      const root = document.querySelector('.admin-panel-theme');
      return root && root.getAttribute('data-qms-appearance-mode') === expected;
    },
    { timeout: 15000 },
    mode
  );
}

function parseRgb(color) {
  if (!color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)') return null;
  const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return { r: parseInt(m[1], 10), g: parseInt(m[2], 10), b: parseInt(m[3], 10) };
}

function isNearWhite(rgb) {
  if (!rgb) return false;
  return rgb.r > 240 && rgb.g > 240 && rgb.b > 240;
}

async function sampleBackgrounds(page) {
  return page.evaluate((selectors) => {
    function parseRgb(color) {
      if (!color || color === 'transparent') return null;
      const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      if (!m) return null;
      return { r: +m[1], g: +m[2], b: +m[3], raw: color };
    }
    function effectiveBg(el) {
      let node = el;
      while (node && node !== document.documentElement) {
        const bg = parseRgb(getComputedStyle(node).backgroundColor);
        if (bg && (bg.r > 0 || bg.g > 0 || bg.b > 0) && getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)') {
          return { selector: node.className, ...bg };
        }
        node = node.parentElement;
      }
      return null;
    }
    const out = [];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) {
        out.push({ selector: sel, missing: true });
        continue;
      }
      const direct = parseRgb(getComputedStyle(el).backgroundColor);
      const eff = effectiveBg(el);
      out.push({
        selector: sel,
        backgroundColor: direct ? direct.raw : null,
        effective: eff
      });
    }
    return out;
  }, SAMPLE_SELECTORS);
}

function assertNotNearWhite(samples, mode, pageSlug) {
  const offenders = [];
  for (const s of samples) {
    if (s.missing) continue;
    const rgb = parseRgb(s.backgroundColor) || (s.effective ? { r: s.effective.r, g: s.effective.g, b: s.effective.b } : null);
    if (isNearWhite(rgb)) {
      offenders.push({
        selector: s.selector,
        color: s.backgroundColor || (s.effective && s.effective.raw)
      });
    }
  }
  if (offenders.length) {
    throw new Error(
      `[${mode}/${pageSlug}] Near-white panel backgrounds on dark theme: ${JSON.stringify(offenders)}`
    );
  }
}

async function readAppearanceAttrs(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.admin-panel-theme');
    const systemDark = Boolean(
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    );
    return {
      mode: root ? root.getAttribute('data-qms-appearance-mode') : null,
      resolved: root ? root.getAttribute('data-qms-appearance') : null,
      systemDark
    };
  });
}

async function navigateToTab(page, pageDef) {
  const clicked = await page.evaluate((label) => {
    const items = Array.from(document.querySelectorAll('.navigation-menu .menu-item'));
    const btn = items.find((el) => (el.textContent || '').trim().includes(label));
    if (!btn) return false;
    btn.click();
    return true;
  }, pageDef.label);

  if (!clicked) {
    await page.goto(`${BASE}/?boot=${Date.now()}#/admin?tab=${pageDef.tab}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });
  } else {
    try {
      const hash = `#/admin?tab=${pageDef.tab}`;
      await page.waitForFunction(
        (tab) => (window.location.hash || '').includes(`tab=${tab}`),
        { timeout: 10000 },
        pageDef.tab
      );
    } catch (_) {
      await page.goto(`${BASE}/?boot=${Date.now()}#/admin?tab=${pageDef.tab}`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
    }
  }

  await page.waitForSelector('.admin-panel-theme', { timeout: 20000 });
  if (pageDef.tab === 'reports') {
    await page
      .waitForSelector('.ra-filter-card, .reports-tab, [class*="reports"]', { timeout: 15000 })
      .catch(() => {});
    await sleep(pageDef.priority ? 1500 : 800);
  } else {
    await sleep(700);
  }
}

async function injectAdminSession(page, session) {
  await page.evaluateOnNewDocument((stored) => {
    sessionStorage.setItem('token', stored.accessToken);
    sessionStorage.setItem('accessToken', stored.accessToken);
    sessionStorage.setItem('authToken', stored.accessToken);
    if (stored.refreshToken) sessionStorage.setItem('refreshToken', stored.refreshToken);
    sessionStorage.setItem('user', JSON.stringify(stored.user));
    sessionStorage.setItem('component', 'admin');
    sessionStorage.setItem('isAuthenticated', 'true');
    sessionStorage.setItem('loginTime', String(Date.now()));
  }, {
    accessToken: session.token,
    refreshToken: session.refreshToken,
    user: session.user
  });
}

function writeMarkdownReport(report) {
  const lines = [
    '# Admin appearance theme verification',
    '',
    `**Target:** ${BASE}`,
    `**Admin user:** ${report.adminUser}`,
    `**Started:** ${report.startedAt}`,
    `**Finished:** ${report.finishedAt}`,
    `**Overall:** ${report.pass ? 'PASS' : 'FAIL'}`,
    '',
    '## Modes',
    ''
  ];
  for (const m of report.modes) {
    lines.push(`- **${m.mode}**: ${m.pass ? 'PASS' : 'FAIL'}${m.error ? ` — ${m.error}` : ''}`);
    if (m.systemCheck) {
      lines.push(`  - system check: mode=${m.systemCheck.mode}, resolved=${m.systemCheck.resolved}, prefersDark=${m.systemCheck.systemDark}`);
    }
  }
  lines.push('', '## Screenshots', '', `Output directory: \`${OUT_ROOT}\``, '');
  if (report.failures.length) {
    lines.push('## Failures', '');
    for (const f of report.failures) {
      lines.push(`- ${f}`);
    }
  }
  fs.writeFileSync(path.join(OUT_ROOT, 'REPORT.md'), lines.join('\n'), 'utf8');
}

async function main() {
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const startedAt = new Date().toISOString();
  const hospitalCreds = readHospitalCredentialsJson();
  await waitForHealth();

  const session = await resolveAdminSession(hospitalCreds);
  const originalPref = await httpJson('GET', '/api/auth/ui-preferences', null, {
    Authorization: `Bearer ${session.token}`
  });
  const originalMode = originalPref.body?.preferences?.admin || 'light';

  const report = {
    startedAt,
    finishedAt: null,
    base: BASE,
    adminUser: session.username,
    loginMethod: session.method,
    pass: true,
    modes: [],
    screenshots: [],
    failures: [],
    restoredAppearance: null
  };

  const browser = await puppeteer.launch({
    headless: process.env.QMS_VERIFY_HEADED === '1' ? false : 'new',
    executablePath: findChrome(),
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--window-size=1440,900']
  });

  const page = await browser.newPage();
  page.setDefaultTimeout(25000);
  await page.setViewport({ width: 1440, height: 900 });
  await injectAdminSession(page, session);

  await page.goto(`${BASE}/#/admin?tab=dashboard`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('.admin-panel-theme', { timeout: 30000 });

  for (const mode of MODES) {
    const modeDir = path.join(OUT_ROOT, mode);
    fs.mkdirSync(modeDir, { recursive: true });
    const modeResult = { mode, pass: true, pages: [], error: null, systemCheck: null };

    try {
      await setAppearanceViaApi(session.token, mode);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.admin-panel-theme', { timeout: 20000 });
      await page.waitForFunction(
        (expected) => {
          const root = document.querySelector('.admin-panel-theme');
          return root && root.getAttribute('data-qms-appearance-mode') === expected;
        },
        { timeout: 20000 },
        mode
      );

      if (mode === 'system') {
        const attrs = await readAppearanceAttrs(page);
        const expectedResolved = attrs.systemDark ? 'dark' : 'light';
        assert(attrs.mode === 'system', `system mode: expected data-qms-appearance-mode=system, got ${attrs.mode}`);
        assert(
          attrs.resolved === expectedResolved,
          `system mode: resolved ${attrs.resolved} but prefers-color-scheme implies ${expectedResolved}`
        );
        modeResult.systemCheck = attrs;

        await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
        await sleep(600);
        const darkAttrs = await readAppearanceAttrs(page);
        assert(darkAttrs.mode === 'system', 'system mode lost after emulate dark');
        assert(darkAttrs.resolved === 'dark', `system+dark media: expected resolved dark, got ${darkAttrs.resolved}`);

        await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
        await sleep(600);
        const lightAttrs = await readAppearanceAttrs(page);
        assert(lightAttrs.resolved === 'light', `system+light media: expected resolved light, got ${lightAttrs.resolved}`);
        modeResult.systemCheck = { ...attrs, emulateDark: darkAttrs.resolved, emulateLight: lightAttrs.resolved };
      }

      const pageOrder = [...PAGES].sort((a, b) => {
        const rank = (p) => {
          if (p.tab === 'dashboard') return 0;
          if (p.priority) return 1;
          return 2;
        };
        return rank(a) - rank(b) || a.slug.localeCompare(b.slug);
      });
      for (const pageDef of pageOrder) {
        const pageEntry = { slug: pageDef.slug, screenshot: null, pass: true, error: null };
        try {
          await navigateToTab(page, pageDef);
          const attrs = await readAppearanceAttrs(page);
          assert(attrs.mode === mode, `appearance mode drift: wanted ${mode}, got ${attrs.mode}`);

          const shotPath = path.join(modeDir, `${pageDef.slug}.png`);
          await page.screenshot({ path: shotPath, fullPage: false });
          pageEntry.screenshot = path.relative(path.join(__dirname, '..'), shotPath).replace(/\\/g, '/');
          report.screenshots.push({ mode, page: pageDef.slug, path: pageEntry.screenshot });

          if (DARK_FAMILY.has(mode)) {
            const samples = await sampleBackgrounds(page);
            pageEntry.samples = samples;
            assertNotNearWhite(samples, mode, pageDef.slug);
          }
        } catch (e) {
          pageEntry.pass = false;
          pageEntry.error = e.message;
          modeResult.pass = false;
          report.pass = false;
          report.failures.push(`${mode}/${pageDef.slug}: ${e.message}`);
        }
        modeResult.pages.push(pageEntry);
      }

      if (process.env.QMS_VERIFY_UI_APPEARANCE === '1' && mode !== 'system') {
        await setAppearanceViaUi(page, mode);
      }
    } catch (e) {
      modeResult.pass = false;
      modeResult.error = e.message;
      report.pass = false;
      report.failures.push(`${mode}: ${e.message}`);
    }

    report.modes.push(modeResult);
  }

  try {
    await setAppearanceViaApi(session.token, originalMode);
    report.restoredAppearance = originalMode;
  } catch (e) {
    report.failures.push(`restore appearance: ${e.message}`);
    report.pass = false;
  }

  await browser.close();

  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_ROOT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  writeMarkdownReport(report);

  console.log(JSON.stringify({ pass: report.pass, out: OUT_ROOT, failures: report.failures }, null, 2));
  process.exit(report.pass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  try {
    fs.mkdirSync(OUT_ROOT, { recursive: true });
    fs.writeFileSync(
      path.join(OUT_ROOT, 'report.json'),
      JSON.stringify({ pass: false, error: err.message, finishedAt: new Date().toISOString() }, null, 2)
    );
    fs.writeFileSync(path.join(OUT_ROOT, 'REPORT.md'), `# Admin appearance verification\n\n**FAIL:** ${err.message}\n`);
  } catch (_) {}
  process.exit(1);
});
