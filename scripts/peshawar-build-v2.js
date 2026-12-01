/**
 * Exclusive Version 2.0.0 universal installer build.
 * Acquires build lock, runs electron-builder, verifies artifact, releases lock.
 * Does NOT touch C:\ProgramData\HospitalQMS production databases.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const lockPath = path.join(root, 'scratch', 'peshawar-build.lock');
const outDir = path.join(root, 'dist-installer-v2');
const expectedName = 'HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe';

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
  try {
    const session = path.join(root, 'scratch', 'peshawar-build-session.lock');
    if (fs.existsSync(session)) fs.unlinkSync(session);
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

const pre = spawnSync(process.execPath, [path.join(root, 'scripts', 'peshawar-build-preflight.js')], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, QMS_BUILD_V2_LOCK_PID: String(process.pid) },
});
if (pre.status !== 0) die('Preflight failed');

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (pkg.version !== '2.0.0' || (pkg.build.directories || {}).output !== 'dist-installer-v2') {
  die('package.json must be version 2.0.0 with output dist-installer-v2');
}

// Prefer artifactName that includes "v" prefix as required by release brief.
if (!pkg.build.nsis) pkg.build.nsis = {};
const desiredArtifact = 'HitzQMS-IBCC-Peshawar-Setup-v${version}-x64.${ext}';
if (pkg.build.nsis.artifactName !== desiredArtifact) {
  pkg.build.nsis.artifactName = desiredArtifact;
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log('Updated nsis.artifactName to', desiredArtifact);
}

// Clean only V2 output staging (preserve dist-installer v1 artifacts).
if (fs.existsSync(outDir)) {
  // Detect locked NSIS files
  const probe = path.join(outDir, '.write-probe');
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    die(`dist-installer-v2 is locked/unwritable (${e.message}). Close other builds and retry.`);
  }
  // Remove previous win-unpacked / builder-effective-config to avoid stale package.
  for (const name of ['win-unpacked', 'builder-effective-config.yaml', 'builder-debug.yml']) {
    const p = path.join(outDir, name);
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      die(`Could not clear stale ${name}: ${e.message}. Do not kill unrelated processes; close the locking app.`);
    }
  }
} else {
  fs.mkdirSync(outDir, { recursive: true });
}

run('npm', ['run', 'build:frontend']);
run('npx', ['electron-builder', '--win', 'nsis']);

const artifact = path.join(outDir, expectedName);
if (!fs.existsSync(artifact)) {
  // Fallback: any Setup exe for 2.0.0
  const candidates = fs
    .readdirSync(outDir)
    .filter((f) => /^HitzQMS-IBCC-Peshawar-Setup.*2\.0\.0.*\.exe$/i.test(f));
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
  product: 'HitzQMS — IBCC Peshawar',
  version: '2.0.0',
  displayVersion: 'Version 2',
  artifact: expectedName,
  path: artifact,
  sizeBytes: st.size,
  mtime: st.mtime.toISOString(),
  sha256: digest,
  builtAt: new Date().toISOString(),
  host: os.hostname(),
};
fs.writeFileSync(path.join(outDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2));
fs.writeFileSync(
  path.join(root, 'scripts', 'client-tools', 'release-manifest.json'),
  JSON.stringify(manifest, null, 2)
);

console.log('BUILD OK');
console.log(JSON.stringify(manifest, null, 2));
releaseLock();
