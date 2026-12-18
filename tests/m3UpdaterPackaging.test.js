'use strict';

/**
 * M3 Packaging, extraResources, NSIS Integration & GitHub Actions Contract Verification Tests.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL  ${name}\n  ${err.message}`);
    process.exitCode = 1;
  }
}

test('package.json extraResources defines exact mappings for win-x64 updater, provisioning scripts, and prod template', () => {
  const pkg = JSON.parse(read('package.json'));
  const extras = pkg.build.extraResources || [];

  const updaterBin = extras.find((e) => e.from === 'installer/updater/bin/win-x64' && e.to === 'updater');
  assert.ok(updaterBin, 'Missing extraResources mapping: installer/updater/bin/win-x64 -> updater');
  assert.ok(updaterBin.filter.includes('!**/*.pdb'), 'Debug symbols must be excluded from updater bundle');
  assert.ok(updaterBin.filter.includes('!**/*.dpapi'), 'DPAPI files must never be bundled in installer');
  assert.ok(updaterBin.filter.includes('!**/*.key'), 'Key files must never be bundled in installer');

  const updaterScripts = extras.find((e) => e.from === 'installer/updater' && e.to === 'installer/updater');
  assert.ok(updaterScripts, 'Missing extraResources mapping: installer/updater -> installer/updater');
  assert.ok(updaterScripts.filter.includes('*.ps1'), 'Updater scripts filter must include *.ps1');

  const updaterTemplate = extras.find((e) => e.from === 'updater/config' && e.to === 'updater/config');
  assert.ok(updaterTemplate, 'Missing extraResources mapping: updater/config -> updater/config');
  assert.ok(
    updaterTemplate.filter.includes('updater-config.production.template.json'),
    'Production config template must be explicitly mapped',
  );

  // Ensure existing extraResources (pgsql, installer/postgresql, installer/backend, video-tools) are preserved.
  assert.ok(extras.some((e) => e.to === 'pgsql'), 'Existing pgsql extraResource must be preserved');
  assert.ok(extras.some((e) => e.to === 'installer/postgresql'), 'Existing postgresql scripts must be preserved');
  assert.ok(extras.some((e) => e.to === 'installer/backend'), 'Existing backend scripts must be preserved');
  assert.ok(extras.some((e) => e.to === 'video-tools'), 'Existing video-tools must be preserved');

  // Ensure updater source & workflows are excluded from resources/app.
  assert.ok(pkg.build.files.includes('!updater/**/*'), 'updater source tree must be excluded from resources/app');
  assert.ok(pkg.build.files.includes('!.github/**/*'), '.github workflows must be excluded from resources/app');
});

test('NSIS hooks, orchestrator Stage 12, and updater scripts preserve universal naming and data isolation', () => {
  const hooks = read('installer/nsis/installer-hooks.nsh');
  const updaterHooks = read('installer/nsis/updater-hooks.nsh');
  const orchestrator = read('installer/nsis/install-orchestrator.ps1');
  const installUpdater = read('installer/updater/install-updater-service.ps1');
  const uninstallUpdater = read('installer/updater/uninstall-updater-service.ps1');

  assert.ok(hooks.includes('!include "updater-hooks.nsh"'), 'installer-hooks.nsh must include updater-hooks.nsh');
  assert.ok(hooks.includes('!insertmacro QmsUninstallUpdaterService'), 'customUnInstall must unregister HitzQMS-Updater');
  assert.ok(orchestrator.includes('Stage 12: Independent Remote Updater Service (HitzQMS-Updater)'));
  assert.ok(installUpdater.includes('LocalSystem'), 'Updater service must run under NT AUTHORITY\\SYSTEM');
  assert.ok(installUpdater.includes('updater-config.production.template.json'), 'Updater script must copy production config template');
  assert.ok(installUpdater.includes('QMS_DISABLE_CLOUD_SYNC'), 'Updater script must document independence from cloud sync');
  assert.ok(!uninstallUpdater.includes('Remove-Item'), 'Uninstaller must preserve C:\\ProgramData\\HitzQMS\\updater vault and logs');

  for (const [label, src] of [
    ['installer-hooks.nsh', hooks],
    ['updater-hooks.nsh', updaterHooks],
    ['install-orchestrator.ps1', orchestrator],
    ['install-updater-service.ps1', installUpdater],
  ]) {
    assert.ok(!/IBCC|Lahore|HospitalQMS-IBCC/i.test(src), `${label} must remain strictly universal`);
  }
});

test('GitHub Actions workflows enforce windows-latest, win-x64 self-contained publish, staging isolation, and no push deploy', () => {
  const ci = read('.github/workflows/qms-ci.yml');
  const staging = read('.github/workflows/qms-staging-packaging.yml');
  const release = read('.github/workflows/qms-release-pipeline.yml');

  assert.ok(ci.includes('runs-on: windows-latest'));
  assert.ok(ci.includes('--runtime win-x64') && ci.includes('--self-contained true'));
  assert.ok(ci.includes('edgeFunctionsIntegration.test.js'));
  assert.ok(ci.includes('m3UpdaterPackaging.test.js'));

  assert.ok(staging.includes('workflow_dispatch:'));
  assert.ok(!staging.includes('\n  push:'), 'Staging packaging must not auto-trigger on push');
  assert.ok(staging.includes('environment: release-staging'));
  assert.ok(staging.includes('StartsWith("staging-")'), 'Staging workflow must reject production key IDs');
  assert.ok(staging.includes('resources/updater/HitzQMS.Updater.Service.exe'));
  assert.ok(staging.includes('resources/updater/config/updater-config.production.template.json'));

  assert.ok(release.includes('workflow_dispatch:'));
  assert.ok(!release.includes('\n  push:'), 'Release pipeline must never auto-install on push');
  assert.ok(release.includes('environment: release-pilot'));
  assert.ok(release.includes('environment: release-stable'));
  // Delivery is GitHub Releases: a signed manifest per channel, published as a pre-release,
  // and promoted to stable only through the approval-gated release-stable environment.
  assert.ok(release.includes('gh release create') && release.includes('--prerelease'));
  assert.ok(release.includes('gh release edit') && release.includes('--prerelease=false'));
  assert.ok(release.includes('foreach ($channel in @("pilot", "stable"))'), 'Both channel manifests must be signed');
  assert.ok(release.includes('for c in pilot stable'), 'Publishing must check both channel manifests are present');
  assert.ok(release.includes('release-manifest.stable.json'), 'Promotion must check the stable manifest is present');
  assert.ok(!release.includes('UPDATER_PUBLISHER_TOKEN'), 'No Supabase publisher credentials in the release pipeline');
});

console.log(`\nM3 packaging contract tests: ${passed} passed, ${process.exitCode ? 'FAILURES DETECTED' : '0 failed'}`);
