'use strict';

const assert = require('assert');
const { validateLahoreCloudDestination, REQUIRED_TABLES } = require('../backend/utils/lahoreCloudValidate');

let passed = 0;
let failed = 0;

function run(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ✅ PASS: ${name}`);
      passed += 1;
    })
    .catch((err) => {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     ${err.message}`);
      failed += 1;
    });
}

async function main() {
  console.log('🧪 Lahore cloud validate tests\n');

  await run('required tables include tickets/counters/departments', () => {
    assert.ok(REQUIRED_TABLES.includes('tickets'));
    assert.ok(REQUIRED_TABLES.includes('counters'));
    assert.ok(REQUIRED_TABLES.includes('departments'));
  });

  await run('rejects known Peshawar project before network', async () => {
    let threw = false;
    try {
      await validateLahoreCloudDestination({
        supabaseUrl: 'https://gyfhbulsjpzbretqykjy.supabase.co',
        supabaseServiceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
      });
    } catch (e) {
      threw = true;
      assert.ok(/Peshawar|FORBIDDEN/i.test(e.message));
    }
    assert.ok(threw, 'must throw for Peshawar project');
  });

  await run('fake unreachable host does not report readyForSync', async () => {
    const r = await validateLahoreCloudDestination({
      supabaseUrl: 'https://invalid-lahore-project-does-not-exist.supabase.co',
      supabaseServiceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
    });
    assert.strictEqual(r.connectionOk, false);
    assert.strictEqual(r.schemaReady, false);
    assert.strictEqual(r.readyForSync, false);
    assert.ok(Array.isArray(r.migrationGuidance) && r.migrationGuidance.length > 0);
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
