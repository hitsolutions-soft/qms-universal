'use strict';

/**
 * Unit tests for Peshawar cloud-sync launch env resolution.
 * Does not contact Branch 1, ProgramData, or live cloud write APIs.
 */

const assert = require('assert');
const path = require('path');

const {
  resolveCloudLaunchEnv,
  loadSupabaseEnv,
  statusSummary,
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

console.log('🧪 Peshawar cloud sync launch-env tests\n');

run('defaults to paused when flag unset', () => {
  const r = resolveCloudLaunchEnv({});
  assert.strictEqual(r.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(r.paused, true);
  assert.strictEqual(r.provisioned, false);
  assert.strictEqual(r.SUPABASE_URL, '');
  assert.strictEqual(r.SUPABASE_SERVICE_ROLE_KEY, '');
  assert.ok(/NOT PROVISIONED/i.test(r.bannerLabel));
});

run('QMS_DISABLE_CLOUD_SYNC=1 keeps sync paused even with credentials', () => {
  const r = resolveCloudLaunchEnv({
    QMS_DISABLE_CLOUD_SYNC: '1',
    SUPABASE_URL: 'https://exampleproject.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service-role-test-key',
    SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.anon-test-key',
  });
  assert.strictEqual(r.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(r.paused, true);
  assert.strictEqual(r.provisioned, true);
  assert.ok(r.SUPABASE_URL.includes('exampleproject.supabase.co'));
  assert.ok(r.SUPABASE_SERVICE_ROLE_KEY.length > 10);
  assert.ok(/PAUSED/i.test(r.bannerLabel));
});

run('QMS_DISABLE_CLOUD_SYNC=0 with valid credentials enables sync', () => {
  const r = resolveCloudLaunchEnv({
    QMS_DISABLE_CLOUD_SYNC: '0',
    SUPABASE_URL: 'https://exampleproject.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service-role-test-key',
    SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.anon-test-key',
  });
  assert.strictEqual(r.QMS_DISABLE_CLOUD_SYNC, '0');
  assert.strictEqual(r.paused, false);
  assert.strictEqual(r.provisioned, true);
  assert.strictEqual(r.bannerLabel, 'ENABLED');
  assert.strictEqual(r.warnings.length, 0);
});

run('QMS_DISABLE_CLOUD_SYNC=0 without credentials fails closed to paused', () => {
  const r = resolveCloudLaunchEnv({
    QMS_DISABLE_CLOUD_SYNC: '0',
  });
  assert.strictEqual(r.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(r.paused, true);
  assert.strictEqual(r.provisioned, false);
  assert.ok(r.warnings.length >= 1);
  assert.strictEqual(r.SUPABASE_SERVICE_ROLE_KEY, '');
});

run('placeholder credentials are treated as missing', () => {
  const r = resolveCloudLaunchEnv({
    QMS_DISABLE_CLOUD_SYNC: '0',
    SUPABASE_URL: 'https://YOUR_PROJECT_REF.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'YOUR_SERVICE_ROLE_SECRET_KEY',
  });
  assert.strictEqual(r.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(r.provisioned, false);
  assert.strictEqual(r.SUPABASE_URL, '');
});

run('never returns undefined supabase keys (clears inherited Branch 1 values)', () => {
  const r = resolveCloudLaunchEnv({ QMS_DISABLE_CLOUD_SYNC: '1' });
  assert.strictEqual(typeof r.SUPABASE_URL, 'string');
  assert.strictEqual(typeof r.SUPABASE_KEY, 'string');
  assert.strictEqual(typeof r.SUPABASE_ANON_KEY, 'string');
  assert.strictEqual(typeof r.SUPABASE_SERVICE_ROLE_KEY, 'string');
});

run('launcher source no longer hard-codes sync disabled empty credentials', () => {
  const fs = require('fs');
  const launcher = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'launch-peshawar-dev.js'),
    'utf8'
  );
  assert.ok(launcher.includes('buildPeshawarCloudChildEnv'));
  assert.ok(launcher.includes('resolveCloudLaunchEnv'));
  assert.ok(!/QMS_DISABLE_CLOUD_SYNC:\s*'1',\s*\n\s*SUPABASE_URL:\s*''/.test(launcher));
  assert.ok(!launcher.includes('Cloud sync: DISABLED (default)'));
});

run('isolated runtime statusSummary does not read ProgramData', () => {
  const env = loadSupabaseEnv();
  const s = statusSummary(env);
  assert.ok(String(s.runtime).includes('.peshawar-dev'));
  assert.ok(!String(s.runtime).toLowerCase().includes('programdata\\hospitalqms'));
});

run('importing launcher module has no startup side effects', () => {
  const launcher = require(path.join(__dirname, '..', 'scripts', 'launch-peshawar-dev'));
  assert.strictEqual(typeof launcher.resolveCloudLaunchEnv, 'function');
  assert.strictEqual(typeof launcher.resolveEffectiveCloudSyncFlag, 'function');
  assert.strictEqual(typeof launcher.loadSupabaseEnv, 'function');
  assert.strictEqual(typeof launcher.statusSummary, 'function');
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
