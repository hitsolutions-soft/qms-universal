'use strict';

/**
 * Guards InitialSetup cloud status: must read backend status and must not
 * treat an unchecked "configure" box as unconfigured / credential wipe.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(
  path.join(__dirname, '..', 'frontend', 'src', 'components', 'InitialSetup.js'),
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

console.log('🧪 Lahore InitialSetup cloud status tests\n');

run('loads cloud status from /sync/status', () => {
  assert.ok(src.includes("apiService.get('/sync/status')"));
  assert.ok(src.includes('refreshCloudStatus'));
  assert.ok(src.includes('applyCloudStatusFromApi'));
});

run('does not hardcode Not configured when checkbox unchecked', () => {
  assert.ok(!src.includes('!cloudConfig.configureNow && (\n                              <div className="qms-review-kv-row">\n                                <span className="qms-review-key">Status</span>\n                                <span className="qms-review-val">Not configured — local offline mode</span>'));
  assert.ok(src.includes('cloudStatusLabel'));
  assert.ok(src.includes('cloudAlreadyProvisioned'));
});

run('completing setup refreshes status instead of forcing not_configured', () => {
  assert.ok(src.includes('await refreshCloudStatus()'));
  assert.ok(!/else \{\s*setCloudConfigStatus\('not_configured'\);\s*\}/.test(src));
  assert.ok(src.includes('must NEVER clear') || src.includes('will not\n                                clear them'));
});

run('read-only status preserves existing Head Office credentials and omits Supabase credential inputs', () => {
  assert.ok(src.includes('Existing Head Office credentials stay on the server'));
  assert.ok(!src.includes('supabaseServiceRoleKey'), 'InitialSetup must not accept supabaseServiceRoleKey');
  assert.ok(!src.includes('supabaseAnonKey'), 'InitialSetup must not accept supabaseAnonKey');
  assert.ok(!src.includes('supabaseUrl'), 'InitialSetup must not accept supabaseUrl');
  assert.ok(!src.includes('Update Lahore Supabase credentials'), 'InitialSetup must not show Supabase credential prompt');
});

run('maps failed/paused/offline/schema states', () => {
  assert.ok(src.includes("'auth_error'"));
  assert.ok(src.includes("'schema_incomplete'"));
  assert.ok(src.includes("'offline'"));
  assert.ok(src.includes("'paused'"));
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
