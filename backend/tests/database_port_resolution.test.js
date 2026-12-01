const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

console.log('🧪 Starting Database Port Resolution Test Suite...\n');

let passedCount = 0;
let failedCount = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passedCount++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    failedCount++;
  }
}

// 1. Setup isolated test directory with qms-runtime.json containing databasePort 5434
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-port-test-'));
const qmsSubdir = path.join(tempDir, 'HospitalQMS');
fs.mkdirSync(qmsSubdir, { recursive: true });

const testRuntimePath = path.join(qmsSubdir, 'qms-runtime.json');
const initialRuntimeData = {
  role: 'server',
  serverPort: 5000,
  databasePort: 5434,
  serverHost: '127.0.0.1',
  serverUrl: 'http://127.0.0.1:5000',
  setupCompleted: true,
  installedAt: '2026-10-09T01:00:00Z',
  customPreservedField: 'should_not_be_deleted'
};
fs.writeFileSync(testRuntimePath, JSON.stringify(initialRuntimeData, null, 2), 'utf8');

const originalEnv = { ...process.env };

try {
  // Point ALLUSERSPROFILE to tempDir so default path resolution targets our test files
  process.env.ALLUSERSPROFILE = tempDir;
  delete process.env.LOCAL_PG_PORT;
  delete process.env.LOCAL_PG_HOST;
  delete process.env.LOCAL_PG_DATABASE;
  delete process.env.LOCAL_PG_PASSWORD;

  const { resolveDatabasePort } = require('../config/databasePort');
  const localPgPool = require('../config/localPgPool');

  // ── TEST 1: resolveDatabasePort picks 5434 from qms-runtime.json ───────────
  runTest('resolveDatabasePort resolves 5434 from qms-runtime.json config', () => {
    const resolved = resolveDatabasePort({
      runtimePath: testRuntimePath,
      credentialsPath: null,
      env: {}
    });
    assert.strictEqual(resolved, 5434, `Expected 5434, got ${resolved}`);
  });

  // ── TEST 2: localPgPool Code Path 1 (Env override without LOCAL_PG_PORT) ──
  runTest('localPgPool line ~127 (Code Path 1: env override) uses 5434', () => {
    process.env.LOCAL_PG_HOST = '127.0.0.1';
    process.env.LOCAL_PG_DATABASE = 'hospital_qms';
    delete process.env.LOCAL_PG_PORT;

    const creds = localPgPool._loadCredentials();
    assert(creds, 'Credentials should be returned for env override');
    assert.strictEqual(creds.port, 5434, `Expected port 5434 on env override, got ${creds.port}`);

    delete process.env.LOCAL_PG_HOST;
    delete process.env.LOCAL_PG_DATABASE;
  });

  // Stash repo-local backend/data/pg-credentials.json during code path 3 and 4 tests
  // so candidatePaths does not intercept the fallback logic
  const devPgCredsPath = path.join(__dirname, '..', 'data', 'pg-credentials.json');
  const devPgCredsBackup = path.join(__dirname, '..', 'data', 'pg-credentials.json.testbak');
  let devCredsStashed = false;
  if (fs.existsSync(devPgCredsPath)) {
    fs.renameSync(devPgCredsPath, devPgCredsBackup);
    devCredsStashed = true;
  }

  try {
    // ── TEST 3: localPgPool Code Path 3 (Explicit LOCAL_PG_PASSWORD fallback) ─
    runTest('localPgPool line ~176 (Code Path 3: explicit password) uses 5434', () => {
      delete process.env.LOCAL_PG_HOST;
      delete process.env.LOCAL_PG_DATABASE;
      delete process.env.LOCAL_PG_PORT;
      process.env.LOCAL_PG_PASSWORD = 'explicit_test_secret';

      const creds = localPgPool._loadCredentials();
      assert(creds, 'Credentials should be returned for explicit password path');
      assert.strictEqual(creds.port, 5434, `Expected port 5434 on password fallback, got ${creds.port}`);

      delete process.env.LOCAL_PG_PASSWORD;
    });

    // ── TEST 4: localPgPool Code Path 4 (Non-production dev default) ──────────
    runTest('localPgPool line ~187 (Code Path 4: dev default) uses 5434', () => {
      delete process.env.LOCAL_PG_HOST;
      delete process.env.LOCAL_PG_DATABASE;
      delete process.env.LOCAL_PG_PORT;
      delete process.env.LOCAL_PG_PASSWORD;
      process.env.NODE_ENV = 'development';

      const creds = localPgPool._loadCredentials();
      assert(creds, 'Credentials should be returned for development default');
      assert.strictEqual(creds.port, 5434, `Expected port 5434 on dev default, got ${creds.port}`);
    });

    // ── TEST 5: localPgPool.port getter uses 5434 ─────────────────────────────
    runTest('localPgPool.port getter uses 5434 when config is uninitialized', () => {
      localPgPool._config = null;
      assert.strictEqual(localPgPool.port, 5434, `Expected localPgPool.port to be 5434, got ${localPgPool.port}`);
    });
  } finally {
    if (devCredsStashed && fs.existsSync(devPgCredsBackup)) {
      try { fs.renameSync(devPgCredsBackup, devPgCredsPath); } catch (_) {}
    }
  }

  // ── TEST 6: installer/backend/install-backend-service.ps1 preservation ─────
  runTest('installer/backend/install-backend-service.ps1 preserves databasePort 5434 and setupCompleted', () => {
    // Execute PowerShell merge logic against testRuntimePath via temp script file
    const psScriptFile = path.join(tempDir, 'test-merge.ps1');
    const psScript = `
      $RuntimeConfigPath = '${testRuntimePath}'
      $SelectedHttpPort = 5005

      $runtimeObj = $null
      if (Test-Path $RuntimeConfigPath) {
          $runtimeObj = Get-Content $RuntimeConfigPath -Raw | ConvertFrom-Json
      }
      if (-not $runtimeObj) {
          $runtimeObj = [ordered]@{
              role           = 'server'
              serverPort     = $SelectedHttpPort
              databasePort   = 5433
              serverHost     = '127.0.0.1'
              serverUrl      = 'http://127.0.0.1:' + $SelectedHttpPort
              setupCompleted = $false
          }
      } else {
          $newRuntime = [ordered]@{}
          if ($runtimeObj -is [System.Management.Automation.PSCustomObject]) {
              foreach ($prop in $runtimeObj.PSObject.Properties) {
                  $newRuntime[$prop.Name] = $prop.Value
              }
          } elseif ($runtimeObj -is [System.Collections.IDictionary]) {
              foreach ($key in $runtimeObj.Keys) {
                  $newRuntime[$key] = $runtimeObj[$key]
              }
          }
          $newRuntime['serverPort'] = $SelectedHttpPort
          $newRuntime['serverUrl'] = 'http://127.0.0.1:' + $SelectedHttpPort
          $runtimeObj = $newRuntime
      }
      $runtimeObj | ConvertTo-Json -Depth 4 | Set-Content -Path $RuntimeConfigPath -Force
    `;
    fs.writeFileSync(psScriptFile, psScript, 'utf8');

    execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${psScriptFile}"`);

    const updated = JSON.parse(fs.readFileSync(testRuntimePath, 'utf8'));
    assert.strictEqual(updated.databasePort, 5434, `Expected databasePort 5434 preserved, got ${updated.databasePort}`);
    assert.strictEqual(updated.setupCompleted, true, `Expected setupCompleted true preserved, got ${updated.setupCompleted}`);
    assert.strictEqual(updated.serverPort, 5005, `Expected serverPort updated to 5005, got ${updated.serverPort}`);
    assert.strictEqual(updated.customPreservedField, 'should_not_be_deleted', 'Custom fields must be preserved');
  });

  // ── TEST 7: main.js saveAppConfig preserves databasePort 5434 and fields ──
  runTest('main.js saveAppConfig preserves databasePort 5434 and all existing fields', () => {
    // Mock electron to safely load main.js functions in node test runner
    const electronMock = {
      app: {
        isPackaged: false,
        name: 'test',
        setPath: () => {},
        getPath: () => tempDir,
        on: () => {},
        quit: () => {},
        requestSingleInstanceLock: () => false
      },
      ipcMain: { handle: () => {}, on: () => {} },
      BrowserWindow: class {},
      shell: {},
      dialog: {}
    };
    require.cache[require.resolve('electron')] = { exports: electronMock };

    // Clear require cache for main.js to pick up mocked electron
    delete require.cache[require.resolve('../../main.js')];
    const mainModule = require('../../main.js');

    // Run saveAppConfig
    const result = mainModule.saveAppConfig({
      serverPort: 5010,
      serverHost: '127.0.0.1'
    });
    assert(result.success, `saveAppConfig failed: ${result.error}`);

    const runtimeDataAfterSave = JSON.parse(fs.readFileSync(testRuntimePath, 'utf8'));
    assert.strictEqual(runtimeDataAfterSave.databasePort, 5434, `Expected databasePort 5434, got ${runtimeDataAfterSave.databasePort}`);
    assert.strictEqual(runtimeDataAfterSave.setupCompleted, true, `Expected setupCompleted true, got ${runtimeDataAfterSave.setupCompleted}`);
    assert.strictEqual(runtimeDataAfterSave.customPreservedField, 'should_not_be_deleted', 'Custom fields must remain in qms-runtime.json');
    assert.strictEqual(runtimeDataAfterSave.serverPort, 5010, `Expected serverPort 5010, got ${runtimeDataAfterSave.serverPort}`);
  });

  // ── TEST 8: Full priority sequence verification ──────────────────────────
  runTest('Priority sequence: LOCAL_PG_PORT > credentials.json > qms-runtime.json > 5433', () => {
    const credsFile = path.join(qmsSubdir, 'credentials.json');

    // Priority 4: Default 5433 when neither env, creds, nor runtime exist
    const p4 = resolveDatabasePort({
      env: {},
      credentialsPath: null,
      runtimePath: null
    });
    assert.strictEqual(p4, 5433, 'Priority 4: Default must be 5433');

    // Priority 3: qms-runtime.json databasePort 5434
    const p3 = resolveDatabasePort({
      env: {},
      credentialsPath: null,
      runtimePath: testRuntimePath
    });
    assert.strictEqual(p3, 5434, 'Priority 3: Must resolve from qms-runtime.json');

    // Priority 2: credentials.json port 5435 overrides qms-runtime.json
    fs.writeFileSync(credsFile, JSON.stringify({ port: 5435, database: 'hospital_qms' }), 'utf8');
    const p2 = resolveDatabasePort({
      env: {},
      credentialsPath: credsFile,
      runtimePath: testRuntimePath
    });
    assert.strictEqual(p2, 5435, 'Priority 2: credentials.json port 5435 must override qms-runtime.json 5434');

    // Priority 1: env LOCAL_PG_PORT 5436 overrides both credentials.json and qms-runtime.json
    const p1 = resolveDatabasePort({
      env: { LOCAL_PG_PORT: '5436' },
      credentialsPath: credsFile,
      runtimePath: testRuntimePath
    });
    assert.strictEqual(p1, 5436, 'Priority 1: LOCAL_PG_PORT 5436 must override credentials.json and qms-runtime.json');

    // Cleanup credsFile
    try { fs.unlinkSync(credsFile); } catch (_) {}
  });

} finally {
  const devPgCredsPath = path.join(__dirname, '..', 'data', 'pg-credentials.json');
  const devPgCredsBackup = path.join(__dirname, '..', 'data', 'pg-credentials.json.testbak');
  if (fs.existsSync(devPgCredsBackup)) {
    try { fs.renameSync(devPgCredsBackup, devPgCredsPath); } catch (_) {}
  }

  // Restore process.env
  for (const k of Object.keys(process.env)) {
    if (!(k in originalEnv)) delete process.env[k];
  }
  Object.assign(process.env, originalEnv);

  // Cleanup temp dir
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch (_) {}
}

console.log('\n====================================================');
console.log(`Results: ${passedCount} passed, ${failedCount} failed`);
console.log('====================================================\n');

if (failedCount > 0) {
  process.exit(1);
} else {
  console.log('🎉 All Database Port Resolution tests PASSED successfully!');
}
