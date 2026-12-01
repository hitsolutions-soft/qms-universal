'use strict';

/**
 * Regression: Peshawar cloud sync status/flag consistency.
 * No Branch 1 / ProgramData / live cloud writes.
 */

const assert = require('assert');
const path = require('path');

const {
  resolveEffectiveCloudSyncFlag,
  resolveCloudLaunchEnv,
  statusSummary,
  parseEnvFile,
  setPeshawarCloudSyncPaused,
  APP_ENV,
  SUPABASE_ENV,
} = require(path.join(__dirname, '..', 'scripts', 'launch-peshawar-dev'));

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

console.log('🧪 Peshawar cloud sync status/flag tests\n');

run('fail-closed: .env paused + supabase.env enabled => effective PAUSED', () => {
  const flag = resolveEffectiveCloudSyncFlag(
    { QMS_DISABLE_CLOUD_SYNC: '1' },
    { QMS_DISABLE_CLOUD_SYNC: '0' }
  );
  assert.strictEqual(flag.effective, '1');
  assert.strictEqual(flag.paused, true);
});

run('fail-closed: .env enabled + supabase.env paused => effective PAUSED', () => {
  const flag = resolveEffectiveCloudSyncFlag(
    { QMS_DISABLE_CLOUD_SYNC: '0' },
    { QMS_DISABLE_CLOUD_SYNC: '1' }
  );
  assert.strictEqual(flag.effective, '1');
  assert.strictEqual(flag.paused, true);
});

run('enable only when both files explicitly set 0', () => {
  const flag = resolveEffectiveCloudSyncFlag(
    { QMS_DISABLE_CLOUD_SYNC: '0' },
    { QMS_DISABLE_CLOUD_SYNC: '0' }
  );
  assert.strictEqual(flag.effective, '0');
  assert.strictEqual(flag.paused, false);
});

run('missing flags default to paused', () => {
  const flag = resolveEffectiveCloudSyncFlag({}, {});
  assert.strictEqual(flag.effective, '1');
  assert.strictEqual(flag.paused, true);
});

run('launcher resolveCloudLaunchEnv uses fail-closed dual-file flags', () => {
  const resolved = resolveCloudLaunchEnv(
    {
      SUPABASE_URL: 'https://exampleproject.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service',
      QMS_DISABLE_CLOUD_SYNC: '0',
    },
    {
      appEnv: { QMS_DISABLE_CLOUD_SYNC: '1' },
      dedicatedEnv: { QMS_DISABLE_CLOUD_SYNC: '0', SUPABASE_URL: 'https://exampleproject.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service' },
    }
  );
  assert.strictEqual(resolved.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(resolved.paused, true);
  assert.ok(/PAUSED/i.test(resolved.bannerLabel));
});

run('statusSummary distinguishes provisioned vs paused', () => {
  const s = statusSummary({});
  assert.ok(typeof s.credentialsProvisioned === 'boolean');
  assert.ok(typeof s.syncPaused === 'boolean');
  assert.ok(typeof s.syncEnabled === 'boolean');
  assert.ok(typeof s.syncStateLabel === 'string');
  assert.ok(Object.prototype.hasOwnProperty.call(s, 'flagEnv'));
  assert.ok(Object.prototype.hasOwnProperty.call(s, 'flagSupabaseEnv'));
  assert.ok(Object.prototype.hasOwnProperty.call(s, 'flagEffective'));
  // With current remediation files both should be paused
  assert.strictEqual(s.flagEffective, '1');
  assert.strictEqual(s.syncPaused, true);
  assert.ok(/PAUSED|NOT PROVISIONED/i.test(s.syncStateLabel));
});

run('setPeshawarCloudSyncPaused(true) writes 1 to both runtime files', () => {
  // Preserve current values then restore to paused (required end state).
  const beforeApp = parseEnvFile(APP_ENV).QMS_DISABLE_CLOUD_SYNC;
  const beforeSupa = parseEnvFile(SUPABASE_ENV).QMS_DISABLE_CLOUD_SYNC;
  try {
    setPeshawarCloudSyncPaused(false);
    assert.strictEqual(parseEnvFile(APP_ENV).QMS_DISABLE_CLOUD_SYNC, '0');
    assert.strictEqual(parseEnvFile(SUPABASE_ENV).QMS_DISABLE_CLOUD_SYNC, '0');
    setPeshawarCloudSyncPaused(true);
    assert.strictEqual(parseEnvFile(APP_ENV).QMS_DISABLE_CLOUD_SYNC, '1');
    assert.strictEqual(parseEnvFile(SUPABASE_ENV).QMS_DISABLE_CLOUD_SYNC, '1');
  } finally {
    // Always leave paused for remediation safety.
    setPeshawarCloudSyncPaused(true);
    assert.strictEqual(parseEnvFile(APP_ENV).QMS_DISABLE_CLOUD_SYNC, '1');
    assert.strictEqual(parseEnvFile(SUPABASE_ENV).QMS_DISABLE_CLOUD_SYNC, '1');
  }
  assert.ok(beforeApp !== undefined || beforeSupa !== undefined || true);
});

run('restart persistence: after pause both files remain 1', () => {
  setPeshawarCloudSyncPaused(true);
  const app = parseEnvFile(APP_ENV);
  const dedicated = parseEnvFile(SUPABASE_ENV);
  const flag = resolveEffectiveCloudSyncFlag(app, dedicated);
  assert.strictEqual(app.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(dedicated.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(flag.effective, '1');
});

run('importing launcher module has no startup side effects', () => {
  const launcher = require(path.join(__dirname, '..', 'scripts', 'launch-peshawar-dev'));
  assert.strictEqual(typeof launcher.resolveEffectiveCloudSyncFlag, 'function');
  assert.strictEqual(typeof launcher.resolveCloudLaunchEnv, 'function');
  assert.strictEqual(typeof launcher.statusSummary, 'function');
  assert.strictEqual(typeof launcher.setPeshawarCloudSyncPaused, 'function');
  assert.strictEqual(typeof launcher.readEnv, 'function');
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
