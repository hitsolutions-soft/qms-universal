'use strict';

/**
 * IBCC Peshawar Branch 2 — LAN connectivity regression tests.
 *
 * Covers:
 *  - HOST bind contract (0.0.0.0 for Express, loopback for PostgreSQL)
 *  - LAN IPv4 discovery filters (no loopback / APIPA / VPN preference)
 *  - Branch isolation ports (5100 / 5434 vs Branch 1 5000 / 5433)
 *  - Launcher source contract (does not force HOST=127.0.0.1)
 *  - Optional live bind smoke test on an ephemeral port
 *
 * Does NOT enable cloud sync. Does NOT touch Branch 1 ProgramData.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const {
  PESHAWAR_DEFAULT_HTTP_PORT,
  PESHAWAR_DEFAULT_DB_PORT,
  BRANCH1_HTTP_PORT,
  BRANCH1_DB_PORT,
} = require(path.join(root, 'backend', 'config', 'qmsRuntimePaths'));
const { getNetworkInterfacesInfo, getServerIP } = require(path.join(root, 'backend', 'utils', 'networkInfo'));

let passed = 0;
let failed = 0;

function run(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => {
      console.log(`  ✅ PASS: ${name}`);
      passed += 1;
    })
    .catch((err) => {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     ${err && err.stack ? err.stack : err}`);
      failed += 1;
    });
}

function readText(relPath) {
  return fs.readFileSync(path.join(root, relPath), 'utf8');
}

function listenOnce(host, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, host, port }));
    });
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

function httpGet(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 2500 }, (res) => {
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

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function main() {
  console.log('🧪 Peshawar LAN connectivity regression tests\n');

  await run('Branch isolation defaults remain 5100 / 5434 (not Branch 1)', () => {
    assert.strictEqual(PESHAWAR_DEFAULT_HTTP_PORT, 5100);
    assert.strictEqual(PESHAWAR_DEFAULT_DB_PORT, 5434);
    assert.strictEqual(BRANCH1_HTTP_PORT, 5000);
    assert.strictEqual(BRANCH1_DB_PORT, 5433);
    assert.notStrictEqual(PESHAWAR_DEFAULT_HTTP_PORT, BRANCH1_HTTP_PORT);
    assert.notStrictEqual(PESHAWAR_DEFAULT_DB_PORT, BRANCH1_DB_PORT);
  });

  await run('Launcher no longer hardcodes HOST=127.0.0.1 for Express', () => {
    const src = readText('scripts/launch-peshawar-dev.js');
    assert.ok(src.includes("const HTTP_BIND_HOST = '0.0.0.0'"), 'HTTP_BIND_HOST constant missing');
    assert.ok(src.includes('HOST=${HTTP_BIND_HOST}') || src.includes('HOST: HTTP_BIND_HOST'), 'HOST assignment missing');
    // The Express bind must not be forced to loopback anymore.
    assert.ok(!/HOST:\s*'127\.0\.0\.1'/.test(src), 'childEnv still forces HOST 127.0.0.1');
    assert.ok(!/`HOST=127\.0\.0\.1`/.test(src), '.env writer still forces HOST=127.0.0.1');
    // PostgreSQL must remain loopback.
    assert.ok(src.includes("const DB_HOST = '127.0.0.1'"), 'DB_HOST must stay loopback');
    assert.ok(src.includes("listen_addresses = '127.0.0.1'"), 'pg listen_addresses must stay loopback');
  });

  await run('main.js server spawn forces HOST=0.0.0.0 when loopback/missing', () => {
    const src = readText('main.js');
    assert.ok(src.includes("childEnv.HOST = '0.0.0.0'"), 'main.js must set HOST 0.0.0.0 for LAN');
    assert.ok(src.includes('isPeshawarDevMode'), 'Peshawar path retained');
  });

  await run('server.js defaults HOST to 0.0.0.0 and listens with HOST', () => {
    const src = readText('backend/server.js');
    assert.ok(src.includes("process.env.HOST || '0.0.0.0'"), 'server default HOST missing');
    assert.ok(/server\.listen\(\s*targetPort\s*,\s*HOST/.test(src), 'server.listen must use HOST');
  });

  await run('Firewall + diagnose scripts exist for Peshawar port 5100', () => {
    const fw = readText('scripts/setup-peshawar-lan-firewall.ps1');
    const diag = readText('scripts/diagnose-peshawar-lan.ps1');
    assert.ok(fs.existsSync(path.join(root, 'scripts', 'setup-peshawar-lan-firewall.bat')));
    assert.ok(fs.existsSync(path.join(root, 'scripts', 'diagnose-peshawar-lan.bat')));
    assert.ok(fw.includes('5100'), 'firewall script must target 5100');
    assert.ok(fw.includes('LocalSubnet'), 'firewall must scope LocalSubnet');
    assert.ok(fw.includes('5434'), 'firewall script must mention DB port isolation');
    assert.ok(!/LocalPort\s+5000/.test(fw) && !fw.includes('localport=5000'), 'must not manage Branch 1 port 5000');
    assert.ok(diag.includes('5100') && diag.includes('5434'), 'diagnose must check Peshawar ports');
    assert.ok(diag.includes('socket.io'), 'diagnose must probe Socket.IO');
    assert.ok(/password|SUPABASE|connection string/i.test(diag) === false || diag.includes('intentionally omitted'),
      'diagnose must avoid printing secrets');
  });

  await run('networkInfo excludes loopback and APIPA; prefers physical LAN', () => {
    const info = getNetworkInterfacesInfo();
    assert.ok(info && info.success !== false);
    assert.ok(Array.isArray(info.interfaces));
    for (const iface of info.interfaces) {
      assert.notStrictEqual(iface.address, '127.0.0.1');
      assert.ok(!String(iface.address).startsWith('169.254.'), `APIPA leaked: ${iface.address}`);
    }
    const ip = getServerIP();
    assert.ok(typeof ip === 'string' && ip.length > 0);
    assert.ok(!ip.startsWith('169.254.'));
  });

  await run('Ephemeral 0.0.0.0 bind is reachable via localhost and LAN IP (when available)', async () => {
    const port = await getFreePort();
    const server = await listenOnce('0.0.0.0', port);
    try {
      const local = await httpGet(`http://127.0.0.1:${port}/`);
      assert.strictEqual(local.status, 200, `localhost failed: ${local.error}`);

      const info = getNetworkInterfacesInfo();
      const lanIp = info.primaryIp && info.primaryIp !== '127.0.0.1' ? info.primaryIp : null;
      if (lanIp) {
        const lan = await httpGet(`http://${lanIp}:${port}/`);
        assert.strictEqual(lan.status, 200, `LAN IP ${lanIp} failed: ${lan.error}`);
      } else {
        console.log('     (skip LAN IP probe — no non-loopback IPv4 on this host)');
      }
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });

  await run('Loopback-only bind is NOT reachable via LAN IP (documents root-cause class)', async () => {
    const info = getNetworkInterfacesInfo();
    const lanIp = info.primaryIp && info.primaryIp !== '127.0.0.1' ? info.primaryIp : null;
    if (!lanIp) {
      console.log('     (skip — no LAN IPv4 available to prove isolation)');
      return;
    }
    const port = await getFreePort();
    const server = await listenOnce('127.0.0.1', port);
    try {
      const local = await httpGet(`http://127.0.0.1:${port}/`);
      assert.strictEqual(local.status, 200);
      const lan = await httpGet(`http://${lanIp}:${port}/`);
      assert.ok(lan.status === 0, `expected LAN failure against loopback bind, got ${lan.status}`);
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });

  await run('Cloud sync remains paused by default in Peshawar runtime env writer', () => {
    const src = readText('scripts/launch-peshawar-dev.js');
    assert.ok(src.includes('QMS_DISABLE_CLOUD_SYNC'), 'cloud sync flag must remain wired');
    assert.ok(src.includes('resolveEffectiveCloudSyncFlag') || src.includes('cloudPaused'),
      'fail-closed cloud flag resolution expected');
  });

  await run('Frontend getBaseUrl uses window host (supports LAN clients)', () => {
    const src = readText('frontend/src/utils/getBaseUrl.js');
    assert.ok(src.includes('window.location.host'), 'getBaseUrl must follow browser host for LAN');
    assert.ok(src.includes('getSocketUrl'), 'socket URL helper required');
  });

  await run('Electron client mode does not start authoritative backend', () => {
    const src = readText('main.js');
    assert.ok(src.includes('CLIENT MODE') || src.includes('client'), 'client mode markers missing');
    assert.ok(src.includes('Skipping local Express backend startup'), 'client must skip backend start');
    assert.ok(src.includes("deviceRole === 'client'"), 'deviceRole client check missing');
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  console.log(`Host: ${os.hostname()} | Primary LAN candidate: ${getNetworkInterfacesInfo().primaryIp}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
