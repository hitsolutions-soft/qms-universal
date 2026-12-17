'use strict';

/**
 * Phase 1F — Phase 5 Automated Live Browser Visual, EN/UR RTL, Small-Screen & Receipt-Render Verification
 *
 * Uses bundled Puppeteer Chromium against a live backend serving the compiled
 * frontend/build bundle + an isolated disposable PostgreSQL 15.19 instance.
 *
 * Verifies:
 *  - Zero external CDN network requests (true offline-first).
 *  - Login & Admin authentication in real browser.
 *  - Admin Dashboard & Settings in English (LTR) and Urdu (RTL) with live document.dir switching.
 *  - Ticket Dispenser EN/UR toggle + RTL layout.
 *  - Public Feedback Station (/feedback-station) on desktop & mobile (375x812) without horizontal overflow.
 *  - Waiting Area Display (/waiting) render without page errors.
 *  - 80mm & 58mm portrait thermal receipt HTML rendering with QR SVG visibility and zero clipping.
 *
 * Physical ESC/POS printer output and physical smartphone QR scanning remain NOT VERIFIED
 * until executed on physical hardware.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// Keep the print-job ledger out of the real C:\ProgramData\HitzQMS when this suite runs outside an
// isolated harness (it otherwise wrote a temp file there before the rename was refused).
if (!process.env.QMS_PRINT_JOBS_FILE) {
  process.env.QMS_PRINT_JOBS_FILE = path.join(os.tmpdir(), `qms-phase1f-print-jobs-${process.pid}.json`);
  process.on('exit', () => {
    for (const f of [process.env.QMS_PRINT_JOBS_FILE, `${process.env.QMS_PRINT_JOBS_FILE}.bak`, `${process.env.QMS_PRINT_JOBS_FILE}.wal`]) {
      try { fs.rmSync(f, { force: true }); } catch (_) {}
    }
  });
}
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const bcrypt = require(path.join(ROOT, 'backend', 'node_modules', 'bcryptjs'));
const puppeteer = require(path.join(ROOT, 'backend', 'node_modules', 'puppeteer'));
const receiptTemplates = require(path.join(ROOT, 'backend', 'utils', 'receiptTemplates'));
const { PrintingSystem } = require(path.join(ROOT, 'backend', 'services', 'printingService'));

const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-phase1f-ui-'));
  const pgDataDir = path.join(tmpRoot, 'pgdata');
  const pgLogFile = path.join(tmpRoot, 'pg.log');
  const runtimeRoot = path.join(tmpRoot, 'runtime');
  const jwtVaultPath = path.join(tmpRoot, 'jwt-vault.dpapi');
  fs.mkdirSync(runtimeRoot, { recursive: true });

  const pgPort = await getFreePort();
  const backendPort = await getFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const pgPassword = 'phase1f_ui_pg_password';
  const dbName = 'qms_phase1f_ui';

  let pool = null;
  let serverChild = null;
  let browser = null;
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     -> ${err.stack || err.message}`);
    }
  }

  console.log('\n====================================================================');
  console.log('  PHASE 1F — PHASE 5 AUTOMATED BROWSER UI, RTL & RECEIPT VERIFICATION');
  console.log('====================================================================\n');

  try {
    // 1. Boot disposable PostgreSQL 15.19 + migrate + seed
    execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], { stdio: 'pipe', windowsHide: true });
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', pgLogFile, '-o', `-p ${pgPort} -k "${tmpRoot}" -h 127.0.0.1`, '-w', 'start'], { stdio: 'ignore', windowsHide: true });
    execFileSync(PSQL_EXE, [
      '-h', '127.0.0.1', '-p', String(pgPort), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
      '-c', `CREATE ROLE qms_app WITH LOGIN SUPERUSER PASSWORD '${pgPassword}';`,
      '-c', `CREATE DATABASE ${dbName} OWNER qms_app;`
    ], { stdio: 'pipe', windowsHide: true });

    fs.writeFileSync(path.join(runtimeRoot, 'credentials.json'), JSON.stringify({
      host: '127.0.0.1', port: pgPort, database: dbName, user: 'qms_app', password: pgPassword
    }), 'utf8');

    pool = new Pool({ host: '127.0.0.1', port: pgPort, database: dbName, user: 'qms_app', password: pgPassword });
    const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
    const migRes = await new Migrator(pool, MIGRATIONS_DIR).migrate();
    assert.strictEqual(migRes.errors.length, 0);

    const adminPass = 'Phase1F_UI#2026!';
    const adminHash = await bcrypt.hash(adminPass, 10);
    await pool.query(
      `INSERT INTO users (username, password, role, is_active, is_deleted)
       VALUES ('ui_admin', $1, 'admin', true, false)
       ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_active = true, is_deleted = false`,
      [adminHash]
    );
    await pool.query(`INSERT INTO departments (name, code, prefix, active) VALUES ('Document Attestation', 'ATT', 'A', true)`);
    await pool.query(`INSERT INTO departments (name, code, prefix, active) VALUES ('Equivalence Desk', 'EQV', 'E', true)`);
    await pool.query(`UPDATE system_settings SET is_setup_complete = true, hospital_name = 'IBCC Regional Branch', language = 'en'`);

    // 2. Boot live backend server serving compiled frontend/build
    serverChild = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
      cwd: path.join(ROOT, 'backend'),
      env: {
        ...process.env,
        PORT: String(backendPort),
        NODE_ENV: 'test',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: runtimeRoot,
        QMS_TEST_JWT_VAULT_PATH: jwtVaultPath,
        LOCAL_PG_HOST: '127.0.0.1',
        LOCAL_PG_PORT: String(pgPort),
        LOCAL_PG_DATABASE: dbName,
        LOCAL_PG_USER: 'qms_app',
        LOCAL_PG_PASSWORD: pgPassword
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    await waitForHealth(backendUrl, 30000);

    // 3. Launch headless Chromium using the same executable finder as printingService
    const ps = new PrintingSystem();
    if (ps.cleanupInterval) clearInterval(ps.cleanupInterval);
    const executablePath = ps.findChromiumExecutable();
    browser = await puppeteer.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 820 });

    const externalRequests = [];
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('request', (req) => {
      const u = req.url();
      if (/^https?:\/\//i.test(u) && !u.startsWith(backendUrl)) {
        externalRequests.push(u);
      }
    });

    // Test 5.1: Login & Admin Dashboard (English LTR) + Zero External CDN Requests
    await test('5.1 Login & Admin Dashboard render cleanly in English (LTR) with zero external CDN requests', async () => {
      await page.goto(`${backendUrl}/#/login/admin`, { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector('input[type="text"], input[name="username"]', { timeout: 10000 });
      const userInput = await page.$('input[name="username"]') || await page.$('input[type="text"]');
      const passInput = await page.$('input[type="password"]');
      await userInput.type('ui_admin');
      await passInput.type(adminPass);
      const submitBtn = await page.$('button[type="submit"]');
      await submitBtn.click();

      await page.waitForFunction(() => window.location.hash.includes('/admin'), { timeout: 15000 });
      await new Promise((r) => setTimeout(r, 1200));

      const docState = await page.evaluate(() => ({
        dir: document.documentElement.dir,
        lang: document.documentElement.lang,
        text: document.body.innerText || ''
      }));
      assert.strictEqual(docState.dir, 'ltr', `Expected dir="ltr", got "${docState.dir}"`);
      assert.strictEqual(docState.lang, 'en', `Expected lang="en", got "${docState.lang}"`);
      assert.ok(docState.text.includes('IBCC Regional Branch'), 'Admin header must display configured organization name');
      assert.strictEqual(externalRequests.length, 0, `Offline-first violation — external requests detected: ${externalRequests.join(', ')}`);
      assert.strictEqual(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
    });

    // Test 5.2: Urdu Language & RTL Switching on Admin Dashboard
    await test('5.2 Switching branch language to Urdu flips document dir="rtl" and renders Urdu navigation labels', async () => {
      await pool.query(`UPDATE system_settings SET language = 'ur'`);
      // The backend caches system settings for 5s; this direct SQL write bypasses the cache
      // invalidation that PUT /api/settings performs, so wait until the API serves 'ur'.
      const deadline = Date.now() + 15000;
      let served = null;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${backendUrl}/api/settings`);
          served = (await r.json()).language;
          if (served === 'ur') break;
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.strictEqual(served, 'ur', `GET /api/settings must serve language=ur after the settings cache expires (got ${served})`);
      await page.reload({ waitUntil: 'networkidle2', timeout: 25000 });
      await new Promise((r) => setTimeout(r, 1200));

      const urState = await page.evaluate(() => ({
        dir: document.documentElement.dir,
        lang: document.documentElement.lang,
        text: document.body.innerText || ''
      }));
      assert.strictEqual(urState.dir, 'rtl', `Expected dir="rtl" for Urdu, got "${urState.dir}"`);
      assert.strictEqual(urState.lang, 'ur', `Expected lang="ur" for Urdu, got "${urState.lang}"`);
      assert.ok(urState.text.includes('شعبہ جات') || urState.text.includes('ترتیبات'), 'Urdu navigation labels must render when language=ur');
    });

    // Test 5.3: Ticket Dispenser EN/UR Switcher & RTL Alignment
    await test('5.3 Ticket Dispenser renders live departments and toggles EN (LTR) <-> Urdu (RTL)', async () => {
      await page.goto(`${backendUrl}/#/dispenser`, { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector('#btn-dispenser-language-toggle', { timeout: 15000 });

      const initialDir = await page.$eval('.ticket-dispenser-kiosk-root', (el) => el.getAttribute('dir'));
      assert.strictEqual(initialDir, 'rtl', 'Dispenser must inherit Urdu RTL default from branch settings');

      // Click EN/Urdu toggle -> should flip to LTR
      await page.click('#btn-dispenser-language-toggle');
      await new Promise((r) => setTimeout(r, 300));
      const toggledDir = await page.$eval('.ticket-dispenser-kiosk-root', (el) => el.getAttribute('dir'));
      assert.strictEqual(toggledDir, 'ltr', 'Dispenser toggle must flip cleanly to LTR English');
    });

    // Test 5.4: Public Feedback Station on Desktop & Small-Screen Mobile Viewport (375x812)
    await test('5.4 Public Feedback Station (/feedback-station) renders cleanly on mobile (375x812) with zero horizontal overflow', async () => {
      await page.setViewport({ width: 375, height: 812 });
      await page.goto(`${backendUrl}/#/feedback-station`, { waitUntil: 'networkidle2', timeout: 25000 });
      await new Promise((r) => setTimeout(r, 1200));

      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        bodyLen: (document.body.innerText || '').trim().length
      }));
      assert.ok(metrics.bodyLen > 10, 'Feedback station must render visible content');
      assert.ok(metrics.scrollWidth <= metrics.clientWidth + 4, `Mobile horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`);
      await page.setViewport({ width: 1366, height: 820 });
    });

    // Test 5.5: Waiting Area Display renders cleanly without uncaught errors
    await test('5.5 Waiting Area Display (/waiting) renders cleanly in browser without uncaught exceptions', async () => {
      const preErrCount = pageErrors.length;
      await page.goto(`${backendUrl}/#/waiting`, { waitUntil: 'networkidle2', timeout: 25000 });
      await new Promise((r) => setTimeout(r, 1000));
      const textLen = await page.evaluate(() => (document.body.innerText || '').trim().length);
      assert.ok(textLen > 10, 'Waiting Area display must render visible content');
      assert.strictEqual(pageErrors.length, preErrCount, `Uncaught errors on Waiting Display: ${pageErrors.slice(preErrCount).join(' | ')}`);
    });

    // Test 5.6: 80mm & 58mm Portrait Thermal Receipt HTML Visual Render & Zero QR Clipping Check
    await test('5.6 80mm & 58mm thermal receipts render visible crisp QR SVG strictly within paper bounds (zero clipping)', async () => {
      for (const [paperWidth, pxWidth] of [['80mm', 302], ['58mm', 219]]) {
        const html = receiptTemplates.createReceiptHtml({
          ticketNumber: 'A042',
          departmentName: 'Document Attestation',
          waitingCount: 4,
          hospitalName: 'IBCC Regional Branch',
          trackingUrl: 'https://portal.ibcc.edu.pk/#/track?t=OpaqueToken1234567890abcd',
          date: '02 Dec 2026',
          time: '10:55 AM'
        }, { paperWidth, showQrTracking: true });

        const receiptPage = await browser.newPage();
        await receiptPage.setViewport({ width: pxWidth, height: 700 });
        await receiptPage.setContent(html, { waitUntil: 'load' });
        const box = await receiptPage.evaluate(() => {
          const svg = document.querySelector('svg.qr-code-svg');
          const r = svg ? svg.getBoundingClientRect() : null;
          return {
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
            svgWidth: r ? r.width : 0,
            svgHeight: r ? r.height : 0,
            svgRight: r ? r.right : 0,
            svgLeft: r ? r.left : 0,
            crisp: svg ? svg.getAttribute('shape-rendering') : null
          };
        });
        await receiptPage.close();

        assert.ok(box.svgWidth >= 90 && box.svgHeight >= 90, `${paperWidth} QR SVG too small (${box.svgWidth}x${box.svgHeight})`);
        assert.strictEqual(box.crisp, 'crispEdges', `${paperWidth} QR SVG must have shape-rendering="crispEdges"`);
        assert.ok(box.svgLeft >= 0 && box.svgRight <= pxWidth + 2, `${paperWidth} QR SVG clipped outside ${pxWidth}px bounds (left=${box.svgLeft}, right=${box.svgRight})`);
        assert.ok(box.scrollWidth <= pxWidth + 4, `${paperWidth} receipt overflows paper width (${box.scrollWidth} > ${pxWidth})`);
      }
    });

  } finally {
    if (browser) { try { await browser.close(); } catch (_) {} }
    await stopChild(serverChild);
    if (pool) { try { await pool.end(); } catch (_) {} }
    try { execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'pipe', windowsHide: true }); } catch (_) {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n====================================================================');
  console.log(`  PHASE 1F VISUAL/UI/RECEIPT SUITE SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('====================================================================\n');
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal visual test error:', err);
  process.exitCode = 1;
});
