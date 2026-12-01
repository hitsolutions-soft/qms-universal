'use strict';

/**
 * Temporary smoke helper: start isolated Peshawar Express with HOST=0.0.0.0,
 * verify localhost + LAN health + Socket.IO, then exit.
 * Never enables cloud sync. Never touches Branch 1.
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { getNetworkInterfacesInfo } = require('../backend/utils/networkInfo');

const ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT, '.peshawar-dev', 'runtime', '.env');
const HTTP_PORT = 5100;

function probePort(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    s.setTimeout(timeoutMs);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => { s.destroy(); resolve(false); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.connect(port, host);
  });
}

function readEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) throw new Error(`Missing ${filePath}`);
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = line.match(/^([^=]+)=(.*)$/);
    if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

function httpGet(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, error: null }));
    });
    req.on('error', (err) => resolve({ status: 0, body: '', error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, body: '', error: 'timeout' });
    });
  });
}

async function waitHealth(url, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await httpGet(url, 2500);
    if (r.status === 200) return r;
    await new Promise((r) => setTimeout(r, 700));
  }
  return null;
}

async function main() {
  const envFile = readEnv(ENV_PATH);
  if (String(envFile.LOCAL_PG_PORT) === '5433' || String(envFile.PORT) === '5000') {
    throw new Error('Refusing Branch 1 ports in smoke test');
  }

  const pgHost = envFile.LOCAL_PG_HOST || '127.0.0.1';
  const pgPort = parseInt(envFile.LOCAL_PG_PORT || '5434', 10);
  const pgDataPath = path.join(ROOT, '.peshawar-dev', 'pgdata');
  const pgCtlPath = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin', 'pg_ctl.exe');

  let startedPgBySmoke = false;
  const pgListening = await probePort(pgHost, pgPort);
  if (!pgListening) {
    if (fs.existsSync(pgDataPath) && fs.existsSync(pgCtlPath)) {
      console.log(`Starting isolated PostgreSQL on ${pgHost}:${pgPort} for smoke test...`);
      try {
        execFileSync(pgCtlPath, [
          'start',
          '-D', pgDataPath,
          '-o', `-p ${pgPort}`,
          '-w',
          '-t', '20',
        ], { stdio: 'ignore', windowsHide: true });
        startedPgBySmoke = true;
      } catch (err) {
        console.error('Failed to auto-start isolated PostgreSQL:', err.message);
      }
    } else {
      console.error(`❌ PostgreSQL is not running on ${pgHost}:${pgPort} and isolated database cluster was not found.`);
      console.error('Please run first: npm run dev:peshawar:init-db');
      process.exit(2);
    }
  }

  const childEnv = {
    ...process.env,
    QMS_PESHAWAR_DEV: '1',
    QMS_BRANCH_KEY: 'ibcc-peshawar-dev',
    QMS_LAHORE_PRODUCT: '0',
    QMS_RUNTIME_ROOT: path.join(ROOT, '.peshawar-dev', 'runtime'),
    PORT: String(HTTP_PORT),
    HOST: '0.0.0.0',
    LOCAL_PG_HOST: envFile.LOCAL_PG_HOST || '127.0.0.1',
    LOCAL_PG_PORT: envFile.LOCAL_PG_PORT || '5434',
    LOCAL_PG_DATABASE: envFile.LOCAL_PG_DATABASE,
    LOCAL_PG_USER: envFile.LOCAL_PG_USER,
    LOCAL_PG_PASSWORD: envFile.LOCAL_PG_PASSWORD,
    UPLOADS_DIR: envFile.UPLOADS_DIR,
    QMS_DISABLE_CLOUD_SYNC: '1',
    DOTENV_CONFIG_PATH: ENV_PATH,
    QMS_SETUP_TOKEN_PATH: envFile.QMS_SETUP_TOKEN_PATH,
    QMS_PRINT_JOBS_FILE: envFile.QMS_PRINT_JOBS_FILE,
    QMS_MEDIA_PROCESSING_ROOT: envFile.QMS_MEDIA_PROCESSING_ROOT,
    QMS_MEDIA_LOCK_PORT: '59996',
    SUPABASE_URL: '',
    SUPABASE_KEY: '',
    SUPABASE_ANON_KEY: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
    NODE_ENV: 'development',
  };

  const logDir = path.join(ROOT, '.peshawar-dev', 'runtime', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const outFd = fs.openSync(path.join(logDir, 'lan-smoke-out.log'), 'w');
  const errFd = fs.openSync(path.join(logDir, 'lan-smoke-err.log'), 'w');

  console.log('Starting temporary Peshawar Express on 0.0.0.0:5100 (cloud sync forced paused)...');
  const child = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
    cwd: path.join(ROOT, 'backend'),
    env: childEnv,
    stdio: ['ignore', outFd, errFd],
    windowsHide: true,
  });

  const shutdown = () => {
    try {
      if (child && child.pid) {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
        } else {
          child.kill('SIGTERM');
        }
      }
    } catch (_) {}
    if (startedPgBySmoke) {
      try {
        execFileSync(pgCtlPath, [
          'stop',
          '-D', pgDataPath,
          '-m', 'fast',
        ], { stdio: 'ignore', windowsHide: true });
        console.log('Stopped temporary smoke PostgreSQL instance.');
      } catch (_) {}
    }
  };

  process.on('exit', shutdown);
  process.on('SIGINT', () => { shutdown(); process.exit(130); });

  try {
    const local = await waitHealth(`http://127.0.0.1:${HTTP_PORT}/api/health`, 60000);
    if (!local) throw new Error('Local health did not become ready');
    console.log('PASS local health', local.status);

    const lanIp = getNetworkInterfacesInfo().primaryIp;
    if (!lanIp || lanIp === '127.0.0.1') {
      console.log('WARN no LAN IPv4 detected; skipped LAN probes');
    } else {
      const lan = await httpGet(`http://${lanIp}:${HTTP_PORT}/api/health`);
      if (lan.status !== 200) throw new Error(`LAN health failed for ${lanIp}: ${lan.error || lan.status}`);
      console.log(`PASS LAN health via http://${lanIp}:${HTTP_PORT}/api/health`, lan.status);

      const sock = await httpGet(`http://${lanIp}:${HTTP_PORT}/socket.io/?EIO=4&transport=polling`);
      if (!(sock.status >= 200 && sock.status < 500 && sock.body)) {
        throw new Error(`Socket.IO LAN probe failed: ${sock.error || sock.status}`);
      }
      console.log(`PASS Socket.IO LAN probe via ${lanIp}`, sock.status);
    }

    console.log('SMOKE OK');
    process.exitCode = 0;
  } catch (err) {
    console.error('SMOKE FAIL:', err.message);
    process.exitCode = 1;
  } finally {
    shutdown();
    try { fs.closeSync(outFd); } catch (_) {}
    try { fs.closeSync(errFd); } catch (_) {}
    await new Promise((r) => setTimeout(r, 800));
  }
}

main();
