'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const syncRoute = fs.readFileSync(
  path.join(__dirname, '..', 'backend', 'routes', 'sync.js'),
  'utf8'
);
const syncService = fs.readFileSync(
  path.join(__dirname, '..', 'backend', 'services', 'syncService.js'),
  'utf8'
);
const launch = fs.readFileSync(
  path.join(__dirname, '..', 'scripts', 'launch-lahore-dev.js'),
  'utf8'
);

let passed = 0;
let failed = 0;
function run(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed += 1;
  } catch (e) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${e.message}`);
    failed += 1;
  }
}

console.log('🧪 Lahore schema-ready lifecycle tests\n');

run('always-on controls canonical headOfficeSyncPublisher without legacy PostgREST table validation', () => {
  assert.ok(syncRoute.includes('headOfficeSyncPublisher'));
  assert.ok(syncRoute.includes('QMS_DISABLE_CLOUD_SYNC'));
});

run('getStatus schemaReady requires stamp === 1', () => {
  assert.ok(syncService.includes("process.env.QMS_CLOUD_SCHEMA_READY === '1'"));
  assert.ok(!/Unset \+ provisioned = ready/.test(syncService));
});

run('launcher preserves QMS_CLOUD_SCHEMA_READY in rewritten .env', () => {
  assert.ok(launch.includes('QMS_CLOUD_SCHEMA_READY=${schemaReady}'));
  assert.ok(launch.includes('QMS_CLOUD_SCHEMA_READY: cloudEnv.QMS_CLOUD_SCHEMA_READY'));
});

run('lahoreSchemaReady module exports ensure + persist', () => {
  const mod = require('../backend/utils/lahoreSchemaReady');
  assert.strictEqual(typeof mod.ensureLahoreSchemaValidated, 'function');
  assert.strictEqual(typeof mod.persistSchemaReadyStamp, 'function');
  assert.strictEqual(typeof mod.isSchemaReadyStamp, 'function');
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
