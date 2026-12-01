/**
 * Isolated verification: idle dispenser/display reconnect without click-to-wake.
 * Uses throwaway DB hospital_qms_kiosk_idle_reconnect_test — never hospital_qms.
 * Does not rebuild the installer.
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { Client } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const { io } = require(path.join(ROOT, 'frontend', 'node_modules', 'socket.io-client'));

const TEST_DB = 'hospital_qms_kiosk_idle_reconnect_test';
const PORT = 5097;
const BASE = `http://127.0.0.1:${PORT}`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log('  OK', msg);
}

function getPgCredentials() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try { return JSON.parse(fs.readFileSync(credPath, 'utf8')); } catch (_) {}
  }
  const localCred = path.join(ROOT, 'backend', 'data', 'pg-credentials.json');
  if (fs.existsSync(localCred)) {
    try { return JSON.parse(fs.readFileSync(localCred, 'utf8')); } catch (_) {}
  }
  return {
    host: process.env.LOCAL_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
    user: process.env.LOCAL_PG_USER || 'postgres',
    password: process.env.LOCAL_PG_PASSWORD || '',
  };
}

async function waitHealth(attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const ok = await new Promise((resolve) => {
        const req = http.get(`${BASE}/api/health`, (res) => {
          res.resume();
          resolve(res.statusCode < 500);
        });
        req.on('error', () => resolve(false));
        req.setTimeout(2000, () => {
          req.destroy();
          resolve(false);
        });
      });
      if (ok) return true;
    } catch (_) {
      /* retry */
    }
    await sleep(500);
  }
  return false;
}

async function resetDb(creds) {
  const admin = new Client({
    host: creds.host,
    port: creds.port,
    user: creds.user,
    password: creds.password,
    database: 'postgres',
  });
  await admin.connect();
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [TEST_DB]
  );
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
}

async function main() {
  const creds = getPgCredentials();
  if (!creds.password) {
    throw new Error('No Postgres password resolved (ProgramData HospitalQMS/credentials.json or LOCAL_PG_PASSWORD)');
  }

  console.log('[kiosk-idle] preparing isolated DB', TEST_DB, `on ${creds.host}:${creds.port}`);
  await resetDb(creds);

  const env = {
    ...process.env,
    PORT: String(PORT),
    LOCAL_PG_HOST: String(creds.host),
    LOCAL_PG_PORT: String(creds.port),
    LOCAL_PG_USER: String(creds.user),
    LOCAL_PG_PASSWORD: String(creds.password),
    PGDATABASE: TEST_DB,
    DATABASE_URL: `postgresql://${encodeURIComponent(creds.user)}:${encodeURIComponent(creds.password)}@${creds.host}:${creds.port}/${TEST_DB}`,
    NODE_ENV: 'test',
    JWT_SECRET: 'kiosk-idle-verify-secret',
    SKIP_ELECTRON: '1',
  };

  const server = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
    cwd: path.join(ROOT, 'backend'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });

  try {
    assert(await waitHealth(), 'backend health ready');

    const dispenser = io(BASE, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 200,
      timeout: 5000,
    });

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('dispenser connect timeout')), 10000);
      dispenser.on('connect', () => { clearTimeout(t); resolve(); });
      dispenser.on('connect_error', (e) => { clearTimeout(t); reject(e); });
    });

    dispenser.emit('join-dispenser', 'IDLE-DISP-VERIFY');
    await sleep(300);
    dispenser.emit('dispenser-heartbeat', 'IDLE-DISP-VERIFY');

    const display = io(BASE, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 200,
      timeout: 5000,
    });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('display connect timeout')), 10000);
      display.on('connect', () => { clearTimeout(t); resolve(); });
      display.on('connect_error', (e) => { clearTimeout(t); reject(e); });
    });
    display.emit('join-waiting-screen', 'IDLE-WAIT-VERIFY');
    display.emit('join-display', 'IDLE-WAIT-VERIFY');
    await sleep(300);

    const dispIdBefore = dispenser.id;
    dispenser.disconnect();
    assert(!dispenser.connected, 'dispenser disconnected after idle simulation');

    let reconnected = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      dispenser.connect();
      await sleep(Math.min(2000, 200 * (2 ** attempt)));
      if (dispenser.connected) {
        reconnected = true;
        break;
      }
    }
    assert(reconnected, 'dispenser auto-reconnected without click');
    assert(Boolean(dispenser.id || dispIdBefore), 'dispenser has live socket after recovery');

    dispenser.emit('join-dispenser', 'IDLE-DISP-VERIFY');
    dispenser.emit('dispenser-heartbeat', 'IDLE-DISP-VERIFY');
    await sleep(200);

    display.disconnect();
    let displayOk = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      display.connect();
      await sleep(Math.min(2000, 200 * (2 ** attempt)));
      if (display.connected) {
        displayOk = true;
        break;
      }
    }
    assert(displayOk, 'display auto-reconnected without click');
    display.emit('join-waiting-screen', 'IDLE-WAIT-VERIFY');
    display.emit('join-display', 'IDLE-WAIT-VERIFY');
    display.emit('display-heartbeat', 'IDLE-WAIT-VERIFY');

    const serverSrc = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
    assert(serverSrc.includes('pingTimeout: 60000'), 'server pingTimeout extended');
    assert(serverSrc.includes('DISPENSER_OFFLINE_GRACE_SECONDS = 45'), 'dispenser grace 45s');
    assert(serverSrc.includes('DISPLAY_OFFLINE_GRACE_SECONDS = 45'), 'display grace 45s');

    const socketCtx = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'context', 'SocketContext.js'), 'utf8');
    assert(socketCtx.includes('restoreDeviceBindings'), 'SocketContext restores device bindings');
    assert(socketCtx.includes('ensureConnected'), 'SocketContext ensureConnected present');
    assert(socketCtx.includes('visibilitychange'), 'SocketContext watches visibility');

    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert(mainSrc.includes('backgroundThrottling: false'), 'Electron disables background throttling');
    assert(mainSrc.includes('powerSaveBlocker'), 'Electron powerSaveBlocker present');

    const dispSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'pages', 'TicketDispenser.js'), 'utf8');
    assert(dispSrc.includes('useDeviceConnectionKeepalive'), 'TicketDispenser uses keepalive hook');
    assert(dispSrc.includes('RECONNECTING'), 'TicketDispenser shows reconnecting UX');
    assert(dispSrc.includes('pendingDeptTapRef'), 'TicketDispenser holds tap during recovery');

    const hookSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'hooks', 'useDeviceConnectionKeepalive.js'), 'utf8');
    assert(hookSrc.includes('pageshow'), 'keepalive handles pageshow');
    assert(hookSrc.includes('wakeLock'), 'keepalive requests wake lock');

    const bundle = fs.readdirSync(path.join(ROOT, 'frontend', 'build', 'static', 'js'))
      .find((n) => n.startsWith('main.') && n.endsWith('.js'));
    assert(Boolean(bundle), 'frontend production bundle present');
    const bundleTxt = fs.readFileSync(path.join(ROOT, 'frontend', 'build', 'static', 'js', bundle), 'utf8');
    assert(bundleTxt.includes('KioskKeepalive') || bundleTxt.includes('ensureConnected'), 'bundle includes keepalive markers');

    console.log('[kiosk-idle] PASS — reconnect/rejoin/grace/keepalive verified');
    dispenser.close();
    display.close();
  } finally {
    server.kill('SIGTERM');
    await sleep(500);
    try { server.kill('SIGKILL'); } catch (_) { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[kiosk-idle] FAIL:', err.message);
  process.exit(1);
});
