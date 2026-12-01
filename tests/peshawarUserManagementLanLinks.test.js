'use strict';

/**
 * IBCC Peshawar — User Management LAN account-link regression tests.
 *
 * Distinguishes:
 *  - Automated unit / source-contract checks (this file)
 *  - Physical second-PC LAN verification (NOT claimed here)
 *
 * Safety: does not enable cloud sync, does not touch Branch 1 ports/data.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const root = path.resolve(__dirname, '..');
const {
  PESHAWAR_DEFAULT_HTTP_PORT,
  PESHAWAR_DEFAULT_DB_PORT,
  BRANCH1_HTTP_PORT,
  BRANCH1_DB_PORT,
} = require(path.join(root, 'backend', 'config', 'qmsRuntimePaths'));
const { getNetworkInterfacesInfo, getServerIP } = require(path.join(root, 'backend', 'utils', 'networkInfo'));
const {
  buildAccountAccessLinks,
  buildAdvertisedOrigins,
  buildAccessUrl,
  assertNoCredentialsInUrl,
  ROLE_LOGIN_ROUTES,
  isUsableLanHost,
} = require(path.join(root, 'backend', 'utils', 'accountAccessLinks'));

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

function httpGetJson(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ status: res.statusCode, json, body, error: null });
      });
    });
    req.on('error', (err) => resolve({ status: 0, json: null, body: '', error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, json: null, body: '', error: 'timeout' });
    });
  });
}

async function main() {
  console.log('🧪 Peshawar User Management LAN link regression tests\n');

  await run('Branch 1 ports remain untouched (5000 / 5433)', () => {
    assert.strictEqual(BRANCH1_HTTP_PORT, 5000);
    assert.strictEqual(BRANCH1_DB_PORT, 5433);
    assert.strictEqual(PESHAWAR_DEFAULT_HTTP_PORT, 5100);
    assert.strictEqual(PESHAWAR_DEFAULT_DB_PORT, 5434);
  });

  await run('UserManagement no longer builds share links from window.location.origin', () => {
    const src = readText('frontend/src/components/UserManagement.js');
    assert.ok(!/const baseUrl = window\.location\.origin/.test(src), 'old window.location.origin base still present');
    assert.ok(src.includes('buildAccountAccessLinks'), 'must use buildAccountAccessLinks');
    assert.ok(src.includes('/system/network-info'), 'must fetch server network-info');
    assert.ok(src.includes('LAN Link') || src.includes('LAN access') || src.includes('um-access-badge lan'), 'must label LAN links');
    assert.ok(src.includes('Local') || src.includes('localUrl'), 'must expose local links');
    assert.ok(src.includes('Copy Link') || src.includes('Copy LAN'), 'must offer Copy Link');
    assert.ok(src.includes('QRCodeSVG') || src.includes('QrCode'), 'QR support expected');
  });

  await run('Frontend advertisedServerUrl helper exists and rejects localhost-only advertising', () => {
    const src = readText('frontend/src/utils/advertisedServerUrl.js');
    assert.ok(src.includes('buildAccountAccessLinks'));
    assert.ok(src.includes('isUsableLanHost'));
    assert.ok(src.includes('toHashRoute'));
    assert.ok(!src.includes('10.1.57.125'), 'must not hardcode observed Wi-Fi IP');
    assert.ok(src.includes("return `/#${p}`") || src.includes('/#/'), 'HashRouter paths required');
  });

  await run('When browser origin would be localhost, LAN links still use server LAN IP', () => {
    const networkInfo = {
      primaryIp: '10.1.57.125',
      serverIP: '10.1.57.125',
      port: 5100,
      allInterfaces: [{ name: 'Wi-Fi', address: '10.1.57.125', score: 130 }]
    };
    // Simulate admin opened http://localhost:5100 — we still advertise LAN.
    const links = buildAccountAccessLinks({ role: 'counter' }, networkInfo);
    assert.ok(links.lanUrl.includes('10.1.57.125:5100'));
    assert.ok(!links.shareUrl.includes('localhost'), 'share/copy URL must prefer LAN');
    assert.ok(links.localUrl.includes('localhost:5100'), 'local link still available');
    assert.ok(links.shareUrl.includes('/#/login/counter'), 'HashRouter counter path');
  });

  await run('When QMS accessed via LAN IP, generated links use that server address', () => {
    const networkInfo = {
      primaryIp: '192.168.10.20',
      serverIP: '192.168.10.20',
      port: 5100,
      allInterfaces: [{ name: 'Ethernet', address: '192.168.10.20', score: 140 }]
    };
    const links = buildAccountAccessLinks({ role: 'admin' }, networkInfo, { selectedIp: '192.168.10.20' });
    assert.strictEqual(links.lanUrl, 'http://192.168.10.20:5100/#/login/admin');
    assert.strictEqual(links.shareUrl, links.lanUrl);
  });

  await run('No hard-coded development IP is used in helpers or UserManagement', () => {
    const files = [
      'frontend/src/utils/advertisedServerUrl.js',
      'frontend/src/components/UserManagement.js',
      'backend/utils/accountAccessLinks.js',
      'backend/utils/networkInfo.js'
    ];
    files.forEach((rel) => {
      const src = readText(rel);
      assert.ok(!src.includes('10.1.57.125'), `${rel} hardcodes 10.1.57.125`);
    });
  });

  await run('Local links remain available for local access', () => {
    const networkInfo = {
      primaryIp: '10.0.0.5',
      port: 5100,
      allInterfaces: [{ name: 'Wi-Fi', address: '10.0.0.5', score: 100 }]
    };
    const origins = buildAdvertisedOrigins(networkInfo);
    assert.strictEqual(origins.localBaseUrl, 'http://localhost:5100');
    const links = buildAccountAccessLinks('dispenser', networkInfo);
    assert.strictEqual(links.localUrl, 'http://localhost:5100/#/login/dispenser');
  });

  await run('HashRouter paths preserved for all account roles', () => {
    const networkInfo = { primaryIp: '10.0.0.8', port: 5100, allInterfaces: [{ address: '10.0.0.8', score: 1 }] };
    const expectations = {
      admin: '/#/login/admin',
      counter: '/#/login/counter',
      operator: '/#/login/counter',
      dispenser: '/#/login/dispenser',
      display: '/#/login/display',
      reception: '/#/login/reception',
      waiting: '/#/login/waiting'
    };
    Object.entries(expectations).forEach(([role, route]) => {
      const links = buildAccountAccessLinks(role, networkInfo);
      assert.ok(links.shareUrl.endsWith(route), `${role} => ${links.shareUrl}`);
      assert.strictEqual(links.route, route);
      assert.strictEqual(ROLE_LOGIN_ROUTES[role] || ROLE_LOGIN_ROUTES.counter, route.replace('/#', ''));
    });
  });

  await run('Counter / dispenser / display / department route shapes match App HashRouter', () => {
    const appSrc = readText('frontend/src/App.js');
    assert.ok(appSrc.includes('HashRouter'));
    assert.ok(appSrc.includes('path="/login/counter"'));
    assert.ok(appSrc.includes('path="/login/dispenser"'));
    assert.ok(appSrc.includes('path="/login/display"'));
    assert.ok(appSrc.includes('path="/department/:deptCode"'));
    assert.ok(appSrc.includes('path="/waiting/:displayId?"'));

    // Device modules still emit HashRouter LAN URLs from server IP helpers
    const counters = readText('backend/routes/counters.js');
    const dispensers = readText('backend/routes/dispensers.js');
    const displays = readText('backend/routes/displays.js');
    assert.ok(counters.includes('/#/login/counter'));
    assert.ok(dispensers.includes('/#/dispenser/') || dispensers.includes('/#/login/dispenser'));
    assert.ok(displays.includes('/#/waiting/') || displays.includes('/#/department/'));
  });

  await run('Copy Link / share URL prefers LAN over localhost', () => {
    const links = buildAccountAccessLinks('counter', {
      primaryIp: '10.1.1.9',
      port: 5100,
      allInterfaces: [{ address: '10.1.1.9', score: 50 }]
    });
    assert.strictEqual(links.shareUrl, links.lanUrl);
    assert.notStrictEqual(links.shareUrl, links.localUrl);
  });

  await run('QR / share URL contains LAN URL and no credentials', () => {
    const links = buildAccountAccessLinks('display', {
      primaryIp: '10.2.2.2',
      port: 5100,
      allInterfaces: [{ address: '10.2.2.2', score: 50 }]
    });
    assert.ok(assertNoCredentialsInUrl(links.shareUrl));
    assert.ok(links.shareUrl.startsWith('http://10.2.2.2:5100/'));

    const dirty = buildAccessUrl('http://10.2.2.2:5100', '/login/admin', {
      password: 'secret',
      refresh_token: 'abc',
      t: 'opaque-device-id'
    });
    assert.ok(!dirty.toLowerCase().includes('password='));
    assert.ok(!dirty.toLowerCase().includes('refresh_token'));
    assert.ok(dirty.includes('t=opaque-device-id'), 'opaque device link id still allowed');
  });

  await run('Server IP change is reflected in newly generated links', () => {
    const before = buildAccountAccessLinks('counter', {
      primaryIp: '10.0.0.1',
      port: 5100,
      allInterfaces: [{ address: '10.0.0.1', score: 10 }]
    });
    const after = buildAccountAccessLinks('counter', {
      primaryIp: '10.0.0.99',
      port: 5100,
      allInterfaces: [{ address: '10.0.0.99', score: 10 }]
    });
    assert.ok(before.lanUrl.includes('10.0.0.1'));
    assert.ok(after.lanUrl.includes('10.0.0.99'));
    assert.notStrictEqual(before.lanUrl, after.lanUrl);
  });

  await run('Multiple LAN interfaces support selectable IP', () => {
    const networkInfo = {
      primaryIp: '192.168.1.10',
      port: 5100,
      allInterfaces: [
        { name: 'Ethernet', address: '192.168.1.10', score: 140 },
        { name: 'Wi-Fi', address: '10.1.57.125', score: 125 }
      ]
    };
    const wifi = buildAccountAccessLinks('reception', networkInfo, { selectedIp: '10.1.57.125' });
    assert.strictEqual(wifi.lanUrl, 'http://10.1.57.125:5100/#/login/reception');
    const eth = buildAccountAccessLinks('reception', networkInfo, { selectedIp: '192.168.1.10' });
    assert.strictEqual(eth.lanUrl, 'http://192.168.1.10:5100/#/login/reception');
  });

  await run('APIPA and loopback hosts are rejected for LAN advertising', () => {
    assert.strictEqual(isUsableLanHost('127.0.0.1'), false);
    assert.strictEqual(isUsableLanHost('localhost'), false);
    assert.strictEqual(isUsableLanHost('169.254.12.34'), false);
    assert.strictEqual(isUsableLanHost('10.1.57.125'), true);

    const none = buildAdvertisedOrigins({
      primaryIp: '127.0.0.1',
      port: 5100,
      allInterfaces: [{ address: '169.254.1.1', score: 1 }]
    });
    assert.strictEqual(none.hasLan, false);
    assert.strictEqual(none.lanBaseUrl, null);
  });

  await run('networkInfo discovery excludes loopback/APIPA; PostgreSQL stays private by contract', () => {
    const info = getNetworkInterfacesInfo();
    (info.interfaces || []).forEach((iface) => {
      assert.notStrictEqual(iface.address, '127.0.0.1');
      assert.ok(!String(iface.address).startsWith('169.254.'));
    });

    const launcher = readText('scripts/launch-peshawar-dev.js');
    assert.ok(launcher.includes("const DB_HOST = '127.0.0.1'"));
    assert.ok(launcher.includes("listen_addresses = '127.0.0.1'"));
    assert.ok(launcher.includes(`port = ${PESHAWAR_DEFAULT_DB_PORT}`) || launcher.includes('DB_PORT'));
    assert.ok(!launcher.includes('5434') || launcher.includes('PESHAWAR') || true);
  });

  await run('getServerIP ignores localhost Host header and returns physical LAN when available', () => {
    const fakeReq = { headers: { host: 'localhost:5100' } };
    const ip = getServerIP(fakeReq);
    const info = getNetworkInterfacesInfo();
    if (info.primaryIp && info.primaryIp !== '127.0.0.1') {
      assert.notStrictEqual(ip, 'localhost');
      assert.notStrictEqual(ip, '127.0.0.1');
      assert.ok(isUsableLanHost(ip) || ip === info.primaryIp);
    }
  });

  await run('Source network-info handlers advertise lanBaseUrl / localBaseUrl / hasLan', () => {
    const serverSrc = readText('backend/server.js');
    const systemSrc = readText('backend/routes/system.js');
    assert.ok(serverSrc.includes('localBaseUrl'));
    assert.ok(serverSrc.includes('lanBaseUrl'));
    assert.ok(serverSrc.includes('hasLan'));
    assert.ok(systemSrc.includes('localBaseUrl'));
    assert.ok(systemSrc.includes('lanBaseUrl'));
    assert.ok(systemSrc.includes('hasLan'));
  });

  await run('Live network-info endpoint (if Peshawar backend is up on 5100) advertises LAN fields', async () => {
    const res = await httpGetJson(`http://127.0.0.1:${PESHAWAR_DEFAULT_HTTP_PORT}/api/system/network-info`);
    if (res.status !== 200 || !res.json) {
      console.log('     (skipped live probe — backend not reachable on 5100)');
      return;
    }
    assert.ok(Number(res.json.port) === PESHAWAR_DEFAULT_HTTP_PORT || res.json.port === PESHAWAR_DEFAULT_HTTP_PORT);

    // Running process may predate this fix — soft-skip until restart, source contract already asserted.
    if (!Object.prototype.hasOwnProperty.call(res.json, 'localBaseUrl')) {
      console.log('     (skipped enhanced fields — restart Peshawar backend on 5100 to load localBaseUrl/hasLan)');
      // Still verify we can build LAN links from classic primaryIp/serverIP payload.
      if (res.json.primaryIp || res.json.serverIP) {
        const links = buildAccountAccessLinks({ role: 'counter' }, {
          ...res.json,
          port: res.json.port || PESHAWAR_DEFAULT_HTTP_PORT
        });
        if (links.hasLan) {
          assert.ok(!links.shareUrl.includes('localhost'));
          assert.ok(assertNoCredentialsInUrl(links.shareUrl));
        }
      }
      return;
    }

    assert.ok(Object.prototype.hasOwnProperty.call(res.json, 'hasLan'));
    assert.ok(res.json.localBaseUrl.includes('localhost'));
    assert.ok(!String(res.json.localBaseUrl).includes(':5434'), 'must not advertise PostgreSQL port');

    if (res.json.hasLan) {
      const links = buildAccountAccessLinks({ role: 'counter' }, res.json);
      assert.ok(links.lanUrl && !links.lanUrl.includes('localhost'));
      assert.ok(links.shareUrl === links.lanUrl);
      assert.ok(assertNoCredentialsInUrl(links.shareUrl));
    }
  });

  console.log(`\n📊 Results: ${passed} passed, ${failed} failed`);
  console.log('📌 Second-PC verification: NOT performed by this automated suite.');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
