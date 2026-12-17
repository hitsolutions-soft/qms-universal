/**
 * HitzQMS Universal Version 2.0.3 Windows NSIS installer build.
 * Acquires build lock, runs preflight checks, builds frontend, runs electron-builder,
 * verifies HitzQMS-Setup-v2.0.3-x64.exe artifact, writes manifest, and releases lock.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const lockPath = path.join(root, 'scratch', 'universal-build.lock');
const outDir = path.join(root, 'dist-installer-v2');
const expectedName = 'HitzQMS-Setup-v2.0.3-x64.exe';
const FORBIDDEN_PESHAWAR_REF = 'gyfhbulsjpzbretqykjy';

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function acquireLock() {
  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(lockPath)) {
    let existing = {};
    try {
      existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch (_) {}
    if (existing.pid && pidAlive(existing.pid) && existing.pid !== process.pid) {
      die(
        `Build locked by pid=${existing.pid} since ${existing.startedAt || '?'}. ` +
          `Wait for it to finish or delete only if stale: ${lockPath}`
      );
    }
  }
  fs.writeFileSync(
    lockPath,
    JSON.stringify(
      {
        pid: process.pid,
        host: os.hostname(),
        startedAt: new Date().toISOString(),
        version: '2.0.3',
        branch: 'universal',
      },
      null,
      2
    )
  );
}

function releaseLock() {
  try {
    if (!fs.existsSync(lockPath)) return;
    const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(lockPath);
  } catch (_) {}
}

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: 'true', GENERATE_SOURCEMAP: 'false' },
    ...opts,
  });
  if (r.status !== 0) die(`Command failed (${r.status}): ${cmd} ${args.join(' ')}`);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

/**
 * Packaging inputs must be real directories inside this project folder. electron-builder silently
 * skips a missing extraResources source, and afterPack fails late on junctioned node_modules, so
 * an absent updater publish or a symlinked dependency tree would otherwise ship an incomplete installer.
 */
function preflightPackagingInputs() {
  const realRoot = fs.realpathSync(root);
  console.log(`Building from project folder: ${realRoot}`);

  const realDirs = [
    'node_modules',
    'backend/node_modules',
    'frontend/node_modules',
    'installer/postgresql/pgsql',
    'installer/updater/bin/win-x64'
  ];
  for (const rel of realDirs) {
    const p = path.join(root, rel);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (_) {
      die(`Packaging input missing: ${rel}`);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      die(`Packaging input must be a real directory, not a symlink/junction: ${rel}`);
    }
    const real = fs.realpathSync(p);
    if (path.relative(realRoot, real).startsWith('..')) {
      die(`Packaging input resolves outside the project folder: ${rel} -> ${real}`);
    }
  }

  const requiredFiles = [
    'backend/node_modules/express/package.json',
    'backend/node_modules/pg/package.json',
    'installer/postgresql/pgsql/bin/postgres.exe',
    'installer/postgresql/pgsql/bin/initdb.exe',
    'installer/postgresql/pgsql/bin/pg_ctl.exe',
    // backup-before-upgrade.ps1: pg_dump, and pg_controldata for the clean-shutdown check
    'installer/postgresql/pgsql/bin/pg_dump.exe',
    'installer/postgresql/pgsql/bin/pg_controldata.exe',
    // install-pg.ps1 dot-sources lahore-port.ps1; the orchestrator needs migrate-legacy-v1.ps1 for v1 servers
    'installer/postgresql/lahore-port.ps1',
    'installer/postgresql/backup-before-upgrade.ps1',
    'installer/postgresql/migrate-legacy-v1.ps1',
    'installer/backend/start-backend-service.bat',
    'installer/backend/install-backend-service.ps1',
    'installer/updater/bin/win-x64/HitzQMS.Updater.Service.exe',
    'installer/updater/bin/win-x64/HitzQMS.Updater.Service.dll',
    'installer/updater/bin/win-x64/HitzQMS.Updater.Service.deps.json',
    'installer/updater/bin/win-x64/HitzQMS.Updater.Service.runtimeconfig.json',
    'installer/updater/install-updater-service.ps1'
  ];
  const missing = requiredFiles.filter((rel) => !fs.existsSync(path.join(root, rel)));
  if (missing.length) {
    die(
      `Packaging inputs missing:\n  ${missing.join('\n  ')}\n` +
      'Publish the updater first: dotnet publish updater/src/HitzQMS.Updater.Service/HitzQMS.Updater.Service.csproj ' +
      '--configuration Release --runtime win-x64 --self-contained true -p:PublishSingleFile=false --output installer/updater/bin/win-x64'
    );
  }

  for (const top of ['node_modules', 'backend/node_modules']) {
    const dir = path.join(root, top);
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.lstatSync(p).isSymbolicLink()) {
        die(`Packaging input contains a symlinked dependency: ${top}/${name}`);
      }
    }
  }
}

function preflight() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'queue-management-system') die(`package.json name must be queue-management-system (got ${pkg.name})`);
  if (pkg.version !== '2.0.3') die('package.json version must be 2.0.3');
  if (pkg.qmsBranch !== 'universal') die(`package.json qmsBranch must be universal (got ${pkg.qmsBranch})`);
  if (!pkg.build || pkg.build.appId !== 'com.hitzqms.universal') {
    die(`package.json build.appId must be com.hitzqms.universal (got ${pkg.build && pkg.build.appId})`);
  }
  if ((pkg.build.directories || {}).output !== 'dist-installer-v2') {
    die('package.json build.directories.output must be dist-installer-v2');
  }
  const artifact = (pkg.build.nsis && pkg.build.nsis.artifactName) || '';
  if (artifact !== 'HitzQMS-Setup-v${version}-x64.${ext}') {
    die(`nsis.artifactName must be HitzQMS-Setup-v\${version}-x64.\${ext} (got ${artifact})`);
  }
  const shortcut = (pkg.build.nsis && pkg.build.nsis.shortcutName) || '';
  if (/Lahore|Peshawar|IBCC/i.test(shortcut) || shortcut !== 'HitzQMS') {
    die(`nsis.shortcutName must be HitzQMS (got ${shortcut})`);
  }
  if (/Lahore|Peshawar|IBCC/i.test(pkg.description || '')) {
    die(`package.json description must be universal (got ${pkg.description})`);
  }

  const hooks = fs.readFileSync(path.join(root, 'installer', 'nsis', 'installer-hooks.nsh'), 'utf8');
  if (!hooks.includes('$APPDATA\\HitzQMS') || !hooks.includes('com.hitzqms.universal')) {
    die('installer-hooks.nsh must target universal $APPDATA\\HitzQMS and com.hitzqms.universal');
  }
  if (/IBCC|Lahore|HospitalQMS-IBCC/i.test(hooks)) {
    die('installer-hooks.nsh still contains Lahore/IBCC-specific references');
  }

  const orch = fs.readFileSync(path.join(root, 'installer', 'nsis', 'install-orchestrator.ps1'), 'utf8');
  if (!orch.includes('C:\\ProgramData\\HitzQMS') || !orch.includes('HitzQMS-PostgreSQL') || !orch.includes('HitzQMS-Backend')) {
    die('install-orchestrator.ps1 must use universal C:\\ProgramData\\HitzQMS, HitzQMS-PostgreSQL, and HitzQMS-Backend');
  }
  if (/IBCC|Lahore|HospitalQMS-IBCC/i.test(orch)) {
    die('install-orchestrator.ps1 still contains Lahore/IBCC-specific references');
  }

  const pgInstall = fs.readFileSync(path.join(root, 'installer', 'postgresql', 'install-pg.ps1'), 'utf8');
  if (!pgInstall.includes('C:\\ProgramData\\HitzQMS\\pgdata') || !pgInstall.includes('HitzQMS-PostgreSQL')) {
    die('install-pg.ps1 defaults must target C:\\ProgramData\\HitzQMS\\pgdata and HitzQMS-PostgreSQL');
  }
  if (/HospitalQMS-IBCC-Lahore|IBCC Lahore/i.test(pgInstall)) {
    die('install-pg.ps1 still contains Lahore/IBCC-specific references');
  }

  const backendInstall = fs.readFileSync(path.join(root, 'installer', 'backend', 'install-backend-service.ps1'), 'utf8');
  if (!backendInstall.includes('HitzQMS-Backend') || /HospitalQMS-IBCC-Lahore|IBCC Lahore/i.test(backendInstall)) {
    die('install-backend-service.ps1 must use universal HitzQMS-Backend and contain no Lahore/IBCC references');
  }

  const startBat = fs.readFileSync(path.join(root, 'installer', 'backend', 'start-backend-service.bat'), 'utf8');
  if (
    !startBat.includes('C:\\ProgramData\\HitzQMS') ||
    !startBat.includes('QMS_UNIVERSAL_PRODUCT=1') ||
    /HospitalQMS-IBCC-Lahore|ibcc-lahore|QMS_LAHORE_PRODUCT=[^\s"]/i.test(startBat)
  ) {
    die('start-backend-service.bat must use universal C:\\ProgramData\\HitzQMS and contain no Lahore references');
  }

  const blob = JSON.stringify(pkg) + hooks + orch;
  if (blob.toLowerCase().includes(FORBIDDEN_PESHAWAR_REF)) {
    die('Forbidden branch Supabase project ref present in build inputs');
  }

  preflightPackagingInputs();

  console.log('QMS Universal build preflight OK');
  return pkg;
}

process.on('exit', releaseLock);
process.on('SIGINT', () => {
  releaseLock();
  process.exit(130);
});
process.on('SIGTERM', () => {
  releaseLock();
  process.exit(143);
});

acquireLock();
preflight();

let ebOutDir = outDir;
let tempStageDir = null;
if (fs.existsSync(outDir)) {
  const probe = path.join(outDir, '.write-probe');
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    die(`dist-installer-v2 is locked/unwritable (${e.message}). Close other builds and retry.`);
  }
  for (const name of ['builder-effective-config.yaml', 'builder-debug.yml']) {
    const p = path.join(outDir, name);
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      die(`Could not clear stale ${name}: ${e.message}.`);
    }
  }
  for (const name of ['win-unpacked', 'win-unpacked.tmp']) {
    const p = path.join(outDir, name);
    if (fs.existsSync(p)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch (_) {
        if (name === 'win-unpacked') {
          tempStageDir = path.join(os.tmpdir(), `hitzqms-nsis-stage-${process.pid}`);
          fs.mkdirSync(tempStageDir, { recursive: true });
          ebOutDir = tempStageDir;
          console.warn(`Warning: ${p} is locked by host process; staging build cleanly in ${tempStageDir}.`);
        } else {
          console.warn(`Warning: could not remove leftover ${p} (locked by host process); continuing.`);
        }
      }
    }
  }
} else {
  fs.mkdirSync(outDir, { recursive: true });
}

run('npm', ['run', 'build:frontend']);
const electronDistDir = path.join(root, 'node_modules', 'electron', 'dist');
const ebArgs = ['electron-builder', '--win', 'nsis'];
if (fs.existsSync(path.join(electronDistDir, 'electron.exe'))) {
  ebArgs.push('-c.electronDist=node_modules/electron/dist');
}
if (ebOutDir !== outDir) {
  ebArgs.push(`-c.directories.output=${ebOutDir}`);
}
run('npx', ebArgs);

if (ebOutDir !== outDir) {
  for (const f of fs.readdirSync(ebOutDir)) {
    if (f === 'win-unpacked' || f === 'win-unpacked.tmp' || f.endsWith('.nsis.7z')) continue;
    const src = path.join(ebOutDir, f);
    const dst = path.join(outDir, f);
    if (fs.statSync(src).isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
  console.log(`Copied built artifacts from ${ebOutDir} -> ${outDir}`);
}

const artifact = path.join(outDir, expectedName);
if (!fs.existsSync(artifact)) {
  die(`Expected artifact missing: ${artifact}`);
}

const st = fs.statSync(artifact);
const digest = sha256File(artifact);
const manifest = {
  product: 'HitzQMS',
  packageName: 'queue-management-system',
  version: '2.0.3',
  displayVersion: 'Version 2',
  branch: 'universal',
  appId: 'com.hitzqms.universal',
  programData: 'HitzQMS',
  serviceName: 'HitzQMS-PostgreSQL',
  backendTaskName: 'HitzQMS-Backend',
  artifact: expectedName,
  path: artifact,
  sizeBytes: st.size,
  mtime: st.mtime.toISOString(),
  sha256: digest,
  builtAt: new Date().toISOString(),
  host: os.hostname(),
};
fs.writeFileSync(path.join(outDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2));
const clientToolsDir = path.join(root, 'scripts', 'client-tools');
if (fs.existsSync(clientToolsDir)) {
  fs.writeFileSync(path.join(clientToolsDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2));
}

console.log('BUILD OK');
console.log(JSON.stringify(manifest, null, 2));
releaseLock();
