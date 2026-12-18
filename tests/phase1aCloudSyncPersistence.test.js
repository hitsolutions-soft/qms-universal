'use strict';

/**
 * ============================================================================
 * QMS Universal — Phase 1A: Permanent Cloud-Sync Connection Fix Regression Suite
 * ============================================================================
 *
 * Strictly isolated tests (temp directories, temp PostgreSQL cluster, local
 * loopback mock Head Office gateway, mocked Electron child_process.spawn).
 *
 * Zero writes to real ProgramData, .lahore-dev, production databases, or live
 * Head Office / Supabase / Vercel services.
 *
 * Scenarios covered:
 *  1. Persisted QMS_DISABLE_CLOUD_SYNC=0 remains enabled after backend restart.
 *  2. Explicitly configured administrator disable settings remain respected
 *     (OS env override, persisted .env=1, and DB registered+paused when env unset).
 *  3. Missing environment variables do not accidentally disable an already
 *     registered branch (no synthetic QMS_DISABLE_CLOUD_SYNC=1).
 *  4. Electron child processes inherit the correct configuration across
 *     packaged Universal, QMS-Dev (including mid-session .env updates), and
 *     unpackaged modes.
 *  5. Registration persists enabled state + QMS_DISABLE_CLOUD_SYNC=0 and
 *     backend restart automatically starts the publisher with valid credentials.
 *  6. An unregistered branch does not start cloud publishing without valid
 *     DPAPI credentials (even when QMS_DISABLE_CLOUD_SYNC=0 or unset).
 *  7. Existing installation identity and legacy C:\ProgramData\HospitalQMS-IBCC-Lahore
 *     credential/.env storage remain accessible read-only and untouched
 *     (never moved, modified, or deleted) alongside C:\ProgramData\HitzQMS.
 *  8. start-backend-service.bat preserves sync configuration without forcing disable.
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
module.paths.push(path.join(ROOT, 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const qmsRuntimePaths = require(path.join(ROOT, 'backend', 'config', 'qmsRuntimePaths'));
const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
const headOfficeSyncPublisher = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
const localPgPool = require(path.join(ROOT, 'backend', 'config', 'localPgPool'));
const { startIsolatedTestCluster } = require(path.join(ROOT, 'tests', 'helpers', 'isolatedTestPg'));

const PS_EXE = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name} (${Date.now() - t0}ms)`);
    console.error(`        ${err.stack || err.message}`);
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function httpRequestJson(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { 'Content-Type': 'application/json', ...headers };
    if (payload !== null) reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: reqHeaders,
      timeout: 20000
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch (_) { }
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP timeout')));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForCondition(predicate, timeoutMs = 20000, pollMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return null;
}

function createMockHeadOfficeGateway() {
  const state = {
    activationCodes: new Map(),
    installations: new Map(),
    heartbeats: [],
    ingestedEvents: []
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = raw ? JSON.parse(raw) : {}; } catch (_) { }
      const urlPath = (req.url || '').split('?')[0];

      if (req.method === 'POST' && urlPath.endsWith('/branch-activate')) {
        const code = String(parsed.activation_code || '').trim().toUpperCase();
        const entry = state.activationCodes.get(code);
        if (!entry || entry.used) {
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid or used activation code' }));
          return;
        }
        entry.used = true;
        const installationId = crypto.randomUUID();
        const apiKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;
        state.installations.set(apiKey, {
          branchId: entry.branchId,
          installationId,
          branchCode: entry.branchCode,
          branchName: entry.branchName,
          status: 'active'
        });
        const base = `http://127.0.0.1:${server.address().port}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          branch_id: entry.branchId,
          branch_code: entry.branchCode,
          branch_name: entry.branchName,
          installation_id: installationId,
          installation_code: parsed.installation_code || 'ibcc-main',
          installation_name: parsed.display_name || 'IBCC Branch Server',
          api_key: apiKey,
          ingest_endpoint: `${base}/functions/v1/branch-sync-ingest`,
          registered_at: new Date().toISOString()
        }));
        return;
      }

      if (req.method === 'POST' && urlPath.endsWith('/branch-sync-ingest')) {
        const key = String(req.headers['x-branch-key'] || '');
        const inst = state.installations.get(key);
        if (!inst) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
          return;
        }
        const nowIso = new Date().toISOString();
        // Like the real branch-sync-ingest, accept the { events: [...], ui_activity } envelope.
        if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.events)) parsed = parsed.events;
        if (Array.isArray(parsed) && parsed.length === 0) {
          state.heartbeats.push({ branchId: inst.branchId, installationId: inst.installationId, at: nowIso });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            branch_id: inst.branchId,
            installation_id: inst.installationId,
            server_time: nowIso,
            accepted_ids: [],
            accepted_count: 0,
            duplicate_count: 0
          }));
          return;
        }
        const acceptedIds = [];
        for (const ev of (Array.isArray(parsed) ? parsed : [])) {
          acceptedIds.push(ev.event_id);
          state.ingestedEvents.push(ev);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          branch_id: inst.branchId,
          installation_id: inst.installationId,
          server_time: nowIso,
          accepted_ids: acceptedIds,
          accepted_count: acceptedIds.length,
          duplicate_count: 0
        }));
        return;
      }

      if (req.method === 'GET' && urlPath.endsWith('/branch-feedback-sync')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, globalTemplates: [], qrSubmissions: [] }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Not found' }));
    });
  });

  return {
    state,
    registerInstallation(entry) {
      state.installations.set(entry.apiKey, { status: 'active', ...entry });
    },
    createActivationCode(entry) {
      state.activationCodes.set(entry.code.toUpperCase(), { used: false, ...entry });
    },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

/**
 * Evaluate the exact server.js startup env-loading block inside a clean child Node process.
 */
function createServerEnvEvaluator(tmpDir) {
  const serverCode = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
  const startMarker = '// Candidate paths for .env in development, pkg, and Electron packaged modes';
  const endMarker = '// Unconditionally scrub all legacy SUPABASE_*';
  const snippet = serverCode.slice(serverCode.indexOf(startMarker), serverCode.indexOf(endMarker));
  assert.ok(snippet.length > 200, 'Failed to locate server.js dotenv bootstrap snippet');

  const runnerPath = path.join(tmpDir, 'eval-server-env.js');
  fs.writeFileSync(
    runnerPath,
    `const fs = require('fs'); const path = require('path'); const execPath = process.execPath;\n` +
    `const __dir = ${JSON.stringify(path.join(ROOT, 'backend'))};\n` +
    snippet
      .replace(/__dirname/g, '__dir')
      .replace(/require\('\.\/config\/qmsRuntimePaths'\)/g, `require(${JSON.stringify(path.join(ROOT, 'backend', 'config', 'qmsRuntimePaths.js'))})`)
      .replace(/require\("dotenv"\)/g, `require(${JSON.stringify(path.join(ROOT, 'backend', 'node_modules', 'dotenv'))})`) +
    `\nconsole.log(JSON.stringify({ QMS_DISABLE_CLOUD_SYNC: process.env.QMS_DISABLE_CLOUD_SYNC, envPath }));\n`,
    'utf8'
  );

  return function evalServerEnv(envOverrides) {
    const cleanBase = {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      QMS_UNIVERSAL_PRODUCT: '1',
      ...envOverrides
    };
    const out = execFileSync(process.execPath, [runnerPath], {
      env: cleanBase,
      encoding: 'utf8',
      windowsHide: true
    });
    const lastLine = out.trim().split(/\r?\n/).pop();
    return JSON.parse(lastLine);
  };
}

function spawnBackendProcess(envOverrides, preloadPath = null) {
  const logs = [];
  const nodeArgs = [];
  if (preloadPath) nodeArgs.push('-r', preloadPath);
  nodeArgs.push(path.join(ROOT, 'backend', 'server.js'));
  const child = spawn(process.execPath, nodeArgs, {
    cwd: path.join(ROOT, 'backend'),
    env: envOverrides,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  child.stdout.on('data', (d) => logs.push(d.toString('utf8')));
  child.stderr.on('data', (d) => logs.push(d.toString('utf8')));
  return {
    child,
    getLogs: () => logs.join(''),
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch (_) { }
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
}

/**
 * Run main.js in an isolated subprocess with mocked Electron & child_process.spawn
 * to verify exact childEnv propagation for startBackend() and buildBackendChildEnv().
 */
function runElectronMainHarness(tmpDir, { isPackaged, envOverrides = {}, runtimeEnvContent = null, updateRuntimeEnvBeforeRestart = null }) {
  const harnessDir = fs.mkdtempSync(path.join(tmpDir, 'electron-harness-'));
  const reportPath = path.join(harnessDir, 'report.json');
  const harnessScript = path.join(harnessDir, 'run-main.js');
  const userDataDir = path.join(harnessDir, 'user-data');
  const runtimeDir = path.join(harnessDir, 'runtime');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  if (runtimeEnvContent !== null) {
    fs.writeFileSync(path.join(runtimeDir, '.env'), runtimeEnvContent, 'utf8');
  }

  fs.writeFileSync(
    harnessScript,
    `
'use strict';
const Module = require('module');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const repoRoot = ${JSON.stringify(ROOT)};
const userDataDir = ${JSON.stringify(userDataDir)};
const runtimeDir = ${JSON.stringify(runtimeDir)};
const reportPath = ${JSON.stringify(reportPath)};
const updateAfterFirstSpawn = ${JSON.stringify(updateRuntimeEnvBeforeRestart)};
const isPackagedFlag = ${JSON.stringify(Boolean(isPackaged))};

const spawnedCalls = [];

const electronMock = {
  app: {
    isPackaged: isPackagedFlag,
    name: 'hitzqms-test',
    getPath: () => userDataDir,
    setPath: () => {},
    getAppPath: () => repoRoot,
    requestSingleInstanceLock: () => false,
    quit: () => {},
    exit: () => {},
    on: () => {},
    once: () => {},
    whenReady: () => new Promise(() => {})
  },
  BrowserWindow: class MockBW { static getAllWindows() { return []; } },
  shell: { openExternal: () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
  dialog: { showMessageBox: async () => ({ response: 0 }), showErrorBox: () => {} },
  powerSaveBlocker: { start: () => 1, stop: () => {}, isStarted: () => false },
  powerMonitor: { on: () => {} },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }), getAllDisplays: () => [] }
};

const origCp = require('child_process');
const cpMock = {
  ...origCp,
  spawn: (cmd, args, opts) => {
    spawnedCalls.push({ cmd, args, env: opts && opts.env ? { ...opts.env } : {} });
    const fake = new EventEmitter();
    fake.pid = 77777 + spawnedCalls.length;
    fake.unref = () => {};
    fake.kill = () => {};
    return fake;
  }
};

const origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return electronMock;
  if (request === 'child_process') return cpMock;
  return origLoad.apply(this, arguments);
};

const mainExports = require(path.join(repoRoot, 'main.js'));
mainExports.startBackend(5291);

let midSessionRestartChildEnv = null;
if (updateAfterFirstSpawn !== null) {
  fs.writeFileSync(path.join(runtimeDir, '.env'), updateAfterFirstSpawn, 'utf8');
  midSessionRestartChildEnv = mainExports.buildBackendChildEnv({
    baseEnv: process.env,
    portToUse: 5292,
    backendDir: path.join(repoRoot, 'backend'),
    packaged: false,
    lahoreDev: true,
    peshawarDev: false,
    universalProduct: true
  });
}

const directProdUnset = mainExports.buildBackendChildEnv({
  baseEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  portToUse: 5200,
  backendDir: path.join(repoRoot, 'backend'),
  packaged: true,
  lahoreDev: false,
  peshawarDev: false,
  universalProduct: true,
  explicitOsFlag: undefined
});

const directProdEmpty = mainExports.buildBackendChildEnv({
  baseEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, QMS_DISABLE_CLOUD_SYNC: '   ' },
  portToUse: 5200,
  backendDir: path.join(repoRoot, 'backend'),
  packaged: true,
  lahoreDev: false,
  peshawarDev: false,
  universalProduct: true,
  explicitOsFlag: undefined
});

const directProdExplicitZero = mainExports.buildBackendChildEnv({
  baseEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, QMS_DISABLE_CLOUD_SYNC: '0' },
  portToUse: 5200,
  backendDir: path.join(repoRoot, 'backend'),
  packaged: true,
  lahoreDev: false,
  peshawarDev: false,
  universalProduct: true,
  explicitOsFlag: '0'
});

const directProdExplicitOne = mainExports.buildBackendChildEnv({
  baseEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, QMS_DISABLE_CLOUD_SYNC: '1' },
  portToUse: 5200,
  backendDir: path.join(repoRoot, 'backend'),
  packaged: true,
  lahoreDev: false,
  peshawarDev: false,
  universalProduct: true,
  explicitOsFlag: '1'
});

fs.writeFileSync(reportPath, JSON.stringify({
  spawnedCount: spawnedCalls.length,
  spawns: spawnedCalls.map((s) => ({
    hasDisableKey: Object.prototype.hasOwnProperty.call(s.env, 'QMS_DISABLE_CLOUD_SYNC'),
    QMS_DISABLE_CLOUD_SYNC: s.env.QMS_DISABLE_CLOUD_SYNC,
    PORT: s.env.PORT,
    NODE_ENV: s.env.NODE_ENV
  })),
  directProdUnset: {
    hasKey: Object.prototype.hasOwnProperty.call(directProdUnset, 'QMS_DISABLE_CLOUD_SYNC'),
    value: directProdUnset.QMS_DISABLE_CLOUD_SYNC
  },
  directProdEmpty: {
    hasKey: Object.prototype.hasOwnProperty.call(directProdEmpty, 'QMS_DISABLE_CLOUD_SYNC'),
    value: directProdEmpty.QMS_DISABLE_CLOUD_SYNC
  },
  directProdExplicitZero: directProdExplicitZero.QMS_DISABLE_CLOUD_SYNC,
  directProdExplicitOne: directProdExplicitOne.QMS_DISABLE_CLOUD_SYNC,
  midSessionRestartDisableFlag: midSessionRestartChildEnv ? midSessionRestartChildEnv.QMS_DISABLE_CLOUD_SYNC : null
}), 'utf8');
process.exit(0);
`,
    'utf8'
  );

  const cleanEnv = {
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.PATH,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    APPDATA: userDataDir,
    LOCALAPPDATA: userDataDir,
    QMS_RUNTIME_ROOT: runtimeDir,
    QMS_DEV_USER_DATA: userDataDir,
    QMS_LAHORE_USER_DATA: userDataDir,
    ...envOverrides
  };
  for (const [k, v] of Object.entries(cleanEnv)) {
    if (v === undefined) delete cleanEnv[k];
  }

  const res = spawnSync(process.execPath, [harnessScript], {
    cwd: ROOT,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true
  });
  assert.strictEqual(res.status, 0, `Electron harness failed (exit=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
}

async function main() {
  console.log('========================================================================');
  console.log('  QMS Universal — Phase 1A Permanent Cloud-Sync Connection Fix Tests');
  console.log('========================================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-phase1a-'));
  const gateway = createMockHeadOfficeGateway();
  const gatewayBaseUrl = await gateway.start();
  let cluster = null;

  try {
    const evalServerEnv = createServerEnvEvaluator(tmpRoot);

    // ------------------------------------------------------------------------
    // TEST 1: Missing env vars & qmsRuntimePaths do not force sync disabled
    // ------------------------------------------------------------------------
    await runTest('1. Missing env vars & applyUniversalProductDefaults never synthesize QMS_DISABLE_CLOUD_SYNC=1', () => {
      const env1 = {};
      qmsRuntimePaths.applyUniversalProductDefaults(env1);
      assert.strictEqual(env1.QMS_UNIVERSAL_PRODUCT, '1');
      assert.strictEqual(env1.QMS_DISABLE_CLOUD_SYNC, undefined);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(env1, 'QMS_DISABLE_CLOUD_SYNC'), false);

      const env2 = {};
      qmsRuntimePaths.applyLahoreProductDefaults(env2);
      assert.strictEqual(env2.QMS_DISABLE_CLOUD_SYNC, undefined);

      // server.js production bootstrap with NO .env and NO OS var leaves QMS_DISABLE_CLOUD_SYNC undefined
      const emptyProgramData = path.join(tmpRoot, 'empty-pd');
      fs.mkdirSync(emptyProgramData, { recursive: true });
      const res = evalServerEnv({
        ALLUSERSPROFILE: emptyProgramData,
        PROGRAMDATA: emptyProgramData,
        DOTENV_CONFIG_PATH: path.join(emptyProgramData, 'nonexistent.env')
      });
      assert.strictEqual(res.QMS_DISABLE_CLOUD_SYNC, undefined, 'Missing .env and OS var must NOT synthesize QMS_DISABLE_CLOUD_SYNC=1 in production');

      // Authoritative policy: registered branch with missing env var MUST start
      const polRegistered = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        env: {},
        headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
        hasCredentials: true
      });
      assert.strictEqual(polRegistered.shouldStart, true);
      assert.strictEqual(polRegistered.isPaused, false);

      // Provisioned DPAPI vault with default seed head_office_config (unpaired) and missing env var MUST start
      const polProvisioned = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        env: {},
        headOfficeConfig: { pairingStatus: 'unpaired', enabled: false, autoSyncEnabled: true },
        hasCredentials: true
      });
      assert.strictEqual(polProvisioned.shouldStart, true);
      assert.strictEqual(polProvisioned.isPaused, false);
    });

    // ------------------------------------------------------------------------
    // TEST 2: Persisted QMS_DISABLE_CLOUD_SYNC=0 & explicit admin disable precedence
    // ------------------------------------------------------------------------
    await runTest('2. Persisted QMS_DISABLE_CLOUD_SYNC=0 stays enabled and explicit admin disable is respected', () => {
      const precPd = path.join(tmpRoot, 'prec-pd');
      const univDir = path.join(precPd, 'HitzQMS');
      fs.mkdirSync(univDir, { recursive: true });
      const univEnv = path.join(univDir, '.env');

      // 2a. Persisted .env = 0 with unset OS env -> '0'
      fs.writeFileSync(univEnv, 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
      const rZero = evalServerEnv({ ALLUSERSPROFILE: precPd, PROGRAMDATA: precPd });
      assert.strictEqual(rZero.QMS_DISABLE_CLOUD_SYNC, '0');
      assert.strictEqual(path.resolve(rZero.envPath), path.resolve(univEnv));

      // 2b. Empty string in OS env does NOT override persisted .env = 0
      const rEmptyOs = evalServerEnv({ ALLUSERSPROFILE: precPd, PROGRAMDATA: precPd, QMS_DISABLE_CLOUD_SYNC: '' });
      assert.strictEqual(rEmptyOs.QMS_DISABLE_CLOUD_SYNC, '0');

      // 2c. Explicit OS override = 1 overrides persisted .env = 0 (admin disable respected)
      const rOsDisable = evalServerEnv({ ALLUSERSPROFILE: precPd, PROGRAMDATA: precPd, QMS_DISABLE_CLOUD_SYNC: '1' });
      assert.strictEqual(rOsDisable.QMS_DISABLE_CLOUD_SYNC, '1');

      // 2d. Persisted .env = 1 with unset OS env -> '1' (admin disable respected)
      fs.writeFileSync(univEnv, 'QMS_DISABLE_CLOUD_SYNC=1\n', 'utf8');
      const rEnvDisable = evalServerEnv({ ALLUSERSPROFILE: precPd, PROGRAMDATA: precPd });
      assert.strictEqual(rEnvDisable.QMS_DISABLE_CLOUD_SYNC, '1');

      // 2e. Full Phase 1A-R1 configuration precedence matrix (OS x .env x DB x credentials x DB errors)
      // (i) OS unset, .env=0, DB paused (enabled=false OR autoSyncEnabled=false) -> MUST stay PAUSED!
      const polDotenvZeroDbPaused1 = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: undefined,
        dotenvDisableFlag: '0',
        headOfficeConfig: { pairingStatus: 'registered', enabled: false, autoSyncEnabled: false },
        hasCredentials: true
      });
      assert.strictEqual(polDotenvZeroDbPaused1.shouldStart, false, 'dotenv=0 must NEVER override DB paused (enabled=false, auto=false)');
      assert.strictEqual(polDotenvZeroDbPaused1.isPaused, true);
      assert.strictEqual(polDotenvZeroDbPaused1.pauseReason, 'db_paused');
      assert.ok(polDotenvZeroDbPaused1.conflictWarning, 'Expected conflict warning when dotenv=0 conflicts with DB pause');

      const polDotenvZeroDbPaused2 = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: undefined,
        dotenvDisableFlag: '0',
        headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: false },
        hasCredentials: true
      });
      assert.strictEqual(polDotenvZeroDbPaused2.shouldStart, false, 'dotenv=0 must NEVER override DB paused (autoSyncEnabled=false)');
      assert.strictEqual(polDotenvZeroDbPaused2.pauseReason, 'db_paused');

      // (ii) OS unset, .env=1, DB enabled -> PAUSED (legacy fail-safe .env=1 respected)
      const polDotenvOneDbEnabled = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: undefined,
        dotenvDisableFlag: '1',
        headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
        hasCredentials: true
      });
      assert.strictEqual(polDotenvOneDbEnabled.shouldStart, false);
      assert.strictEqual(polDotenvOneDbEnabled.isPaused, true);
      assert.strictEqual(polDotenvOneDbEnabled.pauseReason, 'env_disabled');

      // (iii) OS=1, DB enabled -> PAUSED (explicit OS kill-switch always wins)
      const polOsOneDbEnabled = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: '1',
        dotenvDisableFlag: '0',
        headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
        hasCredentials: true
      });
      assert.strictEqual(polOsOneDbEnabled.shouldStart, false);
      assert.strictEqual(polOsOneDbEnabled.isPaused, true);
      assert.strictEqual(polOsOneDbEnabled.pauseReason, 'os_disabled');

      // (iv) OS=0, DB paused -> PAUSED (OS=0 is NOT a force-enable override!)
      const polOsZeroDbPaused = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: '0',
        dotenvDisableFlag: '0',
        headOfficeConfig: { pairingStatus: 'registered', enabled: false, autoSyncEnabled: false },
        hasCredentials: true
      });
      assert.strictEqual(polOsZeroDbPaused.shouldStart, false, 'OS=0 must NOT force-enable over DB pause');
      assert.strictEqual(polOsZeroDbPaused.isPaused, true);
      assert.strictEqual(polOsZeroDbPaused.pauseReason, 'db_paused');

      // (v) OS=0, .env=1, DB enabled -> PAUSED (OS=0 does not force-enable over persisted .env=1)
      const polOsZeroDotenvOne = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: '0',
        dotenvDisableFlag: '1',
        headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
        hasCredentials: true
      });
      assert.strictEqual(polOsZeroDotenvOne.shouldStart, false, 'OS=0 must NOT force-enable over persisted .env=1');
      assert.strictEqual(polOsZeroDotenvOne.pauseReason, 'env_disabled');

      // (vi) OS unset, .env missing, DB enabled -> START
      const polMissingEnvDbEnabled = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: undefined,
        dotenvDisableFlag: undefined,
        headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
        hasCredentials: true
      });
      assert.strictEqual(polMissingEnvDbEnabled.shouldStart, true);
      assert.strictEqual(polMissingEnvDbEnabled.isPaused, false);
      assert.strictEqual(polMissingEnvDbEnabled.configRowMissing, false);

      // (vii) OS unset, DB read error -> FAIL CLOSED (do NOT start!)
      const polDbErr = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: undefined,
        dotenvDisableFlag: '0',
        headOfficeConfig: null,
        headOfficeConfigError: new Error('ECONNREFUSED PostgreSQL unreachable'),
        hasCredentials: true
      });
      assert.strictEqual(polDbErr.shouldStart, false, 'DB read error MUST fail closed');
      assert.strictEqual(polDbErr.pauseReason, 'db_config_error');
      assert.ok(polDbErr.configReadError && polDbErr.configReadError.includes('ECONNREFUSED'));

      // (viii) Missing configuration row (headOfficeConfig=null, NO error) distinct from DB read error -> START
      const polMissingRow = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: undefined,
        dotenvDisableFlag: undefined,
        headOfficeConfig: null,
        headOfficeConfigError: null,
        hasCredentials: true
      });
      assert.strictEqual(polMissingRow.shouldStart, true, 'Missing config row without DB error must not block provisioned branch');
      assert.strictEqual(polMissingRow.configRowMissing, true);
      assert.strictEqual(polMissingRow.configReadError, null);

      // (ix) Missing / invalid DPAPI credentials NEVER start even with OS=0, .env=0, DB enabled
      const polUnreg = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        osDisableFlag: '0',
        dotenvDisableFlag: '0',
        headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
        hasCredentials: false
      });
      assert.strictEqual(polUnreg.shouldStart, false);
      assert.strictEqual(polUnreg.pauseReason, 'unconfigured');
    });

    // ------------------------------------------------------------------------
    // TEST 3: Electron child-process environment propagation (main.js)
    // ------------------------------------------------------------------------
    await runTest('3. Electron child processes inherit correct sync config without synthesizing disable', () => {
      // 3a. QMS-Dev mode: .env starts at 1, then updates to 0 before second startBackend() -> child picks up 0!
      const devReport = runElectronMainHarness(tmpRoot, {
        isPackaged: false,
        envOverrides: {
          QMS_DEV: '1',
          QMS_LAHORE_DEV: '1',
          LOCAL_PG_PORT: '5435',
          PORT: '5291'
        },
        runtimeEnvContent: 'QMS_DISABLE_CLOUD_SYNC=1\nLOCAL_PG_PORT=5435\n',
        updateRuntimeEnvBeforeRestart: 'QMS_DISABLE_CLOUD_SYNC=0\nLOCAL_PG_PORT=5435\n'
      });

      assert.strictEqual(devReport.spawnedCount, 1, 'Expected initial backend spawn in dev harness');
      assert.strictEqual(devReport.spawns[0].QMS_DISABLE_CLOUD_SYNC, '1', 'Initial spawn reflects .env=1');
      assert.strictEqual(devReport.midSessionRestartDisableFlag, '0', 'Restart childEnv reflects updated .env=0 (not stale cached 1)');

      // 3a-ii. Fresh Electron launch with persisted .env=0 spawns backend child with '0'
      const devZeroReport = runElectronMainHarness(tmpRoot, {
        isPackaged: false,
        envOverrides: {
          QMS_DEV: '1',
          QMS_LAHORE_DEV: '1',
          LOCAL_PG_PORT: '5435',
          PORT: '5294'
        },
        runtimeEnvContent: 'QMS_DISABLE_CLOUD_SYNC=0\nLOCAL_PG_PORT=5435\n'
      });
      assert.strictEqual(devZeroReport.spawns[0].QMS_DISABLE_CLOUD_SYNC, '0', 'Fresh Electron launch must propagate persisted .env=0 to backend child');

      // 3b. Direct packaged Universal production childEnv checks (no synthetic '1', strips empty strings, preserves explicit overrides)
      assert.strictEqual(devReport.directProdUnset.hasKey, false, 'Packaged production must NOT synthesize QMS_DISABLE_CLOUD_SYNC');
      assert.strictEqual(devReport.directProdEmpty.hasKey, false, 'Packaged production must delete empty-string QMS_DISABLE_CLOUD_SYNC');
      assert.strictEqual(devReport.directProdExplicitZero, '0', 'Packaged production must preserve explicit OS QMS_DISABLE_CLOUD_SYNC=0');
      assert.strictEqual(devReport.directProdExplicitOne, '1', 'Packaged production must preserve explicit OS QMS_DISABLE_CLOUD_SYNC=1');

      // 3c. Explicit OS override in dev mode remains respected over .env=0
      const devOverrideReport = runElectronMainHarness(tmpRoot, {
        isPackaged: false,
        envOverrides: {
          QMS_DEV: '1',
          QMS_LAHORE_DEV: '1',
          QMS_DISABLE_CLOUD_SYNC: '1',
          LOCAL_PG_PORT: '5435',
          PORT: '5293'
        },
        runtimeEnvContent: 'QMS_DISABLE_CLOUD_SYNC=0\nLOCAL_PG_PORT=5435\n'
      });
      assert.strictEqual(devOverrideReport.spawns[0].QMS_DISABLE_CLOUD_SYNC, '1', 'Explicit OS disable override must remain respected in Electron child');
    });

    // ------------------------------------------------------------------------
    // TEST 4: start-backend-service.bat preserves sync configuration
    // ------------------------------------------------------------------------
    await runTest('4. start-backend-service.bat does not override or disable QMS_DISABLE_CLOUD_SYNC', () => {
      const batPath = path.join(ROOT, 'installer', 'backend', 'start-backend-service.bat');
      const batSrc = fs.readFileSync(batPath, 'utf8');
      const nonCommentLines = batSrc
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/^rem\b/i.test(l) && !l.startsWith('::'));
      const settingDisableLines = nonCommentLines.filter((l) => /set\s+"?QMS_DISABLE_CLOUD_SYNC\s*=/i.test(l));
      assert.deepStrictEqual(
        settingDisableLines,
        [],
        `start-backend-service.bat must never set or clear QMS_DISABLE_CLOUD_SYNC, found: ${JSON.stringify(settingDisableLines)}`
      );
      assert.ok(batSrc.includes('QMS_UNIVERSAL_PRODUCT=1'), 'start-backend-service.bat must identify universal product');
      assert.ok(batSrc.includes('C:\\ProgramData\\HitzQMS'), 'start-backend-service.bat must target C:\\ProgramData\\HitzQMS');
    });

    // ------------------------------------------------------------------------
    // TEST 5: Legacy C:\ProgramData\HospitalQMS-IBCC-Lahore -> HitzQMS upgrade preservation
    // ------------------------------------------------------------------------
    await runTest('5. Legacy HospitalQMS-IBCC-Lahore credentials, DPAPI vault, and .env remain readable and untouched without moving/deleting', () => {
      const upgradePd = path.join(tmpRoot, 'upgrade-pd');
      const legacyDir = path.join(upgradePd, 'HospitalQMS-IBCC-Lahore');
      const legacyVaultDir = path.join(legacyDir, 'vault');
      const universalDir = path.join(upgradePd, 'HitzQMS');
      const branch1Dir = path.join(upgradePd, 'HospitalQMS');
      fs.mkdirSync(legacyVaultDir, { recursive: true });
      fs.mkdirSync(universalDir, { recursive: true });
      fs.mkdirSync(branch1Dir, { recursive: true });

      // 5a. Legacy .env fallback when HitzQMS\.env does not yet exist
      const legacyEnvPath = path.join(legacyDir, '.env');
      const legacyEnvOriginal = 'QMS_DISABLE_CLOUD_SYNC=0\nLEGACY_MARKER=preserved\n';
      fs.writeFileSync(legacyEnvPath, legacyEnvOriginal, 'utf8');

      const loadedFromLegacy = evalServerEnv({
        ALLUSERSPROFILE: upgradePd,
        PROGRAMDATA: upgradePd
      });
      assert.strictEqual(loadedFromLegacy.QMS_DISABLE_CLOUD_SYNC, '0', 'Upgraded Universal backend must load QMS_DISABLE_CLOUD_SYNC=0 from legacy .env when HitzQMS/.env absent');
      assert.strictEqual(path.resolve(loadedFromLegacy.envPath), path.resolve(legacyEnvPath));

      // Verify legacy .env was NOT moved or deleted
      assert.strictEqual(fs.existsSync(legacyEnvPath), true, 'Legacy .env must remain in place');
      assert.strictEqual(fs.readFileSync(legacyEnvPath, 'utf8'), legacyEnvOriginal, 'Legacy .env contents must remain untouched');
      assert.strictEqual(fs.existsSync(path.join(universalDir, '.env')), false, 'No copy/move of legacy .env should occur');

      // 5b. Legacy DPAPI vault (encrypted with legacy salt hitzqms-ibcc-lahore-branch-vault-v1)
      const legacyCreds = {
        installationId: crypto.randomUUID(),
        branchId: crypto.randomUUID(),
        apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
        endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
        branchCode: 'IBCC-LHR',
        branchName: 'IBCC Lahore Regional Office'
      };
      const legacySaltB64 = Buffer.from('hitzqms-ibcc-lahore-branch-vault-v1', 'utf8').toString('base64');
      const plainB64 = Buffer.from(JSON.stringify(legacyCreds), 'utf8').toString('base64');
      const psScript = `Add-Type -AssemblyName System.Security; $c=[System.Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String('${plainB64}'),[Convert]::FromBase64String('${legacySaltB64}'),[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($c)`;
      const legacyCipher = execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', psScript], { encoding: 'utf8', windowsHide: true }).trim();

      const legacyVaultFile = path.join(legacyVaultDir, 'branch_installation.dpapi');
      const legacyVaultContent = JSON.stringify({
        version: '1.0.0',
        mode: 'windows_dpapi',
        scope: 'CurrentUser',
        ciphertext: legacyCipher,
        savedAt: new Date().toISOString()
      }, null, 2);
      fs.writeFileSync(legacyVaultFile, legacyVaultContent, 'utf8');

      // Test reading legacy vault under Universal product env (with mocked SYSTEM SID in test mode)
      const savedEnv = { ...process.env };
      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_PESHAWAR_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.ALLUSERSPROFILE = upgradePd;
        process.env.PROGRAMDATA = upgradePd;

        branchVault.resetCache();
        branchVault.setSidResolverForTest(() => 'S-1-5-18');

        // Confirm legacy vault path is recognized as a production vault context
        assert.strictEqual(
          branchVault.isProductionVaultContext({ ...process.env, NODE_ENV: 'development' }, legacyVaultDir),
          true,
          'Legacy HospitalQMS-IBCC-Lahore vault path must be recognized as a production machine ProgramData root'
        );

        const summary = branchVault.getVaultSummary({ forceProduction: true, forceReload: true });
        assert.strictEqual(summary.configured, true, `Legacy DPAPI vault must be readable after upgrade: ${JSON.stringify(summary)}`);
        assert.strictEqual(summary.vaultPathSource, 'legacy_fallback');
        assert.strictEqual(summary.installationId, legacyCreds.installationId);
        assert.strictEqual(summary.branchId, legacyCreds.branchId);

        const decrypted = branchVault.getCredentials({ forceProduction: true, forceReload: true });
        assert.strictEqual(decrypted.apiKey, legacyCreds.apiKey);
        assert.strictEqual(decrypted.installationId, legacyCreds.installationId);
        assert.strictEqual(decrypted.branchId, legacyCreds.branchId);

        // Verify legacy vault file was NOT moved, modified, or deleted
        assert.strictEqual(fs.existsSync(legacyVaultFile), true);
        assert.strictEqual(fs.readFileSync(legacyVaultFile, 'utf8'), legacyVaultContent);
        assert.strictEqual(fs.existsSync(path.join(universalDir, 'vault', 'branch_installation.dpapi')), false);

        // 5b-ii. Non-SYSTEM SID MUST be rejected on legacy fallback vault (simulated SID enforcement)
        branchVault.resetCache();
        branchVault.setSidResolverForTest(() => 'S-1-5-21-999999999-999999999-999999999-1001');
        assert.throws(
          () => branchVault.getCredentials({ forceProduction: true, forceReload: true }),
          (err) => err && err.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED',
          'Non-SYSTEM caller must be rejected when accessing legacy HospitalQMS-IBCC-Lahore vault'
        );

        // 5b-iii. Explicit disconnect writes durable suppression marker and prevents legacy resurrection
        // without touching or deleting the legacy vault file!
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        assert.strictEqual(branchVault.isLegacyFallbackSuppressed(), true, 'Suppression marker must exist after disconnect');
        assert.strictEqual(fs.existsSync(legacyVaultFile), true, 'Legacy vault file must NOT be deleted on disconnect');
        assert.strictEqual(fs.readFileSync(legacyVaultFile, 'utf8'), legacyVaultContent, 'Legacy vault file must remain byte-for-byte untouched');

        // Simulate restart (resetCache): credentials MUST NOT resurrect from legacy fallback
        branchVault.resetCache();
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, 'Disconnected branch must NOT resurrect legacy credentials after restart');
        const postDiscSummary = branchVault.getVaultSummary({ forceProduction: true, forceReload: true });
        assert.strictEqual(postDiscSummary.configured, false);
        assert.strictEqual(postDiscSummary.legacyFallbackSuppressed, true);

        // 5b-iv. New successful activation clears suppression marker and restores access to new primary credentials
        const newCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-NEW',
          branchName: 'IBCC Re-Activated Branch'
        };
        branchVault.saveCredentials(newCreds, { forceProduction: true });
        assert.strictEqual(branchVault.isLegacyFallbackSuppressed(), false, 'New successful activation must clear suppression marker');
        branchVault.resetCache();
        const reloadedNew = branchVault.getCredentials({ forceProduction: true, forceReload: true });
        assert.strictEqual(reloadedNew.installationId, newCreds.installationId);
        assert.strictEqual(reloadedNew.apiKey, newCreds.apiKey);
        assert.strictEqual(fs.readFileSync(legacyVaultFile, 'utf8'), legacyVaultContent, 'Legacy vault still untouched after new primary activation');

        // 5b-v. URL change (reason='url_changed') clears primary and suppresses legacy fallback
        branchVault.clearCredentials({ forceProduction: true, reason: 'url_changed' });
        branchVault.resetCache();
        assert.strictEqual(branchVault.isLegacyFallbackSuppressed(), true, 'URL change must suppress legacy fallback');
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, 'URL change must prevent old legacy credentials from reloading');

        // 5b-vi. Isolated dev mode resolveVaultDir() must NEVER escape QMS_RUNTIME_ROOT (fail closed when unset)
        process.env.QMS_DEV = '1';
        process.env.QMS_LAHORE_DEV = '1';
        delete process.env.QMS_RUNTIME_ROOT;
        assert.throws(
          () => branchVault.resolveVaultDir(),
          (err) => err && err.code === 'QMS_LAHORE_MISSING_RUNTIME_ROOT',
          'resolveVaultDir() in isolated dev mode must fail closed rather than escaping QMS_RUNTIME_ROOT'
        );
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;

        // 5c. Legacy PostgreSQL credentials.json read-only fallback (while refusing Branch 1 HospitalQMS)
        const legacyPgCredPath = path.join(legacyDir, 'credentials.json');
        const legacyPgRaw = JSON.stringify({
          host: '127.0.0.1',
          port: 5436,
          database: 'hospital_qms',
          user: 'qms_app',
          password: 'legacy-test-password'
        });
        fs.writeFileSync(legacyPgCredPath, legacyPgRaw, 'utf8');
        fs.writeFileSync(
          path.join(branch1Dir, 'credentials.json'),
          JSON.stringify({ host: '127.0.0.1', port: 5433, database: 'hospital_qms', user: 'qms_app', password: 'branch1-do-not-read' }),
          'utf8'
        );
        const loadedPg = localPgPool._loadCredentials({
          NODE_ENV: 'production',
          QMS_UNIVERSAL_PRODUCT: '1',
          QMS_BRANCH_KEY: 'qms-universal',
          ALLUSERSPROFILE: upgradePd,
          PROGRAMDATA: upgradePd
        });
        assert.ok(loadedPg, 'Universal product must read legacy HospitalQMS-IBCC-Lahore/credentials.json when HitzQMS/credentials.json is absent');
        assert.strictEqual(loadedPg.port, 5436);
        assert.strictEqual(loadedPg.password, 'legacy-test-password');
        assert.strictEqual(fs.readFileSync(legacyPgCredPath, 'utf8'), legacyPgRaw, 'Legacy credentials.json must remain untouched');
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) { }
        try { branchVault.setSidResolverForTest(null); } catch (_) { }
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TESTS 6-8: Live isolated PostgreSQL + Registration + Cold Backend Restarts
    // ------------------------------------------------------------------------
    cluster = await startIsolatedTestCluster({ tmpPrefix: 'hitzqms-p1a-pg-' });

    // Create a test-only HTTPS preload forwarding ONLY mock-headoffice.hitzqms.test to our local loopback mock gateway
    const gwPort = Number(new URL(gatewayBaseUrl).port);
    const httpsPreloadPath = path.join(cluster.runtimeDir, 'mock-https-redirect.cjs');
    fs.writeFileSync(
      httpsPreloadPath,
      [
        "'use strict';",
        "const http = require('http');",
        "const https = require('https');",
        "https.request = function(urlOrOpts, optsOrCb, maybeCb) {",
        "  const opts = typeof urlOrOpts === 'string' || urlOrOpts instanceof URL",
        "    ? Object.assign({ hostname: new URL(urlOrOpts).hostname, path: new URL(urlOrOpts).pathname + new URL(urlOrOpts).search }, typeof optsOrCb === 'object' ? optsOrCb : {})",
        "    : Object.assign({}, urlOrOpts);",
        "  const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;",
        "  const host = String(opts.hostname || opts.host || '').toLowerCase();",
        "  if (host === 'mock-headoffice.hitzqms.test') {",
        `    return http.request({ hostname: '127.0.0.1', port: ${gwPort}, path: opts.path || '/functions/v1/branch-sync-ingest', method: opts.method || 'POST', headers: Object.assign({}, opts.headers, { host: '127.0.0.1' }), timeout: opts.timeout }, cb);`,
        "  }",
        "  throw new Error('Blocked unexpected external HTTPS host in Phase 1A test: ' + host);",
        "};"
      ].join('\n'),
      'utf8'
    );

    const envFilePath = path.join(cluster.runtimeDir, '.env');
    fs.writeFileSync(path.join(cluster.runtimeDir, 'credentials.json'), JSON.stringify(cluster.appCfg, null, 2), 'utf8');
    fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=1\n', 'utf8');

    // ------------------------------------------------------------------------
    // TEST 6: Registration via headOffice.js persists enabled state, QMS_DISABLE_CLOUD_SYNC=0, and starts publisher
    // ------------------------------------------------------------------------
    let registeredBranchId = null;
    let registeredInstallId = null;
    let registeredApiKey = null;

    await runTest('6. POST /api/settings/head-office/register persists enabled=true, QMS_DISABLE_CLOUD_SYNC=0, and starts publisher', async () => {
      const savedEnv = { ...process.env };
      const pool = new Pool(cluster.appCfg);
      let appServer = null;

      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_LAHORE_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = cluster.runtimeDir;
        process.env.DOTENV_CONFIG_PATH = envFilePath;
        process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
        process.env.QMS_DISABLE_CLOUD_SYNC = '1';

        const dal = require(path.join(ROOT, 'backend', 'config', 'dal'));
        const jwtSecretService = require(path.join(ROOT, 'backend', 'services', 'jwtSecretService'));
        const headOfficeFeedbackSyncWorker = require(path.join(ROOT, 'backend', 'services', 'headOfficeFeedbackSyncWorker'));
        jwtSecretService.initJwtSecrets();

        localPgPool._pool = pool;
        localPgPool._state = 'CONNECTED';
        headOfficeSyncPublisher.setPool(pool);
        headOfficeFeedbackSyncWorker.setPool(pool);
        branchVault.resetCache();

        const headOfficeRouter = require(path.join(ROOT, 'backend', 'routes', 'headOffice'));
        const syncRouter = require(path.join(ROOT, 'backend', 'routes', 'sync'));
        const headOfficeWorker = require(path.join(ROOT, 'backend', 'services', 'headOfficeWorker'));
        const app = express();
        app.use(express.json());
        app.use('/api/settings/head-office', headOfficeRouter);
        app.use('/api/sync', syncRouter);

        const port = await getFreePort();
        await new Promise((resolve) => { appServer = app.listen(port, '127.0.0.1', resolve); });

        // Ensure an admin user exists in the isolated test DB for authenticateToken
        const adminId = crypto.randomUUID();
        await pool.query(
          `INSERT INTO users (id, username, password, role, is_active)
           VALUES ($1, 'p1a_admin', 'not-used-jwt-test', 'admin', TRUE)
           ON CONFLICT (username) DO NOTHING`,
          [adminId]
        );
        const { rows: adminRows } = await pool.query(`SELECT * FROM users WHERE username = 'p1a_admin' LIMIT 1`);
        const admin = adminRows[0];
        const token = jwt.sign(
          { userId: admin.id, username: admin.username, role: 'admin', tokenVersion: admin.token_version ?? 1 },
          jwtSecretService.getJwtSecret(),
          { expiresIn: '1h' }
        );

        // 6a. Unified credential eligibility: legacy worker creds ONLY (no DPAPI vault) MUST NEVER report healthy publisher!
        const origLegacyHas = headOfficeWorker.hasCredentials;
        try {
          headOfficeWorker.hasCredentials = () => true;
          const hoLegacyOnly = await httpRequestJson(port, 'GET', '/api/settings/head-office', { Authorization: `Bearer ${token}` });
          assert.strictEqual(hoLegacyOnly.statusCode, 200);
          assert.strictEqual(hoLegacyOnly.body.hasPublisherCredentials, false, 'Legacy worker creds must not count as publisher credentials');
          assert.strictEqual(hoLegacyOnly.body.hasCredentials, false);
          assert.strictEqual(hoLegacyOnly.body.isRegistered, false);
          assert.strictEqual(hoLegacyOnly.body.hasLegacyWorkerCredentials, true);
          assert.strictEqual(hoLegacyOnly.body.syncHealth, 'legacy_only', 'Legacy-only creds must NEVER report healthy');

          const syncLegacyOnly = await httpRequestJson(port, 'GET', '/api/sync/status', { Authorization: `Bearer ${token}` });
          assert.strictEqual(syncLegacyOnly.statusCode, 200);
          assert.strictEqual(syncLegacyOnly.body.hasPublisherCredentials, false);
          assert.strictEqual(syncLegacyOnly.body.isRegistered, false);
          assert.strictEqual(syncLegacyOnly.body.hasLegacyWorkerCredentials, true);
          assert.strictEqual(syncLegacyOnly.body.syncHealth, 'legacy_only');
        } finally {
          headOfficeWorker.hasCredentials = origLegacyHas;
        }

        const branchId = crypto.randomUUID();
        const actCode = 'ACT-1A2B3C4D-5E6F7A8B';
        gateway.createActivationCode({
          code: actCode,
          branchId,
          branchCode: 'IBCC-TEST',
          branchName: 'IBCC Phase 1A Test Branch'
        });

        const regRes = await httpRequestJson(
          port,
          'POST',
          '/api/settings/head-office/register',
          { Authorization: `Bearer ${token}` },
          {
            portalUrl: `${gatewayBaseUrl}/functions/v1`,
            activationCode: actCode,
            installationCode: 'ibcc-p1a-main',
            installationName: 'Phase 1A Main Server'
          }
        );

        assert.strictEqual(regRes.statusCode, 200, `Register failed: ${JSON.stringify(regRes.body)}`);
        assert.strictEqual(regRes.body.success, true);
        assert.strictEqual(regRes.body.config.enabled, true);
        assert.strictEqual(regRes.body.config.autoSyncEnabled, true);
        assert.strictEqual(regRes.body.config.isPaused, false);
        assert.strictEqual(regRes.body.config.isRegistered, true);

        // Verify .env persisted QMS_DISABLE_CLOUD_SYNC=0
        const persistedEnv = fs.readFileSync(envFilePath, 'utf8');
        assert.ok(/QMS_DISABLE_CLOUD_SYNC=0/.test(persistedEnv), `Expected QMS_DISABLE_CLOUD_SYNC=0 in .env, got:\n${persistedEnv}`);

        // Verify PostgreSQL head_office_config persisted enabled=true & auto_sync_enabled=true & pairing_status='registered'
        const { rows: [hoRow] } = await pool.query('SELECT enabled, auto_sync_enabled, pairing_status, branch_id, installation_id FROM head_office_config LIMIT 1');
        assert.strictEqual(hoRow.enabled, true);
        assert.strictEqual(hoRow.auto_sync_enabled, true);
        assert.strictEqual(hoRow.pairing_status, 'registered');

        // Verify publisher loop was started
        assert.ok(headOfficeSyncPublisher._probeTimer !== null, 'Publisher probe timer must be active after registration');

        // Verify PUT /api/settings/head-office keeps enabled & autoSyncEnabled coherent (no contradictory DB state)
        const pausePutRes = await httpRequestJson(
          port,
          'PUT',
          '/api/settings/head-office',
          { Authorization: `Bearer ${token}` },
          { autoSyncEnabled: false }
        );
        assert.strictEqual(pausePutRes.statusCode, 200);
        assert.strictEqual(pausePutRes.body.config.isPaused, true);
        assert.strictEqual(pausePutRes.body.config.status, 'paused');
        const { rows: [pausedRow] } = await pool.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
        assert.strictEqual(pausedRow.enabled, false, 'PUT autoSyncEnabled=false must also set enabled=false');
        assert.strictEqual(pausedRow.auto_sync_enabled, false);

        const resumePutRes = await httpRequestJson(
          port,
          'PUT',
          '/api/settings/head-office',
          { Authorization: `Bearer ${token}` },
          { autoSyncEnabled: true }
        );
        assert.strictEqual(resumePutRes.statusCode, 200);
        assert.strictEqual(resumePutRes.body.config.isPaused, false);
        assert.notStrictEqual(resumePutRes.body.config.status, 'paused');
        const { rows: [resumedRow] } = await pool.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
        assert.strictEqual(resumedRow.enabled, true, 'PUT autoSyncEnabled=true must also set enabled=true');
        assert.strictEqual(resumedRow.auto_sync_enabled, true);

        const savedCreds = branchVault.getCredentials({ forceReload: true });
        registeredBranchId = savedCreds.branchId;
        registeredInstallId = savedCreds.installationId;
        registeredApiKey = savedCreds.apiKey;

        // Re-save vault with production HTTPS mock hostname so cold server.js spawns can validate HTTPS without QMS_ALLOW_HTTP_HEAD_OFFICE
        branchVault.saveCredentials({
          installationId: savedCreds.installationId,
          branchId: savedCreds.branchId,
          apiKey: savedCreds.apiKey,
          branchCode: savedCreds.branchCode,
          branchName: savedCreds.branchName,
          installationCode: savedCreds.installationCode,
          installationName: savedCreds.installationName,
          registeredAt: savedCreds.registeredAt,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          portalUrl: 'https://mock-headoffice.hitzqms.test'
        });

        headOfficeSyncPublisher.stop();
        headOfficeFeedbackSyncWorker.stop();

        // --------------------------------------------------------------------
        // 6b. State-changing route failure & compensation verification
        // --------------------------------------------------------------------
        const vaultFileInCluster = path.join(cluster.runtimeDir, 'vault', 'branch_installation.dpapi');
        const vaultBytesBeforeFailureTests = fs.readFileSync(vaultFileInCluster, 'utf8');
        const origUpsert = dal.upsertHeadOfficeConfig.bind(dal);

        // (i) Simulated PostgreSQL upsert failure on POST /api/sync/configure -> HTTP 500, publisher NOT started, existing DPAPI creds preserved
        dal.upsertHeadOfficeConfig = async () => { throw new Error('Simulated PostgreSQL write outage'); };
        try {
          const cfgDbFail = await httpRequestJson(
            port,
            'POST',
            '/api/sync/configure',
            { Authorization: `Bearer ${token}` },
            {
              installationId: crypto.randomUUID(),
              branchId: crypto.randomUUID(),
              apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
              endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
              enableSync: true
            }
          );
          assert.strictEqual(cfgDbFail.statusCode, 500, `POST /api/sync/configure must NOT return 200 on DB failure: ${JSON.stringify(cfgDbFail.body)}`);
          assert.strictEqual(cfgDbFail.body.success, false);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false, 'Publisher must NOT start after DB persistence failure');
          assert.strictEqual(fs.readFileSync(vaultFileInCluster, 'utf8'), vaultBytesBeforeFailureTests, 'Existing DPAPI credentials must remain untouched on DB failure');

          // POST /api/sync/always-on enable DB failure -> HTTP 500, publisher NOT started
          const alwaysOnDbFail = await httpRequestJson(
            port,
            'POST',
            '/api/sync/always-on',
            { Authorization: `Bearer ${token}` },
            { enabled: true }
          );
          assert.strictEqual(alwaysOnDbFail.statusCode, 500);
          assert.strictEqual(alwaysOnDbFail.body.success, false);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false);

          // POST /api/settings/head-office/auto-sync enable DB failure -> HTTP 500, publisher NOT started
          const autoSyncDbFail = await httpRequestJson(
            port,
            'POST',
            '/api/settings/head-office/auto-sync',
            { Authorization: `Bearer ${token}` },
            { enabled: true }
          );
          assert.strictEqual(autoSyncDbFail.statusCode, 500);
          assert.strictEqual(autoSyncDbFail.body.success, false);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false);

          // POST /api/sync/disconnect DB failure -> publisher STILL stopped immediately, HTTP 500 reported honestly
          headOfficeSyncPublisher.setPolicyBlocked(false, null);
          headOfficeSyncPublisher.start(60000, { skipInitialSync: true });
          assert.strictEqual(headOfficeSyncPublisher.isRunning, true);
          const discDbFail = await httpRequestJson(
            port,
            'POST',
            '/api/sync/disconnect',
            { Authorization: `Bearer ${token}` },
            {}
          );
          assert.strictEqual(discDbFail.statusCode, 500);
          assert.strictEqual(discDbFail.body.success, false);
          assert.strictEqual(discDbFail.body.publisherStopped, true);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false, 'Disconnect must stop publisher immediately even if DB write fails');
        } finally {
          dal.upsertHeadOfficeConfig = origUpsert;
        }

        // (ii) Simulated .env write failure (QMS_SIMULATE_RENAME_FAILURE + unwritable directory lock or invalid target)
        // Use a temporary directory as .env path? Even cleaner: point QMS_RUNTIME_ROOT to a path where .env is a directory so atomicWrite fails deterministically!
        const badEnvRoot = fs.mkdtempSync(path.join(tmpRoot, 'unwritable-env-'));
        fs.mkdirSync(path.join(badEnvRoot, '.env'), { recursive: true });
        fs.mkdirSync(path.join(badEnvRoot, 'vault'), { recursive: true });
        fs.copyFileSync(vaultFileInCluster, path.join(badEnvRoot, 'vault', 'branch_installation.dpapi'));
        const prevRt = process.env.QMS_RUNTIME_ROOT;
        try {
          process.env.QMS_RUNTIME_ROOT = badEnvRoot;
          branchVault.resetCache();

          // Pause via POST /api/settings/head-office/auto-sync when .env write fails:
          // Publisher MUST stop immediately AND DB MUST stay paused even though .env write returns 500!
          process.env.QMS_DISABLE_CLOUD_SYNC = '0';
          headOfficeSyncPublisher.setPolicyBlocked(false, null);
          headOfficeSyncPublisher.start(60000, { skipInitialSync: true });
          assert.strictEqual(headOfficeSyncPublisher.isRunning, true);

          const pauseEnvFail = await httpRequestJson(
            port,
            'POST',
            '/api/settings/head-office/auto-sync',
            { Authorization: `Bearer ${token}` },
            { enabled: false }
          );
          assert.strictEqual(pauseEnvFail.statusCode, 500, `Pause with .env failure must report 500, got ${pauseEnvFail.statusCode}`);
          assert.strictEqual(pauseEnvFail.body.success, false);
          assert.strictEqual(pauseEnvFail.body.publisherStopped, true);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false, 'Pause must stop publisher immediately even if .env write fails');
          const { rows: [dbAfterPauseEnvFail] } = await pool.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
          assert.strictEqual(dbAfterPauseEnvFail.enabled, false, 'DB pause must remain persisted when .env mirror fails');
          assert.strictEqual(dbAfterPauseEnvFail.auto_sync_enabled, false);

          // Enable via PUT /api/settings/head-office when .env write fails:
          // Publisher MUST NOT start, HTTP 500 returned, and DB MUST compensate back to paused!
          const enableEnvFail = await httpRequestJson(
            port,
            'PUT',
            '/api/settings/head-office',
            { Authorization: `Bearer ${token}` },
            { enabled: true, autoSyncEnabled: true }
          );
          assert.strictEqual(enableEnvFail.statusCode, 500);
          assert.strictEqual(enableEnvFail.body.success, false);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false, 'Publisher must NOT start when .env write fails on enable');
          const { rows: [dbAfterEnableEnvFail] } = await pool.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
          assert.strictEqual(dbAfterEnableEnvFail.enabled, false, 'DB must compensate back to paused after failed enable .env write');
          assert.strictEqual(dbAfterEnableEnvFail.auto_sync_enabled, false);

          // POST /api/sync/configure enable when .env write fails:
          // HTTP 500 returned, publisher NOT started, DPAPI credentials NOT cleared!
          const cfgEnvFail = await httpRequestJson(
            port,
            'POST',
            '/api/sync/configure',
            { Authorization: `Bearer ${token}` },
            {
              installationId: registeredInstallId,
              branchId: registeredBranchId,
              apiKey: registeredApiKey,
              endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
              enableSync: true
            }
          );
          assert.strictEqual(cfgEnvFail.statusCode, 500);
          assert.strictEqual(cfgEnvFail.body.success, false);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
          assert.strictEqual(branchVault.hasCredentials({ forceReload: true }), true, 'DPAPI credentials must NOT be blindly deleted when .env write fails');
        } finally {
          try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) { }
          process.env.QMS_RUNTIME_ROOT = prevRt;
          branchVault.resetCache();
          // Clear durable pause intent written during Test 6b(i) simulated DB-outage disconnect before Test 7
          try { branchVault.clearDurablePauseIntent(); } catch (_) { }
          // Restore enabled=true in isolated DB & .env for Test 7 live cold-boot scenarios
          await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered', last_error = NULL`);
          fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
          headOfficeSyncPublisher.setPolicyBlocked(false, null);
          headOfficeSyncPublisher.stop();
          headOfficeFeedbackSyncWorker.stop();
        }
      } finally {
        if (appServer) await new Promise((resolve) => appServer.close(resolve));
        await pool.end();
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 7: Cold backend restart automatically starts publisher when registered + enabled,
    //         and stays silent when explicitly disabled or unregistered
    // ------------------------------------------------------------------------
    await runTest('7. Cold backend restart auto-starts publisher (persisted=0 AND missing env), respects explicit disable, and stays silent when unregistered', async () => {
      assert.ok(registeredInstallId && registeredBranchId && registeredApiKey, 'Prerequisite registration must have succeeded');

      const baseChildEnv = {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERNAME: process.env.USERNAME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        NODE_ENV: 'development',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: cluster.runtimeDir,
        HOST: '127.0.0.1',
        LOCAL_PG_HOST: cluster.appCfg.host,
        LOCAL_PG_PORT: String(cluster.appCfg.port),
        LOCAL_PG_DATABASE: cluster.appCfg.database,
        LOCAL_PG_USER: cluster.appCfg.user,
        LOCAL_PG_PASSWORD: cluster.appCfg.password,
        QMS_CHROMIUM_WARMUP_MS: '-1',
        HEADLESS: '1'
      };

      const waitForReadyHealth = (port) => waitForCondition(async () => {
        try {
          const r = await httpRequestJson(port, 'GET', '/api/health');
          return r.statusCode === 200 && r.body && r.body.database === 'Connected' && r.body.cloudSync && r.body.cloudSync.policyEvaluated === true
            ? r.body
            : null;
        } catch (_) { return null; }
      }, 45000);

      // 7a. Cold restart with persisted QMS_DISABLE_CLOUD_SYNC=0 in .env (unset in OS env) -> MUST auto-start & heartbeat!
      const portA = await getFreePort();
      const hbBeforeA = gateway.state.heartbeats.length;
      const procA = spawnBackendProcess({ ...baseChildEnv, PORT: String(portA) }, httpsPreloadPath);
      try {
        const healthA = await waitForReadyHealth(portA);
        assert.ok(healthA, `Backend restart (7a) failed to boot:\n${procA.getLogs()}`);
        assert.strictEqual(healthA.cloudSync.disabled, false, `Expected disabled=false, got ${JSON.stringify(healthA.cloudSync)}`);
        assert.strictEqual(healthA.cloudSync.configured, true);
        assert.strictEqual(healthA.cloudSync.running, true);
        const gotHbA = await waitForCondition(() => gateway.state.heartbeats.length > hbBeforeA, 15000);
        assert.ok(gotHbA, `Expected live heartbeat after cold backend restart (7a). Logs:\n${procA.getLogs()}`);
        assert.ok(procA.getLogs().includes('Starting background cloud synchronization loop'));
      } finally {
        await procA.stop();
      }

      // 7b. Cold restart with .env=0 AND DB explicitly paused -> MUST NOT start (dotenv=0 must NOT override DB pause!)
      const pausePool = new Pool(cluster.appCfg);
      try {
        await pausePool.query(`UPDATE head_office_config SET enabled = FALSE, auto_sync_enabled = FALSE, pairing_status = 'registered'`);
      } finally {
        await pausePool.end();
      }

      const portDbPausedDotenvZero = await getFreePort();
      const hbBeforeDbPaused1 = gateway.state.heartbeats.length;
      const procDbPaused1 = spawnBackendProcess({ ...baseChildEnv, PORT: String(portDbPausedDotenvZero) }, httpsPreloadPath);
      try {
        const healthDbP1 = await waitForReadyHealth(portDbPausedDotenvZero);
        assert.ok(healthDbP1, `Backend restart (7b dotenv=0 + DB paused) failed to boot:\n${procDbPaused1.getLogs()}`);
        assert.strictEqual(healthDbP1.cloudSync.disabled, true, `Expected disabled=true when DB is paused despite .env=0, got ${JSON.stringify(healthDbP1.cloudSync)}`);
        assert.strictEqual(healthDbP1.cloudSync.pauseReason, 'db_paused');
        assert.strictEqual(healthDbP1.cloudSync.running, false);
        assert.strictEqual(procDbPaused1.getLogs().includes('Starting background cloud synchronization loop'), false, 'Publisher must NOT start when DB is paused even if .env=0');
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeDbPaused1, 'No heartbeat should fire when DB is paused');
      } finally {
        await procDbPaused1.stop();
      }

      // 7b-ii. Cold restart with OS QMS_DISABLE_CLOUD_SYNC=0 AND DB paused -> MUST NOT start (OS=0 is not force-enable!)
      const portDbPausedOsZero = await getFreePort();
      const hbBeforeDbPausedOs = gateway.state.heartbeats.length;
      const procDbPausedOs = spawnBackendProcess({ ...baseChildEnv, PORT: String(portDbPausedOsZero), QMS_DISABLE_CLOUD_SYNC: '0' }, httpsPreloadPath);
      try {
        const healthDbPOs = await waitForReadyHealth(portDbPausedOsZero);
        assert.ok(healthDbPOs, `Backend restart (7b-ii OS=0 + DB paused) failed to boot:\n${procDbPausedOs.getLogs()}`);
        assert.strictEqual(healthDbPOs.cloudSync.disabled, true);
        assert.strictEqual(healthDbPOs.cloudSync.pauseReason, 'db_paused');
        assert.strictEqual(healthDbPOs.cloudSync.running, false);
        assert.strictEqual(procDbPausedOs.getLogs().includes('Starting background cloud synchronization loop'), false, 'OS=0 must NOT force-enable over DB pause');
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeDbPausedOs);
      } finally {
        await procDbPausedOs.stop();
      }

      // 7b-iii. Cold restart with QMS_DISABLE_CLOUD_SYNC MISSING from both OS env and .env AND DB paused -> MUST NOT start!
      const savedEnvFileContent = fs.readFileSync(envFilePath, 'utf8');
      fs.writeFileSync(envFilePath, 'PORT=5200\n', 'utf8');
      const portMissingEnvDbPaused = await getFreePort();
      const hbBeforeMissingEnv = gateway.state.heartbeats.length;
      const procMissingEnv = spawnBackendProcess({ ...baseChildEnv, PORT: String(portMissingEnvDbPaused) }, httpsPreloadPath);
      try {
        const healthMissing = await waitForReadyHealth(portMissingEnvDbPaused);
        assert.ok(healthMissing, `Backend restart (7b-iii missing env + DB paused) failed to boot:\n${procMissingEnv.getLogs()}`);
        assert.strictEqual(healthMissing.cloudSync.disabled, true);
        assert.strictEqual(healthMissing.cloudSync.pauseReason, 'db_paused');
        assert.strictEqual(healthMissing.cloudSync.running, false);
        assert.strictEqual(procMissingEnv.getLogs().includes('Starting background cloud synchronization loop'), false, 'Publisher must remain stopped when env is missing and DB is paused');
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeMissingEnv);
      } finally {
        await procMissingEnv.stop();
      }

      // Restore DB enabled=true and verify isolated dev boot with missing env respects dev safety guard consistently (7b-iv)
      const restorePool = new Pool(cluster.appCfg);
      try {
        await restorePool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered'`);
      } finally {
        await restorePool.end();
      }

      const portMissingEnvDbEnabled = await getFreePort();
      const hbBeforeMissingEnabled = gateway.state.heartbeats.length;
      const procMissingEnabled = spawnBackendProcess({ ...baseChildEnv, PORT: String(portMissingEnvDbEnabled) }, httpsPreloadPath);
      try {
        const healthMissingEn = await waitForReadyHealth(portMissingEnvDbEnabled);
        assert.ok(healthMissingEn, `Backend restart (7b-iv isolated dev missing env + DB enabled) failed to boot:\n${procMissingEnabled.getLogs()}`);
        assert.strictEqual(healthMissingEn.cloudSync.disabled, true);
        assert.strictEqual(healthMissingEn.cloudSync.pauseReason, 'env_disabled');
        assert.strictEqual(healthMissingEn.cloudSync.running, false);
        assert.strictEqual(procMissingEnabled.getLogs().includes('Starting background cloud synchronization loop'), false, 'Isolated dev safety default must keep publisher stopped consistently when QMS_DISABLE_CLOUD_SYNC is unset');
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeMissingEnabled);
      } finally {
        await procMissingEnabled.stop();
        fs.writeFileSync(envFilePath, savedEnvFileContent, 'utf8');
      }

      // 7c. Cold restart with explicit administrator disable (OS QMS_DISABLE_CLOUD_SYNC=1 over .env=0 & DB enabled) -> MUST NOT start!
      const portB = await getFreePort();
      const hbBeforeB = gateway.state.heartbeats.length;
      const procB = spawnBackendProcess({ ...baseChildEnv, PORT: String(portB), QMS_DISABLE_CLOUD_SYNC: '1' }, httpsPreloadPath);
      try {
        const healthB = await waitForReadyHealth(portB);
        assert.ok(healthB, `Backend restart (7c) failed to boot:\n${procB.getLogs()}`);
        assert.strictEqual(healthB.cloudSync.disabled, true);
        assert.strictEqual(healthB.cloudSync.pauseReason, 'os_disabled');
        assert.strictEqual(healthB.cloudSync.status, 'DISABLED');
        assert.strictEqual(healthB.cloudSync.running, false);
        assert.strictEqual(procB.getLogs().includes('Starting background cloud synchronization loop'), false, 'Publisher must NOT start when OS QMS_DISABLE_CLOUD_SYNC=1');
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeB, 'No heartbeat should fire when explicitly disabled');
      } finally {
        await procB.stop();
      }

      // 7d. Cold restart for unregistered branch (no DPAPI vault) with QMS_DISABLE_CLOUD_SYNC=0 -> MUST NOT start!
      const unregRoot = fs.mkdtempSync(path.join(tmpRoot, 'unreg-branch-'));
      fs.writeFileSync(path.join(unregRoot, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
      fs.writeFileSync(path.join(unregRoot, 'credentials.json'), JSON.stringify(cluster.appCfg, null, 2), 'utf8');
      const portC = await getFreePort();
      const hbBeforeC = gateway.state.heartbeats.length;
      const procC = spawnBackendProcess({
        ...baseChildEnv,
        QMS_RUNTIME_ROOT: unregRoot,
        PORT: String(portC)
      }, httpsPreloadPath);
      try {
        const healthC = await waitForReadyHealth(portC);
        assert.ok(healthC, `Unregistered backend (7d) failed to boot:\n${procC.getLogs()}`);
        assert.strictEqual(healthC.cloudSync.configured, false);
        assert.strictEqual(healthC.cloudSync.running, false);
        assert.strictEqual(healthC.cloudSync.status, 'UNCONFIGURED');
        assert.strictEqual(procC.getLogs().includes('Starting background cloud synchronization loop'), false, 'Unregistered branch must NEVER start publisher');
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeC);
      } finally {
        await procC.stop();
      }

      // 7e. Verify installation identity & DPAPI vault remained completely unchanged across restarts
      const savedEnv = { ...process.env };
      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = cluster.runtimeDir;
        branchVault.resetCache();
        const afterCreds = branchVault.getCredentials({ forceReload: true });
        assert.strictEqual(afterCreds.installationId, registeredInstallId);
        assert.strictEqual(afterCreds.branchId, registeredBranchId);
        assert.strictEqual(afterCreds.apiKey, registeredApiKey);
      } finally {
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // Helper to spin up an isolated Express API harness bound to our test PG cluster
    async function withApiHarness(fn) {
      const savedEnv = { ...process.env };
      process.env.NODE_ENV = 'test';
      process.env.QMS_DEV = '1';
      process.env.QMS_LAHORE_DEV = '1';
      process.env.QMS_RUNTIME_ROOT = cluster.runtimeDir;
      process.env.DOTENV_CONFIG_PATH = envFilePath;
      process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
      process.env.QMS_ALLOW_LOOPBACK_HEAD_OFFICE_TEST = '1';
      process.env.LOCAL_PG_HOST = cluster.appCfg.host;
      process.env.LOCAL_PG_PORT = String(cluster.appCfg.port);
      process.env.LOCAL_PG_DATABASE = cluster.appCfg.database;
      process.env.LOCAL_PG_USER = cluster.appCfg.user;
      process.env.LOCAL_PG_PASSWORD = cluster.appCfg.password;

      const pool = new Pool(cluster.appCfg);
      const localPgPool = require('../backend/config/localPgPool');
      localPgPool._pool = pool;
      localPgPool._state = 'CONNECTED';
      const dal = require('../backend/config/dal');
      const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
      const headOfficeFeedbackSyncWorker = require('../backend/services/headOfficeFeedbackSyncWorker');
      headOfficeSyncPublisher.setPool(pool);
      headOfficeFeedbackSyncWorker.setPool(pool);
      branchVault.resetCache();

      const jwt = require('jsonwebtoken');
      const jwtSecretService = require('../backend/services/jwtSecretService');
      const { rows: adminRows } = await pool.query(`SELECT * FROM users WHERE username = 'p1a_admin' LIMIT 1`);
      const admin = adminRows[0];
      const token = jwt.sign(
        { userId: admin.id, username: admin.username, role: 'admin', tokenVersion: admin.token_version ?? 1 },
        jwtSecretService.getJwtSecret(),
        { expiresIn: '1h' }
      );

      const express = require('express');
      const headOfficeRouter = require('../backend/routes/headOffice');
      const syncRouter = require('../backend/routes/sync');
      const app = express();
      app.use(express.json());
      app.use('/api/settings/head-office', headOfficeRouter);
      app.use('/api/sync', syncRouter);
      const port = await getFreePort();
      const appServer = await new Promise((resolve) => {
        const s = app.listen(port, '127.0.0.1', () => resolve(s));
      });

      try {
        await fn({ port, token, pool, dal, headOfficeSyncPublisher, headOfficeFeedbackSyncWorker });
      } finally {
        headOfficeSyncPublisher.stop();
        headOfficeFeedbackSyncWorker.stop();
        headOfficeSyncPublisher.resetEnvProvenance();
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        if (appServer) await new Promise((resolve) => appServer.close(resolve));
        await pool.end();
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    }

    // ------------------------------------------------------------------------
    // TEST 8 (Phase 1A-R2): OS emergency kill-switch enforced across EVERY enable route
    //                       and inside both sync publisher & feedback worker guards
    // ------------------------------------------------------------------------
    await runTest('8. OS emergency kill-switch refuses every enable route and blocks publisher & feedback worker despite mutable process.env', async () => {
      await withApiHarness(async ({ port, token, headOfficeSyncPublisher, headOfficeFeedbackSyncWorker }) => {
        // Lock immutable OS kill-switch=1, then mutate process.env to '0' to prove mutable env cannot defeat it
        headOfficeSyncPublisher.setEnvProvenance({ osDisableFlag: '1', dotenvDisableFlag: '0', envPath: envFilePath });
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        headOfficeSyncPublisher.stop();
        headOfficeFeedbackSyncWorker.stop();

        // Direct publisher & feedback worker execution guards MUST stay blocked even after attempting unblock
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        assert.strictEqual(headOfficeSyncPublisher.isPolicyBlocked(), true, 'setPolicyBlocked(false) must refuse to unblock under OS kill-switch');
        headOfficeSyncPublisher.start(5000);
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false, 'headOfficeSyncPublisher.start() must refuse under OS kill-switch');
        const syncOnceBlocked = await headOfficeSyncPublisher.syncOnce();
        assert.strictEqual(syncOnceBlocked.status, 'paused');
        assert.strictEqual(syncOnceBlocked.reason, 'os_disabled');

        headOfficeFeedbackSyncWorker.start(5000);
        assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false, 'headOfficeFeedbackSyncWorker.start() must refuse under OS kill-switch');
        const pullBlocked = await headOfficeFeedbackSyncWorker.pullOnce({ force: true });
        assert.strictEqual(pullBlocked.status, 'paused');
        assert.strictEqual(pullBlocked.reason, 'os_disabled');

        const auth = { Authorization: `Bearer ${token}` };

        // 8a. POST /api/sync/always-on { enabled: true } -> 409
        const rAlwaysOn = await httpRequestJson(port, 'POST', '/api/sync/always-on', auth, { enabled: true });
        assert.strictEqual(rAlwaysOn.statusCode, 409);
        assert.strictEqual(rAlwaysOn.body.code, 'QMS_OS_KILL_SWITCH_ACTIVE');
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
        assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false);

        // 8b. POST /api/sync/configure { enableSync: true } -> 409
        const rConfigure = await httpRequestJson(port, 'POST', '/api/sync/configure', auth, {
          installationId: registeredInstallId,
          branchId: registeredBranchId,
          apiKey: registeredApiKey,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          enableSync: true
        });
        assert.strictEqual(rConfigure.statusCode, 409);
        assert.strictEqual(rConfigure.body.code, 'QMS_OS_KILL_SWITCH_ACTIVE');
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false);

        // 8c. PUT /api/settings/head-office { enabled: true, autoSyncEnabled: true } -> 409
        const rPut = await httpRequestJson(port, 'PUT', '/api/settings/head-office', auth, {
          enabled: true,
          autoSyncEnabled: true
        });
        assert.strictEqual(rPut.statusCode, 409);
        assert.strictEqual(rPut.body.code, 'QMS_OS_KILL_SWITCH_ACTIVE');
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false);

        // 8d. POST /api/settings/head-office/auto-sync { enabled: true } -> 409
        const rAutoSync = await httpRequestJson(port, 'POST', '/api/settings/head-office/auto-sync', auth, { enabled: true });
        assert.strictEqual(rAutoSync.statusCode, 409);
        assert.strictEqual(rAutoSync.body.code, 'QMS_OS_KILL_SWITCH_ACTIVE');
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false);

        // 8e. POST /api/settings/head-office/register (default autoSyncEnabled=true) -> 409
        const rReg = await httpRequestJson(port, 'POST', '/api/settings/head-office/register', auth, {
          portalUrl: `${gatewayBaseUrl}/functions/v1`,
          activationCode: 'ACT-AAAA1111-BBBB2222'
        });
        assert.strictEqual(rReg.statusCode, 409);
        assert.strictEqual(rReg.body.code, 'QMS_OS_KILL_SWITCH_ACTIVE');
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false);

        // 8f. POST /api/settings/head-office/provision (default autoSyncEnabled=true) -> 409
        const rProv = await httpRequestJson(port, 'POST', '/api/settings/head-office/provision', auth, {
          portalUrl: `${gatewayBaseUrl}/functions/v1`,
          ingestEndpoint: `${gatewayBaseUrl}/functions/v1/branch-sync-ingest`,
          branchId: registeredBranchId,
          installationId: registeredInstallId,
          apiKey: registeredApiKey
        });
        assert.strictEqual(rProv.statusCode, 409);
        assert.strictEqual(rProv.body.code, 'QMS_OS_KILL_SWITCH_ACTIVE');
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false);

        // 8g. POST /api/settings/head-office/sync-now -> 409
        const rSyncNow = await httpRequestJson(port, 'POST', '/api/settings/head-office/sync-now', auth, {});
        assert.strictEqual(rSyncNow.statusCode, 409);
        assert.strictEqual(rSyncNow.body.code, 'QMS_OS_KILL_SWITCH_ACTIVE');
      });
    });

    // ------------------------------------------------------------------------
    // TEST 9 (Phase 1A-R2): Vault invalidation marker-first ordering, delete & marker
    //                       failure injection, zero primary/legacy resurrection
    // ------------------------------------------------------------------------
    await runTest('9. Vault invalidation prevents old primary & legacy resurrection on delete failure and never swallows invalidation errors', async () => {
      const savedEnv = { ...process.env };
      const invPd = fs.mkdtempSync(path.join(tmpRoot, 'vault-inv-pd-'));
      const universalDir = path.join(invPd, 'HitzQMS');
      const legacyDir = path.join(invPd, 'HospitalQMS-IBCC-Lahore');
      fs.mkdirSync(path.join(universalDir, 'vault'), { recursive: true });
      fs.mkdirSync(path.join(legacyDir, 'vault'), { recursive: true });

      const legacyCreds = {
        installationId: crypto.randomUUID(),
        branchId: crypto.randomUUID(),
        apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
        endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
        branchCode: 'IBCC-LEGACY'
      };
      const primaryCreds = {
        installationId: crypto.randomUUID(),
        branchId: crypto.randomUUID(),
        apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
        endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
        branchCode: 'IBCC-PRIMARY'
      };

      const legacyVaultFile = path.join(legacyDir, 'vault', 'branch_installation.dpapi');
      const primaryVaultFile = path.join(universalDir, 'vault', 'branch_installation.dpapi');

      const origUnlinkSync = fs.unlinkSync;
      const origOpenSync = fs.openSync;
      try {
        // Seed untouched legacy vault bytes
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.PROGRAMDATA = invPd;
        process.env.ALLUSERSPROFILE = invPd;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        // Save primary, copy to legacy, then overwrite primary with distinct credentials
        branchVault.saveCredentials(legacyCreds, { forceProduction: true });
        const legacyVaultBytes = fs.readFileSync(primaryVaultFile, 'utf8');
        fs.writeFileSync(legacyVaultFile, legacyVaultBytes, 'utf8');
        branchVault.saveCredentials(primaryCreds, { forceProduction: true });
        assert.strictEqual(branchVault.getCredentials({ forceProduction: true, forceReload: true }).installationId, primaryCreds.installationId);

        // 9a. Simulate primary vault file deletion failure (EBUSY) during clearCredentials():
        //     - Marker MUST be written FIRST
        //     - Error MUST throw (VAULT_DELETE_FAILED, invalidationMarkerWritten: true)
        //     - Even though primary file is STILL physically on disk, BOTH primary & legacy MUST refuse to load!
        fs.unlinkSync = function patchedUnlink(p, ...rest) {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(primaryVaultFile).toLowerCase()) {
            const err = new Error('EBUSY: resource busy or locked');
            err.code = 'EBUSY';
            throw err;
          }
          return origUnlinkSync.call(fs, p, ...rest);
        };

        let deleteErr = null;
        try {
          branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        } catch (err) {
          deleteErr = err;
        } finally {
          fs.unlinkSync = origUnlinkSync;
        }
        assert.ok(deleteErr, 'clearCredentials() must throw when primary vault deletion fails');
        assert.strictEqual(deleteErr.code, 'VAULT_DELETE_FAILED');
        assert.strictEqual(deleteErr.invalidationMarkerWritten, true);
        assert.strictEqual(fs.existsSync(primaryVaultFile), true, 'Primary vault file physically survived simulated EBUSY');
        assert.strictEqual(fs.readFileSync(legacyVaultFile, 'utf8'), legacyVaultBytes, 'Legacy vault bytes must remain untouched');

        // Restart simulation (resetCache): NEITHER old primary NOR legacy credentials may load!
        branchVault.resetCache();
        assert.strictEqual(branchVault.isVaultInvalidated(), true);
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, 'Old primary and legacy credentials must NOT load while invalidation marker exists');
        assert.throws(
          () => branchVault.getCredentials({ forceProduction: true, forceReload: true }),
          (e) => e && e.code === 'CREDENTIALS_UNAVAILABLE'
        );

        // 9b. Simulate failed invalidation marker creation (EACCES):
        //     Re-activate cleanly via saveCredentials (deleting only the filesystem tombstone cannot
        //     bypass the independent disconnected migration anchor), then fail marker write on next clear.
        branchVault.saveCredentials(primaryCreds, { forceProduction: true });
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), true);
        fs.openSync = function patchedOpen(p, ...rest) {
          if (String(p).includes('legacy_fallback.disabled')) {
            const err = new Error('EACCES: permission denied creating marker');
            err.code = 'EACCES';
            throw err;
          }
          return origOpenSync.call(fs, p, ...rest);
        };
        let markerErr = null;
        try {
          branchVault.clearCredentials({ forceProduction: true, reason: 'url_changed' });
        } catch (err) {
          markerErr = err;
        } finally {
          fs.openSync = origOpenSync;
        }
        assert.ok(markerErr, 'clearCredentials() must throw when invalidation marker creation fails');
        assert.strictEqual(fs.readFileSync(legacyVaultFile, 'utf8'), legacyVaultBytes, 'Legacy vault bytes remain untouched');

        // 9c. Successful clear followed by failed marker-clear during saveCredentials() must fail closed
        branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        assert.strictEqual(branchVault.isVaultInvalidated(), true);
        const markerPath = branchVault.getVaultInvalidationMarkerPath();
        fs.unlinkSync = function patchedMarkerUnlink(p, ...rest) {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(markerPath).toLowerCase()) {
            const err = new Error('EPERM: cannot clear invalidation marker');
            err.code = 'EPERM';
            throw err;
          }
          return origUnlinkSync.call(fs, p, ...rest);
        };
        const freshCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-FRESH'
        };
        let saveClearErr = null;
        try {
          branchVault.saveCredentials(freshCreds, { forceProduction: true });
        } catch (err) {
          saveClearErr = err;
        } finally {
          fs.unlinkSync = origUnlinkSync;
        }
        assert.ok(saveClearErr, 'saveCredentials() must NOT silently swallow marker-clear failure');
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, 'Vault must remain fail-closed while invalidation marker cannot be cleared');

        // 9d. Clean new activation clears marker and restores access to fresh credentials while preserving legacy bytes
        branchVault.saveCredentials(freshCreds, { forceProduction: true });
        assert.strictEqual(branchVault.isVaultInvalidated(), false);
        branchVault.resetCache();
        assert.strictEqual(branchVault.getCredentials({ forceProduction: true, forceReload: true }).installationId, freshCreds.installationId);
        assert.strictEqual(fs.readFileSync(legacyVaultFile, 'utf8'), legacyVaultBytes);
      } finally {
        fs.unlinkSync = origUnlinkSync;
        fs.openSync = origOpenSync;
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) { }
        try { branchVault.setSidResolverForTest(null); } catch (_) { }
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }

      // 9e. Route-level check: PUT /api/settings/head-office (URL change) and POST /api/settings/head-office/disconnect
      //     MUST return HTTP 500 (never 200) when vault invalidation fails!
      await withApiHarness(async ({ port, token }) => {
        const auth = { Authorization: `Bearer ${token}` };
        const origClear = branchVault.clearCredentials;
        try {
          branchVault.clearCredentials = () => {
            const err = new Error('Simulated marker creation EACCES');
            err.code = 'VAULT_INVALIDATION_FAILED';
            throw err;
          };
          const urlFailRes = await httpRequestJson(port, 'PUT', '/api/settings/head-office', auth, {
            portalUrl: 'https://new-headoffice.hitzqms.test'
          });
          assert.strictEqual(urlFailRes.statusCode, 500, 'URL change must return 500 when vault invalidation fails');
          assert.strictEqual(urlFailRes.body.success, false);
          assert.strictEqual(urlFailRes.body.credentialsUsable, true, 'Must report credentialsUsable=true when invalidation failed');

          const discFailRes = await httpRequestJson(port, 'POST', '/api/settings/head-office/disconnect', auth, {
            attemptRemoteRevoke: false
          });
          assert.strictEqual(discFailRes.statusCode, 500, 'Disconnect must return 500 when vault invalidation fails');
          assert.strictEqual(discFailRes.body.success, false);
        } finally {
          branchVault.clearCredentials = origClear;
          try { branchVault.clearDurablePauseIntent(); } catch (_) { }
        }
      });
    });

    // ------------------------------------------------------------------------
    // TEST 10 (Phase 1A-R2): Durable pause on DB failure + failed DB compensation
    //                        survived & reconciled across REAL cold backend restarts,
    //                        then safely restored via new activation
    // ------------------------------------------------------------------------
    await runTest('10. Failed disconnect and failed DB compensation survive cold backend restart, auto-reconcile to paused, and restore cleanly on new activation', async () => {
      const baseChildEnv = {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERNAME: process.env.USERNAME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        NODE_ENV: 'development',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: cluster.runtimeDir,
        HOST: '127.0.0.1',
        LOCAL_PG_HOST: cluster.appCfg.host,
        LOCAL_PG_PORT: String(cluster.appCfg.port),
        LOCAL_PG_DATABASE: cluster.appCfg.database,
        LOCAL_PG_USER: cluster.appCfg.user,
        LOCAL_PG_PASSWORD: cluster.appCfg.password,
        QMS_CHROMIUM_WARMUP_MS: '-1',
        HEADLESS: '1'
      };
      const waitForReadyHealth = (port) => waitForCondition(async () => {
        try {
          const r = await httpRequestJson(port, 'GET', '/api/health');
          return r.statusCode === 200 && r.body && r.body.database === 'Connected' && r.body.cloudSync && r.body.cloudSync.policyEvaluated === true
            ? r.body
            : null;
        } catch (_) { return null; }
      }, 45000);

      // 10a. Failed POST /api/sync/disconnect during simulated PostgreSQL outage
      await withApiHarness(async ({ port, token, pool, dal, headOfficeSyncPublisher }) => {
        await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered', last_error = NULL`);
        fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
        const origUpsert = dal.upsertHeadOfficeConfig;
        try {
          dal.upsertHeadOfficeConfig = async () => { throw new Error('Simulated PostgreSQL outage during disconnect'); };
          const discRes = await httpRequestJson(port, 'POST', '/api/sync/disconnect', { Authorization: `Bearer ${token}` }, {});
          assert.strictEqual(discRes.statusCode, 500);
          assert.strictEqual(discRes.body.publisherStopped, true);
          assert.strictEqual(discRes.body.dbPersisted, false);
          assert.strictEqual(discRes.body.durablePausePersisted, true);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
          assert.strictEqual(branchVault.hasDurablePauseIntent(), true, 'Durable pause intent must remain on disk when DB update fails');
        } finally {
          dal.upsertHeadOfficeConfig = origUpsert;
        }
        // Keep .env=0 AND DB still enabled=true to simulate DB outage + .env still 0 before restart!
        fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
        const { rows: [beforeRestart] } = await pool.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
        assert.strictEqual(beforeRestart.enabled, true, 'Precondition: DB still has stale enabled=true before restart');
      });

      // Cold restart MUST reconcile durable pause intent -> DB becomes paused, intent cleared, publisher NEVER starts!
      const portReconcile1 = await getFreePort();
      const hbBeforeRec1 = gateway.state.heartbeats.length;
      const procRec1 = spawnBackendProcess({ ...baseChildEnv, PORT: String(portReconcile1) }, httpsPreloadPath);
      try {
        const healthRec1 = await waitForReadyHealth(portReconcile1);
        assert.ok(healthRec1, `Cold restart (10a) failed to boot:\n${procRec1.getLogs()}`);
        assert.strictEqual(healthRec1.cloudSync.disabled, true, `Expected disabled=true after durable pause reconcile, got ${JSON.stringify(healthRec1.cloudSync)}`);
        assert.strictEqual(healthRec1.cloudSync.pauseReason, 'db_paused');
        assert.strictEqual(healthRec1.cloudSync.running, false);
        assert.strictEqual(procRec1.getLogs().includes('Reconciled durable local pause intent'), true);
        assert.strictEqual(procRec1.getLogs().includes('Starting background cloud synchronization loop'), false);
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeRec1);
      } finally {
        await procRec1.stop();
      }
      const checkPool1 = new Pool(cluster.appCfg);
      try {
        const { rows: [afterRec1] } = await checkPool1.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
        assert.strictEqual(afterRec1.enabled, false, 'Startup reconciliation must persist enabled=false in PostgreSQL');
        assert.strictEqual(afterRec1.auto_sync_enabled, false, 'Startup reconciliation must persist auto_sync_enabled=false in PostgreSQL');
      } finally {
        await checkPool1.end();
      }

      // 10b. Failed PostgreSQL compensation during POST /api/settings/head-office/register (both .env write AND DB rollback fail!)
      const compActCode = 'ACT-C0AA1122-DD334455';
      const compBranchId = crypto.randomUUID();
      gateway.createActivationCode({
        code: compActCode,
        branchId: compBranchId,
        branchCode: 'IBCC-COMP',
        branchName: 'IBCC Compensation Test Branch'
      });

      await withApiHarness(async ({ port, token, pool, dal, headOfficeSyncPublisher }) => {
        const origUpsert = dal.upsertHeadOfficeConfig.bind(dal);
        const origEnv = fs.readFileSync(envFilePath, 'utf8');
        const brokenRoot = fs.mkdtempSync(path.join(tmpRoot, 'broken-comp-env-'));
        fs.mkdirSync(path.join(brokenRoot, 'vault'), { recursive: true });
        // Copy existing vault dir reference? No, keep QMS_RUNTIME_ROOT = cluster.runtimeDir and break syncRouter.persistCloudSyncFlag!
        const syncRouter = require('../backend/routes/sync');
        const origPersistFlag = syncRouter.persistCloudSyncFlag;
        let upsertCalls = 0;
        try {
          syncRouter.persistCloudSyncFlag = () => {
            const err = new Error('Simulated .env write failure during register');
            err.code = 'QMS_CONFIG_WRITE_FAILED';
            throw err;
          };
          dal.upsertHeadOfficeConfig = async (updates) => {
            upsertCalls++;
            if (upsertCalls === 1) {
              // First call succeeds (persists enabled=true, autoSyncEnabled=true)
              return origUpsert(updates);
            }
            // Second call is the DB compensation rollback — fail it!
            throw new Error('Simulated PostgreSQL compensation failure');
          };

          const regFailRes = await httpRequestJson(
            port,
            'POST',
            '/api/settings/head-office/register',
            { Authorization: `Bearer ${token}` },
            {
              portalUrl: `${gatewayBaseUrl}/functions/v1`,
              activationCode: compActCode,
              installationCode: 'ibcc-comp-test',
              installationName: 'Compensation Test Server'
            }
          );
          assert.strictEqual(regFailRes.statusCode, 500);
          assert.strictEqual(regFailRes.body.success, false);
          assert.strictEqual(regFailRes.body.compensationSucceeded, false, 'Must explicitly report compensationSucceeded=false');
          assert.ok(regFailRes.body.compensationError && regFailRes.body.compensationError.includes('compensation failure'), 'Must report compensationError alongside primary error');
          assert.strictEqual(regFailRes.body.durablePausePersisted, true, 'Must persist durable fail-closed pause intent when compensation fails');
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
          assert.strictEqual(branchVault.hasDurablePauseIntent(), true);
          // Re-save vault with production HTTPS mock hostname (preserving durable pause intent!)
          // so cold server.js validates HTTPS without QMS_ALLOW_HTTP_HEAD_OFFICE
          const compCreds = branchVault.getCredentials({ forceReload: true });
          branchVault.saveCredentials({
            installationId: compCreds.installationId,
            branchId: compCreds.branchId,
            apiKey: compCreds.apiKey,
            branchCode: compCreds.branchCode,
            branchName: compCreds.branchName,
            installationCode: compCreds.installationCode,
            installationName: compCreds.installationName,
            registeredAt: compCreds.registeredAt,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
            portalUrl: 'https://mock-headoffice.hitzqms.test'
          });
        } finally {
          dal.upsertHeadOfficeConfig = origUpsert;
          syncRouter.persistCloudSyncFlag = origPersistFlag;
          // Restore .env=0 while DB was left enabled=true by failed compensation!
          fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
        }
        const { rows: [leftInconsistent] } = await pool.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
        assert.strictEqual(leftInconsistent.enabled, true, 'Precondition: DB left enabled=true due to failed compensation');
      });

      // Cold restart MUST hold fail-closed, reconcile DB to paused, and NEVER auto-start publishing!
      const portReconcile2 = await getFreePort();
      const hbBeforeRec2 = gateway.state.heartbeats.length;
      const procRec2 = spawnBackendProcess({ ...baseChildEnv, PORT: String(portReconcile2) }, httpsPreloadPath);
      try {
        const healthRec2 = await waitForReadyHealth(portReconcile2);
        assert.ok(healthRec2, `Cold restart (10b) failed to boot:\n${procRec2.getLogs()}`);
        assert.strictEqual(healthRec2.cloudSync.disabled, true);
        assert.strictEqual(healthRec2.cloudSync.pauseReason, 'db_paused');
        assert.strictEqual(healthRec2.cloudSync.running, false);
        assert.strictEqual(procRec2.getLogs().includes('Reconciled durable local pause intent'), true);
        assert.strictEqual(procRec2.getLogs().includes('Starting background cloud synchronization loop'), false);
        assert.strictEqual(gateway.state.heartbeats.length, hbBeforeRec2);
      } finally {
        await procRec2.stop();
      }

      // 10c. New successful activation clears pause/invalidation state and cleanly restores live publishing across restart!
      const restoreActCode = 'ACT-55667788-99AABBCC';
      const restoreBranchId = crypto.randomUUID();
      gateway.createActivationCode({
        code: restoreActCode,
        branchId: restoreBranchId,
        branchCode: 'IBCC-RESTORED',
        branchName: 'IBCC Restored Branch'
      });

      await withApiHarness(async ({ port, token, headOfficeSyncPublisher }) => {
        const regRestoreRes = await httpRequestJson(
          port,
          'POST',
          '/api/settings/head-office/register',
          { Authorization: `Bearer ${token}` },
          {
            portalUrl: `${gatewayBaseUrl}/functions/v1`,
            activationCode: restoreActCode,
            installationCode: 'ibcc-restored-main',
            installationName: 'Restored Server'
          }
        );
        assert.strictEqual(regRestoreRes.statusCode, 200, `Expected 200 on clean re-activation, got ${regRestoreRes.statusCode}: ${JSON.stringify(regRestoreRes.body)}`);
        assert.strictEqual(regRestoreRes.body.config.effectivePublishingEnabled, true);
        assert.strictEqual(regRestoreRes.body.config.enabled, true);
        assert.strictEqual(branchVault.hasDurablePauseIntent(), false);
        assert.strictEqual(branchVault.isVaultInvalidated(), false);
        // Re-save vault with production HTTPS mock hostname so cold server.js validates HTTPS without QMS_ALLOW_HTTP_HEAD_OFFICE
        const restoredCreds = branchVault.getCredentials({ forceReload: true });
        branchVault.saveCredentials({
          installationId: restoredCreds.installationId,
          branchId: restoredCreds.branchId,
          apiKey: restoredCreds.apiKey,
          branchCode: restoredCreds.branchCode,
          branchName: restoredCreds.branchName,
          installationCode: restoredCreds.installationCode,
          installationName: restoredCreds.installationName,
          registeredAt: restoredCreds.registeredAt,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          portalUrl: 'https://mock-headoffice.hitzqms.test'
        });
        headOfficeSyncPublisher.stop();
      });

      const portRestored = await getFreePort();
      const hbBeforeRestored = gateway.state.heartbeats.length;
      const procRestored = spawnBackendProcess({ ...baseChildEnv, PORT: String(portRestored) }, httpsPreloadPath);
      try {
        const healthRestored = await waitForReadyHealth(portRestored);
        assert.ok(healthRestored, `Cold restart (10c restored) failed to boot:\n${procRestored.getLogs()}`);
        assert.strictEqual(healthRestored.cloudSync.disabled, false);
        assert.strictEqual(healthRestored.cloudSync.running, true);
        const gotHbRestored = await waitForCondition(() => gateway.state.heartbeats.length > hbBeforeRestored, 15000);
        assert.ok(gotHbRestored, 'Expected live heartbeat after clean re-activation and restart');
      } finally {
        await procRestored.stop();
      }
    });

    // ------------------------------------------------------------------------
    // TEST 11 (Phase 1A-R2): Separated state reporting — saved admin preference
    //                        vs valid DPAPI credentials vs effective enabled vs running/online
    // ------------------------------------------------------------------------
    await runTest('11. Status APIs strictly separate saved admin preference, DPAPI credentials, effective publishing enabled, running, and online states', async () => {
      await withApiHarness(async ({ port, token, pool, headOfficeSyncPublisher }) => {
        const auth = { Authorization: `Bearer ${token}` };

        // 11a. Valid credentials + OS kill-switch active -> savedAdminEnabled=true, effectivePublishingEnabled=false, enabled=false, isOnline=false
        await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered'`);
        headOfficeSyncPublisher.setEnvProvenance({ osDisableFlag: '1', dotenvDisableFlag: '0', envPath: envFilePath });
        headOfficeSyncPublisher._isOnline = true; // Simulate stale online flag — status APIs must still report isOnline=false!

        const hoOsKill = await httpRequestJson(port, 'GET', '/api/settings/head-office', auth);
        assert.strictEqual(hoOsKill.statusCode, 200);
        assert.strictEqual(hoOsKill.body.savedAdminEnabled, true);
        assert.strictEqual(hoOsKill.body.adminSyncPreference.enabled, true);
        assert.strictEqual(hoOsKill.body.hasPublisherCredentials, true);
        assert.strictEqual(hoOsKill.body.osKillSwitchActive, true);
        assert.strictEqual(hoOsKill.body.effectivePublishingEnabled, false);
        assert.strictEqual(hoOsKill.body.enabled, false, 'enabled must be false when OS kill-switch is active');
        assert.strictEqual(hoOsKill.body.autoSyncEnabled, false);
        assert.strictEqual(hoOsKill.body.publisherRunning, false);
        assert.strictEqual(hoOsKill.body.isOnline, false);
        assert.strictEqual(hoOsKill.body.pauseReason, 'os_disabled');

        const syncOsKill = await httpRequestJson(port, 'GET', '/api/sync/status', auth);
        assert.strictEqual(syncOsKill.statusCode, 200);
        assert.strictEqual(syncOsKill.body.savedAdminEnabled, true);
        assert.strictEqual(syncOsKill.body.hasPublisherCredentials, true);
        assert.strictEqual(syncOsKill.body.osKillSwitchActive, true);
        assert.strictEqual(syncOsKill.body.effectivePublishingEnabled, false);
        assert.strictEqual(syncOsKill.body.enabled, false);
        assert.strictEqual(syncOsKill.body.isOnline, false);

        // 11b. NO DPAPI credentials while DB has saved enabled=true -> enabled MUST be false (never misleadingly true!)
        headOfficeSyncPublisher.resetEnvProvenance();
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        const origHasCreds = branchVault.hasCredentials;
        const origGetSummary = branchVault.getVaultSummary;
        try {
          branchVault.hasCredentials = () => false;
          branchVault.getVaultSummary = () => ({
            configured: false,
            vaultFileExists: false,
            vaultPathSource: 'primary',
            vaultInvalidated: false,
            legacyFallbackSuppressed: false,
            vaultErrorCode: 'CREDENTIALS_UNAVAILABLE',
            vaultError: null
          });

          const hoNoCreds = await httpRequestJson(port, 'GET', '/api/settings/head-office', auth);
          assert.strictEqual(hoNoCreds.statusCode, 200);
          assert.strictEqual(hoNoCreds.body.savedAdminEnabled, true, 'Saved admin preference must remain visible');
          assert.strictEqual(hoNoCreds.body.adminSyncPreference.enabled, true);
          assert.strictEqual(hoNoCreds.body.hasPublisherCredentials, false);
          assert.strictEqual(hoNoCreds.body.isRegistered, false);
          assert.strictEqual(hoNoCreds.body.effectivePublishingEnabled, false);
          assert.strictEqual(hoNoCreds.body.enabled, false, 'enabled MUST NOT be true when DPAPI credentials are absent');
          assert.strictEqual(hoNoCreds.body.autoSyncEnabled, false, 'autoSyncEnabled MUST NOT be true when DPAPI credentials are absent');
          assert.strictEqual(hoNoCreds.body.publisherRunning, false);
          assert.strictEqual(hoNoCreds.body.isOnline, false);

          const syncNoCreds = await httpRequestJson(port, 'GET', '/api/sync/config', auth);
          assert.strictEqual(syncNoCreds.statusCode, 200);
          assert.strictEqual(syncNoCreds.body.savedAdminEnabled, true);
          assert.strictEqual(syncNoCreds.body.hasPublisherCredentials, false);
          assert.strictEqual(syncNoCreds.body.effectivePublishingEnabled, false);
          assert.strictEqual(syncNoCreds.body.enabled, false);
          assert.strictEqual(syncNoCreds.body.publisherRunning, false);
          assert.strictEqual(syncNoCreds.body.isOnline, false);
        } finally {
          branchVault.hasCredentials = origHasCreds;
          branchVault.getVaultSummary = origGetSummary;
          headOfficeSyncPublisher._isOnline = false;
        }
      });
    });

    // ------------------------------------------------------------------------
    // TEST 12 (Phase 1A-R3): Fail-closed filesystem marker handling
    //                        (missing, EACCES/EPERM/EIO, inaccessible parent dir,
    //                         path resolution failure, corrupted markers)
    // ------------------------------------------------------------------------
    await runTest('12. Fail-closed filesystem marker handling distinguishes absent markers from inaccessible, corrupted, and indeterminate states', async () => {
      const savedEnv = { ...process.env };
      const r3Pd = fs.mkdtempSync(path.join(tmpRoot, 'r3-markers-pd-'));
      const universalDir = path.join(r3Pd, 'HitzQMS');
      const legacyDir = path.join(r3Pd, 'HospitalQMS-IBCC-Lahore');
      const universalVaultDir = path.join(universalDir, 'vault');
      const legacyVaultDir = path.join(legacyDir, 'vault');
      fs.mkdirSync(legacyVaultDir, { recursive: true });

      const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
      const headOfficeFeedbackSyncWorker = require('../backend/services/headOfficeFeedbackSyncWorker');

      const origLstatSync = fs.lstatSync;
      const origStatSync = fs.statSync;
      const origAccessSync = fs.accessSync;
      const origReaddirSync = fs.readdirSync;
      const origReadFileSync = fs.readFileSync;

      const restoreFs = () => {
        fs.lstatSync = origLstatSync;
        fs.statSync = origStatSync;
        fs.accessSync = origAccessSync;
        fs.readdirSync = origReaddirSync;
        fs.readFileSync = origReadFileSync;
      };

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.PROGRAMDATA = r3Pd;
        process.env.ALLUSERSPROFILE = r3Pd;
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        headOfficeSyncPublisher.resetEnvProvenance();
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        // Seed a valid legacy DPAPI vault directly (without initializing Universal or creating any anchor)
        // so the fixture represents a genuinely fresh pre-upgrade installation.
        const legacyCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R3-LEG'
        };
        const legacyEnvelope12 = {
          version: '1.0.0',
          mode: 'windows_dpapi',
          scope: 'CurrentUser',
          ciphertext: branchVault.dpapiProtect(JSON.stringify(legacyCreds), 'CurrentUser'),
          savedAt: new Date().toISOString()
        };
        fs.writeFileSync(
          path.join(legacyVaultDir, 'branch_installation.dpapi'),
          JSON.stringify(legacyEnvelope12, null, 2),
          'utf8'
        );
        branchVault.resetCache();

        // 12a. Positively absent markers on a genuine fresh/pre-upgrade host (HitzQMS not yet initialized)
        assert.strictEqual(branchVault.inspectVaultInvalidationMarker().state, 'absent');
        assert.strictEqual(branchVault.isVaultInvalidated(), false);
        assert.strictEqual(branchVault.readDurablePauseIntent(), null);
        assert.strictEqual(branchVault.hasDurablePauseIntent(), false);
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), true, 'Legacy fallback works on genuinely fresh pre-upgrade host');

        // Also verify with existing accessible vault directory and positively eligible migration state
        fs.mkdirSync(universalVaultDir, { recursive: true });
        branchVault.resetCache();
        assert.strictEqual(branchVault.inspectVaultInvalidationMarker().state, 'absent');
        assert.strictEqual(branchVault.readDurablePauseIntent(), null);
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), true);

        const invMarkerPath = branchVault.getVaultInvalidationMarkerPath();
        const pauseIntentPath = branchVault.getPauseIntentPath();
        const securityStateDir = branchVault.getExpectedSecurityStateDir();

        // 12b. Inaccessible marker files (lstatSync throws EACCES, EPERM, EIO)
        for (const fsCode of ['EACCES', 'EPERM', 'EIO']) {
          // Pause intent lstat error -> fails closed and blocks BOTH publisher & feedback worker
          fs.lstatSync = function patchedLstat(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(pauseIntentPath).toLowerCase()) {
              const e = new Error(`${fsCode}: simulated pause intent stat failure`);
              e.code = fsCode;
              throw e;
            }
            return origLstatSync.call(fs, p, ...rest);
          };
          const intentIndet = branchVault.readDurablePauseIntent();
          assert.ok(intentIndet && intentIndet.active === true && intentIndet.indeterminate === true, `Pause intent ${fsCode} must fail closed as indeterminate`);
          assert.strictEqual(intentIndet.errorCode, fsCode);
          assert.strictEqual(intentIndet.diagnostic.includes(r3Pd), false, 'Diagnostic must not leak raw filesystem paths');
          assert.strictEqual(branchVault.hasDurablePauseIntent(), true);
          const polIndet = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
            osDisableFlag: undefined,
            dotenvDisableFlag: '0',
            headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
            hasCredentials: true
          });
          assert.strictEqual(polIndet.shouldStart, false);
          assert.strictEqual(polIndet.pauseReason, 'pause_intent_indeterminate');
          headOfficeSyncPublisher.start(5000);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false, `Publisher must NOT start on pause intent ${fsCode}`);
          const pubRes = await headOfficeSyncPublisher.syncOnce();
          assert.strictEqual(pubRes.status, 'paused');
          assert.strictEqual(pubRes.reason, 'pause_intent_indeterminate');
          headOfficeFeedbackSyncWorker.start(5000);
          assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false, `Feedback worker must NOT start on pause intent ${fsCode}`);
          const fbRes = await headOfficeFeedbackSyncWorker.pullOnce({ force: true });
          assert.strictEqual(fbRes.status, 'paused');
          assert.strictEqual(fbRes.reason, 'pause_intent_indeterminate');
          assert.throws(
            () => branchVault.clearDurablePauseIntent({ forceProduction: true }),
            (err) => err && err.code === fsCode,
            `clearDurablePauseIntent must throw fail-closed on ${fsCode} instead of returning false`
          );
          restoreFs();

          // Vault invalidation marker lstat error -> blocks BOTH primary & legacy fallback credentials
          fs.lstatSync = function patchedInvLstat(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(invMarkerPath).toLowerCase()) {
              const e = new Error(`${fsCode}: simulated invalidation marker stat failure`);
              e.code = fsCode;
              throw e;
            }
            return origLstatSync.call(fs, p, ...rest);
          };
          branchVault.resetCache();
          const invIndet = branchVault.inspectVaultInvalidationMarker();
          assert.strictEqual(invIndet.state, 'indeterminate');
          assert.strictEqual(invIndet.invalidated, true);
          assert.strictEqual(invIndet.errorCode, fsCode);
          assert.strictEqual(invIndet.diagnostic.includes(r3Pd), false, 'Vault diagnostic must not leak raw paths');
          assert.strictEqual(branchVault.isVaultInvalidated(), true);
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, `Indeterminate invalidation (${fsCode}) must block legacy fallback`);
          assert.throws(
            () => branchVault.getCredentials({ forceProduction: true, forceReload: true }),
            (err) => err && err.code === 'VAULT_INVALIDATION_STATE_INDETERMINATE'
          );
          assert.throws(
            () => branchVault.clearLegacyFallbackSuppression({ forceProduction: true }),
            (err) => err && err.code === fsCode
          );
          restoreFs();
        }

        // 12c. Inaccessible parent directory (security state dir access throws EACCES)
        fs.accessSync = function patchedAccess(p, ...rest) {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(securityStateDir).toLowerCase()) {
            const e = new Error('EACCES: parent directory unreadable');
            e.code = 'EACCES';
            throw e;
          }
          return origAccessSync.call(fs, p, ...rest);
        };
        branchVault.resetCache();
        assert.strictEqual(branchVault.readDurablePauseIntent().indeterminate, true, 'Inaccessible security state dir must make pause intent indeterminate');
        assert.strictEqual(branchVault.hasDurablePauseIntent(), true);
        assert.strictEqual(branchVault.inspectVaultInvalidationMarker().state, 'indeterminate', 'Inaccessible security state dir must make vault invalidation indeterminate');
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, 'Inaccessible security state dir must block legacy credential fallback');
        restoreFs();

        // 12d. Corrupted pause intent file (invalid JSON and malformed active:false) & unreadable present marker
        fs.writeFileSync(pauseIntentPath, '{not-valid-json', 'utf8');
        const corrupted1 = branchVault.readDurablePauseIntent();
        assert.strictEqual(corrupted1.active, true);
        assert.strictEqual(corrupted1.corrupted, true);
        assert.strictEqual(corrupted1.reason, 'corrupted_pause_intent');
        assert.strictEqual(branchVault.hasDurablePauseIntent(), true);

        fs.writeFileSync(pauseIntentPath, JSON.stringify({ active: false }), 'utf8');
        const corrupted2 = branchVault.readDurablePauseIntent();
        assert.strictEqual(corrupted2.active, true);
        assert.strictEqual(corrupted2.corrupted, true);

        fs.readFileSync = function patchedRead(p, ...rest) {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(pauseIntentPath).toLowerCase()) {
            const e = new Error('EIO: disk I/O error reading pause intent');
            e.code = 'EIO';
            throw e;
          }
          return origReadFileSync.call(fs, p, ...rest);
        };
        const unreadableIntent = branchVault.readDurablePauseIntent();
        assert.strictEqual(unreadableIntent.active, true);
        assert.strictEqual(unreadableIntent.indeterminate, true);
        assert.strictEqual(unreadableIntent.errorCode, 'EIO');
        restoreFs();
        origLstatSync(pauseIntentPath);
        fs.unlinkSync(pauseIntentPath);

        // Corrupted vault invalidation marker blocks credentials and produces safe summary diagnostics
        fs.writeFileSync(invMarkerPath, '{{{corrupted', 'utf8');
        branchVault.resetCache();
        const corruptInv = branchVault.inspectVaultInvalidationMarker();
        assert.strictEqual(corruptInv.invalidated, true);
        assert.strictEqual(corruptInv.corrupted, true);
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
        const summaryCorrupt = branchVault.getVaultSummary({ forceProduction: true, forceReload: true });
        assert.strictEqual(summaryCorrupt.configured, false);
        assert.strictEqual(summaryCorrupt.vaultInvalidated, true);
        fs.unlinkSync(invMarkerPath);

        // 12e. Path-resolution error (isolated dev with missing QMS_RUNTIME_ROOT) MUST fail closed, never return null/false!
        process.env.QMS_DEV = '1';
        process.env.QMS_LAHORE_DEV = '1';
        delete process.env.QMS_RUNTIME_ROOT;
        const pathErrIntent = branchVault.readDurablePauseIntent();
        assert.strictEqual(pathErrIntent.active, true, 'Path-resolution error on pause intent must fail closed');
        assert.strictEqual(pathErrIntent.indeterminate, true);
        assert.strictEqual(branchVault.hasDurablePauseIntent(), true);
        const pathErrInv = branchVault.inspectVaultInvalidationMarker();
        assert.strictEqual(pathErrInv.state, 'indeterminate');
        assert.strictEqual(pathErrInv.invalidated, true);
        assert.strictEqual(branchVault.isVaultInvalidated(), true);
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
      } finally {
        restoreFs();
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        headOfficeSyncPublisher.stop();
        headOfficeFeedbackSyncWorker.stop();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 13 (Phase 1A-R3): Disconnect & URL-change continue independent fail-safe
    //                        persistence (PostgreSQL + .env) even when vault ops fail,
    //                        and accurately report when ALL durable stores fail
    // ------------------------------------------------------------------------
    await runTest('13. Disconnect and URL-change attempt PostgreSQL and .env disable even when vault pause/invalidation fail, and report when all durable stores fail', async () => {
      await withApiHarness(async ({ port, token, pool, dal, headOfficeSyncPublisher, headOfficeFeedbackSyncWorker }) => {
        const auth = { Authorization: `Bearer ${token}` };
        const syncRouter = require('../backend/routes/sync');

        // 13a. Combined failure: pause-intent fails + credential-invalidation fails, while PostgreSQL & .env succeed!
        for (const scenario of [
          {
            name: 'PUT /api/settings/head-office (URL change)',
            method: 'PUT',
            urlPath: '/api/settings/head-office',
            body: { portalUrl: 'https://r3-url-change-failsafe.hitzqms.test' }
          },
          {
            name: 'POST /api/settings/head-office/disconnect',
            method: 'POST',
            urlPath: '/api/settings/head-office/disconnect',
            body: { attemptRemoteRevoke: false }
          }
        ]) {
          // Reset DB enabled=true & .env=0 & start publisher
          await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered', portal_url = 'https://mock-headoffice.hitzqms.test', service_url = 'https://mock-headoffice.hitzqms.test'`);
          fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
          process.env.QMS_DISABLE_CLOUD_SYNC = '0';
          headOfficeSyncPublisher.setPolicyBlocked(false, null);
          headOfficeSyncPublisher.start(60000, { skipInitialSync: true });
          headOfficeFeedbackSyncWorker.start(60000);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, true);
          assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, true);

          const origWritePause = branchVault.writeDurablePauseIntent;
          const origClearCreds = branchVault.clearCredentials;
          try {
            branchVault.writeDurablePauseIntent = () => {
              const err = new Error('EACCES: pause intent creation denied');
              err.code = 'EACCES';
              throw err;
            };
            branchVault.clearCredentials = () => {
              const err = new Error('EACCES: credential invalidation marker creation denied');
              err.code = 'VAULT_INVALIDATION_FAILED';
              throw err;
            };

            const res = await httpRequestJson(port, scenario.method, scenario.urlPath, auth, scenario.body);
            assert.strictEqual(res.statusCode, 500, `${scenario.name}: must return 500 when vault ops fail`);
            assert.strictEqual(res.body.success, false);
            assert.strictEqual(res.body.publisherStopped, true);
            assert.strictEqual(res.body.pauseIntentPersisted, false);
            assert.strictEqual(res.body.credentialsInvalidated, false);
            assert.strictEqual(res.body.dbPaused, true, `${scenario.name}: PostgreSQL MUST still be updated to disabled despite vault failures`);
            assert.strictEqual(res.body.envDisabled, true, `${scenario.name}: .env MUST still be updated to QMS_DISABLE_CLOUD_SYNC=1 despite vault failures`);
            assert.strictEqual(res.body.rebootPersistenceGuaranteed, true);
            assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
            assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false);

            // Verify actual PostgreSQL row & .env file on disk
            const { rows: [dbRow] } = await pool.query('SELECT enabled, auto_sync_enabled, pairing_status FROM head_office_config LIMIT 1');
            assert.strictEqual(dbRow.enabled, false, `${scenario.name}: PostgreSQL enabled must be false`);
            assert.strictEqual(dbRow.auto_sync_enabled, false, `${scenario.name}: PostgreSQL auto_sync_enabled must be false`);
            assert.strictEqual(dbRow.pairing_status, 'unpaired', `${scenario.name}: PostgreSQL pairing_status must be unpaired`);
            const envText = fs.readFileSync(envFilePath, 'utf8');
            assert.ok(/QMS_DISABLE_CLOUD_SYNC=1/.test(envText), `${scenario.name}: .env must contain QMS_DISABLE_CLOUD_SYNC=1`);
          } finally {
            branchVault.writeDurablePauseIntent = origWritePause;
            branchVault.clearCredentials = origClearCreds;
          }
        }

        // 13b. ALL durable persistence mechanisms fail (pause intent + vault clear + PostgreSQL + .env)
        for (const totalFailCase of [
          { name: 'POST /api/settings/head-office/disconnect', method: 'POST', urlPath: '/api/settings/head-office/disconnect', body: { attemptRemoteRevoke: false } },
          { name: 'PUT /api/settings/head-office (URL change)', method: 'PUT', urlPath: '/api/settings/head-office', body: { portalUrl: 'https://r3-all-fail.hitzqms.test' } },
          { name: 'POST /api/sync/disconnect', method: 'POST', urlPath: '/api/sync/disconnect', body: {} }
        ]) {
          await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered', portal_url = 'https://mock-headoffice.hitzqms.test', service_url = 'https://mock-headoffice.hitzqms.test'`);
          fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
          process.env.QMS_DISABLE_CLOUD_SYNC = '0';
          headOfficeSyncPublisher.setPolicyBlocked(false, null);
          headOfficeSyncPublisher.start(60000, { skipInitialSync: true });
          headOfficeFeedbackSyncWorker.start(60000);

          const badEnvDir = fs.mkdtempSync(path.join(tmpRoot, 'r3-all-fail-env-'));
          fs.mkdirSync(path.join(badEnvDir, '.env'), { recursive: true });
          const prevRuntimeRoot = process.env.QMS_RUNTIME_ROOT;
          const origWritePause = branchVault.writeDurablePauseIntent;
          const origClearCreds = branchVault.clearCredentials;
          const origUpsert = dal.upsertHeadOfficeConfig;
          const origPersistFlag = syncRouter.persistCloudSyncFlag;
          try {
            process.env.QMS_RUNTIME_ROOT = badEnvDir;
            branchVault.writeDurablePauseIntent = () => { throw Object.assign(new Error('Pause intent disk full'), { code: 'ENOSPC' }); };
            branchVault.clearCredentials = () => { throw Object.assign(new Error('Vault invalidation disk full'), { code: 'ENOSPC' }); };
            dal.upsertHeadOfficeConfig = async () => { throw new Error('PostgreSQL unreachable'); };
            syncRouter.persistCloudSyncFlag = () => { throw Object.assign(new Error('.env unwritable'), { code: 'QMS_CONFIG_WRITE_FAILED' }); };

            const res = await httpRequestJson(port, totalFailCase.method, totalFailCase.urlPath, auth, totalFailCase.body);
            assert.strictEqual(res.statusCode, 500, `${totalFailCase.name}: total durable failure must return 500`);
            assert.strictEqual(res.body.success, false);
            assert.strictEqual(res.body.code, 'QMS_ALL_DURABLE_PERSISTENCE_FAILED');
            assert.strictEqual(res.body.publisherStopped, true);
            assert.strictEqual(res.body.pauseIntentPersisted, false);
            assert.strictEqual(res.body.dbPaused, false);
            assert.strictEqual(res.body.envDisabled, false);
            assert.strictEqual(res.body.rebootPersistenceGuaranteed, false);
            assert.ok(/reboot persistence could not be guaranteed/i.test(res.body.error), `${totalFailCase.name}: error must explicitly state reboot persistence could not be guaranteed`);
            assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
            assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false);
          } finally {
            process.env.QMS_RUNTIME_ROOT = prevRuntimeRoot;
            branchVault.writeDurablePauseIntent = origWritePause;
            branchVault.clearCredentials = origClearCreds;
            dal.upsertHeadOfficeConfig = origUpsert;
            syncRouter.persistCloudSyncFlag = origPersistFlag;
          }
        }
      });
    });

    // ------------------------------------------------------------------------
    // TEST 14 (Phase 1A-R3): Pause-intent deletion failure across EVERY enable-capable
    //                        route, including simultaneous DB compensation failure
    // ------------------------------------------------------------------------
    await runTest('14. Pause-intent deletion failure blocks every enable route, compensates PostgreSQL & .env, reports DB compensation failures, and never starts workers', async () => {
      await withApiHarness(async ({ port, token, pool, dal, headOfficeSyncPublisher, headOfficeFeedbackSyncWorker }) => {
        const auth = { Authorization: `Bearer ${token}` };
        const pauseIntentPath = branchVault.getPauseIntentPath();
        const origUnlinkSync = fs.unlinkSync;
        const activeCreds = branchVault.getCredentials({ forceReload: true });

        const regCode1 = 'ACT-A3112233-44556677';
        gateway.createActivationCode({
          code: regCode1,
          branchId: activeCreds.branchId,
          branchCode: 'IBCC-R3-REG',
          branchName: 'IBCC R3 Register Test'
        });

        const enableRoutes = [
          {
            name: 'POST /api/sync/always-on',
            method: 'POST',
            urlPath: '/api/sync/always-on',
            body: { enabled: true }
          },
          {
            name: 'POST /api/sync/configure',
            method: 'POST',
            urlPath: '/api/sync/configure',
            body: {
              installationId: activeCreds.installationId,
              branchId: activeCreds.branchId,
              apiKey: activeCreds.apiKey,
              endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
              enableSync: true
            }
          },
          {
            name: 'PUT /api/settings/head-office',
            method: 'PUT',
            urlPath: '/api/settings/head-office',
            body: { enabled: true, autoSyncEnabled: true }
          },
          {
            name: 'POST /api/settings/head-office/auto-sync',
            method: 'POST',
            urlPath: '/api/settings/head-office/auto-sync',
            body: { enabled: true }
          },
          {
            name: 'POST /api/settings/head-office/register',
            method: 'POST',
            urlPath: '/api/settings/head-office/register',
            body: {
              portalUrl: `${gatewayBaseUrl}/functions/v1`,
              activationCode: regCode1,
              installationCode: 'ibcc-r3-reg',
              installationName: 'R3 Register Server'
            }
          },
          {
            name: 'POST /api/settings/head-office/provision',
            method: 'POST',
            urlPath: '/api/settings/head-office/provision',
            body: {
              portalUrl: `${gatewayBaseUrl}/functions/v1`,
              ingestEndpoint: `${gatewayBaseUrl}/functions/v1/branch-sync-ingest`,
              branchId: activeCreds.branchId,
              installationId: activeCreds.installationId,
              apiKey: activeCreds.apiKey,
              verifyConnection: false
            }
          }
        ];

        // 14a. For EVERY enable route: inject EACCES deleting sync_pause_intent.json ->
        //      must return HTTP 500, keep DB & .env disabled, keep policy blocked, and start NEITHER worker!
        for (const route of enableRoutes) {
          await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered'`);
          fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
          process.env.QMS_DISABLE_CLOUD_SYNC = '0';
          branchVault.writeDurablePauseIntent({ action: 'pause', reason: `r3_test_${route.name}` });
          headOfficeSyncPublisher.stop();
          headOfficeFeedbackSyncWorker.stop();

          fs.unlinkSync = function patchedIntentUnlink(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(pauseIntentPath).toLowerCase()) {
              const e = new Error('EACCES: cannot delete sync_pause_intent.json');
              e.code = 'EACCES';
              throw e;
            }
            return origUnlinkSync.call(fs, p, ...rest);
          };

          try {
            const res = await httpRequestJson(port, route.method, route.urlPath, auth, route.body);
            assert.strictEqual(res.statusCode, 500, `${route.name}: must return 500 when pause-intent deletion fails, got ${res.statusCode} ${JSON.stringify(res.body)}`);
            assert.strictEqual(res.body.success, false);
            assert.strictEqual(res.body.pauseIntentCleared, false);
            assert.strictEqual(res.body.publisherRunning, false);
            assert.strictEqual(res.body.dbCompensated, true, `${route.name}: PostgreSQL must be compensated to disabled`);
            assert.strictEqual(res.body.envCompensated, true, `${route.name}: .env must be compensated to disabled`);
            assert.strictEqual(headOfficeSyncPublisher.isRunning, false, `${route.name}: publisher must NOT start`);
            assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false, `${route.name}: feedback worker must NOT start`);
            assert.strictEqual(headOfficeSyncPublisher.isPolicyBlocked(), true, `${route.name}: policy block must remain active`);
            assert.strictEqual(branchVault.hasDurablePauseIntent(), true, `${route.name}: durable pause intent remains active`);

            const { rows: [dbAfter] } = await pool.query('SELECT enabled, auto_sync_enabled FROM head_office_config LIMIT 1');
            assert.strictEqual(dbAfter.enabled, false, `${route.name}: PostgreSQL enabled must be false`);
            assert.strictEqual(dbAfter.auto_sync_enabled, false, `${route.name}: PostgreSQL auto_sync_enabled must be false`);
            assert.ok(/QMS_DISABLE_CLOUD_SYNC=1/.test(fs.readFileSync(envFilePath, 'utf8')), `${route.name}: .env must be compensated to QMS_DISABLE_CLOUD_SYNC=1`);
          } finally {
            fs.unlinkSync = origUnlinkSync;
            // Restore valid mock HTTPS vault creds if register/provision overwrote endpoint with loopback URL
            branchVault.saveCredentials({
              ...activeCreds,
              endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
              portalUrl: 'https://mock-headoffice.hitzqms.test'
            });
          }
        }

        // 14b. Simultaneous pause-intent deletion failure AND PostgreSQL compensation failure
        //      on both POST /api/sync/always-on and POST /api/settings/head-office/auto-sync
        for (const compCase of [
          { name: 'POST /api/sync/always-on', urlPath: '/api/sync/always-on' },
          { name: 'POST /api/settings/head-office/auto-sync', urlPath: '/api/settings/head-office/auto-sync' }
        ]) {
          // Ensure DB is already paused so ensurePauseIntentClearedBeforeEnable proceeds to clearDurablePauseIntent,
          // then fail BOTH clearDurablePauseIntent AND DB compensation upsert!
          await pool.query(`UPDATE head_office_config SET enabled = FALSE, auto_sync_enabled = FALSE, pairing_status = 'registered'`);
          fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
          branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'r3_dual_failure_test' });
          headOfficeSyncPublisher.stop();
          headOfficeFeedbackSyncWorker.stop();

          const origUpsert = dal.upsertHeadOfficeConfig;
          fs.unlinkSync = function patchedIntentUnlink(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(pauseIntentPath).toLowerCase()) {
              const e = new Error('EPERM: pause intent locked');
              e.code = 'EPERM';
              throw e;
            }
            return origUnlinkSync.call(fs, p, ...rest);
          };
          dal.upsertHeadOfficeConfig = async () => {
            throw new Error('Simulated PostgreSQL compensation failure during marker-clear abort');
          };

          try {
            const res = await httpRequestJson(port, 'POST', compCase.urlPath, auth, { enabled: true });
            assert.strictEqual(res.statusCode, 500);
            assert.strictEqual(res.body.success, false);
            assert.strictEqual(res.body.pauseIntentCleared, false);
            assert.strictEqual(res.body.compensationSucceeded, false, `${compCase.name}: must report compensationSucceeded=false`);
            assert.strictEqual(res.body.dbCompensated, false);
            assert.ok(res.body.dbCompensationError && res.body.dbCompensationError.includes('compensation failure'), `${compCase.name}: must report dbCompensationError`);
            assert.ok(res.body.error && res.body.error.includes('pause intent') && res.body.error.includes('compensation'), `${compCase.name}: error must mention both original and compensation failures`);
            assert.strictEqual(res.body.durablePausePersisted, true);
            assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
            assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false);
            assert.strictEqual(branchVault.hasDurablePauseIntent(), true);
          } finally {
            fs.unlinkSync = origUnlinkSync;
            dal.upsertHeadOfficeConfig = origUpsert;
          }
        }

        // Clean up pause intent so cluster exits cleanly
        try { branchVault.clearDurablePauseIntent(); } catch (_) {}
      });
    });

    // ------------------------------------------------------------------------
    // TEST 15 (Phase 1A-R4): Legacy credential resurrection prevented after
    //                        deleting the entire Universal vault directory,
    //                        verified in a brand-new Node process + activation restore
    // ------------------------------------------------------------------------
    await runTest('15. Deleting the Universal vault directory after disconnect cannot resurrect legacy credentials across a new Node process; explicit activation restores cleanly', async () => {
      const savedEnv = { ...process.env };
      const r4Pd = fs.mkdtempSync(path.join(tmpRoot, 'r4-vault-resurrection-pd-'));
      const universalDir = path.join(r4Pd, 'HitzQMS');
      const universalVaultDir = path.join(universalDir, 'vault');
      const universalStateDir = path.join(universalDir, 'sync-state');
      const legacyVaultDir = path.join(r4Pd, 'HospitalQMS-IBCC-Lahore', 'vault');
      const legacyVaultFile = path.join(legacyVaultDir, 'branch_installation.dpapi');
      fs.mkdirSync(legacyVaultDir, { recursive: true });

      const spawnVaultProbe = (pdRoot) => {
        const probeScript = [
          "const bv = require('./backend/services/branchVault');",
          "bv.setSidResolverForTest(() => 'S-1-5-18');",
          "bv.resetCache();",
          "const hasCreds = bv.hasCredentials({ forceProduction: true, forceReload: true });",
          "const invalidated = bv.isVaultInvalidated();",
          "const migration = bv.inspectMigrationState();",
          "const pauseIntent = bv.readDurablePauseIntent();",
          "let credId = null, credErrCode = null;",
          "try { credId = bv.getCredentials({ forceProduction: true, forceReload: true }).installationId; } catch (e) { credErrCode = e.code || e.message; }",
          "console.log(JSON.stringify({ hasCreds, invalidated, migrationState: migration.status, pauseActive: Boolean(pauseIntent && pauseIntent.active), credId, credErrCode }));"
        ].join(' ');
        const probeEnv = {
          ...process.env,
          NODE_ENV: 'test',
          QMS_UNIVERSAL_PRODUCT: '1',
          QMS_BRANCH_KEY: 'qms-universal',
          PROGRAMDATA: pdRoot,
          ALLUSERSPROFILE: pdRoot
        };
        delete probeEnv.QMS_DEV;
        delete probeEnv.QMS_LAHORE_DEV;
        delete probeEnv.QMS_RUNTIME_ROOT;
        const out = execFileSync(process.execPath, ['-e', probeScript], {
          cwd: ROOT,
          env: probeEnv,
          encoding: 'utf8',
          timeout: 15000
        }).trim();
        const lastLine = out.split(/\r?\n/).pop();
        return JSON.parse(lastLine);
      };

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.PROGRAMDATA = r4Pd;
        process.env.ALLUSERSPROFILE = r4Pd;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        // Build a valid DPAPI-encrypted legacy credential blob directly (without initializing Universal
        // or creating any migration anchor) to simulate a genuinely fresh/pre-upgrade installation.
        const legacyCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R4-LEGACY'
        };
        const legacyEnvelope15 = {
          version: '1.0.0',
          mode: 'windows_dpapi',
          scope: 'CurrentUser',
          ciphertext: branchVault.dpapiProtect(JSON.stringify(legacyCreds), 'CurrentUser'),
          savedAt: new Date().toISOString()
        };
        fs.writeFileSync(legacyVaultFile, JSON.stringify(legacyEnvelope15, null, 2), 'utf8');
        const legacyBytesBefore = fs.readFileSync(legacyVaultFile);
        branchVault.resetCache();

        // 15.1. Fresh/pre-upgrade host positively loads valid legacy credentials and writes durable migration state outside vault/
        const freshProbe = spawnVaultProbe(r4Pd);
        assert.strictEqual(freshProbe.hasCreds, true, 'Genuine pre-upgrade host must load valid legacy credentials');
        assert.strictEqual(freshProbe.credId, legacyCreds.installationId);
        assert.strictEqual(freshProbe.invalidated, false);
        assert.strictEqual(fs.existsSync(path.join(universalStateDir, 'vault_migration_state.json')), true, 'Migration state must be written inside protected sync-state directory');

        // 15.2. Disconnect writes invalidation tombstone + disconnected migration state AND pause intent OUTSIDE vault/
        branchVault.writeDurablePauseIntent({ action: 'disconnect', reason: 'r4_vault_delete_test' }, { forceProduction: true });
        branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        const invMarkerPath = branchVault.getVaultInvalidationMarkerPath();
        const pauseIntentPath = branchVault.getPauseIntentPath();
        assert.strictEqual(path.dirname(invMarkerPath).toLowerCase(), path.resolve(universalStateDir).toLowerCase(), 'Invalidation tombstone must reside in sync-state outside vault/');
        assert.strictEqual(path.dirname(pauseIntentPath).toLowerCase(), path.resolve(universalStateDir).toLowerCase(), 'Durable pause intent must reside in sync-state outside vault/');
        assert.strictEqual(fs.existsSync(invMarkerPath), true);
        assert.strictEqual(fs.existsSync(pauseIntentPath), true);

        // 15.3. Delete the ENTIRE Universal vault directory after disconnect
        fs.rmSync(universalVaultDir, { recursive: true, force: true });
        assert.strictEqual(fs.existsSync(universalVaultDir), false, 'Universal vault directory must be deleted');

        // 15.4 & 15.5. Spawn a brand-new Node process loading the vault after vault-dir deletion -> legacy MUST stay unavailable!
        const postDeleteProbe = spawnVaultProbe(r4Pd);
        assert.strictEqual(postDeleteProbe.hasCreds, false, 'Legacy credentials MUST NOT resurrect after deleting HitzQMS/vault');
        assert.strictEqual(postDeleteProbe.invalidated, true, 'Invalidation tombstone must survive HitzQMS/vault deletion');
        assert.strictEqual(postDeleteProbe.pauseActive, true, 'Durable pause intent must survive HitzQMS/vault deletion');
        assert.strictEqual(postDeleteProbe.credId, null);
        assert.strictEqual(postDeleteProbe.credErrCode, 'CREDENTIALS_UNAVAILABLE');
        assert.strictEqual(Buffer.compare(fs.readFileSync(legacyVaultFile), legacyBytesBefore), 0, 'Legacy vault bytes must remain untouched');

        // Also verify corrupted or deleted migration state inside sync-state/ fails closed and blocks legacy fallback
        const migPath = branchVault.getMigrationStatePath();
        const savedMigRaw = fs.readFileSync(migPath, 'utf8');
        const savedInvRaw = fs.readFileSync(invMarkerPath, 'utf8');
        try {
          fs.unlinkSync(invMarkerPath);
          fs.writeFileSync(migPath, '{corrupted-migration-json', 'utf8');
          const corruptMigProbe = spawnVaultProbe(r4Pd);
          assert.strictEqual(corruptMigProbe.hasCreds, false, 'Corrupted migration state must prevent legacy fallback');
          assert.strictEqual(corruptMigProbe.migrationState, 'indeterminate');

          fs.unlinkSync(migPath);
          const missingMigProbe = spawnVaultProbe(r4Pd);
          assert.strictEqual(missingMigProbe.hasCreds, false, 'Missing migration state when sync-state dir already exists must prevent legacy fallback');
          assert.strictEqual(missingMigProbe.migrationState, 'missing_state');
        } finally {
          fs.writeFileSync(migPath, savedMigRaw, 'utf8');
          fs.writeFileSync(invMarkerPath, savedInvRaw, 'utf8');
        }

        // Verify saveCredentials validates written credentials BEFORE clearing the invalidation tombstone
        const newCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R4-NEW'
        };
        const origReadFileSync = fs.readFileSync;
        const primaryVaultFile = path.join(universalVaultDir, 'branch_installation.dpapi');
        try {
          fs.readFileSync = function patchedPostWriteRead(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(primaryVaultFile).toLowerCase()) {
              return Buffer.from('corrupted-unreadable-dpapi-blob');
            }
            return origReadFileSync.call(fs, p, ...rest);
          };
          assert.throws(
            () => branchVault.saveCredentials(newCreds, { forceProduction: true }),
            (err) => err && err.code === 'VAULT_POST_WRITE_VALIDATION_FAILED',
            'saveCredentials must fail when post-write credential validation fails'
          );
          assert.strictEqual(fs.existsSync(invMarkerPath), true, 'Invalidation tombstone MUST NOT be cleared if post-write credential validation fails');
        } finally {
          fs.readFileSync = origReadFileSync;
        }

        // 15.6. Successful explicit new activation writes + validates new creds, clears tombstone, and loads cleanly in a new Node process
        branchVault.clearDurablePauseIntent({ forceProduction: true });
        branchVault.saveCredentials(newCreds, { forceProduction: true });
        assert.strictEqual(fs.existsSync(invMarkerPath), false, 'Successful validated activation must clear invalidation tombstone');
        const restoredProbe = spawnVaultProbe(r4Pd);
        assert.strictEqual(restoredProbe.hasCreds, true, 'New activation credentials must load cleanly in a new Node process');
        assert.strictEqual(restoredProbe.credId, newCreds.installationId);
        assert.strictEqual(restoredProbe.invalidated, false);
        assert.strictEqual(restoredProbe.migrationState, 'disallowed');
        assert.strictEqual(Buffer.compare(fs.readFileSync(legacyVaultFile), legacyBytesBefore), 0, 'Legacy vault bytes must still remain untouched');
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 16 (Phase 1A-R4): Remote revocation network error never skips local
    //                        credential invalidation, DB pause, or .env disable;
    //                        verified across a cold backend/server.js restart
    // ------------------------------------------------------------------------
    await runTest('16. Remote revocation network error still completes local credential invalidation, DB pause, and .env disable, surviving cold backend restart', async () => {
      const branchRegistrationService = require('../backend/services/branchRegistrationService');
      const netCreds = {
        installationId: crypto.randomUUID(),
        branchId: crypto.randomUUID(),
        apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
        endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
        portalUrl: 'https://mock-headoffice.hitzqms.test',
        branchCode: 'IBCC-R4-NET'
      };

      // 16a. Direct service test: real TCP connection-refused network error during disconnectInstallation
      const deadServer = http.createServer((req, res) => res.end());
      await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
      const closedPort = deadServer.address().port;
      await new Promise((resolve) => deadServer.close(resolve));

      const prevAllowHttp = process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test';
      process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
      try {
        branchVault.saveCredentials({
          ...netCreds,
          endpoint: `http://127.0.0.1:${closedPort}/functions/v1/branch-sync-ingest`,
          revokeEndpoint: `http://127.0.0.1:${closedPort}/functions/v1/branch-revoke`
        });
        const directRes = await branchRegistrationService.disconnectInstallation({
          attemptRemoteRevoke: true,
          requestOptions: { allowTestLoopback: true }
        });
        assert.strictEqual(directRes.remoteRevocationConfirmed, false, 'Unreachable Head Office must report remoteRevocationConfirmed=false');
        assert.ok(directRes.remoteRevocationError && directRes.remoteRevocationError.length > 0, 'Remote network error must be reported');
        assert.strictEqual(directRes.credentialsInvalidated, true, 'Local credentials must still be invalidated despite real network error');
        assert.strictEqual(branchVault.hasCredentials({ forceReload: true }), false);
      } finally {
        if (prevAllowHttp === undefined) delete process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
        else process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = prevAllowHttp;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
      }

      // 16b. Full route test: POST /api/settings/head-office/disconnect when revokeRemoteInstallation throws a network error
      let coldAuthToken = null;
      await withApiHarness(async ({ port, token, pool, headOfficeSyncPublisher, headOfficeFeedbackSyncWorker }) => {
        coldAuthToken = token;
        const auth = { Authorization: `Bearer ${token}` };
        branchVault.saveCredentials(netCreds);
        await pool.query(
          `UPDATE head_office_config
              SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered',
                  portal_url = 'https://mock-headoffice.hitzqms.test',
                  service_url = 'https://mock-headoffice.hitzqms.test',
                  branch_id = $1, installation_id = $2`,
          [netCreds.branchId, netCreds.installationId]
        );
        fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        headOfficeSyncPublisher.start(60000, { skipInitialSync: true });
        headOfficeFeedbackSyncWorker.start(60000);

        const origRevoke = branchRegistrationService.revokeRemoteInstallation;
        try {
          branchRegistrationService.revokeRemoteInstallation = async () => {
            const netErr = new Error('connect ECONNREFUSED 203.0.113.10:443');
            netErr.code = 'ECONNREFUSED';
            throw netErr;
          };

          const discRes = await httpRequestJson(port, 'POST', '/api/settings/head-office/disconnect', auth, {
            attemptRemoteRevoke: true
          });
          assert.strictEqual(discRes.statusCode, 200, `Local disconnect must succeed despite remote network error, got ${discRes.statusCode}: ${JSON.stringify(discRes.body)}`);
          assert.strictEqual(discRes.body.success, true);
          assert.strictEqual(discRes.body.remoteRevocationConfirmed, false, 'remoteRevocationConfirmed must be false');
          assert.ok(discRes.body.remoteRevocationError && discRes.body.remoteRevocationError.includes('ECONNREFUSED'), 'remoteRevocationError must capture network error');
          assert.strictEqual(discRes.body.credentialsInvalidated, true, 'credentialsInvalidated must be true');
          assert.strictEqual(discRes.body.dbPaused, true, 'dbPaused must be true');
          assert.strictEqual(discRes.body.envDisabled, true, 'envDisabled must be true');
          assert.strictEqual(discRes.body.publisherStopped, true);
          assert.strictEqual(discRes.body.feedbackWorkerStopped, true);
          assert.strictEqual(discRes.body.workersStopped, true);
          assert.strictEqual(discRes.body.pauseIntentCleared, true);
          assert.strictEqual(discRes.body.pauseIntentPending, false);
          assert.strictEqual(branchVault.hasCredentials({ forceReload: true }), false);
          assert.strictEqual(branchVault.isVaultInvalidated(), true);

          const { rows: [dbAfter] } = await pool.query('SELECT enabled, auto_sync_enabled, pairing_status FROM head_office_config LIMIT 1');
          assert.strictEqual(dbAfter.enabled, false);
          assert.strictEqual(dbAfter.auto_sync_enabled, false);
          assert.strictEqual(dbAfter.pairing_status, 'unpaired');
          assert.ok(/QMS_DISABLE_CLOUD_SYNC=1/.test(fs.readFileSync(envFilePath, 'utf8')));
        } finally {
          branchRegistrationService.revokeRemoteInstallation = origRevoke;
        }
      });

      // 16c. Cold backend/server.js restart after remote-error disconnect: old credentials cannot load & publisher stays stopped
      const portCold = await getFreePort();
      const hbBefore = gateway.state.heartbeats.length;
      const coldChildEnv = {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERNAME: process.env.USERNAME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        NODE_ENV: 'development',
        QMS_DEV: '1',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: cluster.runtimeDir,
        HOST: '127.0.0.1',
        PORT: String(portCold),
        LOCAL_PG_HOST: cluster.appCfg.host,
        LOCAL_PG_PORT: String(cluster.appCfg.port),
        LOCAL_PG_DATABASE: cluster.appCfg.database,
        LOCAL_PG_USER: cluster.appCfg.user,
        LOCAL_PG_PASSWORD: cluster.appCfg.password,
        QMS_CHROMIUM_WARMUP_MS: '-1',
        HEADLESS: '1'
      };
      const coldProc = spawnBackendProcess(coldChildEnv, httpsPreloadPath);
      try {
        const health = await waitForCondition(async () => {
          try {
            const r = await httpRequestJson(portCold, 'GET', '/api/health');
            return r.statusCode === 200 && r.body && r.body.database === 'Connected' && r.body.cloudSync && r.body.cloudSync.policyEvaluated === true
              ? r.body
              : null;
          } catch (_) { return null; }
        }, 45000);
        assert.ok(health, `Cold backend restart (16c) failed to boot:\n${coldProc.getLogs()}`);
        assert.strictEqual(health.cloudSync.configured, false, 'Old credentials must NOT load after cold backend restart');
        assert.strictEqual(health.cloudSync.running, false, 'Publisher must NOT run after cold backend restart');
        assert.strictEqual(coldProc.getLogs().includes('Starting background cloud synchronization loop'), false);

        const statusRes = await httpRequestJson(portCold, 'GET', '/api/settings/head-office', {
          Authorization: `Bearer ${coldAuthToken}`
        });
        assert.strictEqual(statusRes.statusCode, 200);
        assert.strictEqual(statusRes.body.hasPublisherCredentials, false, 'Old credentials must NOT load after cold backend restart');
        assert.strictEqual(statusRes.body.isRegistered, false);
        assert.strictEqual(statusRes.body.vaultInvalidated, true);
        assert.strictEqual(statusRes.body.enabled, false);
        assert.strictEqual(statusRes.body.publisherRunning, false);
        await new Promise((r) => setTimeout(r, 800));
        assert.strictEqual(gateway.state.heartbeats.length, hbBefore, 'No cloud heartbeats may fire after disconnect restart');
      } finally {
        await coldProc.stop();
      }
    });

    // ------------------------------------------------------------------------
    // TEST 17 (Phase 1A-R4): Honest persistence reporting, pause-intent cleanup
    //                        diagnostics, and verified worker-stop error reporting
    // ------------------------------------------------------------------------
    await runTest('17. Accurate outcome reporting for .env pause failure without vault creds, pause-intent cleanup failure after disconnect, and worker stop failures', async () => {
      await withApiHarness(async ({ port, token, pool, headOfficeSyncPublisher, headOfficeFeedbackSyncWorker }) => {
        const auth = { Authorization: `Bearer ${token}` };
        const syncRouter = require('../backend/routes/sync');
        const pauseIntentPath = branchVault.getPauseIntentPath();

        // 17a. No vault credentials + DB pause succeeds + .env write fails ->
        //      MUST return HTTP 500 with dbPaused=true and envDisabled=false (NEVER envDisabled=true!)
        branchVault.clearCredentials({ reason: 'disconnect' });
        assert.strictEqual(branchVault.hasCredentials({ forceReload: true }), false);
        await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'unpaired'`);

        const origPersistFlag = syncRouter.persistCloudSyncFlag;
        try {
          syncRouter.persistCloudSyncFlag = () => {
            const err = new Error('EACCES: simulated read-only .env without vault creds');
            err.code = 'EACCES';
            throw err;
          };
          const pauseRes = await httpRequestJson(port, 'PUT', '/api/settings/head-office', auth, {
            enabled: false,
            autoSyncEnabled: false
          });
          assert.strictEqual(pauseRes.statusCode, 500, `Pause with failed .env write must return 500 even without vault creds, got ${pauseRes.statusCode}: ${JSON.stringify(pauseRes.body)}`);
          assert.strictEqual(pauseRes.body.success, false);
          assert.strictEqual(pauseRes.body.dbPaused, true, 'dbPaused must be true');
          assert.strictEqual(pauseRes.body.envDisabled, false, 'envDisabled MUST be false when persistAutoSyncFlag(false) fails');
          assert.ok(pauseRes.body.errors && pauseRes.body.errors.env && pauseRes.body.errors.env.includes('read-only .env'), 'errors.env must report the .env failure');
          assert.strictEqual(pauseRes.body.pauseIntentCleared, true);
          assert.strictEqual(pauseRes.body.pauseIntentPending, false);
          assert.strictEqual(pauseRes.body.publisherStopped, true);
          assert.strictEqual(pauseRes.body.feedbackWorkerStopped, true);
          assert.strictEqual(pauseRes.body.workersStopped, true);
        } finally {
          syncRouter.persistCloudSyncFlag = origPersistFlag;
        }

        // 17b. Pause-intent deletion failure after successful disconnect ->
        //      MUST NOT hide cleanup error; returns 500 with pauseIntentCleared=false, pauseIntentPending=true,
        //      and remaining pause intent continues blocking enable attempts!
        const testCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          portalUrl: 'https://mock-headoffice.hitzqms.test'
        };
        branchVault.saveCredentials(testCreds);
        await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered'`);
        fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';

        const origUnlinkSync = fs.unlinkSync;
        try {
          fs.unlinkSync = function patchedDisconnectIntentUnlink(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(pauseIntentPath).toLowerCase()) {
              const e = new Error('EPERM: pause intent locked during disconnect cleanup');
              e.code = 'EPERM';
              throw e;
            }
            return origUnlinkSync.call(fs, p, ...rest);
          };

          const discRes = await httpRequestJson(port, 'POST', '/api/settings/head-office/disconnect', auth, {
            attemptRemoteRevoke: false
          });
          assert.strictEqual(discRes.statusCode, 500, `Disconnect with failed pause-intent cleanup must return 500, got ${discRes.statusCode}: ${JSON.stringify(discRes.body)}`);
          assert.strictEqual(discRes.body.success, false);
          assert.strictEqual(discRes.body.credentialsInvalidated, true);
          assert.strictEqual(discRes.body.dbPaused, true);
          assert.strictEqual(discRes.body.envDisabled, true);
          assert.strictEqual(discRes.body.pauseIntentPersisted, true);
          assert.strictEqual(discRes.body.pauseIntentCleared, false, 'pauseIntentCleared must be false when unlink fails');
          assert.strictEqual(discRes.body.pauseIntentPending, true, 'pauseIntentPending must be true when pause intent remains');
          assert.ok(discRes.body.errors && discRes.body.errors.pauseIntentClear && discRes.body.errors.pauseIntentClear.includes('pause intent locked'));
          assert.strictEqual(branchVault.hasDurablePauseIntent(), true, 'Remaining pause intent must still be active on disk');

          // Re-save creds and verify the remaining pause intent continues blocking enable operations!
          branchVault.saveCredentials(testCreds);
          const blockedEnable = await httpRequestJson(port, 'POST', '/api/settings/head-office/auto-sync', auth, { enabled: true });
          assert.strictEqual(blockedEnable.statusCode, 500, 'Remaining pause intent must continue blocking enable attempts');
          assert.strictEqual(blockedEnable.body.pauseIntentCleared, false);
          assert.strictEqual(blockedEnable.body.pauseIntentPending, true);
          assert.strictEqual(headOfficeSyncPublisher.isRunning, false);
          assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false);
        } finally {
          fs.unlinkSync = origUnlinkSync;
          try { branchVault.clearDurablePauseIntent(); } catch (_) {}
        }

        // 17c. Publisher stop() failure AND feedback-worker stop() failure ->
        //      MUST record stopErrors, report workersStopped=false, and return HTTP 500 instead of falsely claiming stopped!
        branchVault.saveCredentials(testCreds);
        await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered'`);
        fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';

        const origPubStop = headOfficeSyncPublisher.stop.bind(headOfficeSyncPublisher);
        const origFbStop = headOfficeFeedbackSyncWorker.stop.bind(headOfficeFeedbackSyncWorker);

        // Case 1: Publisher stop() throws during POST /api/settings/head-office/disconnect
        try {
          headOfficeSyncPublisher.stop = () => {
            throw new Error('Simulated publisher timer teardown failure');
          };
          const pubFailRes = await httpRequestJson(port, 'POST', '/api/settings/head-office/disconnect', auth, {
            attemptRemoteRevoke: false
          });
          assert.strictEqual(pubFailRes.statusCode, 500, 'Disconnect must return 500 when publisher stop fails');
          assert.strictEqual(pubFailRes.body.success, false);
          assert.strictEqual(pubFailRes.body.code, 'QMS_WORKER_STOP_FAILED');
          assert.strictEqual(pubFailRes.body.publisherStopped, false, 'publisherStopped must be false on stop() error');
          assert.strictEqual(pubFailRes.body.feedbackWorkerStopped, true);
          assert.strictEqual(pubFailRes.body.workersStopped, false);
          assert.ok(pubFailRes.body.stopErrors && pubFailRes.body.stopErrors.publisherStop && pubFailRes.body.stopErrors.publisherStop.includes('teardown failure'));
          assert.strictEqual(pubFailRes.body.credentialsInvalidated, true, 'Local credentials must still be invalidated despite worker stop failure');
          assert.strictEqual(pubFailRes.body.dbPaused, true);
          assert.strictEqual(pubFailRes.body.envDisabled, true);
        } finally {
          headOfficeSyncPublisher.stop = origPubStop;
          origPubStop();
        }

        // Case 2: Feedback worker stop() fails to clear its running timer during POST /api/settings/head-office/auto-sync pause
        branchVault.saveCredentials(testCreds);
        await pool.query(`UPDATE head_office_config SET enabled = TRUE, auto_sync_enabled = TRUE, pairing_status = 'registered'`);
        fs.writeFileSync(envFilePath, 'PORT=5200\nQMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        headOfficeFeedbackSyncWorker.start(60000);
        assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, true);

        try {
          headOfficeFeedbackSyncWorker.stop = () => {
            // Deliberately fail to stop the worker without throwing -> actual isRunning check MUST catch it!
          };
          const fbFailRes = await httpRequestJson(port, 'POST', '/api/settings/head-office/auto-sync', auth, { enabled: false });
          assert.strictEqual(fbFailRes.statusCode, 500, 'Pause must return 500 when feedback worker remains running after stop()');
          assert.strictEqual(fbFailRes.body.success, false);
          assert.strictEqual(fbFailRes.body.code, 'QMS_WORKER_STOP_FAILED');
          assert.strictEqual(fbFailRes.body.publisherStopped, true);
          assert.strictEqual(fbFailRes.body.feedbackWorkerStopped, false, 'feedbackWorkerStopped must be false when worker stays running');
          assert.strictEqual(fbFailRes.body.workersStopped, false);
          assert.ok(fbFailRes.body.stopErrors && fbFailRes.body.stopErrors.feedbackWorkerStop && /remained running/i.test(fbFailRes.body.stopErrors.feedbackWorkerStop));
          assert.strictEqual(fbFailRes.body.dbPaused, true);
          assert.strictEqual(fbFailRes.body.envDisabled, true);
        } finally {
          headOfficeFeedbackSyncWorker.stop = origFbStop;
          origFbStop();
        }
      });
    });

    // ------------------------------------------------------------------------
    // TEST 18 (Phase 1A-R5): Independent Windows Registry migration anchor
    //                        prevents legacy resurrection after deleting
    //                        entire sync-state/ or vault/ or HitzQMS/, verifies
    //                        real Windows RegistrySecurity ACLs, and confirms
    //                        cold restart after explicit activation
    // ------------------------------------------------------------------------
    await runTest('18. Independent Windows Registry migration anchor blocks legacy resurrection after deleting entire sync-state/ (and vault/) across a new Node process and enforces Registry ACLs', async () => {
      const savedEnv = { ...process.env };
      const r5Pd = fs.mkdtempSync(path.join(tmpRoot, 'r5-anchor-pd-'));
      const universalDir = path.join(r5Pd, 'HitzQMS');
      const universalVaultDir = path.join(universalDir, 'vault');
      const universalStateDir = path.join(universalDir, 'sync-state');
      const legacyVaultDir = path.join(r5Pd, 'HospitalQMS-IBCC-Lahore', 'vault');
      const legacyVaultFile = path.join(legacyVaultDir, 'branch_installation.dpapi');
      fs.mkdirSync(legacyVaultDir, { recursive: true });

      const spawnR5Probe = (pdRoot) => {
        const probeScript = [
          "const bv = require('./backend/services/branchVault');",
          "const pub = require('./backend/services/headOfficeSyncPublisher');",
          "const fb = require('./backend/services/headOfficeFeedbackSyncWorker');",
          "bv.setSidResolverForTest(() => 'S-1-5-18');",
          "bv.resetCache();",
          "const anchor = bv.inspectMigrationAnchor();",
          "const sec = bv.evaluateMigrationSecurityState();",
          "const workerSec = bv.inspectSecurityStateForWorkers();",
          "const hasCreds = bv.hasCredentials({ forceProduction: true, forceReload: true });",
          "const invalidated = bv.isVaultInvalidated();",
          "let credId = null, credErrCode = null;",
          "try { credId = bv.getCredentials({ forceProduction: true, forceReload: true }).installationId; } catch (e) { credErrCode = e.code || e.message; }",
          "pub.setPolicyBlocked(false, null);",
          "pub.start(60000, { skipInitialSync: true });",
          "const pubStarted = pub.isRunning;",
          "pub.stop();",
          "fb.start(60000);",
          "const fbStarted = fb.isRunning;",
          "fb.stop();",
          "console.log(JSON.stringify({ anchorStatus: anchor.status, anchorState: anchor.state, secStatus: sec.status, workerBlocked: workerSec.blocked, workerReason: workerSec.reason, hasCreds, invalidated, credId, credErrCode, pubStarted, fbStarted }));"
        ].join(' ');
        const probeEnv = {
          ...process.env,
          NODE_ENV: 'test',
          QMS_UNIVERSAL_PRODUCT: '1',
          QMS_BRANCH_KEY: 'qms-universal',
          QMS_DISABLE_CLOUD_SYNC: '0',
          PROGRAMDATA: pdRoot,
          ALLUSERSPROFILE: pdRoot
        };
        delete probeEnv.QMS_DEV;
        delete probeEnv.QMS_LAHORE_DEV;
        delete probeEnv.QMS_RUNTIME_ROOT;
        const out = execFileSync(process.execPath, ['-e', probeScript], {
          cwd: ROOT,
          env: probeEnv,
          encoding: 'utf8',
          timeout: 20000
        }).trim();
        return JSON.parse(out.split(/\r?\n/).pop());
      };

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.PROGRAMDATA = r5Pd;
        process.env.ALLUSERSPROFILE = r5Pd;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        // Verify real production descriptor ALWAYS resolves to HKLM\SOFTWARE\HitzQMS\Universal\MigrationAnchor
        const prodDesc = branchVault.getMigrationAnchorDescriptor({
          ...process.env,
          NODE_ENV: 'production',
          QMS_UNIVERSAL_PRODUCT: '1',
          PROGRAMDATA: 'C:\\ProgramData'
        });
        assert.strictEqual(prodDesc.backend, 'windows_registry');
        assert.strictEqual(prodDesc.hive, 'LocalMachine');
        assert.strictEqual(prodDesc.fullPath, 'HKLM\\SOFTWARE\\HitzQMS\\Universal\\MigrationAnchor');
        assert.strictEqual(prodDesc.isProductionAnchor, true);

        // Seed genuinely fresh pre-R4 legacy vault (no HitzQMS/, no sync-state/, no anchor)
        const legacyCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R5-LEG'
        };
        fs.writeFileSync(
          legacyVaultFile,
          JSON.stringify({
            version: '1.0.0',
            mode: 'windows_dpapi',
            scope: 'CurrentUser',
            ciphertext: branchVault.dpapiProtect(JSON.stringify(legacyCreds), 'CurrentUser'),
            savedAt: new Date().toISOString()
          }, null, 2),
          'utf8'
        );
        const legacyBytesBefore = fs.readFileSync(legacyVaultFile);

        // 18.1. Genuine pre-R4 legacy host migrates ONCE and records independent Windows Registry anchor
        const anchorDesc = branchVault.getMigrationAnchorDescriptor();
        assert.strictEqual(anchorDesc.backend, 'windows_registry');
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Anchor starts absent on genuine fresh pre-R4 host');

        const freshProbe = spawnR5Probe(r5Pd);
        assert.strictEqual(freshProbe.hasCreds, true, 'Legitimate pre-R4 host must load legacy credentials once');
        assert.strictEqual(freshProbe.credId, legacyCreds.installationId);
        assert.strictEqual(freshProbe.invalidated, false);

        const anchorAfterMigrate = branchVault.inspectMigrationAnchor();
        assert.strictEqual(anchorAfterMigrate.status, 'eligible');
        assert.strictEqual(anchorAfterMigrate.state, 'legacy_fallback_eligible');
        assert.strictEqual(anchorAfterMigrate.legacyFallbackAllowed, true);

        // Verify REAL Windows RegistrySecurity ACL on the anchor key: inheritance disabled, zero BUILTIN\Users (S-1-5-32-545)
        const aclCheckScript = `
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$k = $base.OpenSubKey('${anchorDesc.subKey.replace(/'/g, "''")}', $false)
$acl = $k.GetAccessControl()
$sids = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { "$($_.IdentityReference.Value):$($_.RegistryRights):$($_.AccessControlType)" })
$k.Close(); $base.Close()
@{ protected = $acl.AreAccessRulesProtected; rules = $sids } | ConvertTo-Json -Compress
`.trim();
        const aclInfo = JSON.parse(execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', aclCheckScript], { encoding: 'utf8', windowsHide: true }).trim());
        assert.strictEqual(aclInfo.protected, true, 'Registry anchor ACL must disable inheritance');
        assert.ok(aclInfo.rules.some((r) => r.startsWith('S-1-5-18:FullControl:Allow')), 'Registry anchor must grant SYSTEM FullControl');
        assert.ok(aclInfo.rules.some((r) => r.startsWith('S-1-5-32-544:FullControl:Allow')), 'Registry anchor must grant Administrators FullControl');
        assert.strictEqual(aclInfo.rules.some((r) => r.startsWith('S-1-5-32-545:')), false, 'Registry anchor must NOT grant BUILTIN\\Users any access');

        // 18.2. Disconnect writes `disconnected` to independent Registry anchor BEFORE deletion
        branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        const anchorAfterDisc = branchVault.inspectMigrationAnchor();
        assert.strictEqual(anchorAfterDisc.status, 'disallowed');
        assert.strictEqual(anchorAfterDisc.state, 'disconnected');
        assert.strictEqual(anchorAfterDisc.legacyFallbackAllowed, false);

        // 18.3. CRITICAL R5 TEST: Delete the ENTIRE `sync-state/` directory after disconnect!
        fs.rmSync(universalStateDir, { recursive: true, force: true });
        assert.strictEqual(fs.existsSync(universalStateDir), false, 'Entire sync-state/ directory must be deleted');

        // Spawn a BRAND-NEW Node.js process after deleting sync-state/ -> legacy fallback MUST stay blocked!
        const postDeleteSyncStateProbe = spawnR5Probe(r5Pd);
        assert.strictEqual(postDeleteSyncStateProbe.anchorState, 'disconnected');
        assert.strictEqual(postDeleteSyncStateProbe.hasCreds, false, 'Deleting entire sync-state/ after disconnect MUST NOT resurrect legacy credentials');
        assert.strictEqual(postDeleteSyncStateProbe.invalidated, true, 'isVaultInvalidated must remain true via independent Registry anchor');
        assert.strictEqual(postDeleteSyncStateProbe.workerBlocked, true, 'Cloud workers must be blocked fail-closed');
        assert.strictEqual(postDeleteSyncStateProbe.pubStarted, false, 'Publisher must NOT start');
        assert.strictEqual(postDeleteSyncStateProbe.fbStarted, false, 'Feedback worker must NOT start');
        assert.strictEqual(postDeleteSyncStateProbe.credId, null);
        assert.strictEqual(postDeleteSyncStateProbe.credErrCode, 'CREDENTIALS_UNAVAILABLE');
        assert.strictEqual(fs.existsSync(universalStateDir), false, 'Failed probe must NOT silently recreate sync-state/');

        // Also delete the ENTIRE HitzQMS/ directory (both vault/ AND sync-state/) -> STILL blocked in a new Node process!
        fs.rmSync(universalDir, { recursive: true, force: true });
        assert.strictEqual(fs.existsSync(universalDir), false);
        const postDeleteAllHitzProbe = spawnR5Probe(r5Pd);
        assert.strictEqual(postDeleteAllHitzProbe.hasCreds, false, 'Deleting entire HitzQMS/ after disconnect MUST NOT resurrect legacy credentials');
        assert.strictEqual(postDeleteAllHitzProbe.invalidated, true);
        assert.strictEqual(postDeleteAllHitzProbe.anchorState, 'disconnected');
        assert.strictEqual(Buffer.compare(fs.readFileSync(legacyVaultFile), legacyBytesBefore), 0, 'Legacy vault bytes must remain untouched');

        // 18.4. Explicit new activation restores credentials & works across a cold Node.js restart
        const newCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R5-NEW'
        };
        branchVault.saveCredentials(newCreds, { forceProduction: true });
        const afterActivateProbe = spawnR5Probe(r5Pd);
        assert.strictEqual(afterActivateProbe.anchorState, 'universal_initialized');
        assert.strictEqual(afterActivateProbe.hasCreds, true, 'Newly activated installation must work across cold Node restart');
        assert.strictEqual(afterActivateProbe.credId, newCreds.installationId);
        assert.strictEqual(afterActivateProbe.invalidated, false);
        assert.strictEqual(afterActivateProbe.workerBlocked, false);

        // 18.5. Deleting only `vault/` after activation NEVER falls back to legacy credentials!
        fs.rmSync(universalVaultDir, { recursive: true, force: true });
        const postDeleteVaultOnlyProbe = spawnR5Probe(r5Pd);
        assert.strictEqual(postDeleteVaultOnlyProbe.hasCreds, false, 'Deleting only vault/ after activation must NOT resurrect legacy credentials');
        assert.strictEqual(postDeleteVaultOnlyProbe.credId, null);
        assert.strictEqual(postDeleteVaultOnlyProbe.anchorState, 'universal_initialized');
        assert.strictEqual(Buffer.compare(fs.readFileSync(legacyVaultFile), legacyBytesBefore), 0);
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 19 (Phase 1A-R5): Missing, corrupted, contradictory, and REAL Windows
    //                        Registry permission-denied anchor states fail closed,
    //                        block legacy fallback & cloud workers, and protect
    //                        interrupted / concurrent disconnects
    // ------------------------------------------------------------------------
    await runTest('19. Missing, corrupted, contradictory, and Windows Registry ACL-denied anchor states block fallback and cloud workers fail-closed; interrupted & concurrent disconnects cannot resurrect legacy credentials', async () => {
      const savedEnv = { ...process.env };
      const r5ErrPd = fs.mkdtempSync(path.join(tmpRoot, 'r5-anchor-err-pd-'));
      const universalDir = path.join(r5ErrPd, 'HitzQMS');
      const universalVaultDir = path.join(universalDir, 'vault');
      const universalStateDir = path.join(universalDir, 'sync-state');
      const legacyVaultDir = path.join(r5ErrPd, 'HospitalQMS-IBCC-Lahore', 'vault');
      const legacyVaultFile = path.join(legacyVaultDir, 'branch_installation.dpapi');
      fs.mkdirSync(legacyVaultDir, { recursive: true });

      const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
      const headOfficeFeedbackSyncWorker = require('../backend/services/headOfficeFeedbackSyncWorker');

      const setRawRegValues = (subKey, values) => {
        const lines = [
          "$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)",
          `$k = $base.CreateSubKey('${subKey.replace(/'/g, "''")}')`
        ];
        for (const [name, spec] of Object.entries(values)) {
          if (spec === null) {
            lines.push(`try { $k.DeleteValue('${name.replace(/'/g, "''")}', $false) } catch {}`);
          } else if (spec && typeof spec === 'object' && spec.kind) {
            if (spec.kind === 'DWord') {
              lines.push(`$k.SetValue('${name.replace(/'/g, "''")}', [int]${Number(spec.value)}, [Microsoft.Win32.RegistryValueKind]::DWord)`);
            } else {
              lines.push(`$k.SetValue('${name.replace(/'/g, "''")}', '${String(spec.value).replace(/'/g, "''")}', [Microsoft.Win32.RegistryValueKind]::${spec.kind})`);
            }
          } else {
            lines.push(`$k.SetValue('${name.replace(/'/g, "''")}', '${String(spec).replace(/'/g, "''")}', [Microsoft.Win32.RegistryValueKind]::String)`);
          }
        }
        lines.push('$k.Flush(); $k.Close(); $base.Close()');
        execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', lines.join('; ')], { encoding: 'utf8', windowsHide: true });
      };

      const setRealDenyAclOnSubKey = (subKey, denyRights) => {
        const script = `
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$k = $base.OpenSubKey('${subKey.replace(/'/g, "''")}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [System.Security.AccessControl.RegistryRights]::ChangePermissions)
$sec = New-Object System.Security.AccessControl.RegistrySecurity
$sec.SetAccessRuleProtection($true, $false)
$curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, [System.Security.AccessControl.RegistryRights]::ChangePermissions, [System.Security.AccessControl.AccessControlType]::Allow)))
$sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, [System.Security.AccessControl.RegistryRights]::${denyRights}, [System.Security.AccessControl.AccessControlType]::Deny)))
$k.SetAccessControl($sec)
$k.Close(); $base.Close()
`.trim();
        execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
      };

      const restoreFullAclOnSubKey = (subKey) => {
        const script = `
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$k = $base.OpenSubKey('${subKey.replace(/'/g, "''")}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [System.Security.AccessControl.RegistryRights]::ChangePermissions)
if ($null -ne $k) {
  $sec = New-Object System.Security.AccessControl.RegistrySecurity
  $curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, [System.Security.AccessControl.RegistryRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
  $k.SetAccessControl($sec)
  $k.Close()
}
$base.Close()
`.trim();
        execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
      };

      const assertFailClosedAndWorkersBlocked = async (label) => {
        branchVault.resetCache();
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, `${label}: credentials/legacy fallback must be blocked`);
        assert.throws(
          () => branchVault.getCredentials({ forceProduction: true, forceReload: true }),
          (err) => err && (err.code === 'VAULT_INVALIDATION_STATE_INDETERMINATE' || err.code === 'CREDENTIALS_UNAVAILABLE'),
          `${label}: getCredentials must fail closed`
        );
        const wSec = branchVault.inspectSecurityStateForWorkers();
        assert.strictEqual(wSec.blocked, true, `${label}: inspectSecurityStateForWorkers must report blocked=true`);
        const pol = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
          osDisableFlag: undefined,
          dotenvDisableFlag: '0',
          headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true },
          hasCredentials: true
        });
        assert.strictEqual(pol.shouldStart, false, `${label}: startup policy must block publishing`);
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        headOfficeSyncPublisher.start(60000, { skipInitialSync: true });
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false, `${label}: publisher must NOT start`);
        const syncRes = await headOfficeSyncPublisher.syncOnce();
        assert.strictEqual(syncRes.status, 'paused', `${label}: publisher syncOnce must return paused`);
        headOfficeFeedbackSyncWorker.start(60000);
        assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false, `${label}: feedback worker must NOT start`);
        const fbRes = await headOfficeFeedbackSyncWorker.pullOnce({ force: true });
        assert.strictEqual(fbRes.status, 'paused', `${label}: feedback worker pullOnce must return paused`);
      };

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        process.env.PROGRAMDATA = r5ErrPd;
        process.env.ALLUSERSPROFILE = r5ErrPd;
        headOfficeSyncPublisher.resetEnvProvenance();
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        const legacyCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R5-ERR'
        };
        fs.writeFileSync(
          legacyVaultFile,
          JSON.stringify({
            version: '1.0.0',
            mode: 'windows_dpapi',
            scope: 'CurrentUser',
            ciphertext: branchVault.dpapiProtect(JSON.stringify(legacyCreds), 'CurrentUser'),
            savedAt: new Date().toISOString()
          }, null, 2),
          'utf8'
        );

        const anchorDesc = branchVault.getMigrationAnchorDescriptor();

        // 19a. Missing anchor while sync-state/ exists WITHOUT valid vault_migration_state.json -> MUST fail closed & NOT recreate eligible anchor!
        fs.mkdirSync(universalStateDir, { recursive: true });
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent');
        await assertFailClosedAndWorkersBlocked('19a missing anchor with sync-state present and migration state missing');
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Must NOT silently bootstrap an eligible anchor when sync-state exists without valid R4 state');

        // 19b. Corrupted JSON in anchor -> fails closed & blocks both workers
        setRawRegValues(anchorDesc.subKey, {
          Version: { kind: 'DWord', value: 1 },
          Sequence: { kind: 'DWord', value: 1 },
          AnchorPayload: '{corrupted-json',
          State: 'legacy_fallback_eligible',
          LegacyFallbackAllowed: '1'
        });
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'indeterminate');
        assert.strictEqual(branchVault.inspectMigrationAnchor().errorCode, 'MIGRATION_ANCHOR_CORRUPTED');
        await assertFailClosedAndWorkersBlocked('19b corrupted anchor JSON');

        // 19c. Contradictory internal anchor fields (disconnected + legacyFallbackAllowed:true) -> fails closed
        setRawRegValues(anchorDesc.subKey, {
          Version: { kind: 'DWord', value: 1 },
          Sequence: { kind: 'DWord', value: 1 },
          AnchorPayload: JSON.stringify({ version: 1, state: 'disconnected', legacyFallbackAllowed: true, sequence: 1 }),
          State: 'disconnected',
          LegacyFallbackAllowed: '1'
        });
        assert.strictEqual(branchVault.inspectMigrationAnchor().errorCode, 'MIGRATION_ANCHOR_CONTRADICTORY');
        await assertFailClosedAndWorkersBlocked('19c contradictory internal anchor');

        // 19d. Contradictory scalar mirror vs canonical payload -> fails closed
        setRawRegValues(anchorDesc.subKey, {
          Version: { kind: 'DWord', value: 1 },
          Sequence: { kind: 'DWord', value: 2 },
          AnchorPayload: JSON.stringify({ version: 1, state: 'disconnected', legacyFallbackAllowed: false, sequence: 2 }),
          State: 'legacy_fallback_eligible',
          LegacyFallbackAllowed: '1'
        });
        assert.strictEqual(branchVault.inspectMigrationAnchor().errorCode, 'MIGRATION_ANCHOR_CONTRADICTORY');
        await assertFailClosedAndWorkersBlocked('19d contradictory scalar mirror');

        // 19e. Contradictory anchor (`legacy_fallback_eligible`) when sync-state/ was deleted -> fails closed without recreating sync-state/!
        branchVault.deleteTestMigrationAnchorForTest();
        branchVault.writeMigrationAnchor({ state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'r5_test' }, { forceProduction: true });
        fs.rmSync(universalStateDir, { recursive: true, force: true });
        await assertFailClosedAndWorkersBlocked('19e eligible anchor with deleted sync-state');
        assert.strictEqual(fs.existsSync(universalStateDir), false, 'Must NOT silently recreate sync-state/ when anchor exists');

        // 19f. REAL Windows RegistrySecurity `Deny ReadKey` ACL on anchor key -> EACCES fails closed & blocks workers!
        try {
          setRealDenyAclOnSubKey(anchorDesc.subKey, 'ReadKey');
          const deniedInspect = branchVault.inspectMigrationAnchor();
          assert.strictEqual(deniedInspect.status, 'indeterminate', 'Real Windows Registry Deny ReadKey must yield indeterminate');
          assert.strictEqual(deniedInspect.errorCode, 'EACCES', `Expected EACCES on real Windows Deny ReadKey, got ${deniedInspect.errorCode}`);
          await assertFailClosedAndWorkersBlocked('19f real Windows Registry Deny ReadKey ACL');
        } finally {
          restoreFullAclOnSubKey(anchorDesc.subKey);
        }

        // 19g. REAL Windows Registry write-permission failure during one-time bootstrap (Deny CreateSubKey on parent key) -> blocks fallback without bootstrapping!
        branchVault.deleteTestMigrationAnchorForTest();
        fs.rmSync(universalDir, { recursive: true, force: true });
        const parentContainerSubKey = path.dirname(anchorDesc.subKey);
        execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
          `$b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); $k=$b.CreateSubKey('${parentContainerSubKey.replace(/'/g, "''")}'); $k.Close(); $b.Close()`
        ], { encoding: 'utf8', windowsHide: true });
        try {
          setRealDenyAclOnSubKey(parentContainerSubKey, 'CreateSubKey');
          branchVault.resetCache();
          const bootFailLoc = branchVault.resolveExistingVaultLocation(process.env, { forceProduction: true });
          assert.strictEqual(bootFailLoc.invalidated, true, 'Registry write-permission failure during bootstrap must fail closed');
          assert.strictEqual(bootFailLoc.indeterminate, true);
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
          assert.strictEqual(fs.existsSync(universalStateDir), false, 'sync-state/ must NOT be created when anchor write fails');
        } finally {
          restoreFullAclOnSubKey(parentContainerSubKey);
        }

        // 19h. Interrupted disconnect: anchor writes `disconnected` FIRST, then sync-state write fails ->
        //      neither old primary credentials NOR legacy credentials can resurrect even if sync-state/ is deleted!
        const activeCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R5-ACT'
        };
        branchVault.saveCredentials(activeCreds, { forceProduction: true });
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), true);

        const origOpenSync = fs.openSync;
        try {
          fs.openSync = function patchedSyncStateFail(p, ...rest) {
            if (String(p).toLowerCase().includes(path.resolve(universalStateDir).toLowerCase())) {
              const e = new Error('EACCES: simulated interrupted disconnect during sync-state write');
              e.code = 'EACCES';
              throw e;
            }
            return origOpenSync.call(fs, p, ...rest);
          };
          assert.throws(
            () => branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' }),
            (err) => err && err.anchorWritten === true,
            'Interrupted disconnect must throw with anchorWritten=true'
          );
        } finally {
          fs.openSync = origOpenSync;
        }
        // Even though primary vault file wasn't deleted AND sync-state/ is now removed, anchor ALREADY holds `disconnected`!
        assert.strictEqual(fs.existsSync(path.join(universalVaultDir, 'branch_installation.dpapi')), true, 'Primary file left behind by interrupted disconnect');
        assert.strictEqual(branchVault.inspectMigrationAnchor().state, 'disconnected', 'Independent anchor must already record disconnected');
        fs.rmSync(universalStateDir, { recursive: true, force: true });
        branchVault.resetCache();
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, 'Interrupted disconnect must block both old primary AND legacy credentials');
        assert.strictEqual(branchVault.isVaultInvalidated(), true);

        // 19i. Concurrency & monotonicity guard: bootstrapMigrationAnchorIfAbsent cannot overwrite `disconnected`
        //      and writeMigrationAnchor refuses downgrade back to `legacy_fallback_eligible`!
        const concurrentBoot = branchVault.bootstrapMigrationAnchorIfAbsent({
          state: 'legacy_fallback_eligible',
          legacyFallbackAllowed: true,
          reason: 'concurrent_race'
        }, { forceProduction: true });
        assert.strictEqual(concurrentBoot.written, false);
        assert.strictEqual(concurrentBoot.existing, true);
        assert.strictEqual(concurrentBoot.anchor.state, 'disconnected', 'Concurrent bootstrap must preserve disconnected state');
        assert.throws(
          () => branchVault.writeMigrationAnchor({
            state: 'legacy_fallback_eligible',
            legacyFallbackAllowed: true,
            reason: 'illegal_downgrade'
          }, { forceProduction: true }),
          (err) => err && err.code === 'MIGRATION_ANCHOR_DOWNGRADE_FORBIDDEN',
          'Anchor must reject monotonic downgrade back to legacy_fallback_eligible'
        );

        // 19j. Failed disconnect where Registry anchor write ITSELF is denied (real Windows `Deny SetValue`) ->
        //      throws EACCES (never reports success), still writes sync-state fail-safe tombstone, and blocks credentials!
        branchVault.saveCredentials(activeCreds, { forceProduction: true });
        try {
          setRealDenyAclOnSubKey(anchorDesc.subKey, 'SetValue');
          assert.throws(
            () => branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' }),
            (err) => err && err.anchorWritten === false && err.invalidationMarkerWritten === true,
            'Denied anchor write during disconnect must throw while still writing sync-state fail-safe tombstone'
          );
          branchVault.resetCache();
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false, 'Credentials must stay blocked via sync-state fail-safe');
        } finally {
          restoreFullAclOnSubKey(anchorDesc.subKey);
        }
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        headOfficeSyncPublisher.stop();
        headOfficeFeedbackSyncWorker.stop();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 20 (Phase 1A-R6): Controlled one-time R4-to-R5 migration (active R4,
    //                        disconnected R4, eligible legacy R4, corrupted R4,
    //                        and concurrent migration/disconnect serialization)
    // ------------------------------------------------------------------------
    await runTest('20. Safe one-time R4-to-R5 migration handles active, disconnected, eligible legacy, corrupted R4 states, and concurrent disconnect serialization', async () => {
      const savedEnv = { ...process.env };
      const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
      const headOfficeFeedbackSyncWorker = require('../backend/services/headOfficeFeedbackSyncWorker');

      const makeDpapiEnvelope = (credsObj) => JSON.stringify({
        version: '1.0.0',
        mode: 'windows_dpapi',
        scope: 'CurrentUser',
        ciphertext: branchVault.dpapiProtect(JSON.stringify(credsObj), 'CurrentUser'),
        savedAt: new Date().toISOString()
      }, null, 2);

      const withIsolatedR4Host = async (tag, fn) => {
        const pd = fs.mkdtempSync(path.join(tmpRoot, `r6-mig-${tag}-`));
        const uDir = path.join(pd, 'HitzQMS');
        const uVaultDir = path.join(uDir, 'vault');
        const uStateDir = path.join(uDir, 'sync-state');
        const lVaultDir = path.join(pd, 'HospitalQMS-IBCC-Lahore', 'vault');
        const prevEnv = { ...process.env };
        try {
          process.env.NODE_ENV = 'test';
          delete process.env.QMS_DEV;
          delete process.env.QMS_LAHORE_DEV;
          delete process.env.QMS_RUNTIME_ROOT;
          process.env.QMS_UNIVERSAL_PRODUCT = '1';
          process.env.QMS_BRANCH_KEY = 'qms-universal';
          process.env.QMS_DISABLE_CLOUD_SYNC = '0';
          process.env.PROGRAMDATA = pd;
          process.env.ALLUSERSPROFILE = pd;
          branchVault.setSidResolverForTest(() => 'S-1-5-18');
          branchVault.resetCache();
          headOfficeSyncPublisher.resetEnvProvenance();
          headOfficeSyncPublisher.setPolicyBlocked(false, null);
          await fn({ pd, uDir, uVaultDir, uStateDir, lVaultDir });
        } finally {
          try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
          try { branchVault.setSidResolverForTest(null); } catch (_) {}
          branchVault.resetCache();
          headOfficeSyncPublisher.stop();
          headOfficeFeedbackSyncWorker.stop();
          for (const k of Object.keys(process.env)) { if (!(k in prevEnv)) delete process.env[k]; }
          Object.assign(process.env, prevEnv);
        }
      };

      const spawnR6Probe = (pdRoot) => {
        const script = [
          "const bv = require('./backend/services/branchVault');",
          "bv.setSidResolverForTest(() => 'S-1-5-18');",
          "bv.resetCache();",
          "const sec = bv.evaluateMigrationSecurityState(process.env, { forceProduction: true });",
          "const anchor = bv.inspectMigrationAnchor();",
          "const hasCreds = bv.hasCredentials({ forceProduction: true, forceReload: true });",
          "let credId = null;",
          "try { credId = bv.getCredentials({ forceProduction: true, forceReload: true }).installationId; } catch (_) {}",
          "console.log(JSON.stringify({ secStatus: sec.status, workerBlocked: sec.workerBlocked, anchorStatus: anchor.status, anchorState: anchor.state, anchorSeq: anchor.sequence || null, hasCreds, credId }));"
        ].join(' ');
        const env = {
          ...process.env,
          NODE_ENV: 'test',
          QMS_UNIVERSAL_PRODUCT: '1',
          QMS_BRANCH_KEY: 'qms-universal',
          QMS_DISABLE_CLOUD_SYNC: '0',
          PROGRAMDATA: pdRoot,
          ALLUSERSPROFILE: pdRoot
        };
        delete env.QMS_DEV;
        delete env.QMS_LAHORE_DEV;
        delete env.QMS_RUNTIME_ROOT;
        const out = execFileSync(process.execPath, ['-e', script], { cwd: ROOT, env, encoding: 'utf8', timeout: 20000 }).trim();
        return JSON.parse(out.split(/\r?\n/).pop());
      };

      try {
        // 20a. Active R4 (`universal_initialized` + valid primary vault, NO Registry anchor) ->
        //      establishes `universal_initialized` anchor and retains valid primary credentials across cold restart!
        await withIsolatedR4Host('active', async ({ pd, uVaultDir, uStateDir }) => {
          fs.mkdirSync(uVaultDir, { recursive: true });
          fs.mkdirSync(uStateDir, { recursive: true });
          const primaryCreds = {
            installationId: crypto.randomUUID(),
            branchId: crypto.randomUUID(),
            apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
            branchCode: 'IBCC-R6-ACT'
          };
          fs.writeFileSync(path.join(uVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(primaryCreds), 'utf8');
          fs.writeFileSync(path.join(uStateDir, 'vault_migration_state.json'), JSON.stringify({
            version: 1,
            state: 'universal_initialized',
            legacyFallbackAllowed: false,
            reason: 'r4_saved',
            updatedAt: new Date().toISOString()
          }, null, 2), 'utf8');
          assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Precondition: R4 host has no Registry anchor yet');

          const loaded = branchVault.getCredentials({ forceProduction: true, forceReload: true });
          assert.strictEqual(loaded.installationId, primaryCreds.installationId, 'Active R4 primary credentials must be preserved');
          const anchor = branchVault.inspectMigrationAnchor();
          assert.strictEqual(anchor.status, 'disallowed');
          assert.strictEqual(anchor.state, 'universal_initialized');
          assert.strictEqual(anchor.version, 1);
          assert.strictEqual(anchor.sequence, 1);

          const coldProbe = spawnR6Probe(pd);
          assert.strictEqual(coldProbe.hasCreds, true);
          assert.strictEqual(coldProbe.credId, primaryCreds.installationId);
          assert.strictEqual(coldProbe.anchorState, 'universal_initialized');
          assert.strictEqual(coldProbe.workerBlocked, false);
        });

        // 20b. Disconnected R4 (`disconnected` + tombstone, AND tombstone-only) ->
        //      establishes `disconnected` anchor, blocks workers, and NEVER restores legacy credentials even after sync-state/ deletion!
        await withIsolatedR4Host('disconnected', async ({ pd, uStateDir, lVaultDir }) => {
          fs.mkdirSync(uStateDir, { recursive: true });
          fs.mkdirSync(lVaultDir, { recursive: true });
          const legacyCreds = {
            installationId: crypto.randomUUID(),
            branchId: crypto.randomUUID(),
            apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest'
          };
          fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(legacyCreds), 'utf8');
          fs.writeFileSync(path.join(uStateDir, 'vault_migration_state.json'), JSON.stringify({
            version: 1,
            state: 'disconnected',
            legacyFallbackAllowed: false,
            reason: 'r4_disconnect',
            updatedAt: new Date().toISOString()
          }, null, 2), 'utf8');
          fs.writeFileSync(path.join(uStateDir, 'legacy_fallback.disabled'), JSON.stringify({
            version: 3,
            invalidated: true,
            suppressed: true,
            reason: 'disconnect',
            invalidatedAt: new Date().toISOString()
          }, null, 2), 'utf8');

          const sec = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
          assert.strictEqual(sec.status, 'disconnected');
          assert.strictEqual(sec.invalidated, true);
          assert.strictEqual(sec.workerBlocked, true);
          assert.strictEqual(branchVault.inspectMigrationAnchor().state, 'disconnected', 'Disconnected R4 must establish disconnected Registry anchor');
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);

          // Deleting sync-state/ after R4-to-R5 migration STILL blocks legacy credentials in a brand-new process!
          fs.rmSync(uStateDir, { recursive: true, force: true });
          const postDel = spawnR6Probe(pd);
          assert.strictEqual(postDel.anchorState, 'disconnected');
          assert.strictEqual(postDel.hasCreds, false);
          assert.strictEqual(postDel.workerBlocked, true);
        });

        await withIsolatedR4Host('tombstone-only', async ({ uStateDir, lVaultDir }) => {
          fs.mkdirSync(uStateDir, { recursive: true });
          fs.mkdirSync(lVaultDir, { recursive: true });
          const legacyCreds = {
            installationId: crypto.randomUUID(),
            branchId: crypto.randomUUID(),
            apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest'
          };
          fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(legacyCreds), 'utf8');
          fs.writeFileSync(path.join(uStateDir, 'legacy_fallback.disabled'), JSON.stringify({
            version: 3,
            invalidated: true,
            suppressed: true,
            reason: 'disconnect',
            invalidatedAt: new Date().toISOString()
          }, null, 2), 'utf8');

          const sec = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
          assert.strictEqual(sec.invalidated, true);
          assert.strictEqual(sec.workerBlocked, true);
          assert.strictEqual(branchVault.inspectMigrationAnchor().state, 'disconnected', 'Valid existing tombstone must establish disconnected anchor');
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
        });

        // 20c. Eligible Legacy R4 migrates ONLY with valid supporting legacy credential file & no contradiction
        await withIsolatedR4Host('legacy-valid', async ({ uStateDir, lVaultDir }) => {
          fs.mkdirSync(uStateDir, { recursive: true });
          fs.mkdirSync(lVaultDir, { recursive: true });
          const legacyCreds = {
            installationId: crypto.randomUUID(),
            branchId: crypto.randomUUID(),
            apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
            branchCode: 'IBCC-R6-LEG'
          };
          fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(legacyCreds), 'utf8');
          fs.writeFileSync(path.join(uStateDir, 'vault_migration_state.json'), JSON.stringify({
            version: 1,
            state: 'legacy_fallback_eligible',
            legacyFallbackAllowed: true,
            reason: 'r4_legacy',
            updatedAt: new Date().toISOString()
          }, null, 2), 'utf8');

          const loaded = branchVault.getCredentials({ forceProduction: true, forceReload: true });
          assert.strictEqual(loaded.installationId, legacyCreds.installationId);
          const anchor = branchVault.inspectMigrationAnchor();
          assert.strictEqual(anchor.status, 'eligible');
          assert.strictEqual(anchor.state, 'legacy_fallback_eligible');
          assert.strictEqual(anchor.legacyFallbackAllowed, true);
        });

        // Eligible Legacy R4 WITHOUT valid supporting legacy file (corrupted or missing) OR with tombstone -> FAIL CLOSED & NO anchor created!
        await withIsolatedR4Host('legacy-bad-evidence', async ({ uStateDir, lVaultDir }) => {
          fs.mkdirSync(uStateDir, { recursive: true });
          fs.mkdirSync(lVaultDir, { recursive: true });
          fs.writeFileSync(path.join(uStateDir, 'vault_migration_state.json'), JSON.stringify({
            version: 1,
            state: 'legacy_fallback_eligible',
            legacyFallbackAllowed: true,
            reason: 'r4_legacy',
            updatedAt: new Date().toISOString()
          }, null, 2), 'utf8');

          // Missing legacy file -> fail closed, anchor remains absent
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
          assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Must NOT create eligible anchor when legacy file is missing');
          assert.strictEqual(branchVault.inspectSecurityStateForWorkers().blocked, true);

          // Corrupted legacy file -> fail closed, anchor remains absent
          fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), '{"mode":"windows_dpapi","ciphertext":"not-valid-dpapi"}', 'utf8');
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
          assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Must NOT create eligible anchor when legacy file is corrupted');

          // Valid legacy file BUT contradictory invalidation tombstone -> fail closed, anchor remains absent
          const validLegacy = {
            installationId: crypto.randomUUID(),
            branchId: crypto.randomUUID(),
            apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest'
          };
          fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(validLegacy), 'utf8');
          fs.writeFileSync(path.join(uStateDir, 'legacy_fallback.disabled'), JSON.stringify({ version: 3, invalidated: true }), 'utf8');
          const secContradict = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
          assert.strictEqual(secContradict.status, 'contradictory');
          assert.strictEqual(secContradict.workerBlocked, true);
          assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Contradictory tombstone + legacy_fallback_eligible must NOT bootstrap anchor');
        });

        // 20d. Corrupted / unknown / contradictory R4 migration state -> fail closed, NO anchor created!
        await withIsolatedR4Host('corrupted-r4', async ({ uStateDir, lVaultDir }) => {
          fs.mkdirSync(uStateDir, { recursive: true });
          fs.mkdirSync(lVaultDir, { recursive: true });
          const validLegacy = {
            installationId: crypto.randomUUID(),
            branchId: crypto.randomUUID(),
            apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest'
          };
          fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(validLegacy), 'utf8');

          for (const badPayload of [
            '{bad-json',
            JSON.stringify({ version: 1, state: 'unknown_magic_state', legacyFallbackAllowed: true }),
            JSON.stringify({ version: 1, state: 'disconnected', legacyFallbackAllowed: true }),
            JSON.stringify({ version: 2, state: 'legacy_fallback_eligible', legacyFallbackAllowed: true })
          ]) {
            fs.writeFileSync(path.join(uStateDir, 'vault_migration_state.json'), badPayload, 'utf8');
            const sec = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
            assert.strictEqual(sec.indeterminate, true);
            assert.strictEqual(sec.workerBlocked, true);
            assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
            assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Corrupted/unknown R4 state must NOT create an anchor');
          }
        });

        // 20e. Concurrent R4 migration & disconnect serialized on the exact same Registry OS Mutex:
        //      disconnect MUST NEVER be downgraded or overwritten by concurrent migration!
        await withIsolatedR4Host('concurrent-race', async ({ pd, uStateDir, lVaultDir }) => {
          fs.mkdirSync(uStateDir, { recursive: true });
          fs.mkdirSync(lVaultDir, { recursive: true });
          const legacyCreds = {
            installationId: crypto.randomUUID(),
            branchId: crypto.randomUUID(),
            apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
            endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest'
          };
          fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(legacyCreds), 'utf8');
          fs.writeFileSync(path.join(uStateDir, 'vault_migration_state.json'), JSON.stringify({
            version: 1,
            state: 'legacy_fallback_eligible',
            legacyFallbackAllowed: true,
            reason: 'r4_legacy',
            updatedAt: new Date().toISOString()
          }, null, 2), 'utf8');

          const childEnv = {
            ...process.env,
            NODE_ENV: 'test',
            QMS_UNIVERSAL_PRODUCT: '1',
            QMS_BRANCH_KEY: 'qms-universal',
            PROGRAMDATA: pd,
            ALLUSERSPROFILE: pd
          };
          delete childEnv.QMS_DEV;
          delete childEnv.QMS_LAHORE_DEV;
          delete childEnv.QMS_RUNTIME_ROOT;

          const runChildAsync = (code) => new Promise((resolve, reject) => {
            const p = spawn(process.execPath, ['-e', code], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            let err = '';
            p.stdout.on('data', (d) => { out += d.toString(); });
            p.stderr.on('data', (d) => { err += d.toString(); });
            p.on('close', (exitCode) => resolve({ exitCode, out, err }));
            p.on('error', reject);
          });

          const [migRes, discRes] = await Promise.all([
            runChildAsync("const bv = require('./backend/services/branchVault'); bv.setSidResolverForTest(() => 'S-1-5-18'); bv.resetCache(); console.log(JSON.stringify(bv.evaluateMigrationSecurityState(process.env, { forceProduction: true })));"),
            runChildAsync("const bv = require('./backend/services/branchVault'); bv.setSidResolverForTest(() => 'S-1-5-18'); bv.resetCache(); bv.clearCredentials({ forceProduction: true, reason: 'concurrent_disconnect' }); console.log('DISCONNECTED_OK');")
          ]);
          assert.strictEqual(discRes.exitCode, 0, `Concurrent disconnect child failed: ${discRes.err}`);
          assert.strictEqual(migRes.exitCode, 0, `Concurrent migration child failed: ${migRes.err}`);

          // Regardless of which child acquired the OS mutex first, final anchor MUST be `disconnected`!
          const finalAnchor = branchVault.inspectMigrationAnchor();
          assert.strictEqual(finalAnchor.status, 'disallowed');
          assert.strictEqual(finalAnchor.state, 'disconnected', 'Concurrent disconnect must NEVER be downgraded or overwritten by R4 migration');
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
          assert.strictEqual(branchVault.inspectSecurityStateForWorkers().blocked, true);
        });
      } finally {
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 21 (Phase 1A-R6): Normal disconnect (while sync-state/ & tombstone
    //                        still exist) AND post-sync-state-deletion block BOTH
    //                        cloud workers including forced syncOnce/pullOnce;
    //                        explicit reactivation restores across cold restart
    // ------------------------------------------------------------------------
    await runTest('21. Normal disconnect and post-sync-state deletion both block publisher and feedback worker (including forced runs); explicit reactivation restores across cold restart', async () => {
      const savedEnv = { ...process.env };
      const r6Pd = fs.mkdtempSync(path.join(tmpRoot, 'r6-worker-block-pd-'));
      const universalStateDir = path.join(r6Pd, 'HitzQMS', 'sync-state');
      const headOfficeSyncPublisher = require('../backend/services/headOfficeSyncPublisher');
      const headOfficeFeedbackSyncWorker = require('../backend/services/headOfficeFeedbackSyncWorker');

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        process.env.PROGRAMDATA = r6Pd;
        process.env.ALLUSERSPROFILE = r6Pd;
        headOfficeSyncPublisher.resetEnvProvenance();
        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        const initialCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R6-WB'
        };
        branchVault.saveCredentials(initialCreds, { forceProduction: true });
        assert.strictEqual(branchVault.evaluateMigrationSecurityState().workerBlocked, false, 'Active initialized installation must pass security gate');

        // 21a. Normal disconnect while sync-state/ AND its invalidation tombstone STILL EXIST!
        branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        assert.strictEqual(fs.existsSync(universalStateDir), true);
        assert.strictEqual(fs.existsSync(branchVault.getVaultInvalidationMarkerPath()), true);

        const secAfterNormalDisc = branchVault.evaluateMigrationSecurityState();
        assert.strictEqual(secAfterNormalDisc.invalidated, true);
        assert.strictEqual(secAfterNormalDisc.workerBlocked, true, 'Explicit invalidation tombstone MUST set workerBlocked=true');
        assert.strictEqual(branchVault.inspectSecurityStateForWorkers().blocked, true);

        headOfficeSyncPublisher.setPolicyBlocked(false, null);
        headOfficeSyncPublisher.start(60000, { skipInitialSync: true });
        assert.strictEqual(headOfficeSyncPublisher.isRunning, false, 'Publisher must NOT start after normal disconnect');
        const forcedSync1 = await headOfficeSyncPublisher.syncOnce(25, initialCreds, null, { forceRetry: true });
        assert.strictEqual(forcedSync1.status, 'paused', 'Forced publisher syncOnce must remain blocked after normal disconnect');
        assert.strictEqual(forcedSync1.reason, 'vault_invalidated');

        headOfficeFeedbackSyncWorker.start(60000);
        assert.strictEqual(headOfficeFeedbackSyncWorker.isRunning, false, 'Feedback worker must NOT start after normal disconnect');
        const forcedPull1 = await headOfficeFeedbackSyncWorker.pullOnce({ force: true, credsOverride: initialCreds });
        assert.strictEqual(forcedPull1.status, 'paused', 'Forced feedback pullOnce must remain blocked after normal disconnect');
        assert.strictEqual(forcedPull1.reason, 'vault_invalidated');

        // 21b. Consistent disconnected anchor + consistent disconnected sync-state (without tombstone file) -> STILL workerBlocked=true!
        fs.unlinkSync(branchVault.getVaultInvalidationMarkerPath());
        const secAnchorDiscOnly = branchVault.evaluateMigrationSecurityState();
        assert.strictEqual(secAnchorDiscOnly.status, 'disconnected');
        assert.strictEqual(secAnchorDiscOnly.workerBlocked, true, 'Disconnected anchor MUST set workerBlocked=true even when sync-state is consistent');
        const forcedSync2 = await headOfficeSyncPublisher.syncOnce(25, initialCreds, null, { forceRetry: true });
        assert.strictEqual(forcedSync2.status, 'paused');
        assert.strictEqual(forcedSync2.reason, 'migration_anchor_disconnected');
        const forcedPull2 = await headOfficeFeedbackSyncWorker.pullOnce({ force: true, credsOverride: initialCreds });
        assert.strictEqual(forcedPull2.status, 'paused');
        assert.strictEqual(forcedPull2.reason, 'migration_anchor_disconnected');

        // 21c. Delete entire sync-state/ after disconnect -> verify in a brand-new Node.js process that BOTH forced workers stay blocked!
        fs.rmSync(universalStateDir, { recursive: true, force: true });
        const forcedChildScript = [
          "(async () => {",
          "const bv = require('./backend/services/branchVault');",
          "const pub = require('./backend/services/headOfficeSyncPublisher');",
          "const fb = require('./backend/services/headOfficeFeedbackSyncWorker');",
          "bv.setSidResolverForTest(() => 'S-1-5-18');",
          "bv.resetCache();",
          "pub.setPolicyBlocked(false, null);",
          `const fakeCreds = ${JSON.stringify(initialCreds)};`,
          "const sRes = await pub.syncOnce(25, fakeCreds, null, { forceRetry: true });",
          "const fRes = await fb.pullOnce({ force: true, credsOverride: fakeCreds });",
          "console.log(JSON.stringify({ sStatus: sRes.status, sReason: sRes.reason, fStatus: fRes.status, fReason: fRes.reason, hasCreds: bv.hasCredentials({ forceProduction: true, forceReload: true }) }));",
          "})().catch((e) => { console.error(e); process.exit(1); });"
        ].join(' ');
        const childOut = execFileSync(process.execPath, ['-e', forcedChildScript], {
          cwd: ROOT,
          env: { ...process.env, NODE_ENV: 'test', QMS_UNIVERSAL_PRODUCT: '1', QMS_DISABLE_CLOUD_SYNC: '0', PROGRAMDATA: r6Pd, ALLUSERSPROFILE: r6Pd },
          encoding: 'utf8',
          timeout: 20000
        }).trim();
        const childParsed = JSON.parse(childOut.split(/\r?\n/).pop());
        assert.strictEqual(childParsed.hasCreds, false);
        assert.strictEqual(childParsed.sStatus, 'paused');
        assert.strictEqual(childParsed.fStatus, 'paused');

        // 21d. Explicit authorized reactivation via saveCredentials() restores operation across a cold process restart!
        const reactivatedCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R6-REACT'
        };
        branchVault.saveCredentials(reactivatedCreds, { forceProduction: true });
        const reactivateScript = [
          "const bv = require('./backend/services/branchVault');",
          "bv.setSidResolverForTest(() => 'S-1-5-18');",
          "bv.resetCache();",
          "const sec = bv.evaluateMigrationSecurityState(process.env, { forceProduction: true });",
          "const creds = bv.getCredentials({ forceProduction: true, forceReload: true });",
          "console.log(JSON.stringify({ secStatus: sec.status, workerBlocked: sec.workerBlocked, credId: creds.installationId, anchorSeq: bv.inspectMigrationAnchor().sequence }));"
        ].join(' ');
        const reactOut = execFileSync(process.execPath, ['-e', reactivateScript], {
          cwd: ROOT,
          env: { ...process.env, NODE_ENV: 'test', QMS_UNIVERSAL_PRODUCT: '1', QMS_DISABLE_CLOUD_SYNC: '0', PROGRAMDATA: r6Pd, ALLUSERSPROFILE: r6Pd },
          encoding: 'utf8',
          timeout: 20000
        }).trim();
        const reactParsed = JSON.parse(reactOut.split(/\r?\n/).pop());
        assert.strictEqual(reactParsed.secStatus, 'universal_initialized');
        assert.strictEqual(reactParsed.workerBlocked, false);
        assert.strictEqual(reactParsed.credId, reactivatedCreds.installationId);
        assert.ok(reactParsed.anchorSeq >= 3, `Expected monotonic anchor sequence >= 3 after reactivate, got ${reactParsed.anchorSeq}`);
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        headOfficeSyncPublisher.stop();
        headOfficeFeedbackSyncWorker.stop();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 22 (Phase 1A-R6): Empty/incomplete Registry key refuses bootstrap
    //                        and overwrite; ALL 5 Registry mirrors & types
    //                        validated; clearCredentials() runs genuinely
    //                        independent persistence and preserves primary file
    //                        unless all 3 durable stores succeed
    // ------------------------------------------------------------------------
    await runTest('22. Incomplete/empty Registry keys cannot be bootstrapped or overwritten, all 5 Registry mirrors/types are validated, and clearCredentials persists anchor, migration state, and tombstone independently', async () => {
      const savedEnv = { ...process.env };
      const r6MirrorPd = fs.mkdtempSync(path.join(tmpRoot, 'r6-mirrors-pd-'));
      const universalVaultDir = path.join(r6MirrorPd, 'HitzQMS', 'vault');
      const universalStateDir = path.join(r6MirrorPd, 'HitzQMS', 'sync-state');
      const legacyVaultDir = path.join(r6MirrorPd, 'HospitalQMS-IBCC-Lahore', 'vault');
      fs.mkdirSync(legacyVaultDir, { recursive: true });

      const runPsReg = (scriptBody) => {
        execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', scriptBody], { encoding: 'utf8', windowsHide: true });
      };

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        process.env.PROGRAMDATA = r6MirrorPd;
        process.env.ALLUSERSPROFILE = r6MirrorPd;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        const legacyCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest'
        };
        fs.writeFileSync(
          path.join(legacyVaultDir, 'branch_installation.dpapi'),
          JSON.stringify({
            version: '1.0.0',
            mode: 'windows_dpapi',
            scope: 'CurrentUser',
            ciphertext: branchVault.dpapiProtect(JSON.stringify(legacyCreds), 'CurrentUser'),
            savedAt: new Date().toISOString()
          }, null, 2),
          'utf8'
        );

        const anchorDesc = branchVault.getMigrationAnchorDescriptor();
        const subEsc = anchorDesc.subKey.replace(/'/g, "''");

        // 22a. Existing EMPTY Registry key -> cannot bootstrap eligibility AND normal write refuses to overwrite!
        runPsReg(`$b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); $k=$b.CreateSubKey('${subEsc}'); $k.Close(); $b.Close()`);
        const emptyCheck = branchVault.inspectMigrationAnchor();
        assert.strictEqual(emptyCheck.status, 'indeterminate');
        assert.strictEqual(emptyCheck.errorCode, 'MIGRATION_ANCHOR_INCOMPLETE');
        assert.throws(
          () => branchVault.bootstrapMigrationAnchorIfAbsent({ state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'empty_test' }, { forceProduction: true }),
          (err) => err && err.code === 'MIGRATION_ANCHOR_INCOMPLETE',
          'Empty existing Registry key MUST NOT be bootstrapped as eligible'
        );
        assert.throws(
          () => branchVault.writeMigrationAnchor({ state: 'universal_initialized', legacyFallbackAllowed: false, reason: 'overwrite_empty' }, { forceProduction: true }),
          (err) => err && err.code === 'MIGRATION_ANCHOR_INCOMPLETE',
          'Normal write MUST refuse to overwrite an existing empty/incomplete anchor key'
        );
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
        assert.strictEqual(branchVault.inspectSecurityStateForWorkers().blocked, true);

        // 22b. Interrupted/partial Registry write (Version + State only, missing Sequence/LegacyFallbackAllowed/AnchorPayload)
        runPsReg(`$b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); $k=$b.CreateSubKey('${subEsc}'); $k.SetValue('Version',1,[Microsoft.Win32.RegistryValueKind]::DWord); $k.SetValue('State','legacy_fallback_eligible',[Microsoft.Win32.RegistryValueKind]::String); $k.Flush(); $k.Close(); $b.Close()`);
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'indeterminate');
        assert.strictEqual(branchVault.inspectMigrationAnchor().errorCode, 'MIGRATION_ANCHOR_INCOMPLETE');
        assert.throws(
          () => branchVault.bootstrapMigrationAnchorIfAbsent({ state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'partial_test' }, { forceProduction: true }),
          (err) => err && err.code === 'MIGRATION_ANCHOR_INCOMPLETE'
        );
        assert.throws(
          () => branchVault.writeMigrationAnchor({ state: 'disconnected', legacyFallbackAllowed: false, reason: 'overwrite_partial' }, { forceProduction: true }),
          (err) => err && err.code === 'MIGRATION_ANCHOR_INCOMPLETE'
        );
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);

        // 22c. Validate EVERY SINGLE ONE of the 5 Registry mirrors and their exact value types!
        const resetValidAnchor = () => {
          branchVault.deleteTestMigrationAnchorForTest();
          branchVault.writeMigrationAnchor({ state: 'universal_initialized', legacyFallbackAllowed: false, reason: 'mirror_baseline' }, { forceProduction: true });
          const ok = branchVault.inspectMigrationAnchor();
          assert.strictEqual(ok.status, 'disallowed');
          assert.strictEqual(ok.state, 'universal_initialized');
          assert.strictEqual(ok.version, 1);
          assert.strictEqual(ok.sequence, 1);
        };

        const mirrorMutations = [
          { name: 'missing Version', ps: `$k.DeleteValue('Version',$false)`, code: 'MIGRATION_ANCHOR_INCOMPLETE' },
          { name: 'Version=2 DWord', ps: `$k.SetValue('Version',2,[Microsoft.Win32.RegistryValueKind]::DWord)`, code: 'MIGRATION_ANCHOR_CONTRADICTORY' },
          { name: 'Version wrong type REG_SZ', ps: `$k.SetValue('Version','1',[Microsoft.Win32.RegistryValueKind]::String)`, code: 'MIGRATION_ANCHOR_CORRUPTED' },
          { name: 'missing Sequence', ps: `$k.DeleteValue('Sequence',$false)`, code: 'MIGRATION_ANCHOR_INCOMPLETE' },
          { name: 'Sequence=0 DWord', ps: `$k.SetValue('Sequence',0,[Microsoft.Win32.RegistryValueKind]::DWord)`, code: 'MIGRATION_ANCHOR_CONTRADICTORY' },
          { name: 'Sequence mismatch (99 vs 1)', ps: `$k.SetValue('Sequence',99,[Microsoft.Win32.RegistryValueKind]::DWord)`, code: 'MIGRATION_ANCHOR_CONTRADICTORY' },
          { name: 'Sequence wrong type REG_SZ', ps: `$k.SetValue('Sequence','1',[Microsoft.Win32.RegistryValueKind]::String)`, code: 'MIGRATION_ANCHOR_CORRUPTED' },
          { name: 'missing State', ps: `$k.DeleteValue('State',$false)`, code: 'MIGRATION_ANCHOR_INCOMPLETE' },
          { name: 'State mismatch', ps: `$k.SetValue('State','disconnected',[Microsoft.Win32.RegistryValueKind]::String)`, code: 'MIGRATION_ANCHOR_CONTRADICTORY' },
          { name: 'State wrong type REG_DWORD', ps: `$k.SetValue('State',1,[Microsoft.Win32.RegistryValueKind]::DWord)`, code: 'MIGRATION_ANCHOR_CORRUPTED' },
          { name: 'missing LegacyFallbackAllowed', ps: `$k.DeleteValue('LegacyFallbackAllowed',$false)`, code: 'MIGRATION_ANCHOR_INCOMPLETE' },
          { name: 'LegacyFallbackAllowed mismatch', ps: `$k.SetValue('LegacyFallbackAllowed','1',[Microsoft.Win32.RegistryValueKind]::String)`, code: 'MIGRATION_ANCHOR_CONTRADICTORY' },
          { name: 'LegacyFallbackAllowed wrong type REG_DWORD', ps: `$k.SetValue('LegacyFallbackAllowed',0,[Microsoft.Win32.RegistryValueKind]::DWord)`, code: 'MIGRATION_ANCHOR_CORRUPTED' },
          { name: 'missing AnchorPayload', ps: `$k.DeleteValue('AnchorPayload',$false)`, code: 'MIGRATION_ANCHOR_INCOMPLETE' },
          { name: 'AnchorPayload invalid sequence=0', ps: `$k.SetValue('AnchorPayload','{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":0}',[Microsoft.Win32.RegistryValueKind]::String)`, code: 'MIGRATION_ANCHOR_CORRUPTED' }
        ];

        for (const mut of mirrorMutations) {
          resetValidAnchor();
          runPsReg(`$b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); $k=$b.OpenSubKey('${subEsc}',$true); ${mut.ps}; $k.Flush(); $k.Close(); $b.Close()`);
          const res = branchVault.inspectMigrationAnchor();
          assert.strictEqual(res.status, 'indeterminate', `Mirror mutation "${mut.name}" must return indeterminate, got ${JSON.stringify(res)}`);
          assert.strictEqual(res.errorCode, mut.code, `Mirror mutation "${mut.name}" expected ${mut.code}, got ${res.errorCode}`);
          assert.throws(
            () => branchVault.writeMigrationAnchor({ state: 'disconnected', legacyFallbackAllowed: false, reason: 'should_refuse' }, { forceProduction: true }),
            (err) => err && (err.code === mut.code || err.code === 'MIGRATION_ANCHOR_CORRUPTED' || err.code === 'MIGRATION_ANCHOR_INCOMPLETE' || err.code === 'MIGRATION_ANCHOR_CONTRADICTORY'),
            `Normal write must refuse to overwrite mutated anchor (${mut.name})`
          );
        }

        // 22d. Genuinely independent disconnect persistence in clearCredentials():
        //      Even when vault_migration_state.json write fails, BOTH Registry anchor AND invalidation tombstone
        //      MUST still be written independently, AND primary vault file MUST NOT be deleted!
        branchVault.deleteTestMigrationAnchorForTest();
        fs.rmSync(path.join(r6MirrorPd, 'HitzQMS'), { recursive: true, force: true });
        const activeCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R6-IND'
        };
        branchVault.saveCredentials(activeCreds, { forceProduction: true });
        const primaryVaultFile = path.join(universalVaultDir, 'branch_installation.dpapi');
        assert.strictEqual(fs.existsSync(primaryVaultFile), true);

        const origOpenSync = fs.openSync;
        let partialClearErr = null;
        try {
          fs.openSync = function patchedMigStateOnlyFail(p, ...rest) {
            if (String(p).includes('vault_migration_state.json')) {
              const e = new Error('EACCES: simulated migration-state write failure');
              e.code = 'EACCES';
              throw e;
            }
            return origOpenSync.call(fs, p, ...rest);
          };
          branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        } catch (err) {
          partialClearErr = err;
        } finally {
          fs.openSync = origOpenSync;
        }

        assert.ok(partialClearErr, 'clearCredentials must throw when migration state write fails');
        assert.strictEqual(partialClearErr.anchorWritten, true, 'Independent Registry anchor must have succeeded');
        assert.strictEqual(partialClearErr.migrationStateWritten, false, 'Migration state failure must be recorded');
        assert.strictEqual(partialClearErr.invalidationMarkerWritten, true, 'Invalidation tombstone MUST still be written independently despite migration-state write failure');
        assert.ok(partialClearErr.operations && partialClearErr.operations.migrationStateError && partialClearErr.operations.migrationStateError.includes('migration-state write failure'));
        assert.strictEqual(fs.existsSync(primaryVaultFile), true, 'Primary vault file must NOT be deleted unless all required durable security-state writes succeed');
        assert.strictEqual(branchVault.inspectMigrationAnchor().state, 'disconnected');
        assert.strictEqual(fs.existsSync(branchVault.getVaultInvalidationMarkerPath()), true);
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
        assert.strictEqual(branchVault.inspectSecurityStateForWorkers().blocked, true);

        // Clean complete disconnect deletes primary file only when all 3 durable stores succeed
        const cleanOps = branchVault.clearCredentials({ forceProduction: true, reason: 'disconnect' });
        assert.strictEqual(cleanOps.anchorWritten, true);
        assert.strictEqual(cleanOps.migrationStateWritten, true);
        assert.strictEqual(cleanOps.invalidationMarkerWritten, true);
        assert.strictEqual(cleanOps.primaryFileDeleted, true);
        assert.strictEqual(fs.existsSync(primaryVaultFile), false);
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 23 (Phase 1A-R7): Explicit path inspection in R4-to-R5 migration,
    //                        clearCredentials(), and file-anchor writer;
    //                        strict PowerShell Test-ValidExistingAnchor JSON
    //                        type/integer parity & refusal to overwrite
    //                        malformed Registry anchors
    // ------------------------------------------------------------------------
    await runTest('23. R7 fail-closed path inspection (dangling symlinks & inaccessible paths in R4 migration, clearCredentials, and file-anchor writer) and strict PowerShell Test-ValidExistingAnchor JSON/type parity', async () => {
      const savedEnv = { ...process.env };
      const r7Root = fs.mkdtempSync(path.join(tmpRoot, 'r7-hardening-'));
      const r7Pd = path.join(r7Root, 'pd');
      const uDir = path.join(r7Pd, 'HitzQMS');
      const uVaultDir = path.join(uDir, 'vault');
      const uStateDir = path.join(uDir, 'sync-state');
      const lVaultDir = path.join(r7Pd, 'HospitalQMS-IBCC-Lahore', 'vault');
      const primaryVaultPath = path.join(uVaultDir, 'branch_installation.dpapi');
      const missingTarget = path.join(r7Root, 'does-not-exist-target');

      const makeDpapiEnvelope = (credsObj) => JSON.stringify({
        version: '1.0.0',
        mode: 'windows_dpapi',
        scope: 'CurrentUser',
        ciphertext: branchVault.dpapiProtect(JSON.stringify(credsObj), 'CurrentUser'),
        savedAt: new Date().toISOString()
      }, null, 2);

      const runPsReg = (scriptBody) => execFileSync(
        PS_EXE,
        ['-NoProfile', '-NonInteractive', '-Command', scriptBody],
        { encoding: 'utf8', windowsHide: true }
      ).trim();

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        process.env.PROGRAMDATA = r7Pd;
        process.env.ALLUSERSPROFILE = r7Pd;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        const legacyCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R7-LEG'
        };
        fs.mkdirSync(lVaultDir, { recursive: true });
        fs.mkdirSync(uStateDir, { recursive: true });
        fs.writeFileSync(path.join(lVaultDir, 'branch_installation.dpapi'), makeDpapiEnvelope(legacyCreds), 'utf8');
        fs.writeFileSync(path.join(uStateDir, 'vault_migration_state.json'), JSON.stringify({
          version: 1,
          state: 'legacy_fallback_eligible',
          legacyFallbackAllowed: true,
          reason: 'r4_legacy',
          updatedAt: new Date().toISOString()
        }, null, 2), 'utf8');

        // 23a(i). REAL Windows dangling symlink/junction at primary vault path blocks R4 legacy migration!
        fs.mkdirSync(uVaultDir, { recursive: true });
        fs.symlinkSync(missingTarget, primaryVaultPath, 'junction');
        assert.strictEqual(fs.existsSync(primaryVaultPath), false, 'Precondition: existsSync falsely returns false on dangling symlink');
        assert.strictEqual(fs.lstatSync(primaryVaultPath).isSymbolicLink(), true, 'Precondition: lstatSync sees real dangling symlink');

        const danglingInspect = branchVault.inspectPathPresence(primaryVaultPath, 'primary_vault_file');
        assert.strictEqual(danglingInspect.state, 'present');
        assert.strictEqual(danglingInspect.isSymbolicLink, true);

        const secDanglingPrimary = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
        assert.strictEqual(secDanglingPrimary.status, 'contradictory');
        assert.strictEqual(secDanglingPrimary.invalidated, true);
        assert.strictEqual(secDanglingPrimary.workerBlocked, true);
        assert.strictEqual(secDanglingPrimary.errorCode, 'R4_LEGACY_MIGRATION_EVIDENCE_INVALID');
        assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Dangling primary symlink must NEVER bootstrap eligible anchor');
        fs.unlinkSync(primaryVaultPath);

        // 23a(ii). REAL Windows dangling symlink/junction at parent vault directory (`HitzQMS\vault`) -> indeterminate fail-closed!
        fs.rmSync(uVaultDir, { recursive: true, force: true });
        fs.symlinkSync(missingTarget, uVaultDir, 'junction');
        const danglingParentInspect = branchVault.inspectPathPresence(primaryVaultPath, 'primary_vault_file');
        assert.strictEqual(danglingParentInspect.state, 'indeterminate');
        assert.strictEqual(danglingParentInspect.errorCode, 'PATH_PARENT_DANGLING_SYMLINK');
        const secDanglingParent = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
        assert.strictEqual(secDanglingParent.status, 'indeterminate');
        assert.strictEqual(secDanglingParent.workerBlocked, true);
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Dangling parent vault dir must NEVER bootstrap eligible anchor');
        fs.unlinkSync(uVaultDir);

        // 23a(iii). Inaccessible primary vault path (simulated EACCES on lstatSync AND real Windows NTFS icacls Deny) -> fails closed!
        fs.mkdirSync(uVaultDir, { recursive: true });
        const origLstatSync = fs.lstatSync;
        try {
          fs.lstatSync = function patchedPrimaryEacces(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(primaryVaultPath).toLowerCase()) {
              const e = new Error('EACCES: simulated inaccessible primary vault path');
              e.code = 'EACCES';
              throw e;
            }
            return origLstatSync.call(fs, p, ...rest);
          };
          const eaccesInspect = branchVault.inspectPathPresence(primaryVaultPath, 'primary_vault_file');
          assert.strictEqual(eaccesInspect.state, 'indeterminate');
          assert.strictEqual(eaccesInspect.errorCode, 'EACCES');
          const secEacces = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
          assert.strictEqual(secEacces.status, 'indeterminate');
          assert.strictEqual(secEacces.workerBlocked, true);
          assert.strictEqual(secEacces.errorCode, 'EACCES');
          assert.strictEqual(branchVault.hasCredentials({ forceProduction: true, forceReload: true }), false);
          assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'Inaccessible primary path must NEVER bootstrap eligible anchor');
        } finally {
          fs.lstatSync = origLstatSync;
        }

        const currentUser = process.env.USERNAME || process.env.USER;
        if (process.platform === 'win32' && currentUser) {
          const icaclsExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
          try {
            execFileSync(icaclsExe, [uVaultDir, '/deny', `${currentUser}:(OI)(CI)(R,RX)`], { windowsHide: true, stdio: 'pipe' });
            const realDenyInspect = branchVault.inspectPathPresence(primaryVaultPath, 'primary_vault_file');
            assert.strictEqual(realDenyInspect.state, 'indeterminate', 'Real Windows NTFS Deny on vault dir must produce indeterminate');
            const secRealDeny = branchVault.evaluateMigrationSecurityState(process.env, { forceProduction: true });
            assert.strictEqual(secRealDeny.status, 'indeterminate');
            assert.strictEqual(secRealDeny.workerBlocked, true);
            assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', 'NTFS-denied vault dir must NEVER bootstrap eligible anchor');
          } finally {
            try { execFileSync(icaclsExe, [uVaultDir, '/remove:d', currentUser], { windowsHide: true, stdio: 'pipe' }); } catch (_) {}
          }
        }

        // 23a(iv). Positive control: once primary vault path is positively confirmed absent, R4 legacy migration succeeds!
        assert.strictEqual(branchVault.inspectPathPresence(primaryVaultPath, 'primary_vault_file').state, 'absent');
        const migratedCreds = branchVault.getCredentials({ forceProduction: true, forceReload: true });
        assert.strictEqual(migratedCreds.installationId, legacyCreds.installationId);
        assert.strictEqual(branchVault.inspectMigrationAnchor().state, 'legacy_fallback_eligible');

        // 23b. Strict PowerShell Test-ValidExistingAnchor JSON numeric/type parity & refusal to overwrite malformed Registry anchors!
        const anchorDesc = branchVault.getMigrationAnchorDescriptor();
        const subEsc = anchorDesc.subKey.replace(/'/g, "''");

        const resetValidAnchor = () => {
          branchVault.deleteTestMigrationAnchorForTest();
          branchVault.writeMigrationAnchor({ state: 'universal_initialized', legacyFallbackAllowed: false, reason: 'r7_baseline' }, { forceProduction: true });
          const ok = branchVault.inspectMigrationAnchor();
          assert.strictEqual(ok.status, 'disallowed');
          assert.strictEqual(ok.state, 'universal_initialized');
          assert.strictEqual(ok.sequence, 1);
        };

        const readRawAnchorSnapshot = () => runPsReg(
          `$b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); ` +
          `$k=$b.OpenSubKey('${subEsc}',$false); ` +
          `$p=$k.GetValue('AnchorPayload',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); ` +
          `$pk=[string]$k.GetValueKind('AnchorPayload'); ` +
          `$s=$k.GetValue('State',$null); $q=$k.GetValue('Sequence',$null); ` +
          `$k.Close(); $b.Close(); ` +
          `@{ pk=$pk; p=if($p -is [byte[]]){[Convert]::ToBase64String($p)}elseif($p -is [string[]]){$p -join '|'}else{[string]$p}; s=[string]$s; q=[string]$q } | ConvertTo-Json -Compress`
        );

        const malformedRegistryCases = [
          {
            name: 'string-valued JSON version ("1")',
            ps: `$k.SetValue('AnchorPayload','{"version":"1","state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'string-valued JSON sequence ("1")',
            ps: `$k.SetValue('AnchorPayload','{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":"1"}',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'fractional JSON version (1.5)',
            ps: `$k.SetValue('AnchorPayload','{"version":1.5,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'fractional JSON sequence (1.5)',
            ps: `$k.SetValue('AnchorPayload','{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1.5}',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'boolean JSON version (true)',
            ps: `$k.SetValue('AnchorPayload','{"version":true,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'string JSON legacyFallbackAllowed ("false")',
            ps: `$k.SetValue('AnchorPayload','{"version":1,"state":"universal_initialized","legacyFallbackAllowed":"false","sequence":1}',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'case-mismatched JSON state ("UNIVERSAL_INITIALIZED")',
            ps: `$k.SetValue('AnchorPayload','{"version":1,"state":"UNIVERSAL_INITIALIZED","legacyFallbackAllowed":false,"sequence":1}',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'case-mismatched Registry State mirror ("UNIVERSAL_INITIALIZED")',
            ps: `$k.SetValue('State','UNIVERSAL_INITIALIZED',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CONTRADICTORY'
          },
          {
            name: 'JSON array payload wrapping object',
            ps: `$k.SetValue('AnchorPayload','[{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}]',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'JSON primitive string payload',
            ps: `$k.SetValue('AnchorPayload','"universal_initialized"',[Microsoft.Win32.RegistryValueKind]::String)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'wrong-type AnchorPayload REG_DWORD',
            ps: `$k.SetValue('AnchorPayload',1,[Microsoft.Win32.RegistryValueKind]::DWord)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'wrong-type AnchorPayload REG_BINARY',
            ps: `$k.SetValue('AnchorPayload',[byte[]](123,125),[Microsoft.Win32.RegistryValueKind]::Binary)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'wrong-type AnchorPayload empty REG_BINARY',
            ps: `$k.SetValue('AnchorPayload',[byte[]]@(),[Microsoft.Win32.RegistryValueKind]::Binary)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'wrong-type AnchorPayload REG_MULTI_SZ',
            ps: `$k.SetValue('AnchorPayload',[string[]]@('{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'),[Microsoft.Win32.RegistryValueKind]::MultiString)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          },
          {
            name: 'wrong-type AnchorPayload REG_EXPAND_SZ',
            ps: `$k.SetValue('AnchorPayload','{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}',[Microsoft.Win32.RegistryValueKind]::ExpandString)`,
            expectedCode: 'MIGRATION_ANCHOR_CORRUPTED'
          }
        ];

        for (const tc of malformedRegistryCases) {
          resetValidAnchor();
          runPsReg(
            `$b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); ` +
            `$k=$b.OpenSubKey('${subEsc}',$true); ${tc.ps}; $k.Flush(); $k.Close(); $b.Close()`
          );
          const beforeSnap = readRawAnchorSnapshot();

          // 1. JS inspectMigrationAnchor must reject it
          const inspected = branchVault.inspectMigrationAnchor();
          assert.strictEqual(inspected.status, 'indeterminate', `JS inspectMigrationAnchor must reject ${tc.name}, got ${JSON.stringify(inspected)}`);
          assert.strictEqual(inspected.errorCode, tc.expectedCode, `JS inspectMigrationAnchor errorCode mismatch for ${tc.name}: got ${inspected.errorCode}`);

          // 2. Normal Registry write must REFUSE to overwrite it
          assert.throws(
            () => branchVault.writeMigrationAnchor({ state: 'disconnected', legacyFallbackAllowed: false, reason: 'r7_refuse_overwrite' }, { forceProduction: true }),
            (err) => err && (err.code === tc.expectedCode || err.code === 'MIGRATION_ANCHOR_CORRUPTED' || err.code === 'MIGRATION_ANCHOR_CONTRADICTORY'),
            `Normal writeMigrationAnchor must refuse to overwrite malformed anchor (${tc.name})`
          );

          // 3. createIfAbsentOnly bootstrap must ALSO refuse
          assert.throws(
            () => branchVault.bootstrapMigrationAnchorIfAbsent({ state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'r7_refuse_boot' }, { forceProduction: true }),
            (err) => err && (err.code === tc.expectedCode || err.code === 'MIGRATION_ANCHOR_CORRUPTED' || err.code === 'MIGRATION_ANCHOR_CONTRADICTORY'),
            `bootstrapMigrationAnchorIfAbsent must refuse malformed anchor (${tc.name})`
          );

          // 4. Raw Registry key must remain completely UNCHANGED (zero overwrite!)
          const afterSnap = readRawAnchorSnapshot();
          assert.strictEqual(afterSnap, beforeSnap, `Malformed Registry anchor (${tc.name}) must NOT be overwritten`);
        }

        // 23c. Explicit path inspection in clearCredentials() primary vault deletion:
        //      (i) dangling symlink IS removed; (ii) inaccessible path surfaces VAULT_DELETE_FAILED;
        //      (iii) directory at primary path surfaces VAULT_DELETE_FAILED; (iv) confirmed ENOENT succeeds!
        branchVault.deleteTestMigrationAnchorForTest();
        fs.rmSync(uDir, { recursive: true, force: true });
        const activeCreds = {
          installationId: crypto.randomUUID(),
          branchId: crypto.randomUUID(),
          apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
          endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
          branchCode: 'IBCC-R7-CLR'
        };
        branchVault.saveCredentials(activeCreds, { forceProduction: true });

        // 23c(i) Replace primary vault file with a REAL Windows dangling symlink/junction -> clearCredentials removes it!
        fs.unlinkSync(primaryVaultPath);
        fs.symlinkSync(missingTarget, primaryVaultPath, 'junction');
        assert.strictEqual(fs.existsSync(primaryVaultPath), false);
        assert.strictEqual(fs.lstatSync(primaryVaultPath).isSymbolicLink(), true);
        const clearDanglingOps = branchVault.clearCredentials({ forceProduction: true, reason: 'r7_clear_dangling' });
        assert.strictEqual(clearDanglingOps.primaryPathState, 'present', 'clearCredentials must detect dangling symlink as present');
        assert.strictEqual(clearDanglingOps.primaryFileDeleted, true, 'clearCredentials must unlink dangling symlink');
        assert.strictEqual(branchVault.inspectPathPresence(primaryVaultPath, 'primary_vault_file').state, 'absent');

        // 23c(ii) Inaccessible primary vault path (EACCES on lstatSync) -> clearCredentials surfaces VAULT_DELETE_FAILED!
        branchVault.saveCredentials(activeCreds, { forceProduction: true });
        try {
          fs.lstatSync = function patchedClearEacces(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(primaryVaultPath).toLowerCase()) {
              const e = new Error('EACCES: simulated primary vault inspect denied');
              e.code = 'EACCES';
              throw e;
            }
            return origLstatSync.call(fs, p, ...rest);
          };
          assert.throws(
            () => branchVault.clearCredentials({ forceProduction: true, reason: 'r7_clear_eacces' }),
            (err) => err && err.code === 'VAULT_DELETE_FAILED' && err.causeCode === 'EACCES' &&
              err.anchorWritten === true && err.migrationStateWritten === true && err.invalidationMarkerWritten === true &&
              err.operations && err.operations.primaryPathState === 'indeterminate' && err.operations.primaryFileDeleted === false,
            'clearCredentials must surface primary path inspection EACCES instead of treating as ENOENT'
          );
        } finally {
          fs.lstatSync = origLstatSync;
        }

        // 23c(iii) Unexpected directory at primary vault path -> clearCredentials surfaces VAULT_DELETE_FAILED!
        fs.unlinkSync(primaryVaultPath);
        fs.mkdirSync(primaryVaultPath);
        assert.throws(
          () => branchVault.clearCredentials({ forceProduction: true, reason: 'r7_clear_dir' }),
          (err) => err && err.code === 'VAULT_DELETE_FAILED' && err.operations && err.operations.primaryPathState === 'present' && err.operations.primaryFileDeleted === false,
          'clearCredentials must surface deletion failure when primary vault path is a directory'
        );
        fs.rmdirSync(primaryVaultPath);

        // 23c(iv) Positively confirmed ENOENT -> clearCredentials succeeds cleanly with primaryPathState='absent'
        const clearAbsentOps = branchVault.clearCredentials({ forceProduction: true, reason: 'r7_clear_absent' });
        assert.strictEqual(clearAbsentOps.primaryPathState, 'absent');
        assert.strictEqual(clearAbsentOps.primaryFileDeleted, false);

        // 23d. Non-Windows file-anchor writer (`writeFileMigrationAnchor`) explicit path inspection:
        const fileAnchorDir = path.join(r7Root, 'non-win-anchor');
        fs.mkdirSync(fileAnchorDir, { recursive: true });
        const fileAnchorPath = path.join(fileAnchorDir, 'anchor.json');

        // 23d(i) Real dangling symlink at anchor path -> refuses BOTH normal write and createIfAbsentOnly!
        fs.symlinkSync(missingTarget, fileAnchorPath, 'junction');
        assert.strictEqual(fs.existsSync(fileAnchorPath), false);
        assert.throws(
          () => branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'universal_initialized', legacyFallbackAllowed: false, reason: 'r7_file_sym' }, false),
          (err) => err && err.code === 'MIGRATION_ANCHOR_CORRUPTED',
          'writeFileMigrationAnchor must refuse to overwrite dangling symlink'
        );
        assert.throws(
          () => branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'r7_file_sym_boot' }, true),
          (err) => err && err.code === 'MIGRATION_ANCHOR_CORRUPTED',
          'writeFileMigrationAnchor(createIfAbsentOnly) must refuse dangling symlink'
        );
        assert.strictEqual(fs.lstatSync(fileAnchorPath).isSymbolicLink(), true, 'Dangling symlink at file anchor must remain untouched');
        fs.unlinkSync(fileAnchorPath);

        // 23d(ii) Directory at anchor path -> refuses to overwrite!
        fs.mkdirSync(fileAnchorPath);
        assert.throws(
          () => branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'disconnected', legacyFallbackAllowed: false, reason: 'r7_file_dir' }, false),
          (err) => err && err.code === 'MIGRATION_ANCHOR_CORRUPTED'
        );
        fs.rmdirSync(fileAnchorPath);

        // 23d(iii) Inaccessible anchor path (EACCES) -> fails closed without overwriting!
        try {
          fs.lstatSync = function patchedFileAnchorEacces(p, ...rest) {
            if (path.resolve(String(p)).toLowerCase() === path.resolve(fileAnchorPath).toLowerCase()) {
              const e = new Error('EACCES: simulated inaccessible file anchor');
              e.code = 'EACCES';
              throw e;
            }
            return origLstatSync.call(fs, p, ...rest);
          };
          assert.throws(
            () => branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'r7_file_eacces' }, true),
            (err) => err && err.code === 'EACCES'
          );
        } finally {
          fs.lstatSync = origLstatSync;
        }

        // 23d(iv) Malformed existing file anchor (string-valued version/sequence) -> refuses to overwrite & preserves content!
        const malformedFileBody = JSON.stringify({ version: '1', state: 'universal_initialized', legacyFallbackAllowed: false, sequence: '1' });
        fs.writeFileSync(fileAnchorPath, malformedFileBody, 'utf8');
        assert.throws(
          () => branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'disconnected', legacyFallbackAllowed: false, reason: 'r7_file_corrupt' }, false),
          (err) => err && err.code === 'MIGRATION_ANCHOR_CORRUPTED'
        );
        assert.strictEqual(fs.readFileSync(fileAnchorPath, 'utf8'), malformedFileBody, 'Malformed file anchor must not be overwritten');
        fs.unlinkSync(fileAnchorPath);

        // 23d(v) Positively confirmed absent -> clean creation, monotonic increment, createIfAbsentOnly, downgrade refusal
        const w1 = branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'universal_initialized', legacyFallbackAllowed: false, reason: 'r7_file_init' }, true);
        assert.strictEqual(w1.written, true);
        assert.strictEqual(w1.sequence, 1);
        const wBoot = branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'r7_file_boot_again' }, true);
        assert.strictEqual(wBoot.written, false);
        assert.strictEqual(wBoot.existing, true);
        assert.strictEqual(wBoot.anchor.state, 'universal_initialized');
        assert.throws(
          () => branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'r7_file_downgrade' }, false),
          (err) => err && err.code === 'MIGRATION_ANCHOR_DOWNGRADE_FORBIDDEN'
        );
        const w2 = branchVault.writeFileMigrationAnchor(fileAnchorPath, { state: 'disconnected', legacyFallbackAllowed: false, reason: 'r7_file_disc' }, false);
        assert.strictEqual(w2.written, true);
        assert.strictEqual(w2.sequence, 2);
        assert.strictEqual(w2.anchor.state, 'disconnected');
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // TEST 24 (Phase 1A-R7): Exact case-sensitive JSON property-name parity
    //                        between JavaScript and PowerShell Registry anchor
    //                        validators (ordinal comparison, no overwrite on
    //                        failed validation, valid lowercase anchors intact)
    // ------------------------------------------------------------------------
    await runTest('24. R7 case-sensitive JSON property-name parity: uppercase, mixed-case, duplicate, case-variant, and missing required properties rejected by both JS and PowerShell without modifying Registry; valid anchors continue to work', async () => {
      const savedEnv = { ...process.env };
      const r7CaseRoot = fs.mkdtempSync(path.join(tmpRoot, 'r7-case-parity-'));
      const r7CasePd = path.join(r7CaseRoot, 'pd');
      fs.mkdirSync(path.join(r7CasePd, 'HitzQMS'), { recursive: true });

      const setRawAnchorPayload = (subKey, payloadStr) => {
        execFileSync(
          PS_EXE,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$ErrorActionPreference='Stop'; $raw=[Console]::In.ReadToEnd()|ConvertFrom-Json; $b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); $k=$b.OpenSubKey($raw.subKey,$true); $k.SetValue('AnchorPayload',[string]$raw.payload,[Microsoft.Win32.RegistryValueKind]::String); $k.Flush(); $k.Close(); $b.Close()"
          ],
          {
            input: JSON.stringify({ subKey, payload: payloadStr }),
            encoding: 'utf8',
            windowsHide: true
          }
        );
      };

      const readFullRegistryAnchorSnapshot = (subKey) => execFileSync(
        PS_EXE,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; $raw=[Console]::In.ReadToEnd()|ConvertFrom-Json; $b=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64); $k=$b.OpenSubKey($raw.subKey,$false); $names=@($k.GetValueNames()|Sort-Object); $entries=[ordered]@{}; foreach($n in $names){ $val=$k.GetValue($n,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $kind=[string]$k.GetValueKind($n); $entries[$n]=@{ kind=$kind; value=[string]$val } }; $k.Close(); $b.Close(); @{ names=$names; entries=$entries }|ConvertTo-Json -Depth 5 -Compress"
        ],
        {
          input: JSON.stringify({ subKey }),
          encoding: 'utf8',
          windowsHide: true
        }
      ).trim();

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.QMS_BRANCH_KEY = 'qms-universal';
        process.env.QMS_DISABLE_CLOUD_SYNC = '0';
        process.env.PROGRAMDATA = r7CasePd;
        process.env.ALLUSERSPROFILE = r7CasePd;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        const anchorDesc = branchVault.getMigrationAnchorDescriptor();

        const resetValidBaseline = () => {
          branchVault.deleteTestMigrationAnchorForTest();
          const created = branchVault.writeMigrationAnchor(
            { state: 'universal_initialized', legacyFallbackAllowed: false, reason: 'r7_case_baseline' },
            { forceProduction: true }
          );
          assert.strictEqual(created.written, true);
          assert.strictEqual(created.sequence, 1);
          const ok = branchVault.inspectMigrationAnchor();
          assert.strictEqual(ok.status, 'disallowed');
          assert.strictEqual(ok.state, 'universal_initialized');
          assert.strictEqual(ok.version, 1);
          assert.strictEqual(ok.sequence, 1);
        };

        const invalidPropertyCases = [
          // Uppercase required properties
          {
            name: 'uppercase VERSION',
            payload: '{"VERSION":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'uppercase STATE',
            payload: '{"version":1,"STATE":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'uppercase LEGACYFALLBACKALLOWED',
            payload: '{"version":1,"state":"universal_initialized","LEGACYFALLBACKALLOWED":false,"sequence":1}'
          },
          {
            name: 'uppercase SEQUENCE',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"SEQUENCE":1}'
          },
          {
            name: 'all uppercase required properties',
            payload: '{"VERSION":1,"STATE":"universal_initialized","LEGACYFALLBACKALLOWED":false,"SEQUENCE":1}'
          },
          // Mixed-case / wrong-case required properties
          {
            name: 'mixed-case Version',
            payload: '{"Version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'mixed-case State',
            payload: '{"version":1,"State":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'mixed-case LegacyFallbackAllowed',
            payload: '{"version":1,"state":"universal_initialized","LegacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'all-lowercase legacyfallbackallowed (wrong camelCase)',
            payload: '{"version":1,"state":"universal_initialized","legacyfallbackallowed":false,"sequence":1}'
          },
          {
            name: 'mixed-case Sequence',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"Sequence":1}'
          },
          // Duplicate required properties
          {
            name: 'exact duplicate version',
            payload: '{"version":1,"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'exact duplicate state with differing values',
            payload: '{"version":1,"state":"disconnected","state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'unicode-escaped duplicate version',
            payload: '{"ver\\u0073ion":1,"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          // Case-variant duplicate required properties alongside exact canonical property
          {
            name: 'case-variant duplicate version + VERSION',
            payload: '{"version":1,"VERSION":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'case-variant duplicate state + State',
            payload: '{"version":1,"state":"universal_initialized","State":"disconnected","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'case-variant duplicate legacyFallbackAllowed + LegacyFallbackAllowed',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"LegacyFallbackAllowed":true,"sequence":1}'
          },
          {
            name: 'case-variant duplicate sequence + Sequence',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"Sequence":2}'
          },
          // Missing required properties
          {
            name: 'missing version',
            payload: '{"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'missing sequence',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false}'
          },
          {
            name: 'missing state',
            payload: '{"version":1,"legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'missing legacyFallbackAllowed',
            payload: '{"version":1,"state":"universal_initialized","sequence":1}'
          },
          // Escaped & Unicode property name variants (JS vs PowerShell parity)
          {
            name: 'escaped mixed-case \\u0056ersion (Version)',
            payload: '{"\\u0056ersion":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}'
          },
          {
            name: 'escaped wrong-case legacy\\u0066allbackAllowed',
            payload: '{"version":1,"state":"universal_initialized","legacy\\u0066allbackAllowed":false,"sequence":1}'
          },
          {
            name: 'Unicode Kelvin sign \\u212A lookalike extra key',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"legacyfallbac\\u212Aallowed":true}'
          },
          {
            name: 'Unicode Kelvin sign \\u212A + ASCII k extra keys',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"k":1,"\\u212A":2}'
          },
          {
            name: 'Unicode accented case pair \\u00E4 + \\u00C4',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"\\u00E4":1,"\\u00C4":2}'
          },
          {
            name: 'Unicode long-s \\u017F and Turkish dotted I \\u0130',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"\\u017F":1,"\\u0130":2}'
          },
          {
            name: 'Unicode surrogate-pair emoji key \\uD83D\\uDE00',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"\\uD83D\\uDE00":1}'
          },
          {
            name: 'escaped duplicate optional key r\\u0065ason + reason',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"r\\u0065ason":"a","reason":"b"}'
          },
          // Closed schema: unknown/extension top-level properties, wrong-cased optional metadata, and non-string optional metadata
          {
            name: 'unexpected extra top-level extension property',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"extra":true}'
          },
          {
            name: 'wrong-cased optional property Reason',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"Reason":"ok"}'
          },
          {
            name: 'wrong-cased optional property UPDATEDAT',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"UPDATEDAT":"2026-01-01T00:00:00.000Z"}'
          },
          {
            name: 'non-string optional property reason (number)',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"reason":123}'
          },
          {
            name: 'non-string optional property updatedAt (null)',
            payload: '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1,"updatedAt":null}'
          }
        ];

        for (const tc of invalidPropertyCases) {
          resetValidBaseline();
          setRawAnchorPayload(anchorDesc.subKey, tc.payload);
          const beforeSnap = readFullRegistryAnchorSnapshot(anchorDesc.subKey);

          // 1. JavaScript validator directly (validateParsedAnchorRecord) must reject
          const directJs = branchVault.validateParsedAnchorRecord({
            payloadRaw: tc.payload,
            payloadKind: 'String',
            stateScalar: 'universal_initialized',
            stateKind: 'String',
            allowScalar: '0',
            allowKind: 'String',
            versionScalar: '1',
            versionKind: 'DWord',
            sequenceScalar: '1',
            sequenceKind: 'DWord',
            requireAllMirrors: true
          });
          assert.strictEqual(directJs.status, 'indeterminate', `Direct JS validator must reject ${tc.name}, got ${JSON.stringify(directJs)}`);
          assert.strictEqual(directJs.errorCode, 'MIGRATION_ANCHOR_CORRUPTED', `Direct JS validator errorCode mismatch for ${tc.name}: ${directJs.errorCode}`);

          // 2. JavaScript Registry inspection (inspectMigrationAnchor) must reject
          const inspected = branchVault.inspectMigrationAnchor();
          assert.strictEqual(inspected.status, 'indeterminate', `inspectMigrationAnchor must reject ${tc.name}, got ${JSON.stringify(inspected)}`);
          assert.strictEqual(inspected.errorCode, 'MIGRATION_ANCHOR_CORRUPTED', `inspectMigrationAnchor errorCode mismatch for ${tc.name}: ${inspected.errorCode}`);

          // 3. PowerShell validator via writeMigrationAnchor must reject BEFORE touching Registry
          assert.throws(
            () => branchVault.writeMigrationAnchor(
              { state: 'disconnected', legacyFallbackAllowed: false, reason: 'r7_case_must_not_overwrite' },
              { forceProduction: true }
            ),
            (err) => err && err.code === 'MIGRATION_ANCHOR_CORRUPTED',
            `PowerShell writeMigrationAnchor must reject ${tc.name} with MIGRATION_ANCHOR_CORRUPTED`
          );

          // 4. PowerShell validator via bootstrapMigrationAnchorIfAbsent must reject BEFORE touching Registry
          assert.throws(
            () => branchVault.bootstrapMigrationAnchorIfAbsent(
              { state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'r7_case_must_not_boot' },
              { forceProduction: true }
            ),
            (err) => err && err.code === 'MIGRATION_ANCHOR_CORRUPTED',
            `PowerShell bootstrapMigrationAnchorIfAbsent must reject ${tc.name} with MIGRATION_ANCHOR_CORRUPTED`
          );

          // 5. Full Registry anchor snapshot (all 5 values, kinds, and value names) must remain 100% UNCHANGED
          const afterSnap = readFullRegistryAnchorSnapshot(anchorDesc.subKey);
          assert.strictEqual(afterSnap, beforeSnap, `Failed validation for ${tc.name} MUST leave existing Registry anchor completely unchanged`);
        }

        // 6. Positive verification: valid minimal 4-key, escaped canonical keys, and writer-emitted 6-key anchors continue to work end-to-end
        resetValidBaseline();
        const minimal4KeyPayload = '{"version":1,"state":"universal_initialized","legacyFallbackAllowed":false,"sequence":1}';
        setRawAnchorPayload(anchorDesc.subKey, minimal4KeyPayload);
        assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'disallowed');
        assert.strictEqual(branchVault.inspectMigrationAnchor().state, 'universal_initialized');
        const bootMinimal = branchVault.bootstrapMigrationAnchorIfAbsent(
          { state: 'disconnected', legacyFallbackAllowed: false, reason: 'no_overwrite_minimal' },
          { forceProduction: true }
        );
        assert.strictEqual(bootMinimal.written, false);
        assert.strictEqual(bootMinimal.existing, true);
        assert.strictEqual(bootMinimal.sequence, 1);

        const escapedCanonicalPayload = '{"\\u0076ersion":1,"state":"universal_initialized","legac\\u0079FallbackAllowed":false,"sequence":1,"r\\u0065ason":"escaped_ok","updated\\u0041t":"2026-01-01T00:00:00.000Z"}';
        setRawAnchorPayload(anchorDesc.subKey, escapedCanonicalPayload);
        const inspectEscaped = branchVault.inspectMigrationAnchor();
        assert.strictEqual(inspectEscaped.status, 'disallowed', 'JS must accept RFC 8259 escaped exact canonical keys');
        assert.strictEqual(inspectEscaped.state, 'universal_initialized');
        assert.strictEqual(inspectEscaped.updatedAt, '2026-01-01T00:00:00.000Z');
        const bootEscaped = branchVault.bootstrapMigrationAnchorIfAbsent(
          { state: 'disconnected', legacyFallbackAllowed: false, reason: 'no_overwrite_escaped' },
          { forceProduction: true }
        );
        assert.strictEqual(bootEscaped.written, false);
        assert.strictEqual(bootEscaped.existing, true);
        assert.strictEqual(bootEscaped.sequence, 1);
        const transFromEscaped = branchVault.writeMigrationAnchor(
          { state: 'disconnected', legacyFallbackAllowed: false, reason: 'transition_from_escaped' },
          { forceProduction: true }
        );
        assert.strictEqual(transFromEscaped.written, true);
        assert.strictEqual(transFromEscaped.sequence, 2);
        assert.strictEqual(transFromEscaped.anchor.state, 'disconnected');

        branchVault.deleteTestMigrationAnchorForTest();
        const boot1 = branchVault.bootstrapMigrationAnchorIfAbsent(
          { state: 'legacy_fallback_eligible', legacyFallbackAllowed: true, reason: 'valid_init {"version":99}' },
          { forceProduction: true }
        );
        assert.strictEqual(boot1.written, true);
        assert.strictEqual(boot1.existing, false);
        assert.strictEqual(boot1.sequence, 1);
        assert.strictEqual(boot1.anchor.status, 'eligible');
        assert.strictEqual(boot1.anchor.state, 'legacy_fallback_eligible');
        assert.strictEqual(boot1.anchor.legacyFallbackAllowed, true);

        const inspect1 = branchVault.inspectMigrationAnchor();
        assert.strictEqual(inspect1.status, 'eligible');
        assert.strictEqual(inspect1.state, 'legacy_fallback_eligible');
        assert.strictEqual(inspect1.version, 1);
        assert.strictEqual(inspect1.sequence, 1);

        // createIfAbsentOnly on valid existing anchor preserves it unchanged
        const snapBeforeExistingBoot = readFullRegistryAnchorSnapshot(anchorDesc.subKey);
        const bootExisting = branchVault.bootstrapMigrationAnchorIfAbsent(
          { state: 'disconnected', legacyFallbackAllowed: false, reason: 'should_not_overwrite_valid' },
          { forceProduction: true }
        );
        assert.strictEqual(bootExisting.written, false);
        assert.strictEqual(bootExisting.existing, true);
        assert.strictEqual(bootExisting.sequence, 1);
        assert.strictEqual(bootExisting.anchor.state, 'legacy_fallback_eligible');
        assert.strictEqual(readFullRegistryAnchorSnapshot(anchorDesc.subKey), snapBeforeExistingBoot);

        // Normal valid transitions increment sequence monotonically
        const trans1 = branchVault.writeMigrationAnchor(
          { state: 'universal_initialized', legacyFallbackAllowed: false, reason: 'r7_valid_universal' },
          { forceProduction: true }
        );
        assert.strictEqual(trans1.written, true);
        assert.strictEqual(trans1.sequence, 2);
        assert.strictEqual(trans1.anchor.status, 'disallowed');
        assert.strictEqual(trans1.anchor.state, 'universal_initialized');

        const trans2 = branchVault.writeMigrationAnchor(
          { state: 'disconnected', legacyFallbackAllowed: false, reason: 'r7_valid_disconnect' },
          { forceProduction: true }
        );
        assert.strictEqual(trans2.written, true);
        assert.strictEqual(trans2.sequence, 3);
        assert.strictEqual(trans2.anchor.status, 'disallowed');
        assert.strictEqual(trans2.anchor.state, 'disconnected');

        const inspectFinal = branchVault.inspectMigrationAnchor();
        assert.strictEqual(inspectFinal.status, 'disallowed');
        assert.strictEqual(inspectFinal.state, 'disconnected');
        assert.strictEqual(inspectFinal.sequence, 3);
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });
  } finally {
    if (cluster) {
      try {
        process.env.NODE_ENV = 'test';
        process.env.QMS_DEV = '1';
        process.env.QMS_LAHORE_DEV = '1';
        process.env.QMS_RUNTIME_ROOT = cluster.runtimeDir;
        branchVault.deleteTestMigrationAnchorForTest();
      } catch (_) { }
      try { cluster.stop(); } catch (_) { }
    }
    await gateway.stop().catch(() => { });
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { }
  }

  console.log('\n========================================================================');
  console.log(`  Phase 1A Summary: ${passed} passed, ${failed} failed`);
  console.log('========================================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
