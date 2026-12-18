#!/usr/bin/env node
/**
 * QMS Development (QMS-Dev) isolated development launcher
 * (Invoked via scripts/launch-qms-dev.js; retained at launch-lahore-dev.js for backward compatibility.)
 *
 * Safety guarantees:
 *  - Never stops, kills, uninstalls, migrates, or resets Branch 1 QMS / hospital_qms / port 5433.
 *  - Never reads Branch 1 credentials, device identity, or ProgramData\HospitalQMS.
 *  - Uses dedicated HTTP port 5200, PostgreSQL port 5435, and isolated workspace runtime
 *    (.qms-dev when present, or safely reuses existing .lahore-dev to preserve PGDATA & DPAPI vault).
 *  - Cloud sync disabled by default.
 *  - Fail closed if isolation settings are incomplete.
 */

'use strict';

// A real Windows/OS QMS_DISABLE_CLOUD_SYNC override, captured before any module (e.g.
// provision-supervisor-key.js) loads the runtime .env into this process.
const OS_DISABLE_CLOUD_SYNC = (process.env.QMS_DISABLE_CLOUD_SYNC !== undefined &&
  String(process.env.QMS_DISABLE_CLOUD_SYNC).trim() !== '')
  ? String(process.env.QMS_DISABLE_CLOUD_SYNC).trim()
  : undefined;

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { execFileSync, spawn, execSync } = require('child_process');

const {
  getQmsDevDefaults,
  isForbiddenBranch1Path,
  assertNotBranch1Path,
  BRANCH1_DB_NAME,
  BRANCH1_DB_PORT,
  BRANCH1_HTTP_PORT,
} = require('../backend/config/qmsRuntimePaths');

const defaults = getQmsDevDefaults();
const WORKSPACE = path.resolve(__dirname, '..');
const BACKEND_DIR = path.join(WORKSPACE, 'backend');
const QMS_DEV_CANONICAL_ROOT = path.join(WORKSPACE, '.qms-dev');
const QMS_DEV_LEGACY_ROOT = path.join(WORKSPACE, '.lahore-dev');
// Prefer .qms-dev when initialized; safely reuse existing .lahore-dev so existing PGDATA & DPAPI vaults stay intact.
const LAHORE_ROOT = fs.existsSync(path.join(QMS_DEV_CANONICAL_ROOT, 'runtime'))
  ? QMS_DEV_CANONICAL_ROOT
  : (fs.existsSync(path.join(QMS_DEV_LEGACY_ROOT, 'runtime')) || fs.existsSync(path.join(QMS_DEV_LEGACY_ROOT, 'pgdata'))
    ? QMS_DEV_LEGACY_ROOT
    : QMS_DEV_CANONICAL_ROOT);
const ACTIVE_DEV_DIR_LABEL = path.basename(LAHORE_ROOT);
const RUNTIME_ROOT = path.join(LAHORE_ROOT, 'runtime');
const USER_DATA_DIR = path.join(LAHORE_ROOT, 'electron-user-data');
const PGDATA_DIR = path.join(LAHORE_ROOT, 'pgdata');
const LOGS_DIR = path.join(RUNTIME_ROOT, 'logs');
const UPLOADS_DIR = path.join(RUNTIME_ROOT, 'uploads');
const BACKUPS_DIR = path.join(RUNTIME_ROOT, 'backups');
const MEDIA_JOBS_DIR = path.join(RUNTIME_ROOT, 'media-processing');
const CREDENTIALS_PATH = path.join(RUNTIME_ROOT, 'credentials.json');
const CONFIG_PATH = path.join(USER_DATA_DIR, 'qms-config.json');
const ENV_PATH = path.join(RUNTIME_ROOT, '.env');
const MIGRATIONS_DIR = path.join(BACKEND_DIR, 'db', 'migrations');

const { getNetworkInterfacesInfo } = require('../backend/utils/networkInfo');

function resolveEffectiveCloudSyncFlag(appEnv = {}) {
  if (!Object.prototype.hasOwnProperty.call(appEnv, 'QMS_DISABLE_CLOUD_SYNC')) {
    return {
      effective: '1',
      paused: true,
      enabled: false,
      reason: 'default_paused_unset',
      sources: [],
    };
  }
  const value = String(appEnv.QMS_DISABLE_CLOUD_SYNC).trim();
  const enabled = value === '0';
  return {
    effective: enabled ? '0' : '1',
    paused: !enabled,
    enabled,
    reason: enabled ? 'explicit_flag_zero' : 'fail_closed_pause',
    sources: [{ source: '.env', value }],
  };
}

function resolveCloudLaunchEnv(envMap = {}, options = {}) {
  const appEnv = options.appEnv || {};
  const schemaReady = String(
    appEnv.QMS_CLOUD_SCHEMA_READY || envMap.QMS_CLOUD_SCHEMA_READY || ''
  ).trim();

  const flagInfo = Object.keys(appEnv).length
    ? resolveEffectiveCloudSyncFlag(appEnv)
    : null;

  const requestedDisable = flagInfo
    ? flagInfo.effective
    : Object.prototype.hasOwnProperty.call(envMap, 'QMS_DISABLE_CLOUD_SYNC')
      ? String(envMap.QMS_DISABLE_CLOUD_SYNC).trim()
      : '1';

  const effectiveDisable = requestedDisable === '0' ? '0' : '1';
  const bannerLabel = effectiveDisable === '0'
    ? 'ENABLED (Head Office HTTPS publisher)'
    : 'PAUSED (local PostgreSQL authoritative)';

  return {
    QMS_DISABLE_CLOUD_SYNC: effectiveDisable,
    QMS_CLOUD_SCHEMA_READY: schemaReady,
    schemaReady: schemaReady === '1',
    paused: effectiveDisable === '1',
    requestedEnabled: requestedDisable === '0',
    bannerLabel,
    warnings: [],
    flagInfo,
  };
}

const HTTP_PORT_EXPLICIT = Boolean(process.env.QMS_DEV_HTTP_PORT || process.env.LAHORE_HTTP_PORT);
let HTTP_PORT = parseInt(process.env.QMS_DEV_HTTP_PORT || process.env.LAHORE_HTTP_PORT || String(defaults.httpPort), 10);
// When the default port is held by another program (typically an installed HitzQMS on this
// PC, which also uses 5200), development moves to a free port here. 5200-5215 belong to
// installed servers and 5220-5299 to Fresh Isolated Environments, so 5300+ never clashes.
const DEV_FALLBACK_HTTP_PORTS = [5300, 5301, 5302, 5303, 5304, 5305, 5306, 5307, 5308, 5309];
const DB_PORT = parseInt(process.env.QMS_DEV_DB_PORT || process.env.LAHORE_DB_PORT || String(defaults.dbPort), 10);
const DB_NAME = process.env.QMS_DEV_DB_NAME || process.env.LAHORE_DB_NAME || defaults.database;
const DB_USER = process.env.QMS_DEV_DB_USER || process.env.LAHORE_DB_USER || defaults.user;
const DB_HOST = '127.0.0.1';
// Express must bind all interfaces so counters/displays on Wi-Fi/LAN can connect.
// PostgreSQL remains loopback-only (LOCAL_PG_HOST / listen_addresses = 127.0.0.1).
const HTTP_BIND_HOST = '0.0.0.0';

function resolveLanAdvertiseIp() {
  const info = getNetworkInterfacesInfo();
  const ip = info && info.primaryIp ? String(info.primaryIp) : '127.0.0.1';
  if (!ip || ip === '127.0.0.1' || ip.startsWith('169.254.')) {
    return null;
  }
  return ip;
}

function fail(message, code = 1) {
  console.error(`❌ ${message}`);
  process.exit(code);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

function waitForTcp(port, host = '127.0.0.1', timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tryOnce = () => {
      const socket = net.connect({ port, host }, () => {
        socket.end();
        resolve(true);
      });
      socket.on('error', () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) return resolve(false);
        setTimeout(tryOnce, 400);
      });
    };
    tryOnce();
  });
}

function waitForBackendHealth(port, timeoutMs = 45000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2500 }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            const dbConnected = data.database === 'Connected' ||
              data.database === 'connected' ||
              data.databaseStatus === 'CONNECTED' ||
              Boolean(data.db && data.db.connected) ||
              Boolean(data.localDatabase && data.localDatabase.connected);
            const isolatedOk = Number(data.port) === port &&
              Number(data.db && data.db.port ? data.db.port : (data.localDatabase && data.localDatabase.port)) === DB_PORT;
            if (dbConnected && isolatedOk) {
              return resolve({ success: true, data });
            }
            if (dbConnected) {
              return resolve({ success: true, data, warning: 'health ok but isolation metadata incomplete' });
            }
          } catch (_) {}
          if (Date.now() - start > timeoutMs) return resolve({ success: false, data: null });
          setTimeout(check, 700);
        });
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) return resolve({ success: false, data: null });
        setTimeout(check, 700);
      });
      req.on('timeout', () => {
        req.destroy();
      });
    };
    check();
  });
}

function findPgBinDir() {
  const candidates = [
    path.join(WORKSPACE, 'installer', 'postgresql', 'pgsql', 'bin'),
    path.join(WORKSPACE, 'dist-installer', 'win-unpacked', 'resources', 'pgsql', 'bin'),
  ];
  return candidates.find((d) => {
    try {
      return fs.existsSync(path.join(d, 'pg_ctl.exe')) && fs.existsSync(path.join(d, 'initdb.exe'));
    } catch (_) {
      return false;
    }
  }) || null;
}

function checkPostmasterRunning(dataDir) {
  try {
    const pidFile = path.join(dataDir, 'postmaster.pid');
    if (!fs.existsSync(pidFile)) return false;
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').split('\n')[0].trim(), 10);
    if (!(pid > 0)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      if (e.code === 'EPERM') return true;
      return false;
    }
  } catch (_) {
    return false;
  }
}

function loadOrCreateCredentials() {
  if (fs.existsSync(CREDENTIALS_PATH)) {
    assertNotBranch1Path(CREDENTIALS_PATH, 'credentials');
    const existing = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
    if (Number(existing.port) === BRANCH1_DB_PORT || String(existing.database) === BRANCH1_DB_NAME) {
      fail('Isolated credentials file points at Branch 1 database. Refusing to continue.');
    }
    if (Number(existing.port) !== DB_PORT || String(existing.database) !== DB_NAME) {
      fail(`Isolated credentials mismatch. Expected ${DB_NAME}@${DB_PORT}, found ${existing.database}@${existing.port}. Delete .lahore-dev to re-init (Branch 1 untouched).`);
    }
    return existing;
  }

  const password = crypto.randomBytes(24).toString('base64url');
  const creds = {
    host: DB_HOST,
    port: DB_PORT,
    database: DB_NAME,
    user: DB_USER,
    password,
    createdAt: new Date().toISOString(),
    purpose: 'ibcc-lahore-isolated-development',
  };
  fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 });
  console.log(`✅ Wrote isolated credentials to ${CREDENTIALS_PATH}`);
  return creds;
}

function readExistingEnvMap(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = line.match(/^([^=]+)=(.*)$/);
    if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

function writeIsolatedEnv(creds) {
  // Preserve non-Supabase runtime flags already set in this isolated runtime.
  // Never read Branch 1 ProgramData credentials or direct Supabase credentials.
  const prev = readExistingEnvMap(ENV_PATH);
  const schemaReady = prev.QMS_CLOUD_SCHEMA_READY || '';
  const cloudPaused = resolveEffectiveCloudSyncFlag(prev).effective;

  const lanIp = resolveLanAdvertiseIp();
  const lines = [
    `# IBCC Lahore isolated development — DO NOT point at Branch 1`,
    `QMS_LAHORE_DEV=1`,
    `QMS_RUNTIME_ROOT=${RUNTIME_ROOT.replace(/\\/g, '\\\\')}`,
    `PORT=${HTTP_PORT}`,
    `HOST=${HTTP_BIND_HOST}`,
    `LOCAL_PG_HOST=${creds.host}`,
    `LOCAL_PG_PORT=${creds.port}`,
    `LOCAL_PG_DATABASE=${creds.database}`,
    `LOCAL_PG_USER=${creds.user}`,
    `LOCAL_PG_PASSWORD=${creds.password}`,
    `UPLOADS_DIR=${UPLOADS_DIR.replace(/\\/g, '\\\\')}`,
    `QMS_DISABLE_CLOUD_SYNC=${cloudPaused}`,
    `QMS_CLOUD_SCHEMA_READY=${schemaReady}`,
    `QMS_SETUP_TOKEN_PATH=${path.join(RUNTIME_ROOT, 'setup-token.txt').replace(/\\/g, '\\\\')}`,
    `QMS_PRINT_JOBS_FILE=${path.join(RUNTIME_ROOT, 'print_jobs.json').replace(/\\/g, '\\\\')}`,
    `QMS_MEDIA_PROCESSING_ROOT=${MEDIA_JOBS_DIR.replace(/\\/g, '\\\\')}`,
    `QMS_MEDIA_LOCK_PORT=59997`,
  ];
  if (lanIp) {
    lines.push(`SERVER_IP=${lanIp}`);
  }
  fs.writeFileSync(ENV_PATH, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
}

/**
 * Build Head Office sync flag env from isolated runtime .env only.
 * Direct Supabase credentials are never loaded or forwarded.
 */
function buildLahoreCloudChildEnv() {
  const fromApp = readExistingEnvMap(ENV_PATH);
  return resolveCloudLaunchEnv(fromApp, { appEnv: fromApp });
}

function writeIsolatedConfig() {
  const pkg = JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'package.json'), 'utf8'));
  const lanIp = resolveLanAdvertiseIp();
  // Electron server-mode renderer still loads http://localhost:PORT (main.js).
  // Persist the discovered LAN IPv4 so client PCs / QR / admin screens advertise the correct URL.
  const advertiseHost = lanIp || '127.0.0.1';
  const advertiseUrl = `http://${advertiseHost}:${HTTP_PORT}`;
  const config = {
    setupCompleted: false,
    deviceRole: 'server',
    serverHost: advertiseHost,
    serverPort: HTTP_PORT,
    serverUrl: advertiseUrl,
    localUrl: `http://localhost:${HTTP_PORT}`,
    lanUrl: lanIp ? advertiseUrl : null,
    deviceId: 'lahore-dev-' + crypto.randomBytes(8).toString('hex'),
    hospitalName: 'IBCC Lahore Branch',
    lahoreDev: true,
    appVersion: pkg.version,
    updatedAt: new Date().toISOString(),
  };
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (prev.deviceId) config.deviceId = prev.deviceId;
      if (prev.setupCompleted) config.setupCompleted = Boolean(prev.setupCompleted);
      if (prev.deviceRole) config.deviceRole = prev.deviceRole;
      // Preserve an explicitly configured remote client target (never overwrite with this PC's LAN IP).
      if (prev.deviceRole === 'client' && prev.serverHost && prev.serverHost !== '127.0.0.1' && prev.serverHost !== 'localhost') {
        config.serverHost = prev.serverHost;
        config.serverPort = prev.serverPort || HTTP_PORT;
        config.serverUrl = prev.serverUrl || `http://${prev.serverHost}:${config.serverPort}`;
      }
    } catch (_) {}
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  // Mirror runtime json inside isolated root only
  const runtimeJson = {
    role: config.deviceRole || 'server',
    serverPort: HTTP_PORT,
    databasePort: DB_PORT,
    serverHost: config.serverHost,
    serverUrl: config.serverUrl,
    localUrl: config.localUrl,
    lanUrl: config.lanUrl,
    httpBindHost: HTTP_BIND_HOST,
    setupCompleted: config.setupCompleted,
    lahoreDev: true,
    version: pkg.version,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(RUNTIME_ROOT, 'qms-runtime.json'), JSON.stringify(runtimeJson, null, 2), 'utf8');
}

async function ensureIsolatedPostgres(creds, pgBin) {
  const initdb = path.join(pgBin, 'initdb.exe');
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');
  const psql = path.join(pgBin, 'psql.exe');
  const logFile = path.join(LOGS_DIR, 'postgres-lahore.log');

  if (isForbiddenBranch1Path(PGDATA_DIR)) {
    fail('Isolated pgdata path resolved under Branch 1 ProgramData. Aborting.');
  }

  if (!fs.existsSync(path.join(PGDATA_DIR, 'PG_VERSION'))) {
    console.log('🔄 Initializing isolated PostgreSQL cluster (port 5435)...');
    const pwFile = path.join(LAHORE_ROOT, '.pwtmp');
    fs.writeFileSync(pwFile, creds.password, { encoding: 'utf8', mode: 0o600 });
    try {
      execFileSync(initdb, [
        '-D', PGDATA_DIR,
        '-U', 'postgres',
        '-A', 'password',
        '--pwfile', pwFile,
        '-E', 'UTF8',
        '--locale=C',
      ], { stdio: 'inherit', windowsHide: true });
    } finally {
      try { fs.unlinkSync(pwFile); } catch (_) {}
    }

    // Force listen on isolated port only (loopback)
    const confPath = path.join(PGDATA_DIR, 'postgresql.conf');
    let conf = fs.readFileSync(confPath, 'utf8');
    conf += `\n# IBCC Lahore isolated development\nlisten_addresses = '127.0.0.1'\nport = ${DB_PORT}\n`;
    fs.writeFileSync(confPath, conf, 'utf8');

    const hbaPath = path.join(PGDATA_DIR, 'pg_hba.conf');
    fs.writeFileSync(hbaPath, [
      '# TYPE  DATABASE        USER            ADDRESS                 METHOD',
      'local   all             all                                     scram-sha-256',
      'host    all             all             127.0.0.1/32            scram-sha-256',
      'host    all             all             ::1/128                 scram-sha-256',
      '',
    ].join('\n'), 'utf8');
    console.log('✅ Isolated PostgreSQL cluster initialized.');
  }

  const alreadyListening = !(await isPortFree(DB_PORT));
  if (alreadyListening) {
    if (checkPostmasterRunning(PGDATA_DIR)) {
      console.log(`✅ Reusing isolated PostgreSQL already running on ${DB_PORT}.`);
    } else {
      fail(
        `Port ${DB_PORT} is occupied by a process that is not this workspace's .lahore-dev PostgreSQL. ` +
        'Leaving it untouched. Free the port or set LAHORE_DB_PORT to another free port.'
      );
    }
  } else {
    console.log(`🔄 Starting isolated PostgreSQL on port ${DB_PORT}...`);
    try {
      execFileSync(pgCtl, [
        'start',
        '-D', PGDATA_DIR,
        '-o', `-p ${DB_PORT}`,
        '-l', logFile,
        '-w',
        '-t', '20',
      ], { stdio: 'inherit', windowsHide: true });
    } catch (e) {
      if (!checkPostmasterRunning(PGDATA_DIR)) {
        fail(`Failed to start isolated PostgreSQL on ${DB_PORT}. See ${logFile}`);
      }
    }
  }

  const ready = await waitForTcp(DB_PORT, '127.0.0.1', 25000);
  if (!ready) fail(`Isolated PostgreSQL did not accept connections on ${DB_PORT}.`);

  // Create role + database using postgres superuser from this isolated cluster only
  const runPsql = (sql, database = 'postgres') => {
    execFileSync(psql, [
      '-h', '127.0.0.1',
      '-p', String(DB_PORT),
      '-U', 'postgres',
      '-d', database,
      '-v', 'ON_ERROR_STOP=1',
      '-c', sql,
    ], {
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, PGPASSWORD: creds.password },
    });
  };

  // After initdb, postgres password is creds.password. For existing clusters, same.
  // Create app role/db if missing.
  try {
    const checkRole = execFileSync(psql, [
      '-h', '127.0.0.1', '-p', String(DB_PORT), '-U', 'postgres', '-d', 'postgres',
      '-tAc', `SELECT 1 FROM pg_roles WHERE rolname='${DB_USER.replace(/'/g, "''")}'`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PGPASSWORD: creds.password },
    }).trim();
    if (checkRole !== '1') {
      console.log(`🔄 Creating isolated role ${DB_USER}...`);
      runPsql(`CREATE ROLE "${DB_USER}" LOGIN PASSWORD '${creds.password.replace(/'/g, "''")}'`);
    } else {
      runPsql(`ALTER ROLE "${DB_USER}" WITH LOGIN PASSWORD '${creds.password.replace(/'/g, "''")}'`);
    }

    const checkDb = execFileSync(psql, [
      '-h', '127.0.0.1', '-p', String(DB_PORT), '-U', 'postgres', '-d', 'postgres',
      '-tAc', `SELECT 1 FROM pg_database WHERE datname='${DB_NAME.replace(/'/g, "''")}'`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PGPASSWORD: creds.password },
    }).trim();
    if (checkDb !== '1') {
      console.log(`🔄 Creating isolated database ${DB_NAME}...`);
      runPsql(`CREATE DATABASE "${DB_NAME}" OWNER "${DB_USER}"`);
    }
    runPsql(`GRANT ALL PRIVILEGES ON DATABASE "${DB_NAME}" TO "${DB_USER}"`);

    // Provision M2.3-H2 security owner role
    runPsql(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='qms_security_owner') THEN
          CREATE ROLE qms_security_owner WITH NOLOGIN NOINHERIT;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public TO qms_security_owner;
      GRANT CREATE ON SCHEMA public TO qms_security_owner;
    `);
  } catch (e) {
    fail(`Failed to provision isolated role/database: ${e.message}`);
  }

  return { pgCtl, psql };
}

// Same rule as installer/postgresql/install-pg.ps1: only these vetted security-owner
// migrations run as the postgres superuser; qms_app stays unprivileged for all others.
const PRIVILEGED_SECURITY_MIGRATIONS = ['047_privileged_authorization_cryptographic_trust.sql'];

function applyPrivilegedMigration(file, creds, psql) {
  const full = path.join(MIGRATIONS_DIR, file);
  const content = fs.readFileSync(full, 'utf8');
  const checksum = require('crypto').createHash('md5').update(fs.readFileSync(full)).digest('hex');
  const tmp = path.join(require('os').tmpdir(), `qms-dev-${process.pid}-${file}`);
  fs.writeFileSync(tmp, `BEGIN;\n${content}\nINSERT INTO schema_migrations (filename, checksum) VALUES ('${file}', '${checksum}') ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum;\nCOMMIT;\n`, 'utf8');
  try {
    console.log(`🔐 Applying privileged security migration ${file} as postgres (qms_app stays unprivileged)...`);
    execFileSync(psql, ['-q', '-h', '127.0.0.1', '-p', String(creds.port), '-U', 'postgres', '-d', creds.database, '-v', 'ON_ERROR_STOP=1', '-f', tmp], {
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, PGPASSWORD: creds.password, PGOPTIONS: '-c client_min_messages=warning' },
    });
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { }
  }
}

async function runMigrations(creds, pgTools = {}) {
  console.log('🔄 Running migrations on isolated QMS-Dev database...');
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
    let result = await migrator.migrate();
    for (let attempt = 0; attempt < PRIVILEGED_SECURITY_MIGRATIONS.length && result.errors && result.errors.length; attempt++) {
      const privErr = result.errors.find((e) => e && e.code === 'MIGRATION_PRIVILEGE_ERROR' && PRIVILEGED_SECURITY_MIGRATIONS.includes(e.file));
      if (!privErr || !pgTools.psql) break;
      applyPrivilegedMigration(privErr.file, creds, pgTools.psql);
      result = await migrator.migrate();
    }
    if (result.errors && result.errors.length) {
      console.error(result.errors);
      fail('Migration errors on isolated database.');
    }
    console.log('✅ Isolated migrations complete.');

    // Provision supervisor override verification key
    try {
      const { provisionSupervisorKey } = require('./provision-supervisor-key');
      await provisionSupervisorKey({
        host: creds.host,
        port: creds.port,
        database: creds.database,
        user: 'postgres',
        password: creds.password
      });
    } catch (kErr) {
      console.warn('⚠️ Warning: Could not provision supervisor key:', kErr.message);
    }
  } finally {
    await pool.end();
  }
}

function getNewestMtime(dir) {
  let newest = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const sub = getNewestMtime(fullPath);
        if (sub > newest) newest = sub;
      } else {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs > newest) newest = stat.mtimeMs;
      }
    }
  } catch (_) {}
  return newest;
}

function ensureFrontendBuild() {
  const frontendDir = path.join(WORKSPACE, 'frontend');
  const srcDir = path.join(frontendDir, 'src');
  const buildIndexHtml = path.join(frontendDir, 'build', 'index.html');
  let needsBuild = !fs.existsSync(buildIndexHtml);
  if (!needsBuild) {
    const buildTime = fs.statSync(buildIndexHtml).mtimeMs;
    if (getNewestMtime(srcDir) > buildTime) needsBuild = true;
  }
  if (!needsBuild) {
    console.log('✅ Frontend build is up to date.');
    return;
  }
  console.log('🔄 Building frontend...');
  execSync('npm run build', { cwd: frontendDir, stdio: 'inherit', timeout: 180000 });
  console.log('✅ Frontend build completed.');
}

async function main() {
  console.log('');
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║   QMS Development (QMS-Dev) — Isolated Launcher          ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');

  // Hard isolation preflight
  if (DB_NAME === BRANCH1_DB_NAME) fail('QMS_DEV_DB_NAME must not be hospital_qms.');
  if (/peshawar/i.test(DB_NAME)) fail('QMS_DEV_DB_NAME must not reuse a Peshawar database name.');
  if (DB_PORT === 5434) fail('QMS_DEV_DB_PORT must not be 5434 (Peshawar).');
  if (HTTP_PORT === 5100) fail('QMS_DEV_HTTP_PORT must not be 5100 (Peshawar).');
  if (DB_PORT === BRANCH1_DB_PORT) fail('QMS_DEV_DB_PORT must not be 5433.');
  if (HTTP_PORT === BRANCH1_HTTP_PORT) fail('QMS_DEV_HTTP_PORT must not be 5000.');
  if (isForbiddenBranch1Path(LAHORE_ROOT) || isForbiddenBranch1Path(RUNTIME_ROOT)) {
    fail('Isolated runtime root collides with Branch 1 ProgramData.');
  }

  // Never start HospitalQMS-PostgreSQL / never touch Branch 1 service
  try {
    const sc = execSync('sc query HospitalQMS-PostgreSQL', {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    });
    if (sc.includes('RUNNING')) {
      console.log('ℹ️ Branch 1 HospitalQMS-PostgreSQL is running — leaving it completely untouched.');
    }
  } catch (_) {
    // Service absent or inaccessible — fine
  }

  ensureDir(LAHORE_ROOT);
  ensureDir(RUNTIME_ROOT);
  ensureDir(USER_DATA_DIR);
  ensureDir(LOGS_DIR);
  ensureDir(UPLOADS_DIR);
  ensureDir(BACKUPS_DIR);
  ensureDir(MEDIA_JOBS_DIR);
  ensureDir(path.join(UPLOADS_DIR, 'videos'));
  ensureDir(path.join(UPLOADS_DIR, 'temp'));
  ensureDir(path.join(UPLOADS_DIR, 'logo'));

  const portIsFree = async (p) => (await isPortFree(p, '0.0.0.0')) && (await isPortFree(p, '127.0.0.1'));
  if (!(await portIsFree(HTTP_PORT)) && !HTTP_PORT_EXPLICIT) {
    const busyPort = HTTP_PORT;
    for (const candidate of DEV_FALLBACK_HTTP_PORTS) {
      if (await portIsFree(candidate)) {
        HTTP_PORT = candidate;
        console.log(`ℹ️ Port ${busyPort} is in use by another program (for example the installed HitzQMS on this PC). ` +
          `QMS-Dev will use port ${HTTP_PORT} instead; the other program is left untouched.`);
        break;
      }
    }
  }
  const httpFreeLoopback = await portIsFree(HTTP_PORT);
  if (!httpFreeLoopback) {
    fail(
      `Backend port ${HTTP_PORT} is already in use. Refusing to kill its owner. ` +
      `Stop the other process or set LAHORE_HTTP_PORT to a free port. Branch 1 on ${BRANCH1_HTTP_PORT} is left untouched.`
    );
  }

  const pgBin = findPgBinDir();
  if (!pgBin) {
    fail(
      'Bundled PostgreSQL binaries not found under installer/postgresql/pgsql/bin. ' +
      'Cannot create an isolated instance on 5434 without the bundled runtime. Aborting before start.'
    );
  }
  console.log(`📦 Using PostgreSQL binaries: ${pgBin}`);

  const creds = loadOrCreateCredentials();
  writeIsolatedEnv(creds);
  writeIsolatedConfig();

  const pgTools = await ensureIsolatedPostgres(creds, pgBin);
  await runMigrations(creds, pgTools);

  if (process.argv.includes('--init-only')) {
    console.log('');
    console.log('✅ Isolated QMS-Dev database initialized. Skipping Electron launch (--init-only).');
    console.log(`   Database: ${DB_NAME}@${DB_HOST}:${DB_PORT}`);
    console.log(`   Runtime:  ${RUNTIME_ROOT}`);
    console.log('   Start later with: npm run dev:qms (or npm start)');
    process.exit(0);
  }

  ensureFrontendBuild();

  const pkg = JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'package.json'), 'utf8'));
  const cloudEnv = buildLahoreCloudChildEnv();
  console.log(`☁️ Head Office sync flag: ${cloudEnv.bannerLabel}`);

  const lanIp = resolveLanAdvertiseIp();
  const childEnv = {
    ...process.env,
    QMS_DEV: '1',
    QMS_DEV_LABEL: 'QMS-Dev',
    QMS_LAHORE_DEV: '1',
    QMS_LAHORE_PRODUCT: '1',
    QMS_BRANCH_KEY: 'ibcc-lahore-dev',
    QMS_RUNTIME_ROOT: RUNTIME_ROOT,
    QMS_DEV_USER_DATA: USER_DATA_DIR,
    QMS_LAHORE_USER_DATA: USER_DATA_DIR,
    PORT: String(HTTP_PORT),
    HOST: HTTP_BIND_HOST,
    LOCAL_PG_HOST: creds.host,
    LOCAL_PG_PORT: String(creds.port),
    LOCAL_PG_DATABASE: creds.database,
    LOCAL_PG_USER: creds.user,
    LOCAL_PG_PASSWORD: creds.password,
    UPLOADS_DIR: UPLOADS_DIR,
    // QMS_DISABLE_CLOUD_SYNC is NOT passed here: it is persisted in the runtime .env (ENV_PATH),
    // which Electron and the backend load. Passing it as a process variable made the backend treat
    // the dev "paused" default as the immutable Windows/OS kill-switch, so Connect to Head Office
    // could never enable synchronization.
    QMS_CLOUD_SCHEMA_READY: cloudEnv.QMS_CLOUD_SCHEMA_READY,
    QMS_SETUP_TOKEN_PATH: path.join(RUNTIME_ROOT, 'setup-token.txt'),
    QMS_PRINT_JOBS_FILE: path.join(RUNTIME_ROOT, 'print_jobs.json'),
    QMS_MEDIA_PROCESSING_ROOT: MEDIA_JOBS_DIR,
    QMS_MEDIA_LOCK_PORT: '59997',
    // Prevent dotenv from loading Branch 1 ProgramData .env
    DOTENV_CONFIG_PATH: ENV_PATH,
    NODE_ENV: 'development',
  };
  // Explicitly clear any inherited SUPABASE_* variables so branch operates strictly via local PostgreSQL + Head Office HTTPS publisher
  for (const envKey of Object.keys(childEnv)) {
    if (/^SUPABASE_/i.test(envKey)) {
      delete childEnv[envKey];
    }
  }
  // Pass QMS_DISABLE_CLOUD_SYNC to Electron only when it is a real OS override. A value that
  // came from the runtime .env (loaded into this process by helper modules) must not be
  // forwarded as an environment variable, or the backend treats it as the OS kill-switch.
  if (OS_DISABLE_CLOUD_SYNC !== undefined) {
    childEnv.QMS_DISABLE_CLOUD_SYNC = OS_DISABLE_CLOUD_SYNC;
  } else {
    delete childEnv.QMS_DISABLE_CLOUD_SYNC;
  }
  // Prefer workspace-local video tools when present (no Branch 1 ProgramData dependency).
  const runtimeFfmpeg = path.join(RUNTIME_ROOT, 'video-tools', 'ffmpeg.exe');
  const runtimeFfprobe = path.join(RUNTIME_ROOT, 'video-tools', 'ffprobe.exe');
  if (fs.existsSync(runtimeFfmpeg)) childEnv.QMS_FFMPEG_PATH = runtimeFfmpeg;
  if (fs.existsSync(runtimeFfprobe)) childEnv.QMS_FFPROBE_PATH = runtimeFfprobe;
  if (lanIp) {
    childEnv.SERVER_IP = lanIp;
  }

  console.log('');
  console.log('🚀 Launching Electron (QMS Development — QMS-Dev)...');
  const electronPath = require(path.join(WORKSPACE, 'node_modules', 'electron'));
  const childArgs = ['.', `--user-data-dir=${USER_DATA_DIR}`, '--qms-dev'];
  const child = spawn(electronPath, childArgs, {
    cwd: WORKSPACE,
    env: childEnv,
    stdio: 'inherit',
    windowsHide: false,
  });

  let childExited = false;
  let childExitCode = null;
  child.on('exit', (code) => {
    childExited = true;
    childExitCode = code;
    console.log(`\n🛑 QMS-Dev session closed (code ${code}).`);
    console.log('ℹ️ Isolated PostgreSQL on 5435 left running for reuse. Branch 1 untouched.');
    process.exit(code || 0);
  });

  console.log(`⏳ Verifying isolated backend health on port ${HTTP_PORT}...`);
  const health = await waitForBackendHealth(HTTP_PORT, 60000);
  if (childExited) {
    fail(`Electron exited before health check passed (code ${childExitCode}).`);
  }
  if (!health.success) {
    fail(`Isolated backend did not become healthy on http://127.0.0.1:${HTTP_PORT}/api/health within timeout.`);
  }

  const cloudBanner = String(cloudEnv.bannerLabel || 'UNKNOWN').slice(0, 43);
  const advertiseIp = lanIp || resolveLanAdvertiseIp();
  const qmsServerUrl = advertiseIp
    ? `http://${advertiseIp}:${HTTP_PORT}`
    : `(no LAN IPv4 detected — check adapters)`;
  const localUrl = `http://localhost:${HTTP_PORT}`;
  console.log('');
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║   QMS Development (QMS-Dev) RUNNING                      ║');
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log(`║  Version:    ${String(pkg.version).padEnd(43)}║`);
  console.log(`║  HTTP bind:  ${(HTTP_BIND_HOST + ':' + HTTP_PORT).padEnd(43)}║`);
  console.log(`║  Database:   ${(DB_NAME + '@' + DB_HOST + ':' + DB_PORT).padEnd(43)}║`);
  console.log(`║  Runtime:    ${(ACTIVE_DEV_DIR_LABEL + '/runtime/').padEnd(43)}║`);
  console.log(`║  Cloud sync: ${cloudBanner.padEnd(43)}║`);
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log('║  QMS SERVER (other PCs on Wi-Fi / LAN):                 ║');
  console.log(`║    ${String(qmsServerUrl).padEnd(51)}║`);
  console.log('║  LOCAL (this server Electron / browser):                ║');
  console.log(`║    ${String(localUrl).padEnd(51)}║`);
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log('║  Tip: reserve this server IP in the router DHCP.        ║');
  console.log('║  First-run: InitialSetup in the app (optional cloud). ║');
  console.log('║  Re-run:  npm start  (or npm run dev:qms)             ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
}

main().catch((err) => {
  console.error('❌ QMS-Dev launcher failed:', err);
  process.exit(1);
});
