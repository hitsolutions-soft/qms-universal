'use strict';

/**
 * IBCC Peshawar — Wired Ethernet + Wi-Fi + mixed-path compatibility contracts.
 *
 * Physical multi-adapter onsite matrix remains NOT TESTED unless hardware evidence exists.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const root = path.resolve(__dirname, '..');
const net = require(path.join(root, 'backend', 'utils', 'networkInfo'));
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

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

async function main() {
  console.log('\n=== Peshawar Mixed Ethernet / Wi-Fi Compatibility ===\n');

  await run('classifyMedia distinguishes ethernet vs wifi', () => {
    assert.strictEqual(net.classifyMedia('Ethernet'), 'ethernet');
    assert.strictEqual(net.classifyMedia('Wi-Fi'), 'wifi');
    assert.strictEqual(net.classifyMedia('Wireless LAN'), 'wifi');
    assert.strictEqual(net.classifyMedia('Local Area Connection'), 'ethernet');
  });

  await run('sameIpv4Subnet detects mixed-path same LAN', () => {
    assert.strictEqual(
      net.sameIpv4Subnet('192.168.1.8', '255.255.255.0', '192.168.1.100', '255.255.255.0'),
      true
    );
    assert.strictEqual(
      net.sameIpv4Subnet('192.168.1.8', '255.255.255.0', '10.0.0.5', '255.255.255.0'),
      false
    );
  });

  await run('rankRemoteAddresses prefers same-subnet candidate', () => {
    const local = {
      interfaces: [
        { address: '192.168.1.50', netmask: '255.255.255.0', media: 'wifi', suitableForLan: true }
      ]
    };
    const ranked = net.rankRemoteAddresses(
      ['10.0.0.9', '192.168.1.10', '172.16.0.2'],
      local
    );
    assert.strictEqual(ranked[0], '192.168.1.10');
  });

  await run('announce excludes virtual adapters and includes ethernet+wifi', () => {
    const payload = discovery.buildAnnouncePayload({
      httpPort: 5100,
      networkInfo: {
        hostname: 'SRV',
        fingerprint: 'test',
        interfaces: [
          { name: 'Ethernet', address: '192.168.1.10', netmask: '255.255.255.0', media: 'ethernet', suitableForLan: true },
          { name: 'Wi-Fi', address: '192.168.1.20', netmask: '255.255.255.0', media: 'wifi', suitableForLan: true },
          { name: 'vEthernet Default', address: '172.28.80.1', netmask: '255.255.240.0', media: 'other', isVirtualOrVpn: true, suitableForLan: false }
        ]
      }
    });
    assert.deepStrictEqual(payload.addresses.sort(), ['192.168.1.10', '192.168.1.20'].sort());
    assert.ok(payload.ethernetAddresses.includes('192.168.1.10'));
    assert.ok(payload.wifiAddresses.includes('192.168.1.20'));
    assert.ok(!payload.addresses.includes('172.28.80.1'));
    assert.strictEqual(payload.httpPort, 5100);
  });

  await run('candidateUrlsFromAnnounce ranks same-subnet first', () => {
    const announce = {
      httpPort: 5000,
      addresses: ['10.0.0.5', '192.168.1.10']
    };
    const local = {
      interfaces: [
        { address: '192.168.1.8', netmask: '255.255.255.0', media: 'ethernet', suitableForLan: true }
      ]
    };
    const urls = discovery.candidateUrlsFromAnnounce(announce, local);
    assert.strictEqual(urls[0], 'http://192.168.1.10:5000');
  });

  await run('discover prefers reachable same-subnet URL over unreachable ad IP', async () => {
    const goodPort = await new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          app: 'hospital-qms',
          service: 'HitzQMS',
          database: 'Connected',
          port: s.address().port
        }));
      });
      s.listen(0, '127.0.0.1', () => resolve({ server: s, port: s.address().port }));
      s.on('error', reject);
    });

    // Simulate announce with unreachable LAN IP first, reachable loopback allowed for unit test.
    const announce = {
      magic: 'HITZQMS',
      app: 'HitzQMS',
      protocolVersion: 1,
      type: 'announce',
      instanceId: 'unit-mixed',
      hostname: 'UNIT',
      httpPort: goodPort.port,
      addresses: ['203.0.113.9', '127.0.0.1']
    };
    const urls = discovery.candidateUrlsFromAnnounce(announce, {
      interfaces: [{ address: '127.0.0.1', netmask: '255.0.0.0', media: 'other', suitableForLan: true }]
    });
    // With allowLoopback validation path exercised via validateQmsHealth directly:
    let chosen = null;
    for (const url of urls) {
      const health = await discovery.validateQmsHealth(url, { timeoutMs: 1500 });
      if (health.ok) {
        chosen = url;
        break;
      }
    }
    assert.ok(chosen, 'expected a reachable candidate');
    assert.ok(chosen.includes('127.0.0.1'));
    goodPort.server.close();
  });

  await run('Express default bind remains 0.0.0.0 for Ethernet+Wi-Fi clients', () => {
    const src = read('backend/server.js');
    assert.ok(src.includes("process.env.HOST || '0.0.0.0'"));
    assert.ok(src.includes('mixedNetworkSupport'));
    assert.ok(src.includes('manualConfigAlwaysSupported'));
  });

  await run('main uses shared networkInfo (no Windows first-adapter assumption)', () => {
    const src = read('main.js');
    assert.ok(src.includes("require('./backend/utils/networkInfo')"));
    assert.ok(!/const interfaces = os\.networkInterfaces\(\)/.test(src));
  });

  await run('client wizard documents Ethernet/Wi-Fi + isolation limits', () => {
    const src = read('db-error.html');
    assert.ok(/Ethernet and Wi-Fi/i.test(src) || /Ethernet\/Wi-Fi/i.test(src));
    assert.ok(/AP isolation|guest Wi-Fi|VLAN/i.test(src));
    assert.ok(/manual/i.test(src));
  });

  await run('firewall diagnostics cover Public profile and mixed media', () => {
    const fw = read('scripts/setup-peshawar-lan-firewall.ps1');
    const diag = read('scripts/diagnose-peshawar-lan.ps1');
    assert.ok(fw.includes('IncludePublicProfile'));
    assert.ok(diag.includes('Ethernet + Wi-Fi'));
    assert.ok(diag.includes('Host firewall vs network-infrastructure'));
  });

  console.log('\n--- Physical matrix (hardware) ---');
  const matrix = [
    'Main Ethernet → Client Ethernet',
    'Main Wi-Fi → Client Wi-Fi',
    'Main Ethernet → Client Wi-Fi',
    'Main Wi-Fi → Client Ethernet',
    'Main Ethernet → multiple Wi-Fi clients',
    'Main Wi-Fi → multiple Ethernet clients',
    'DHCP-assigned addressing',
    'Static IP addressing',
    'Auth + ticket create + live display + reconnect'
  ];
  for (const row of matrix) {
    console.log(`  ⚠ NOT TESTED (physical): ${row}`);
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
