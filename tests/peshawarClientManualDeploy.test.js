'use strict';

/**
 * IBCC Peshawar — Normal multi-PC Client Workstation deployment contracts.
 *
 * Acceptance focus:
 *  - Same client installer works on independent Windows workstations
 *  - Manual LAN IP/hostname + HTTP port (any valid port) without rebuild
 *  - UDP discovery is optional — never the only path
 *  - Validate HTTP + DB-via-API + Socket.IO before save
 *  - No silent localhost fallback; no local Express/PostgreSQL on clients
 *  - Config preserved across restarts (persistence fields present)
 *
 * Does NOT touch Branch 1 ProgramData or production databases.
 * Does NOT claim physical second-PC PASS without live onsite evidence.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function run(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function exists(rel) {
  return fs.existsSync(path.join(root, rel));
}

console.log('\n=== Peshawar Client Manual Multi-PC Deploy ===\n');

run('client package marker exists for dedicated installer', () => {
  assert.ok(exists('packaging/client-package.marker'));
  assert.ok(exists('electron-builder.client.yml'));
  const yml = read('electron-builder.client.yml');
  assert.ok(yml.includes('com.hospital.queuemanagement.client'));
  assert.ok(yml.includes('Hospital-QMS-Client'));
  assert.ok(/extraResources:\s*\[\s*\]/.test(yml) || yml.includes('extraResources: []'));
});

run('client installer hooks force client mode and skip PostgreSQL', () => {
  const nsh = read('installer/nsis/client-installer-hooks.nsh');
  assert.ok(nsh.includes('installation-mode.txt'));
  assert.ok(nsh.includes('client'));
  assert.ok(/skipping PostgreSQL/i.test(nsh));
  assert.ok(/skipping backend Windows service/i.test(nsh));
  assert.ok(nsh.includes('"serverHost":""') || nsh.includes('serverHost":""'));
  // Seed must not hardcode a production LAN IP
  assert.ok(!/192\.168\.1\.100/.test(nsh));
});

run('main.js never synthesizes localhost for unconfigured clients', () => {
  const src = read('main.js');
  assert.ok(!/const host = config\.serverHost \|\| 'localhost'/.test(src));
  assert.ok(src.includes('CLIENT MODE: never synthesize localhost'));
  assert.ok(src.includes('isLoopbackHost'));
  assert.ok(src.includes('loopback_rejected') || src.includes('Client workstations cannot use localhost'));
});

run('main.js refuses local Express on client package / client role', () => {
  const src = read('main.js');
  assert.ok(src.includes('isClientPackageBuild()'));
  assert.ok(src.includes('Refusing to start local Express backend on a Client Workstation'));
  assert.ok(src.includes('Skipping local Express backend startup'));
  assert.ok(src.includes("deviceRole === 'client'"));
});

run('connection test requires HTTP + DB-via-API + Socket.IO before success', () => {
  const src = read('main.js');
  assert.ok(src.includes("errorType: 'socket_unavailable'"));
  assert.ok(src.includes('Socket.IO did not respond'));
  assert.ok(src.includes('databaseViaApi: true') || src.includes('dbConnected: true'));
  assert.ok(src.includes('probeSocketIo'));
  // Must not mark success when socket failed
  assert.ok(!/Socket\.IO probe inconclusive/.test(src));
});

run('saved client config preserves host/port/url fields', () => {
  const src = read('main.js');
  assert.ok(src.includes('serverHost:'));
  assert.ok(src.includes('serverPort:'));
  assert.ok(src.includes('serverUrl:'));
  assert.ok(src.includes('qms-config.json'));
  assert.ok(src.includes('saveAppConfig'));
  // Upgrade-safe reset backs up instead of wiping ProgramData
  assert.ok(src.includes('config-backups'));
});

run('db-error wizard supports manual IP/hostname/port without discovery', () => {
  const src = read('db-error.html');
  assert.ok(src.includes('saveAndConnectClient'));
  assert.ok(src.includes('Test &amp; Save Server Connection') || src.includes('Test & Save Server Connection'));
  assert.ok(src.includes('cfgServerHost'));
  assert.ok(src.includes('cfgServerPort'));
  assert.ok(src.includes('cfgFullUrl'));
  assert.ok(src.includes('parseServerParts'));
  assert.ok(/Optional/.test(src) && /Automatic LAN Discovery/.test(src));
  assert.ok(src.includes('Discovery is not required') || src.includes('not required'));
  assert.ok(src.includes('connectionValidatedSocket') || src.includes('socketOk'));
  // Example text may mention sample URL format, but must not be the only/hardcoded target
  assert.ok(src.includes('never assume') || src.includes('actual LAN') || src.includes('actual listening port'));
});

run('manual save path refuses incomplete validation', () => {
  const src = read('db-error.html');
  assert.ok(src.includes('!result.success || !dbOk || !socketOk'));
  assert.ok(src.includes('HTTP API:'));
  assert.ok(src.includes('Database (via API):'));
  assert.ok(src.includes('Socket.IO:'));
});

run('preload exposes manual test + save + optional discover IPC', () => {
  const src = read('preload.js');
  assert.ok(src.includes('testServerConnection'));
  assert.ok(src.includes('saveConfig') || src.includes('save-app-config'));
  assert.ok(src.includes('discoverQmsServers'));
});

run('no hardcoded organizational server IP/port in client runtime entrypoints', () => {
  const files = ['main.js', 'db-error.html', 'preload.js', 'installer/nsis/client-installer-hooks.nsh'];
  for (const rel of files) {
    const src = read(rel);
    // Placeholders/examples mentioning 192.168.1.100 are OK in help text only for db-error;
    // runtime must not assign that IP as default serverHost.
    assert.ok(!/serverHost\s*[:=]\s*['"]192\.168\.1\.100['"]/.test(src), rel);
    assert.ok(!/serverUrl\s*[:=]\s*['"]http:\/\/192\.168\.1\.100/.test(src), rel);
  }
  const main = read('main.js');
  assert.ok(!/targetServerUrl\s*=\s*['"]http:\/\/192\.168\.1\.100/.test(main));
});

run('packaged client verification script asserts no PostgreSQL binaries', () => {
  const src = read('scripts/verify_client_packaged_runtime.js');
  assert.ok(src.includes('postgres.exe'));
  assert.ok(src.includes('FORBIDDEN') || src.includes('excluded'));
  assert.ok(src.includes('qmsLanDiscovery.js'));
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed) {
  console.log('Physical multi-PC live LAN / queue ops: NOT TESTED by this contract suite.');
  process.exit(1);
}
console.log('Contract suite PASS. Physical multi-PC live LAN / queue ops: NOT TESTED until performed onsite.');
process.exit(0);
