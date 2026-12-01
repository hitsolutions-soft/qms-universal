/**
 * Static packaging / role-model checks for the Peshawar UNIFIED installer.
 * Does not install software or touch ProgramData / production databases.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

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

run('package.json exposes dist:unified and Setup artifact name', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.scripts['dist:unified'], 'dist:unified script missing');
  assert.strictEqual(pkg.scripts['dist:unified'], pkg.scripts.dist);
  assert.ok(
    pkg.build.nsis.artifactName.includes('HitzQMS-IBCC-Peshawar-Setup-'),
    `unexpected artifactName: ${pkg.build.nsis.artifactName}`
  );
});

run('NSIS hooks offer Main Server and Workstation roles without separate client package requirement', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('QmsShowInstallMode'));
  assert.ok(nsh.includes('Fresh Main Server'));
  assert.ok(nsh.includes('Upgrade Existing Main Server'));
  assert.ok(nsh.includes('Main Server + Local Workstation'));
  assert.ok(nsh.includes('Install Workstation'));
  assert.ok(nsh.includes('Repair Existing Installation'));
  assert.ok(nsh.includes('installation-mode.txt'));
  assert.ok(nsh.includes('install-orchestrator.ps1'), 'V2 staged orchestrator required');
  // Must NOT hard-abort solely because qms-runtime.json exists
  assert.ok(!nsh.includes('This IBCC Peshawar installer is for a fresh PC'));
  assert.ok(nsh.includes('Refusing Fresh Main Server'));
  // Remote workstation conversion on a pgdata host remains blocked; combined mode is the supported path.
  assert.ok(nsh.includes('Installing remote Workstation mode here is blocked') || nsh.includes('Refusing Workstation install'));
  const orch = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(orch.includes('backup-before-upgrade.ps1'));
  assert.ok(orch.includes('InstallRole') && orch.includes('client'), 'orchestrator must support workstation/client role');
});

run('main.js separates installationMode from deviceRole', () => {
  const src = read('main.js');
  assert.ok(src.includes('WORKSTATION_DEVICE_ROLES'));
  assert.ok(src.includes('installationMode'));
  assert.ok(src.includes('normalizeDeviceRole'));
  assert.ok(src.includes('readInstallerInstallationMode'));
  // Must not coerce granular roles back to client blindly
  assert.ok(src.includes('Preserve granular workstation roles') || src.includes('never coerce'));
  assert.ok(src.includes('Preserve functional workstation role'));
});

run('db-error connection wizard preserves functional deviceRole', () => {
  const src = read('db-error.html');
  assert.ok(src.includes("installationMode: 'client'"));
  assert.ok(src.includes('preservedRole'));
  assert.ok(!/saveConfig\(\{\s*deviceRole:\s*'client'/.test(src), 'must not hardcode deviceRole client on save');
});

run('InitialSetup exposes all device roles', () => {
  const src = read('frontend/src/components/InitialSetup.js');
  for (const role of ['server', 'reception', 'counter', 'dispenser', 'waiting', 'department']) {
    assert.ok(src.includes(`id: '${role}'`), `missing role ${role}`);
  }
  assert.ok(src.includes('workstationService'));
  assert.ok(src.includes('pairingCode'));
});

run('workstation registration API and migration exist', () => {
  assert.ok(fs.existsSync(path.join(root, 'backend/routes/workstations.js')));
  assert.ok(fs.existsSync(path.join(root, 'backend/db/migrations/036_registered_workstations.sql')));
  const server = read('backend/server.js');
  assert.ok(server.includes('/api/workstations'));
  const mig = read('backend/db/migrations/036_registered_workstations.sql');
  assert.ok(mig.includes('registered_workstations'));
  assert.ok(mig.includes('workstation_pairing_codes'));
});

run('ConnectionCenter manages registered workstations', () => {
  const src = read('frontend/src/components/ConnectionCenter.js');
  assert.ok(src.includes('Registered Workstations'));
  assert.ok(src.includes('Issue pairing code'));
  assert.ok(src.includes('workstationService'));
});

run('dispenser print routing supports local Electron preference', () => {
  const src = read('frontend/src/utils/printRouting.js');
  assert.ok(src.includes('preferElectronLocal'));
  assert.ok(src.includes('ELECTRON_LOCAL'));
});

run('unified deliverable is not the Client-only artifact name', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(!pkg.build.nsis.artifactName.includes('-Client-'));
  const clientYml = read('electron-builder.client.yml');
  assert.ok(clientYml.includes('HitzQMS-IBCC-Peshawar-Client-'));
  // Client yml may remain for legacy/internal use but is not the acceptance deliverable.
});

run('universal installer packages and provisions FFmpeg/FFprobe for Main Server only', () => {
  const pkg = JSON.parse(read('package.json'));
  const extra = JSON.stringify(pkg.build.extraResources || []);
  assert.ok(extra.includes('installer/video-tools'), 'extraResources must include installer/video-tools');
  assert.ok(extra.includes('video-tools'), 'extraResources target video-tools');
  assert.ok(fs.existsSync(path.join(root, 'installer/video-tools/ffmpeg.exe')));
  assert.ok(fs.existsSync(path.join(root, 'installer/video-tools/ffprobe.exe')));
  assert.ok(fs.existsSync(path.join(root, 'installer/video-tools/LICENSE.txt')));
  assert.ok(fs.existsSync(path.join(root, 'installer/video-tools/NOTICE.md')));
  assert.ok(fs.existsSync(path.join(root, 'installer/video-tools/SOURCE_OFFER.txt')));
  assert.ok(fs.existsSync(path.join(root, 'installer/video-tools/provision-video-tools.ps1')));
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('install-orchestrator.ps1'), 'V2 NSIS must invoke orchestrator');
  const orch = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(orch.includes('provision-video-tools.ps1'), 'orchestrator must provision video tools on server path');
  assert.ok(orch.includes('FFmpeg') || orch.includes('video-tools'));
  // Client role exits before video tools stage
  assert.ok(orch.includes("InstallRole -eq 'client'") || orch.includes('InstallRole -eq \'client\''));
  assert.ok(orch.includes('Workstation configuration complete') || orch.includes('no local PostgreSQL'));
});

run('workstation repair BAT exists with interactive menu and helper', () => {
  assert.ok(fs.existsSync(path.join(root, 'scripts/client-tools/HitzQMS_Workstation_Repair.bat')));
  assert.ok(fs.existsSync(path.join(root, 'scripts/client-tools/HitzQMS_Workstation_Repair.ps1')));
  const bat = read('scripts/client-tools/HitzQMS_Workstation_Repair.bat');
  assert.ok(bat.includes('HITZQMS WORKSTATION MAINTENANCE'));
  assert.ok(bat.includes('Check Video Processing Availability on Main Server'));
  const ps1 = read('scripts/client-tools/HitzQMS_Workstation_Repair.ps1');
  assert.ok(ps1.includes('/api/media/tools-status'));
  assert.ok(ps1.includes('/api/health'));
  assert.ok(ps1.includes('socket.io'));
  assert.ok(ps1.includes('49d533d3-ae00-5dfe-befb-40bd93b6479b'));
  assert.ok(ps1.includes('pgdata') === false || /do not|must not|never|read-only/i.test(ps1));
});

console.log('');
console.log(`Unified installer checks: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
