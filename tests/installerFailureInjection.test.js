/**
 * HitzQMS v2.0.3 installer - failure injection and upgrade proof.
 *
 * Every scenario runs in a temporary folder with REAL PostgreSQL 15 binaries and the REAL installer
 * scripts (install-pg.ps1, backup-before-upgrade.ps1, migrate-legacy-v1.ps1, install-orchestrator.ps1,
 * start-backend-service.bat). Nothing under C:\ProgramData is read or written: ProgramData, the v1
 * folder and the log folder are passed explicitly, and every Windows service / scheduled task name
 * carries a "fitest" suffix (the session is not elevated, so none can be registered anyway).
 *
 *   1  Stage 9 root cause: the packaged v2.0.2 launcher dies in cmd's parser (exit 255, no log line);
 *      the v2.0.3 scheduled-task command line captures that error in backend-launcher.log.
 *   2  The v2.0.3 launcher parses with ')' in ProgramData and the service name (dry run).
 *   3  Backend crash on startup: the process' own error text and exit code reach backend-service.log.
 *   4  Low disk space: Stage 1 stops with exact numbers, nothing created, stage file without BOM.
 *   5  Missing PG_VERSION while backups/credentials/vault prove a database existed: no new database.
 *   6  Fresh install: new cluster, credentials bound to it, vault binding, all migrations.
 *   7  Repair: re-running keeps password, cluster identity and data.
 *   8  Credential mismatch: credentials.json bound to another cluster -> stop, nothing re-created.
 *   9  initdb permission denied: precise error, nothing left behind that later runs would trust.
 *  10  pg_dump impossible: cleanly stopped cluster -> verified file-level copy; crashed -> blocked.
 *  11  v1.0.24 Main Server upgrade (v1 schema 001-036, tickets + sync outbox) via the orchestrator.
 *  12  v1.0.24 client upgrade: server address carried over, v1 port 5000 -> v2 port 5200.
 *  13  (optional) the same upgrade on a COPY of real v1 data: set QMS_FI_REAL_V1_DIR to a folder
 *      holding a v1 HospitalQMS data folder. The source is only read (robocopy into the sandbox).
 *  14  Rerun after a v1 upgrade that stopped after the copy: continues with the verified copy; if v1
 *      was started again since the copy, stops with LEGACY_DATA_NEWER_THAN_COPY and changes nothing.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawn, spawnSync, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PG_BIN = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB = path.join(PG_BIN, 'initdb.exe');
const PG_CTL = path.join(PG_BIN, 'pg_ctl.exe');
const PSQL = path.join(PG_BIN, 'psql.exe');
const PG_CONTROLDATA = path.join(PG_BIN, 'pg_controldata.exe');
const PG_DIR = path.join(ROOT, 'installer', 'postgresql');
const INSTALL_PG = path.join(PG_DIR, 'install-pg.ps1');
const BACKUP = path.join(PG_DIR, 'backup-before-upgrade.ps1');
const MIGRATE_V1 = path.join(PG_DIR, 'migrate-legacy-v1.ps1');
const ORCH = path.join(ROOT, 'installer', 'nsis', 'install-orchestrator.ps1');
const LAUNCHER = path.join(ROOT, 'installer', 'backend', 'start-backend-service.bat');
const INSTALL_BACKEND = path.join(ROOT, 'installer', 'backend', 'install-backend-service.ps1');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');
const V1_MIGRATIONS_PACKAGED = path.join(ROOT, 'dist-installer', 'win-unpacked', 'resources', 'app', 'backend', 'db', 'migrations');
// Byte-identical copy of the launcher shipped in HitzQMS-Setup-v2.0.2-x64.exe
// (SHA-256 145180A954DD1AAD2829544A46843ACB2CA6289FB5D52CA67AC51E5BECD8A16D).
const PACKAGED_V202_LAUNCHER = path.join(__dirname, 'fixtures', 'installer-v2.0.2', 'start-backend-service.bat');
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const WHOAMI = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
const SUFFIX = `fitest-${crypto.randomBytes(3).toString('hex')}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const hasBom = (f) => { const b = fs.readFileSync(f); return b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf; };
const tail = (f, n = 3000) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').slice(-n) : `(missing ${f})`);

function forwardMigrations(dir) {
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.sql') && !/^rollback_/.test(f) && !f.includes('_rollback') && !f.includes('preflight'))
    .sort();
}
function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.unref();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
async function freePort(start, end, skip = []) {
  for (let p = start; p <= end; p++) if (!skip.includes(p) && await isPortFree(p)) return p;
  throw new Error(`no free port in ${start}-${end}`);
}
function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch (_) { return Number.MAX_SAFE_INTEGER; }
}

let tmpRoot = null;
const startedClusters = new Set();

/** PowerShell with stdout/stderr to a FILE: a postgres started by the script never holds our pipes. */
function runPs(script, args, extraEnv = {}, timeout = 1200000) {
  const outFile = path.join(tmpRoot, `ps-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.out`);
  const fd = fs.openSync(outFile, 'w');
  let r;
  try {
    r = spawnSync(PS_EXE, ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive', '-File', script, ...args], {
      stdio: ['ignore', fd, fd], windowsHide: true, timeout, env: { ...process.env, ...extraEnv },
    });
  } finally { fs.closeSync(fd); }
  return { status: r.status, out: fs.readFileSync(outFile, 'utf8'), error: r.error };
}
function psql(port, db, user, pass, sql) {
  return execFileSync(PSQL, ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-tAc', sql], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PGPASSWORD: pass, PGOPTIONS: '-c client_min_messages=warning' },
  }).trim();
}
function pgStart(dataDir, port) {
  execFileSync(PG_CTL, ['start', '-w', '-t', '120', '-D', dataDir, '-l', path.join(path.dirname(dataDir), `pg-${port}.log`), '-o', `-p ${port}`], { stdio: 'ignore', windowsHide: true, timeout: 150000 });
  startedClusters.add(dataDir);
}
function pgStop(dataDir) {
  if (!dataDir || !fs.existsSync(path.join(dataDir, 'postmaster.pid'))) return;
  try { execFileSync(PG_CTL, ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '60'], { stdio: 'ignore', windowsHide: true, timeout: 90000 }); } catch (_) {}
}
function clusterState(dataDir) {
  const out = execFileSync(PG_CONTROLDATA, ['-D', dataDir], { encoding: 'utf8', windowsHide: true });
  const st = /Database cluster state:\s*(.+)/.exec(out);
  const id = /Database system identifier:\s*(\d+)/.exec(out);
  return { state: st ? st[1].trim() : null, systemId: id ? id[1] : null };
}
function installPg(pd, extra = []) {
  return runPs(INSTALL_PG, ['-AllowNonAdmin', '-PgBinDir', PG_BIN, '-MigrationsDir', MIGRATIONS_DIR,
    '-DataDir', path.join(pd, 'pgdata'), '-PortRangeStart', '5450', '-PortRangeEnd', '5499',
    '-ServiceName', `HitzQMS-PostgreSQL-${SUFFIX}`, '-BackendTaskName', `HitzQMS-Backend-${SUFFIX}`,
    '-CredentialsPath', path.join(pd, 'credentials.json'), '-RuntimeConfigPath', path.join(pd, 'qms-runtime.json'),
    '-LogPath', path.join(pd, 'pg-install.log'), '-InstallerVersion', '2.0.3', ...extra], { QMS_TEST_MODE: '1' });
}
const ORCH_TEST_ENV = {
  QMS_TEST_MODE: '1',
  QMS_TEST_PG_SERVICE_NAME: `HitzQMS-PostgreSQL-${SUFFIX}`,
  QMS_TEST_BACKEND_TASK_NAME: `HitzQMS-Backend-${SUFFIX}`,
  QMS_TEST_LEGACY_SERVICE_NAME: `HospitalQMS-PostgreSQL-${SUFFIX}`,
  QMS_TEST_LEGACY_TASK_NAME: `HospitalQMS-Backend-${SUFFIX}`,
  QMS_TEST_DB_PORT_RANGE: '5450-5499',
};
function runOrchestrator({ installDir, pd, legacyDir, logRoot, action, role = 'server', env = {} }) {
  return runPs(ORCH, ['-InstallDir', installDir, '-InstallAction', action, '-InstallRole', role, '-InstallerVersion', '2.0.3',
    '-PgBinDir', PG_BIN, '-MigrationsDir', MIGRATIONS_DIR, '-ProgramDataDir', pd, '-LogRootDir', logRoot,
    '-LegacyProgramDataDir', legacyDir], { ...ORCH_TEST_ENV, ...env });
}
/** An install folder laid out like the package: every installer\postgresql and installer\backend helper
 *  script that install-pg.ps1 dot-sources, but NOT install-backend-service.ps1 (a non-elevated sandbox
 *  cannot register the backend task, so the orchestrator must stop exactly at Stage 9). */
function fakeInstallDir(dir) {
  const d = path.join(dir, 'installer', 'postgresql');
  fs.mkdirSync(d, { recursive: true });
  for (const f of fs.readdirSync(PG_DIR)) if (f.endsWith('.ps1')) fs.copyFileSync(path.join(PG_DIR, f), path.join(d, f));
  const bSrc = path.join(ROOT, 'installer', 'backend');
  const b = path.join(dir, 'installer', 'backend');
  fs.mkdirSync(b, { recursive: true });
  for (const f of fs.readdirSync(bSrc)) if (f.endsWith('.ps1') && f !== 'install-backend-service.ps1') fs.copyFileSync(path.join(bSrc, f), path.join(b, f));
  return dir;
}

/** A v1.0.24 Main Server built exactly as v1's install-pg.ps1 builds it (md5 auth, postgres password = app
 *  password, qms_app owner, migrations applied atomically with an MD5 ledger row), plus v1 config files. */
function buildV1Server(legacyDir, port, migDir) {
  const pgdata = path.join(legacyDir, 'pgdata');
  fs.mkdirSync(legacyDir, { recursive: true });
  const pass = crypto.randomBytes(18).toString('base64').replace(/[+/=]/g, '');
  const pw = path.join(tmpRoot, `v1pw-${crypto.randomBytes(3).toString('hex')}`);
  fs.writeFileSync(pw, pass);
  try { execFileSync(INITDB, ['-U', 'postgres', '-A', 'md5', '-E', 'UTF8', '-D', pgdata, `--pwfile=${pw}`], { stdio: 'ignore', windowsHide: true }); } finally { fs.unlinkSync(pw); }
  fs.appendFileSync(path.join(pgdata, 'postgresql.conf'), `\n# Hospital QMS Embedded Config\nlisten_addresses = '127.0.0.1'\nport = ${port}\nmax_connections = 100\nshared_buffers = 128MB\n`);
  fs.writeFileSync(path.join(pgdata, 'pg_hba.conf'), '# Hospital QMS Access Rules (Loopback Only)\n\nhost    all             all             127.0.0.1/32            md5\nhost    all             all             ::1/128                 md5\n');
  pgStart(pgdata, port);
  psql(port, 'postgres', 'postgres', pass, `CREATE ROLE qms_app WITH LOGIN PASSWORD '${pass}' CREATEDB`);
  psql(port, 'postgres', 'postgres', pass, 'CREATE DATABASE hospital_qms OWNER qms_app');
  psql(port, 'postgres', 'postgres', pass, 'GRANT ALL PRIVILEGES ON DATABASE hospital_qms TO qms_app');
  psql(port, 'hospital_qms', 'qms_app', pass, 'CREATE TABLE IF NOT EXISTS schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)');
  const files = forwardMigrations(migDir).filter((f) => parseInt(f, 10) <= 36);
  assert.strictEqual(files.length, 36, `v1 has 36 migrations, found ${files.length}`);
  for (const f of files) {
    const full = path.join(migDir, f);
    const md5 = crypto.createHash('md5').update(fs.readFileSync(full)).digest('hex');
    const tmpSql = path.join(tmpRoot, `v1mig-${f}`);
    fs.writeFileSync(tmpSql, `BEGIN;\r\n${fs.readFileSync(full, 'utf8')}\r\nINSERT INTO schema_migrations (filename, checksum) VALUES ('${f}', '${md5}') ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum;\r\nCOMMIT;\r\n`);
    execFileSync(PSQL, ['-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', String(port), '-U', 'qms_app', '-d', 'hospital_qms', '-f', tmpSql], {
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env, PGPASSWORD: pass, PGOPTIONS: '-c client_min_messages=warning' },
    });
    fs.unlinkSync(tmpSql);
  }
  fs.writeFileSync(path.join(legacyDir, 'credentials.json'), JSON.stringify({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'qms_app', password: pass, serviceName: `HospitalQMS-PostgreSQL-${SUFFIX}`, installedAt: new Date().toISOString() }, null, 4));
  fs.writeFileSync(path.join(legacyDir, 'qms-runtime.json'), JSON.stringify({ role: 'server', serverPort: 5000, databasePort: port, serverHost: '127.0.0.1', serverUrl: 'http://127.0.0.1:5000', setupCompleted: true, installedAt: new Date().toISOString(), version: '1.0.24' }, null, 4));
  fs.writeFileSync(path.join(legacyDir, 'installation-mode.txt'), 'server');
  fs.mkdirSync(path.join(legacyDir, 'vault'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'vault', 'branch_installation.dpapi'), crypto.randomBytes(512));
  fs.mkdirSync(path.join(legacyDir, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'uploads', 'hospital-logo.png'), crypto.randomBytes(2048));
  return { pgdata, port, pass };
}
function seedV1Data(port, pass) {
  const dept = psql(port, 'hospital_qms', 'qms_app', pass, "INSERT INTO departments (name, code, prefix) VALUES ('Fault Injection OPD', 'FIOPD', 'F') RETURNING id").split(/\r?\n/)[0];
  psql(port, 'hospital_qms', 'qms_app', pass, `INSERT INTO counters (counter_number, name, department_id) VALUES (1, 'Counter 1', '${dept}')`);
  psql(port, 'hospital_qms', 'qms_app', pass, `INSERT INTO tickets (ticket_number, department_id, status) SELECT 'F-' || lpad(g::text, 3, '0'), '${dept}', (ARRAY['waiting','completed','skipped','cancelled'])[1 + g % 4] FROM generate_series(1, 40) g`);
  psql(port, 'hospital_qms', 'qms_app', pass, "INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, synced_at) SELECT 'ticket', gen_random_uuid(), 'INSERT', jsonb_build_object('seq', g), CASE WHEN g % 3 = 0 THEN NOW() ELSE NULL END FROM generate_series(1, 17) g");
}
const COUNT_SQL = "SELECT (SELECT count(*) FROM tickets) || '|' || (SELECT count(*) FROM sync_outbox) || '|' || (SELECT count(*) FROM sync_outbox WHERE synced_at IS NULL) || '|' || (SELECT count(*) FROM users) || '|' || (SELECT count(*) FROM departments) || '|' || (SELECT count(*) FROM counters)";
function counts(port, user, pass) {
  const [tickets, outbox, outboxPending, users, departments, countersN] = psql(port, 'hospital_qms', user, pass, COUNT_SQL).split('|').map(Number);
  return { tickets, sync_outbox: outbox, sync_outbox_pending: outboxPending, users, departments, counters: countersN };
}

/** v1 upgrade through the real orchestrator; returns before/after evidence. */
async function upgradeV1ViaOrchestrator(label, legacyDir, v1) {
  const base = path.join(tmpRoot, `upg-${label}`);
  const pd = path.join(base, 'HitzQMS');
  const logRoot = path.join(base, 'InstallerLogs');
  const installDir = fakeInstallDir(path.join(base, 'InstallDir'));
  const before = counts(v1.port, 'qms_app', v1.pass);
  const v1Ledger = psql(v1.port, 'hospital_qms', 'qms_app', v1.pass, "SELECT string_agg(filename || ':' || coalesce(checksum,''), ',' ORDER BY filename) FROM schema_migrations");
  const legacyCredsSha = sha256(path.join(legacyDir, 'credentials.json'));
  const vaultFiles = fs.existsSync(path.join(legacyDir, 'vault')) ? fs.readdirSync(path.join(legacyDir, 'vault')).filter((f) => fs.statSync(path.join(legacyDir, 'vault', f)).isFile()) : [];
  const vaultSha = Object.fromEntries(vaultFiles.map((f) => [f, sha256(path.join(legacyDir, 'vault', f))]));

  const r = runOrchestrator({ installDir, pd, legacyDir, logRoot, action: 'upgrade_server', env: { QMS_TEST_SKIP_DISK_CHECK: '1' } });
  const logFile = fs.readdirSync(logRoot).filter((f) => /^install-v2-.*\.log$/.test(f)).map((f) => path.join(logRoot, f)).pop();
  const log = logFile ? fs.readFileSync(logFile, 'utf8') : '';
  // The sandbox package has no backend scripts, so the run must stop exactly at Stage 9.
  assert.strictEqual(r.status, 21, `orchestrator exit ${r.status} (expected 21 = stopped at Stage 9 in the sandbox)\n${r.out.slice(-4000)}\n${log.slice(-4000)}`);
  assert.ok(/install-backend-service\.ps1 not found/.test(log), 'stopped at Stage 9 because the sandbox has no backend');
  assert.ok(/Stage 8b: Verify v1 data after upgrade/.test(log) && /v1 row counts:/.test(log), 'Stage 8b compared v1 row counts');
  assert.ok(!/ROWS_MISSING_AFTER_UPGRADE/.test(log), 'no rows lost');

  const creds = readJson(path.join(pd, 'credentials.json'));
  const after = counts(creds.port, creds.user, creds.password);
  const migs = psql(creds.port, 'hospital_qms', creds.user, creds.password, 'SELECT filename FROM schema_migrations ORDER BY filename').split(/\r?\n/);
  const v1LedgerAfter = psql(creds.port, 'hospital_qms', creds.user, creds.password, "SELECT string_agg(filename || ':' || coalesce(checksum,''), ',' ORDER BY filename) FROM schema_migrations WHERE filename < '037'");
  const expected = forwardMigrations(MIGRATIONS_DIR);
  assert.deepStrictEqual(migs, expected, 'every v2 migration recorded once');
  assert.strictEqual(v1LedgerAfter, v1Ledger.split(',').filter((e) => e < '037').join(','), 'v1 ledger rows 001-036 untouched (not re-applied)');
  for (const k of Object.keys(before)) assert.ok(after[k] >= before[k], `${k}: before ${before[k]} after ${after[k]}`);
  assert.strictEqual(after.tickets, before.tickets, 'tickets identical');
  assert.strictEqual(after.sync_outbox, before.sync_outbox, 'sync outbox identical');
  assert.strictEqual(after.sync_outbox_pending, before.sync_outbox_pending, 'pending sync records identical');
  assert.strictEqual(creds.password, v1.pass, 'the v1 database password is kept (same cluster, same role)');
  // The carried-over cluster keeps the v1 database port (the v1 service is stopped and disabled, so the
  // port is free); clients and the backend read it from credentials.json / qms-runtime.json.
  assert.strictEqual(Number(creds.port), Number(v1.port), `database port kept (${creds.port})`);
  assert.strictEqual(Number(readJson(path.join(pd, 'qms-runtime.json')).databasePort), Number(v1.port), 'runtime agrees');
  assert.ok(creds.clusterSystemIdentifier && creds.clusterSystemIdentifier === clusterState(path.join(pd, 'pgdata')).systemId, 'credentials bound to the carried-over cluster');
  for (const [f, h] of Object.entries(vaultSha)) assert.strictEqual(sha256(path.join(pd, 'vault', f)), h, `vault ${f} byte-identical`);
  const rt = readJson(path.join(pd, 'qms-runtime.json'));
  assert.ok(rt.migratedFromLegacy, 'runtime records the v1 origin');
  assert.strictEqual(sha256(path.join(legacyDir, 'credentials.json')), legacyCredsSha, 'v1 credentials untouched');
  assert.ok(fs.existsSync(path.join(legacyDir, 'pgdata', 'PG_VERSION')), 'v1 database still in place (rollback copy)');
  assert.ok(fs.existsSync(path.join(legacyDir, 'MIGRATED_TO_HITZQMS_V2.txt')), 'v1 folder labelled');
  const report = readJson(fs.readdirSync(logRoot).filter((f) => /^v1-migration-.*\.json$/.test(f)).map((f) => path.join(logRoot, f)).pop());
  assert.strictEqual(report.ok, true);
  const backupDir = report.backupRoot && path.join(report.backupRoot, 'v1-backup');
  const manifest = readJson(path.join(backupDir, 'manifest.json'));
  assert.strictEqual(manifest.verified, true, 'v1 backup verified');
  assert.strictEqual(manifest.backupCompleteness, 'complete', 'v1 backup is a complete pg_dump');
  assert.strictEqual(sha256(path.join(backupDir, manifest.dumpFile)), manifest.dumpSha256, 'v1 dump hash matches manifest');
  const outcome = fs.readFileSync(path.join(logRoot, 'last-install-outcome.txt'), 'utf8');
  assert.ok(/copied \(verified\)/.test(outcome), `outcome states the copy: ${outcome}`);
  return { pd, creds, before, after, rt, migCount: migs.length, highest: migs[migs.length - 1], backupDir };
}

async function main() {
  if (process.platform !== 'win32') { console.log('Skipping (Windows only).'); return 0; }
  for (const f of [INITDB, PG_CTL, PSQL, PG_CONTROLDATA, INSTALL_PG, BACKUP, MIGRATE_V1, ORCH, LAUNCHER, INSTALL_BACKEND]) assert.ok(fs.existsSync(f), `missing ${f}`);
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-fi-'));
  const needGb = process.env.QMS_FI_REAL_V1_DIR ? 3 : 1.5;
  if (freeBytes(tmpRoot) < needGb * 1024 ** 3) {
    console.error(`Not enough free disk for this suite (${(freeBytes(tmpRoot) / 1024 ** 3).toFixed(1)} GB free, ${needGb} GB needed) - nothing run.`);
    return 1;
  }
  console.log(`Installer failure injection  tmp=${tmpRoot}  names=*-${SUFFIX}`);
  let passed = 0; let failed = 0; let skipped = 0;
  const results = [];
  const only = (process.env.QMS_FI_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
  const t = async (name, fn) => {
    if (only.length && !only.includes(name.split('.')[0])) return;
    const t0 = Date.now();
    try {
      const r = await fn();
      if (r === 'skip') { skipped++; console.log(`  SKIP  ${name}`); results.push({ name, result: 'skip' }); return; }
      passed++; console.log(`  PASS  ${name} (${Date.now() - t0}ms)`); results.push({ name, result: 'pass' });
    } catch (err) {
      failed++; console.error(`  FAIL  ${name} (${Date.now() - t0}ms)\n        ${String(err && err.stack || err).split(/\r?\n/).slice(0, 14).join('\n        ')}`);
      results.push({ name, result: 'fail', error: String(err && err.message || err).slice(0, 400) });
    }
  };
  const evidence = {};

  /** A fake packaged layout for the launcher: <root>\Hospital-QMS.exe + resources\installer\backend\*.bat */
  const launcherLayout = (name, batSource, exeSource = WHOAMI, withEnsure = true) => {
    const root = path.join(tmpRoot, name, 'Hospital-QMS (x64)');
    const bdir = path.join(root, 'resources', 'installer', 'backend');
    fs.mkdirSync(bdir, { recursive: true });
    fs.mkdirSync(path.join(root, 'resources', 'app', 'backend', 'node_modules', 'express'), { recursive: true });
    fs.copyFileSync(exeSource, path.join(root, 'Hospital-QMS.exe'));
    fs.writeFileSync(path.join(root, 'v8_context_snapshot.bin'), '');
    fs.writeFileSync(path.join(root, 'snapshot_blob.bin'), '');
    fs.writeFileSync(path.join(root, 'resources', 'app', 'backend', 'server.js'), '// placeholder\n');
    fs.writeFileSync(path.join(root, 'resources', 'app', 'backend', 'node_modules', 'express', 'package.json'), '{"name":"express"}');
    fs.copyFileSync(batSource, path.join(bdir, 'start-backend-service.bat'));
    if (withEnsure) fs.writeFileSync(path.join(bdir, 'qms-endpoint.ps1'), 'exit 1\n');
    const pd = path.join(tmpRoot, name, 'ProgramData (x86)', 'HitzQMS');
    fs.mkdirSync(pd, { recursive: true });
    return { root, bat: path.join(bdir, 'start-backend-service.bat'), pd };
  };
  // Exactly the scheduled-task command line install-backend-service.ps1 v2.0.3 registers.
  const taskCmd = (bat, launcherLog) => `/d /c ""${bat}" >> "${launcherLog}" 2>&1"`;

  try {
    // ------------------------------------------------------------------ 1. Stage 9 root cause
    await t('1. Stage 9 root cause: packaged v2.0.2 launcher exits 255 in the cmd parser and writes no log line; the v2.0.3 task command captures the error', async () => {
      if (!fs.existsSync(PACKAGED_V202_LAUNCHER)) return 'skip';
      const src = fs.readFileSync(PACKAGED_V202_LAUNCHER, 'latin1');
      if (!src.includes('(%PG_SERVICE%)')) return 'skip'; // dist folder rebuilt with the fix
      const L = launcherLayout('launcher-v202', PACKAGED_V202_LAUNCHER);
      const launcherLog = path.join(L.pd, 'backend-launcher.log');
      const r = spawnSync('cmd.exe', [taskCmd(L.bat, launcherLog)], {
        windowsVerbatimArguments: true, windowsHide: true, timeout: 60000, stdio: 'ignore',
        env: { ...process.env, QMS_PROGRAMDATA_DIR: L.pd, QMS_PG_SERVICE_NAME: `HitzQMS-PostgreSQL-${SUFFIX}` },
      });
      assert.strictEqual(r.status, 255, `v2.0.2 launcher exit ${r.status}`);
      const svcLog = path.join(L.pd, 'backend-service.log');
      assert.ok(!fs.existsSync(svcLog) || fs.readFileSync(svcLog, 'utf8').trim() === '', 'v2.0.2 launcher never wrote backend-service.log (the empty Stage 9 diagnostic)');
      const captured = fs.readFileSync(launcherLog, 'utf8');
      assert.ok(/was unexpected at this time/i.test(captured), `cmd parser error captured: ${captured}`);
      evidence.stage9 = captured.trim();
    });

    // ------------------------------------------------------------------ 2. fixed launcher parses
    await t('2. v2.0.3 launcher parses with ")" in the ProgramData path and service name (dry run, as install-backend-service.ps1 runs it before registering the task)', async () => {
      const L = launcherLayout('launcher-v203', LAUNCHER);
      const r = spawnSync('cmd.exe', [`/d /c ""${L.bat}""`], {
        windowsVerbatimArguments: true, windowsHide: true, timeout: 60000, encoding: 'utf8',
        env: { ...process.env, QMS_LAUNCHER_DRYRUN: '1', QMS_PROGRAMDATA_DIR: L.pd, QMS_PG_SERVICE_NAME: 'HitzQMS-PostgreSQL (fitest)' },
      });
      assert.strictEqual(r.status, 0, `exit ${r.status}: ${r.stdout}${r.stderr}`);
      assert.ok(r.stdout.includes('QMS_LAUNCHER_DRYRUN_OK'), r.stdout + r.stderr);
      const ps = fs.readFileSync(INSTALL_BACKEND, 'utf8');
      const dry = ps.indexOf('= Invoke-QmsLauncherDryRun');
      const reg = ps.indexOf('Register-ScheduledTask -TaskName');
      assert.ok(dry > 0 && reg > 0 && dry < reg, 'install-backend-service.ps1 runs the dry run before registering the task');
      assert.ok(ps.includes('$script:LauncherLog = Join-Path $programData "backend-launcher.log"'), 'launcher log path');
      assert.ok(ps.includes('>> `"$($script:LauncherLog)`" 2>&1'), 'task command line redirects cmd output to backend-launcher.log');
      assert.ok(ps.includes('Get-Content -LiteralPath $diagLog -Tail 100'), 'health-check failure tails 100 lines into the installer log');
    });

    // ------------------------------------------------------------------ 3. backend crash
    await t('3. Backend crash on startup: the process error text and exit code reach backend-service.log; the launcher keeps restarting', async () => {
      // Hospital-QMS.exe = a Node runtime (as Electron runs server.js with ELECTRON_RUN_AS_NODE=1);
      // server.js fails the way a real startup crash does: message on stderr, non-zero exit.
      const L = launcherLayout('launcher-crash', LAUNCHER, process.execPath);
      fs.writeFileSync(path.join(L.root, 'resources', 'app', 'backend', 'server.js'),
        "console.error('FATAL: simulated startup crash - database connection refused (fault injection)');\nprocess.exit(3);\n");
      const launcherLog = path.join(L.pd, 'backend-launcher.log');
      const svcLog = path.join(L.pd, 'backend-service.log');
      const child = spawn('cmd.exe', [taskCmd(L.bat, launcherLog)], {
        windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore',
        env: { ...process.env, QMS_PROGRAMDATA_DIR: L.pd, QMS_PG_SERVICE_NAME: `HitzQMS-PostgreSQL-${SUFFIX}` },
      });
      try {
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline && !(fs.existsSync(svcLog) && /Backend process exited with code/.test(fs.readFileSync(svcLog, 'utf8')))) await sleep(300);
      } finally {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (_) {}
      }
      const log = fs.readFileSync(svcLog, 'utf8');
      assert.ok(/Ensuring HitzQMS PostgreSQL service .* is ready/.test(log), 'ensure block ran');
      assert.ok(/Starting HitzQMS backend on port 5200/.test(log), 'start line');
      assert.ok(/FATAL: simulated startup crash - database connection refused/.test(log.split('Starting HitzQMS backend')[1] || ''), `the crashing process' own stderr is in the log:\n${log}`);
      assert.ok(/Backend process exited with code 3\b/.test(log), `exit code logged:\n${log}`);
      evidence.crashLog = log.split(/\r?\n/).filter(Boolean).slice(0, 8).join('\n');
    });

    // ------------------------------------------------------------------ 4. low disk
    await t('4. Low disk space: Stage 1 stops (exit 11) with required/available MB, creates nothing, stage file without BOM', async () => {
      const base = path.join(tmpRoot, 'lowdisk');
      const pd = path.join(base, 'HitzQMS');
      const logRoot = path.join(base, 'InstallerLogs');
      const r = runOrchestrator({ installDir: fakeInstallDir(path.join(base, 'InstallDir')), pd, legacyDir: path.join(base, 'HospitalQMS'), logRoot, action: 'fresh_server', env: { QMS_TEST_DISK_FREE_MB: '100' } });
      assert.strictEqual(r.status, 11, `exit ${r.status}\n${r.out.slice(-2000)}`);
      const err = fs.readFileSync(path.join(logRoot, 'last-install-error.txt'), 'utf8');
      assert.ok(/Insufficient disk space on [A-Z]: available 100 MB, required [\d,]+ MB/.test(err), err);
      assert.ok(/Nothing was changed/.test(err), err);
      assert.ok(!fs.existsSync(path.join(pd, 'pgdata')), 'no pgdata created');
      assert.ok(!fs.existsSync(path.join(pd, 'credentials.json')), 'no credentials created');
      assert.ok(!hasBom(path.join(logRoot, 'current-stage.txt')), 'current-stage.txt has no BOM');
      assert.ok(fs.existsSync(path.join(logRoot, 'last-install-outcome.txt')), 'outcome file for the failure dialog');
      evidence.lowDisk = err.trim();
    });

    // ------------------------------------------------------------------ 5. missing PG_VERSION
    await t('5. Missing PG_VERSION while backups/credentials/vault prove a database existed: orchestrator exit 34 and install-pg exit 12, no new database', async () => {
      const base = path.join(tmpRoot, 'missing-pgversion');
      const pd = path.join(base, 'HitzQMS');
      fs.mkdirSync(path.join(pd, 'upgrade-backups', 'pre-upgrade-20261216-173833', 'pgdata-marker'), { recursive: true });
      fs.writeFileSync(path.join(pd, 'upgrade-backups', 'pre-upgrade-20261216-173833', 'pgdata-marker', 'PG_VERSION'), '15\n');
      fs.writeFileSync(path.join(pd, 'credentials.json'), JSON.stringify({ host: '127.0.0.1', port: 5436, database: 'hospital_qms', user: 'qms_app', password: 'x'.repeat(32), status: 'active', clusterSystemIdentifier: '7451234567890123456' }));
      fs.mkdirSync(path.join(pd, 'vault'), { recursive: true });
      fs.writeFileSync(path.join(pd, 'vault', 'jwt_secrets.dpapi'), crypto.randomBytes(64));
      const credsSha = sha256(path.join(pd, 'credentials.json'));
      const logRoot = path.join(base, 'InstallerLogs');
      for (const action of ['upgrade_server', 'fresh_server']) {
        const r = runOrchestrator({ installDir: fakeInstallDir(path.join(base, 'InstallDir')), pd, legacyDir: path.join(base, 'HospitalQMS'), logRoot, action, env: { QMS_TEST_SKIP_DISK_CHECK: '1' } });
        assert.strictEqual(r.status, 34, `${action}: exit ${r.status}\n${r.out.slice(-2000)}`);
        const err = fs.readFileSync(path.join(logRoot, 'last-install-error.txt'), 'utf8');
        assert.ok(/EXISTING_DATABASE_MISSING/.test(err) && /did NOT create a new empty database/.test(err), err);
        evidence.missingPgVersion = err.trim();
      }
      const r2 = installPg(pd);
      assert.strictEqual(r2.status, 12, `install-pg exit ${r2.status}\n${tail(path.join(pd, 'pg-install.log'))}`);
      assert.ok(/EXISTING_DATABASE_MISSING/.test(fs.readFileSync(path.join(pd, 'pg-install.log'), 'utf8')));
      assert.ok(!fs.existsSync(path.join(pd, 'pgdata', 'PG_VERSION')), 'no database created');
      assert.strictEqual(sha256(path.join(pd, 'credentials.json')), credsSha, 'credentials untouched');
    });

    // ------------------------------------------------------------------ 6-10 real clusters
    const fresh = path.join(tmpRoot, 'fresh', 'HitzQMS');
    let freshCreds = null;
    await t('6. Fresh install: new cluster, credentials active and bound to it, vault binding, all migrations, ports consistent', async () => {
      fs.mkdirSync(fresh, { recursive: true });
      const r = installPg(fresh);
      startedClusters.add(path.join(fresh, 'pgdata'));
      assert.strictEqual(r.status, 0, `install-pg exit ${r.status}\n${tail(path.join(fresh, 'pg-install.log'))}`);
      freshCreds = readJson(path.join(fresh, 'credentials.json'));
      const cs = clusterState(path.join(fresh, 'pgdata'));
      assert.strictEqual(freshCreds.status, 'active');
      assert.strictEqual(freshCreds.clusterSystemIdentifier, cs.systemId);
      // The backend creates the vault on first start; install-pg binds an existing vault only.
      const bindingFile = path.join(fresh, 'vault', 'cluster-binding.json');
      if (fs.existsSync(bindingFile)) assert.strictEqual(String(readJson(bindingFile).clusterSystemIdentifier), cs.systemId);
      assert.strictEqual(Number(readJson(path.join(fresh, 'qms-runtime.json')).databasePort), Number(freshCreds.port));
      assert.ok(new RegExp(`^\\s*port\\s*=\\s*${freshCreds.port}\\b`, 'm').test(fs.readFileSync(path.join(fresh, 'pgdata', 'postgresql.conf'), 'utf8')));
      const n = Number(psql(freshCreds.port, 'hospital_qms', freshCreds.user, freshCreds.password, 'SELECT count(*) FROM schema_migrations'));
      assert.strictEqual(n, forwardMigrations(MIGRATIONS_DIR).length);
      psql(freshCreds.port, 'hospital_qms', freshCreds.user, freshCreds.password, "CREATE TABLE fi_marker (v text); INSERT INTO fi_marker SELECT 'row' || g FROM generate_series(1, 25) g");
      assert.ok(!hasBom(path.join(fresh, 'credentials.json')), 'credentials.json without BOM');
    });

    await t('7. Repair: re-running install-pg keeps the password, cluster identity and data', async () => {
      if (!freshCreds) throw new Error('needs scenario 6');
      const id = clusterState(path.join(fresh, 'pgdata')).systemId;
      // As after the backend's first start: a vault with DPAPI secrets exists.
      fs.mkdirSync(path.join(fresh, 'vault'), { recursive: true });
      fs.writeFileSync(path.join(fresh, 'vault', 'jwt_secrets.dpapi'), crypto.randomBytes(256));
      const r = installPg(fresh);
      assert.strictEqual(r.status, 0, `exit ${r.status}\n${tail(path.join(fresh, 'pg-install.log'))}`);
      assert.strictEqual(String(readJson(path.join(fresh, 'vault', 'cluster-binding.json')).clusterSystemIdentifier), id, 'repair binds the vault to this cluster');
      const c2 = readJson(path.join(fresh, 'credentials.json'));
      assert.strictEqual(c2.password, freshCreds.password);
      assert.strictEqual(c2.clusterSystemIdentifier, id);
      assert.strictEqual(clusterState(path.join(fresh, 'pgdata')).systemId, id, 'same cluster, not re-initialised');
      assert.strictEqual(psql(c2.port, 'hospital_qms', c2.user, c2.password, 'SELECT count(*) FROM fi_marker'), '25');
      freshCreds = c2;
    });

    await t('8. Credential mismatch: credentials.json bound to another cluster -> CREDENTIALS_CLUSTER_MISMATCH (exit 19), cluster and data untouched', async () => {
      if (!freshCreds) throw new Error('needs scenario 6');
      const credsPath = path.join(fresh, 'credentials.json');
      const original = fs.readFileSync(credsPath);
      const id = clusterState(path.join(fresh, 'pgdata')).systemId;
      try {
        fs.writeFileSync(credsPath, JSON.stringify({ ...freshCreds, clusterSystemIdentifier: '7000000000000000001' }));
        const r = installPg(fresh);
        assert.strictEqual(r.status, 19, `exit ${r.status}\n${tail(path.join(fresh, 'pg-install.log'))}`);
        const log = fs.readFileSync(path.join(fresh, 'pg-install.log'), 'utf8');
        assert.ok(/CREDENTIALS_CLUSTER_MISMATCH/.test(log));
        evidence.credMismatch = (/CREDENTIALS_CLUSTER_MISMATCH[^\r\n]*/.exec(log) || [''])[0].slice(0, 600);
        assert.strictEqual(clusterState(path.join(fresh, 'pgdata')).systemId, id);
        assert.strictEqual(psql(freshCreds.port, 'hospital_qms', freshCreds.user, freshCreds.password, 'SELECT count(*) FROM fi_marker'), '25');
      } finally { fs.writeFileSync(credsPath, original); }
      // Vault from another database (e.g. the old folder was restored next to a new cluster).
      const bindingPath = path.join(fresh, 'vault', 'cluster-binding.json');
      const bindingOriginal = fs.readFileSync(bindingPath);
      try {
        fs.writeFileSync(bindingPath, JSON.stringify({ clusterSystemIdentifier: '7000000000000000002' }));
        const r = installPg(fresh);
        assert.strictEqual(r.status, 22, `vault mismatch exit ${r.status}\n${tail(path.join(fresh, 'pg-install.log'))}`);
        const log = fs.readFileSync(path.join(fresh, 'pg-install.log'), 'utf8');
        assert.ok(/CONFIGURATION_INCONSISTENT: .*vault belongs to database cluster 7000000000000000002/.test(log), 'names the vault mismatch');
        evidence.vaultMismatch = (/CONFIGURATION_INCONSISTENT[^\r\n]*/.exec(log) || [''])[0].slice(0, 600);
        assert.strictEqual(psql(freshCreds.port, 'hospital_qms', freshCreds.user, freshCreds.password, 'SELECT count(*) FROM fi_marker'), '25');
      } finally { fs.writeFileSync(bindingPath, bindingOriginal); }
    });

    await t('9. initdb permission denied: precise error, no cluster, pending credentials labelled (never reused as if valid)', async () => {
      const pd = path.join(tmpRoot, 'initdb-denied', 'HitzQMS');
      const pgdata = path.join(pd, 'pgdata');
      fs.mkdirSync(pgdata, { recursive: true });
      const who = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
      execFileSync('icacls', [pgdata, '/deny', `${who}:(CI)(AD)`], { stdio: 'ignore', windowsHide: true });
      try {
        const r = installPg(pd);
        assert.notStrictEqual(r.status, 0, 'must fail');
        const log = fs.readFileSync(path.join(pd, 'pg-install.log'), 'utf8');
        assert.ok(/initdb\.exe failed with exit code \d+/.test(log) && /Permission denied/i.test(log), tail(path.join(pd, 'pg-install.log')));
        assert.ok(/Cleanup: /.test(log), 'states what was cleaned up');
        assert.ok(!fs.existsSync(path.join(pgdata, 'PG_VERSION')), 'no cluster');
        assert.ok(!fs.existsSync(path.join(pd, 'credentials.json')), 'no credentials.json left for later runs to trust');
        assert.ok(fs.readdirSync(pd).some((f) => /^credentials\.json\.failed-initdb-/.test(f)), 'pending credentials labelled .failed-initdb-*');
        assert.ok(!hasBom(path.join(pd, 'last-install-stage.txt')), 'last-install-stage.txt without BOM');
        evidence.initdbDenied = (/initdb\.exe failed[^\r\n]*/.exec(log) || [''])[0].slice(0, 500);
      } finally {
        if (fs.existsSync(pgdata)) try { execFileSync('icacls', [pgdata, '/remove:d', who], { stdio: 'ignore', windowsHide: true }); } catch (_) {}
      }
    });

    await t('10. pg_dump impossible: cleanly stopped cluster -> verified file-level copy (exit 0); crashed cluster -> no copy, exit 13', async () => {
      if (!freshCreds) throw new Error('needs scenario 6');
      const pgdata = path.join(fresh, 'pgdata');
      pgStop(pgdata);
      assert.strictEqual(clusterState(pgdata).state, 'shut down');
      const okRoot = path.join(tmpRoot, 'bk-filecopy');
      const r = runPs(BACKUP, ['-ProgramDataDir', fresh, '-BackupRoot', okRoot, '-PgBinDir', PG_BIN, '-InstallerVersion', '2.0.3', '-ServiceName', `HitzQMS-PostgreSQL-${SUFFIX}`], { QMS_TEST_MODE: '1' });
      assert.strictEqual(r.status, 0, r.out.slice(-3000));
      const m = readJson(path.join(okRoot, 'manifest.json'));
      assert.strictEqual(m.verified, true);
      assert.strictEqual(m.backupCompleteness, 'complete-file-level');
      assert.strictEqual(sha256(path.join(okRoot, m.fileLevelCopy.listFile)), m.fileLevelCopy.listSha256);
      assert.ok(fs.existsSync(path.join(okRoot, 'pgdata-filecopy', 'PG_VERSION')));
      // crash: hard-kill the postmaster so postmaster.pid stays and pg_control says "in production"
      pgStart(pgdata, freshCreds.port);
      const pid = Number(fs.readFileSync(path.join(pgdata, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
      execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
      await sleep(1500);
      assert.ok(fs.existsSync(path.join(pgdata, 'postmaster.pid')));
      const badRoot = path.join(tmpRoot, 'bk-crashed');
      const r2 = runPs(BACKUP, ['-ProgramDataDir', fresh, '-BackupRoot', badRoot, '-PgBinDir', PG_BIN, '-InstallerVersion', '2.0.3', '-ServiceName', `HitzQMS-PostgreSQL-${SUFFIX}`], { QMS_TEST_MODE: '1' });
      assert.strictEqual(r2.status, 13, r2.out.slice(-3000));
      assert.ok(/No file-level fallback/.test(r2.out), 'says why no file copy was taken');
      assert.ok(!fs.existsSync(path.join(badRoot, 'pgdata-filecopy', 'PG_VERSION')), 'no inconsistent copy presented as a backup');
      pgStart(pgdata, freshCreds.port); // crash recovery; the data must still be there
      assert.strictEqual(psql(freshCreds.port, 'hospital_qms', freshCreds.user, freshCreds.password, 'SELECT count(*) FROM fi_marker'), '25');
      pgStop(pgdata);
    });

    // ------------------------------------------------------------------ 11. v1 server upgrade
    await t('11. v1.0.24 Main Server upgrade via the orchestrator: verified backup, only 037+ applied, tickets/outbox/vault kept, v1 folder kept as rollback', async () => {
      const v1Mig = fs.existsSync(V1_MIGRATIONS_PACKAGED) ? V1_MIGRATIONS_PACKAGED : MIGRATIONS_DIR;
      const legacyDir = path.join(tmpRoot, 'v1server', 'HospitalQMS');
      const v1 = buildV1Server(legacyDir, await freePort(5433, 5445), v1Mig);
      seedV1Data(v1.port, v1.pass);
      const res = await upgradeV1ViaOrchestrator('v1server', legacyDir, v1);
      assert.strictEqual(res.rt.serverPort, 5200, 'v1 HTTP port 5000 mapped to the v2 port');
      assert.strictEqual(res.rt.migratedFromLegacy.legacyServerPort, 5000);
      evidence.v1Synthetic = { before: res.before, after: res.after, migrations: `${res.migCount} (highest ${res.highest})`, v1MigrationsFrom: v1Mig };
      pgStop(path.join(res.pd, 'pgdata'));
    });

    // ------------------------------------------------------------------ 14. rerun after an unfinished v1 upgrade
    await t('14. Rerun after a v1 upgrade that stopped after the copy: continues with the verified copy; if v1 was started again meanwhile, stops (LEGACY_DATA_NEWER_THAN_COPY) and changes nothing', async () => {
      const v1Mig = fs.existsSync(V1_MIGRATIONS_PACKAGED) ? V1_MIGRATIONS_PACKAGED : MIGRATIONS_DIR;
      const legacyDir = path.join(tmpRoot, 'v1rerun', 'HospitalQMS');
      const v1 = buildV1Server(legacyDir, await freePort(5433, 5445), v1Mig);
      seedV1Data(v1.port, v1.pass);
      const first = await upgradeV1ViaOrchestrator('v1rerun', legacyDir, v1); // stops at Stage 9 (exit 21)
      const base = path.join(tmpRoot, 'upg-v1rerun');
      const logRoot = path.join(base, 'InstallerLogs');
      const outcome1 = fs.readFileSync(path.join(logRoot, 'last-install-outcome.txt'), 'utf8');
      assert.ok(/cannot simply be started again/.test(outcome1) && /run Setup again \(choose Upgrade\)/.test(outcome1), `failure outcome explains the state: ${outcome1}`);
      assert.ok(first.rt.migratedFromLegacy.legacyPgControlSha256, 'copy fingerprinted against the v1 pg_control');
      assert.ok(!first.rt.migratedFromLegacy.completedAt, 'not marked completed after a failed run');
      const newestLog = () => fs.readdirSync(logRoot).filter((f) => /^install-v2-.*\.log$/.test(f)).sort().map((f) => path.join(logRoot, f)).pop();
      const installDir = path.join(base, 'InstallDir');

      // (a) v1 untouched since the copy: the rerun continues with the copy (normal v2 upgrade path).
      await sleep(1100); // distinct log file name (seconds resolution)
      const r2 = runOrchestrator({ installDir, pd: first.pd, legacyDir, logRoot, action: 'upgrade_server', env: { QMS_TEST_SKIP_DISK_CHECK: '1' } });
      const log2 = fs.readFileSync(newestLog(), 'utf8');
      assert.strictEqual(r2.status, 21, `rerun exit ${r2.status}\n${log2.slice(-3000)}`);
      assert.ok(/Continuing the unfinished v1 upgrade/.test(log2), 'rerun recognised the unfinished v1 upgrade');
      assert.ok(!/v1-migration/.test(log2.split('Continuing the unfinished')[1] || ''), 'no second v1 copy');
      const creds2 = readJson(path.join(first.pd, 'credentials.json'));
      assert.strictEqual(creds2.clusterSystemIdentifier, first.creds.clusterSystemIdentifier, 'same cluster');
      assert.deepStrictEqual(counts(creds2.port, creds2.user, creds2.password), first.after, 'data unchanged by the rerun');

      // (b) v1 started again after the copy (pg_control rewritten): the rerun must refuse and change nothing.
      pgStop(path.join(first.pd, 'pgdata'));
      pgStart(v1.pgdata, v1.port);
      psql(v1.port, 'hospital_qms', 'qms_app', v1.pass, "SELECT 1");
      pgStop(v1.pgdata);
      const ctlBefore = sha256(path.join(first.pd, 'pgdata', 'global', 'pg_control'));
      const credsShaBefore = sha256(path.join(first.pd, 'credentials.json'));
      await sleep(1100);
      const r3 = runOrchestrator({ installDir, pd: first.pd, legacyDir, logRoot, action: 'upgrade_server', env: { QMS_TEST_SKIP_DISK_CHECK: '1' } });
      const err3 = fs.readFileSync(path.join(logRoot, 'last-install-error.txt'), 'utf8');
      assert.strictEqual(r3.status, 12, `exit ${r3.status}: ${err3}`);
      assert.ok(/LEGACY_DATA_NEWER_THAN_COPY/.test(err3) && /pgdata\.old-v1-copy/.test(err3), `actionable message: ${err3}`);
      assert.strictEqual(sha256(path.join(first.pd, 'pgdata', 'global', 'pg_control')), ctlBefore, 'v2 copy not started or modified');
      assert.strictEqual(sha256(path.join(first.pd, 'credentials.json')), credsShaBefore, 'v2 credentials untouched');
      assert.ok(fs.existsSync(path.join(v1.pgdata, 'PG_VERSION')), 'v1 database in place');
      evidence.v1Rerun = { firstRunExit: 21, rerunExit: r2.status, afterV1RestartedExit: r3.status, message: err3.slice(0, 200) };
    });

    // ------------------------------------------------------------------ 12. v1 client upgrade
    await t('12. v1.0.24 client upgrade: server address and device role carried over, port 5000 -> 5200, no database or backend on the client', async () => {
      const base = path.join(tmpRoot, 'v1client');
      const legacyDir = path.join(base, 'HospitalQMS');
      fs.mkdirSync(legacyDir, { recursive: true });
      const v1rt = { role: 'client', serverHost: '192.168.10.20', serverPort: 5000, serverUrl: 'http://192.168.10.20:5000', deviceRole: 'counter', counterNumber: 3, setupCompleted: true, version: '1.0.24' };
      fs.writeFileSync(path.join(legacyDir, 'qms-runtime.json'), JSON.stringify(v1rt, null, 4));
      fs.writeFileSync(path.join(legacyDir, 'installation-mode.txt'), 'client');
      const legacySha = sha256(path.join(legacyDir, 'qms-runtime.json'));
      const pd = path.join(base, 'HitzQMS');
      const logRoot = path.join(base, 'InstallerLogs');
      const r = runOrchestrator({ installDir: fakeInstallDir(path.join(base, 'InstallDir')), pd, legacyDir, logRoot, action: 'workstation', role: 'client' });
      assert.strictEqual(r.status, 0, `exit ${r.status}\n${r.out.slice(-3000)}`);
      const rt = readJson(path.join(pd, 'qms-runtime.json'));
      assert.strictEqual(rt.role, 'client');
      assert.strictEqual(rt.serverHost, '192.168.10.20');
      assert.strictEqual(rt.serverPort, 5200);
      assert.strictEqual(rt.serverUrl, 'http://192.168.10.20:5200');
      assert.strictEqual(rt.deviceRole, 'counter');
      assert.strictEqual(rt.counterNumber, 3);
      assert.strictEqual(rt.migratedFromLegacy.legacyServerPort, 5000);
      assert.strictEqual(fs.readFileSync(path.join(pd, 'installation-mode.txt'), 'utf8').trim(), 'client');
      assert.ok(!fs.existsSync(path.join(pd, 'pgdata')), 'no database on a client');
      assert.strictEqual(sha256(path.join(legacyDir, 'qms-runtime.json')), legacySha, 'v1 file untouched');
      // Per-user v1 settings (%APPDATA%\<v1 product>\qms-config.json) are imported by the app on first start.
      const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
      assert.ok(/if \(!fs\.existsSync\(configPath\)\) importLegacyV1ClientConfig\(configPath\)/.test(mainJs), 'v2 imports the v1 per-user config when it has none');
      assert.ok(mainJs.includes("'Hospital Queue Management System', 'hospital-queue-management-system'"), 'both v1 userData folder names');
      assert.ok(/deviceId: legacy\.deviceId/.test(mainJs), 'v1 device id kept (workstation approval)');
      evidence.v1Client = rt;
    });

    // ------------------------------------------------------------------ 13. copy of real v1 data
    await t('13. Upgrade of a COPY of real v1 data (QMS_FI_REAL_V1_DIR) with before/after row counts', async () => {
      const src = process.env.QMS_FI_REAL_V1_DIR;
      if (!src) return 'skip';
      assert.ok(fs.existsSync(path.join(src, 'pgdata', 'PG_VERSION')), `${src} is not a v1 data folder`);
      const legacyDir = path.join(tmpRoot, 'v1real', 'HospitalQMS');
      const rc = spawnSync('robocopy.exe', [src, legacyDir, '/E', '/COPY:DAT', '/R:1', '/W:1', '/NP', '/NFL', '/NDL', '/NJH', '/NJS'], { stdio: 'ignore', windowsHide: true });
      assert.ok(rc.status < 8, `robocopy exit ${rc.status}`);
      const c = readJson(path.join(legacyDir, 'credentials.json'));
      const port = (await isPortFree(Number(c.port))) ? Number(c.port) : await freePort(5433, 5445);
      if (port !== Number(c.port)) {
        // the copy only: point it at a free port so it never meets another cluster
        const conf = path.join(legacyDir, 'pgdata', 'postgresql.conf');
        fs.writeFileSync(conf, fs.readFileSync(conf, 'utf8').replace(/^(\s*port\s*=\s*)\d+/m, `$1${port}`));
        fs.writeFileSync(path.join(legacyDir, 'credentials.json'), JSON.stringify({ ...c, port }, null, 4));
      }
      const v1 = { pgdata: path.join(legacyDir, 'pgdata'), port, pass: c.password };
      pgStart(v1.pgdata, port); // crash recovery happens on the copy if the source was not shut down cleanly
      const res = await upgradeV1ViaOrchestrator('v1real', legacyDir, v1);
      evidence.v1Real = { source: src, before: res.before, after: res.after, migrations: `${res.migCount} (highest ${res.highest})`, highestBefore: readJson(path.join(res.backupDir, 'manifest.json')).highestAppliedMigrationNumber };
      pgStop(path.join(res.pd, 'pgdata'));
    });
  } finally {
    for (const d of startedClusters) pgStop(d);
    // Only relevant when run elevated (pg_ctl register would then succeed): remove our own test services.
    for (const name of [`HitzQMS-PostgreSQL-${SUFFIX}`, `HospitalQMS-PostgreSQL-${SUFFIX}`]) {
      if (spawnSync('sc.exe', ['query', name], { stdio: 'ignore', windowsHide: true }).status === 0) {
        spawnSync('sc.exe', ['stop', name], { stdio: 'ignore', windowsHide: true });
        spawnSync('sc.exe', ['delete', name], { stdio: 'ignore', windowsHide: true });
      }
    }
    for (const d of fs.existsSync(tmpRoot) ? fs.readdirSync(tmpRoot) : []) {
      for (const p of [path.join(tmpRoot, d, 'HitzQMS', 'pgdata'), path.join(tmpRoot, d, 'HospitalQMS', 'pgdata')]) {
        if (fs.existsSync(path.join(p, 'postmaster.pid'))) pgStop(p);
      }
    }
    const evidenceFile = path.join(ROOT, 'test-results', `installer-failure-injection${only.length ? `-only-${only.join('_')}` : ''}.json`);
    try {
      fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
      fs.writeFileSync(evidenceFile, JSON.stringify({ at: new Date().toISOString(), passed, failed, skipped, results, evidence }, null, 2));
      console.log(`Evidence: ${evidenceFile}`);
    } catch (_) {}
    if (!process.env.QMS_FI_KEEP_TMP && failed === 0) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    } else {
      console.log(`Sandbox kept for inspection: ${tmpRoot}`);
    }
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (evidence.v1Synthetic) console.log('v1 synthetic upgrade counts:', JSON.stringify(evidence.v1Synthetic));
  if (evidence.v1Real) console.log('v1 REAL-data copy upgrade counts:', JSON.stringify(evidence.v1Real));
  return failed === 0 ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((e) => { console.error(e); process.exit(1); });
