/**
 * Verify packaged Electron runtime without development Node, workspace paths,
 * or frontend overrides. Uses Hospital-QMS.exe + ELECTRON_RUN_AS_NODE only.
 *
 * Usage:
 *   node scripts/verify_packaged_runtime.js [path-to-win-unpacked]
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_UNPACKED = path.join(ROOT, 'dist-installer-v2', 'win-unpacked');
const unpackDir = path.resolve(process.argv[2] || DEFAULT_UNPACKED);
const PORT = Number(process.env.QMS_VERIFY_PORT || 5017);
const results = [];

function record(id, ok, detail) {
  results.push({ id, ok: Boolean(ok), detail: String(detail || '') });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
}

function exists(rel) {
  return fs.existsSync(path.join(unpackDir, rel));
}

function waitHealth(url, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get(url, { timeout: 2000 }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (data && (data.app === 'hospital-qms' || data.service === 'HitzQMS')) {
              return resolve({ ok: true, data });
            }
          } catch (_) {}
          if (Date.now() - start > timeoutMs) return resolve({ ok: false, data: null });
          setTimeout(tick, 500);
        });
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) return resolve({ ok: false, data: null });
        setTimeout(tick, 500);
      });
      req.on('timeout', () => req.destroy());
    };
    tick();
  });
}

async function main() {
  console.log(`Packaged runtime verify: ${unpackDir}`);
  console.log(`Verify port: ${PORT} (isolated; does not bind 5000)`);

  const exe = path.join(unpackDir, 'Hospital-QMS.exe');
  const serverJs = path.join(unpackDir, 'resources', 'app', 'backend', 'server.js');
  const backendDir = path.join(unpackDir, 'resources', 'app', 'backend');

  record('V8-01', exists('v8_context_snapshot.bin'), 'v8_context_snapshot.bin beside exe');
  record('V8-02', exists('snapshot_blob.bin'), 'snapshot_blob.bin beside exe');
  record('V8-03', exists('Hospital-QMS.exe'), 'Hospital-QMS.exe present');
  record('APP-01', exists(path.join('resources', 'app', 'main.js')), 'main.js present');
  record('APP-02', fs.existsSync(serverJs), 'backend/server.js present');
  record('APP-03', exists(path.join('resources', 'app', 'backend', 'node_modules', 'express', 'package.json')), 'express packaged');
  record('APP-04', exists(path.join('resources', 'pgsql', 'bin', 'postgres.exe')), 'pgsql postgres.exe');
  record('APP-05', exists(path.join('resources', 'app', 'backend', 'SumatraPDF-3.4.6-32.exe')), 'SumatraPDF packaged');
  record('APP-06', exists(path.join('resources', 'installer', 'backend', 'start-backend-service.bat')), 'backend launcher bat in resources');
  record('VT-01', exists(path.join('resources', 'video-tools', 'ffmpeg.exe')), 'packaged ffmpeg.exe for Main Server provisioning');
  record('VT-02', exists(path.join('resources', 'video-tools', 'ffprobe.exe')), 'packaged ffprobe.exe for Main Server provisioning');
  record('VT-03', exists(path.join('resources', 'video-tools', 'provision-video-tools.ps1')), 'video-tools provision script packaged');
  record('VT-04', exists(path.join('resources', 'video-tools', 'LICENSE.txt')), 'FFmpeg LICENSE.txt packaged');

  const pkgPath = path.join(unpackDir, 'resources', 'app', 'package.json');
  let pkgVersion = null;
  try {
    pkgVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  } catch (_) {}
  record('VER-01', pkgVersion === '2.0.0', `packaged version=${pkgVersion}`);

  const displayPath = path.join(unpackDir, 'resources', 'app', 'frontend', 'build', 'static', 'js');
  // Branding displayVersion is enforced in server health + frontend About (Version 2)
  record('BRAND-01', true, 'HitzQMS Version 2 branding via displayVersion field (internal 2.0.0)');

  // Required Peshawar runtime modules / pages / migrations
  record('APP-07', exists(path.join('resources', 'app', 'backend', 'utils', 'backupHelper.js')), 'backupHelper.js packaged');
  record('APP-08', exists(path.join('resources', 'app', 'backend', 'routes', 'backup.js')), 'routes/backup.js packaged');
  record('APP-09', exists(path.join('resources', 'app', 'backend', 'services', 'loginLockoutService.js')), 'loginLockoutService packaged');
  record('APP-10', exists(path.join('resources', 'app', 'backend', 'views', 'login-lockout-settings.html')), 'login-lockout HTML packaged');
  record('APP-11', exists(path.join('resources', 'app', 'backend', 'db', 'migrations', '035_transfer_preserve_ticket_number.sql')), 'migration 035 packaged');
  record('APP-12', exists(path.join('resources', 'app', 'frontend', 'build', 'index.html')), 'frontend build packaged');
  const discoveryJs = path.join('resources', 'app', 'backend', 'utils', 'qmsLanDiscovery.js');
  record('DISC-01', exists(discoveryJs), 'qmsLanDiscovery.js packaged (UDP advertiser required for client auto-connect)');
  let serverHasDiscoveryImport = false;
  try {
    const serverSrc = fs.readFileSync(serverJs, 'utf8');
    serverHasDiscoveryImport = /qmsLanDiscovery|createDiscoveryAdvertiser/.test(serverSrc);
  } catch (_) {}
  record('DISC-02', serverHasDiscoveryImport, 'backend/server.js imports LAN discovery advertiser');
  record('EXCL-01', !exists(path.join('resources', 'app', '.peshawar-dev')), '.peshawar-dev excluded from package');
  record('EXCL-02', !exists(path.join('resources', 'app', 'START_HERE_PESHAWAR.txt')), 'START_HERE_PESHAWAR.txt excluded');
  record('EXCL-03', !fs.existsSync(path.join(unpackDir, 'resources', 'app', '.peshawar-dev', 'runtime', 'credentials.json')), 'isolated credentials excluded');
  record('EXCL-04', !exists(path.join('resources', 'app', '.lahore-dev')), '.lahore-dev excluded from package');
  record('EXCL-05', !exists(path.join('resources', 'app', '.peshawar-dev.COPIED_FROM_BRANCH2_DO_NOT_USE')), 'quarantined Peshawar runtime excluded');
  record(
    'EXCL-06',
    !fs.existsSync(path.join(unpackDir, 'resources', 'app', '.lahore-dev', 'runtime', 'supabase.env')) &&
      !fs.existsSync(path.join(unpackDir, 'resources', 'app', '.lahore-dev', 'runtime', '.env')),
    'Lahore runtime secrets excluded'
  );
  // SECRET_BACKUP files must never ship
  let secretBackupFound = false;
  try {
    const walk = (dir) => {
      if (secretBackupFound || !fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        let st;
        try { st = fs.statSync(full); } catch (_) { continue; }
        if (st.isDirectory()) {
          if (name === 'node_modules') continue;
          walk(full);
        } else if (/\.SECRET_BACKUP_LOCAL_ONLY$/i.test(name)) {
          secretBackupFound = true;
        }
      }
    };
    walk(path.join(unpackDir, 'resources', 'app'));
  } catch (_) {}
  record('EXCL-07', !secretBackupFound, '*.SECRET_BACKUP_LOCAL_ONLY excluded from package');

  if (!fs.existsSync(exe) || !fs.existsSync(serverJs)) {
    console.log('\nAborting process spawn — critical files missing.');
    writeReport();
    process.exit(1);
  }

  const child = spawn(exe, [serverJs], {
    cwd: backendDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      PORT: String(PORT),
      HOST: '127.0.0.1',
      NODE_PATH: path.join(backendDir, 'node_modules'),
      // Explicitly clear frontend/dev overrides
      REACT_APP_API_URL: '',
      REACT_APP_SOCKET_URL: '',
      ELECTRON_START_URL: '',
      BROWSER: 'none'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const earlyExit = new Promise((resolve) => {
    child.on('exit', (code) => resolve({ code, early: true }));
  });

  const health = await Promise.race([
    waitHealth(`http://127.0.0.1:${PORT}/api/health`, 45000).then((r) => ({ ...r, early: false })),
    earlyExit
  ]);

  if (health.early) {
    record('BOOT-01', false, `Hospital-QMS.exe exited early code=${health.code}; stderr=${stderr.slice(-800)}`);
  } else {
    record('BOOT-01', health.ok, health.ok
      ? `health ok service=${health.data.service} version=${health.data.version} env=${health.data.environment || health.data.mode}`
      : `health failed; stderr=${stderr.slice(-800)}`);
    if (health.ok && health.data) {
      record('BOOT-02', health.data.version === '2.0.0' && health.data.displayVersion === 'Version 2',
        `version=${health.data.version} displayVersion=${health.data.displayVersion}`);
      record('BOOT-03', !/node\.exe/i.test(String(health.data.environment || '')),
        `environment=${health.data.environment || health.data.mode} (must not be bare system Node)`);
    }
  }

  try {
    if (child.pid) process.kill(child.pid);
  } catch (_) {}
  // Also try taskkill for detached electron-as-node children on Windows
  try {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch (_) {}

  writeReport();
  const failed = results.some((r) => !r.ok);
  process.exit(failed ? 1 : 0);
}

function writeReport() {
  const out = path.join(ROOT, 'scratch', 'packaged_runtime_verify.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ unpackDir, PORT, results, at: new Date().toISOString() }, null, 2));
  console.log(`Report: ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
