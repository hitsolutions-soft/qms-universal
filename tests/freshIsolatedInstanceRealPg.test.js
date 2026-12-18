/**
 * Fresh Isolated Environment — end-to-end on REAL PostgreSQL 15 (bundled binaries), REAL
 * install-pg.ps1 (non-elevated sandbox mode), REAL backend (Electron runtime as Node) and a
 * REAL Electron client connecting over the LAN IP.
 *
 * Nothing outside a temporary folder is touched: ProgramData is redirected via ALLUSERSPROFILE.
 *
 *  1. A "previous installation" (its own PostgreSQL cluster + credentials) exists.
 *  2. install-pg.ps1 -InstanceId provisions a NEW cluster for the isolated instance on another port
 *     (the previous cluster's port is refused), runs all migrations and writes the identity marker.
 *  3. The backend pinned to the instance reports installationId, is reachable on loopback AND on the
 *     LAN IP, and serves Dispenser (kiosk) ticket issue, counter call/complete, waiting-display
 *     queue data and printing endpoints.
 *  4. An Electron client (waiting/dispenser roles) starts against the LAN URL and renders.
 *  5. If the instance's credentials are pointed at the previous installation's database, the backend
 *     refuses it (IDENTITY_MISMATCH, 503) and creates nothing in that database.
 *  6. An invalid active-instance pointer fails closed (never the previous installation's data).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const bcrypt = require(path.join(ROOT, 'backend', 'node_modules', 'bcryptjs'));
let puppeteer = null;
try { puppeteer = require(path.join(ROOT, 'backend', 'node_modules', 'puppeteer')); } catch (_) {}

const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, 'initdb.exe');
const PG_CTL_EXE = path.join(PG_BIN_DIR, 'pg_ctl.exe');
const PSQL_EXE = path.join(PG_BIN_DIR, 'psql.exe');
const INSTALL_PG_PS1 = path.join(ROOT, 'installer', 'postgresql', 'install-pg.ps1');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');
const SERVER_JS = path.join(ROOT, 'backend', 'server.js');
const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPortBindable(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}
async function freePortInRange(start, end, skip = []) {
  for (let p = start; p <= end; p++) {
    if (skip.includes(p)) continue;
    if (await isPortBindable(p)) return p;
  }
  return 0;
}
function lanIPv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
    }
  }
  return null;
}
async function getJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 8000) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
  return { status: res.status, data };
}
async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last && last.ok) return last.value;
    } catch (e) { last = { error: e.message }; }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for ${what}. Last: ${JSON.stringify(last).slice(0, 600)}`);
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (_) {}
}
function pgStop(dataDir) {
  if (!dataDir || !fs.existsSync(path.join(dataDir, 'postmaster.pid'))) return;
  try { execFileSync(PG_CTL_EXE, ['stop', '-D', dataDir, '-m', 'fast', '-w'], { stdio: 'ignore', windowsHide: true, timeout: 30000 }); } catch (_) {}
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('Skipping (Windows only).');
    return 0;
  }
  for (const f of [INITDB_EXE, PG_CTL_EXE, PSQL_EXE, INSTALL_PG_PS1]) assert.ok(fs.existsSync(f), `missing ${f}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-iso-e2e-'));
  const pdRoot = path.join(tmpRoot, 'ProgramData');
  const oldDir = path.join(pdRoot, 'HitzQMS');
  const oldPgData = path.join(oldDir, 'pgdata');
  const instancesRoot = path.join(pdRoot, 'HitzQMS-Instances');
  const instanceId = `iso-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const instDir = path.join(instancesRoot, instanceId);
  const instPgData = path.join(instDir, 'pgdata');
  const instCreds = path.join(instDir, 'credentials.json');
  const jwtVaultPath = path.join(tmpRoot, 'jwt', 'jwt_secrets.dpapi');
  const lanIp = lanIPv4();

  let passed = 0;
  let failed = 0;
  let backend = null;
  let backendLogs = [];
  let electron = null;
  let browser = null;
  const t = async (name, fn) => {
    const t0 = Date.now();
    try {
      await fn();
      passed++;
      console.log(`  PASS  ${name} (${Date.now() - t0}ms)`);
    } catch (err) {
      failed++;
      console.error(`  FAIL  ${name} (${Date.now() - t0}ms)\n        ${String(err && err.stack || err).split('\n').slice(0, 6).join('\n        ')}`);
      if (backendLogs.length) console.error(`        --- backend log tail ---\n${backendLogs.join('').slice(-1500)}`);
    }
  };

  const startBackend = (httpPort, extraEnv = {}) => {
    backendLogs = [];
    const env = {
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      PATH: process.env.PATH,
      USERNAME: process.env.USERNAME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: path.join(tmpRoot, 'AppData'),
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
      ELECTRON_RUN_AS_NODE: '1',
      // The real service runs as SYSTEM; the per-instance credential vault refuses other accounts
      // unless NODE_ENV=test (no other effect on database selection, which is the code under test).
      NODE_ENV: 'test',
      HOST: '0.0.0.0',
      PORT: String(httpPort),
      QMS_UNIVERSAL_PRODUCT: '1',
      QMS_BRANCH_KEY: 'qms-universal',
      QMS_DISABLE_CLOUD_SYNC: '1',
      PROGRAMDATA: pdRoot,
      ALLUSERSPROFILE: pdRoot,
      QMS_INSTANCE_ID: instanceId,
      QMS_TEST_JWT_VAULT_PATH: jwtVaultPath,
      QMS_CHROMIUM_WARMUP_MS: '-1',
      ...extraEnv,
    };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const exe = fs.existsSync(ELECTRON_EXE) ? ELECTRON_EXE : process.execPath;
    const child = spawn(exe, [SERVER_JS], { cwd: path.join(ROOT, 'backend'), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.on('data', (d) => backendLogs.push(d.toString('utf8')));
    child.stderr.on('data', (d) => backendLogs.push(`[ERR] ${d.toString('utf8')}`));
    return child;
  };
  const stopBackend = async () => {
    killTree(backend);
    backend = null;
    await sleep(800);
  };

  console.log(`Fresh Isolated Environment E2E  instance=${instanceId}  lan=${lanIp || '(none)'}  tmp=${tmpRoot}`);

  let oldPort = 0;
  let newDbPort = 0;
  let httpPort = 0;
  let creds = null;
  let pool = null;
  let deptId = null;
  let counterId = null;
  let adminToken = null;
  let opToken = null;
  let dispenserCode = null;
  const OLD_PASS = `old-installation-${crypto.randomBytes(6).toString('hex')}`;

  try {
    // ---------------------------------------------------------------- previous installation
    await t('Previous installation: its own PostgreSQL cluster and credentials exist (inside the isolated range)', async () => {
      fs.mkdirSync(oldDir, { recursive: true });
      oldPort = await freePortInRange(5450, 5499);
      assert.ok(oldPort > 0, 'no free port in 5450-5499');
      execFileSync(INITDB_EXE, ['-D', oldPgData, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], { stdio: 'ignore', windowsHide: true });
      execFileSync(PG_CTL_EXE, ['start', '-w', '-D', oldPgData, '-l', path.join(oldDir, 'pg.log'), '-o', `-p ${oldPort} -h 127.0.0.1`], { stdio: 'ignore', windowsHide: true, timeout: 30000 });
      execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(oldPort), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
        '-c', `CREATE ROLE qms_app LOGIN PASSWORD '${OLD_PASS}'`, '-c', 'CREATE DATABASE hospital_qms OWNER qms_app'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(path.join(oldDir, 'credentials.json'), JSON.stringify({ host: '127.0.0.1', port: oldPort, database: 'hospital_qms', user: 'qms_app', password: OLD_PASS }));
      fs.writeFileSync(path.join(oldDir, 'qms-runtime.json'), JSON.stringify({ role: 'server', installationMode: 'server', serverPort: 5200, databasePort: oldPort }));
    });

    // ---------------------------------------------------------------- isolated provisioning
    await t('install-pg.ps1 -InstanceId provisions a NEW cluster on a different port, all migrations, identity marker', async () => {
      fs.mkdirSync(instDir, { recursive: true });
      const log = path.join(instDir, 'pg-install.log');
      try {
        execFileSync(PS_EXE, ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive', '-File', INSTALL_PG_PS1, '-AllowNonAdmin',
          '-PgBinDir', PG_BIN_DIR, '-MigrationsDir', MIGRATIONS_DIR, '-DataDir', instPgData,
          '-Port', String(oldPort), // the previous installation's port: must be refused, never taken over
          '-PortRangeStart', '5450', '-PortRangeEnd', '5499',
          '-ServiceName', `HitzQMS-PostgreSQL-${instanceId}`, '-BackendTaskName', `HitzQMS-Backend-${instanceId}`,
          '-CredentialsPath', instCreds, '-RuntimeConfigPath', path.join(instDir, 'qms-runtime.json'),
          '-LogPath', log, '-InstallerVersion', '2.0.1', '-InstanceId', instanceId], { stdio: 'ignore', windowsHide: true, timeout: 600000 });
      } catch (e) {
        throw new Error(`install-pg.ps1 failed: ${e.message}\n${fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(-2500) : ''}`);
      }
      creds = JSON.parse(fs.readFileSync(instCreds, 'utf8').replace(/^\uFEFF/, ''));
      newDbPort = Number(creds.port);
      assert.ok(newDbPort >= 5450 && newDbPort <= 5499, `port ${newDbPort} in isolated range`);
      assert.notStrictEqual(newDbPort, oldPort, 'must not take over the previous installation\'s port');
      assert.notStrictEqual(creds.password, OLD_PASS);
      assert.ok(creds.password.length >= 24, 'fresh generated password');
      // previous cluster untouched and still running
      const oldAlive = execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(oldPort), '-U', 'postgres', '-d', 'hospital_qms', '-tAc',
        "SELECT count(*) FROM pg_tables WHERE schemaname='public'"], { encoding: 'utf8', windowsHide: true }).trim();
      assert.strictEqual(oldAlive, '0', 'previous database must still be empty and running');
      pool = new Pool({ host: '127.0.0.1', port: newDbPort, database: creds.database, user: creds.user, password: creds.password, max: 3 });
      const ident = await pool.query('SELECT instance_id FROM public.qms_installation_identity');
      assert.deepStrictEqual(ident.rows.map((r) => r.instance_id), [instanceId]);
      const mig = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
      assert.ok(mig.rows[0].n >= 55, `migrations applied: ${mig.rows[0].n}`);
      assert.ok(fs.readFileSync(path.join(instDir, 'pg-install.log'), 'utf8').includes(`Installation identity marker verified: ${instanceId}`));
    });

    // seed organisation data (as an administrator would during setup)
    const adminPass = `Iso-Admin#${crypto.randomBytes(4).toString('hex')}`;
    const opPass = `Iso-Op#${crypto.randomBytes(4).toString('hex')}`;
    if (pool) {
      const d = await pool.query("INSERT INTO departments (name, code, prefix, active) VALUES ('Isolated Attestation', 'ISO', 'I', true) RETURNING id");
      deptId = d.rows[0].id;
      const c = await pool.query("INSERT INTO counters (counter_number, name, department_id, status) VALUES (1, 'Counter 1', $1, 'active') RETURNING id", [deptId]);
      counterId = c.rows[0].id;
      await pool.query("INSERT INTO users (username, password, role, is_active, is_deleted) VALUES ('iso_admin', $1, 'admin', true, false) ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_active = true, is_deleted = false", [await bcrypt.hash(adminPass, 10)]);
      await pool.query("INSERT INTO users (username, password, role, counter_id, is_active, is_deleted) VALUES ('iso_op', $1, 'operator', $2, true, false) ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, counter_id = EXCLUDED.counter_id, is_active = true, is_deleted = false", [await bcrypt.hash(opPass, 10), counterId]);
      await pool.query("UPDATE system_settings SET is_setup_complete = true, hospital_name = 'Isolated Test Branch', language = 'en'");
    }

    // ---------------------------------------------------------------- backend
    httpPort = await freePortInRange(5220, 5299);
    const loopUrl = `http://127.0.0.1:${httpPort}`;
    const lanUrl = lanIp ? `http://${lanIp}:${httpPort}` : null;

    await t('Backend pinned to the instance: /api/health reports installationId, database connected, migrations ready', async () => {
      assert.ok(httpPort > 0);
      backend = startBackend(httpPort);
      const h = await waitFor(async () => {
        const r = await getJson(`${loopUrl}/api/health`);
        return { ok: r.status === 200 && r.data.migrationsReady === true, value: r, r };
      }, 90000, 'healthy backend');
      assert.strictEqual(h.data.installationId, instanceId);
      assert.ok(backendLogs.join('').includes(instCreds), 'credentials loaded from the instance folder');
      assert.ok(!backendLogs.join('').includes(path.join(oldDir, 'credentials.json')), 'previous credentials never loaded');
    });

    await t('LAN connectivity: counters and displays reach the server on the LAN IP and HTTP port', async () => {
      if (!lanUrl) { console.log('        (no LAN IPv4 adapter on this PC: LAN check skipped)'); return; }
      const r = await getJson(`${lanUrl}/api/health`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.installationId, instanceId);
    });

    await t('Logins and Dispenser registration (admin) work against the isolated database', async () => {
      const base = lanUrl || loopUrl;
      const a = await getJson(`${loopUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'iso_admin', password: adminPass }) });
      assert.strictEqual(a.status, 200, JSON.stringify(a.data));
      adminToken = a.data.accessToken || a.data.token;
      const o = await getJson(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'iso_op', password: opPass }) });
      assert.strictEqual(o.status, 200, JSON.stringify(o.data));
      opToken = o.data.accessToken || o.data.token;
      const d = await getJson(`${loopUrl}/api/dispensers`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: 'Tablet Dispenser', departments: [deptId], clientRequestId: crypto.randomUUID() }) });
      assert.ok(d.status === 201 || d.status === 200, `dispenser create ${d.status} ${JSON.stringify(d.data).slice(0, 300)}`);
      dispenserCode = d.data.dispenser.dispenserId;
      assert.ok(dispenserCode);
    });

    let ticket1 = null;
    await t('Ticket operations: local Dispenser issues tickets, LAN counter calls and completes, waiting display sees the queue', async () => {
      const gen = async (base) => getJson(`${base}/api/tickets/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ departmentId: deptId, dispenserId: dispenserCode, requestId: crypto.randomUUID() }) });
      const g1 = await gen(loopUrl); // Dispenser on the server tablet itself (loopback)
      assert.ok(g1.status === 200 || g1.status === 201, `generate ${g1.status} ${JSON.stringify(g1.data).slice(0, 300)}`);
      ticket1 = g1.data.ticket || g1.data;
      const num1 = g1.data.ticketNumber || (g1.data.ticket && (g1.data.ticket.ticketNumber || g1.data.ticket.ticket_number));
      assert.strictEqual(num1, 'I001');
      const g2 = await gen(lanUrl || loopUrl);
      const num2 = g2.data.ticketNumber || (g2.data.ticket && (g2.data.ticket.ticketNumber || g2.data.ticket.ticket_number));
      assert.strictEqual(num2, 'I002');
      const stats = await getJson(`${lanUrl || loopUrl}/api/tickets/queue/${deptId}`);
      assert.strictEqual(stats.status, 200, JSON.stringify(stats.data).slice(0, 300));
      const call = await getJson(`${lanUrl || loopUrl}/api/tickets/call-next`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` }, body: JSON.stringify({ counterId, departmentId: deptId, requestId: crypto.randomUUID() }) });
      assert.strictEqual(call.status, 200, `call-next ${call.status} ${JSON.stringify(call.data).slice(0, 400)}`);
      const called = call.data.ticket;
      assert.ok(called && (called.ticketNumber || called.ticket_number) === 'I001', `called ${JSON.stringify(called).slice(0, 200)}`);
      const done = await getJson(`${lanUrl || loopUrl}/api/tickets/complete/${called.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` }, body: JSON.stringify({ counterId }) });
      assert.strictEqual(done.status, 200, `complete ${done.status} ${JSON.stringify(done.data).slice(0, 300)}`);
      const rows = await pool.query('SELECT ticket_number, status FROM tickets WHERE department_id = $1 ORDER BY ticket_number', [deptId]);
      assert.deepStrictEqual(rows.rows.map((r) => `${r.ticket_number}:${r.status}`), ['I001:completed', 'I002:waiting']);
    });

    await t('Printing: printer discovery, printing status and ticket receipt preview', async () => {
      const p = await getJson(`${loopUrl}/api/printers`, { headers: { Authorization: `Bearer ${adminToken}` }, timeout: 30000 });
      assert.strictEqual(p.status, 200, JSON.stringify(p.data).slice(0, 300));
      const s = await getJson(`${loopUrl}/api/printing-status`, { timeout: 15000 });
      assert.strictEqual(s.status, 200);
      const pv = await getJson(`${loopUrl}/api/print-preview`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ ticketNumber: 'I001', departmentName: 'Isolated Attestation' }), timeout: 30000 });
      assert.strictEqual(pv.status, 200, JSON.stringify(pv.data).slice(0, 300));
      assert.ok(pv.data.html && pv.data.html.includes('I001'), 'receipt preview contains the ticket number');
    });

    await t('Application startup: Electron client starts against the LAN URL and renders the Dispenser and Waiting screens', async () => {
      if (!puppeteer || !fs.existsSync(ELECTRON_EXE)) { console.log('        (Electron/puppeteer not available: skipped)'); return; }
      const serverUrl = lanUrl || loopUrl;
      const host = lanIp || '127.0.0.1';
      const userData = path.join(tmpRoot, 'client-userdata');
      const runtime = path.join(tmpRoot, 'client-runtime');
      fs.mkdirSync(userData, { recursive: true });
      fs.mkdirSync(runtime, { recursive: true });
      fs.writeFileSync(path.join(userData, 'qms-config.json'), JSON.stringify({ setupCompleted: true, installationMode: 'client', deviceRole: 'dispenser', allowSameMachine: true, serverHost: host, serverPort: httpPort, serverUrl, hospitalName: 'Isolated Test Branch' }, null, 2));
      const cdpPort = await freePortInRange(39200, 39400);
      const env = { ...process.env, PORT: String(httpPort), QMS_CLIENT_PACKAGE: '1', QMS_DEV: '1', QMS_LAHORE_DEV: '1', QMS_DISABLE_CLOUD_SYNC: '1', QMS_RUNTIME_ROOT: runtime, QMS_DEV_USER_DATA: userData, QMS_LAHORE_USER_DATA: userData };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.QMS_INSTANCE_ID;
      electron = spawn(ELECTRON_EXE, [ROOT, `--remote-debugging-port=${cdpPort}`], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const page = await waitFor(async () => {
        const b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${cdpPort}`, defaultViewport: null });
        const pages = await b.pages();
        const pg = pages.find((x) => (x.url() || '').includes(`${host}:${httpPort}`));
        if (pg) { browser = b; return { ok: true, value: pg }; }
        b.disconnect();
        return { ok: false, urls: pages.map((x) => x.url()) };
      }, 60000, 'Electron window on the LAN server URL');
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const cfg = await page.evaluate(async () => {
        const c = await window.electronAPI.getConfig();
        return { mode: c && c.installationMode, role: c && c.deviceRole, isElectron: Boolean(window.electronAPI && window.electronAPI.isElectron) };
      });
      assert.deepStrictEqual(cfg, { mode: 'client', role: 'dispenser', isElectron: true });
      for (const route of ['#/dispenser', '#/waiting']) {
        await page.evaluate((h) => { window.location.hash = h; }, route);
        await sleep(2500);
        const len = await page.evaluate(() => (document.body.innerText || '').trim().length);
        assert.ok(len > 10, `${route} renders content`);
      }
      assert.deepStrictEqual(errors, [], `renderer errors: ${errors.join(' | ')}`);
    });
    try { if (browser) browser.disconnect(); } catch (_) {}
    killTree(electron);
    electron = null;

    // ---------------------------------------------------------------- never the old database
    await t('Credentials pointed at the PREVIOUS installation\'s database are refused (identity mismatch) and nothing is created there', async () => {
      await stopBackend();
      const saved = fs.readFileSync(instCreds);
      fs.writeFileSync(instCreds, JSON.stringify({ host: '127.0.0.1', port: oldPort, database: 'hospital_qms', user: 'qms_app', password: OLD_PASS }));
      try {
        backend = startBackend(httpPort);
        await waitFor(async () => {
          const r = await getJson(`${loopUrl}/api/health`);
          return { ok: backendLogs.join('').includes('identity marker missing') || backendLogs.join('').includes('identity mismatch'), r };
        }, 60000, 'identity refusal');
        const h = await getJson(`${loopUrl}/api/health`);
        assert.notStrictEqual(h.status, 200, 'health must not report healthy on the wrong database');
        const q = await getJson(`${loopUrl}/api/tickets/queue/${deptId}`);
        assert.ok(q.status >= 500, `queries must be refused, got ${q.status}`);
        const tables = execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(oldPort), '-U', 'postgres', '-d', 'hospital_qms', '-tAc',
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'"], { encoding: 'utf8', windowsHide: true }).trim();
        assert.strictEqual(tables, '0', 'no migrations/tables were created in the previous installation\'s database');
      } finally {
        await stopBackend();
        fs.writeFileSync(instCreds, saved);
      }
    });

    await t('Invalid active-instance pointer fails closed (backend never falls back to the previous installation)', async () => {
      fs.mkdirSync(instancesRoot, { recursive: true });
      fs.writeFileSync(path.join(instancesRoot, 'active-instance.txt'), '..\\HitzQMS\r\n');
      backend = startBackend(httpPort, { QMS_INSTANCE_ID: undefined });
      await sleep(12000);
      const logs = backendLogs.join('');
      assert.ok(!logs.includes(path.join(oldDir, 'credentials.json')) || logs.includes('_invalid-active-instance'), 'must not load the previous installation credentials');
      assert.ok(!/Loaded credentials from .*\\HitzQMS\\credentials\.json/.test(logs), 'previous credentials must not be loaded');
      const h = await getJson(`${loopUrl}/api/health`).catch(() => ({ status: 0 }));
      assert.notStrictEqual(h.status, 200);
      await stopBackend();
    });
  } finally {
    try { if (browser) browser.disconnect(); } catch (_) {}
    killTree(electron);
    await stopBackend();
    try { if (pool) await pool.end(); } catch (_) {}
    pgStop(instPgData);
    pgStop(oldPgData);
    await sleep(500);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { console.log(`(cleanup: ${e.message})`); }
  }
  console.log(`\nFresh Isolated Environment E2E: ${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((e) => { console.error(e); process.exit(1); });
