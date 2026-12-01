'use strict';

/**
 * IBCC Peshawar — Client workstation discovery & connection defaults.
 *
 * Covers UDP discovery protocol, localhost rejection, multi-port advertise,
 * health validation gate, and main.js / db-error / preload contracts.
 *
 * Does NOT touch Branch 1 ProgramData or production databases.
 */

const assert = require('assert');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const path = require('path');

const root = path.resolve(__dirname, '..');
const discovery = require(path.join(root, 'backend', 'utils', 'qmsLanDiscovery'));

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

function readText(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function main() {
  console.log('\n=== Peshawar Client Discovery & Connection Defaults ===\n');

  await run('protocol constants are stable and secret-free', () => {
    assert.strictEqual(discovery.PROTOCOL_VERSION, 1);
    assert.strictEqual(discovery.APP_ID, 'HitzQMS');
    assert.strictEqual(discovery.MAGIC, 'HITZQMS');
    assert.ok(discovery.DEFAULT_DISCOVERY_PORT >= 1024);
    const announce = discovery.buildAnnouncePayload({
      httpPort: 5100,
      networkInfo: {
        hostname: 'TEST-PC',
        interfaces: [{ address: '192.168.1.50', netmask: '255.255.255.0' }]
      },
      branchKey: 'ibcc-peshawar',
      version: '2.0.0'
    });
    const json = JSON.stringify(announce);
    assert.ok(!/password|supabase|jwt|secret|postgres/i.test(json));
    assert.strictEqual(announce.httpPort, 5100);
    assert.deepStrictEqual(announce.addresses, ['192.168.1.50']);
  });

  await run('isLoopbackHost rejects localhost / 127.0.0.1 / ::1', () => {
    assert.strictEqual(discovery.isLoopbackHost('localhost'), true);
    assert.strictEqual(discovery.isLoopbackHost('127.0.0.1'), true);
    assert.strictEqual(discovery.isLoopbackHost('::1'), true);
    assert.strictEqual(discovery.isLoopbackHost('192.168.1.10'), false);
    assert.strictEqual(discovery.isLoopbackHost('qms-server'), false);
  });

  await run('parseAnnounce ignores invalid / non-HitzQMS payloads', () => {
    assert.strictEqual(discovery.parseAnnounce(null), null);
    assert.strictEqual(discovery.parseAnnounce({ magic: 'NOPE' }), null);
    assert.strictEqual(discovery.parseAnnounce({
      magic: 'HITZQMS', app: 'HitzQMS', protocolVersion: 1, type: 'announce',
      httpPort: 5100, addresses: ['127.0.0.1']
    }), null);
    const ok = discovery.parseAnnounce({
      magic: 'HITZQMS', app: 'HitzQMS', protocolVersion: 1, type: 'announce',
      httpPort: 5100, addresses: ['10.0.0.5'], hostname: 'SRV', instanceId: 'x'
    });
    assert.ok(ok);
    assert.strictEqual(ok.httpPort, 5100);
  });

  await run('ipv4Broadcast computes subnet broadcast', () => {
    assert.strictEqual(discovery.ipv4Broadcast('192.168.1.8', '255.255.255.0'), '192.168.1.255');
    assert.strictEqual(discovery.ipv4Broadcast('10.2.3.4', '255.255.0.0'), '10.2.255.255');
  });

  await run('advertiser responds to discover and advertises custom HTTP port', async () => {
    const httpPort = await getFreePort();
    const discoveryPort = await getFreePort();
    const advertiser = discovery.createDiscoveryAdvertiser({
      httpPort,
      discoveryPort,
      announceIntervalMs: 60000,
      branchKey: 'ibcc-peshawar-test',
      version: 'test',
      log: () => {}
    });
    advertiser.start();
    await new Promise((r) => setTimeout(r, 200));

    const found = await new Promise((resolve) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        try { sock.close(); } catch (_) {}
        resolve(val);
      };
      sock.on('message', (msg) => {
        const parsed = discovery.parseAnnounce(JSON.parse(msg.toString('utf8')));
        if (parsed && parsed.httpPort === httpPort) finish(parsed);
      });
      sock.bind(() => {
        try { sock.setBroadcast(true); } catch (_) {}
        const req = discovery.buildDiscoverRequest();
        const buf = Buffer.from(JSON.stringify(req), 'utf8');
        sock.send(buf, 0, buf.length, discoveryPort, '127.0.0.1');
        setTimeout(() => finish(null), 1500);
      });
    });

    advertiser.stop();
    assert.ok(found, 'expected announce response');
    assert.strictEqual(found.httpPort, httpPort);
    assert.strictEqual(found.branchKey, 'ibcc-peshawar-test');
  });

  await run('discoverQmsServers validates via /api/health before returning', async () => {
    const httpPort = await getFreePort();
    const discoveryPort = await getFreePort();

    const healthServer = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          app: 'hospital-qms',
          service: 'HitzQMS',
          productName: 'HitzQMS',
          databaseProvider: 'local_postgresql',
          database: 'Connected',
          databaseStatus: 'CONNECTED',
          port: httpPort,
          serverIP: '127.0.0.1',
          instanceId: 'test-instance',
          branchKey: 'ibcc-peshawar-test'
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => healthServer.listen(httpPort, '127.0.0.1', resolve));

    const advertiser = discovery.createDiscoveryAdvertiser({
      httpPort,
      discoveryPort,
      announceIntervalMs: 60000,
      branchKey: 'ibcc-peshawar-test',
      // Force loopback into advertise for same-host unit test via custom networkInfo injection
      log: () => {}
    });
    // Monkey-patch announce to include 127.0.0.1 for isolated same-host test
    const originalBuild = discovery.buildAnnouncePayload;
    // Override by sending a manual announce that includes 127.0.0.1
    advertiser.start();
    await new Promise((r) => setTimeout(r, 150));

    // Direct validateQmsHealth on the local health server
    const health = await discovery.validateQmsHealth(`http://127.0.0.1:${httpPort}`);
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.dbConnected, true);
    assert.strictEqual(health.httpPort, httpPort);

    // Discover with allowLoopback so same-host test can succeed
    // Inject announce by binding a one-shot responder that includes 127.0.0.1
    advertiser.stop();

    const responder = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    await new Promise((resolve) => {
      responder.bind(discoveryPort, () => {
        try { responder.setBroadcast(true); } catch (_) {}
        responder.on('message', (msg, rinfo) => {
          const parsed = JSON.parse(msg.toString('utf8'));
          if (parsed.type !== 'discover') return;
          const payload = {
            magic: 'HITZQMS',
            app: 'HitzQMS',
            protocolVersion: 1,
            type: 'announce',
            requestId: parsed.requestId,
            instanceId: 'test-instance',
            hostname: 'TEST-HOST',
            httpPort,
            addresses: ['127.0.0.1'],
            primaryAddress: '127.0.0.1',
            branchKey: 'ibcc-peshawar-test',
            productName: 'HitzQMS',
            version: 'test',
            discoveryPort,
            ts: Date.now()
          };
          const buf = Buffer.from(JSON.stringify(payload), 'utf8');
          responder.send(buf, 0, buf.length, rinfo.port, rinfo.address);
        });
        resolve();
      });
    });

    const result = await discovery.discoverQmsServers({
      discoveryPort,
      timeoutMs: 2000,
      validate: true,
      allowLoopback: true
    });

    try { responder.close(); } catch (_) {}
    await new Promise((resolve) => healthServer.close(resolve));

    assert.ok(result.success);
    assert.ok(result.servers.length >= 1, 'expected at least one validated server');
    assert.strictEqual(result.servers[0].confirmedPort, httpPort);
    assert.ok(result.servers[0].validated);
    void originalBuild;
  });

  await run('invalid health payload is not trusted', async () => {
    const httpPort = await getFreePort();
    const healthServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'something-else' }));
    });
    await new Promise((resolve) => healthServer.listen(httpPort, '127.0.0.1', resolve));
    const health = await discovery.validateQmsHealth(`http://127.0.0.1:${httpPort}`);
    await new Promise((resolve) => healthServer.close(resolve));
    assert.strictEqual(health.ok, false);
    assert.strictEqual(health.error, 'not_hitzqms');
  });

  await run('main.js never synthesizes localhost for unconfigured clients', () => {
    const src = readText('main.js');
    assert.ok(src.includes('discoverQmsServers'), 'main.js must import discoverQmsServers');
    assert.ok(src.includes('discover-qms-servers'), 'main.js must expose discover IPC');
    assert.ok(src.includes('loopback_rejected') || src.includes('isLoopbackHost'), 'loopback guard required');
    assert.ok(src.includes('Legacy client configs') || src.includes('isLoopbackHost(host)'), 'legacy localhost migration');
    // Must not keep the old unconditional client fallback
    assert.ok(
      !/const host = config\.serverHost \|\| 'localhost';/.test(src),
      'old serverHost || localhost fallback must be removed'
    );
  });

  await run('preload exposes discoverQmsServers IPC', () => {
    const src = readText('preload.js');
    assert.ok(src.includes('discoverQmsServers'));
    assert.ok(src.includes('discover-qms-servers'));
  });

  await run('db-error.html has discovery UI and rejects localhost by default', () => {
    const src = readText('db-error.html');
    assert.ok(src.includes('runLanDiscovery'));
    assert.ok(src.includes('Search Network'));
    assert.ok(src.includes('cfgAllowSameMachine'));
    assert.ok(src.includes('discoverQmsServers'));
    assert.ok(src.includes('Allow same-machine server'));
    assert.ok(/Optional/.test(src), 'discovery must be labeled optional');
    assert.ok(src.includes('saveAndConnectClient'), 'manual Test & Save path required');
  });

  await run('firewall script opens UDP discovery without opening PostgreSQL', () => {
    const src = readText('scripts/setup-peshawar-lan-firewall.ps1');
    assert.ok(src.includes('DiscoveryPort'));
    assert.ok(src.includes('41234'));
    assert.ok(src.includes('Protocol UDP') || src.includes('-Protocol UDP'));
    assert.ok(src.includes('5434'));
    assert.ok(/NOT opened|must stay 127\.0\.0\.1/i.test(src));
    assert.ok(src.includes('IncludePublicProfile'), 'optional Public-profile LocalSubnet rules must be available');
    assert.ok(!/Set-NetFirewallProfile .* -Enabled \$false/i.test(src), 'must never disable Windows Firewall');
  });

  await run('health endpoint contract includes discovery identity fields', () => {
    const src = readText('backend/server.js');
    assert.ok(src.includes('createDiscoveryAdvertiser'));
    assert.ok(src.includes('instanceId: qmsDiscoveryInstanceId'));
    assert.ok(src.includes('branchKey: qmsBranchKey'));
    assert.ok(src.includes('discoveryPort: getDiscoveryPort()'));
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
