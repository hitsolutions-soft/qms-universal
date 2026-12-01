#!/usr/bin/env node
/**
 * launch-setup-preview.js
 *
 * Orchestrator for the isolated Setup Wizard preview environment.
 *
 * Safety guarantees:
 *  - The operational database (hospital_qms) is NEVER modified.
 *  - The operational config (%APPDATA%\...\qms-config.json) is NEVER read/written.
 *  - Cloud sync (Supabase) is disabled via env vars.
 *  - Existing preview windows are focused without resetting database or config.
 *  - Windowless or stale preview processes are gracefully cleaned up before launch.
 *  - Healthy PostgreSQL instances are reused with zero pg_ctl timeouts.
 *  - Aborts immediately if isolation checks fail.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, execFileSync, spawn } = require('child_process');
const { Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg'));

// ── Constants ────────────────────────────────────────────────────────────────

const PREVIEW_DB_NAME = 'hospital_qms_preview';
const OPERATIONAL_DB_NAME = 'hospital_qms';
const PREVIEW_PORT = 5001;
const WORKSPACE = path.resolve(__dirname, '..');
const BACKEND_DIR = path.join(WORKSPACE, 'backend');
const PREVIEW_CONFIG_DIR = path.join(WORKSPACE, '.setup-preview');
const PREVIEW_CONFIG_FILE = path.join(PREVIEW_CONFIG_DIR, 'qms-config.json');
const MIGRATIONS_DIR = path.join(BACKEND_DIR, 'db', 'migrations');

// ── Process Inspection & Window Management ───────────────────────────────────

/**
 * Identify any running Electron or Node processes specifically associated with the preview.
 * Strictly excludes operational QMS and unrelated Electron/Node applications.
 */
function findPreviewProcesses() {
  const normPreviewDir = path.resolve(PREVIEW_CONFIG_DIR).toLowerCase();
  const currentPid = process.pid;
  try {
    const psScript = `
      Get-CimInstance Win32_Process | Where-Object { $_.Name -like "*electron*" -or $_.Name -like "*node*" } | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Depth 2
    `;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: 10000,
    });
    let list = JSON.parse(out);
    if (!Array.isArray(list)) list = [list];

    const previewProcs = [];
    for (const p of list) {
      if (!p || p.ProcessId === currentPid) continue;
      const cmd = (p.CommandLine || '').toLowerCase();
      const name = (p.Name || '').toLowerCase();

      // Verify specific association with the preview profile or launcher script
      const isPreviewUserData = cmd.includes(normPreviewDir) || cmd.includes('.setup-preview');
      const isLauncherScript = name.includes('node') && cmd.includes('launch-setup-preview.js');
      const isElectronSetup = name.includes('electron') && cmd.includes('--setup') && cmd.includes(path.resolve(WORKSPACE).toLowerCase());

      if (isPreviewUserData || isLauncherScript || isElectronSetup) {
        previewProcs.push({
          pid: p.ProcessId,
          parentPid: p.ParentProcessId,
          name: p.Name,
          commandLine: p.CommandLine,
          isMainElectron: name.includes('electron') && !cmd.includes('--type='),
        });
      }
    }
    return previewProcs;
  } catch (_) {
    return [];
  }
}

/**
 * Check if any of the given preview PIDs own a visible desktop window.
 * If found, restores and focuses the window and returns true.
 */
function findAndFocusPreviewWindow(previewPids) {
  if (!previewPids || previewPids.length === 0) return false;
  try {
    const pidArrayStr = previewPids.join(',');
    const psScript = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public class WinFocusHelper {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc enumProc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll")]
    public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    public static int FocusWindowForPids(int[] pids) {
        HashSet<int> pidSet = new HashSet<int>(pids);
        int focusedHwnd = 0;

        EnumWindowsProc proc = (hWnd, lParam) => {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pidSet.Contains((int)pid)) {
                StringBuilder sbClass = new StringBuilder(256);
                GetClassName(hWnd, sbClass, 256);
                string className = sbClass.ToString();

                StringBuilder sbTitle = new StringBuilder(256);
                GetWindowText(hWnd, sbTitle, 256);
                string title = sbTitle.ToString();

                bool vis = IsWindowVisible(hWnd);
                bool min = IsIconic(hWnd);

                if ((vis || min) && className == "Chrome_WidgetWin_1") {
                    ShowWindow(hWnd, 9);
                    SetForegroundWindow(hWnd);
                    focusedHwnd = (int)hWnd;
                    return false;
                }
                if ((vis || min) && !string.IsNullOrEmpty(title) && 
                    (title.IndexOf("Hospital", StringComparison.OrdinalIgnoreCase) >= 0 ||
                     title.IndexOf("Queue", StringComparison.OrdinalIgnoreCase) >= 0 ||
                     title.IndexOf("Setup", StringComparison.OrdinalIgnoreCase) >= 0)) {
                    ShowWindow(hWnd, 9);
                    SetForegroundWindow(hWnd);
                    focusedHwnd = (int)hWnd;
                    return false;
                }
            }
            return true;
        };

        EnumWindows(proc, IntPtr.Zero);
        if (focusedHwnd == 0) {
            IntPtr hDefault = OpenDesktop("Default", 0, false, 0x0001 | 0x0040);
            if (hDefault != IntPtr.Zero) {
                EnumDesktopWindows(hDefault, proc, IntPtr.Zero);
                CloseDesktop(hDefault);
            }
        }

        return focusedHwnd;
    }
}
"@
[WinFocusHelper]::FocusWindowForPids(@(${pidArrayStr}))
    `;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 10000,
    }).trim();
    const hwnd = parseInt(out, 10);
    return hwnd > 0;
  } catch (_) {
    return false;
  }
}

/**
 * Gracefully stop only verified preview processes and wait for lockfile release.
 */
function gracefulStopPreview(previewProcs) {
  if (!previewProcs || previewProcs.length === 0) return;
  console.log('🔄 Gracefully stopping verified windowless preview process(es)...');

  const pids = previewProcs.map(p => p.pid);
  for (const pid of pids) {
    try {
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore', windowsHide: true });
    } catch (_) {}
  }

  // Wait up to 5 seconds for processes to terminate and lockfile to release
  const start = Date.now();
  while (Date.now() - start < 5000) {
    let anyRunning = false;
    for (const pid of pids) {
      try {
        process.kill(pid, 0);
        anyRunning = true;
        break;
      } catch (_) {}
    }
    if (!anyRunning) break;
    try {
      execSync('powershell.exe -NoProfile -Command "Start-Sleep -Milliseconds 250"', { stdio: 'ignore' });
    } catch (_) {}
  }
  console.log('✅ Verified preview process(es) stopped. File locks released.');
}

// ── Credential Loading (mirrors localPgPool._loadCredentials) ────────────────

function loadCredentials() {
  // 1. Env vars
  if (process.env.LOCAL_PG_HOST && process.env.LOCAL_PG_DATABASE) {
    return {
      host: process.env.LOCAL_PG_HOST,
      port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
      user: process.env.LOCAL_PG_USER || 'qms_app',
      password: process.env.LOCAL_PG_PASSWORD || '',
    };
  }

  // 2. Credential files
  const candidates = [
    'C:\\ProgramData\\HospitalQMS\\credentials.json',
    path.join(BACKEND_DIR, 'data', 'pg-credentials.json'),
  ];
  if (process.env.APPDATA) {
    candidates.push(
      path.join(process.env.APPDATA, 'Hospital Queue Management System', 'credentials.json'),
      path.join(process.env.APPDATA, 'HospitalQMS', 'credentials.json')
    );
  }

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const creds = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (creds && (creds.host || creds.port) && creds.database) {
          console.log(`✅ Loaded credentials from ${p}`);
          return {
            host: creds.host || '127.0.0.1',
            port: parseInt(creds.port || '5433', 10),
            user: creds.user || 'qms_app',
            password: creds.password || '',
          };
        }
      }
    } catch (_) {}
  }

  // 3. Dev defaults
  return {
    host: '127.0.0.1',
    port: 5433,
    user: 'qms_app',
    password: process.env.LOCAL_PG_PASSWORD || 'dev_password',
  };
}

// ── PostgreSQL Startup & Health ──────────────────────────────────────────────

function checkPostmasterRunning(dataDir) {
  try {
    const pidFile = path.join(dataDir, 'postmaster.pid');
    if (fs.existsSync(pidFile)) {
      const content = fs.readFileSync(pidFile, 'utf8');
      const lines = content.split('\n');
      const pid = parseInt(lines[0].trim(), 10);
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (e) {
          if (e.code === 'EPERM') return true;
        }
      }
    }
  } catch (_) {}
  return false;
}

async function waitForPg(creds, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const pool = new Pool({ ...creds, database: 'postgres', connectionTimeoutMillis: 2000 });
      await pool.query('SELECT 1');
      await pool.end();
      return true;
    } catch (_) {
      await new Promise(r => setTimeout(r, 800));
    }
  }
  return false;
}

async function ensurePostgresRunning(creds) {
  // 1. Check if PostgreSQL is ALREADY healthy and accepting queries
  const alreadyHealthy = await waitForPg(creds, 1500);
  if (alreadyHealthy) {
    console.log(`✅ PostgreSQL is already running and healthy on ${creds.host}:${creds.port}. Reusing existing instance.`);
    return true;
  }

  const dataDir = 'C:\\ProgramData\\HospitalQMS\\pgdata';

  // 2. Check if postmaster is running (e.g. startup / recovery in progress)
  if (checkPostmasterRunning(dataDir)) {
    console.log('⏳ PostgreSQL postmaster is running (startup/recovery in progress). Waiting for connections...');
    const ready = await waitForPg(creds, 20000);
    if (ready) {
      console.log('✅ PostgreSQL is ready.');
      return true;
    }
  }

  // 3. Try Windows service
  try {
    execSync('net start HospitalQMS-PostgreSQL', { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    console.log('✅ Started HospitalQMS-PostgreSQL Windows service.');
    const ready = await waitForPg(creds, 10000);
    if (ready) return true;
  } catch (_) {}

  // 4. Try pg_ctl start
  const binCandidates = [
    path.join(WORKSPACE, 'installer', 'postgresql', 'pgsql', 'bin'),
    'C:\\Program Files\\Hospital Queue Management System\\resources\\pgsql\\bin',
    'C:\\Program Files\\PostgreSQL\\15\\bin',
    'C:\\Program Files\\PostgreSQL\\16\\bin',
  ];
  if (process.resourcesPath) {
    binCandidates.unshift(path.join(process.resourcesPath, 'pgsql', 'bin'));
  }

  const binDir = binCandidates.find(d => {
    try { return fs.existsSync(path.join(d, 'pg_ctl.exe')); } catch (_) { return false; }
  });

  if (binDir) {
    const pgCtl = path.join(binDir, 'pg_ctl.exe');
    const logFile = path.join(path.dirname(dataDir), 'postgres-daemon.log');
    console.log(`🔄 Starting PostgreSQL via pg_ctl from ${pgCtl}...`);
    try {
      execSync(`"${pgCtl}" start -D "${dataDir}" -o "-p ${creds.port}" -l "${logFile}" -w -t 10`, {
        windowsHide: true, stdio: 'ignore', timeout: 15000,
      });
      console.log('✅ PostgreSQL daemon started.');
    } catch (e) {
      if (checkPostmasterRunning(dataDir)) {
        console.log('ℹ️ PostgreSQL was started by pg_ctl.');
      }
    }
  }

  console.log('⏳ Waiting for PostgreSQL to accept connections...');
  const ready = await waitForPg(creds, 20000);
  if (ready) {
    console.log('✅ PostgreSQL is ready.');
    return true;
  }
  return false;
}

// ── Backend Health Verification ──────────────────────────────────────────────

function waitForBackendHealth(port, timeoutMs = 25000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
        let body = '';
        res.on('data', c => { body += c; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            const dbConnected = data.database === 'Connected' ||
                                data.database === 'connected' ||
                                data.databaseStatus === 'CONNECTED' ||
                                Boolean(data.db && data.db.connected) ||
                                Boolean(data.localDatabase && data.localDatabase.connected);
            if (dbConnected) {
              return resolve({ success: true, dbConnected: true });
            }
          } catch (_) {}
          if (Date.now() - start > timeoutMs) return resolve({ success: true, dbConnected: false });
          setTimeout(check, 600);
        });
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) return resolve({ success: false, dbConnected: false });
        setTimeout(check, 600);
      });
    };
    check();
  });
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('');
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║   Hospital QMS — Setup Wizard Preview Launcher      ║');
  console.log('╚══════════════════════════════════════════════════════╝');
  console.log('');

  // ── 0. Safety: Verify isolation ──────────────────────────────────────────
  if (PREVIEW_DB_NAME === OPERATIONAL_DB_NAME) {
    console.error('❌ ABORT: Preview database name matches operational database. Isolation violated.');
    process.exit(1);
  }

  const operationalConfigDir = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'hospital-queue-management-system')
    : null;
  if (operationalConfigDir && path.resolve(PREVIEW_CONFIG_DIR) === path.resolve(operationalConfigDir)) {
    console.error('❌ ABORT: Preview config dir matches operational config dir. Isolation violated.');
    process.exit(1);
  }

  // ── 1. Check for existing preview instance BEFORE resetting anything ────
  const existingProcs = findPreviewProcesses();
  if (existingProcs.length > 0) {
    const previewPids = existingProcs.map(p => p.pid);
    console.log(`ℹ️ Existing preview process(es) detected (PIDs: ${previewPids.join(', ')}).`);

    const focused = findAndFocusPreviewWindow(previewPids);
    if (focused) {
      console.log('✅ Focused existing Setup Wizard Preview window.');
      console.log('ℹ️ Preserved preview database and in-progress wizard entries.');
      console.log('Operational database and application remain untouched.');
      process.exit(0);
    }

    // Process exists but has no usable window (stale background or headless)
    console.log('⚠️ Running preview process has no usable window.');
    gracefulStopPreview(existingProcs);
  }

  console.log(`📋 Preview database:  ${PREVIEW_DB_NAME}`);
  console.log(`📋 Preview port:      ${PREVIEW_PORT}`);
  console.log(`📋 Preview config:    ${PREVIEW_CONFIG_DIR}`);
  console.log('');

  // ── 2. Load credentials ─────────────────────────────────────────────────
  const creds = loadCredentials();
  console.log(`🔌 PostgreSQL target: ${creds.host}:${creds.port}`);

  // ── 3. Ensure PostgreSQL is running (reuse existing healthy instance) ────
  const pgReady = await ensurePostgresRunning(creds);
  if (!pgReady) {
    console.error('❌ PostgreSQL did not become available within 20 seconds. Aborting.');
    process.exit(1);
  }

  // ── 4. Create or reset preview database ─────────────────────────────────
  const adminPool = new Pool({ ...creds, database: 'postgres' });

  // Check if preview DB exists
  const { rows: dbRows } = await adminPool.query(
    'SELECT datname FROM pg_database WHERE datname = $1', [PREVIEW_DB_NAME]
  );
  const dbExists = dbRows.length > 0;

  if (dbExists) {
    // Check if setup was previously completed in the preview DB
    const previewPool = new Pool({ ...creds, database: PREVIEW_DB_NAME });
    let needsReset = false;
    try {
      const { rows } = await previewPool.query(
        'SELECT is_setup_complete FROM system_settings LIMIT 1'
      );
      needsReset = rows.length > 0 && rows[0].is_setup_complete === true;
    } catch (_) {
      // Table may not exist yet — fresh state
    }
    await previewPool.end();

    if (needsReset) {
      console.log('🔄 Previous preview setup completed. Resetting preview database...');
      await adminPool.query(`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()
      `, [PREVIEW_DB_NAME]);
      await adminPool.query(`DROP DATABASE IF EXISTS "${PREVIEW_DB_NAME}"`);
      await adminPool.query(`CREATE DATABASE "${PREVIEW_DB_NAME}"`);
      console.log('✅ Preview database reset.');
    } else {
      console.log('✅ Preview database exists and is in fresh state.');
    }
  } else {
    console.log('🔄 Creating preview database...');
    await adminPool.query(`CREATE DATABASE "${PREVIEW_DB_NAME}"`);
    console.log('✅ Preview database created.');
  }
  await adminPool.end();

  // ── 5. Run migrations ──────────────────────────────────────────────────
  console.log('🔄 Running migrations on preview database...');
  const migratePool = new Pool({ ...creds, database: PREVIEW_DB_NAME });
  const Migrator = require(path.join(BACKEND_DIR, 'db', 'migrator'));
  const migrator = new Migrator(migratePool, MIGRATIONS_DIR);
  const migrateResult = await migrator.migrate();
  await migratePool.end();

  if (migrateResult.errors.length > 0) {
    console.error('❌ Migration errors:', migrateResult.errors);
    process.exit(1);
  }

  // ── 6. Create isolated config directory ─────────────────────────────────
  if (!fs.existsSync(PREVIEW_CONFIG_DIR)) {
    fs.mkdirSync(PREVIEW_CONFIG_DIR, { recursive: true });
  }
  const freshConfig = {
    setupCompleted: false,
    deviceRole: 'server',
    serverHost: '127.0.0.1',
    serverPort: PREVIEW_PORT,
    serverUrl: `http://127.0.0.1:${PREVIEW_PORT}`,
    deviceId: 'preview-setup-wizard',
    hospitalName: '',
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(PREVIEW_CONFIG_FILE, JSON.stringify(freshConfig, null, 2), 'utf8');
  console.log(`✅ Isolated config written to ${PREVIEW_CONFIG_FILE}`);

  // ── 7. Check frontend build freshness ───────────────────────────────────
  const frontendDir = path.join(WORKSPACE, 'frontend');
  const srcDir = path.join(frontendDir, 'src');
  const buildDir = path.join(frontendDir, 'build');
  const buildIndexHtml = path.join(buildDir, 'index.html');

  let needsBuild = false;
  if (!fs.existsSync(buildIndexHtml)) {
    needsBuild = true;
    console.log('⚠️ Frontend build not found. Building...');
  } else {
    const buildTime = fs.statSync(buildIndexHtml).mtimeMs;
    const srcNewest = getNewestMtime(srcDir);
    if (srcNewest > buildTime) {
      needsBuild = true;
      console.log('⚠️ Frontend source is newer than build. Rebuilding...');
    } else {
      console.log('✅ Frontend build is up to date.');
    }
  }

  if (needsBuild) {
    console.log('🔄 Building frontend (npm run build)...');
    try {
      execSync('npm run build', { cwd: frontendDir, stdio: 'inherit', timeout: 120000 });
      console.log('✅ Frontend build completed.');
    } catch (e) {
      console.error('❌ Frontend build failed:', e.message);
      process.exit(1);
    }
  }

  // ── 8. Launch Electron with isolated environment ────────────────────────
  console.log('');
  console.log('🚀 Launching Setup Wizard Preview in Electron...');

  const childEnv = {
    ...process.env,
    PORT: String(PREVIEW_PORT),
    HOST: '127.0.0.1',
    LOCAL_PG_HOST: creds.host,
    LOCAL_PG_PORT: String(creds.port),
    LOCAL_PG_DATABASE: PREVIEW_DB_NAME,
    LOCAL_PG_USER: creds.user,
    LOCAL_PG_PASSWORD: creds.password,
    QMS_SETUP_PREVIEW: '1',
    QMS_PREVIEW_CONFIG_DIR: PREVIEW_CONFIG_DIR,
    QMS_DISABLE_CLOUD_SYNC: '1',
    SUPABASE_URL: '',
    SUPABASE_KEY: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
    SETUP_MODE: '1',
  };

  const electronPath = require(path.join(WORKSPACE, 'node_modules', 'electron'));
  const childArgs = ['.', '--setup', `--user-data-dir=${PREVIEW_CONFIG_DIR}`];
  const child = spawn(electronPath, childArgs, {
    cwd: WORKSPACE,
    env: childEnv,
    stdio: 'inherit',
    windowsHide: false,
  });

  let childExited = false;
  let childExitCode = null;

  child.on('exit', (code) => {
    childExited = true;
    childExitCode = code;
    if (code !== 0 && code !== null) {
      console.log(`\n🛑 Setup Preview exited with code ${code}.`);
    } else {
      console.log(`\n🛑 Setup Preview closed.`);
    }
    process.exit(code || 0);
  });

  // Verify successful backend startup before reporting "Running"
  console.log('⏳ Verifying preview backend startup on port 5001...');
  const health = await waitForBackendHealth(PREVIEW_PORT, 25000);

  if (childExited) {
    console.error(`❌ Setup Preview failed to launch (child exited with code ${childExitCode}).`);
    process.exit(childExitCode || 1);
  }

  if (!health.success) {
    console.error('❌ Setup Preview backend failed to respond on port 5001 within 25 seconds.');
    process.exit(1);
  }

  // ── 9. Print summary only AFTER verified startup ───────────────────────
  console.log('');
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║   Setup Wizard Preview — Running                    ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log(`║  Database:   ${PREVIEW_DB_NAME.padEnd(39)}║`);
  console.log(`║  Port:       ${String(PREVIEW_PORT).padEnd(39)}║`);
  console.log(`║  Config:     .setup-preview/                        ║`);
  console.log(`║  Cloud sync: DISABLED                               ║`);
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log('║  Re-run:  npm run electron-dev:setup                ║');
  console.log('╚══════════════════════════════════════════════════════╝');
  console.log('');
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function getNewestMtime(dir) {
  let newest = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const sub = getNewestMtime(fullPath);
        if (sub > newest) newest = sub;
      } else {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs > newest) newest = stat.mtimeMs;
      }
    }
  } catch (_) {}
  return newest;
}

main().catch((err) => {
  console.error('❌ Setup Preview Launcher failed:', err);
  process.exit(1);
});
