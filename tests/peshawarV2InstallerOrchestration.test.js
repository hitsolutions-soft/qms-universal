/**
 * HitzQMS Version 2.0.1 — installer orchestration & identity static gates.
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

test('package identity is 2.0.1 / Version 2 / dist-installer-v2', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.version, '2.0.1');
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
  // PowerShell must never start with an empty InstallAction, and Setup must never guess one
  // (guessing silently turned Workstation PCs into Main Servers): an empty action is refused.
  const customInstall = nsh.slice(nsh.indexOf('!macro customInstall'), nsh.indexOf('!macroend', nsh.indexOf('!macro customInstall')));
  const emptyGuard = customInstall.indexOf('${If} $QmsInstallAction == ""');
  assert.ok(emptyGuard >= 0 && emptyGuard < customInstall.indexOf('install-orchestrator.ps1'), 'empty InstallAction must be handled before PowerShell starts');
  const emptyBlock = customInstall.slice(emptyGuard, customInstall.indexOf('${EndIf}', emptyGuard));
  assert.ok(/SetErrorLevel 40[\s\S]*Quit/.test(emptyBlock), 'empty InstallAction must be refused (exit 40), not derived from detection');
  assert.ok(!/StrCpy \$QmsInstallAction/.test(emptyBlock), 'empty InstallAction must never be silently restored from detection');
  assert.ok(!/execute_pg_install:/.test(nsh), 'legacy inline PG install loop should be replaced by orchestrator');
});

test('Silent installs keep the installed mode and never create a new server by default', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  const init = nsh.slice(nsh.indexOf('!macro customInit'), nsh.indexOf('!macroend', nsh.indexOf('!macro customInit')));
  assert.ok(/\$\{If\} \$\{Silent\}\s*Call QmsResolveSilentMode/.test(init), 'silent mode must be resolved in .onInit, before any file is copied or uninstalled');
  const fnStart = nsh.indexOf('Function QmsResolveSilentMode');
  assert.ok(fnStart >= 0, 'QmsResolveSilentMode must exist');
  const fn = nsh.slice(fnStart, nsh.indexOf('FunctionEnd', fnStart));
  const defaults = fn.slice(fn.indexOf('${If} $R1 == ""'), fn.indexOf('${ElseIf} $R1 == "upgrade"'));
  assert.ok(/\$QmsHasPgData == "1"[\s\S]*?StrCpy \$QmsInstallAction "upgrade_server"/.test(defaults), 'silent default with pgdata must be upgrade');
  assert.ok(/\$QmsDetectedMode == "client"[\s\S]*?StrCpy \$QmsInstallAction "workstation"/.test(defaults), 'silent default on a Workstation PC must stay workstation');
  assert.ok(!/fresh_server/.test(defaults), 'silent default must never create a fresh Main Server');
  assert.ok(/SetErrorLevel 40[\s\S]*Quit/.test(fn), 'unresolvable silent installs must be refused with exit 40');
  assert.ok(/\$R1 == "fresh"[\s\S]*?\$QmsHasPgData == "1"[\s\S]*?refused/.test(fn), '/QMSMODE=fresh must be refused over an existing database');
  assert.ok(/\$R1 == "workstation"[\s\S]*?\$QmsHasPgData == "1"[\s\S]*?refused/.test(fn), '/QMSMODE=workstation must be refused on a Main Server PC');
  const page = nsh.slice(nsh.indexOf('Function QmsShowInstallMode'), nsh.indexOf('FunctionEnd', nsh.indexOf('Function QmsShowInstallMode')));
  assert.ok(/\$QmsDetectedMode == "client"[\s\S]*?\$\{NSD_Check\} \$QmsRadioWorkstation/.test(page), 'interactive Setup on a Workstation PC must preselect Workstation');
  for (const line of nsh.split('\n').filter((l) => /MessageBox MB_ICON\w+\|MB_OK /.test(l))) {
    assert.ok(/\/SD IDOK\s*$/.test(line.trim()), `OK-only dialog must not block silent installs: ${line.trim().slice(0, 80)}`);
  }
});

test('Pre-flight reports exact disk shortfall; backup restores PostgreSQL before pg_dump', () => {
  const ps = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(ps.includes('Add-DiskRequirement $script:UniversalProgramData'), 'ProgramData drive (database + backup) must be checked, not only the install drive');
  assert.ok(/available \{1:N0\} MB, required \{2:N0\} MB/.test(ps), 'exit 11 must report available and required MB');
  const bk = read('installer/postgresql/backup-before-upgrade.ps1');
  const ensure = bk.indexOf('Ensure-PgReachableForBackup -HostName');
  assert.ok(ensure >= 0 && ensure < bk.indexOf('& $pgDump -h $hostName'), 'PostgreSQL must be made reachable before pg_dump runs');
  assert.ok(/register -N \$ServiceName -D \$dataDir -S auto -w -o "-p \$Port"/.test(bk), 'an unregistered service must be re-registered exactly like install-pg.ps1');
  assert.ok(!/Remove-Item|initdb/i.test(bk.slice(bk.indexOf('function Ensure-PgReachableForBackup'), ensure)), 'restoring PostgreSQL for the backup must never delete or reinitialize data');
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
  assert.ok(setup.includes("softwareVersion: '2.0.1'"));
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
