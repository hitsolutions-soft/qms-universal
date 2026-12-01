'use strict';

/**
 * Focused isolation tests for IBCC Peshawar development mode.
 * Does NOT connect to Branch 1 hospital_qms / port 5433.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const {
  isPeshawarDev,
  getQmsDataDir,
  assertSafePeshawarDbConfig,
  assertSafePeshawarHttpPort,
  isForbiddenBranch1Path,
  assertNotBranch1Path,
  PESHAWAR_DEFAULT_HTTP_PORT,
  PESHAWAR_DEFAULT_DB_PORT,
  BRANCH1_HTTP_PORT,
  BRANCH1_DB_PORT,
  BRANCH1_DB_NAME,
} = require(path.join(root, 'backend', 'config', 'qmsRuntimePaths'));
const { resolveDatabasePort } = require(path.join(root, 'backend', 'config', 'databasePort'));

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

console.log('🧪 Peshawar development isolation tests\n');

const originalEnv = { ...process.env };

function resetEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  delete process.env.QMS_PESHAWAR_DEV;
  delete process.env.QMS_RUNTIME_ROOT;
  delete process.env.LOCAL_PG_PORT;
  delete process.env.LOCAL_PG_DATABASE;
  delete process.env.LOCAL_PG_HOST;
  delete process.env.LOCAL_PG_USER;
  delete process.env.LOCAL_PG_PASSWORD;
  delete process.env.PORT;
}

try {
  resetEnv();

  run('isPeshawarDev false by default', () => {
    assert.strictEqual(isPeshawarDev({}), false);
  });

  run('getQmsDataDir fails closed without QMS_RUNTIME_ROOT in peshawar mode', () => {
    let threw = false;
    try {
      getQmsDataDir({ QMS_PESHAWAR_DEV: '1' });
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_PESHAWAR_MISSING_RUNTIME_ROOT');
    }
    assert.ok(threw);
  });

  run('getQmsDataDir rejects Branch 1 ProgramData as runtime root', () => {
    let threw = false;
    try {
      getQmsDataDir({
        QMS_PESHAWAR_DEV: '1',
        QMS_RUNTIME_ROOT: 'C:\\ProgramData\\HospitalQMS',
        ALLUSERSPROFILE: 'C:\\ProgramData',
      });
    } catch (e) {
      threw = true;
      assert.ok(e.code === 'QMS_PESHAWAR_ISOLATION_VIOLATION' || /Branch 1/i.test(e.message));
    }
    assert.ok(threw);
  });

  run('assertSafePeshawarDbConfig rejects Branch 1 port 5433', () => {
    let threw = false;
    try {
      assertSafePeshawarDbConfig(
        { port: BRANCH1_DB_PORT, database: 'hospital_qms_peshawar_dev', host: '127.0.0.1' },
        { QMS_PESHAWAR_DEV: '1' }
      );
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_PESHAWAR_FORBIDDEN_DB_PORT');
    }
    assert.ok(threw);
  });

  run('assertSafePeshawarDbConfig rejects Branch 1 database name', () => {
    let threw = false;
    try {
      assertSafePeshawarDbConfig(
        { port: PESHAWAR_DEFAULT_DB_PORT, database: BRANCH1_DB_NAME, host: '127.0.0.1' },
        { QMS_PESHAWAR_DEV: '1' }
      );
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_PESHAWAR_FORBIDDEN_DB_NAME');
    }
    assert.ok(threw);
  });

  run('assertSafePeshawarHttpPort rejects Branch 1 port 5000', () => {
    let threw = false;
    try {
      assertSafePeshawarHttpPort(BRANCH1_HTTP_PORT, { QMS_PESHAWAR_DEV: '1' });
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_PESHAWAR_FORBIDDEN_HTTP_PORT');
    }
    assert.ok(threw);
  });

  run('assertSafePeshawarHttpPort accepts isolated 5100', () => {
    assert.strictEqual(
      assertSafePeshawarHttpPort(PESHAWAR_DEFAULT_HTTP_PORT, { QMS_PESHAWAR_DEV: '1' }),
      PESHAWAR_DEFAULT_HTTP_PORT
    );
  });

  run('resolveDatabasePort fails closed in peshawar mode without LOCAL_PG_PORT', () => {
    let threw = false;
    try {
      resolveDatabasePort({
        env: { QMS_PESHAWAR_DEV: '1', ALLUSERSPROFILE: 'C:\\ProgramData' },
        credentialsPath: 'C:\\ProgramData\\HospitalQMS\\credentials.json',
        runtimePath: 'C:\\ProgramData\\HospitalQMS\\qms-runtime.json',
      });
    } catch (e) {
      threw = true;
      assert.strictEqual(e.code, 'QMS_PESHAWAR_MISSING_DB_PORT');
    }
    assert.ok(threw);
  });

  run('resolveDatabasePort never falls back to 5433 in peshawar mode', () => {
    const port = resolveDatabasePort({
      env: {
        QMS_PESHAWAR_DEV: '1',
        LOCAL_PG_PORT: String(PESHAWAR_DEFAULT_DB_PORT),
        LOCAL_PG_DATABASE: 'hospital_qms_peshawar_dev',
        LOCAL_PG_HOST: '127.0.0.1',
      },
      credentialsPath: null,
      runtimePath: null,
    });
    assert.strictEqual(port, PESHAWAR_DEFAULT_DB_PORT);
    assert.notStrictEqual(port, BRANCH1_DB_PORT);
  });

  run('localPgPool._loadCredentials fails closed without isolated settings', () => {
    // Clear module cache so env is re-read cleanly
    const poolPath = require.resolve(path.join(root, 'backend', 'config', 'localPgPool'));
    delete require.cache[poolPath];
    process.env.QMS_PESHAWAR_DEV = '1';
    delete process.env.QMS_RUNTIME_ROOT;
    delete process.env.LOCAL_PG_PORT;
    delete process.env.LOCAL_PG_DATABASE;
    const localPgPool = require(poolPath);
    let threw = false;
    try {
      localPgPool._loadCredentials();
    } catch (e) {
      threw = true;
      assert.ok(
        e.code === 'QMS_PESHAWAR_MISSING_RUNTIME_ROOT' ||
        e.code === 'QMS_PESHAWAR_MISSING_DB_PORT' ||
        e.code === 'QMS_PESHAWAR_MISSING_DB_NAME'
      );
    }
    assert.ok(threw);
    delete require.cache[poolPath];
  });

  run('localPgPool._loadCredentials uses isolated runtime credentials only', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'peshawar-iso-'));
    const credPath = path.join(tmp, 'credentials.json');
    fs.writeFileSync(credPath, JSON.stringify({
      host: '127.0.0.1',
      port: PESHAWAR_DEFAULT_DB_PORT,
      database: 'hospital_qms_peshawar_dev',
      user: 'qms_peshawar_dev',
      password: 'test-only-not-branch1',
    }));

    const poolPath = require.resolve(path.join(root, 'backend', 'config', 'localPgPool'));
    delete require.cache[poolPath];
    process.env.QMS_PESHAWAR_DEV = '1';
    process.env.QMS_RUNTIME_ROOT = tmp;
    process.env.LOCAL_PG_PORT = String(PESHAWAR_DEFAULT_DB_PORT);
    process.env.LOCAL_PG_DATABASE = 'hospital_qms_peshawar_dev';
    process.env.LOCAL_PG_USER = 'qms_peshawar_dev';
    process.env.LOCAL_PG_PASSWORD = 'test-only-not-branch1';
    process.env.LOCAL_PG_HOST = '127.0.0.1';

    const localPgPool = require(poolPath);
    const creds = localPgPool._loadCredentials();
    assert.strictEqual(creds.port, PESHAWAR_DEFAULT_DB_PORT);
    assert.strictEqual(creds.database, 'hospital_qms_peshawar_dev');
    assert.notStrictEqual(creds.database, BRANCH1_DB_NAME);
    assert.notStrictEqual(creds.port, BRANCH1_DB_PORT);
    assert.ok(!isForbiddenBranch1Path(tmp));
    delete require.cache[poolPath];
  });

  run('assertNotBranch1Path rejects ProgramData\\HospitalQMS credentials path', () => {
    let threw = false;
    try {
      assertNotBranch1Path('C:\\ProgramData\\HospitalQMS\\credentials.json', 'credentials', {
        ALLUSERSPROFILE: 'C:\\ProgramData',
      });
    } catch (e) {
      threw = true;
    }
    assert.ok(threw);
  });

  run('package.json exposes npm run dev:peshawar', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(pkg.scripts['dev:peshawar']);
    assert.ok(pkg.scripts['test:peshawar-isolation']);
  });

  run('fresh-PC installer protection still present in NSIS hooks', () => {
    const nsh = fs.readFileSync(path.join(root, 'installer', 'nsis', 'installer-hooks.nsh'), 'utf8');
    assert.ok(nsh.includes('peshawar_existing_qms'));
    assert.ok(/fresh PC/i.test(nsh));
    assert.ok(/Existing QMS data/i.test(nsh));
  });

} finally {
  resetEnv();
}

console.log(`\nResult: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
