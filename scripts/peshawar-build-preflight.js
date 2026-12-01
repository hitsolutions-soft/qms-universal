/**
 * HitzQMS IBCC Peshawar — build preflight + exclusive build lock (V2).
 * Does not modify C:\ProgramData\HospitalQMS production data.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const root = path.resolve(__dirname, '..');
const required = [
  'main.js',
  'preload.js',
  'db-error.html',
  'backend/server.js',
  'backend/package-lock.json',
  'backend/SumatraPDF-3.4.6-32.exe',
  'backend/dist/puppeteer',
  'backend/audio/ur',
  'frontend/src/App.js',
  'frontend/package-lock.json',
  'installer/postgresql/pgsql/bin/postgres.exe',
  'installer/nsis/installer-hooks.nsh',
  'installer/nsis/install-orchestrator.ps1',
  'installer/nsis/enable-local-workstation.ps1',
  'build/icon.ico',
  'LICENSE',
  'THIRD-PARTY-LICENSES.md',
  'backend/views/login-lockout-settings.html',
  'installer/video-tools/ffmpeg.exe',
  'installer/video-tools/ffprobe.exe',
  'installer/video-tools/LICENSE.txt',
  'installer/video-tools/NOTICE.md',
  'installer/video-tools/SOURCE_OFFER.txt',
  'installer/video-tools/provision-video-tools.ps1',
  'installer/video-tools/avcodec-63.dll',
  'installer/video-tools/avformat-63.dll',
  'installer/video-tools/avutil-61.dll',
  'installer/video-tools/avfilter-12.dll',
  'installer/video-tools/avdevice-63.dll',
  'installer/video-tools/swresample-7.dll',
  'installer/video-tools/swscale-10.dll',
];

let bad = false;
for (const f of required) {
  if (!fs.existsSync(path.join(root, f))) {
    console.error('Missing required build input: ' + f);
    bad = true;
  }
}
for (const dir of ['', 'backend', 'frontend']) {
  for (const f of ['.env', '.env.local', '.env.production', '.env.development']) {
    if (fs.existsSync(path.join(root, dir, f))) {
      console.error('Remove private environment file from this fresh build copy: ' + path.join(dir, f));
      bad = true;
    }
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (pkg.version !== '2.0.0') {
  console.error(`package.json version must be 2.0.0 (found ${pkg.version})`);
  bad = true;
}
if (pkg.displayVersion !== 'Version 2') {
  console.error(`package.json displayVersion must be "Version 2" (found ${pkg.displayVersion})`);
  bad = true;
}
const outDir = pkg.build && pkg.build.directories && pkg.build.directories.output;
if (outDir !== 'dist-installer-v2') {
  console.error(`build.directories.output must be dist-installer-v2 (found ${outDir})`);
  bad = true;
}

/** Exclusive build lock check — owned by scripts/peshawar-build-v2.js during full builds. */
const lockDir = path.join(root, 'scratch');
const lockPath = path.join(lockDir, 'peshawar-build.lock');
function pidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

try {
  if (!fs.existsSync(lockDir)) fs.mkdirSync(lockDir, { recursive: true });
  // When invoked under dist:v2, parent already holds the lock — do not treat it as a conflict.
  const parentOwnsLock = process.env.QMS_BUILD_V2_LOCK_PID && Number(process.env.QMS_BUILD_V2_LOCK_PID) > 0;
  if (fs.existsSync(lockPath) && !parentOwnsLock) {
    let existing = {};
    try {
      existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch (_) {}
    if (existing.pid && pidAlive(existing.pid) && existing.pid !== process.pid) {
      console.error(
        `Another HitzQMS build appears active (pid=${existing.pid}, started=${existing.startedAt || '?'}). ` +
          `Only one build may run at a time. If this is stale, delete: ${lockPath}`
      );
      bad = true;
    } else {
      try {
        fs.unlinkSync(lockPath);
      } catch (_) {}
    }
  }
} catch (e) {
  console.error('Build lock error:', e.message);
  bad = true;
}

if (bad) process.exit(1);
console.log('Build inputs present. Version 2.0.0 → output dist-installer-v2.');
console.log('Main Server installs will provision FFmpeg/FFprobe from installer/video-tools into C:\\QMS-VideoTools.');
console.log('Exclusive build lock is acquired by scripts/peshawar-build-v2.js (dist:v2).');
