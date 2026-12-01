'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');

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

console.log('🧪 Lahore site setup workflow tests\n');

run('project path is HITZQMS_IBCC_LAHORE (verified spelling)', () => {
  const leaf = path.basename(root);
  assert.ok(/HITZQMS_IBCC_LAHORE/i.test(leaf), `unexpected folder: ${leaf}`);
  assert.ok(!/^HITQMS_/i.test(leaf) || /HITZQMS_/i.test(leaf));
  assert.ok(/lahore/i.test(leaf));
  assert.ok(!/peshawar/i.test(leaf));
});

run('bat wrappers removed; in-app setup + automation helper remain', () => {
  assert.ok(!fs.existsSync(path.join(root, 'SETUP_LAHORE.bat')), 'SETUP_LAHORE.bat must not exist');
  assert.ok(!fs.existsSync(path.join(root, 'scripts', 'setup-lahore-site.ps1')));
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'lahore-site-setup.js')));
  assert.ok(fs.existsSync(path.join(root, 'frontend', 'src', 'components', 'InitialSetup.js')));
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'lahore-build-v2.js')));
});

run('offline-only server setup succeeds without secrets', () => {
  const answers = path.join(os.tmpdir(), `lahore-setup-test-${Date.now()}.json`);
  fs.writeFileSync(
    answers,
    JSON.stringify({
      role: 'server',
      hospitalName: 'IBCC Lahore Test Site',
      offlineOnly: true,
      skipInitDb: true,
    }),
    'utf8'
  );
  try {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'lahore-site-setup.js'), '--from-file', answers], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    assert.ok(!/eyJ|SERVICE_ROLE|password=/i.test(r.stdout || ''), 'must not print secrets');
    assert.ok(/Site setup complete/i.test(r.stdout || ''));
    const cfg = JSON.parse(
      fs.readFileSync(path.join(root, '.lahore-dev', 'electron-user-data', 'qms-config.json'), 'utf8')
    );
    assert.strictEqual(cfg.hospitalName, 'IBCC Lahore Test Site');
    assert.strictEqual(cfg.installationMode, 'server');
  } finally {
    try {
      fs.unlinkSync(answers);
    } catch (_) {}
  }
});

run('rejects Peshawar Supabase answers file', () => {
  const answers = path.join(os.tmpdir(), `lahore-setup-peshawar-${Date.now()}.json`);
  fs.writeFileSync(
    answers,
    JSON.stringify({
      role: 'server',
      hospitalName: 'Should Fail',
      offlineOnly: false,
      skipInitDb: true,
      supabaseUrl: 'https://gyfhbulsjpzbretqykjy.supabase.co',
      supabaseAnonKey: 'anon',
      supabaseServiceRoleKey: 'service',
      supabaseDbUrl: 'postgresql://postgres.gyfhbulsjpzbretqykjy:x@host:5432/postgres',
    }),
    'utf8'
  );
  try {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'lahore-site-setup.js'), '--from-file', answers], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.notStrictEqual(r.status, 0);
    const out = `${r.stdout || ''}\n${r.stderr || ''}`;
    assert.ok(/Peshawar|FORBIDDEN/i.test(out));
    assert.ok(!/postgres\.gyfhbulsjpzbretqykjy:x@/i.test(out), 'must not echo DB password/url secret');
  } finally {
    try {
      fs.unlinkSync(answers);
    } catch (_) {}
  }
});

run('client setup writes Lahore ProgramData marker', () => {
  const answers = path.join(os.tmpdir(), `lahore-setup-client-${Date.now()}.json`);
  fs.writeFileSync(
    answers,
    JSON.stringify({
      role: 'client',
      hospitalName: 'IBCC Lahore Branch',
      serverHost: '192.168.50.20',
      serverPort: '5200',
    }),
    'utf8'
  );
  try {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'lahore-site-setup.js'), '--from-file', answers], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    const pd = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS-IBCC-Lahore');
    assert.ok(fs.existsSync(path.join(pd, 'installation-mode.txt')));
    assert.strictEqual(fs.readFileSync(path.join(pd, 'installation-mode.txt'), 'utf8').trim(), 'client');
    const cfg = JSON.parse(fs.readFileSync(path.join(pd, 'qms-config.json'), 'utf8'));
    assert.strictEqual(cfg.serverHost, '192.168.50.20');
    assert.strictEqual(cfg.serverPort, 5200);
    assert.strictEqual(cfg.installationMode, 'client');
  } finally {
    try {
      fs.unlinkSync(answers);
    } catch (_) {}
  }
});

run('package scripts expose Lahore start/build/test entries', () => {
  const pkg = require(path.join(root, 'package.json'));
  assert.ok(!pkg.scripts['setup:lahore'], 'setup:lahore bat wrapper script must be removed');
  assert.strictEqual(pkg.scripts.start, 'node scripts/launch-lahore-dev.js');
  assert.ok(pkg.scripts['dist:lahore']);
  assert.ok(pkg.scripts['test:lahore-setup']);
  assert.strictEqual(pkg.qmsBranch, 'ibcc-lahore');
  assert.strictEqual(pkg.build.appId, 'com.hitzqms.ibcc.lahore');
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
