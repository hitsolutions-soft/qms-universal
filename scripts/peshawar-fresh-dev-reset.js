#!/usr/bin/env node
/**
 * Authorized destructive fresh-install reset for IBCC Peshawar isolated development ONLY.
 *
 * Safety:
 *  - Targets hospital_qms_peshawar_dev @ 127.0.0.1:5434 exclusively
 *  - Never touches Branch 1 (5000 / 5433 / ProgramData\HospitalQMS)
 *  - Does not drop the PostgreSQL cluster or delete .peshawar-dev entirely
 *  - Keeps cloud sync PAUSED
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { execFileSync, execSync } = require('child_process');

const {
  getPeshawarDefaults,
  isForbiddenBranch1Path,
  assertNotBranch1Path,
  BRANCH1_DB_NAME,
  BRANCH1_DB_PORT,
  BRANCH1_HTTP_PORT,
} = require('../backend/config/qmsRuntimePaths');

const defaults = getPeshawarDefaults();
const WORKSPACE = path.resolve(__dirname, '..');
const BACKEND_DIR = path.join(WORKSPACE, 'backend');
const PESHAWAR_ROOT = path.join(WORKSPACE, '.peshawar-dev');
const RUNTIME_ROOT = path.join(PESHAWAR_ROOT, 'runtime');
const USER_DATA_DIR = path.join(PESHAWAR_ROOT, 'electron-user-data');
const PGDATA_DIR = path.join(PESHAWAR_ROOT, 'pgdata');
const UPLOADS_DIR = path.join(RUNTIME_ROOT, 'uploads');
const MEDIA_JOBS_DIR = path.join(RUNTIME_ROOT, 'media-processing');
const VIDEO_TOOLS_DIR = path.join(RUNTIME_ROOT, 'video-tools');
const BACKUPS_DIR = path.join(RUNTIME_ROOT, 'backups');
const CREDENTIALS_PATH = path.join(RUNTIME_ROOT, 'credentials.json');
const ENV_PATH = path.join(RUNTIME_ROOT, '.env');
const SUPABASE_ENV_PATH = path.join(RUNTIME_ROOT, 'supabase.env');
const MIGRATIONS_DIR = path.join(BACKEND_DIR, 'db', 'migrations');
const REPORT_SCRATCH = path.join(WORKSPACE, 'scratch', 'peshawar_fresh_reset');

const HTTP_PORT = 5100;
const DB_PORT = 5434;
const DB_NAME = 'hospital_qms_peshawar_dev';
const DB_HOST = '127.0.0.1';

function fail(msg, code = 1) {
  console.error(`❌ ${msg}`);
  process.exit(code);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function readEnvMap(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = line.match(/^([^=]+)=(.*)$/);
    if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

function setEnvKey(filePath, key, value) {
  const lines = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
    : [];
  let found = false;
  const next = lines.map((line) => {
    if (line.startsWith(`${key}=`)) {
      found = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!found) next.push(`${key}=${value}`);
  while (next.length && next[next.length - 1] === '') next.pop();
  fs.writeFileSync(filePath, `${next.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
}

function findPgBin() {
  const candidates = [
    path.join(WORKSPACE, 'installer', 'postgresql', 'pgsql', 'bin'),
    path.join(WORKSPACE, 'dist-installer', 'win-unpacked', 'resources', 'pgsql', 'bin'),
  ];
  for (const d of candidates) {
    if (fs.existsSync(path.join(d, 'psql.exe')) && fs.existsSync(path.join(d, 'pg_dump.exe'))) {
      return d;
    }
  }
  fail('Bundled PostgreSQL client tools not found under installer/postgresql/pgsql/bin.');
}

function loadCredentials() {
  assertNotBranch1Path(CREDENTIALS_PATH, 'credentials');
  if (!fs.existsSync(CREDENTIALS_PATH)) fail('Missing .peshawar-dev/runtime/credentials.json');
  const creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
  if (Number(creds.port) !== DB_PORT) fail(`Credentials port ${creds.port} != ${DB_PORT}`);
  if (String(creds.database) !== DB_NAME) fail(`Credentials database ${creds.database} != ${DB_NAME}`);
  if (Number(creds.port) === BRANCH1_DB_PORT || String(creds.database) === BRANCH1_DB_NAME) {
    fail('Credentials point at Branch 1 — aborting.');
  }
  if (String(creds.host) !== '127.0.0.1' && String(creds.host) !== 'localhost') {
    fail(`Credentials host must be localhost/127.0.0.1, got ${creds.host}`);
  }
  return creds;
}

function psql(pgBin, creds, database, sql, extraArgs = []) {
  const args = [
    '-h', creds.host,
    '-p', String(creds.port),
    '-U', creds.user,
    '-d', database,
    '-v', 'ON_ERROR_STOP=1',
    ...extraArgs,
    '-c', sql,
  ];
  return execFileSync(path.join(pgBin, 'psql.exe'), args, {
    encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: creds.password },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function psqlFile(pgBin, creds, database, filePath) {
  return execFileSync(
    path.join(pgBin, 'psql.exe'),
    ['-h', creds.host, '-p', String(creds.port), '-U', creds.user, '-d', database, '-v', 'ON_ERROR_STOP=1', '-f', filePath],
    {
      encoding: 'utf8',
      env: { ...process.env, PGPASSWORD: creds.password },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
}

function getPidsOnPort(port) {
  try {
    const out = execSync(`netstat -ano | findstr :${port}`, {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      const parts = line.trim().split(/\s+/);
      const pid = parseInt(parts[parts.length - 1], 10);
      if (pid > 0) pids.add(pid);
    }
    return [...pids];
  } catch (_) {
    return [];
  }
}

function stopPeshawarHttpOnly() {
  const pids5100 = getPidsOnPort(HTTP_PORT);
  const pids5000 = getPidsOnPort(BRANCH1_HTTP_PORT);
  console.log(`ℹ️ Port ${HTTP_PORT} PIDs: ${pids5100.join(', ') || '(none)'}`);
  console.log(`ℹ️ Port ${BRANCH1_HTTP_PORT} PIDs (Branch 1 — DO NOT TOUCH): ${pids5000.join(', ') || '(none)'}`);
  for (const pid of pids5100) {
    if (pids5000.includes(pid)) {
      fail(`PID ${pid} listens on both ${HTTP_PORT} and ${BRANCH1_HTTP_PORT} — aborting for safety.`);
    }
    try {
      execSync(`taskkill /PID ${pid} /T /F`, { windowsHide: true, stdio: 'ignore' });
      console.log(`✅ Stopped Peshawar listener PID ${pid} on port ${HTTP_PORT}`);
    } catch (e) {
      console.warn(`⚠️ Could not stop PID ${pid}: ${e.message}`);
    }
  }
}

function rmDirContents(dir, { keepNames = [] } = {}) {
  if (!fs.existsSync(dir)) return { removed: 0 };
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (keepNames.includes(name)) continue;
    const full = path.join(dir, name);
    fs.rmSync(full, { recursive: true, force: true });
    removed += 1;
  }
  return { removed };
}

function preflight(env, creds) {
  console.log('🔒 Running isolation preflight…');
  if (env.QMS_PESHAWAR_DEV !== '1') fail('QMS_PESHAWAR_DEV must equal 1');
  if (!String(env.QMS_RUNTIME_ROOT || '').replace(/\\\\/g, '\\').toLowerCase().includes('.peshawar-dev')) {
    // Also accept path resolved form
    const runtime = path.resolve(String(env.QMS_RUNTIME_ROOT || '').replace(/\\\\/g, '\\') || RUNTIME_ROOT);
    if (!runtime.toLowerCase().includes(`${path.sep}.peshawar-dev${path.sep}`.toLowerCase()) &&
        !runtime.toLowerCase().endsWith(`${path.sep}.peshawar-dev${path.sep}runtime`.toLowerCase()) &&
        path.resolve(runtime) !== path.resolve(RUNTIME_ROOT)) {
      fail(`Runtime root is not inside .peshawar-dev: ${runtime}`);
    }
  }
  if (isForbiddenBranch1Path(RUNTIME_ROOT) || isForbiddenBranch1Path(PESHAWAR_ROOT)) {
    fail('Runtime collides with Branch 1 ProgramData');
  }
  if (Number(env.LOCAL_PG_PORT) !== DB_PORT) fail(`LOCAL_PG_PORT must be ${DB_PORT}`);
  if (String(env.LOCAL_PG_DATABASE) !== DB_NAME) fail(`LOCAL_PG_DATABASE must be ${DB_NAME}`);
  if (String(env.LOCAL_PG_HOST) !== '127.0.0.1' && String(env.LOCAL_PG_HOST) !== 'localhost') {
    fail('LOCAL_PG_HOST must be 127.0.0.1');
  }
  if (Number(env.PORT) === BRANCH1_HTTP_PORT) fail('Peshawar PORT must not be 5000');
  if (Number(creds.port) === BRANCH1_DB_PORT) fail('Target port is Branch 1 5433');
  if (String(creds.database) === BRANCH1_DB_NAME) fail('Target database is Branch 1 hospital_qms');
  if (!fs.existsSync(PGDATA_DIR)) fail('Isolated pgdata missing — refusing cluster-level operations');
  console.log('✅ Preflight passed');
}

async function runMigrations(creds) {
  const { Pool } = require(path.join(BACKEND_DIR, 'node_modules', 'pg'));
  const pool = new Pool({
    host: creds.host,
    port: creds.port,
    database: creds.database,
    user: creds.user,
    password: creds.password,
  });
  try {
    const Migrator = require(path.join(BACKEND_DIR, 'db', 'migrator'));
    const migrator = new Migrator(pool, MIGRATIONS_DIR);
    const result = await migrator.migrate();
    if (result.errors && result.errors.length) {
      console.error(result.errors);
      fail('Migration errors after fresh recreate');
    }
    return result;
  } finally {
    await pool.end();
  }
}

async function main() {
  ensureDir(REPORT_SCRATCH);
  ensureDir(BACKUPS_DIR);

  const env = readEnvMap(ENV_PATH);
  const creds = loadCredentials();
  preflight(env, creds);

  const pgBin = findPgBin();
  console.log(`ℹ️ Using PostgreSQL tools: ${pgBin}`);

  // Identity check before any mutation
  const identity = psql(
    pgBin,
    creds,
    DB_NAME,
    `SELECT current_database() AS db, inet_server_addr()::text AS addr, inet_server_port() AS port;`
  );
  console.log(identity);
  if (!identity.includes(DB_NAME) || !identity.includes(String(DB_PORT))) {
    fail('Pre-drop identity check failed — aborting');
  }

  // Backup
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(BACKUPS_DIR, `hospital_qms_peshawar_dev_BEFORE_FRESH_RESET_${stamp}.dump`);
  console.log(`💾 Backing up to ${backupFile}`);
  execFileSync(
    path.join(pgBin, 'pg_dump.exe'),
    ['-h', creds.host, '-p', String(creds.port), '-U', creds.user, '-d', DB_NAME, '-F', 'c', '-f', backupFile],
    { env: { ...process.env, PGPASSWORD: creds.password }, windowsHide: true, stdio: 'inherit' }
  );
  console.log(`✅ Backup size: ${fs.statSync(backupFile).size} bytes`);

  // Stop Peshawar HTTP only
  stopPeshawarHttpOnly();

  // Isolated cluster: postgres superuser password matches credentials.json password.
  const dropUser = { ...creds, user: 'postgres' };

  const confirm = psql(
    pgBin,
    dropUser,
    'postgres',
    `SELECT current_database() AS connected_to, inet_server_port() AS port,
            (SELECT datname FROM pg_database WHERE datname='${DB_NAME.replace(/'/g, "''")}') AS target;`
  );
  console.log(confirm);
  if (!confirm.includes(String(DB_PORT)) || !confirm.includes(DB_NAME)) {
    fail('Immediate pre-DROP identity verification failed');
  }

  console.log(`🗑️ Terminating backends and DROP/CREATE DATABASE ${DB_NAME}…`);
  // DROP/CREATE must NOT run inside an implicit multi-statement transaction block.
  psql(
    pgBin,
    dropUser,
    'postgres',
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME.replace(/'/g, "''")}' AND pid <> pg_backend_pid();`
  );
  psql(
    pgBin,
    dropUser,
    'postgres',
    `DROP DATABASE IF EXISTS "${DB_NAME.replace(/"/g, '""')}";`
  );
  psql(
    pgBin,
    dropUser,
    'postgres',
    `CREATE DATABASE "${DB_NAME.replace(/"/g, '""')}" OWNER "${String(creds.user).replace(/"/g, '""')}";`
  );
  psql(
    pgBin,
    dropUser,
    'postgres',
    `GRANT ALL PRIVILEGES ON DATABASE "${DB_NAME.replace(/"/g, '""')}" TO "${String(creds.user).replace(/"/g, '""')}";`
  );
  console.log('✅ Database recreated empty');

  console.log('🔄 Applying migrations 001–035…');
  const mig = await runMigrations(creds);
  console.log('✅ Migrations applied', JSON.stringify({
    applied: mig.applied || mig.migrated || mig.results || 'ok',
  }));

  // Verify schema + fresh seed posture
  const verifySql = `
SELECT current_database() AS db, inet_server_port() AS port;
SELECT COUNT(*)::int AS migrations FROM schema_migrations;
SELECT COUNT(*)::int AS tickets FROM tickets;
SELECT COUNT(*)::int AS users FROM users;
SELECT COUNT(*)::int AS departments FROM departments;
SELECT COUNT(*)::int AS counters FROM counters;
SELECT COUNT(*)::int AS dispensers FROM dispensers;
SELECT COUNT(*)::int AS displays FROM displays;
SELECT COUNT(*)::int AS activities FROM activities;
SELECT COUNT(*)::int AS outbox FROM sync_outbox;
SELECT COUNT(*)::int AS patients FROM patients;
SELECT hospital_name, is_setup_complete FROM system_settings LIMIT 1;
SELECT name, code FROM hospitals LIMIT 1;
`;
  const verifyPath = path.join(REPORT_SCRATCH, 'post-reset-verify.sql');
  fs.writeFileSync(verifyPath, verifySql);
  const verifyOut = psqlFile(pgBin, creds, DB_NAME, verifyPath);
  fs.writeFileSync(path.join(REPORT_SCRATCH, 'post-reset-verify.txt'), verifyOut);
  console.log(verifyOut);

  // Media cleanup (preserve video-tools + logo files on disk)
  ensureDir(path.join(UPLOADS_DIR, 'videos'));
  ensureDir(path.join(UPLOADS_DIR, 'logo'));
  const videos = rmDirContents(path.join(UPLOADS_DIR, 'videos'));
  const mediaJobs = rmDirContents(MEDIA_JOBS_DIR, { keepNames: [] });
  console.log(`🧹 Removed ${videos.removed} video upload entries; ${mediaJobs.removed} media-processing entries`);
  console.log(`ℹ️ Preserved video-tools at ${VIDEO_TOOLS_DIR}: ${fs.existsSync(VIDEO_TOOLS_DIR)}`);

  // Fresh runtime state for setup wizard
  const setupToken = path.join(RUNTIME_ROOT, 'setup-token.txt');
  if (fs.existsSync(setupToken)) {
    fs.unlinkSync(setupToken);
    console.log('🧹 Removed old setup-token.txt (will regenerate on launch)');
  }
  const printJobs = path.join(RUNTIME_ROOT, 'print_jobs.json');
  if (fs.existsSync(printJobs)) fs.writeFileSync(printJobs, '[]\n');
  const cfgPath = path.join(USER_DATA_DIR, 'qms-config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.setupCompleted = false;
      cfg.peshawarDev = true;
      cfg.serverPort = HTTP_PORT;
      cfg.databasePort = DB_PORT;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      console.log('✅ Marked electron qms-config setupCompleted=false');
    } catch (e) {
      console.warn('⚠️ Could not update qms-config.json:', e.message);
    }
  }

  // Cloud sync paused in both env files
  setEnvKey(ENV_PATH, 'QMS_DISABLE_CLOUD_SYNC', '1');
  setEnvKey(ENV_PATH, 'QMS_PESHAWAR_DEV', '1');
  if (fs.existsSync(SUPABASE_ENV_PATH)) {
    setEnvKey(SUPABASE_ENV_PATH, 'QMS_DISABLE_CLOUD_SYNC', '1');
  } else {
    fs.writeFileSync(SUPABASE_ENV_PATH, 'QMS_DISABLE_CLOUD_SYNC=1\n', { encoding: 'utf8', mode: 0o600 });
  }
  console.log('☁️ Ensured QMS_DISABLE_CLOUD_SYNC=1 in .env and supabase.env');

  // Branch 1 isolation smoke
  const still5000 = getPidsOnPort(BRANCH1_HTTP_PORT);
  console.log(`ℹ️ Branch 1 port 5000 after reset: ${still5000.join(', ') || '(none listening / untouched)'}`);

  fs.writeFileSync(
    path.join(REPORT_SCRATCH, 'reset-summary.json'),
    JSON.stringify(
      {
        backupFile,
        database: DB_NAME,
        port: DB_PORT,
        host: DB_HOST,
        videosRemoved: videos.removed,
        mediaJobsRemoved: mediaJobs.removed,
        timestamp: new Date().toISOString(),
      },
      null,
      2
    )
  );

  console.log('');
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║   PESHAWAR FRESH DEVELOPMENT RESET COMPLETE             ║');
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log('║  Launch: npm run dev:peshawar                           ║');
  console.log('║  Expect: First-run setup wizard (no seeded admin)       ║');
  console.log('║  Cloud sync: PAUSED                                     ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
