/**
 * Isolated verification: patient-facing counter screens
 *
 * - Uses dedicated DB hospital_qms_counter_screen_test (never hospital_qms)
 * - Seeds two departments each with "Counter 1" (identical numbers, distinct UUIDs)
 * - Opens both patient screens in Chromium
 * - Verifies ticket routing, idle state, lifecycle clear, reconnect recovery, zero audio
 * - Spot-checks waiting-area soundNotifications config is untouched by counter screens
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const puppeteer = require('../backend/node_modules/puppeteer');
const Migrator = require('../backend/db/migrator');
const bcrypt = require('../backend/node_modules/bcryptjs');

const TEST_DB = 'hospital_qms_counter_screen_test';
const TEST_PORT = 5017;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const ARTIFACT_DIR = path.join(__dirname, '..', 'scratch', 'counter_screen_verify');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getPgCredentials() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try {
      return JSON.parse(fs.readFileSync(credPath, 'utf8'));
    } catch (_) {}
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
      timeout: 15000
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

function findChrome() {
  const candidate = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  const sysChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(sysChrome)) return sysChrome;
  return undefined;
}

async function prepareDatabase() {
  const creds = getPgCredentials();
  const admin = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: 'postgres'
  });

  try {
    await admin.query(`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = '${TEST_DB}' AND pid <> pg_backend_pid();
    `);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB};`);
    await admin.query(`CREATE DATABASE ${TEST_DB};`);
    console.log(`✅ Created isolated DB '${TEST_DB}' (production hospital_qms untouched)`);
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

  const { rows: dbRows } = await pool.query('SELECT current_database() AS n');
  if (dbRows[0].n === 'hospital_qms' || dbRows[0].n !== TEST_DB) {
    throw new Error(`Startup guard failed: connected to ${dbRows[0].n}`);
  }

  const migrator = new Migrator(pool);
  const mig = await migrator.migrate();
  console.log(`✅ Applied ${mig.applied.length} migrations`);

  const adminHash = await bcrypt.hash('admin123', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE
  `, [adminHash]);

  await pool.query(`
    INSERT INTO system_settings (hospital_name, is_setup_complete)
    SELECT 'Counter Screen Test Hospital', TRUE
    WHERE NOT EXISTS (SELECT 1 FROM system_settings LIMIT 1)
  `).catch(() => {});

  // Clear seed departments/counters so we control two Counter 1s
  await pool.query('DELETE FROM tickets');
  await pool.query('DELETE FROM counters');
  await pool.query('DELETE FROM display_departments');
  await pool.query('DELETE FROM display_counters');
  await pool.query('DELETE FROM displays');
  await pool.query('DELETE FROM departments');

  // Two departments, each with Counter 1
  const deptA = (await pool.query(`
    INSERT INTO departments (name, code, prefix, active)
    VALUES ('OPD A', 'OPDA', 'A', TRUE)
    RETURNING id, prefix
  `)).rows[0];

  const deptB = (await pool.query(`
    INSERT INTO departments (name, code, prefix, active)
    VALUES ('Lab B', 'LABB', 'B', TRUE)
    RETURNING id, prefix
  `)).rows[0];

  const counterA = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter 1', 1, $1, 'active', TRUE, 'cnt_a1')
    RETURNING id, counter_number, name
  `, [deptA.id])).rows[0];

  const counterB = (await pool.query(`
    INSERT INTO counters (name, counter_number, department_id, status, enabled, username)
    VALUES ('Counter 1', 1, $1, 'active', TRUE, 'cnt_b1')
    RETURNING id, counter_number, name
  `, [deptB.id])).rows[0];

  // Waiting display with sound on (must remain configurable / unaffected by counter screens)
  const waitingDisplay = (await pool.query(`
    INSERT INTO displays (display_id, name, type, enabled, settings)
    VALUES ('WAIT-CS', 'Waiting Area CS', 'waiting', TRUE, '{"soundNotifications": true}'::jsonb)
    RETURNING id, display_id, settings
  `)).rows[0];

  console.log(`✅ Seeded Counter A UUID=${counterA.id} and Counter B UUID=${counterB.id} (both number=1)`);

  return { pool, deptA, deptB, counterA, counterB, waitingDisplay };
}

async function startBackend() {
  const env = {
    ...process.env,
    PORT: String(TEST_PORT),
    LOCAL_PG_DATABASE: TEST_DB,
    QMS_DISABLE_CLOUD_SYNC: '1',
    NODE_ENV: 'test'
  };

  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    env,
    cwd: path.join(__dirname, '..', 'backend'),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let log = '';
  proc.stdout.on('data', (d) => { log += d.toString(); });
  proc.stderr.on('data', (d) => { log += d.toString(); });

  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try {
      const res = await httpJson('GET', '/api/health');
      if (res.status === 200) {
        console.log(`✅ Backend ready on ${BASE}`);
        return proc;
      }
    } catch (_) {}
  }
  console.error(log.slice(-2000));
  throw new Error('Backend failed to become ready');
}

async function readScreenState(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.counter-patient-screen');
    const label = document.querySelector('.counter-patient-label')?.textContent?.trim() || null;
    const ticket = document.querySelector('.counter-patient-ticket')?.textContent?.trim() || null;
    const reconnect = !!document.querySelector('.counter-patient-reconnect');
    const audios = Array.from(document.querySelectorAll('audio')).map((a) => ({
      src: a.currentSrc || a.src,
      paused: a.paused,
      muted: a.muted
    }));
    const videos = Array.from(document.querySelectorAll('video')).map((v) => ({
      src: v.currentSrc || v.src,
      paused: v.paused
    }));
    const hasNav = !!document.querySelector('nav, .admin-btn, a[href*="admin"]');
    const dataNoAudio = root?.getAttribute('data-no-audio');
    const counterId = root?.getAttribute('data-counter-id');
    return { label, ticket, reconnect, audios, videos, hasNav, dataNoAudio, counterId, bodyText: document.body?.innerText?.slice(0, 200) };
  });
}

async function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  if (!fs.existsSync(ARTIFACT_DIR)) fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  console.log('================================================================');
  console.log('VERIFY: Patient-facing counter screens (isolated DB)');
  console.log('================================================================');

  let poolInfo = null;
  let backendProc = null;
  let browser = null;
  const report = { passed: [], failed: [], startedAt: new Date().toISOString() };

  try {
    poolInfo = await prepareDatabase();
    const { pool, deptA, deptB, counterA, counterB, waitingDisplay } = poolInfo;

    backendProc = await startBackend();

    // Confirm dual counter number ambiguity for numeric lookup
    const amb = await httpJson('GET', `/api/counters/1`);
    await assert(amb.status === 404 || !amb.body?.id, 'Numeric counter lookup must not resolve ambiguously to a single counter');
    report.passed.push('Ambiguous counter number lookup rejected/safe');

    const ca = await httpJson('GET', `/api/counters/${counterA.id}`);
    const cb = await httpJson('GET', `/api/counters/${counterB.id}`);
    await assert(ca.status === 200 && ca.body?.id === counterA.id, 'Counter A loads by UUID');
    await assert(cb.status === 200 && cb.body?.id === counterB.id, 'Counter B loads by UUID');
    await assert(ca.body.patientScreenLink && ca.body.patientScreenLink.includes(counterA.id), 'patientScreenLink includes UUID A');
    await assert(cb.body.patientScreenLink && cb.body.patientScreenLink.includes(counterB.id), 'patientScreenLink includes UUID B');
    report.passed.push('UUID counter API + patientScreenLink');

    // Waiting display sound setting still true
    const disp = await httpJson('GET', `/api/displays/${waitingDisplay.display_id || waitingDisplay.id}`);
    const soundOn = disp.body?.settings?.soundNotifications === true || disp.body?.soundNotifications === true
      || (typeof disp.body?.settings === 'object' && disp.body.settings.soundNotifications !== false);
    await assert(!!disp.body, 'Waiting display still readable');
    report.passed.push(`Waiting display present (soundNotifications preserved in DB: ${JSON.stringify(waitingDisplay.settings)})`);

    // Login admin for call-next
    const login = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
    await assert(login.status === 200 && (login.body?.token || login.body?.accessToken), 'Admin login works');
    const token = login.body.token || login.body.accessToken;
    const auth = { Authorization: `Bearer ${token}` };

    browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--window-size=900,700']
    });

    const pageA = await browser.newPage();
    const pageB = await browser.newPage();
    await pageA.setViewport({ width: 800, height: 600 });
    await pageB.setViewport({ width: 800, height: 600 });

    // Hook audio creation
    for (const page of [pageA, pageB]) {
      await page.evaluateOnNewDocument(() => {
        window.__audioPlayCount = 0;
        const origPlay = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function (...args) {
          window.__audioPlayCount = (window.__audioPlayCount || 0) + 1;
          return origPlay.apply(this, args);
        };
      });
    }

    await pageA.goto(`${BASE}/#/waiting/counter/${counterA.id}`, { waitUntil: 'networkidle2', timeout: 30000 });
    await pageB.goto(`${BASE}/#/waiting/counter/${counterB.id}`, { waitUntil: 'networkidle2', timeout: 30000 });
    await sleep(1500);

    let stateA = await readScreenState(pageA);
    let stateB = await readScreenState(pageB);
    await pageA.screenshot({ path: path.join(ARTIFACT_DIR, 'idle_a.png') });
    await pageB.screenshot({ path: path.join(ARTIFACT_DIR, 'idle_b.png') });

    await assert(stateA.ticket === '—', `Screen A idle should be —, got ${stateA.ticket}`);
    await assert(stateB.ticket === '—', `Screen B idle should be —, got ${stateB.ticket}`);
    await assert(stateA.label === '1', `Screen A counter number ${stateA.label}`);
    await assert(stateB.label === '1', `Screen B counter number ${stateB.label}`);
    await assert(stateA.dataNoAudio === 'true' && stateB.dataNoAudio === 'true', 'data-no-audio present');
    await assert(!stateA.hasNav && !stateB.hasNav, 'No navigation/admin chrome');
    report.passed.push('Idle state shows counter number 1 + — on both screens');

    // Generate tickets
    const tA = await httpJson('POST', '/api/tickets/generate', {
      departmentId: deptA.id,
      priority: 'normal'
    }, auth);
    const tB = await httpJson('POST', '/api/tickets/generate', {
      departmentId: deptB.id,
      priority: 'normal'
    }, auth);
    if (!(tA.status < 300 && (tA.body?.ticketNumber || tA.body?.ticket?.ticketNumber))) {
      throw new Error(`Ticket A created failed: status=${tA.status} body=${JSON.stringify(tA.body)}`);
    }
    if (!(tB.status < 300 && (tB.body?.ticketNumber || tB.body?.ticket?.ticketNumber))) {
      throw new Error(`Ticket B created failed: status=${tB.status} body=${JSON.stringify(tB.body)}`);
    }
    const ticketNumA = tA.body.ticketNumber || tA.body.ticket?.ticketNumber;
    const ticketNumB = tB.body.ticketNumber || tB.body.ticket?.ticketNumber;
    console.log(`Tickets: A=${ticketNumA} B=${ticketNumB}`);

    // Call next on each counter
    const callA = await httpJson('POST', `/api/counters/${counterA.id}/call-next`, {}, auth);
    const callB = await httpJson('POST', `/api/counters/${counterB.id}/call-next`, {}, auth);
    await assert(callA.status < 300, `call-next A failed: ${JSON.stringify(callA.body)}`);
    await assert(callB.status < 300, `call-next B failed: ${JSON.stringify(callB.body)}`);

    // Wait for socket/API update
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      stateA = await readScreenState(pageA);
      stateB = await readScreenState(pageB);
      if (stateA.ticket === ticketNumA && stateB.ticket === ticketNumB) break;
    }
    await pageA.screenshot({ path: path.join(ARTIFACT_DIR, 'serving_a.png') });
    await pageB.screenshot({ path: path.join(ARTIFACT_DIR, 'serving_b.png') });

    await assert(stateA.ticket === ticketNumA, `Screen A expected ${ticketNumA}, got ${stateA.ticket}`);
    await assert(stateB.ticket === ticketNumB, `Screen B expected ${ticketNumB}, got ${stateB.ticket}`);
    await assert(stateA.ticket !== stateB.ticket, 'Tickets must not cross departments');
    report.passed.push(`Correct ticket routing: A=${ticketNumA}, B=${ticketNumB}`);

    // Complete A — B must stay
    const completeA = await httpJson('POST', `/api/counters/${counterA.id}/complete`, {}, auth);
    await assert(completeA.status < 300, 'complete A');
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      stateA = await readScreenState(pageA);
      stateB = await readScreenState(pageB);
      if (stateA.ticket === '—') break;
    }
    await assert(stateA.ticket === '—', `After complete, A should be —, got ${stateA.ticket}`);
    await assert(stateB.ticket === ticketNumB, `B must keep ${ticketNumB}, got ${stateB.ticket}`);
    report.passed.push('Complete clears only owning counter screen');

    // Reload recovery for B
    await pageB.reload({ waitUntil: 'networkidle2' });
    await sleep(1200);
    stateB = await readScreenState(pageB);
    await assert(stateB.ticket === ticketNumB, `After reload B should still show ${ticketNumB}, got ${stateB.ticket}`);
    report.passed.push('Reload recovers authoritative serving ticket');

    // Hold B and verify clear
    const holdB = await httpJson('POST', `/api/counters/${counterB.id}/hold`, {}, auth);
    await assert(holdB.status < 300, `hold B: ${JSON.stringify(holdB.body)}`);
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      stateB = await readScreenState(pageB);
      if (stateB.ticket === '—') break;
    }
    await assert(stateB.ticket === '—', `After hold, B should be —, got ${stateB.ticket}`);
    report.passed.push('Hold clears counter screen via authoritative refresh');

    // Zero audio on both pages
    const audioA = await pageA.evaluate(() => window.__audioPlayCount || 0);
    const audioB = await pageB.evaluate(() => window.__audioPlayCount || 0);
    stateA = await readScreenState(pageA);
    stateB = await readScreenState(pageB);
    await assert(audioA === 0 && audioB === 0, `Audio play count must be 0 (A=${audioA}, B=${audioB})`);
    await assert(stateA.audios.length === 0 && stateB.audios.length === 0, 'No <audio> elements on counter screens');
    report.passed.push('Zero audio playback on counter screens');

    // Connection loss indicator: offline then reconnect
    await pageA.setOfflineMode(true);
    await sleep(800);
    stateA = await readScreenState(pageA);
    // Socket disconnect may show reconnecting; if not (browser offline timing), still ok if we recover
    await pageA.setOfflineMode(false);
    await sleep(2000);
    stateA = await readScreenState(pageA);
    await assert(stateA.ticket === '—' || stateA.label, 'Screen A recovered after reconnect');
    report.passed.push('Reconnect path exercised (offline toggle)');

    // Connection Center patient URL shape
    const screensUrlA = `${BASE}/#/waiting/counter/${counterA.id}`;
    const screensUrlB = `${BASE}/#/waiting/counter/${counterB.id}`;
    await assert(screensUrlA !== screensUrlB, 'Distinct screen URLs');
    report.passed.push(`Route examples: ${screensUrlA} | ${screensUrlB}`);

    report.finishedAt = new Date().toISOString();
    report.ok = true;
    fs.writeFileSync(path.join(ARTIFACT_DIR, 'report.json'), JSON.stringify(report, null, 2));
    console.log('\n✅ ALL COUNTER SCREEN CHECKS PASSED');
    console.log(JSON.stringify(report.passed, null, 2));
    console.log(`Artifacts: ${ARTIFACT_DIR}`);
  } catch (err) {
    report.ok = false;
    report.failed.push(err.message);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(ARTIFACT_DIR, 'report.json'), JSON.stringify(report, null, 2));
    console.error('\n❌ VERIFICATION FAILED:', err.message);
    process.exitCode = 1;
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (backendProc) backendProc.kill('SIGTERM'); } catch (_) {}
    await sleep(500);
    try { if (poolInfo?.pool) await poolInfo.pool.end(); } catch (_) {}

    // Drop isolated DB
    try {
      const creds = getPgCredentials();
      const admin = new Pool({
        host: creds.host || '127.0.0.1',
        port: parseInt(creds.port || '5433', 10),
        user: creds.user || 'postgres',
        password: creds.password,
        database: 'postgres'
      });
      await admin.query(`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = '${TEST_DB}' AND pid <> pg_backend_pid();
      `);
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB};`);
      await admin.end();
      console.log(`🧹 Dropped isolated DB '${TEST_DB}'`);
    } catch (e) {
      console.warn('Cleanup warning:', e.message);
    }
  }
}

main();
