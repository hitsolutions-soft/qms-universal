/**
 * Restart the isolated Peshawar backend on port 5100 so on-disk printingService.js is loaded.
 * Leaves Branch 1 (5000/5433) untouched. Does not kill Electron; relaunch with npm run dev:peshawar after.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execSync } = require('child_process');

const WORKSPACE = path.resolve(__dirname, '..');
const BACKEND = path.join(WORKSPACE, 'backend');
const RUNTIME = path.join(WORKSPACE, '.peshawar-dev', 'runtime');
const ENV_PATH = path.join(RUNTIME, '.env');
const PORT = 5100;

function loadEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v.replace(/\\\\/g, '\\');
  }
  return out;
}

function listenersOnPort(port) {
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8', windowsHide: true });
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes(`:${port}`) || !line.includes('LISTENING')) continue;
      const parts = line.trim().split(/\s+/);
      const pid = Number(parts[parts.length - 1]);
      if (Number.isFinite(pid) && pid > 0) pids.add(pid);
    }
    return [...pids];
  } catch {
    return [];
  }
}

function waitForHealth(timeoutMs = 45000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get(`http://127.0.0.1:${PORT}/api/health`, { timeout: 2500 }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            if (j && j.status === 'ok' && j.peshawarDev) return resolve({ ok: true, body: j });
          } catch (_) {}
          if (Date.now() - start > timeoutMs) return resolve({ ok: false });
          setTimeout(tick, 500);
        });
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) return resolve({ ok: false });
        setTimeout(tick, 500);
      });
    };
    tick();
  });
}

async function main() {
  console.log('=== Restart Peshawar backend (port 5100) ===');
  const fileEnv = loadEnvFile(ENV_PATH);
  const pids = listenersOnPort(PORT);
  console.log(`Current LISTENING pids on ${PORT}: ${pids.join(', ') || '(none)'}`);

  for (const pid of pids) {
    try {
      const info = execSync(
        `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`,
        { encoding: 'utf8', windowsHide: true }
      ).trim();
      console.log(`PID ${pid}: ${info}`);
      if (!/server\.js/i.test(info) && !/node/i.test(info)) {
        console.error(`Refusing to stop non-node owner PID ${pid}`);
        process.exit(1);
      }
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'inherit', windowsHide: true });
      console.log(`Stopped PID ${pid}`);
    } catch (err) {
      console.error(`Failed stopping PID ${pid}: ${err.message}`);
      process.exit(1);
    }
  }

  // Brief wait for port release
  for (let i = 0; i < 20; i++) {
    const free = await new Promise((resolve) => {
      const s = net.createServer();
      s.unref();
      s.once('error', () => resolve(false));
      s.once('listening', () => s.close(() => resolve(true)));
      s.listen(PORT, '127.0.0.1');
    });
    if (free) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const childEnv = {
    ...process.env,
    ...fileEnv,
    QMS_PESHAWAR_DEV: '1',
    QMS_RUNTIME_ROOT: fileEnv.QMS_RUNTIME_ROOT || RUNTIME,
    PORT: String(PORT),
    HOST: fileEnv.HOST || '0.0.0.0',
    DOTENV_CONFIG_PATH: ENV_PATH,
    NODE_ENV: 'development'
  };

  const logFile = path.join(RUNTIME, 'logs', 'backend-restart.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND,
    env: childEnv,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true
  });
  child.unref();
  console.log(`Started server.js pid=${child.pid} cwd=${BACKEND}`);
  console.log(`Log: ${logFile}`);

  const health = await waitForHealth(60000);
  if (!health.ok) {
    console.error('Backend did not become healthy on :5100');
    process.exit(1);
  }
  console.log(`Healthy. instanceId=${health.body.instanceId} connectedAt=${health.body.db && health.body.db.connectedAt}`);
  console.log('Next: restart Electron with npm run dev:peshawar so main.js/preload reload.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
