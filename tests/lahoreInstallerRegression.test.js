'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

const main = read('main.js');
const mainHook = read('installer/nsis/installer-hooks.nsh');
const clientHook = read('installer/nsis/client-installer-hooks.nsh');
const orchestrator = read('installer/nsis/install-orchestrator.ps1');
const installPg = read('installer/postgresql/install-pg.ps1');
const backupBeforeUpgrade = read('installer/postgresql/backup-before-upgrade.ps1');
const backendInstaller = read('installer/backend/install-backend-service.ps1');
const backendUninstaller = read('installer/backend/uninstall-backend-service.ps1');
const endpoint = read('installer/backend/qms-endpoint.ps1');
const videoTools = read('installer/video-tools/provision-video-tools.ps1');
const clientHookCode = clientHook.replace(/^[ \t]*;.*/gm, '');

assert.match(mainHook, /\$\{If\}\s+\$\{FileExists\}/, 'main NSIS hook must use structured file checks');
assert.doesNotMatch(mainHook, /\bIfFileExists\b/, 'main NSIS hook must not use fragile relative file jumps');
assert.doesNotMatch(clientHookCode, /\bIfFileExists\b/, 'client NSIS hook must not use fragile relative file jumps');
assert.doesNotMatch(clientHookCode, /IfFileExists[^\r\n]*\+[0-9]+/, 'client NSIS hook must not jump by relative offsets');

assert.match(installPg, /\$script:RequestedPgBinDir\s*=\s*\[string\]\$PgBinDir/);
assert.match(installPg, /\$script:PgBinDir\s*=\s*\$script:RequestedPgBinDir/);
assert.doesNotMatch(installPg, /\$PgBinDir\s*=\s*['"]['"]\s*(?:#.*)?$/m, 'install-pg must not clear the caller supplied binary path');

assert.match(orchestrator, /System\.Diagnostics\.ProcessStartInfo/);
assert.match(orchestrator, /ConvertTo-WindowsProcessArgument/);
assert.doesNotMatch(orchestrator, /Start-Process\s+-FilePath\s+\$FilePath\s+-ArgumentList/);
assert.match(orchestrator, /'-RuntimeJsonPath',\(Join-Path \$script:LahoreProgramData 'qms-runtime\.json'\)/);
assert.match(orchestrator, /'-LogDir',\$script:LahoreProgramData/);
assert.match(orchestrator, /'-ProgramDataDir',\$script:LahoreProgramData/);
assert.match(videoTools, /\[string\]\$RuntimeJsonPath\s*=\s*'C:\\ProgramData\\HospitalQMS-IBCC-Lahore\\qms-runtime\.json'/);
assert.match(videoTools, /\[string\]\$LogDir\s*=\s*'C:\\ProgramData\\HospitalQMS-IBCC-Lahore'/);
assert.match(backupBeforeUpgrade, /\[string\]\$ProgramDataDir\s*=\s*"C:\\ProgramData\\HospitalQMS-IBCC-Lahore"/);

assert.match(endpoint, /\$map\['serverUrl'\]\s*=\s*"http:\/\/127\.0\.0\.1:\$HttpPort"/);
assert.match(endpoint, /Write-QmsUtf8NoBom\s+-Path\s+\$RuntimePath\s+-Content\s+\$json/);
assert.doesNotMatch(endpoint, /Move-Item\s+-Force\s+-Path\s+\$tmp\s+-Destination\s+\$RuntimePath/,
  'Lahore runtime updates must preserve the installer-granted file ACL');
assert.match(main, /function buildQmsServerUrl\(/);
assert.match(main, /const configuredDefaultPort[\s\S]*isLahoreProduct\(\)/);
assert.match(main, /Target server URL for renderer/);

assert.match(backendInstaller, /if \(\$TaskName -ne 'HospitalQMS-IBCC-Lahore-Backend'\)/);
assert.match(backendInstaller, /HitzQMS IBCC Lahore Backend\*/);
assert.match(backendInstaller, /HitzQMS IBCC Lahore LAN Discovery\*/);
assert.doesNotMatch(backendInstaller, /Remove-NetFirewallRule\s+-DisplayName\s+"Hospital QMS/);
assert.match(backendUninstaller, /Remove-NetFirewallRule\s+-DisplayName\s+"HitzQMS IBCC Lahore Backend\*/);
assert.match(backendUninstaller, /Remove-NetFirewallRule\s+-DisplayName\s+"HitzQMS IBCC Lahore LAN Discovery\*/);
assert.doesNotMatch(backendUninstaller, /Remove-NetFirewallRule\s+-DisplayName\s+"Hospital QMS/);

const {
  resolveLahoreInstallationHttpPort,
} = require(path.join(root, 'backend/config/qmsRuntimePaths'));
assert.strictEqual(
  resolveLahoreInstallationHttpPort(5000, { QMS_LAHORE_PRODUCT: '1' }),
  5200,
  'Lahore must reject the shared Branch 1 HTTP port'
);
assert.strictEqual(
  resolveLahoreInstallationHttpPort(5201, { QMS_LAHORE_PRODUCT: '1' }),
  5201,
  'Lahore must preserve an installer-selected bounded port'
);

console.log('Lahore installer regression checks passed.');
