'use strict';

/**
 * Runtime Regression Suite — Lahore Branch Supabase Environment Scrubbing & Isolation
 *
 * Primary runtime verification:
 * 1. Live backend/server.js subprocess (Lahore dev + legacy .env): scrubs inherited & .env SUPABASE_* keys.
 * 2. Live backend/server.js subprocess (NODE_ENV=test): scrubs inherited SUPABASE_* keys.
 * 3. Live main.js Electron runtime harness (Lahore dev mode with mocked Electron & child_process.spawn):
 *    loads a temp QMS_RUNTIME_ROOT/.env containing SUPABASE_* keys via main.js's real dotenv.config(),
 *    proves Electron main-process process.env has zero /^SUPABASE_/i keys while preserving non-Supabase vars,
 *    and proves real startBackend() passes zero /^SUPABASE_/i keys in spawn childEnv.
 * 4. Live main.js Electron runtime harness (default unpackaged mode without dev/packaged flags):
 *    proves unconditional startup scrubbing and startBackend() childEnv scrubbing in default launch mode.
 * 5. Live Express HTTP runtime test for POST /api/sync/disconnect and POST /api/sync/always-on
 *    (persistCloudSyncFlag) using a temp QMS_RUNTIME_ROOT with supabase.env.example:
 *    proves no supabase.env is created or modified, no SUPABASE_* keys are written to .env or process.env,
 *    headOfficeSyncPublisher.stop() is invoked, QMS_DISABLE_CLOUD_SYNC=1 is persisted, and socket events fire.
 *
 * Supplementary static checks (not substitutes for runtime tests above):
 * 6. scripts/launch-lahore-dev.js and backend/package*.json guardrails.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function run(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

function runMainJsRuntimeHarness({ mode, runtimeDir, userDataDir, envOverrides, hideLahoreAutoDir }) {
  const harnessPath = path.join(runtimeDir, `main-harness-${mode}.js`);
  const reportPath = path.join(runtimeDir, `main-report-${mode}.json`);

  fs.writeFileSync(
    harnessPath,
    `
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');
const EventEmitter = require('events');

const repoRoot = ${JSON.stringify(REPO_ROOT)};
const userDataDir = ${JSON.stringify(userDataDir)};
const reportPath = ${JSON.stringify(reportPath)};
const hideLahoreAutoDir = ${JSON.stringify(Boolean(hideLahoreAutoDir))};
const lahoreRuntimeCheckPath = path.join(repoRoot, '.lahore-dev', 'runtime');

let currentUserData = userDataDir;
const spawnedCalls = [];

if (hideLahoreAutoDir) {
  const origExistsSync = fs.existsSync.bind(fs);
  fs.existsSync = (p) => {
    if (typeof p === 'string' && path.resolve(p).toLowerCase() === path.resolve(lahoreRuntimeCheckPath).toLowerCase()) {
      return false;
    }
    return origExistsSync(p);
  };
}

const electronMock = {
  app: {
    isPackaged: false,
    name: 'hitzqms-test',
    requestSingleInstanceLock: () => true,
    on: () => {},
    once: () => {},
    whenReady: () => new Promise(() => {}),
    getPath: (name) => {
      if (name === 'userData') return currentUserData;
      if (name === 'appData') return path.dirname(currentUserData);
      return currentUserData;
    },
    setPath: (name, val) => {
      if (name === 'userData') currentUserData = val;
    },
    quit: () => {},
    exit: (code) => { throw new Error('app.exit(' + code + ')'); },
  },
  BrowserWindow: class MockBrowserWindow {
    static getAllWindows() { return []; }
  },
  shell: { openExternal: () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
  dialog: { showMessageBox: async () => ({ response: 0 }), showErrorBox: () => {} },
  powerSaveBlocker: { start: () => 1, stop: () => {}, isStarted: () => false },
  powerMonitor: { on: () => {} },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }), getAllDisplays: () => [] },
};

const origChildProcess = require('child_process');
const childProcessMock = {
  ...origChildProcess,
  spawn: (cmd, args, opts) => {
    spawnedCalls.push({ cmd, args, env: opts && opts.env ? { ...opts.env } : {} });
    const fakeChild = new EventEmitter();
    fakeChild.pid = 99999;
    fakeChild.unref = () => {};
    fakeChild.kill = () => {};
    return fakeChild;
  },
};

const origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return electronMock;
  if (request === 'child_process') return childProcessMock;
  return origLoad.apply(this, arguments);
};

// Load the real main.js (executes startup scrub + Lahore runtime dotenv.config() + post-dotenv scrub)
const mainExports = require(path.join(repoRoot, 'main.js'));

const mainProcessSupabaseKeysAfterBoot = Object.keys(process.env).filter((k) => /^SUPABASE_/i.test(k));
const mainProcessPreserved = {
  PORT: process.env.PORT,
  LOCAL_PG_PORT: process.env.LOCAL_PG_PORT,
  QMS_DISABLE_CLOUD_SYNC: process.env.QMS_DISABLE_CLOUD_SYNC,
  CUSTOM_NON_SUPABASE_FLAG: process.env.CUSTOM_NON_SUPABASE_FLAG,
};

// Inject a late SUPABASE_* variable into process.env before startBackend() to prove childEnv scrubs unconditionally
process.env.SUPABASE_LATE_INJECTED = 'late_secret_must_never_reach_child';
process.env.supabase_mixed_late = 'mixed_case_late_secret';

mainExports.startBackend(59771);

const firstSpawn = spawnedCalls[0] || null;
const childSupabaseKeys = firstSpawn
  ? Object.keys(firstSpawn.env).filter((k) => /^SUPABASE_/i.test(k))
  : ['SPAWN_NOT_CALLED'];

fs.writeFileSync(
  reportPath,
  JSON.stringify({
    mainProcessSupabaseKeysAfterBoot,
    mainProcessPreserved,
    spawnCount: spawnedCalls.length,
    spawnArgs: firstSpawn ? firstSpawn.args : [],
    childSupabaseKeys,
    childPreserved: firstSpawn
      ? {
          PORT: firstSpawn.env.PORT,
          HOST: firstSpawn.env.HOST,
          ELECTRON_RUN_AS_NODE: firstSpawn.env.ELECTRON_RUN_AS_NODE,
          CUSTOM_NON_SUPABASE_FLAG: firstSpawn.env.CUSTOM_NON_SUPABASE_FLAG,
        }
      : null,
  }),
  'utf8'
);
process.exit(0);
`,
    'utf8'
  );

  // Use clean base env without unrelated ambient overrides, then apply explicit test env
  const childEnv = { ...process.env };
  for (const k of [
    'QMS_LAHORE_DEV',
    'QMS_PESHAWAR_DEV',
    'QMS_RUNTIME_ROOT',
    'QMS_LAHORE_USER_DATA',
    'QMS_PESHAWAR_USER_DATA',
    'DOTENV_CONFIG_PATH',
    'PORT',
    'LOCAL_PG_PORT',
    'QMS_DISABLE_CLOUD_SYNC',
  ]) {
    delete childEnv[k];
  }
  Object.assign(childEnv, envOverrides);

  const res = spawnSync(process.execPath, [harnessPath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15000,
    env: childEnv,
  });

  assert.strictEqual(
    res.status,
    0,
    `main.js runtime harness (${mode}) failed (status=${res.status}): stdout=${res.stdout} stderr=${res.stderr}`
  );
  assert.ok(fs.existsSync(reportPath), `Report file missing for ${mode}`);
  return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
}

async function main() {
  console.log('🧪 Supabase environment scrubbing & branch isolation runtime regression tests\n');

  // 1. Live subprocess runtime proof: backend/server.js (dev + legacy .env)
  await run('RUNTIME: backend/server.js scrubs inherited & legacy .env SUPABASE_* keys after dotenv.config()', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-supabase-scrub-'));
    const envFile = path.join(tmpDir, '.env');
    const preloadFile = path.join(tmpDir, 'probe-preload.js');
    const reportFile = path.join(tmpDir, 'env-report.json');

    try {
      fs.writeFileSync(
        envFile,
        [
          'PORT=59876',
          'LOCAL_PG_HOST=127.0.0.1',
          'LOCAL_PG_PORT=5435',
          'LOCAL_PG_DATABASE=hospital_qms_lahore_dev',
          'QMS_DISABLE_CLOUD_SYNC=1',
          'SUPABASE_URL=https://legacy-lahore.supabase.co',
          'SUPABASE_ANON_KEY=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy_anon_from_dotenv',
          'SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy_service_from_dotenv',
          'SUPABASE_KEY=legacy_key_from_dotenv',
          'SUPABASE_DB_URL=postgresql://postgres:secret@db.legacy.supabase.co:5432/postgres',
          'supabase_custom_token=mixed_case_from_dotenv',
        ].join('\n') + '\n',
        'utf8'
      );

      fs.writeFileSync(
        preloadFile,
        `
const fs = require('fs');
const Module = require('module');
const origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === './config/defaultUsers' && parent && parent.filename && parent.filename.endsWith('server.js')) {
    const remainingSupabaseKeys = Object.keys(process.env).filter((k) => /^SUPABASE_/i.test(k));
    const snapshot = {
      remainingSupabaseKeys,
      hasLocalPgPort: process.env.LOCAL_PG_PORT,
      hasLocalPgDb: process.env.LOCAL_PG_DATABASE,
      hasDisableCloudSync: process.env.QMS_DISABLE_CLOUD_SYNC,
    };
    fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(snapshot), 'utf8');
    process.exit(0);
  }
  return origLoad.apply(this, arguments);
};
`,
        'utf8'
      );

      const res = spawnSync(
        process.execPath,
        ['-r', preloadFile, path.join(REPO_ROOT, 'backend', 'server.js')],
        {
          cwd: path.join(REPO_ROOT, 'backend'),
          encoding: 'utf8',
          timeout: 30000,
          env: {
            ...process.env,
            NODE_ENV: 'development',
            QMS_LAHORE_DEV: '1',
            QMS_RUNTIME_ROOT: tmpDir,
            DOTENV_CONFIG_PATH: envFile,
            SUPABASE_URL: 'https://inherited-parent.supabase.co',
            SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.inherited_secret',
            SUPABASE_ANON_KEY: 'inherited_anon',
            SUPABASE_EXTRA_INHERITED: 'must_be_deleted',
          },
        }
      );

      assert.strictEqual(res.status, 0, `Subprocess failed: ${res.stderr}`);
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      assert.deepStrictEqual(report.remainingSupabaseKeys, []);
      assert.strictEqual(report.hasLocalPgPort, '5435');
      assert.strictEqual(report.hasLocalPgDb, 'hospital_qms_lahore_dev');
      assert.strictEqual(report.hasDisableCloudSync, '1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 2. Live subprocess runtime proof: backend/server.js (NODE_ENV=test)
  await run('RUNTIME: backend/server.js scrubs inherited SUPABASE_* even in NODE_ENV=test mode', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-supabase-testmode-'));
    const preloadFile = path.join(tmpDir, 'probe-preload.js');
    const reportFile = path.join(tmpDir, 'env-report.json');

    try {
      fs.writeFileSync(
        preloadFile,
        `
const fs = require('fs');
const Module = require('module');
const origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === './config/defaultUsers' && parent && parent.filename && parent.filename.endsWith('server.js')) {
    const remainingSupabaseKeys = Object.keys(process.env).filter((k) => /^SUPABASE_/i.test(k));
    fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ remainingSupabaseKeys }), 'utf8');
    process.exit(0);
  }
  return origLoad.apply(this, arguments);
};
`,
        'utf8'
      );

      const res = spawnSync(
        process.execPath,
        ['-r', preloadFile, path.join(REPO_ROOT, 'backend', 'server.js')],
        {
          cwd: path.join(REPO_ROOT, 'backend'),
          encoding: 'utf8',
          timeout: 30000,
          env: {
            ...process.env,
            NODE_ENV: 'test',
            SUPABASE_URL: 'https://leaked-in-test.supabase.co',
            SUPABASE_SERVICE_ROLE_KEY: 'leaked-service-role',
          },
        }
      );

      assert.strictEqual(res.status, 0, `Test-mode probe failed: ${res.stderr}`);
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      assert.deepStrictEqual(report.remainingSupabaseKeys, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 3. Live main.js Electron runtime harness (Lahore dev mode: dotenv + startup scrub + startBackend childEnv)
  await run('RUNTIME: main.js scrubs Electron main process.env after Lahore .env dotenv.config() and strips childEnv in startBackend()', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-main-lahore-'));
    const runtimeDir = path.join(tmpDir, 'runtime');
    const userDataDir = path.join(tmpDir, 'user-data');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    try {
      // Legacy runtime .env containing both valid local settings and old Supabase secrets
      fs.writeFileSync(
        path.join(runtimeDir, '.env'),
        [
          'PORT=59771',
          'LOCAL_PG_PORT=5435',
          'QMS_DISABLE_CLOUD_SYNC=1',
          'SUPABASE_URL=https://lahore-old-dotenv.supabase.co',
          'SUPABASE_ANON_KEY=old_anon_key_from_lahore_env',
          'SUPABASE_SERVICE_ROLE_KEY=old_service_role_from_lahore_env',
          'SUPABASE_KEY=old_legacy_key',
          'SUPABASE_DB_URL=postgresql://postgres:secret@db.old.supabase.co:5432/postgres',
          'supabase_custom_dotenv=mixed_case_dotenv_key',
        ].join('\n') + '\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(userDataDir, 'qms-config.json'),
        JSON.stringify({ installationMode: 'server', deviceRole: 'server', serverPort: 59771 }),
        'utf8'
      );

      const report = runMainJsRuntimeHarness({
        mode: 'lahore-dev',
        runtimeDir,
        userDataDir,
        hideLahoreAutoDir: false,
        envOverrides: {
          QMS_LAHORE_DEV: '1',
          QMS_RUNTIME_ROOT: runtimeDir,
          QMS_LAHORE_USER_DATA: userDataDir,
          CUSTOM_NON_SUPABASE_FLAG: 'preserved-ok',
          SUPABASE_INHERITED_PARENT: 'inherited_secret_at_electron_start',
          SUPABASE_SERVICE_ROLE_KEY: 'inherited_service_role_key',
        },
      });

      assert.deepStrictEqual(
        report.mainProcessSupabaseKeysAfterBoot,
        [],
        `Electron main process.env retained SUPABASE_* keys after dotenv.config(): ${JSON.stringify(report.mainProcessSupabaseKeysAfterBoot)}`
      );
      assert.strictEqual(report.mainProcessPreserved.PORT, '59771', 'Non-Supabase PORT from .env must be preserved');
      assert.strictEqual(report.mainProcessPreserved.LOCAL_PG_PORT, '5435', 'Non-Supabase LOCAL_PG_PORT must be preserved');
      assert.strictEqual(report.mainProcessPreserved.QMS_DISABLE_CLOUD_SYNC, '1', 'QMS_DISABLE_CLOUD_SYNC must be preserved');
      assert.strictEqual(report.mainProcessPreserved.CUSTOM_NON_SUPABASE_FLAG, 'preserved-ok', 'Non-Supabase env must be preserved');

      assert.strictEqual(report.spawnCount, 1, 'startBackend() must spawn backend once');
      assert.ok(
        report.spawnArgs[0] && report.spawnArgs[0].endsWith(path.join('backend', 'server.js')),
        `Expected backend/server.js spawn target, got ${JSON.stringify(report.spawnArgs)}`
      );
      assert.deepStrictEqual(
        report.childSupabaseKeys,
        [],
        `Spawned backend childEnv retained SUPABASE_* keys: ${JSON.stringify(report.childSupabaseKeys)}`
      );
      assert.strictEqual(report.childPreserved.PORT, '59771');
      assert.strictEqual(report.childPreserved.HOST, '0.0.0.0');
      assert.strictEqual(report.childPreserved.ELECTRON_RUN_AS_NODE, '1');
      assert.strictEqual(report.childPreserved.CUSTOM_NON_SUPABASE_FLAG, 'preserved-ok');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 4. Live main.js Electron runtime harness (Default unpackaged launch mode — no dev/packaged flags)
  await run('RUNTIME: main.js unconditionally scrubs Electron process.env and childEnv in default unpackaged launch mode', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-main-default-'));
    const runtimeDir = path.join(tmpDir, 'runtime');
    const userDataDir = path.join(tmpDir, 'user-data');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    try {
      fs.writeFileSync(
        path.join(userDataDir, 'qms-config.json'),
        JSON.stringify({ installationMode: 'server', deviceRole: 'server', serverPort: 59771 }),
        'utf8'
      );

      const report = runMainJsRuntimeHarness({
        mode: 'default-unpackaged',
        runtimeDir,
        userDataDir,
        hideLahoreAutoDir: true,
        envOverrides: {
          CUSTOM_NON_SUPABASE_FLAG: 'default-mode-ok',
          SUPABASE_URL: 'https://default-mode-inherited.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'default_mode_inherited_secret',
          supabase_lowercase_inherited: 'lowercase_secret',
        },
      });

      assert.deepStrictEqual(
        report.mainProcessSupabaseKeysAfterBoot,
        [],
        `Default unpackaged Electron main process.env retained SUPABASE_* keys: ${JSON.stringify(report.mainProcessSupabaseKeysAfterBoot)}`
      );
      assert.strictEqual(report.mainProcessPreserved.CUSTOM_NON_SUPABASE_FLAG, 'default-mode-ok');
      assert.strictEqual(report.spawnCount, 1, 'startBackend() must spawn backend in default unpackaged mode');
      assert.deepStrictEqual(
        report.childSupabaseKeys,
        [],
        `Default unpackaged childEnv retained SUPABASE_* keys: ${JSON.stringify(report.childSupabaseKeys)}`
      );
      assert.strictEqual(report.childPreserved.CUSTOM_NON_SUPABASE_FLAG, 'default-mode-ok');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 5. Live Express HTTP runtime test: POST /api/sync/disconnect & POST /api/sync/always-on (persistCloudSyncFlag)
  await run('RUNTIME: POST /api/sync/disconnect and persistCloudSyncFlag() never create/modify supabase.env or write SUPABASE_*', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-sync-runtime-'));
    const envFile = path.join(tmpDir, '.env');
    const supabaseExampleFile = path.join(tmpDir, 'supabase.env.example');
    const supabaseEnvFile = path.join(tmpDir, 'supabase.env');
    const helperPath = path.join(tmpDir, 'sync-http-probe.js');

    try {
      fs.writeFileSync(envFile, 'QMS_DISABLE_CLOUD_SYNC=0\nLOCAL_PG_PORT=5435\n', 'utf8');
      fs.writeFileSync(
        supabaseExampleFile,
        'QMS_DISABLE_CLOUD_SYNC=1\nSUPABASE_URL=https://example.supabase.co\n',
        'utf8'
      );

      // Run in isolated child process so middleware/publisher monkey-patches never leak across tests
      fs.writeFileSync(
        helperPath,
        `
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const repoRoot = ${JSON.stringify(REPO_ROOT)};
const express = require(path.join(repoRoot, 'backend', 'node_modules', 'express'));

const tmpDir = ${JSON.stringify(tmpDir)};
const envFile = ${JSON.stringify(envFile)};
const supabaseEnvFile = ${JSON.stringify(supabaseEnvFile)};

function postJson(port, reqPath, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

(async () => {
  const authMw = require(path.join(repoRoot, 'backend', 'middleware', 'auth'));
  authMw.authenticateToken = (req, res, next) => { req.user = { id: 'admin-test', role: 'admin' }; next(); };
  authMw.requireAdmin = (req, res, next) => next();

  const publisher = require(path.join(repoRoot, 'backend', 'services', 'headOfficeSyncPublisher'));
  let stopCalls = 0;
  let startCalls = 0;
  publisher.isConfigured = () => true;
  publisher.stop = () => { stopCalls += 1; };
  publisher.start = () => { startCalls += 1; };
  publisher.syncOnce = async () => ({ synced: 0 });
  publisher.checkConnectivity = async () => false;

  const dal = require(path.join(repoRoot, 'backend', 'config', 'dal'));
  const mockHoConfig = { enabled: true, autoSyncEnabled: true, pairingStatus: 'registered', syncIntervalSeconds: 5 };
  dal.getHeadOfficeConfig = async () => ({ ...mockHoConfig });
  dal.upsertHeadOfficeConfig = async (updates = {}) => Object.assign(mockHoConfig, updates);

  const syncRouter = require(path.join(repoRoot, 'backend', 'routes', 'sync'));
  const app = express();
  app.use(express.json());
  const emitted = [];
  app.set('io', { emit: (ev, payload) => emitted.push({ ev, payload }) });
  app.use('/api/sync', syncRouter);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // Phase A: POST /api/sync/disconnect when supabase.env.example exists (supabase.env absent)
  const discRes = await postJson(port, '/api/sync/disconnect', {});
  assert.strictEqual(discRes.status, 200, 'disconnect must return 200');
  assert.strictEqual(discRes.body.success, true);
  assert.strictEqual(stopCalls, 1, 'disconnect must call headOfficeSyncPublisher.stop()');
  assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '1', 'disconnect must set QMS_DISABLE_CLOUD_SYNC=1');
  assert.strictEqual(fs.existsSync(supabaseEnvFile), false, 'disconnect/persistCloudSyncFlag must NOT create supabase.env from supabase.env.example');
  const envAfterDisc = fs.readFileSync(envFile, 'utf8');
  assert.ok(envAfterDisc.includes('QMS_DISABLE_CLOUD_SYNC=1'), '.env must persist QMS_DISABLE_CLOUD_SYNC=1');
  assert.ok(!/SUPABASE_/i.test(envAfterDisc), '.env must not receive any SUPABASE_* writes');
  assert.deepStrictEqual(
    Object.keys(process.env).filter((k) => /^SUPABASE_/i.test(k)),
    [],
    'process.env must remain free of SUPABASE_* keys after disconnect'
  );
  assert.ok(emitted.some((e) => e.ev === 'network-status'), 'disconnect must emit network-status');
  assert.ok(emitted.some((e) => e.ev === 'database-status'), 'disconnect must emit database-status');

  // Phase B: Pre-existing supabase.env must NOT be modified by POST /api/sync/always-on or POST /api/sync/disconnect
  const sentinelContent = '# untouched sentinel\\nQMS_DISABLE_CLOUD_SYNC=1\\n';
  fs.writeFileSync(supabaseEnvFile, sentinelContent, 'utf8');

  const enableRes = await postJson(port, '/api/sync/always-on', { enabled: true });
  assert.strictEqual(enableRes.status, 200, 'always-on enable must return 200');
  assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '0');
  assert.strictEqual(startCalls, 1, 'always-on enable must start publisher');
  assert.strictEqual(fs.readFileSync(supabaseEnvFile, 'utf8'), sentinelContent, 'always-on must NOT modify existing supabase.env');

  const pauseRes = await postJson(port, '/api/sync/always-on', { enabled: false });
  assert.strictEqual(pauseRes.status, 200, 'always-on pause must return 200');
  assert.strictEqual(process.env.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(fs.readFileSync(supabaseEnvFile, 'utf8'), sentinelContent, 'always-on pause must NOT modify existing supabase.env');

  server.close();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`,
        'utf8'
      );

      const cleanEnv = { ...process.env };
      for (const k of Object.keys(cleanEnv)) {
        if (/^SUPABASE_/i.test(k)) delete cleanEnv[k];
      }
      cleanEnv.QMS_LAHORE_DEV = '1';
      cleanEnv.QMS_RUNTIME_ROOT = tmpDir;
      cleanEnv.DOTENV_CONFIG_PATH = envFile;
      cleanEnv.QMS_DISABLE_CLOUD_SYNC = '0';

      const res = spawnSync(process.execPath, [helperPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 15000,
        env: cleanEnv,
      });

      assert.strictEqual(
        res.status,
        0,
        `sync HTTP runtime probe failed (status=${res.status}): stdout=${res.stdout} stderr=${res.stderr}`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 6. Supplementary static guardrails (secondary defense, not substituting runtime tests above)
  await run('SUPPLEMENTARY STATIC: scripts/launch-lahore-dev.js and backend/package*.json contain zero Supabase coupling', () => {
    const launcherSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'launch-lahore-dev.js'), 'utf8');
    assert.ok(!/SUPABASE_ENV_PATH|supabase\.env/i.test(launcherSrc), 'launch-lahore-dev.js must not reference supabase.env');
    assert.ok(!/SUPABASE_URL=|SUPABASE_KEY=|SUPABASE_ANON_KEY=|SUPABASE_SERVICE_ROLE_KEY=/.test(launcherSrc), 'launch-lahore-dev.js must not write SUPABASE_* to .env');
    assert.ok(launcherSrc.includes('/^SUPABASE_/i.test(envKey)'), 'launch-lahore-dev.js must scrub inherited SUPABASE_* from childEnv');

    const pkgTxt = fs.readFileSync(path.join(REPO_ROOT, 'backend', 'package.json'), 'utf8');
    const lockTxt = fs.readFileSync(path.join(REPO_ROOT, 'backend', 'package-lock.json'), 'utf8');
    assert.ok(!/@supabase\//i.test(pkgTxt), 'backend/package.json must not reference @supabase/*');
    assert.ok(!/@supabase\//i.test(lockTxt), 'backend/package-lock.json must not reference @supabase/*');
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
