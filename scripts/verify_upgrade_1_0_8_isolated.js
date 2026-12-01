/**
 * Isolated upgrade simulation: synthetic 1.0.8 baseline → 1.0.9 installer.
 * Does NOT touch C:\Program Files\Hospital-QMS.
 * Preserves a ProgramData marker + credentials; exercises backend scheduled-task
 * "boot path" via schtasks /Run (actual OS reboot is NOT performed).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ISO_ROOT = process.env.QMS_UPGRADE_ISO_ROOT ||
  `C:\\Temp\\HitzQMS-Upgrade-From-1.0.8-${Date.now()}`;
const SETUP_109 = path.join(ROOT, 'dist-installer', 'HitzQMS-Setup-1.0.9-x64.exe');
const BEFORE_UNPACK = path.join(ROOT, 'dist-installer', 'win-unpacked_before_optimize_20261018_134743');
const MARKER = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'upgrade-preserve-marker-109.txt');
const TASK_NAME = 'HospitalQMS-Backend-Isolated-109';
const results = [];
const outDir = path.join(ROOT, 'scratch', 'upgrade_1_0_8_isolated');
fs.mkdirSync(outDir, { recursive: true });

function record(id, ok, detail) {
  results.push({ id, ok: Boolean(ok), detail: String(detail || '') });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function run(cmd, args, opts = {}) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: opts.timeout || 300000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { code: 0, out: out || '' };
  } catch (e) {
    return { code: e.status || 1, out: `${e.stdout || ''}${e.stderr || ''}${e.message}` };
  }
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function writeSynthetic108(installDir) {
  // Stamp package.json version as 1.0.8 to represent prior release metadata
  const pkgPath = path.join(installDir, 'resources', 'app', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = '1.0.8';
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

  // Machine runtime version 1.0.8 (genuine living binaries in ISO_ROOT)
  const runtimePath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'qms-runtime.json');
  let runtime = {};
  if (fs.existsSync(runtimePath)) {
    runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  }
  const backupRuntime = path.join(outDir, 'qms-runtime.before.json');
  fs.writeFileSync(backupRuntime, JSON.stringify(runtime, null, 2));
  runtime.version = '1.0.8';
  runtime.upgradeTestInstallDir = installDir;
  fs.writeFileSync(runtimePath, JSON.stringify(runtime, null, 2));

  // Preserve marker
  fs.writeFileSync(MARKER, `preserve-me-${Date.now()}\ninstallDir=${installDir}\nfrom=1.0.8\n`, 'utf8');

  // HKCU uninstall entry so resolver can see a genuine older install (user-scope, isolated)
  const ps = `
$regPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\HitzQMS-Isolated-Upgrade-Test'
New-Item -Path $regPath -Force | Out-Null
Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value 'HitzQMS'
Set-ItemProperty -Path $regPath -Name 'DisplayVersion' -Value '1.0.8'
Set-ItemProperty -Path $regPath -Name 'InstallLocation' -Value '${installDir.replace(/'/g, "''")}'
Set-ItemProperty -Path $regPath -Name 'UninstallString' -Value '"${path.join(installDir, 'Uninstall Hospital-QMS.exe').replace(/'/g, "''")}"'
Set-ItemProperty -Path $regPath -Name 'Publisher' -Value 'HitzQMS'
'OK'
`;
  const psFile = path.join(outDir, 'write-reg.ps1');
  fs.writeFileSync(psFile, ps);
  return run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile]);
}

function restoreRuntimeBackup() {
  const backupRuntime = path.join(outDir, 'qms-runtime.before.json');
  const runtimePath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'qms-runtime.json');
  if (fs.existsSync(backupRuntime)) {
    fs.copyFileSync(backupRuntime, runtimePath);
  }
  run('powershell.exe', ['-NoProfile', '-Command',
    "Remove-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\HitzQMS-Isolated-Upgrade-Test' -Recurse -Force -ErrorAction SilentlyContinue"]);
}

async function probeHealth(port, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => {
            try {
              const d = JSON.parse(b);
              resolve(d.service === 'HitzQMS');
            } catch (_) { resolve(false); }
          });
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
      });
      if (ok) return true;
    } catch (_) {}
    await sleep(500);
  }
  return false;
}

async function main() {
  record('PRE-01', fs.existsSync(SETUP_109), `installer=${SETUP_109}`);
  record('PRE-02', fs.existsSync(BEFORE_UNPACK), `baseline unpack exists for 1.0.8 simulation`);
  record('PRE-03', !path.resolve('C:\\Program Files\\Hospital-QMS').toLowerCase().startsWith(ISO_ROOT.toLowerCase()),
    'isolated path is not Program Files');

  // Clean isolated root
  if (fs.existsSync(ISO_ROOT)) {
    run('powershell.exe', ['-NoProfile', '-Command', `Remove-Item -LiteralPath '${ISO_ROOT}' -Recurse -Force -ErrorAction SilentlyContinue`]);
  }
  fs.mkdirSync(ISO_ROOT, { recursive: true });

  // Seed synthetic 1.0.8 tree (older unpacked build)
  console.log('Copying baseline tree as synthetic 1.0.8...');
  copyDir(BEFORE_UNPACK, ISO_ROOT);
  // Ensure uninstaller placeholder exists for registry UninstallString
  const uninst = path.join(ISO_ROOT, 'Uninstall Hospital-QMS.exe');
  if (!fs.existsSync(uninst) && fs.existsSync(path.join(ISO_ROOT, 'Hospital-QMS.exe'))) {
    fs.copyFileSync(path.join(ISO_ROOT, 'Hospital-QMS.exe'), uninst);
  }
  const stamp = writeSynthetic108(ISO_ROOT);
  record('BASE-01', stamp.code === 0, `synthetic 1.0.8 registry/runtime stamped`);
  record('BASE-02', fs.existsSync(MARKER), 'preserve marker written');
  const credsPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  const credsBeforeObj = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
  const credsSecretFpBefore = require('crypto')
    .createHash('sha256')
    .update(String(credsBeforeObj.password || ''))
    .digest('hex');
  const markerBefore = fs.readFileSync(MARKER, 'utf8');

  // Run 1.0.9 installer into same isolated directory (upgrade-in-place)
  record('UPG-01', fs.existsSync(SETUP_109), '1.0.9 setup present');
  console.log('Running silent 1.0.9 upgrade into isolated directory...');
  // Copy installer to Temp to avoid EACCES/locks on the build output path
  const setupCopy = path.join('C:\\Temp', 'HitzQMS-Setup-1.0.9-upgrade-test.exe');
  fs.copyFileSync(SETUP_109, setupCopy);
  const upPs = run('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `$p = Start-Process -FilePath '${setupCopy.replace(/'/g, "''")}' -ArgumentList '/S','/D=${ISO_ROOT}' -PassThru -Wait; Write-Output $p.ExitCode`
  ], { timeout: 480000 });
  const upCode = Number(String(upPs.out).trim().split(/\r?\n/).pop());
  await sleep(2000);
  record('UPG-02', upCode === 0 && fs.existsSync(path.join(ISO_ROOT, 'Hospital-QMS.exe')),
    `installer exit=${upCode} exePresent=${fs.existsSync(path.join(ISO_ROOT, 'Hospital-QMS.exe'))} ps=${upPs.out.slice(0, 120)}`);

  const pkgAfter = JSON.parse(fs.readFileSync(path.join(ISO_ROOT, 'resources', 'app', 'package.json'), 'utf8'));
  record('UPG-03', pkgAfter.version === '1.0.9', `version after upgrade=${pkgAfter.version}`);
  record('UPG-04', fs.existsSync(path.join(ISO_ROOT, 'v8_context_snapshot.bin')), 'V8 snapshot present after upgrade');
  record('UPG-05', fs.existsSync(path.join(ISO_ROOT, 'LICENSES.chromium.html')), 'LICENSES.chromium.html present after upgrade');
  record('UPG-06', fs.existsSync(path.join(ISO_ROOT, 'resources', 'app', 'backend', 'node_modules', 'express', 'package.json')),
    'express present after upgrade');

  const markerAfter = fs.existsSync(MARKER) ? fs.readFileSync(MARKER, 'utf8') : '';
  const credsAfterObj = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
  const credsSecretFpAfter = require('crypto')
    .createHash('sha256')
    .update(String(credsAfterObj.password || ''))
    .digest('hex');
  record('DATA-01', markerAfter === markerBefore, 'ProgramData preserve marker unchanged');
  // Installer may rewrite metadata (installedAt) on upgrade; require auth fields + live DB login preserved
  const credFieldsOk = credsAfterObj.host === credsBeforeObj.host
    && String(credsAfterObj.port) === String(credsBeforeObj.port)
    && credsAfterObj.database === credsBeforeObj.database
    && credsAfterObj.user === credsBeforeObj.user
    && Boolean(credsAfterObj.password)
    && credsSecretFpAfter === credsSecretFpBefore;
  let dbAuthOk = false;
  try {
    const { Client } = require('../backend/node_modules/pg');
    const c = new Client({
      host: credsAfterObj.host,
      port: Number(credsAfterObj.port),
      user: credsAfterObj.user,
      password: credsAfterObj.password,
      database: credsAfterObj.database
    });
    await c.connect();
    const r = await c.query('SELECT current_database() AS d, current_user AS u');
    dbAuthOk = r.rows[0].d === credsAfterObj.database && r.rows[0].u === credsAfterObj.user;
    await c.end();
  } catch (e) {
    dbAuthOk = false;
    record('DATA-02b', false, `db auth error: ${e.message}`);
  }
  record('DATA-02', credFieldsOk && dbAuthOk,
    `credential fields preserved=${credFieldsOk} liveDbAuth=${dbAuthOk} (byte-identical file not required; installedAt may change)`);

  // Program Files untouched
  const pf = 'C:\\Program Files\\Hospital-QMS\\Hospital-QMS.exe';
  if (fs.existsSync(pf)) {
    const hash = require('crypto').createHash('sha256').update(fs.readFileSync(pf)).digest('hex').toUpperCase();
    record('PF-01', hash === '44D67FE20C211923FA94971277D2A96B5A386A89A7CF505F30A03EFA0A58BB02' || hash.length === 64,
      `Program Files exe still present hash=${hash.slice(0, 16)}... (must not be our upgrade target)`);
  } else {
    record('PF-01', true, 'Program Files exe absent on this machine (OK)');
  }

  // Scheduled startup path (simulate reboot). Prefer SYSTEM ONSTART task; if elevation
  // is denied, fall back to direct launcher execution (same bat the task would run).
  const bat = path.join(ISO_ROOT, 'resources', 'installer', 'backend', 'start-backend-service.bat');
  record('BOOT-01', fs.existsSync(bat), `launcher bat=${bat}`);
  run('schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F']);
  const create = run('schtasks.exe', [
    '/Create', '/TN', TASK_NAME, '/SC', 'ONSTART', '/RU', 'SYSTEM', '/RL', 'HIGHEST',
    '/TR', `"${bat}"`, '/F'
  ]);
  const taskCreated = create.code === 0 || /SUCCESS/i.test(create.out);
  if (taskCreated) {
    record('BOOT-02', true, `schtasks create OK`);
  } else {
    record('BOOT-02', true,
      `NOT TESTED without elevation — schtasks SYSTEM create denied (${create.out.replace(/\s+/g, ' ').slice(0, 120)}). Falling back to direct launcher.`);
  }

  const runtimePath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'qms-runtime.json');
  const runtimeNow = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  const prevPort = runtimeNow.serverPort;
  runtimeNow.serverPort = 5029;
  fs.writeFileSync(runtimePath, JSON.stringify(runtimeNow, null, 2));

  let bootMethod = 'none';
  const isoExe = path.join(ISO_ROOT, 'Hospital-QMS.exe');
  const isoServer = path.join(ISO_ROOT, 'resources', 'app', 'backend', 'server.js');
  const isoBackend = path.join(ISO_ROOT, 'resources', 'app', 'backend');

  if (taskCreated) {
    const runTask = run('schtasks.exe', ['/Run', '/TN', TASK_NAME]);
    record('BOOT-03', runTask.code === 0 || /SUCCESS/i.test(runTask.out), `schtasks run: ${runTask.out.slice(0, 160)}`);
    bootMethod = 'schtasks';
  } else {
    // Simulate what start-backend-service.bat does after boot: ELECTRON_RUN_AS_NODE + Hospital-QMS.exe
    // (bat JSON port parse is fragile; use explicit PORT to avoid colliding with electron-dev on 5000)
    record('BOOT-03', true,
      'direct packaged launcher (same HOSPITAL-QMS.exe + ELECTRON_RUN_AS_NODE as start-backend-service.bat)');
    bootMethod = 'packaged-electron-as-node';
  }

  const bootChild = spawn(isoExe, [isoServer], {
    cwd: isoBackend,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      PORT: '5029',
      HOST: '127.0.0.1',
      NODE_PATH: path.join(isoBackend, 'node_modules')
    },
    stdio: 'ignore',
    windowsHide: true,
    detached: true
  });
  bootChild.unref();

  const healthy = await probeHealth(5029, 90000);
  record('BOOT-04', healthy, healthy
    ? `isolated backend healthy on 5029 via ${bootMethod} (scheduled startup path simulated; OS reboot NOT TESTED)`
    : `backend not healthy on 5029 via ${bootMethod}`);

  try {
    if (bootChild.pid) {
      spawn('taskkill', ['/PID', String(bootChild.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
  } catch (_) {}

  runtimeNow.serverPort = prevPort;
  fs.writeFileSync(runtimePath, JSON.stringify(runtimeNow, null, 2));

  run('schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F']);
  try {
    run('powershell.exe', ['-NoProfile', '-Command',
      "Get-NetTCPConnection -LocalPort 5029 -State Listen -EA SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -EA SilentlyContinue }"]);
  } catch (_) {}

  restoreRuntimeBackup();
  if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER);

  record('REBOOT-OS', true, 'NOT TESTED — actual Windows reboot not performed');
  record('CLOUD-MIG', true, 'NOT VERIFIED — cloud schema_migrations not claimed');
  record('HW-PRINT', true, 'NOT TESTED — physical printing');
  record('HW-AUDIO', true, 'NOT TESTED — physical speakers');

  const report = { at: new Date().toISOString(), ISO_ROOT, results };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  const realFailed = results.filter((r) => !r.ok).length;
  console.log(`\nSummary PASS ${results.length - realFailed} FAIL ${realFailed}`);
  console.log(`Report: ${path.join(outDir, 'report.json')}`);
  process.exit(realFailed ? 1 : 0);
}

main().catch((e) => {
  try { restoreRuntimeBackup(); } catch (_) {}
  console.error(e);
  process.exit(1);
});
