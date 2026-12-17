'use strict';

/**
 * Lahore product credential loading.
 * Proves UTF-16 installer files are readable, Branch 1 files are ignored,
 * and development/other-branch databases are refused.
 * Does not connect to PostgreSQL and does not read live credentials.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { readJsonObject } = require(path.join(root, 'backend', 'config', 'readJsonFile'));
const { resolveDatabasePort } = require(path.join(root, 'backend', 'config', 'databasePort'));
const localPgPool = require(path.join(root, 'backend', 'config', 'localPgPool'));

let passed = 0;
let failed = 0;

function run(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`     ${err.message}`);
    failed += 1;
  }
}

function writeUtf16(filePath, value) {
  const body = Buffer.from(value, 'utf16le');
  fs.writeFileSync(filePath, Buffer.concat([Buffer.from([0xff, 0xfe]), body]));
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lahore-cred-'));
const lahoreDir = path.join(tempRoot, 'HospitalQMS-IBCC-Lahore');
const branchDir = path.join(tempRoot, 'HospitalQMS');
fs.mkdirSync(lahoreDir, { recursive: true });
fs.mkdirSync(branchDir, { recursive: true });

const secret = 'unit-test-secret';
const lahoreCreds = {
  host: '127.0.0.1',
  port: 5436,
  database: 'hospital_qms',
  user: 'qms_app',
  password: secret,
};
writeUtf16(path.join(lahoreDir, 'credentials.json'), JSON.stringify(lahoreCreds));
fs.writeFileSync(
  path.join(branchDir, 'credentials.json'),
  JSON.stringify({ ...lahoreCreds, port: 5433, password: 'branch-secret' }),
  'utf8'
);
fs.writeFileSync(
  path.join(lahoreDir, 'qms-runtime.json'),
  JSON.stringify({ serverPort: 5200, databasePort: 5436, installationMode: 'server' }),
  'utf8'
);

const productEnv = {
  QMS_LAHORE_PRODUCT: '1',
  QMS_BRANCH_KEY: 'ibcc-lahore',
  ALLUSERSPROFILE: tempRoot,
  NODE_ENV: 'production',
};

console.log('Lahore PostgreSQL credential tests\n');

run('UTF-16 credentials.json parses without treating the file as missing', () => {
  const parsed = readJsonObject(path.join(lahoreDir, 'credentials.json'));
  assert.strictEqual(parsed.port, 5436);
  assert.strictEqual(parsed.database, 'hospital_qms');
  assert.strictEqual(parsed.user, 'qms_app');
  assert.strictEqual(parsed.password, secret);
});

run('resolveDatabasePort reads a UTF-16 Lahore credentials file', () => {
  const port = resolveDatabasePort({
    env: productEnv,
    credentialsPath: path.join(lahoreDir, 'credentials.json'),
    runtimePath: null,
  });
  assert.strictEqual(port, 5436);
});

run('Lahore product loads the UTF-16 file and ignores Branch 1 credentials', () => {
  const loaded = localPgPool._loadCredentials(productEnv);
  assert.ok(loaded, localPgPool._credentialDiagnostic || 'no credentials');
  assert.strictEqual(loaded.port, 5436);
  assert.strictEqual(loaded.database, 'hospital_qms');
  assert.strictEqual(loaded.user, 'qms_app');
  assert.strictEqual(loaded.password, secret);
});

run('missing Lahore credentials stay missing when only Branch 1 credentials exist', () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lahore-empty-'));
  fs.mkdirSync(path.join(emptyRoot, 'HospitalQMS-IBCC-Lahore'), { recursive: true });
  fs.mkdirSync(path.join(emptyRoot, 'HospitalQMS'), { recursive: true });
  fs.writeFileSync(
    path.join(emptyRoot, 'HospitalQMS', 'credentials.json'),
    JSON.stringify({ host: '127.0.0.1', port: 5433, database: 'hospital_qms', user: 'qms_app', password: 'branch-secret' })
  );
  const loaded = localPgPool._loadCredentials({
    ...productEnv,
    ALLUSERSPROFILE: emptyRoot,
  });
  assert.strictEqual(loaded, null);
  assert.match(localPgPool._credentialDiagnostic, /No PostgreSQL credentials found/);
  assert.match(localPgPool._credentialDiagnostic, /HospitalQMS-IBCC-Lahore/);
  assert.match(localPgPool._credentialDiagnostic, /Cloud settings cannot create local PostgreSQL credentials/);
});

run('development database name is refused', () => {
  const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lahore-foreign-'));
  const dir = path.join(foreignRoot, 'HospitalQMS-IBCC-Lahore');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'credentials.json'),
    JSON.stringify({ host: '127.0.0.1', port: 5435, database: 'hospital_qms_lahore_dev', user: 'qms_lahore_dev', password: secret })
  );
  assert.throws(
    () => localPgPool._loadCredentials({ ...productEnv, ALLUSERSPROFILE: foreignRoot }),
    (err) => err && err.code === 'QMS_LAHORE_FOREIGN_DATABASE'
      && /Refusing development database "hospital_qms_lahore_dev".*Production HitzQMS will not attach to a development database/.test(err.message)
  );
});

run('Branch 1 port 5433 is refused', () => {
  const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lahore-port-'));
  const dir = path.join(foreignRoot, 'HospitalQMS-IBCC-Lahore');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'credentials.json'),
    JSON.stringify({ host: '127.0.0.1', port: 5433, database: 'hospital_qms', user: 'qms_app', password: secret })
  );
  assert.throws(
    () => localPgPool._loadCredentials({ ...productEnv, ALLUSERSPROFILE: foreignRoot }),
    /Refusing PostgreSQL port 5433/
  );
});

run('Lahore product port fallback is not Branch 1 port 5433', () => {
  const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lahore-bare-'));
  fs.mkdirSync(path.join(bareRoot, 'HospitalQMS-IBCC-Lahore'), { recursive: true });
  const port = resolveDatabasePort({
    env: { ...productEnv, ALLUSERSPROFILE: bareRoot },
  });
  assert.strictEqual(port, 5435);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
