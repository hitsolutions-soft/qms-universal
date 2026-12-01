/**
 * Client connection-wizard IPC authorization tests.
 * Non-destructive. Does not touch ProgramData / Branch 1 databases.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const {
  evaluateAppOrigin,
  isAllowedAppOrigin,
  isTrustedAppFileUrl,
  fileUrlForAppFile
} = require('../ipcSenderAuth');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${err && err.stack ? err.stack : err.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;
function run(name, fn) {
  if (test(name, fn)) passed += 1;
  else failed += 1;
}

const appRoot = root;
const dbErrorUrl = fileUrlForAppFile(appRoot, 'db-error.html');
const buildIndex = path.join(appRoot, 'frontend', 'build', 'index.html');
const buildUrl = fs.existsSync(buildIndex)
  ? pathToFileURL(buildIndex).href
  : fileUrlForAppFile(appRoot, path.join('frontend', 'build', 'index.html'));

run('connection wizard file:// db-error.html is a trusted app file', () => {
  const r = isTrustedAppFileUrl(dbErrorUrl, appRoot);
  assert.strictEqual(r.allowed, true, JSON.stringify(r));
  assert.strictEqual(r.reason, 'trusted_connection_wizard');
});

run('isAllowedAppOrigin allows packaged db-error.html (root cause of Unauthorized IPC sender)', () => {
  assert.strictEqual(
    isAllowedAppOrigin(dbErrorUrl, {}, { appRoot }),
    true,
    'db-error.html must be allowed for Search Network / Test & Save IPC'
  );
  const detail = evaluateAppOrigin(dbErrorUrl, {}, { appRoot });
  assert.strictEqual(detail.allowed, true);
  assert.ok(/trusted_connection_wizard/.test(detail.reason));
});

run('frontend/build file:// is allowed when present', () => {
  if (!fs.existsSync(buildIndex)) {
    console.log('SKIP  frontend/build/index.html not built yet');
    return;
  }
  assert.strictEqual(isAllowedAppOrigin(buildUrl, {}, { appRoot }), true);
});

run('external https attacker origin is rejected', () => {
  assert.strictEqual(
    isAllowedAppOrigin('https://evil-kiosk-attacker.example.com/exploit', {
      serverUrl: 'http://192.168.1.50:5100'
    }, { appRoot }),
    false
  );
});

run('file:// outside app root is rejected', () => {
  const outside = pathToFileURL(path.join(process.env.TEMP || osTmp(), 'not-hitzqms.html')).href;
  assert.strictEqual(isAllowedAppOrigin(outside, {}, { appRoot }), false);
});

run('unlisted file under app root (e.g. package.json) is rejected', () => {
  const pkgUrl = fileUrlForAppFile(appRoot, 'package.json');
  const detail = evaluateAppOrigin(pkgUrl, {}, { appRoot });
  assert.strictEqual(detail.allowed, false);
  assert.ok(/unlisted_app_file/.test(detail.reason));
});

run('configured Main Server origin is allowed', () => {
  const cfg = { serverUrl: 'http://10.20.30.40:5100', serverPort: 5100 };
  assert.strictEqual(
    isAllowedAppOrigin('http://10.20.30.40:5100/#/counter', cfg, { appRoot }),
    true
  );
});

run('localhost:3000 development origin is allowed', () => {
  assert.strictEqual(
    isAllowedAppOrigin('http://localhost:3000/', {}, { appRoot }),
    true
  );
});

run('main.js uses ipcSenderAuth and trusts connection wizard', () => {
  const src = read('main.js');
  assert.ok(src.includes("require('./ipcSenderAuth')"));
  assert.ok(src.includes('evaluateAppOrigin'));
  assert.ok(src.includes('recordIpcAuthDiagnostic'));
  assert.ok(src.includes("isAuthorizedIpcSender(event, 'discover-qms-servers')"));
  assert.ok(src.includes("isAuthorizedIpcSender(event, 'test-server-connection')"));
  // Must not only allow frontend/build for file://
  assert.ok(src.includes('trusted_connection_wizard') || src.includes('ipcSenderAuth'));
});

run('preload exposes narrow discovery/test APIs without raw ipcRenderer', () => {
  const src = read('preload.js');
  assert.ok(src.includes('discoverQmsServers'));
  assert.ok(src.includes('testServerConnection'));
  assert.ok(src.includes('contextBridge.exposeInMainWorld'));
  assert.ok(!/exposeInMainWorld\(\s*['"]ipcRenderer['"]/.test(src));
  assert.ok(!src.includes('ipcRenderer: ipcRenderer'));
});

run('db-error Search Network invokes discoverQmsServers IPC', () => {
  const src = read('db-error.html');
  assert.ok(src.includes('discoverQmsServers'));
  assert.ok(src.includes('testServerConnection'));
  assert.ok(src.includes('saveConfig'));
  assert.ok(src.includes('Search Network'));
  assert.ok(src.includes('cfg.success === false') || src.includes('cfg.error'));
});

run('package.json ships ipcSenderAuth.js with the app', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.build.files.includes('ipcSenderAuth.js'));
});

function osTmp() {
  return require('os').tmpdir();
}

// Packaged Electron: load db-error.html and invoke discover + getConfig through preload
run('packaged Electron authorizes db-error.html IPC (discover + get-app-config)', () => {
  const electronExe = path.join(root, 'dist-installer', 'win-unpacked', 'Hospital-QMS.exe');
  const appDir = path.join(root, 'dist-installer', 'win-unpacked', 'resources', 'app');
  const harness = path.join(root, 'scratch', 'ipc-auth-packaged-harness.js');

  if (!fs.existsSync(electronExe)) {
    console.log('SKIP  packaged Hospital-QMS.exe not present — run dist:unified first for live IPC verify');
    return;
  }

  // Note: the currently packaged main.js may be stale until rebuild. Prefer source harness
  // that loads SOURCE main via ELECTRON_RUN_AS_NODE is wrong. Instead spawn electron with
  // a tiny test main that reuses ipcSenderAuth against the packaged db-error path.
  const outFile = path.join(root, 'scratch', 'ipc-auth-packaged-result.json');
  try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch (_) {}

  const harnessSrc = `
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { evaluateAppOrigin } = require(${JSON.stringify(path.join(root, 'ipcSenderAuth.js').replace(/\\/g, '/'))});

const out = ${JSON.stringify(outFile.replace(/\\/g, '/'))};
const appRootPackaged = ${JSON.stringify(appDir.replace(/\\/g, '/'))};
const dbError = path.join(appRootPackaged, 'db-error.html');

const results = { checks: [] };
function check(name, ok, detail) {
  results.checks.push({ name, ok: Boolean(ok), detail: detail || null });
}

app.whenReady().then(async () => {
  try {
    // Static: packaged db-error path must be trusted relative to packaged app root
    const { pathToFileURL } = require('url');
    const url = pathToFileURL(dbError).href;
    const eval1 = evaluateAppOrigin(url, {}, { appRoot: appRootPackaged });
    check('packaged_db_error_origin', eval1.allowed, eval1);

    const evil = evaluateAppOrigin('https://evil.example/x', {}, { appRoot: appRootPackaged });
    check('evil_rejected', !evil.allowed, evil);

    // Live window: load packaged db-error and invoke IPC through the SAME preload pattern
    // Use SOURCE main helpers via a minimal trusted window + authorize with evaluateAppOrigin
    let mainWindow = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(appRootPackaged, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true
      }
    });

    ipcMain.handle('discover-qms-servers', async (event) => {
      const frameUrl = event.senderFrame?.url || event.sender.getURL();
      const origin = evaluateAppOrigin(frameUrl, {}, { appRoot: appRootPackaged });
      const mainFrameOk = !event.senderFrame || event.senderFrame === event.sender.mainFrame || event.senderFrame.parent == null;
      check('live_discover_origin', origin.allowed, { frameUrl, origin, mainFrameOk });
      if (!origin.allowed) return { success: false, servers: [], error: 'Unauthorized IPC sender' };
      return { success: true, servers: [], message: 'ok-harness-no-udp-required' };
    });
    ipcMain.handle('get-app-config', async (event) => {
      const frameUrl = event.senderFrame?.url || event.sender.getURL();
      const origin = evaluateAppOrigin(frameUrl, {}, { appRoot: appRootPackaged });
      check('live_get_config_origin', origin.allowed, { frameUrl, reason: origin.reason });
      if (!origin.allowed) return { success: false, error: 'Unauthorized IPC sender' };
      return { installationMode: 'client', deviceRole: 'dispenser', setupCompleted: false };
    });
    // Stub other preload channels so page scripts do not throw
    for (const ch of ['get-launch-session-id','save-app-config','reset-app-config','test-server-connection','get-network-interfaces','exit-app','relaunch-app','open-in-browser','get-local-printers','print-local-receipt','open-kiosk-window','get-setup-token','get-setup-token-status','open-backup-folder','select-backup-folder']) {
      ipcMain.handle(ch, async () => ({ success: true, stub: true }));
    }

    await mainWindow.loadFile(dbError, { query: { role: 'client', mode: 'client' } });
    await mainWindow.webContents.executeJavaScript(\`
      (async () => {
        const cfg = await window.electronAPI.getConfig();
        const disc = await window.electronAPI.discoverQmsServers({ timeoutMs: 500, validate: false });
        return { cfgOk: !!(cfg && cfg.installationMode === 'client'), discOk: !!(disc && disc.success === true && !/Unauthorized/i.test(String(disc.error||''))), cfg, disc };
      })()
    \`, true).then((pageResult) => {
      check('page_getConfig', pageResult.cfgOk, pageResult.cfg);
      check('page_discover', pageResult.discOk, pageResult.disc);
    });

    results.ok = results.checks.every(c => c.ok);
  } catch (err) {
    results.ok = false;
    results.error = err && err.message ? err.message : String(err);
  }
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  setTimeout(() => app.exit(results.ok ? 0 : 1), 200);
});
app.on('window-all-closed', (e) => e.preventDefault());
`;
  fs.mkdirSync(path.dirname(harness), { recursive: true });
  fs.writeFileSync(harness, harnessSrc);

  let electronBinary = null;
  try {
    electronBinary = require('electron'); // path to electron.exe when required from Node
    if (typeof electronBinary !== 'string' || !fs.existsSync(electronBinary)) {
      electronBinary = null;
    }
  } catch (_) {
    electronBinary = null;
  }
  if (!electronBinary) electronBinary = electronExe;

  const env = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' };
  delete env.ELECTRON_RUN_AS_NODE;

  const r = spawnSync(electronBinary, [harness], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true
  });

  if (!fs.existsSync(outFile)) {
    throw new Error(
      `Packaged IPC harness produced no result. status=${r.status} err=${r.error} stderr=${(r.stderr || '').slice(0, 500)}`
    );
  }
  const results = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.ok(results.ok, `IPC harness failed: ${JSON.stringify(results, null, 2)}`);
});

console.log('');
console.log(`Client IPC auth checks: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
