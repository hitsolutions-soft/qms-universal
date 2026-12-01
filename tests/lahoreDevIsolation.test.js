'use strict';

/**
 * Focused isolation tests for IBCC Lahore (Branch 3) development mode.
 * Does NOT connect to Branch 1 hospital_qms / 5433 or Peshawar 5434 / 5100.
 */

const assert = require('assert');
const path = require('path');

const root = path.resolve(__dirname, '..');
const {
  isQmsDev,
  isLahoreDev,
  isPeshawarDev,
  getQmsDataDir,
  assertSafeLahoreDbConfig,
  assertSafeLahoreHttpPort,
  resolveLahoreInstallationHttpPort,
  isForbiddenBranch1Path,
  isForbiddenPeshawarRuntimePath,
  assertNotForeignBranchPath,
  getQmsDevDefaults,
  QMS_DEV_DIR_NAME,
  QMS_DEV_LEGACY_DIR_NAME,
  QMS_DEV_DEFAULT_HTTP_PORT,
  QMS_DEV_DEFAULT_DB_PORT,
  LAHORE_DEFAULT_HTTP_PORT,
  LAHORE_DEFAULT_DB_PORT,
  LAHORE_DB_NAME,
  LAHORE_DIR_NAME,
  BRANCH1_HTTP_PORT,
  BRANCH1_DB_PORT,
  BRANCH1_DB_NAME,
  PESHAWAR_DEFAULT_HTTP_PORT,
  PESHAWAR_DEFAULT_DB_PORT,
  PESHAWAR_DB_NAME,
} = require(path.join(root, 'backend', 'config', 'qmsRuntimePaths'));
const { resolveDatabasePort } = require(path.join(root, 'backend', 'config', 'databasePort'));
const { resolveBranchKey } = require(path.join(root, 'backend', 'utils', 'qmsLanDiscovery'));

let passed = 0;
let failed = 0;

function run(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.message}`);
    failed += 1;
  }
}

console.log('🧪 QMS-Dev / IBCC Lahore isolation tests\n');

const originalEnv = { ...process.env };

function resetEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  delete process.env.QMS_DEV;
  delete process.env.QMS_LAHORE_DEV;
  delete process.env.QMS_PESHAWAR_DEV;
  delete process.env.QMS_LAHORE_PRODUCT;
  delete process.env.QMS_BRANCH_KEY;
  delete process.env.QMS_RUNTIME_ROOT;
  delete process.env.LOCAL_PG_PORT;
  delete process.env.LOCAL_PG_DATABASE;
  delete process.env.LOCAL_PG_HOST;
  delete process.env.PORT;
}

try {
  resetEnv();

  run('isLahoreDev false by default', () => {
    assert.strictEqual(isLahoreDev({}), false);
  });

  run('getQmsDataDir fails closed without QMS_RUNTIME_ROOT in lahore mode', () => {
    let threw = false;
    try {
      getQmsDataDir({ QMS_LAHORE_DEV: '1' });
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_LAHORE_MISSING_RUNTIME_ROOT');
    }
    assert.ok(threw);
  });

  run('getQmsDataDir rejects Branch 1 ProgramData as runtime root', () => {
    let threw = false;
    try {
      getQmsDataDir({
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: 'C:\\ProgramData\\HospitalQMS',
        ALLUSERSPROFILE: 'C:\\ProgramData',
      });
    } catch (e) {
      threw = true;
      assert.ok(e.code === 'QMS_LAHORE_ISOLATION_VIOLATION' || /Branch 1/i.test(e.message));
    }
    assert.ok(threw);
  });

  run('getQmsDataDir rejects quarantined Peshawar runtime path', () => {
    let threw = false;
    try {
      getQmsDataDir({
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: path.join(root, '.peshawar-dev.COPIED_FROM_BRANCH2_DO_NOT_USE', 'runtime'),
      });
    } catch (e) {
      threw = true;
      assert.ok(/Peshawar|isolation/i.test(e.message));
    }
    assert.ok(threw);
  });

  run('assertSafeLahoreDbConfig rejects Branch 1 port 5433', () => {
    let threw = false;
    try {
      assertSafeLahoreDbConfig(
        { port: BRANCH1_DB_PORT, database: LAHORE_DB_NAME, host: '127.0.0.1' },
        { QMS_LAHORE_DEV: '1' }
      );
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_LAHORE_FORBIDDEN_DB_PORT');
    }
    assert.ok(threw);
  });

  run('assertSafeLahoreDbConfig rejects Peshawar port 5434', () => {
    let threw = false;
    try {
      assertSafeLahoreDbConfig(
        { port: PESHAWAR_DEFAULT_DB_PORT, database: LAHORE_DB_NAME, host: '127.0.0.1' },
        { QMS_LAHORE_DEV: '1' }
      );
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_LAHORE_FORBIDDEN_DB_PORT');
    }
    assert.ok(threw);
  });

  run('assertSafeLahoreDbConfig rejects Peshawar database name', () => {
    let threw = false;
    try {
      assertSafeLahoreDbConfig(
        { port: LAHORE_DEFAULT_DB_PORT, database: PESHAWAR_DB_NAME, host: '127.0.0.1' },
        { QMS_LAHORE_DEV: '1' }
      );
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_LAHORE_FORBIDDEN_DB_NAME');
    }
    assert.ok(threw);
  });

  run('assertSafeLahoreHttpPort rejects Branch 1 port 5000', () => {
    let threw = false;
    try {
      assertSafeLahoreHttpPort(BRANCH1_HTTP_PORT, { QMS_LAHORE_DEV: '1' });
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_LAHORE_FORBIDDEN_HTTP_PORT');
    }
    assert.ok(threw);
  });

  run('assertSafeLahoreHttpPort rejects Peshawar port 5100', () => {
    let threw = false;
    try {
      assertSafeLahoreHttpPort(PESHAWAR_DEFAULT_HTTP_PORT, { QMS_LAHORE_DEV: '1' });
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_LAHORE_FORBIDDEN_HTTP_PORT');
    }
    assert.ok(threw);
  });

  run('assertSafeLahoreHttpPort accepts isolated 5200', () => {
    assert.strictEqual(
      assertSafeLahoreHttpPort(LAHORE_DEFAULT_HTTP_PORT, { QMS_LAHORE_DEV: '1' }),
      LAHORE_DEFAULT_HTTP_PORT
    );
  });

  run('resolveDatabasePort fails closed in lahore mode without LOCAL_PG_PORT', () => {
    let threw = false;
    try {
      resolveDatabasePort({
        env: { QMS_LAHORE_DEV: '1', ALLUSERSPROFILE: 'C:\\ProgramData' },
        credentialsPath: 'C:\\ProgramData\\HospitalQMS\\credentials.json',
        runtimePath: 'C:\\ProgramData\\HospitalQMS\\qms-runtime.json',
      });
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_LAHORE_MISSING_DB_PORT');
    }
    assert.ok(threw);
  });

  run('resolveDatabasePort accepts Lahore LOCAL_PG_PORT 5435', () => {
    const port = resolveDatabasePort({
      env: {
        QMS_LAHORE_DEV: '1',
        LOCAL_PG_PORT: String(LAHORE_DEFAULT_DB_PORT),
        LOCAL_PG_DATABASE: LAHORE_DB_NAME,
        LOCAL_PG_HOST: '127.0.0.1',
      },
    });
    assert.strictEqual(port, LAHORE_DEFAULT_DB_PORT);
  });

  run('resolveBranchKey returns ibcc-lahore-dev in lahore mode', () => {
    assert.strictEqual(resolveBranchKey({ QMS_LAHORE_DEV: '1' }), 'ibcc-lahore-dev');
  });

  run('Lahore product ProgramData dir is HospitalQMS-IBCC-Lahore', () => {
    assert.strictEqual(LAHORE_DIR_NAME, 'HospitalQMS-IBCC-Lahore');
  });

  run('isForbiddenPeshawarRuntimePath detects .peshawar-dev', () => {
    assert.ok(isForbiddenPeshawarRuntimePath(path.join(root, '.peshawar-dev', 'runtime')));
  });

  run('assertNotForeignBranchPath allows .lahore-dev', () => {
    assertNotForeignBranchPath(path.join(root, '.lahore-dev', 'runtime'), 'runtime', {
      QMS_LAHORE_DEV: '1',
      ALLUSERSPROFILE: 'C:\\ProgramData',
    });
  });

  run('package identity describes Lahore', () => {
    const pkg = require(path.join(root, 'package.json'));
    assert.ok(/Lahore/i.test(pkg.description));
    assert.strictEqual(pkg.qmsBranch, 'ibcc-lahore');
    assert.ok(/Lahore/i.test(pkg.build.nsis.artifactName));
    assert.strictEqual(pkg.build.appId, 'com.hitzqms.ibcc.lahore');
  });

  run('QMS-Dev runtime root exists and strictly isolates against .peshawar-dev regardless of disk presence', () => {
    const fs = require('fs');
    const qmsDevRuntime = path.join(root, QMS_DEV_DIR_NAME, 'runtime');
    const legacyDevRuntime = path.join(root, QMS_DEV_LEGACY_DIR_NAME, 'runtime');
    const activeRuntime = fs.existsSync(qmsDevRuntime) ? qmsDevRuntime : legacyDevRuntime;
    assert.ok(
      fs.existsSync(activeRuntime),
      `Expected active QMS-Dev runtime directory at ${qmsDevRuntime} or ${legacyDevRuntime}`
    );

    // Even when .peshawar-dev exists on disk in the workspace, QMS-Dev must reject it as a runtime root.
    const peshawarRuntime = path.join(root, '.peshawar-dev', 'runtime');
    assert.throws(
      () => getQmsDataDir({ QMS_DEV: '1', QMS_RUNTIME_ROOT: peshawarRuntime }),
      (err) => err && (err.code === 'QMS_LAHORE_ISOLATION_VIOLATION' || /Peshawar|isolation/i.test(err.message))
    );
    assert.throws(
      () => getQmsDataDir({ QMS_LAHORE_DEV: '1', QMS_RUNTIME_ROOT: peshawarRuntime }),
      (err) => err && (err.code === 'QMS_LAHORE_ISOLATION_VIOLATION' || /Peshawar|isolation/i.test(err.message))
    );

    // Canonical .qms-dev and legacy .lahore-dev runtime roots are both accepted under QMS_DEV=1.
    assert.strictEqual(
      getQmsDataDir({ QMS_DEV: '1', QMS_RUNTIME_ROOT: qmsDevRuntime }),
      path.resolve(qmsDevRuntime)
    );
    assert.strictEqual(
      getQmsDataDir({ QMS_DEV: '1', QMS_RUNTIME_ROOT: legacyDevRuntime }),
      path.resolve(legacyDevRuntime)
    );
  });

  run('QMS-Dev flags and defaults work canonically (QMS_DEV=1)', () => {
    assert.strictEqual(isQmsDev({}), false);
    assert.strictEqual(isQmsDev({ QMS_DEV: '1' }), true);
    assert.strictEqual(isQmsDev({ QMS_LAHORE_DEV: '1' }), true);
    assert.strictEqual(isPeshawarDev({ QMS_DEV: '1' }), false);

    assert.throws(
      () => getQmsDataDir({ QMS_DEV: '1' }),
      (err) => err && err.code === 'QMS_LAHORE_MISSING_RUNTIME_ROOT'
    );

    const defaults = getQmsDevDefaults();
    assert.strictEqual(defaults.envLabel, 'QMS-Dev');
    assert.strictEqual(defaults.runtimeDirName, '.qms-dev');
    assert.strictEqual(defaults.legacyRuntimeDirName, '.lahore-dev');
    assert.strictEqual(defaults.httpPort, QMS_DEV_DEFAULT_HTTP_PORT);
    assert.strictEqual(defaults.dbPort, QMS_DEV_DEFAULT_DB_PORT);
  });

  run('quarantined supabase.env has no live Peshawar URL', () => {
    const fs = require('fs');
    const scrubbed = path.join(root, '.peshawar-dev.COPIED_FROM_BRANCH2_DO_NOT_USE', 'runtime', 'supabase.env');
    if (!fs.existsSync(scrubbed)) return;
    const text = fs.readFileSync(scrubbed, 'utf8');
    assert.ok(!/gyfhbulsjpzbretqykjy/.test(text), 'Peshawar project ref must be scrubbed from active quarantine env');
    assert.ok(!/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/.test(text), 'JWT secrets must be scrubbed');
    assert.ok(/QMS_DISABLE_CLOUD_SYNC=1/.test(text));
  });

  run('QMS-Dev supabase.env (if present) keeps sync disabled and empty credentials', () => {
    const fs = require('fs');
    const qmsEnvPath = path.join(root, QMS_DEV_DIR_NAME, 'runtime', 'supabase.env');
    const legacyEnvPath = path.join(root, QMS_DEV_LEGACY_DIR_NAME, 'runtime', 'supabase.env');
    const envPath = fs.existsSync(qmsEnvPath) ? qmsEnvPath : legacyEnvPath;
    if (!fs.existsSync(envPath)) return;
    const text = fs.readFileSync(envPath, 'utf8');
    assert.ok(/QMS_DISABLE_CLOUD_SYNC=1/.test(text));
    assert.ok(!/gyfhbulsjpzbretqykjy/.test(text));
  });

  run('packaged Lahore HTTP port rejects 5000 and 5100 and keeps a saved Lahore port', () => {
    const env = { QMS_LAHORE_PRODUCT: '1', QMS_BRANCH_KEY: 'ibcc-lahore' };
    assert.strictEqual(resolveLahoreInstallationHttpPort(5000, env), LAHORE_DEFAULT_HTTP_PORT);
    assert.strictEqual(resolveLahoreInstallationHttpPort('5100', env), LAHORE_DEFAULT_HTTP_PORT);
    assert.strictEqual(resolveLahoreInstallationHttpPort(undefined, env), LAHORE_DEFAULT_HTTP_PORT);
    assert.strictEqual(resolveLahoreInstallationHttpPort(5200, env), 5200);
    assert.strictEqual(resolveLahoreInstallationHttpPort(5202, env), 5202);
  });

  run('Lahore development still refuses port 5000', () => {
    assert.throws(() => resolveLahoreInstallationHttpPort(5000, { QMS_LAHORE_DEV: '1' }));
  });

  run('isPeshawarDev remains independent of Lahore flag', () => {
    assert.strictEqual(isPeshawarDev({ QMS_LAHORE_DEV: '1' }), false);
    assert.strictEqual(isLahoreDev({ QMS_PESHAWAR_DEV: '1' }), false);
  });
} finally {
  resetEnv();
}

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
