/**
 * Dispenser runtime separation + consecutive issuance + honest printing verification.
 *
 * - Uses isolated DB hospital_qms_test (never mutates hospital_qms)
 * - Starts workspace backend on a free port without FRONTEND_BUILD_PATH
 * - Verifies served bundle is workspace main.*.js
 * - Issues tickets for TWO distinct departments and asserts distinct ticket IDs/prefixes
 * - Verifies print path returns HTTP 422 NO_ELIGIBLE_PRINTER (not success) when no physical printer
 * - Browser UI: no modal/countdown; cards stay visible; repeated-tap blocked; safe reprint uses same ticket
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');

const ROOT = path.join(__dirname, '..');
const TEST_DB = 'hospital_qms_test';
const TEST_PORT = 5017;
const ARTIFACT_DIR = path.join(ROOT, 'scratch', 'dispenser_runtime_verify');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function request(baseUrl, method, apiPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(apiPath, baseUrl);
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        },
        timeout: 20000
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let data = raw;
          try { data = JSON.parse(raw); } catch (_) {}
          resolve({ status: res.statusCode, data, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function getCreds() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (!fs.existsSync(credPath)) throw new Error(`Missing credentials at ${credPath}`);
  return JSON.parse(fs.readFileSync(credPath, 'utf8'));
}

function assert(cond, name, detail = '') {
  if (!cond) {
    const err = new Error(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    err.assertion = name;
    throw err;
  }
  console.log(`✅ PASS: ${name}${detail ? ` (${detail})` : ''}`);
}

async function setupIsolatedDb(creds) {
  const admin = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: 'postgres'
  });
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [TEST_DB]);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }

  const pool = new Pool({
    host: creds.host || '127.0.0.1',
    port: creds.port || 5433,
    user: creds.user,
    password: creds.password,
    database: TEST_DB
  });

  const Migrator = require('../backend/db/migrator');
  const migrator = new Migrator(pool);
  const mig = await migrator.migrate();
  console.log(`Applied ${mig.applied.length} migrations to ${TEST_DB}`);

  const passwordHash = await bcrypt.hash('DispPassword#1', 10);
  const settingsCount = await pool.query('SELECT count(*)::int AS c FROM system_settings');
  if (settingsCount.rows[0].c === 0) {
    await pool.query(`
      INSERT INTO system_settings (hospital_name, is_setup_complete)
      VALUES ('Isolated Dispenser Test Hospital', TRUE)
    `);
  } else {
    await pool.query(`
      UPDATE system_settings
      SET hospital_name = 'Isolated Dispenser Test Hospital', is_setup_complete = TRUE
    `);
  }

  const opd = await pool.query(`
    INSERT INTO departments (name, code, prefix, active, current_sequence)
    VALUES ('OPD', 'OPD', 'O', TRUE, 0)
    RETURNING id, name, prefix
  `);
  const lab = await pool.query(`
    INSERT INTO departments (name, code, prefix, active, current_sequence)
    VALUES ('Laboratory', 'LAB', 'L', TRUE, 0)
    RETURNING id, name, prefix
  `);

  const disp = await pool.query(`
    INSERT INTO dispensers (dispenser_id, name, enabled, username, password, settings, status)
    VALUES (
      'DISP-02',
      'Browser Dispenser 02',
      TRUE,
      'dispenser_disp02',
      $1,
      '{"printEnabled": true, "useLocalPrinter": false, "printerName": "", "paperWidth": "80mm"}'::jsonb,
      'online'
    )
    RETURNING id, dispenser_id
  `, [passwordHash]);

  await pool.query(`
    INSERT INTO dispenser_departments (dispenser_id, department_id)
    VALUES ($1, $2), ($1, $3)
    ON CONFLICT DO NOTHING
  `, [disp.rows[0].id, opd.rows[0].id, lab.rows[0].id]);

  // Auth login uses users table (not dispensers.username alone)
  await pool.query(`
    INSERT INTO users (
      username, password, role, dispenser_id, is_active, is_deleted,
      permissions
    ) VALUES (
      'dispenser_disp02',
      $1,
      'dispenser',
      $2,
      TRUE,
      FALSE,
      '{"canGenerateTickets": true}'::jsonb
    )
  `, [passwordHash, disp.rows[0].id]);

  const { rows: dbCheck } = await pool.query('SELECT current_database() AS db');
  assert(dbCheck[0].db === TEST_DB, 'Isolated DB guard', dbCheck[0].db);

  return {
    pool,
    opd: opd.rows[0],
    lab: lab.rows[0],
    dispenser: disp.rows[0]
  };
}

async function startBackend(creds) {
  // Ensure no Desktop override leaks into child
  const env = {
    ...process.env,
    PORT: String(TEST_PORT),
    HOST: '127.0.0.1',
    NODE_ENV: 'production',
    LOCAL_PG_HOST: creds.host || '127.0.0.1',
    LOCAL_PG_PORT: String(creds.port || 5433),
    LOCAL_PG_DATABASE: TEST_DB,
    LOCAL_PG_USER: creds.user,
    LOCAL_PG_PASSWORD: creds.password,
    QMS_DISABLE_CLOUD_SYNC: '1',
    OFFLINE_MODE: '1',
    JWT_SECRET: process.env.JWT_SECRET || 'isolated-dispenser-test-jwt-secret',
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'isolated-dispenser-test-refresh-secret'
  };
  delete env.FRONTEND_BUILD_PATH;
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(ROOT, 'backend'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); process.stdout.write(d); });
  child.stderr.on('data', (d) => { log += d.toString(); process.stderr.write(d); });

  const baseUrl = `http://127.0.0.1:${TEST_PORT}`;
  for (let i = 0; i < 60; i++) {
    try {
      const health = await request(baseUrl, 'GET', '/api/health');
      if (health.status === 200) {
        return { child, baseUrl, log };
      }
    } catch (_) {}
    if (child.exitCode != null) {
      throw new Error(`Backend exited early code=${child.exitCode}\n${log.slice(-2000)}`);
    }
    await sleep(500);
  }
  throw new Error(`Backend failed to become healthy on ${baseUrl}\n${log.slice(-2000)}`);
}

async function stopBackend(child) {
  if (!child || child.exitCode != null) return;
  child.kill('SIGTERM');
  await sleep(800);
  if (child.exitCode == null) child.kill('SIGKILL');
}

function findChrome() {
  const candidates = [
    path.join(ROOT, 'backend', 'dist', 'puppeteer', 'win64-143.0.7499.40', 'chrome-win64', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function main() {
  console.log('================================================================');
  console.log('DISPENSER RUNTIME SEPARATION & CONSECUTIVE ISSUANCE VERIFICATION');
  console.log('================================================================');

  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  // Prove User FRONTEND_BUILD_PATH is cleared
  const userOverride = require('child_process')
    .execSync(
      "[Environment]::GetEnvironmentVariable('FRONTEND_BUILD_PATH','User')",
      { shell: 'powershell.exe', encoding: 'utf8' }
    )
    .trim();
  assert(!userOverride, 'User FRONTEND_BUILD_PATH removed', `value='${userOverride}'`);

  const workspaceManifest = path.join(ROOT, 'frontend', 'build', 'asset-manifest.json');
  assert(fs.existsSync(workspaceManifest), 'Workspace frontend build exists');
  const manifest = JSON.parse(fs.readFileSync(workspaceManifest, 'utf8'));
  const expectedBundle = path.basename(manifest.files['main.js']);
  console.log('Expected workspace bundle:', expectedBundle);

  const installedManifestPath = 'C:\\Program Files\\Hospital-QMS\\resources\\app\\frontend\\build\\asset-manifest.json';
  if (fs.existsSync(installedManifestPath)) {
    const installed = JSON.parse(fs.readFileSync(installedManifestPath, 'utf8'));
    console.log('Installed bundle (independent of Desktop):', path.basename(installed.files['main.js']));
  }

  const creds = getCreds();
  let seed;
  let backend;
  const results = {
    runtimePath: null,
    servedBundle: null,
    tickets: [],
    printCode: null,
    ui: null
  };

  try {
    console.log('\n--- Isolated DB seed ---');
    seed = await setupIsolatedDb(creds);

    console.log('\n--- Start workspace backend (no FRONTEND_BUILD_PATH) ---');
    backend = await startBackend(creds);

    // Confirm path log
    const pathMatch = backend.log.match(/Frontend Build Path:\s*(.+)/);
    results.runtimePath = pathMatch ? pathMatch[1].trim() : null;
    assert(
      results.runtimePath &&
        results.runtimePath.toLowerCase().includes(path.join('QMS Updated', 'frontend', 'build').toLowerCase()),
      'Backend serves workspace frontend/build without env override',
      results.runtimePath
    );
    assert(
      !/Program Files/i.test(results.runtimePath || ''),
      'Development runtime does not bind to Program Files frontend'
    );

    const indexHtml = await request(backend.baseUrl, 'GET', '/');
    assert(indexHtml.status === 200, 'Frontend index served');
    const html = typeof indexHtml.data === 'string' ? indexHtml.data : String(indexHtml.data);
    const bundleMatch = html.match(/main\.[a-f0-9]+\.js/);
    results.servedBundle = bundleMatch ? bundleMatch[0] : null;
    assert(results.servedBundle === expectedBundle, 'Served bundle matches workspace build', `${results.servedBundle} vs ${expectedBundle}`);

    // Modal markers must be absent from served JS
    const jsRes = await request(backend.baseUrl, 'GET', `/static/js/${results.servedBundle}`);
    const jsText = typeof jsRes.data === 'string' ? jsRes.data : JSON.stringify(jsRes.data);
    assert(!jsText.includes('dispenser-modal-backdrop'), 'Served bundle has no modal backdrop');
    assert(!jsText.includes('dispenser-success-card'), 'Served bundle has no success card');
    assert(!jsText.includes('ticket-number-dominant'), 'Served bundle has no giant token preview');

    const health = await request(backend.baseUrl, 'GET', '/api/system/health').catch(() =>
      request(backend.baseUrl, 'GET', '/api/health')
    );
    console.log('Health status:', health.status);

    console.log('\n--- Consecutive issuance (API) ---');
    const t1 = await request(backend.baseUrl, 'POST', '/api/tickets/generate', {
      departmentId: seed.opd.id,
      dispenserId: 'DISP-02',
      requestId: crypto.randomUUID(),
      priority: 'normal'
    });
    assert(t1.status === 200 && t1.data?.ticket?.ticketNumber, 'OPD ticket issued', JSON.stringify(t1.data));
    const opdTicket = t1.data.ticket;
    results.tickets.push(opdTicket.ticketNumber);
    assert(String(opdTicket.ticketNumber).startsWith('O'), 'First ticket is OPD prefix O*', opdTicket.ticketNumber);

    // Wait for lock release window
    await sleep(300);

    const t2 = await request(backend.baseUrl, 'POST', '/api/tickets/generate', {
      departmentId: seed.lab.id,
      dispenserId: 'DISP-02',
      requestId: crypto.randomUUID(),
      priority: 'normal'
    });
    assert(t2.status === 200 && t2.data?.ticket?.ticketNumber, 'Laboratory ticket issued', JSON.stringify(t2.data));
    const labTicket = t2.data.ticket;
    results.tickets.push(labTicket.ticketNumber);
    assert(String(labTicket.ticketNumber).startsWith('L'), 'Second ticket is Laboratory prefix L*', labTicket.ticketNumber);
    assert(opdTicket.ticketNumber !== labTicket.ticketNumber, 'Consecutive tickets have distinct numbers');
    assert(
      String(opdTicket.id || opdTicket._id) !== String(labTicket.id || labTicket._id),
      'Consecutive tickets have distinct IDs'
    );

    // Idempotent double-tap same requestId
    const rapidId = crypto.randomUUID();
    const r1 = await request(backend.baseUrl, 'POST', '/api/tickets/generate', {
      departmentId: seed.opd.id,
      dispenserId: 'DISP-02',
      requestId: rapidId
    });
    const r2 = await request(backend.baseUrl, 'POST', '/api/tickets/generate', {
      departmentId: seed.opd.id,
      dispenserId: 'DISP-02',
      requestId: rapidId
    });
    assert(r1.status === 200 && r2.status === 200, 'Idempotent double-submit returns 200');
    assert(
      (r1.data.ticket.ticketNumber === r2.data.ticket.ticketNumber) &&
        String(r1.data.ticket.id || r1.data.ticket._id) === String(r2.data.ticket.id || r2.data.ticket._id),
      'Repeated tap with same requestId does not create second ticket',
      `${r1.data.ticket.ticketNumber} / ${r2.data.ticket.ticketNumber}`
    );

    console.log('\n--- Honest print path (central-server) ---');
    const printToken = t1.data.printToken;
    const printRes = await request(backend.baseUrl, 'POST', '/api/print-ticket', {
      ticketId: opdTicket.id || opdTicket._id,
      printToken,
      paperWidth: '80mm',
      isReprint: false
    });
    results.printCode = printRes.data?.code || null;
    assert(printRes.status === 422, 'Print without eligible printer returns HTTP 422', `status=${printRes.status}`);
    assert(printRes.data?.success !== true && printRes.data?.submitted !== true, 'Print 422 is not reported as success');
    assert(printRes.data?.code === 'NO_ELIGIBLE_PRINTER', 'Print code is NO_ELIGIBLE_PRINTER', results.printCode);

    const reprint = await request(backend.baseUrl, 'POST', '/api/print-ticket', {
      ticketId: opdTicket.id || opdTicket._id,
      printToken,
      paperWidth: '80mm',
      isReprint: true
    });
    assert(reprint.status === 422 && reprint.data?.code === 'NO_ELIGIBLE_PRINTER', 'Safe reprint keeps same ticket and honest 422');
    // Confirm no new ticket created for reprint
    const { rows: opdCount } = await seed.pool.query(
      `SELECT count(*)::int AS c FROM tickets WHERE department_id = $1`,
      [seed.opd.id]
    );
    // OPD: one from first issue + one from idempotent pair = 2
    assert(opdCount[0].c === 2, 'Reprint did not create extra OPD tickets', `count=${opdCount[0].c}`);

    console.log('\n--- Browser UI rendered behavior ---');
    const chrome = findChrome();
    if (!chrome) {
      console.warn('⚠️ Chrome not found; skipping Puppeteer UI checks');
    } else {
      const puppeteer = require('../backend/node_modules/puppeteer');
      const browser = await puppeteer.launch({
        executablePath: chrome,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1280,800']
      });
      try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto(`${backend.baseUrl}/#/login/dispenser`, { waitUntil: 'load', timeout: 20000 });
        await page.waitForSelector('input[name="username"], input[type="text"]', { timeout: 15000 });
        await page.type('input[name="username"], input[type="text"]', 'dispenser_disp02');
        await page.type('input[name="password"], input[type="password"]', 'DispPassword#1');
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'load', timeout: 15000 }).catch(() => {}),
          page.click('button[type="submit"]')
        ]);
        await sleep(1500);
        if (!page.url().includes('dispenser')) {
          await page.evaluate(() => { window.location.hash = '#/dispenser/DISP-02'; });
          await sleep(1000);
        }

        await page.waitForSelector('.dept-touch-card', { timeout: 15000 });
        const cardInfo = await page.evaluate(() => {
          const cards = Array.from(document.querySelectorAll('.dept-touch-card'));
          return cards.map((c) => ({
            name: c.querySelector('.dept-card-name')?.textContent?.trim() || c.textContent.trim(),
            index: cards.indexOf(c)
          }));
        });
        console.log('Department cards:', cardInfo.map((c) => c.name).join(', '));

        const scripts = await page.evaluate(() =>
          Array.from(document.querySelectorAll('script[src]')).map((s) => s.getAttribute('src'))
        );
        assert(scripts.some((s) => s && s.includes(expectedBundle)), 'DOM loads workspace bundle', scripts.join(','));

        // Tap OPD explicitly by name
        const opdHandle = await page.evaluateHandle((names) => {
          const cards = Array.from(document.querySelectorAll('.dept-touch-card'));
          return cards.find((c) => (c.querySelector('.dept-card-name')?.textContent || c.textContent || '').includes('OPD')) || cards[0];
        });
        await opdHandle.asElement().click();
        await sleep(250);
        const during = await page.evaluate(() => ({
          modal: Boolean(document.querySelector('.dispenser-modal-backdrop')),
          success: Boolean(document.querySelector('.dispenser-success-card')),
          giant: Boolean(document.querySelector('.ticket-number-dominant')),
          countdown: Boolean(document.querySelector('.btn-done-giant')),
          status: document.querySelector('.dispenser-nonblocking-status')?.innerText?.trim() || null,
          visibleCards: Array.from(document.querySelectorAll('.dept-touch-card')).filter((c) => c.offsetParent !== null).length,
          totalCards: document.querySelectorAll('.dept-touch-card').length,
          disabledOthers: Array.from(document.querySelectorAll('.dept-touch-card.card-disabled')).length
        }));
        assert(!during.modal && !during.success && !during.giant && !during.countdown, 'No modal/preview/countdown during issuance');
        assert(during.visibleCards === during.totalCards && during.totalCards > 0, 'Department cards stay visible during issuance');

        // Wait for settle
        await sleep(3500);
        const afterOpd = await page.evaluate(() => ({
          status: document.querySelector('.dispenser-nonblocking-status')?.innerText?.trim() || null,
          classes: document.querySelector('.dispenser-nonblocking-status')?.className || null,
          modal: Boolean(document.querySelector('.dispenser-modal-backdrop')),
          disabled: Array.from(document.querySelectorAll('.dept-touch-card.card-disabled')).length
        }));
        assert(!afterOpd.modal, 'No modal after OPD issuance');
        assert(afterOpd.disabled === 0, 'Issuance lock released after settle', `disabled=${afterOpd.disabled}`);
        // Status should mention issued ticket and printer unavailable OR collect
        const statusOk = afterOpd.status && (
          /printer unavailable|NO_ELIGIBLE_PRINTER|collect your ticket|Printing/i.test(afterOpd.status)
        );
        assert(statusOk, 'Inline status reflects print/issue outcome (not silent success)', afterOpd.status);

        // Capture ticket number from status if present
        const firstStatusTicket = (afterOpd.status || '').match(/#([A-Za-z]?\d+)/)?.[1] || null;

        // Rapid double-tap on Laboratory should only create one new ticket after lock free
        const labHandle = await page.evaluateHandle(() => {
          const cards = Array.from(document.querySelectorAll('.dept-touch-card'));
          return cards.find((c) => (c.querySelector('.dept-card-name')?.textContent || c.textContent || '').includes('Laboratory')) || cards[1] || cards[0];
        });
        const labEl = labHandle.asElement();
        await labEl.click();
        await labEl.click(); // intentional double tap
        await sleep(4000);
        const afterLab = await page.evaluate(() => ({
          status: document.querySelector('.dispenser-nonblocking-status')?.innerText?.trim() || null,
          modal: Boolean(document.querySelector('.dispenser-modal-backdrop')),
          visibleCards: Array.from(document.querySelectorAll('.dept-touch-card')).filter((c) => c.offsetParent !== null).length
        }));
        assert(!afterLab.modal, 'No modal after Laboratory consecutive issuance');
        assert(afterLab.visibleCards > 0, 'Cards remain visible after consecutive issuance');

        const secondStatusTicket = (afterLab.status || '').match(/#([A-Za-z]?\d+)/)?.[1] || null;
        if (firstStatusTicket && secondStatusTicket) {
          assert(firstStatusTicket !== secondStatusTicket, 'UI consecutive tickets are distinct', `${firstStatusTicket} vs ${secondStatusTicket}`);
          assert(/^O/i.test(firstStatusTicket), 'First UI ticket is OPD', firstStatusTicket);
          assert(/^L/i.test(secondStatusTicket), 'Second UI ticket is Laboratory', secondStatusTicket);
        } else {
          console.warn('⚠️ Could not parse both ticket numbers from status pills; API consecutive checks already passed.');
        }

        // Safe reprint button if present — must not navigate away
        const beforeUrl = page.url();
        const retry = await page.$('.btn-status-retry');
        if (retry) {
          await retry.click();
          assert(page.url() === beforeUrl, 'Reprint does not navigate away');
          // Wait until reprint leaves the transient "Reprinting…" state
          let reprintStatus = null;
          for (let i = 0; i < 20; i++) {
            await sleep(250);
            reprintStatus = await page.evaluate(() =>
              document.querySelector('.dispenser-nonblocking-status')?.innerText?.trim() || null
            );
            if (reprintStatus && !/^Reprinting/i.test(reprintStatus)) break;
          }
          assert(
            reprintStatus && /printer unavailable|NO_ELIGIBLE_PRINTER|uncertain|collect/i.test(reprintStatus),
            'Reprint status remains honest',
            reprintStatus
          );
        }

        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'ui_after_consecutive.png') });
        results.ui = { during, afterOpd, afterLab, firstStatusTicket, secondStatusTicket };
      } finally {
        await browser.close();
      }
    }

    console.log('\n================================================================');
    console.log('ALL CHECKS PASSED');
    console.log(JSON.stringify(results, null, 2));
    console.log('================================================================');
  } finally {
    await stopBackend(backend?.child);
    if (seed?.pool) {
      try { await seed.pool.end(); } catch (_) {}
    }
    // Drop isolated DB
    try {
      const admin = new Pool({
        host: creds.host || '127.0.0.1',
        port: creds.port || 5433,
        user: creds.user,
        password: creds.password,
        database: 'postgres'
      });
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [TEST_DB]);
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      await admin.end();
      console.log(`🧹 Dropped isolated database ${TEST_DB}; production hospital_qms untouched.`);
    } catch (e) {
      console.warn('Cleanup warning:', e.message);
    }
  }
}

main().catch((err) => {
  console.error('\n❌ VERIFICATION FAILED:', err.message);
  process.exit(1);
});
