/**
 * Static contracts for role-aware install modes and upgrade safety.
 * Does NOT touch C:\ProgramData\HospitalQMS or any live database.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function run(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (e) {
    console.error(`FAIL  ${name}\n      ${e.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;
const check = (n, f) => { if (run(n, f)) passed++; else failed++; };

check('customInit detects pgdata/runtime without hard fresh-PC abort', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('QmsHasPgData'));
  assert.ok(nsh.includes('pgdata\\PG_VERSION'));
  assert.ok(nsh.includes('qms-runtime.json'));
  assert.ok(!/peshawar_existing_qms:[\s\S]{0,200}Abort/.test(nsh.replace(/\r/g, '')));
  assert.ok(!nsh.includes('This IBCC Peshawar installer is for a fresh PC'));
});

check('install modes include fresh/upgrade/workstation/repair/combined', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  for (const a of ['fresh_server', 'upgrade_server', 'workstation', 'repair_server', 'repair_workstation']) {
    assert.ok(nsh.includes(a), `missing action ${a}`);
  }
  assert.ok(nsh.includes('QmsLocalWorkstation'));
  assert.ok(nsh.includes('Main Server + Local Workstation'));
});

check('workstation blocked when pgdata present; fresh blocked when pgdata present', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('Refusing Workstation install'));
  assert.ok(nsh.includes('Refusing Fresh Main Server'));
  // Remote workstation conversion remains blocked; Combined Main Server + Local Workstation is the supported same-PC path.
  assert.ok(
    nsh.includes('Installing remote Workstation mode here is blocked')
    || nsh.includes('converting this computer from Main Server to Workstation is not supported')
  );
  assert.ok(nsh.includes('Main Server + Local Workstation'));
});

check('upgrade path requires confirmation and runs backup script', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('Continue with safe upgrade?'));
  assert.ok(fs.existsSync(path.join(root, 'installer/postgresql/backup-before-upgrade.ps1')));
  const orch = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(orch.includes('backup-before-upgrade.ps1'), 'V2 orchestrator must invoke backup-before-upgrade.ps1');
});

check('backup script is non-destructive', () => {
  const ps1 = read('installer/postgresql/backup-before-upgrade.ps1');
  assert.ok(ps1.includes('Never deletes sources') || ps1.includes('never deleted'));
  assert.ok(ps1.includes('Copy-Item'));
  assert.ok(!/\bRemove-Item\b[\s\S]{0,80}ProgramData\\HospitalQMS\\pgdata/i.test(ps1));
  assert.ok(!ps1.includes('DROP DATABASE'));
  assert.ok(ps1.includes('BACKUP_OK'));
});

check('uninstall preserves pgdata and credentials', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(
    nsh.includes('DATA DIRECTORY PRESERVED') ||
    nsh.includes('Data directory and credentials preserved') ||
    nsh.includes('Data directory, credentials, and vault preserved')
  );
  assert.ok(nsh.includes('Do not delete pgdata, credentials, qms-runtime') || nsh.includes('Do not delete pgdata, credentials, qms-runtime, or backups'));
  assert.ok(!/RMDir.*pgdata/i.test(nsh));
  assert.ok(!/Delete.*credentials\.json/i.test(nsh));
});

check('install-pg.ps1 still preserves existing cluster credentials', () => {
  const ps1 = read('installer/postgresql/install-pg.ps1');
  assert.ok(ps1.includes('Preserving existing database credentials'));
  assert.ok(ps1.includes('isExistingCluster'));
  assert.ok(ps1.includes('Automatic fresh-database initialization has been blocked'));
});

check('backup script dry-run against isolated temp dir', () => {
  const os = require('os');
  const { spawnSync } = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-backup-test-'));
  const fakePd = path.join(tmp, 'HospitalQMS');
  fs.mkdirSync(fakePd, { recursive: true });
  fs.writeFileSync(path.join(fakePd, 'qms-runtime.json'), JSON.stringify({ role: 'server', serverPort: 5100 }), 'utf8');
  fs.writeFileSync(path.join(fakePd, 'installation-mode.txt'), 'server', 'utf8');
  const backupRoot = path.join(tmp, 'backups', 'run1');
  const script = path.join(root, 'installer/postgresql/backup-before-upgrade.ps1');
  const r = spawnSync('powershell.exe', [
    '-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive',
    '-File', script,
    '-ProgramDataDir', fakePd,
    '-BackupRoot', backupRoot,
    '-SkipPgDump',
    '-InstallerVersion', '2.0.0'
  ], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  assert.ok(fs.existsSync(path.join(backupRoot, 'qms-runtime.json')));
  assert.ok(fs.existsSync(path.join(backupRoot, 'manifest.json')));
  // Original untouched
  assert.ok(fs.existsSync(path.join(fakePd, 'qms-runtime.json')));
});

console.log('');
console.log(`Upgrade safety checks: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
