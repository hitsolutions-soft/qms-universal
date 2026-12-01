'use strict';

/**
 * Verification test for removed Supabase script stubs and archived historical scripts.
 * Verifies that:
 * 1. All 9 deleted Lahore/Peshawar Supabase stubs and broken lahore-site-setup.js remain absent from scripts/.
 * 2. Root package.json exposes no lahore:supabase:* scripts and no references to deleted stubs.
 * 3. Remaining peshawar-fix-db-url.js stub exits cleanly with code 2 and zero secrets.
 * 4. Archived historical files under tools/archive/ remain intact and non-empty.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

const REMOVED_SCRIPTS = [
  'lahore-supabase-status.js',
  'lahore-supabase-connect.js',
  'lahore-supabase-prompt.js',
  'lahore-supabase-init.js',
  'lahore-supabase-migrate.js',
  'peshawar-supabase-status.js',
  'peshawar-supabase-connect.js',
  'peshawar-supabase-init.js',
  'peshawar-supabase-migrate.js',
  'peshawar-supabase-try-pooler.js',
  'lahore-site-setup.js',
];

const REMAINING_STUBS = [
  'peshawar-fix-db-url.js',
];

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

console.log('🧪 Removed Supabase script stubs & archive verification tests\n');

for (const scriptFile of REMOVED_SCRIPTS) {
  const scriptPath = path.join(REPO_ROOT, 'scripts', scriptFile);
  run(`${scriptFile} remains absent from scripts/`, () => {
    assert.strictEqual(
      fs.existsSync(scriptPath),
      false,
      `Deleted legacy Supabase script must not exist: ${scriptPath}`
    );
  });
}

run('package.json contains no lahore:supabase:* scripts, test:lahore-setup, or references to deleted stubs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts || {};
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(scripts, 'test:lahore-setup'),
    false,
    'package.json must not retain broken test:lahore-setup script'
  );
  for (const [name, cmd] of Object.entries(scripts)) {
    assert.ok(!/^lahore:supabase:/i.test(name), `Unexpected lahore:supabase script in package.json: ${name}`);
    for (const removed of REMOVED_SCRIPTS) {
      assert.ok(
        !String(cmd).includes(removed),
        `package.json script "${name}" must not reference removed file ${removed}`
      );
    }
  }
});

run('tests/lahoreSiteSetup.test.js is retired from active tests/ directory', () => {
  assert.strictEqual(
    fs.existsSync(path.join(REPO_ROOT, 'tests', 'lahoreSiteSetup.test.js')),
    false,
    'tests/lahoreSiteSetup.test.js must be archived out of active tests/'
  );
});

for (const scriptFile of REMAINING_STUBS) {
  const stubPath = path.join(REPO_ROOT, 'scripts', scriptFile);
  run(`${scriptFile} remains a safe deprecation stub with zero credentials`, () => {
    assert.ok(fs.existsSync(stubPath), `Missing stub: ${stubPath}`);
    const content = fs.readFileSync(stubPath, 'utf8');
    assert.ok(/DEPRECATION STUB/i.test(content), 'Missing DEPRECATION STUB header');
    assert.ok(content.includes('process.exit(2)'), 'Must exit with code 2');
    assert.ok(!content.includes('supabase.createClient'), 'Must not instantiate Supabase client');
    assert.ok(!/process\.env\.SUPABASE_SERVICE_ROLE_KEY/i.test(content), 'Must not reference service role key');
    assert.ok(!/https:\/\/[a-z0-9]+\.supabase\.co/i.test(content), 'Must not contain hardcoded Supabase URLs');

    const res = spawnSync(process.execPath, [stubPath], { encoding: 'utf8' });
    assert.strictEqual(res.status, 2, `Expected exit code 2, got ${res.status}`);
    assert.ok(/DEPRECATION NOTICE/i.test(res.stderr || ''), 'Expected DEPRECATION NOTICE in stderr');
  });
}

run('Historical archived files under tools/archive/ (including lahore-site-setup.js and lahoreSiteSetup.test.js) are intact and non-empty', () => {
  const allArchived = [];
  function collect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else allArchived.push(full);
    }
  }
  const archiveRoot = path.join(REPO_ROOT, 'tools', 'archive');
  collect(archiveRoot);
  assert.strictEqual(allArchived.length, 29, `Expected 29 archived files (27 original + lahore-site-setup.js + lahoreSiteSetup.test.js), found ${allArchived.length}`);
  assert.ok(
    fs.existsSync(path.join(archiveRoot, 'scripts', 'lahore-site-setup.js')),
    'tools/archive/scripts/lahore-site-setup.js must exist'
  );
  assert.ok(
    fs.existsSync(path.join(archiveRoot, 'tests', 'lahoreSiteSetup.test.js')),
    'tools/archive/tests/lahoreSiteSetup.test.js must exist'
  );
  for (const f of allArchived) {
    assert.ok(fs.statSync(f).size > 0, `Archived file is empty: ${f}`);
  }
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
