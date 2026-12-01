#!/usr/bin/env node
/**
 * launch-peshawar-dev.js
 *
 * Isolated IBCC Peshawar Branch 2 development launcher.
 *
 * Safety guarantees:
 *  - Never stops, kills, uninstalls, migrates, or resets Branch 1 QMS / hospital_qms / port 5433.
 *  - Never reads Branch 1 credentials, Supabase config, device identity, or ProgramData\HospitalQMS.
 *  - Uses dedicated HTTP port 5100, PostgreSQL port 5434, and workspace .peshawar-dev runtime.
 *  - Cloud sync disabled by default.
 *  - Fail closed if isolation settings are incomplete.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { execFileSync, spawn, execSync } = require('child_process');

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
const LOGS_DIR = path.join(RUNTIME_ROOT, 'logs');
const UPLOADS_DIR = path.join(RUNTIME_ROOT, 'uploads');
const BACKUPS_DIR = path.join(RUNTIME_ROOT, 'backups');
const MEDIA_JOBS_DIR = path.join(RUNTIME_ROOT, 'media-processing');
const CREDENTIALS_PATH = path.join(RUNTIME_ROOT, 'credentials.json');
const CONFIG_PATH = path.join(USER_DATA_DIR, 'qms-config.json');
const ENV_PATH = path.join(RUNTIME_ROOT, '.env');
const SUPABASE_ENV_PATH = path.join(RUNTIME_ROOT, 'supabase.env');
const MIGRATIONS_DIR = path.join(BACKEND_DIR, 'db', 'migrations');

const { getNetworkInterfacesInfo } = require('../backend/utils/networkInfo');

function maskUrl(url) {
  if (!url) return '(empty)';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
  } catch (_) {
    return '(invalid-url)';
  }
}

function isPlaceholder(value) {
  const v = String(value || '').trim();
  if (!v) return true;
  return /YOUR_|YOUR-|changeme|example\.com|project_ref|PROJECT_REF|REPLACE/i.test(v);
}

function resolveEffectiveCloudSyncFlag(appEnv = {}, dedicatedEnv = {}) {
  const sources = [];
  if (Object.prototype.hasOwnProperty.call(dedicatedEnv, 'QMS_DISABLE_CLOUD_SYNC')) {
    sources.push({
      source: 'supabase.env',
      value: String(dedicatedEnv.QMS_DISABLE_CLOUD_SYNC).trim(),
    });
  }
  if (Object.prototype.hasOwnProperty.call(appEnv, 'QMS_DISABLE_CLOUD_SYNC')) {
    sources.push({
      source: '.env',
      value: String(appEnv.QMS_DISABLE_CLOUD_SYNC).trim(),
    });
  }
  if (!sources.length) {
    return {
      effective: '1',
      paused: true,
      enabled: false,
      reason: 'default_paused_unset',
      sources,
    };
  }
  const enabled = sources.every((s) => s.value === '0');
  return {
    effective: enabled ? '0' : '1',
    paused: !enabled,
    enabled,
    reason: enabled ? 'all_explicit_flags_zero' : 'fail_closed_pause',
    sources,
  };
}

function resolveCloudLaunchEnv(envMap = {}, options = {}) {
  const appEnv = options.appEnv || {};
  const dedicatedEnv = options.dedicatedEnv || {};
  const url = String(envMap.SUPABASE_URL || dedicatedEnv.SUPABASE_URL || appEnv.SUPABASE_URL || '').trim();
  const anon = String(envMap.SUPABASE_ANON_KEY || dedicatedEnv.SUPABASE_ANON_KEY || appEnv.SUPABASE_ANON_KEY || '').trim();
  const service = String(
    envMap.SUPABASE_SERVICE_ROLE_KEY || dedicatedEnv.SUPABASE_SERVICE_ROLE_KEY || appEnv.SUPABASE_SERVICE_ROLE_KEY || ''
  ).trim();
  const legacyKey = String(envMap.SUPABASE_KEY || dedicatedEnv.SUPABASE_KEY || appEnv.SUPABASE_KEY || '').trim();

  const flagInfo =
    Object.keys(appEnv).length || Object.keys(dedicatedEnv).length
      ? resolveEffectiveCloudSyncFlag(appEnv, dedicatedEnv)
      : null;

  const requestedDisable = flagInfo
    ? flagInfo.effective
    : Object.prototype.hasOwnProperty.call(envMap, 'QMS_DISABLE_CLOUD_SYNC')
      ? String(envMap.QMS_DISABLE_CLOUD_SYNC).trim()
      : '1';

  const provisioned =
    Boolean(url) &&
    !isPlaceholder(url) &&
    url !== 'local' &&
    url !== 'mock' &&
    Boolean(service) &&
    !isPlaceholder(service);

  const warnings = [];
  let effectiveDisable = requestedDisable === '0' ? '0' : '1';

  if (effectiveDisable === '0' && !provisioned) {
    effectiveDisable = '1';
    warnings.push(
      'QMS_DISABLE_CLOUD_SYNC=0 requested but Supabase credentials are missing/invalid — keeping sync paused'
    );
  }

  const paused = effectiveDisable === '1';
  let bannerLabel;
  if (!provisioned) {
    bannerLabel = 'NOT PROVISIONED (local QMS only)';
  } else if (paused) {
    bannerLabel = warnings.length ? 'PAUSED (credentials incomplete)' : 'PAUSED (explicit flag / fail-closed)';
  } else {
    bannerLabel = 'ENABLED';
  }

  return {
    QMS_DISABLE_CLOUD_SYNC: effectiveDisable,
    SUPABASE_URL: provisioned ? url : '',
    SUPABASE_KEY: provisioned ? (service || legacyKey || '') : '',
    SUPABASE_ANON_KEY: provisioned ? anon : '',
    SUPABASE_SERVICE_ROLE_KEY: provisioned ? service : '',
    provisioned,
    paused,
    requestedEnabled: requestedDisable === '0',
    bannerLabel,
    warnings,
    projectUrlMasked: provisioned ? maskUrl(url) : '(none)',
    flagInfo,
  };
}

const HTTP_PORT = parseInt(process.env.PESHAWAR_HTTP_PORT || String(defaults.httpPort), 10);
const DB_PORT = parseInt(process.env.PESHAWAR_DB_PORT || String(defaults.dbPort), 10);
const DB_NAME = process.env.PESHAWAR_DB_NAME || defaults.database;
const DB_USER = process.env.PESHAWAR_DB_USER || defaults.user;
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
      fail(`Isolated credentials mismatch. Expected ${DB_NAME}@${DB_PORT}, found ${existing.database}@${existing.port}. Delete .peshawar-dev to re-init (Branch 1 untouched).`);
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
    purpose: 'ibcc-peshawar-isolated-development',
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
  // Preserve cloud keys already provisioned into this isolated runtime.
  // Dedicated supabase.env wins for cloud keys; never wipe on every launcher start.
  // Never read Branch 1 ProgramData credentials.
  const prev = readExistingEnvMap(ENV_PATH);
  const dedicated = readExistingEnvMap(SUPABASE_ENV_PATH);
  const supabaseUrl = dedicated.SUPABASE_URL || prev.SUPABASE_URL || '';
  const supabaseKey = dedicated.SUPABASE_KEY || prev.SUPABASE_KEY || '';
  const supabaseAnon = dedicated.SUPABASE_ANON_KEY || prev.SUPABASE_ANON_KEY || '';
  const supabaseService = dedicated.SUPABASE_SERVICE_ROLE_KEY || prev.SUPABASE_SERVICE_ROLE_KEY || '';
  // Fail-closed: enable only when BOTH isolated files explicitly set 0.
  const cloudPaused = resolveEffectiveCloudSyncFlag(prev, dedicated).effective;

  const lanIp = resolveLanAdvertiseIp();
  const lines = [
    `# IBCC Peshawar isolated development — DO NOT point at Branch 1`,
    `QMS_PESHAWAR_DEV=1`,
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
    `SUPABASE_URL=${supabaseUrl}`,
    `SUPABASE_KEY=${supabaseKey}`,
    `SUPABASE_ANON_KEY=${supabaseAnon}`,
    `SUPABASE_SERVICE_ROLE_KEY=${supabaseService}`,
    `QMS_SETUP_TOKEN_PATH=${path.join(RUNTIME_ROOT, 'setup-token.txt').replace(/\\/g, '\\\\')}`,
    `QMS_PRINT_JOBS_FILE=${path.join(RUNTIME_ROOT, 'print_jobs.json').replace(/\\/g, '\\\\')}`,
    `QMS_MEDIA_PROCESSING_ROOT=${MEDIA_JOBS_DIR.replace(/\\/g, '\\\\')}`,
    `QMS_MEDIA_LOCK_PORT=59996`,
  ];
  if (lanIp) {
    lines.push(`SERVER_IP=${lanIp}`);
  }
  fs.writeFileSync(ENV_PATH, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
}

/**
 * Build cloud-related child env from isolated runtime files only.
 * Keeps sync paused by default; enables only when runtime explicitly sets 0
 * and valid Peshawar Supabase credentials are present.
 */
function buildPeshawarCloudChildEnv() {
  const fromApp = readExistingEnvMap(ENV_PATH);
  const fromDedicated = readExistingEnvMap(SUPABASE_ENV_PATH);
  // Credentials: dedicated supabase.env wins. Sync flag: fail-closed across both files.
  const merged = {
    ...fromApp,
    ...fromDedicated,
  };
  return resolveCloudLaunchEnv(merged, { appEnv: fromApp, dedicatedEnv: fromDedicated });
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
    deviceId: 'peshawar-dev-' + crypto.randomBytes(8).toString('hex'),
    hospitalName: 'IBCC Peshawar Branch',
    peshawarDev: true,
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
    peshawarDev: true,
    version: pkg.version,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(RUNTIME_ROOT, 'qms-runtime.json'), JSON.stringify(runtimeJson, null, 2), 'utf8');
}

async function ensureIsolatedPostgres(creds, pgBin) {
  const initdb = path.join(pgBin, 'initdb.exe');
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');
  const psql = path.join(pgBin, 'psql.exe');
  const logFile = path.join(LOGS_DIR, 'postgres-peshawar.log');

  if (isForbiddenBranch1Path(PGDATA_DIR)) {
    fail('Isolated pgdata path resolved under Branch 1 ProgramData. Aborting.');
  }

  if (!fs.existsSync(path.join(PGDATA_DIR, 'PG_VERSION'))) {
    console.log('🔄 Initializing isolated PostgreSQL cluster (port 5434)...');
    const pwFile = path.join(PESHAWAR_ROOT, '.pwtmp');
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
    conf += `\n# IBCC Peshawar isolated development\nlisten_addresses = '127.0.0.1'\nport = ${DB_PORT}\n`;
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
        `Port ${DB_PORT} is occupied by a process that is not this workspace's .peshawar-dev PostgreSQL. ` +
        'Leaving it untouched. Free the port or set PESHAWAR_DB_PORT to another free port.'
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

    // Provision M2.3-H2 security owner role and compatibility role
    runPsql(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='qms_security_owner') THEN
          CREATE ROLE qms_security_owner WITH NOLOGIN NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='qms_lahore_dev') THEN
          CREATE ROLE qms_lahore_dev WITH NOLOGIN NOINHERIT;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public TO qms_security_owner;
      GRANT CREATE ON SCHEMA public TO qms_security_owner;
      GRANT qms_security_owner TO "${DB_USER}";
    `, DB_NAME);
  } catch (e) {
    fail(`Failed to provision isolated role/database: ${e.message}`);
  }

  return { pgCtl, psql };
}

async function runMigrations(creds, psql) {
  console.log('🔄 Running migrations on isolated Peshawar database...');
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
      fail('Migration errors on isolated database.');
    }
    console.log('✅ Isolated migrations complete.');

    if (psql) {
      execFileSync(psql, [
        '-h', '127.0.0.1',
        '-p', String(DB_PORT),
        '-U', 'postgres',
        '-d', DB_NAME,
        '-v', 'ON_ERROR_STOP=1',
        '-c', `
          REVOKE qms_security_owner FROM "${DB_USER}";
          REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM "${DB_USER}";
          REVOKE ALL ON TABLE public.qms_supervisor_override_nonces FROM "${DB_USER}";
          REVOKE ALL ON TABLE public.qms_supervisor_override_active_overrides FROM "${DB_USER}";
          DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'fn_supervisor_override_sequence_reset') THEN
              GRANT EXECUTE ON FUNCTION public.fn_supervisor_override_sequence_reset(
                UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR
              ) TO "${DB_USER}";
            END IF;
          END $$;
        `,
      ], {
        stdio: 'inherit',
        windowsHide: true,
        env: { ...process.env, PGPASSWORD: creds.password },
      });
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
  console.log('║   IBCC Peshawar — Isolated Development Launcher         ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');

  // Hard isolation preflight
  if (DB_NAME === BRANCH1_DB_NAME) fail('PESHAWAR_DB_NAME must not be hospital_qms.');
  if (DB_PORT === BRANCH1_DB_PORT) fail('PESHAWAR_DB_PORT must not be 5433.');
  if (HTTP_PORT === BRANCH1_HTTP_PORT) fail('PESHAWAR_HTTP_PORT must not be 5000.');
  if (isForbiddenBranch1Path(PESHAWAR_ROOT) || isForbiddenBranch1Path(RUNTIME_ROOT)) {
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

  ensureDir(PESHAWAR_ROOT);
  ensureDir(RUNTIME_ROOT);
  ensureDir(USER_DATA_DIR);
  ensureDir(LOGS_DIR);
  ensureDir(UPLOADS_DIR);
  ensureDir(BACKUPS_DIR);
  ensureDir(MEDIA_JOBS_DIR);
  ensureDir(path.join(UPLOADS_DIR, 'videos'));
  ensureDir(path.join(UPLOADS_DIR, 'temp'));
  ensureDir(path.join(UPLOADS_DIR, 'logo'));

  const httpFree = await isPortFree(HTTP_PORT, '0.0.0.0');
  const httpFreeLoopback = httpFree || await isPortFree(HTTP_PORT, '127.0.0.1');
  if (!httpFreeLoopback) {
    fail(
      `Backend port ${HTTP_PORT} is already in use. Refusing to kill its owner. ` +
      `Stop the other process or set PESHAWAR_HTTP_PORT to a free port. Branch 1 on ${BRANCH1_HTTP_PORT} is left untouched.`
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

  const { psql } = await ensureIsolatedPostgres(creds, pgBin);
  await runMigrations(creds, psql);

  if (process.argv.includes('--init-only')) {
    console.log('');
    console.log('✅ Isolated Peshawar database initialized. Skipping Electron launch (--init-only).');
    console.log(`   Database: ${DB_NAME}@${DB_HOST}:${DB_PORT}`);
    console.log(`   Runtime:  ${RUNTIME_ROOT}`);
    console.log('   Start later with: npm run dev:peshawar');
    process.exit(0);
  }

  ensureFrontendBuild();

  const pkg = JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'package.json'), 'utf8'));
  const cloudEnv = buildPeshawarCloudChildEnv();
  for (const warning of cloudEnv.warnings) {
    console.warn(`⚠️ ${warning}`);
  }
  if (cloudEnv.provisioned) {
    console.log(`☁️ Cloud project: ${cloudEnv.projectUrlMasked}`);
    console.log(`☁️ Cloud sync effective state: ${cloudEnv.bannerLabel}`);
  } else {
    console.log('☁️ Cloud sync: not provisioned in .peshawar-dev/runtime (local QMS remains authoritative).');
  }

  const lanIp = resolveLanAdvertiseIp();
  const childEnv = {
    ...process.env,
    QMS_PESHAWAR_DEV: '1',
    QMS_RUNTIME_ROOT: RUNTIME_ROOT,
    QMS_PESHAWAR_USER_DATA: USER_DATA_DIR,
    PORT: String(HTTP_PORT),
    HOST: HTTP_BIND_HOST,
    LOCAL_PG_HOST: creds.host,
    LOCAL_PG_PORT: String(creds.port),
    LOCAL_PG_DATABASE: creds.database,
    LOCAL_PG_USER: creds.user,
    LOCAL_PG_PASSWORD: creds.password,
    UPLOADS_DIR: UPLOADS_DIR,
    // Preserve runtime cloud flag/credentials; never hard-wipe provisioned keys.
    // Empty SUPABASE_* values intentionally clear any inherited Branch 1 secrets.
    QMS_DISABLE_CLOUD_SYNC: cloudEnv.QMS_DISABLE_CLOUD_SYNC,
    SUPABASE_URL: cloudEnv.SUPABASE_URL,
    SUPABASE_KEY: cloudEnv.SUPABASE_KEY,
    SUPABASE_ANON_KEY: cloudEnv.SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: cloudEnv.SUPABASE_SERVICE_ROLE_KEY,
    QMS_SETUP_TOKEN_PATH: path.join(RUNTIME_ROOT, 'setup-token.txt'),
    QMS_PRINT_JOBS_FILE: path.join(RUNTIME_ROOT, 'print_jobs.json'),
    QMS_MEDIA_PROCESSING_ROOT: MEDIA_JOBS_DIR,
    QMS_MEDIA_LOCK_PORT: '59996',
    // Prevent dotenv from loading Branch 1 ProgramData .env
    DOTENV_CONFIG_PATH: ENV_PATH,
    NODE_ENV: 'development',
  };
  // Prefer workspace-local video tools when present (no Branch 1 ProgramData dependency).
  const runtimeFfmpeg = path.join(RUNTIME_ROOT, 'video-tools', 'ffmpeg.exe');
  const runtimeFfprobe = path.join(RUNTIME_ROOT, 'video-tools', 'ffprobe.exe');
  if (fs.existsSync(runtimeFfmpeg)) childEnv.QMS_FFMPEG_PATH = runtimeFfmpeg;
  if (fs.existsSync(runtimeFfprobe)) childEnv.QMS_FFPROBE_PATH = runtimeFfprobe;
  if (lanIp) {
    childEnv.SERVER_IP = lanIp;
  }

  console.log('');
  console.log('🚀 Launching Electron (IBCC Peshawar — Development)...');
  const electronPath = require(path.join(WORKSPACE, 'node_modules', 'electron'));
  const childArgs = ['.', `--user-data-dir=${USER_DATA_DIR}`, '--peshawar-dev'];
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
    console.log(`\n🛑 Peshawar development session closed (code ${code}).`);
    console.log('ℹ️ Isolated PostgreSQL on 5434 left running for reuse. Branch 1 untouched.');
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
  console.log('║   IBCC Peshawar — Development RUNNING                   ║');
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log(`║  Version:    ${String(pkg.version).padEnd(43)}║`);
  console.log(`║  HTTP bind:  ${(HTTP_BIND_HOST + ':' + HTTP_PORT).padEnd(43)}║`);
  console.log(`║  Database:   ${(DB_NAME + '@' + DB_HOST + ':' + DB_PORT).padEnd(43)}║`);
  console.log(`║  Runtime:    .peshawar-dev/runtime/                     ║`);
  console.log(`║  Cloud sync: ${cloudBanner.padEnd(43)}║`);
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log('║  QMS SERVER (other PCs on Wi-Fi / LAN):                 ║');
  console.log(`║    ${String(qmsServerUrl).padEnd(51)}║`);
  console.log('║  LOCAL (this server Electron / browser):                ║');
  console.log(`║    ${String(localUrl).padEnd(51)}║`);
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log('║  Tip: reserve this server IP in the router DHCP.        ║');
  console.log('║  Firewall: scripts\\setup-peshawar-lan-firewall.bat      ║');
  console.log('║  Re-run:  npm run dev:peshawar                          ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
}

function loadSupabaseEnv() {
  const fromDedicated = readExistingEnvMap(SUPABASE_ENV_PATH);
  const fromApp = readExistingEnvMap(ENV_PATH);
  const flag = resolveEffectiveCloudSyncFlag(fromApp, fromDedicated);
  return {
    ...fromApp,
    ...fromDedicated,
    QMS_PESHAWAR_DEV: '1',
    QMS_RUNTIME_ROOT: RUNTIME_ROOT,
    QMS_DISABLE_CLOUD_SYNC: flag.effective,
  };
}

function statusSummary(envSource) {
  const app = readExistingEnvMap(ENV_PATH);
  const dedicated = readExistingEnvMap(SUPABASE_ENV_PATH);
  const env = envSource || { ...app, ...dedicated };
  const flag = resolveEffectiveCloudSyncFlag(app, dedicated);
  const launch = resolveCloudLaunchEnv(env, { appEnv: app, dedicatedEnv: dedicated });
  return {
    runtime: RUNTIME_ROOT,
    credentialsProvisioned: launch.provisioned,
    syncPaused: launch.paused,
    syncEnabled: !launch.paused,
    syncStateLabel: launch.bannerLabel,
    flagEnv: app.QMS_DISABLE_CLOUD_SYNC,
    flagSupabaseEnv: dedicated.QMS_DISABLE_CLOUD_SYNC,
    flagEffective: flag.effective,
  };
}

function setPeshawarCloudSyncPaused(paused = true) {
  const val = paused ? '1' : '0';
  function writeKey(filePath, key, value) {
    let text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    if (re.test(text)) text = text.replace(re, line);
    else text = `${text.replace(/\s*$/, '')}\n${line}\n`;
    fs.writeFileSync(filePath, text, 'utf8');
  }
  writeKey(ENV_PATH, 'QMS_DISABLE_CLOUD_SYNC', val);
  writeKey(SUPABASE_ENV_PATH, 'QMS_DISABLE_CLOUD_SYNC', val);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Peshawar development launcher failed:', err);
    process.exit(1);
  });
}

module.exports = {
  resolveEffectiveCloudSyncFlag,
  resolveCloudLaunchEnv,
  maskUrl,
  isPlaceholder,
  readEnv: readExistingEnvMap,
  readExistingEnvMap,
  parseEnvFile: readExistingEnvMap,
  loadSupabaseEnv,
  statusSummary,
  setPeshawarCloudSyncPaused,
  RUNTIME_ROOT,
  ENV_PATH,
  SUPABASE_ENV_PATH,
  APP_ENV: ENV_PATH,
  SUPABASE_ENV: SUPABASE_ENV_PATH,
};
