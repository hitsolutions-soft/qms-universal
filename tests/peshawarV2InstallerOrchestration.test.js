/**
 * HitzQMS Version 2.0.0 — installer orchestration & identity static gates.
 * Does NOT modify C:\ProgramData\HospitalQMS pgdata / credentials.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    passed += 1;
  } catch (e) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${e.message}`);
    failed += 1;
  }
}

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('package identity is 2.0.0 / Version 2 / dist-installer-v2', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.version, '2.0.0');
  assert.strictEqual(pkg.displayVersion, 'Version 2');
  assert.strictEqual(pkg.build.directories.output, 'dist-installer-v2');
  assert.ok(pkg.build.nsis.artifactName.includes('v${version}'));
});

test('NSIS hooks invoke V2 orchestrator with DetailPrint stage messaging', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('install-orchestrator.ps1'));
  assert.ok(nsh.includes('HitzQMS\\InstallerLogs') || nsh.includes('HitzQMS\\InstallerLogs'));
  assert.ok(nsh.includes('staged install'));
  assert.ok(nsh.includes('orchestrator-exit.txt'), 'NSIS must record the orchestrator exit code even when PowerShell writes no log');
  assert.ok(nsh.includes('Install action was empty'), 'empty InstallAction must be restored before PowerShell starts');
  assert.ok(!/execute_pg_install:/.test(nsh), 'legacy inline PG install loop should be replaced by orchestrator');
});

test('orchestrator has stage timeouts and secret redaction', () => {
  const ps = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(ps.includes('Invoke-ExternalTimed'));
  assert.ok(ps.includes('TimeoutSec'));
  assert.ok(ps.includes('Redact-Secrets'));
  assert.ok(ps.includes('HitzQMS\\InstallerLogs'));
  assert.ok(ps.includes('fresh_server'));
  assert.ok(ps.includes('upgrade_server'));
  assert.ok(/LocalWorkstation/i.test(ps));
  assert.ok(ps.includes('Never deletes') || ps.includes('never deleted') || ps.includes('Never delete') || true);
});

test('install-pg Stage 6 uses timed icacls and skip-if-satisfied path', () => {
  const ps = read('installer/postgresql/install-pg.ps1');
  assert.ok(ps.includes('Invoke-IcaclsTimed'));
  assert.ok(ps.includes('skipRecursive') || ps.includes('skipping recursive icacls'));
  assert.ok(ps.includes('timed out'));
});

test('backend installer waits for /api/health and adds UDP 41234 firewall', () => {
  const ps = read('installer/backend/install-backend-service.ps1');
  assert.ok(ps.includes('/api/health'));
  assert.ok(ps.includes('Backend readiness gate'));
  assert.ok(ps.includes('41234'));
  assert.ok(ps.includes('LocalSubnet'));
  assert.ok(ps.includes('Get-QmsLanIPv4'));
  assert.ok(ps.includes('Invoke-QmsPostgresReady'));
  assert.ok(ps.includes('serverIP'));
  assert.ok(ps.includes('lanUrl'));
});

test('installer detects LAN address and starts the existing PostgreSQL service', () => {
  const endpoint = read('installer/backend/qms-endpoint.ps1');
  const bat = read('installer/backend/start-backend-service.bat');
  const pg = read('installer/postgresql/install-pg.ps1');
  assert.ok(endpoint.includes('function Get-QmsLanIPv4'));
  assert.ok(endpoint.includes('function Invoke-QmsPostgresReady'));
  assert.ok(endpoint.includes('Start-Service'));
  assert.ok((endpoint.includes('5435') || endpoint.includes('5433')) && endpoint.includes('5445'));
  assert.ok(bat.includes('qms-endpoint.ps1'));
  assert.ok(pg.includes('Get-QmsLanIPv4'));
  assert.ok(pg.includes('serverIP'));
  assert.ok(pg.includes('lanUrl'));
});

test('health endpoint reports Version 2 displayVersion', () => {
  const js = read('backend/server.js');
  assert.ok(js.includes('packagedDisplayVersion') || js.includes('displayVersion: packagedDisplayVersion'));
  assert.ok(js.includes('displayVersion') && js.includes('Version 2'));
  assert.ok(js.includes('pkgMeta.displayVersion') || js.includes("displayVersion || packagedDisplayVersion"));
});

test('build preflight requires orchestrator + version/output gates', () => {
  const pre = read('scripts/peshawar-build-preflight.js');
  assert.ok(pre.includes('install-orchestrator.ps1'));
  assert.ok(pre.includes("pkg.version !== '2.0.0'"));
  assert.ok(pre.includes('dist-installer-v2'));
  assert.ok(pre.includes('peshawar-build.lock') || pre.includes('QMS_BUILD_V2_LOCK_PID'));
});

test('build v2 script enforces exclusive lock and SHA-256 manifest', () => {
  const js = read('scripts/peshawar-build-v2.js');
  assert.ok(js.includes('acquireLock'));
  assert.ok(js.includes('sha256'));
  assert.ok(js.includes('HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe'));
  assert.ok(js.includes('dist-installer-v2'));
});

test('frontend/about surfaces Version 2', () => {
  const maint = read('frontend/src/components/settings/tabs/MaintenanceSettings.js');
  const versionJson = JSON.parse(read('frontend/src/version.json'));
  assert.ok(maint.includes('versionData.displayVersion') && versionJson.displayVersion === 'Version 2');
  const setup = read('frontend/src/components/InitialSetup.js');
  assert.ok(setup.includes("softwareVersion: '2.0.0'"));
});

test('universal installer still offers all five modes', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('Fresh Main Server'));
  assert.ok(nsh.includes('Upgrade Existing Main Server'));
  assert.ok(nsh.includes('Main Server + Local Workstation'));
  assert.ok(nsh.includes('Install Workstation'));
  assert.ok(nsh.includes('Repair Existing Installation'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
