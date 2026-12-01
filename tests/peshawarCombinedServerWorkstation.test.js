/**
 * Combined Main Server + Local Workstation mode — static + logic checks.
 * Does NOT touch C:\ProgramData\HospitalQMS pgdata / Branch 1 production databases.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const os = require('os');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${err.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;
function run(name, fn) {
  if (test(name, fn)) passed += 1;
  else failed += 1;
}

run('NSIS offers Main Server + Local Workstation combined option', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('Main Server + Local Workstation'));
  assert.ok(nsh.includes('QmsRadioCombined'));
  assert.ok(nsh.includes('QmsLocalWorkstation'));
  assert.ok(nsh.includes('enable-local-workstation.ps1'));
  assert.ok(nsh.includes('Fresh Main Server'));
  assert.ok(nsh.includes('Upgrade Existing Main Server'));
  assert.ok(nsh.includes('Install Workstation'));
  assert.ok(nsh.includes('Repair Existing Installation'));
  // Combined keeps server role for provisioning
  assert.ok(nsh.includes('StrCpy $QmsInstallRole "server"'));
  assert.ok(nsh.includes('StrCpy $QmsLocalWorkstation "1"'));
});

run('enable-local-workstation.ps1 backs up runtime and never deletes pgdata', () => {
  const ps1 = read('installer/nsis/enable-local-workstation.ps1');
  assert.ok(ps1.includes('localWorkstationEnabled'));
  assert.ok(ps1.includes('config-backups'));
  assert.ok(ps1.includes('qms-runtime.pre-combined'));
  assert.ok(ps1.includes('local-workstation.enabled'));
  assert.ok(ps1.includes('installationMode') && ps1.includes('server'));
  assert.ok(!/Remove-Item[\s\S]{0,80}pgdata/i.test(ps1));
  assert.ok(ps1.includes('exit 32') || ps1.includes('exit 32'));
});

run('main.js hosts backend when installationMode=server even with workstation deviceRole', () => {
  const src = read('main.js');
  assert.ok(src.includes('isCombinedLocalWorkstation'));
  assert.ok(src.includes('COMBINED MODE') || src.includes('COMBINED ('));
  assert.ok(src.includes('http://127.0.0.1:${port}') || src.includes('http://127.0.0.1:'));
  // Critical: isServerMode must NOT refuse workstation device roles on server installs
  const isServerFn = src.slice(src.indexOf('function isServerMode'), src.indexOf('function isServerMode') + 900);
  assert.ok(!isServerFn.includes('WORKSTATION_DEVICE_ROLES.has'), 'isServerMode must not gate on workstation deviceRole');
  assert.ok(isServerFn.includes("mode === 'client'"));
  // startBackend must not refuse workstation roles on server installs
  const startBackend = src.slice(src.indexOf('function startBackend'), src.indexOf('function startBackend') + 1200);
  assert.ok(startBackend.includes("installationMode === 'client'"));
  assert.ok(
    !startBackend.includes("WORKSTATION_DEVICE_ROLES.has(String(modeCfg.deviceRole"),
    'startBackend must allow combined workstation deviceRole'
  );
});

run('InitialSetup never demotes server installationMode when selecting local workstation role', () => {
  const src = read('frontend/src/components/InitialSetup.js');
  assert.ok(src.includes('localWorkstationEnabled'));
  assert.ok(src.includes('resolvedInstallationMode'));
  assert.ok(src.includes("resolvedInstallationMode = installationMode === 'client' ? 'client' : 'server'"));
  assert.ok(!src.includes("modeForRole = selectedRole === 'server' ? 'server' : 'client'"));
  assert.ok(src.includes("serverHost: '127.0.0.1'") || src.includes("resolvedHost = combinedLocal"));
  assert.ok(src.includes('allowSameMachine'));
  assert.ok(src.includes('Same-machine combined mode') || src.includes('Combined same-machine'));
});

run('WorkstationHeartbeat still pulses for combined local roles', () => {
  const src = read('frontend/src/components/WorkstationHeartbeat.js');
  assert.ok(src.includes("mode === 'client' || WORKSTATION_ROLES.has(role)"));
});

run('enable-local-workstation.ps1 merge is safe on a fake runtime (no ProgramData write)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-combined-'));
  const pd = path.join(tmp, 'HospitalQMS');
  fs.mkdirSync(pd, { recursive: true });
  const runtimePath = path.join(pd, 'qms-runtime.json');
  const original = {
    installationMode: 'server',
    role: 'server',
    serverPort: 5000,
    databasePort: 5433,
    serverHost: '127.0.0.1',
    serverUrl: 'http://127.0.0.1:5000',
    setupCompleted: true,
    hospitalName: 'IBCC Test',
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
  fs.writeFileSync(runtimePath, JSON.stringify(original, null, 2), 'utf8');

  const script = path.join(root, 'installer', 'nsis', 'enable-local-workstation.ps1');
  execFileSync(
    'powershell.exe',
    [
      '-ExecutionPolicy', 'Bypass',
      '-NoProfile',
      '-NonInteractive',
      '-File', script,
      '-RuntimeJsonPath', runtimePath,
      '-ProgramDataDir', pd,
      '-InstallerVersion', '2.0.0-test'
    ],
    { encoding: 'utf8' }
  );

  const merged = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  assert.strictEqual(merged.installationMode, 'server');
  assert.strictEqual(merged.localWorkstationEnabled, true);
  assert.strictEqual(merged.allowSameMachine, true);
  assert.strictEqual(merged.serverPort, 5000);
  assert.strictEqual(merged.databasePort, 5433);
  assert.strictEqual(merged.setupCompleted, true);
  assert.strictEqual(merged.hospitalName, 'IBCC Test');
  assert.ok(fs.existsSync(path.join(pd, 'local-workstation.enabled')));
  assert.strictEqual(fs.readFileSync(path.join(pd, 'installation-mode.txt'), 'utf8').trim(), 'server');
  const backups = fs.readdirSync(path.join(pd, 'config-backups'));
  assert.ok(backups.some((f) => f.startsWith('qms-runtime.pre-combined.')));
  // Original backup content preserved
  const backupRaw = fs.readFileSync(path.join(pd, 'config-backups', backups[0]), 'utf8');
  const backupObj = JSON.parse(backupRaw);
  assert.strictEqual(backupObj.hospitalName, 'IBCC Test');
  assert.ok(!backupObj.localWorkstationEnabled);

  // Cleanup temp only
  fs.rmSync(tmp, { recursive: true, force: true });
});

run('enable-local-workstation.ps1 refuses foreign runtime without -Force', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-combined-foreign-'));
  const pd = path.join(tmp, 'HospitalQMS');
  fs.mkdirSync(pd, { recursive: true });
  const runtimePath = path.join(pd, 'qms-runtime.json');
  fs.writeFileSync(runtimePath, JSON.stringify({ product: 'TotallyDifferentApp', foo: 1 }, null, 2), 'utf8');
  const script = path.join(root, 'installer', 'nsis', 'enable-local-workstation.ps1');
  let exitCode = 0;
  try {
    execFileSync(
      'powershell.exe',
      [
        '-ExecutionPolicy', 'Bypass',
        '-NoProfile',
        '-NonInteractive',
        '-File', script,
        '-RuntimeJsonPath', runtimePath,
        '-ProgramDataDir', pd,
        '-InstallerVersion', '2.0.0-test'
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
  } catch (err) {
    exitCode = err.status || 1;
  }
  assert.strictEqual(exitCode, 32, `expected exit 32 for foreign runtime, got ${exitCode}`);
  const still = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  assert.strictEqual(still.product, 'TotallyDifferentApp');
  assert.ok(!still.localWorkstationEnabled);
  fs.rmSync(tmp, { recursive: true, force: true });
});

console.log('');
console.log(`Combined mode tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
