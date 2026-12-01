/**
 * Isolated verification: patient-facing counter screen layout.
 * Header (logo, name, optional location) + equal COUNTER / NOW SERVING panels.
 * Uses throwaway DB hospital_qms_patient_counter_layout_test — never hospital_qms.
 * Does not rebuild the installer.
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
const ORG_LOCATION = 'Riverside Annex';
const LOGO_DATA = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect width="80" height="80" rx="10" fill="#ffffff"/><circle cx="40" cy="40" r="18" fill="#1d4ed8"/></svg>'
);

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
  const { rows } = await pool.query('SELECT current_database() AS n');
  assert(rows[0].n === TEST_DB && rows[0].n !== 'hospital_qms', 'startup guard');
  await new Migrator(pool).migrate();

  const adminHash = await bcrypt.hash('admin123', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password
  `, [adminHash]);

  await pool.query('DELETE FROM tickets');
  await pool.query(`DELETE FROM users WHERE role = 'counter'`);
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM departments');

  await pool.query(
    `UPDATE system_settings SET hospital_name = $1, hospital_logo = $2, address = $3, is_setup_complete = TRUE`,
    [ORG_NAME, LOGO_DATA, ORG_LOCATION]
  );

  const dept = (await pool.query(
    `INSERT INTO departments (name, code, prefix, active) VALUES ('OPD Layout','OPDL','L',TRUE) RETURNING id`
  )).rows[0];

  const passA = 'LayoutCntA#1';
  const hashA = await bcrypt.hash(passA, 10);
  const counterA = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Consultation Room 3', 3, $1, 'active', TRUE, 'layout_cnt_a')
    RETURNING id, counter_number, username, name
  `, [dept.id])).rows[0];

  await pool.query(
    `INSERT INTO users (username, password, role, counter_id, is_active)
     VALUES ('layout_cnt_a', $1, 'counter', $2, TRUE)`,
    [hashA, counterA.id]
  );

  console.log(`✅ Seeded counter=${counterA.id} org="${ORG_NAME}"`);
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
  let log = '';
  proc.stdout.on('data', (d) => { log += d.toString(); });
  proc.stderr.on('data', (d) => { log += d.toString(); });
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const r = await httpJson('GET', '/api/health');
      if (r.status === 200) return { proc, log: () => log };
    } catch (_) {}
  }
  console.error(log.slice(-2500));
  throw new Error('backend not ready');
}

async function login(username, password, component = 'counter') {
  const r = await httpJson('POST', '/api/auth/login', { username, password, component });
  return {
    status: r.status,
    token: r.body?.token || r.body?.accessToken || null,
    body: r.body
  };
}

async function shoot(page, name) {
  await page.screenshot({
    path: path.join(ARTIFACT, name),
    fullPage: false,
    captureBeyondViewport: false,
    timeout: 20000
  });
}

function withinViewport(box, viewport, pad = 1) {
  if (!box) return false;
  return box.top >= -pad && box.left >= -pad && box.bottom <= viewport.h + pad && box.right <= viewport.w + pad;
}

async function readLayout(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.counter-patient-screen');
    const header = document.querySelector('.counter-patient-org');
    const org = document.querySelector('.counter-patient-org-name');
    const location = document.querySelector('.counter-patient-org-location');
    const logo = document.querySelector('.counter-patient-org-logo');
    const stage = document.querySelector('.counter-patient-stage');
    const panes = Array.from(document.querySelectorAll('.counter-patient-pane'));
    const captions = Array.from(document.querySelectorAll('.counter-patient-pane-caption')).map((el) => el.textContent.trim());
    const label = document.querySelector('.counter-patient-label');
    const ticket = document.querySelector('.counter-patient-ticket');
    const fit = document.querySelector('.counter-patient-fit-btn');
    const stageStyle = stage ? getComputedStyle(stage) : null;
    const rootStyle = root ? getComputedStyle(root) : null;
    const labelStyle = label ? getComputedStyle(label) : null;
    const paneStyle = panes[0] ? getComputedStyle(panes[0]) : null;
    const boxOf = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return {
        w: b.width,
        h: b.height,
        top: b.top,
        left: b.left,
        right: b.right,
        bottom: b.bottom,
        clipped: el.scrollWidth > el.clientWidth + 8 || el.scrollHeight > el.clientHeight + 8
      };
    };
    const paneBoxes = panes.map((p) => boxOf(p));
    const outside = (el, ancestor) => {
      if (!el || !ancestor) return false;
      const a = el.getBoundingClientRect();
      const b = ancestor.getBoundingClientRect();
      return a.top < b.top - 1 || a.bottom > b.bottom + 1 || a.left < b.left - 1 || a.right > b.right + 1;
    };
    const overflow =
      (root && (root.scrollHeight > root.clientHeight + 2 || root.scrollWidth > root.clientWidth + 2)) ||
      document.documentElement.scrollHeight > window.innerHeight + 2 ||
      document.documentElement.scrollWidth > window.innerWidth + 2;

    return {
      org: org?.textContent?.trim() || null,
      location: location?.textContent?.trim() || null,
      label: label?.textContent?.trim() || null,
      ticket: ticket?.textContent?.trim() || null,
      captions,
      hasOrg: !!org,
      hasLocation: !!location,
      hasLogo: !!logo,
      logoSrc: logo?.getAttribute('src') || '',
      logoNatural: logo ? logo.naturalWidth : 0,
      hasFit: !!fit,
      fitLabel: fit?.getAttribute('aria-label') || '',
      fitBox: boxOf(fit),
      noAudio: root?.getAttribute('data-no-audio'),
      appearance: root?.getAttribute('data-qms-appearance') || '',
      attention: root?.getAttribute('data-attention'),
      hasPulse: ticket?.classList.contains('is-attention') || ticket?.classList.contains('is-attention-static'),
      audios: document.querySelectorAll('audio, video').length,
      stageDirection: stageStyle?.flexDirection || null,
      stageDisplay: stageStyle?.display || null,
      stageColumns: stageStyle?.gridTemplateColumns || '',
      paneCount: panes.length,
      paneBoxes,
      paneBorder: paneStyle ? paneStyle.borderTopWidth : '',
      paneBorderColor: paneStyle ? paneStyle.borderTopColor : '',
      bg: rootStyle ? rootStyle.backgroundColor : '',
      labelColor: labelStyle ? labelStyle.color : '',
      labelWeight: labelStyle ? labelStyle.fontWeight : '',
      rootBox: boxOf(root),
      stageBox: boxOf(stage),
      headerBox: boxOf(header),
      orgBox: boxOf(org),
      locationBox: boxOf(location),
      logoBox: boxOf(logo),
      labelBox: boxOf(label),
      ticketBox: boxOf(ticket),
      nameOutsideHeader: outside(org, header),
      locationOutsideHeader: outside(location, header),
      logoOutsideHeader: outside(logo, header),
      labelOutsidePane: outside(label, panes[0]),
      ticketOutsidePane: outside(ticket, panes[1]),
      bodyText: document.body?.innerText || '',
      overflow,
      viewport: { w: window.innerWidth, h: window.innerHeight }
    };
  });
}

async function main() {
  if (!fs.existsSync(ARTIFACT)) fs.mkdirSync(ARTIFACT, { recursive: true });
  const report = { passed: [], failed: [], startedAt: new Date().toISOString() };
  const pass = (m) => { report.passed.push(m); console.log('  ✅', m); };
  let info = null;
  let backend = null;
  let browser = null;

  try {
    console.log('\n[1] Prepare isolated DB + backend');
    info = await prepareDb();
    backend = await startBackend();
    pass(`Backend on ${TEST_PORT} using ${TEST_DB}`);

    const adminLogin = await login('admin', 'admin123', 'admin');
    assert(adminLogin.status === 200 && adminLogin.token, 'admin login');
    const adminAuth = { Authorization: `Bearer ${adminLogin.token}` };

    // Confirm settings expose org name
    const settingsRes = await httpJson('GET', '/api/settings');
    const hospitalName = settingsRes.body?.hospitalName || settingsRes.body?.hospital_name;
    assert(hospitalName === ORG_NAME, `org name in settings: ${hospitalName}`);
    pass('Configured organization name available via settings API');

    const opLogin = await login('layout_cnt_a', info.passA, 'counter');
    assert(opLogin.status === 200 && opLogin.token, 'operator login');
    const authA = { Authorization: `Bearer ${opLogin.token}` };

    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: 'new',
      protocolTimeout: 180000,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1280,800', '--disable-dev-shm-usage']
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => { window.__QMS_COUNTER_SCREEN_TEST__ = true; });

    console.log('\n[2] Idle layout: header + equal panels + silent');
    await page.goto(`${BASE}/#/waiting/counter/${info.counterA.id}`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('.counter-patient-label', { timeout: 20000 });
    await page.waitForFunction(() => {
      const logo = document.querySelector('.counter-patient-org-logo');
      return logo && logo.complete && logo.naturalWidth > 0;
    }, { timeout: 8000 }).catch(() => {});
    await sleep(800);

    let ui = await readLayout(page);
    assert(ui.hasOrg, 'organization header present');
    assert(ui.org === ORG_NAME, `org name shown: ${ui.org}`);
    assert(ui.location === ORG_LOCATION, `location shown: ${ui.location}`);
    assert(ui.hasLogo && ui.logoNatural > 0, 'configured logo rendered');
    assert(String(ui.logoSrc).startsWith('data:image/'), 'logo uses configured source');
    assert(ui.label === '3', `counter number shown: ${ui.label}`);
    assert(!/Consultation Room/i.test(ui.label || ''), 'counter name is not the large figure');
    assert(ui.captions[0] === 'COUNTER' && ui.captions[1] === 'NOW SERVING', `captions: ${ui.captions.join(' | ')}`);
    assert(ui.ticket === '—', `idle dash: ${ui.ticket}`);
    assert(ui.paneCount === 2 && ui.stageDisplay === 'grid', `two side-by-side panes: ${ui.paneCount} ${ui.stageDisplay}`);
    assert(ui.hasFit && /Fit to Screen/i.test(ui.fitLabel), 'Fit to Screen preserved');
    assert(ui.fitBox && ui.fitBox.w <= 48 && ui.fitBox.h <= 48, `fullscreen control stays small: ${ui.fitBox && ui.fitBox.w}`);
    assert(ui.noAudio === 'true' && ui.audios === 0, 'completely silent');
    assert(!ui.appearance, `default theme is the reference blue, got ${ui.appearance}`);
    assert(ui.bg === 'rgb(42, 98, 214)', `reference blue background: ${ui.bg}`);
    assert(ui.labelColor === 'rgb(255, 255, 255)', `bold white counter text: ${ui.labelColor}`);
    assert(Number(ui.labelWeight) >= 700, `bold weight: ${ui.labelWeight}`);
    assert(parseFloat(ui.paneBorder) >= 2, `panel border: ${ui.paneBorder}`);
    assert(!/alkhidmat|raazi hospital|islamabad/i.test(ui.bodyText), 'sample organization from the photo is not hardcoded');
    assert(!ui.overflow, 'no page scrolling at idle');
    assert(!ui.orgBox?.clipped && !ui.locationBox?.clipped, `header text is not clipped ${JSON.stringify({ org: ui.orgBox, location: ui.locationBox, header: ui.headerBox, logo: ui.logoBox })}`);
    assert(!ui.nameOutsideHeader && !ui.locationOutsideHeader && !ui.logoOutsideHeader, 'header keeps logo, name, and location inside itself');
    assert(!ui.labelOutsidePane && !ui.ticketOutsidePane, `figures stay inside their panels ${JSON.stringify({ label: ui.labelBox, ticket: ui.ticketBox, panes: ui.paneBoxes })}`);
    assert(withinViewport(ui.headerBox, ui.viewport) && withinViewport(ui.labelBox, ui.viewport) && withinViewport(ui.ticketBox, ui.viewport), 'layout stays inside the viewport');

    if (ui.paneBoxes.length === 2 && ui.stageBox && ui.headerBox) {
      const [a, b] = ui.paneBoxes;
      const ratio = a.w / b.w;
      assert(ratio > 0.92 && ratio < 1.08, `pane width equal: ${a.w} vs ${b.w}`);
      assert(Math.abs(a.h - b.h) < 2, `pane height equal: ${a.h} vs ${b.h}`);
      assert(Math.abs(a.top - b.top) < 2 && b.left > a.left + 20, 'panels sit side by side');
      const heightFill = (a.h + b.h) / 2;
      assert(heightFill > ui.stageBox.h * 0.85, 'panes fill remaining stage height');
      assert(ui.headerBox.bottom <= a.top + 1, 'header sits above the panels');
      assert(ui.logoBox && ui.fitBox && (ui.logoBox.right < ui.fitBox.left || ui.logoBox.bottom < ui.fitBox.top), 'logo and fullscreen control do not overlap');
    }
    await shoot(page, 'after_idle.png');
    pass('Idle: logo, name, location, equal panels, silent, small Fit to Screen');

    console.log('\n[3] Call → ticket blink (silent)');
    const gen = await httpJson('POST', '/api/tickets/generate', { departmentId: info.dept.id, priority: 'normal' }, adminAuth);
    assert(gen.status < 300, `generate: ${JSON.stringify(gen.body)}`);
    const call = await httpJson('POST', `/api/counters/${info.counterA.id}/call-next`, {}, authA);
    assert(call.status < 300, `call-next: ${JSON.stringify(call.body)}`);
    const calledNum = call.body.ticket?.ticketNumber || call.body.ticket?.ticket_number;
    assert(calledNum, 'called ticket number');

    await sleep(1200);
    ui = await readLayout(page);
    assert(ui.ticket === String(calledNum), `ticket after call: ${ui.ticket}`);
    assert(/^L0\d+$/.test(String(calledNum)), `ticket keeps prefix and leading zeros: ${calledNum}`);
    assert(ui.ticket !== String(parseInt(String(calledNum).replace(/\D/g, ''), 10)), 'ticket was not stripped to a bare integer');
    assert(!ui.ticketOutsidePane, `called ticket stays inside its panel ${JSON.stringify(ui.ticketBox)}`);
    assert(ui.attention === 'true' && ui.hasPulse, `blink active: ${JSON.stringify({ attention: ui.attention, hasPulse: ui.hasPulse })}`);
    assert(ui.audios === 0, 'still silent on call');
    assert(ui.org === ORG_NAME, 'org name remains after call');
    await shoot(page, 'after_call_blink.png');
    pass(`Call blink for ${calledNum}; silent`);

    await sleep(5200);
    const afterPulse = await readLayout(page);
    assert(afterPulse.attention === 'false', 'blink ends');
    assert(afterPulse.ticket === String(calledNum), 'ticket remains while serving');
    pass('Blink ends; ticket stays visible');

    console.log('\n[4] Recall blink + wrong-counter routing isolation');
    const recall = await httpJson('POST', `/api/counters/${info.counterA.id}/recall`, {}, authA);
    assert(recall.status < 300, `recall: ${JSON.stringify(recall.body)}`);
    await sleep(1000);
    const recallUi = await readLayout(page);
    assert(recallUi.attention === 'true' && recallUi.hasPulse, 'recall blink');
    assert(recallUi.audios === 0, 'silent on recall');
    await shoot(page, 'after_recall_blink.png');
    pass('Recall blink; silent');
    await sleep(5200);

    // Wrong counter id must not show this ticket
    const pageOther = await browser.newPage();
    await pageOther.setViewport({ width: 1280, height: 800 });
    const fakeId = '00000000-0000-4000-8000-000000000099';
    await pageOther.goto(`${BASE}/#/waiting/counter/${fakeId}`, { waitUntil: 'load', timeout: 30000 });
    await sleep(1500);
    const otherText = await pageOther.evaluate(() => document.body.innerText || '');
    assert(/unavailable|not found|Counter unavailable/i.test(otherText), 'unknown counter stays unavailable');
    pass('Counter-specific routing preserved (unknown UUID unavailable)');

    console.log('\n[5] Fit on common display sizes without scroll or clip');
    for (const size of [
      { w: 1920, h: 1080, name: 'tv' },
      { w: 1366, h: 768, name: 'ceiling' },
      { w: 1024, h: 600, name: 'short' }
    ]) {
      await page.setViewport({ width: size.w, height: size.h });
      await sleep(400);
      const fitted = await readLayout(page);
      assert(fitted.paneCount === 2, `${size.name} still has two panels`);
      if (fitted.paneBoxes.length === 2) {
        const [a, b] = fitted.paneBoxes;
        assert(Math.abs(a.top - b.top) < 2 && b.left > a.left, `${size.name} stays side by side`);
        const ratio = a.w / b.w;
        assert(ratio > 0.92 && ratio < 1.08, `${size.name} panes equal: ${a.w} vs ${b.w}`);
      }
      assert(!fitted.overflow, `${size.name} does not scroll`);
      assert(!fitted.labelOutsidePane && !fitted.ticketOutsidePane, `${size.name} figures stay inside their panels`);
      assert(!fitted.orgBox?.clipped && !fitted.nameOutsideHeader, `${size.name} organization name is not clipped`);
      assert(fitted.ticket === String(calledNum), `${size.name} still shows ${calledNum}`);
      assert(fitted.label === '3', `${size.name} still shows counter 3`);
      await shoot(page, `after_${size.name}.png`);
    }
    pass('1920x1080, 1366x768, and 1024x600 stay side by side without clipping');

    console.log('\n[6] Existing theme choices still recolor the same layout');
    await page.setViewport({ width: 1280, height: 800 });
    const themeExpectations = [
      { theme: 'light', bg: 'rgb(248, 250, 252)' },
      { theme: 'dark', bg: 'rgb(0, 0, 0)' },
      { theme: 'navy', bg: 'rgb(7, 21, 37)' },
      { theme: 'teal', bg: 'rgb(4, 47, 46)' }
    ];
    for (const themeCase of themeExpectations) {
      await info.pool.query(
        `UPDATE counters SET waiting_screen_settings = $2::jsonb WHERE id = $1`,
        [info.counterA.id, JSON.stringify({ colorTheme: themeCase.theme })]
      );
      await page.reload({ waitUntil: 'load', timeout: 30000 });
      await page.waitForSelector('.counter-patient-label', { timeout: 20000 });
      await sleep(700);
      const themed = await readLayout(page);
      assert(themed.appearance === themeCase.theme, `${themeCase.theme} attribute: ${themed.appearance}`);
      assert(themed.bg === themeCase.bg, `${themeCase.theme} background ${themed.bg}`);
      assert(themed.captions[0] === 'COUNTER' && themed.captions[1] === 'NOW SERVING', `${themeCase.theme} keeps captions`);
      assert(themed.label === '3' && themed.ticket === String(calledNum), `${themeCase.theme} keeps live figures`);
      assert(themed.audios === 0 && themed.noAudio === 'true', `${themeCase.theme} stays silent`);
      assert(!themed.overflow && !themed.labelOutsidePane && !themed.ticketOutsidePane && !themed.nameOutsideHeader, `${themeCase.theme} does not clip`);
      await shoot(page, `after_theme_${themeCase.theme}.png`);
    }
    pass('Light, dark, navy, and teal themes keep the layout and recolor it');

    report.success = true;
    report.artifacts = fs.readdirSync(ARTIFACT).filter((f) => f.endsWith('.png'));
  } catch (err) {
    report.success = false;
    report.failed.push(err.message);
    console.error('\n❌', err.message);
    if (backend) console.error((backend.log?.() || '').slice(-2000));
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (backend?.proc) backend.proc.kill(); } catch (_) {}
    try { if (info?.pool) await info.pool.end(); } catch (_) {}
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(ARTIFACT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(`\nReport: ${path.join(ARTIFACT, 'report.json')}`);
    console.log(`Passed: ${report.passed.length}; Failed: ${report.failed.length}`);
  }

  if (!report.success) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
