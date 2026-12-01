'use strict';

/**
 * Lahore Supabase destination guards — reject Peshawar/Branch 1 targets; never require live cloud.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.resolve(__dirname, '..');
const {
  assertSafeLahoreSupabaseTarget,
  extractSupabaseProjectRef,
  resolveCloudLaunchEnv,
  FORBIDDEN_PESHAWAR_PROJECT_REFS,
  maskUrl,
  redactDbUrl,
  isPlaceholder,
} = require(path.join(root, 'scripts', 'lahore-supabase-env'));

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

console.log('🧪 Lahore Supabase destination tests\n');

run('known Peshawar project ref is listed', () => {
  assert.ok(FORBIDDEN_PESHAWAR_PROJECT_REFS.includes('gyfhbulsjpzbretqykjy'));
});

run('extractSupabaseProjectRef from API URL', () => {
  assert.strictEqual(
    extractSupabaseProjectRef('https://gyfhbulsjpzbretqykjy.supabase.co'),
    'gyfhbulsjpzbretqykjy'
  );
});

run('rejects known Peshawar SUPABASE_URL', () => {
  let threw = false;
  try {
    assertSafeLahoreSupabaseTarget({
      SUPABASE_URL: 'https://gyfhbulsjpzbretqykjy.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
    });
  } catch (e) {
    threw = true;
    assert.strictEqual(e.code, 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE');
  }
  assert.ok(threw);
});

run('rejects Peshawar pooler DB URL', () => {
  let threw = false;
  try {
    assertSafeLahoreSupabaseTarget({
      SUPABASE_DB_URL:
        'postgresql://postgres.gyfhbulsjpzbretqykjy:secret@aws-0-eu-west-2.pooler.supabase.com:5432/postgres',
    });
  } catch (e) {
    threw = true;
    assert.strictEqual(e.code, 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE');
  }
  assert.ok(threw);
});

run('rejects Branch 1 local DB URL port 5433', () => {
  let threw = false;
  try {
    assertSafeLahoreSupabaseTarget({
      SUPABASE_DB_URL: 'postgresql://qms:x@127.0.0.1:5433/hospital_qms',
    });
  } catch (e) {
    threw = true;
    assert.ok(e.code === 'QMS_LAHORE_FORBIDDEN_BRANCH1_DB' || /Branch 1/i.test(e.message));
  }
  assert.ok(threw);
});

run('rejects Peshawar local DB port 5434', () => {
  let threw = false;
  try {
    assertSafeLahoreSupabaseTarget({
      SUPABASE_DB_URL: 'postgresql://qms:x@127.0.0.1:5434/hospital_qms_peshawar_dev',
    });
  } catch (e) {
    threw = true;
    assert.ok(
      e.code === 'QMS_LAHORE_FORBIDDEN_PESHAWAR_DB' ||
        e.code === 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE' ||
        /Peshawar/i.test(e.message)
    );
  }
  assert.ok(threw);
});

run('accepts empty/placeholder Lahore env without throwing', () => {
  assertSafeLahoreSupabaseTarget({
    SUPABASE_URL: '',
    SUPABASE_DB_URL: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
  });
});

run('accepts placeholder Lahore example URL without treating as provisioned', () => {
  assertSafeLahoreSupabaseTarget({
    SUPABASE_URL: 'https://YOUR_LAHORE_PROJECT_REF.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'YOUR_SERVICE_ROLE_SECRET_KEY',
  });
  assert.ok(isPlaceholder('https://YOUR_LAHORE_PROJECT_REF.supabase.co'));
});

run('resolveCloudLaunchEnv forces pause + empty keys for Peshawar URL', () => {
  const out = resolveCloudLaunchEnv({
    SUPABASE_URL: 'https://gyfhbulsjpzbretqykjy.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'eyJtest',
    QMS_DISABLE_CLOUD_SYNC: '0',
  });
  assert.strictEqual(out.QMS_DISABLE_CLOUD_SYNC, '1');
  assert.strictEqual(out.SUPABASE_SERVICE_ROLE_KEY, '');
  assert.strictEqual(out.provisioned, false);
  assert.ok(out.forbiddenTarget);
});

run('maskUrl and redactDbUrl never echo secrets', () => {
  const masked = maskUrl('https://abc.supabase.co');
  const redacted = redactDbUrl('postgresql://postgres:SuperSecretPass@db.abc.supabase.co:5432/postgres');
  assert.ok(!/SuperSecretPass/.test(redacted));
  assert.ok(redacted.includes(':***@'));
  assert.strictEqual(masked, 'https://abc.supabase.co');
});

run('npm scripts include lahore supabase migrate/connect', () => {
  const pkg = require(path.join(root, 'package.json'));
  assert.ok(pkg.scripts['lahore:supabase:migrate']);
  assert.ok(pkg.scripts['lahore:supabase:connect']);
  assert.ok(pkg.scripts['lahore:supabase:status']);
  assert.ok(pkg.scripts['lahore:supabase:init']);
});

run('installer files exclude quarantined runtime and SECRET_BACKUP', () => {
  const pkg = require(path.join(root, 'package.json'));
  const files = pkg.build.files.join('\n');
  assert.ok(files.includes('!.peshawar-dev.COPIED_FROM_BRANCH2_DO_NOT_USE'));
  assert.ok(files.includes('!**/*.SECRET_BACKUP_LOCAL_ONLY'));
  assert.ok(files.includes('!.lahore-dev'));
  const clientYml = fs.readFileSync(path.join(root, 'electron-builder.client.yml'), 'utf8');
  assert.ok(clientYml.includes('SECRET_BACKUP_LOCAL_ONLY'));
  assert.ok(clientYml.includes('.lahore-dev'));
});

run('active Lahore supabase.env keeps sync paused and empty secrets', () => {
  const text = fs.readFileSync(path.join(root, '.lahore-dev', 'runtime', 'supabase.env'), 'utf8');
  assert.ok(/QMS_DISABLE_CLOUD_SYNC=1/.test(text));
  assert.ok(!/gyfhbulsjpzbretqykjy/.test(text));
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
