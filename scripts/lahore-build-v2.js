/**
 * IBCC Lahore Version 2.0.0 universal installer build.
 * Acquires build lock, runs electron-builder, verifies Lahore artifact, releases lock.
 * Never touches C:\ProgramData\HospitalQMS (Branch 1 / Peshawar).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const lockPath = path.join(root, 'scratch', 'lahore-build.lock');
const outDir = path.join(root, 'dist-installer-v2');
const expectedName = 'HitzQMS-IBCC-Lahore-Setup-v2.0.0-x64.exe';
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
        version: '2.0.0',
        branch: 'ibcc-lahore',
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

function preflight() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.version !== '2.0.0') die('package.json version must be 2.0.0');
  if (pkg.qmsBranch !== 'ibcc-lahore') die('package.json qmsBranch must be ibcc-lahore');
  if (!pkg.build || pkg.build.appId !== 'com.hitzqms.ibcc.lahore') {
    die('package.json build.appId must be com.hitzqms.ibcc.lahore');
  }
  if ((pkg.build.directories || {}).output !== 'dist-installer-v2') {
    die('package.json build.directories.output must be dist-installer-v2');
  }
  const artifact = (pkg.build.nsis && pkg.build.nsis.artifactName) || '';
  if (!/Lahore/i.test(artifact)) die(`nsis.artifactName must include Lahore: ${artifact}`);
  if (/Peshawar/i.test(artifact)) die('nsis.artifactName must not include Peshawar');

  const hooks = fs.readFileSync(path.join(root, 'installer', 'nsis', 'installer-hooks.nsh'), 'utf8');
  if (!hooks.includes('HospitalQMS-IBCC-Lahore')) {
    die('installer-hooks.nsh must target HospitalQMS-IBCC-Lahore');
  }
  if (/ProgramData\\HospitalQMS(?!-IBCC-Lahore)/.test(hooks) || /\$APPDATA\\HospitalQMS(?!-IBCC-Lahore)/.test(hooks)) {
    die('installer-hooks.nsh still references Branch 1 ProgramData\\HospitalQMS');
  }
  if (!hooks.includes('com.hitzqms.ibcc.lahore')) {
    die('installer-hooks.nsh must use appId com.hitzqms.ibcc.lahore');
  }

  // Orchestrator/PG/backend must also use Lahore ProgramData (NSIS alone is not enough)
  const orch = fs.readFileSync(path.join(root, 'installer', 'nsis', 'install-orchestrator.ps1'), 'utf8');
  if (!orch.includes('HospitalQMS-IBCC-Lahore') || !orch.includes('HospitalQMS-IBCC-Lahore-PostgreSQL')) {
    die('install-orchestrator.ps1 must use Lahore ProgramData and PostgreSQL service name');
  }
  if (/ProgramData\\HospitalQMS(?!-IBCC-Lahore)/.test(orch)) {
    die('install-orchestrator.ps1 still references Branch 1 ProgramData\\HospitalQMS');
  }
  const pgInstall = fs.readFileSync(path.join(root, 'installer', 'postgresql', 'install-pg.ps1'), 'utf8');
  if (!pgInstall.includes('HospitalQMS-IBCC-Lahore\\pgdata')) {
    die('install-pg.ps1 default DataDir must be HospitalQMS-IBCC-Lahore\\pgdata');
  }
  if (pgInstall.includes('ServiceName = "HospitalQMS-PostgreSQL"')) {
    die('install-pg.ps1 must not default to Branch 1 HospitalQMS-PostgreSQL service');
  }

  const blob = JSON.stringify(pkg) + hooks;
  if (blob.toLowerCase().includes(FORBIDDEN_PESHAWAR_REF)) {
    die('Forbidden Peshawar Supabase project ref present in build inputs');
  }

  // Bat wrappers must not be the install path
  if (fs.existsSync(path.join(root, 'SETUP_LAHORE.bat'))) {
    die('SETUP_LAHORE.bat must not exist — use in-app InitialSetup / packaged installer');
  }

  console.log('Lahore build preflight OK');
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
const pkg = preflight();

const desiredArtifact = 'HitzQMS-IBCC-Lahore-Setup-v${version}-x64.${ext}';
if (!pkg.build.nsis) pkg.build.nsis = {};
if (pkg.build.nsis.artifactName !== desiredArtifact) {
  pkg.build.nsis.artifactName = desiredArtifact;
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log('Updated nsis.artifactName to', desiredArtifact);
}

if (fs.existsSync(outDir)) {
  const probe = path.join(outDir, '.write-probe');
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    die(`dist-installer-v2 is locked/unwritable (${e.message}). Close other builds and retry.`);
  }
  for (const name of ['win-unpacked', 'builder-effective-config.yaml', 'builder-debug.yml']) {
    const p = path.join(outDir, name);
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      die(`Could not clear stale ${name}: ${e.message}.`);
    }
  }
} else {
  fs.mkdirSync(outDir, { recursive: true });
}

run('npm', ['run', 'build:frontend']);
run('npx', ['electron-builder', '--win', 'nsis']);

const artifact = path.join(outDir, expectedName);
if (!fs.existsSync(artifact)) {
  const candidates = fs
    .readdirSync(outDir)
    .filter((f) => /^HitzQMS-IBCC-Lahore-Setup.*2\.0\.0.*\.exe$/i.test(f));
  if (!candidates.length) die(`Expected artifact missing: ${artifact}`);
  const alt = path.join(outDir, candidates[0]);
  if (path.basename(alt) !== expectedName) {
    fs.copyFileSync(alt, artifact);
    console.log(`Promoted ${candidates[0]} → ${expectedName}`);
  }
}

const st = fs.statSync(artifact);
const digest = sha256File(artifact);
const manifest = {
  product: 'HitzQMS — IBCC Lahore',
  version: '2.0.0',
  displayVersion: 'Version 2',
  branch: 'ibcc-lahore',
  appId: 'com.hitzqms.ibcc.lahore',
  programData: 'HospitalQMS-IBCC-Lahore',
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
