/**
 * Verify normal Electron UI launch (NOT ELECTRON_RUN_AS_NODE).
 * Uses an isolated userData directory so the living install / electron-dev are untouched.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const UNPACK = path.resolve(process.argv[2] || path.join(ROOT, 'dist-installer', 'win-unpacked'));
const userData = path.join(ROOT, 'scratch', 'electron_ui_userdata_109');
const logFile = path.join(ROOT, 'scratch', 'electron_ui_launch_109.log');
const results = [];

function record(id, ok, detail) {
  results.push({ id, ok: Boolean(ok), detail: String(detail || '') });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function probeHealth(port, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => {
            try {
              const d = JSON.parse(body);
              resolve(d.service === 'HitzQMS' || d.app === 'hospital-qms');
            } catch (_) {
              resolve(false);
            }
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
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  if (fs.existsSync(logFile)) fs.unlinkSync(logFile);

  const exe = path.join(UNPACK, 'Hospital-QMS.exe');
  const v8 = path.join(UNPACK, 'v8_context_snapshot.bin');
  record('UI-PRE-01', fs.existsSync(exe), `exe=${exe}`);
  record('UI-PRE-02', fs.existsSync(v8), 'v8_context_snapshot.bin present for UI process');

  // Intentionally do NOT set ELECTRON_RUN_AS_NODE — this is the normal GUI path.
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '',
    NODE_ENV: 'production',
    // Isolate Chromium profile from developer sessions
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_START_URL;
  delete env.REACT_APP_API_URL;
  delete env.REACT_APP_SOCKET_URL;

  const out = fs.openSync(logFile, 'a');
  const child = spawn(exe, [
    `--user-data-dir=${userData}`,
    '--no-sandbox'
  ], {
    cwd: UNPACK,
    env,
    stdio: ['ignore', out, out],
    windowsHide: false,
    detached: false
  });

  record('UI-SPAWN', Boolean(child.pid), `pid=${child.pid}`);

  let exitedEarly = null;
  child.on('exit', (code, signal) => {
    exitedEarly = { code, signal, at: Date.now() };
  });

  // Give Electron time to load V8 + create window + optionally start backend
  await sleep(8000);

  const stillAlive = !exitedEarly;
  record('UI-ALIVE', stillAlive,
    stillAlive ? `process alive after 8s pid=${child.pid}` : `exited early code=${exitedEarly && exitedEarly.code} signal=${exitedEarly && exitedEarly.signal}`);

  // If server mode connects to existing backend on 5000, health may already be up from electron-dev.
  // Also accept that UI process stayed alive without V8 fatal (primary regression for missing snapshots).
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const v8Fatal = /Error loading V8 startup snapshot/i.test(logText);
  record('UI-NO-V8-FATAL', !v8Fatal, v8Fatal ? 'V8 snapshot fatal detected in log' : 'no V8 snapshot fatal in captured output');

  // Best-effort: if anything is serving QMS health on 5000, note it (may be electron-dev or this instance)
  const health5000 = await probeHealth(5000, 3000);
  record('UI-HEALTH-NOTE', true, `port5000_qms_health=${health5000} (informational; may be existing electron-dev)`);

  // Terminate UI test instance
  try {
    if (child.pid && !exitedEarly) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
  } catch (_) {}
  await sleep(1500);

  const reportPath = path.join(ROOT, 'scratch', 'electron_ui_launch_109.json');
  fs.writeFileSync(reportPath, JSON.stringify({ UNPACK, userData, logFile, results, at: new Date().toISOString() }, null, 2));
  console.log(`Report: ${reportPath}`);
  const failed = results.filter((r) => !r.ok && r.id !== 'UI-HEALTH-NOTE').length;
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
