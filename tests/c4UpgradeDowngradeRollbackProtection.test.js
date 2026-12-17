'use strict';

/**
 * C-4 Phase 3B: Installer, Downgrade, Backup & Rollback Protection Test Suite
 *
 * Executes live against an isolated disposable PostgreSQL 15.x cluster and temp
 * ProgramData/InstallDir/BackupDir paths in os.tmpdir(). Never touches production,
 * C:\ProgramData\HitzQMS, remote migrations, or Portal files.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const { Pool } = require(path.join(root, 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(root, 'backend', 'db', 'migrator'));
const {
  createAndVerifyPreResetBackup,
  verifyBackupFile,
  restorePreResetBackup,
  calculateChecksum
} = require(path.join(root, 'backend', 'utils', 'backupHelper'));

const PG_BIN_DIR = path.join(root, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');
const MIGRATIONS_DIR = path.join(root, 'backend', 'db', 'migrations');

const RESOLVE_VER_SCRIPT = path.join(root, 'installer', 'nsis', 'resolve-installed-version.ps1');
const ORCHESTRATOR_SCRIPT = path.join(root, 'installer', 'nsis', 'install-orchestrator.ps1');
const BACKUP_SCRIPT = path.join(root, 'installer', 'postgresql', 'backup-before-upgrade.ps1');
const RESTORE_SCRIPT = path.join(root, 'installer', 'postgresql', 'restore-verified-backup.ps1');
const APPLY_UPDATE_SCRIPT = path.join(root, 'installer', 'update_package', 'apply_update.ps1');
const ROLLBACK_UPDATE_SCRIPT = path.join(root, 'installer', 'update_package', 'rollback_update.ps1');

const APP_USER = 'qms_app';
const APP_PASS = 'qms_phase3b_app_pass';
const SU_PASS = 'qms_phase3b_su_pass';
const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function md5Str(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function listForwardMigrations() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
    .sort();
}

function runPs(scriptPath, args = [], extraEnv = {}) {
  return spawnSync(
    'powershell.exe',
    ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive', '-File', scriptPath, ...args],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ...extraEnv }
    }
  );
}

function createMigrationSliceDir(tmpRoot, label, maxNum) {
  const dir = path.join(tmpRoot, `migs_${label}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of listForwardMigrations()) {
    const m = f.match(/^(\d+)_/);
    const n = m ? parseInt(m[1], 10) : 0;
    if (n <= maxNum) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    }
  }
  return dir;
}

async function startDisposableCluster() {
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-phase3b-pg-'));
  const pgDataDir = path.join(tmpDir, 'pgdata');

  execFileSync(
    INITDB_EXE,
    ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'],
    { stdio: 'pipe', windowsHide: true }
  );

  // Use md5/scram-sha-256 auth on localhost so wrong superuser password tests ACTUALLY fail auth!
  execFileSync(
    PG_CTL_EXE,
    ['-D', pgDataDir, '-l', path.join(tmpDir, 'pg.log'), '-o', `-p ${port} -k "${tmpDir}" -h 127.0.0.1`, 'start'],
    { stdio: 'ignore', windowsHide: true }
  );

  const runPsql = (sql, db = 'postgres') => execFileSync(
    PSQL_EXE,
    ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { stdio: 'pipe', windowsHide: true, env: { ...process.env, PGPASSWORD: SU_PASS } }
  );

  runPsql(`ALTER ROLE postgres WITH PASSWORD '${SU_PASS}';`);
  runPsql(`CREATE ROLE ${APP_USER} LOGIN PASSWORD '${APP_PASS}';`);

  // Switch pg_hba.conf to scram-sha-256/md5 for TCP 127.0.0.1 and reload so passwords are enforced!
  const hbaPath = path.join(pgDataDir, 'pg_hba.conf');
  fs.writeFileSync(
    hbaPath,
    'host all all 127.0.0.1/32 md5\nhost all all ::1/128 md5\n',
    'utf8'
  );
  execFileSync(PG_CTL_EXE, ['-D', pgDataDir, 'reload'], { stdio: 'ignore', windowsHide: true });

  const stop = () => {
    try {
      execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore', windowsHide: true });
    } catch (_) {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  };

  return { port, tmpDir, pgDataDir, runPsql, stop };
}

async function buildTemplates(cluster) {
  // Build tpl_053 (pre-054) and tpl_055 (full post-055) under real install ownership (qms_app + 047 superuser)
  const db053 = 'tpl_053';
  cluster.runPsql(`CREATE DATABASE ${db053} OWNER ${APP_USER};`);
  cluster.runPsql(`GRANT USAGE, CREATE ON SCHEMA public TO ${APP_USER};`, db053);

  const super53 = new Pool({ host: '127.0.0.1', port: cluster.port, database: db053, user: 'postgres', password: SU_PASS });
  const app53 = new Pool({ host: '127.0.0.1', port: cluster.port, database: db053, user: APP_USER, password: APP_PASS });
  try {
    await app53.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        checksum TEXT
      );
    `);
    for (const f of listForwardMigrations().filter((x) => x < '054_')) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
      const pool = f.startsWith('047_') ? super53 : app53;
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [f, md5Str(sql)]);
        await c.query('COMMIT');
      } catch (e) {
        try { await c.query('ROLLBACK'); } catch (_) {}
        throw new Error(`Template ${db053} failed on ${f}: ${e.message}`);
      } finally {
        c.release();
      }
    }
    const { rows: [hosp] } = await app53.query(`INSERT INTO public.hospitals (name, code) VALUES ('Phase3B Hospital', 'P3B') RETURNING id`);
    const { rows: [dept] } = await app53.query(
      `INSERT INTO public.departments (hospital_id, name, code, prefix, active) VALUES ($1, 'General OPD', 'OPD', 'A', TRUE) RETURNING id`,
      [hosp.id]
    );
    await app53.query(
      `INSERT INTO public.counters (hospital_id, department_id, name, counter_number, enabled, status) VALUES ($1, $2, 'Counter 1', 1, TRUE, 'active')`,
      [hosp.id, dept.id]
    );
    await app53.query(`SELECT id FROM public.fn_generate_ticket($1::uuid, 'Baseline Patient', NULL, 'normal')`, [dept.id]);
    // Backdate baseline outbox synced_at to strictly before 054 apply (simulates pre-054 synced history)
    await app53.query(`UPDATE public.sync_outbox SET synced_at = NOW() - interval '2 hours', created_at = NOW() - interval '2 hours'`);
  } finally {
    await app53.end();
    await super53.end();
  }

  const db055 = 'tpl_055';
  cluster.runPsql(`CREATE DATABASE ${db055} OWNER ${APP_USER} TEMPLATE ${db053};`);
  const app55 = new Pool({ host: '127.0.0.1', port: cluster.port, database: db055, user: APP_USER, password: APP_PASS });
  try {
    const res = await new Migrator(app55, MIGRATIONS_DIR, { logger: silentLogger }).migrate();
    assert.strictEqual(res.errors.length, 0, `Template ${db055} failed: ${JSON.stringify(res.errors)}`);
  } finally {
    await app55.end();
  }

  return { db053, db055 };
}

function cloneDb(cluster, templateDb, newDbName) {
  cluster.runPsql(`CREATE DATABASE ${newDbName} OWNER ${APP_USER} TEMPLATE ${templateDb};`);
  return {
    dbName: newDbName,
    appCfg: { host: '127.0.0.1', port: cluster.port, database: newDbName, user: APP_USER, password: APP_PASS },
    superCfg: { host: '127.0.0.1', port: cluster.port, database: newDbName, user: 'postgres', password: SU_PASS }
  };
}

function seedIsolatedProgramData(baseDir, { port, dbName, highestMigNum = null, highestMigFile = null, includePgDataMarker = true, superuserPass = SU_PASS } = {}) {
  const pd = path.join(baseDir, 'ProgramData');
  fs.mkdirSync(pd, { recursive: true });
  if (includePgDataMarker) {
    fs.mkdirSync(path.join(pd, 'pgdata'), { recursive: true });
    fs.writeFileSync(path.join(pd, 'pgdata', 'PG_VERSION'), '15\n', 'utf8');
  }
  fs.mkdirSync(path.join(pd, 'vault'), { recursive: true });
  const vaultFile = path.join(pd, 'vault', 'branch_installation.dpapi');
  fs.writeFileSync(vaultFile, 'DPAPI-PROTECTED-TEST-BLOB-DO-NOT-MUTATE', 'utf8');
  fs.writeFileSync(path.join(pd, '.env'), 'QMS_BRANCH_TEST=1\n', 'utf8');
  fs.writeFileSync(path.join(pd, 'installation-mode.txt'), 'server', 'utf8');
  fs.writeFileSync(
    path.join(pd, 'credentials.json'),
    JSON.stringify({ host: '127.0.0.1', port, database: dbName, user: APP_USER, password: APP_PASS }, null, 2),
    'utf8'
  );
  if (superuserPass !== null) {
    fs.writeFileSync(
      path.join(pd, 'pg-credentials.json'),
      JSON.stringify({ superuserPassword: superuserPass }, null, 2),
      'utf8'
    );
  }
  const rt = { role: 'server', installationMode: 'server', version: '2.0.0', databasePort: port };
  if (highestMigNum !== null) rt.highestAppliedMigrationNumber = highestMigNum;
  if (highestMigFile !== null) rt.highestAppliedMigration = highestMigFile;
  fs.writeFileSync(path.join(pd, 'qms-runtime.json'), JSON.stringify(rt, null, 2), 'utf8');
  return { pd, vaultFile, vaultSha: sha256File(vaultFile) };
}

async function runTests() {
  const passed = [];
  const failed = [];

  async function test(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      const ms = Date.now() - t0;
      console.log(`  ✅ PASS (${ms} ms): ${name}`);
      passed.push({ name, ms });
    } catch (err) {
      const ms = Date.now() - t0;
      console.error(`  ❌ FAIL (${ms} ms): ${name}\n     ${err.stack || err.message}`);
      failed.push({ name, error: err.message });
    }
  }

  console.log('\n🧪 C-4 Phase 3B: Installer, Downgrade, Backup & Rollback Protection Suite');
  console.log('   Starting isolated disposable PostgreSQL 15.x cluster...');
  const cluster = await startDisposableCluster();
  try {
    const { db053, db055 } = await buildTemplates(cluster);
    const migs053Dir = createMigrationSliceDir(cluster.tmpDir, '053', 53);
    console.log(`   Templates ${db053} & ${db055} ready (MD5 auth enforced, qms_app ownership).\n`);

    // ------------------------------------------------------------------------
    // Test 1: Backend Migrator rejects older binary against newer DB schema
    // ------------------------------------------------------------------------
    await test('1. Backend Migrator rejects older binary (001..053) against Migration 055 DB', async () => {
      const { appCfg } = cloneDb(cluster, db055, 'db_3b_01_backend');
      const pool = new Pool(appCfg);
      try {
        const oldMigrator = new Migrator(pool, migs053Dir, { logger: silentLogger });
        const status = await oldMigrator.getStatus();
        assert.strictEqual(status.isCompatible, false);
        assert.strictEqual(status.highestAppliedNumber, 55);
        assert.strictEqual(status.highestSupportedNumber, 53);
        assert.ok(status.unknownApplied.includes('054_sync_outbox_aggregate_sequence.sql'));
        assert.ok(status.unknownApplied.includes('055_sync_watermark_reconciliation.sql'));

        const res = await oldMigrator.migrate();
        assert.strictEqual(res.fatalCode, 'UNSUPPORTED_NEWER_MIGRATIONS');
        assert.strictEqual(res.applied.length, 0);
        assert.strictEqual(res.highestAppliedNumber, 55);
        assert.strictEqual(res.highestSupportedNumber, 53);
        assert.strictEqual(res.errors[0].fatal, true);
      } finally {
        await pool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 2: NSIS resolve-installed-version.ps1 schema-aware downgrade guard
    // ------------------------------------------------------------------------
    await test('2. NSIS resolve-installed-version.ps1 blocks schema downgrades (live PG + offline marker)', async () => {
      const { dbName } = cloneDb(cluster, db055, 'db_3b_02_nsis_resolver');
      const workDir = fs.mkdtempSync(path.join(cluster.tmpDir, 't02-'));
      const { pd } = seedIsolatedProgramData(workDir, { port: cluster.port, dbName });

      // 2A: Live PostgreSQL has 055; older installer supports max 53 (even with same app version 2.0.0 & no registry entry)
      const rLive = runPs(RESOLVE_VER_SCRIPT, [
        '-InstallerVersion', '2.0.0',
        '-MaxSupportedMigration', '53',
        '-PgBinDir', PG_BIN_DIR,
        '-ProgramDataDir', pd,
        '-RuntimePath', path.join(pd, 'qms-runtime.json'),
        '-CredentialsPath', path.join(pd, 'credentials.json'),
        '-AppId', 'com.hitzqms.nonexistent.test'
      ]);
      assert.strictEqual(rLive.status, 0, rLive.stderr);
      const outLive = rLive.stdout.trim();
      assert.ok(outLive.startsWith('SCHEMA_INCOMPATIBLE|55|055_sync_watermark_reconciliation.sql|53|postgresql:schema_migrations'),
        `Expected live SCHEMA_INCOMPATIBLE, got: ${outLive}`);

      // 2B: Compatible installer (-MaxSupportedMigration 55) is NOT blocked
      const rCompat = runPs(RESOLVE_VER_SCRIPT, [
        '-InstallerVersion', '2.0.0',
        '-MaxSupportedMigration', '55',
        '-PgBinDir', PG_BIN_DIR,
        '-ProgramDataDir', pd,
        '-RuntimePath', path.join(pd, 'qms-runtime.json'),
        '-CredentialsPath', path.join(pd, 'credentials.json'),
        '-AppId', 'com.hitzqms.nonexistent.test'
      ]);
      assert.strictEqual(rCompat.status, 0, rCompat.stderr);
      assert.ok(!rCompat.stdout.trim().startsWith('SCHEMA_INCOMPATIBLE'), `Compatible build must not be blocked: ${rCompat.stdout}`);

      // 2C: PG unreachable/stopped, but pgdata\PG_VERSION + qms-runtime.json marker says #55 -> STILL blocked!
      const workOffline = fs.mkdtempSync(path.join(cluster.tmpDir, 't02-off-'));
      const { pd: pdOff } = seedIsolatedProgramData(workOffline, {
        port: 1, // unreachable
        dbName,
        highestMigNum: 55,
        highestMigFile: '055_sync_watermark_reconciliation.sql',
        includePgDataMarker: true
      });
      const rOff = runPs(RESOLVE_VER_SCRIPT, [
        '-InstallerVersion', '2.0.0',
        '-MaxSupportedMigration', '53',
        '-PgBinDir', PG_BIN_DIR,
        '-ProgramDataDir', pdOff,
        '-RuntimePath', path.join(pdOff, 'qms-runtime.json'),
        '-CredentialsPath', path.join(pdOff, 'credentials.json'),
        '-AppId', 'com.hitzqms.nonexistent.test'
      ]);
      assert.strictEqual(rOff.status, 0, rOff.stderr);
      assert.ok(rOff.stdout.trim().startsWith('SCHEMA_INCOMPATIBLE|55|055_sync_watermark_reconciliation.sql|53|runtime-json+pgdata'),
        `Expected offline pgdata+runtime SCHEMA_INCOMPATIBLE, got: ${rOff.stdout}`);

      // 2D: Stale qms-runtime.json WITHOUT pgdata\PG_VERSION must NOT falsely block clean install
      const workStale = fs.mkdtempSync(path.join(cluster.tmpDir, 't02-stale-'));
      const { pd: pdStale } = seedIsolatedProgramData(workStale, {
        port: 1,
        dbName,
        highestMigNum: 55,
        highestMigFile: '055_sync_watermark_reconciliation.sql',
        includePgDataMarker: false
      });
      const rStale = runPs(RESOLVE_VER_SCRIPT, [
        '-InstallerVersion', '2.0.0',
        '-MaxSupportedMigration', '53',
        '-PgBinDir', PG_BIN_DIR,
        '-ProgramDataDir', pdStale,
        '-RuntimePath', path.join(pdStale, 'qms-runtime.json'),
        '-CredentialsPath', path.join(pdStale, 'credentials.json'),
        '-AppId', 'com.hitzqms.nonexistent.test'
      ]);
      assert.strictEqual(rStale.status, 0, rStale.stderr);
      assert.ok(!rStale.stdout.trim().startsWith('SCHEMA_INCOMPATIBLE'), `Stale runtime without pgdata must not block: ${rStale.stdout}`);
    });

    // ------------------------------------------------------------------------
    // Test 3: install-orchestrator.ps1 refuses older MigrationsDir (exit 33)
    // ------------------------------------------------------------------------
    await test('3. install-orchestrator.ps1 refuses older build (001..053) against 055 DB with exit 33', async () => {
      const { dbName } = cloneDb(cluster, db055, 'db_3b_03_orch_downgrade');
      const workDir = fs.mkdtempSync(path.join(cluster.tmpDir, 't03-'));
      const installDir = path.join(workDir, 'InstallDir');
      fs.mkdirSync(installDir, { recursive: true });
      const { pd, vaultFile, vaultSha } = seedIsolatedProgramData(workDir, { port: cluster.port, dbName });

      const r = runPs(
        ORCHESTRATOR_SCRIPT,
        [
          '-InstallDir', installDir,
          '-InstallAction', 'upgrade_server',
          '-InstallRole', 'server',
          '-InstallerVersion', '2.0.0',
          '-PgBinDir', PG_BIN_DIR,
          '-MigrationsDir', migs053Dir,
          '-ProgramDataDir', pd
        ],
        { QMS_TEST_MODE: '1' }
      );
      assert.strictEqual(r.status, 33, `Expected orchestrator exit 33, got ${r.status}\nSTDOUT: ${r.stdout}\nSTDERR: ${r.stderr}`);
      assert.ok(r.stdout.includes('SCHEMA_DOWNGRADE_BLOCKED'), 'Expected SCHEMA_DOWNGRADE_BLOCKED in orchestrator output');
      assert.strictEqual(sha256File(vaultFile), vaultSha, 'Live DPAPI vault must remain untouched');
    });

    // ------------------------------------------------------------------------
    // Test 4: Companion updater (apply_update.ps1 & rollback_update.ps1) schema guards
    // ------------------------------------------------------------------------
    await test('4. apply_update.ps1 & rollback_update.ps1 reject schema-incompatible downgrade/rollback', async () => {
      const { dbName } = cloneDb(cluster, db055, 'db_3b_04_updater_ps1');
      const workDir = fs.mkdtempSync(path.join(cluster.tmpDir, 't04-'));
      const { pd } = seedIsolatedProgramData(workDir, { port: cluster.port, dbName });

      // Fake installed app dir with genuine baseline markers + psql symlink/copy path
      const fakeInstall = path.join(workDir, 'AppInstall');
      const appRoot = path.join(fakeInstall, 'resources', 'app');
      fs.mkdirSync(appRoot, { recursive: true });
      fs.mkdirSync(path.join(fakeInstall, 'resources', 'pgsql'), { recursive: true });
      fs.symlinkSync(PG_BIN_DIR, path.join(fakeInstall, 'resources', 'pgsql', 'bin'), 'junction');
      fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'hospital-qms', version: '2.0.0' }), 'utf8');
      fs.writeFileSync(path.join(appRoot, 'main.js'), '// Hospital-QMS main entry\n', 'utf8');
      const mainBefore = fs.readFileSync(path.join(appRoot, 'main.js'), 'utf8');

      // 4A: apply_update.ps1 with maxSupportedMigration=53 against live 055 DB MUST fail before mutation
      const pkgDir = path.join(workDir, 'UpdatePkg');
      fs.mkdirSync(path.join(pkgDir, 'payload'), { recursive: true });
      fs.copyFileSync(APPLY_UPDATE_SCRIPT, path.join(pkgDir, 'apply_update.ps1'));
      fs.writeFileSync(
        path.join(pkgDir, 'manifest.json'),
        JSON.stringify({
          packageName: 'old-update-test',
          targetVersion: '2.0.1',
          maxSupportedMigration: 53,
          supportedSourceVersions: ['2.0.0'],
          files: []
        }),
        'utf8'
      );
      const rApply = runPs(path.join(pkgDir, 'apply_update.ps1'), [
        '-InstallPath', fakeInstall,
        '-DataPath', pd,
        '-Role', 'Server',
        '-SkipProcessRestart'
      ]);
      assert.strictEqual(rApply.status, 1, `Expected apply_update exit 1, got ${rApply.status}`);
      assert.ok(rApply.stdout.includes('SCHEMA_DOWNGRADE_BLOCKED'), `Expected SCHEMA_DOWNGRADE_BLOCKED, got: ${rApply.stdout}`);
      assert.strictEqual(fs.readFileSync(path.join(appRoot, 'main.js'), 'utf8'), mainBefore, 'main.js must be untouched');

      // 4B: rollback_update.ps1 attempting to roll back binaries that added 054/055 MUST fail before mutation
      const rbBackupDir = path.join(pd, 'backups', 'pre-update-test');
      fs.mkdirSync(rbBackupDir, { recursive: true });
      fs.writeFileSync(path.join(rbBackupDir, 'main.js'), '// OLD-PRE-054-MAIN\n', 'utf8');
      fs.writeFileSync(
        path.join(rbBackupDir, 'backup-manifest.json'),
        JSON.stringify({
          timestamp: '20261215_000000',
          sourceVersion: '2.0.0',
          targetVersion: '2.1.0',
          role: 'Server',
          sourceHighestAppliedMigrationNumber: 53,
          backedUpFiles: [{ relative: 'main.js', hash: sha256File(path.join(rbBackupDir, 'main.js')).toUpperCase() }],
          addedFiles: [
            'backend/db/migrations/054_sync_outbox_aggregate_sequence.sql',
            'backend/db/migrations/055_sync_watermark_reconciliation.sql'
          ]
        }),
        'utf8'
      );
      const rRb = runPs(ROLLBACK_UPDATE_SCRIPT, [
        '-InstallPath', fakeInstall,
        '-DataPath', pd,
        '-BackupDir', rbBackupDir,
        '-Role', 'Server',
        '-SkipProcessRestart'
      ]);
      assert.strictEqual(rRb.status, 1, `Expected rollback_update exit 1, got ${rRb.status}`);
      assert.ok(rRb.stdout.includes('SCHEMA_ROLLBACK_BLOCKED'), `Expected SCHEMA_ROLLBACK_BLOCKED, got: ${rRb.stdout}`);
      assert.strictEqual(fs.readFileSync(path.join(appRoot, 'main.js'), 'utf8'), mainBefore, 'main.js must NOT be downgraded');
    });

    // ------------------------------------------------------------------------
    // Test 5: Rollback ordering enforcement (rollback_054 blocked while 055 present)
    // ------------------------------------------------------------------------
    await test('5. rollback_054 refused while Migration 055 remains applied (ledger OR objects); correct order succeeds', async () => {
      const { appCfg } = cloneDb(cluster, db055, 'db_3b_05_rb_order');
      const pool = new Pool(appCfg);
      const rb054 = fs.readFileSync(path.join(MIGRATIONS_DIR, 'rollback_054_sync_outbox_aggregate_sequence.sql'), 'utf8');
      const rb055 = fs.readFileSync(path.join(MIGRATIONS_DIR, 'rollback_055_sync_watermark_reconciliation.sql'), 'utf8');
      try {
        // 5A: rollback_054 while 055 is present -> MUST throw 2BP01 ROLLBACK_054_BLOCKED_DEPENDENCY
        await assert.rejects(
          () => pool.query(rb054),
          (err) => err && err.code === '2BP01' && /ROLLBACK_054_BLOCKED_DEPENDENCY/.test(err.message),
          'rollback_054 must fail with 2BP01 when Migration 055 is still applied'
        );

        // 5B: Even WITH break-glass GUC, rollback order guard is UNCONDITIONAL!
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SET LOCAL qms.allow_unsafe_post_sync_rollback = 'I_UNDERSTAND_CLOUD_SEQUENCE_RISK'`);
          await assert.rejects(
            () => c.query(rb054),
            (err) => err && err.code === '2BP01' && /ROLLBACK_054_BLOCKED_DEPENDENCY/.test(err.message),
            'Rollback order guard must NOT be bypassable even with break-glass GUC'
          );
          await c.query('ROLLBACK');
        } finally {
          c.release();
        }

        // 5C: Even if someone manually deleted 055 row from schema_migrations while 055 DB objects remain -> STILL blocked!
        await pool.query(`DELETE FROM schema_migrations WHERE filename = '055_sync_watermark_reconciliation.sql'`);
        await assert.rejects(
          () => pool.query(rb054),
          (err) => err && err.code === '2BP01' && /ROLLBACK_054_BLOCKED_DEPENDENCY/.test(err.message),
          'rollback_054 must detect remaining 055 DB objects even if ledger row was deleted'
        );

        // 5D: Correct order (rollback_055 first, then rollback_054 on unsynced DB) succeeds cleanly!
        await pool.query(rb055);
        await pool.query(rb054);
        const { rows: [chk] } = await pool.query(`SELECT to_regclass('public.sync_aggregate_sequences') AS seq_tbl`);
        assert.strictEqual(chk.seq_tbl, null);
      } finally {
        await pool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 6: Post-054 & Post-v2 cloud delivery rollback safeguards
    // ------------------------------------------------------------------------
    await test('6. rollback_055 rejects post-v2 activation; rollback_054 rejects post-054 delivered events (live & pruned)', async () => {
      const { appCfg } = cloneDb(cluster, db055, 'db_3b_06_post_sync_rb');
      const pool = new Pool(appCfg);
      const rb054 = fs.readFileSync(path.join(MIGRATIONS_DIR, 'rollback_054_sync_outbox_aggregate_sequence.sql'), 'utf8');
      const rb055 = fs.readFileSync(path.join(MIGRATIONS_DIR, 'rollback_055_sync_watermark_reconciliation.sql'), 'utf8');
      try {
        // 6A: Simulate v2 watermark reconciliation & protocol v2 activation
        const branchId = crypto.randomUUID();
        const installId = crypto.randomUUID();
        await pool.query(
          `UPDATE public.head_office_sync_progress
              SET sync_state = 'idle',
                  last_sync_at = NOW(),
                  last_delivered_outbox_id = 99,
                  watermarks_reconciled_at = NOW(),
                  watermarks_reconciled_branch_id = $1,
                  watermarks_reconciled_installation_id = $2,
                  sync_protocol_version = 2,
                  required_protocol_version = 2
            WHERE id = 1`,
          [branchId, installId]
        );

        // Create and deliver a post-054 ticket event
        const { rows: [dept] } = await pool.query(`SELECT id FROM public.departments LIMIT 1`);
        const { rows: [tkt] } = await pool.query(`SELECT id FROM public.fn_generate_ticket($1::uuid, 'Cloud Synced', NULL, 'normal')`, [dept.id]);
        await pool.query(`UPDATE public.sync_outbox SET synced_at = NOW() WHERE entity_id = $1`, [tkt.id]);

        // rollback_055 MUST reject post-v2 rollback!
        await assert.rejects(
          () => pool.query(rb055),
          (err) => err && err.code === '55000' && /ROLLBACK_055_BLOCKED_V2_ACTIVE/.test(err.message),
          'rollback_055 must block after v2 activation / watermark reconciliation'
        );

        // Authorized emergency rollback of 055 succeeds with explicit break-glass GUC
        const c1 = await pool.connect();
        try {
          await c1.query('BEGIN');
          await c1.query(`SET LOCAL qms.allow_unsafe_post_sync_rollback = 'I_UNDERSTAND_CLOUD_SEQUENCE_RISK'`);
          await c1.query(rb055);
          await c1.query('COMMIT');
        } finally {
          c1.release();
        }

        // Now 055 is gone, but post-054 event reached Head Office -> rollback_054 MUST block!
        await assert.rejects(
          () => pool.query(rb054),
          (err) => err && err.code === '55000' && /ROLLBACK_054_BLOCKED_CLOUD_SYNCED/.test(err.message),
          'rollback_054 must block when post-054 delivered outbox row exists'
        );

        // Even if delivered sync_outbox rows were already PRUNED, head_office_sync_progress.last_sync_at STILL blocks rollback_054!
        await pool.query(`DELETE FROM public.sync_outbox WHERE entity_id = $1`, [tkt.id]);
        await assert.rejects(
          () => pool.query(rb054),
          (err) => err && err.code === '55000' && /ROLLBACK_054_BLOCKED_CLOUD_SYNCED/.test(err.message),
          'rollback_054 must still block after delivered outbox rows are pruned (via head_office_sync_progress.last_sync_at)'
        );
      } finally {
        await pool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 7: Pre-upgrade backup verification & blocking on failure/partial
    // ------------------------------------------------------------------------
    await test('7. Pre-upgrade backup blocks upgrades on failure/partial dump unless explicitly authorized', async () => {
      const { dbName } = cloneDb(cluster, db055, 'db_3b_07_backup_gate');
      const workDir = fs.mkdtempSync(path.join(cluster.tmpDir, 't07-'));

      // 7A: Complete verified superuser backup succeeds (exit 0, verified=true, schema & fileSha256 recorded)
      const { pd: pdOk, vaultFile: vaultOk, vaultSha: vaultOkSha } = seedIsolatedProgramData(workDir, { port: cluster.port, dbName });
      const okBackupRoot = path.join(workDir, 'backup-ok');
      const rOk = runPs(BACKUP_SCRIPT, [
        '-ProgramDataDir', pdOk,
        '-BackupRoot', okBackupRoot,
        '-PgBinDir', PG_BIN_DIR,
        '-InstallerVersion', '2.0.0'
      ]);
      assert.strictEqual(rOk.status, 0, `Expected complete backup exit 0, got ${rOk.status}\n${rOk.stdout}\n${rOk.stderr}`);
      assert.ok(rOk.stdout.includes('BACKUP_OK|') && rOk.stdout.includes('verified=True'));
      const mOk = JSON.parse(fs.readFileSync(path.join(okBackupRoot, 'manifest.json'), 'utf8'));
      assert.strictEqual(mOk.verified, true);
      assert.strictEqual(mOk.backupCompleteness, 'complete');
      assert.strictEqual(mOk.dumpFooterVerified, true);
      assert.strictEqual(mOk.highestAppliedMigrationNumber, 55);
      assert.strictEqual(mOk.fileSha256['vault/branch_installation.dpapi'], vaultOkSha);
      assert.strictEqual(sha256File(vaultOk), vaultOkSha, 'Live DPAPI vault untouched');

      // 7B: Wrong superuser password -> partial dump excluding override tables -> MUST exit 13 (blocks upgrade!)
      const workPartial = fs.mkdtempSync(path.join(cluster.tmpDir, 't07-partial-'));
      const { pd: pdPartial } = seedIsolatedProgramData(workPartial, {
        port: cluster.port,
        dbName,
        superuserPass: 'WRONG_SUPERUSER_PASSWORD'
      });
      const partialBackupRoot = path.join(workPartial, 'backup-partial');
      const rPartial = runPs(BACKUP_SCRIPT, [
        '-ProgramDataDir', pdPartial,
        '-BackupRoot', partialBackupRoot,
        '-PgBinDir', PG_BIN_DIR,
        '-InstallerVersion', '2.0.0'
      ]);
      assert.strictEqual(rPartial.status, 13, `Partial backup MUST exit 13, got ${rPartial.status}\n${rPartial.stdout}`);
      assert.ok(rPartial.stdout.includes('BACKUP_FAILED|'));
      const mPartial = JSON.parse(fs.readFileSync(path.join(partialBackupRoot, 'manifest.json'), 'utf8'));
      assert.strictEqual(mPartial.verified, false);
      assert.strictEqual(mPartial.backupCompleteness, 'partial_excluding_superuser_override_tables');

      // 7C: Unreachable DB -> install-orchestrator.ps1 Stage 3 blocks upgrade with exit 13!
      const workFail = fs.mkdtempSync(path.join(cluster.tmpDir, 't07-orchfail-'));
      const fakeInst = path.join(workFail, 'InstallDir');
      fs.mkdirSync(path.join(fakeInst, 'installer', 'postgresql'), { recursive: true });
      fs.copyFileSync(BACKUP_SCRIPT, path.join(fakeInst, 'installer', 'postgresql', 'backup-before-upgrade.ps1'));
      const { pd: pdFail, vaultFile: vaultFail, vaultSha: vaultFailSha } = seedIsolatedProgramData(workFail, {
        port: 1, // unreachable PG -> pg_dump fails!
        dbName
      });
      const rOrchFail = runPs(
        ORCHESTRATOR_SCRIPT,
        [
          '-InstallDir', fakeInst,
          '-InstallAction', 'upgrade_server',
          '-InstallRole', 'server',
          '-InstallerVersion', '2.0.0',
          '-PgBinDir', PG_BIN_DIR,
          '-MigrationsDir', MIGRATIONS_DIR,
          '-ProgramDataDir', pdFail
        ],
        { QMS_TEST_MODE: '1' }
      );
      assert.strictEqual(rOrchFail.status, 13, `Expected orchestrator Stage 3 exit 13 on failed backup, got ${rOrchFail.status}\n${rOrchFail.stdout}`);
      assert.ok(rOrchFail.stdout.includes('PRE_UPGRADE_BACKUP_FAILED'), 'Expected PRE_UPGRADE_BACKUP_FAILED message');
      assert.strictEqual(sha256File(vaultFail), vaultFailSha, 'Live DPAPI vault untouched after blocked upgrade');

      // 7D: Explicit -AllowUnverifiedBackup override succeeds on backup-before-upgrade.ps1
      const overrideBackupRoot = path.join(workPartial, 'backup-override');
      const rOverride = runPs(BACKUP_SCRIPT, [
        '-ProgramDataDir', pdPartial,
        '-BackupRoot', overrideBackupRoot,
        '-PgBinDir', PG_BIN_DIR,
        '-InstallerVersion', '2.0.0',
        '-AllowUnverifiedBackup'
      ]);
      assert.strictEqual(rOverride.status, 0, `Explicit -AllowUnverifiedBackup must exit 0, got ${rOverride.status}`);
      assert.ok(rOverride.stdout.includes('BACKUP_OVERRIDE_ACCEPTED|'));
    });

    // ------------------------------------------------------------------------
    // Test 8: Safe verified restore procedure (restore-verified-backup.ps1)
    // ------------------------------------------------------------------------
    await test('8. restore-verified-backup.ps1 enforces SHA-256, footer, schema/build & v2 guards, staged verify & safe cutover', async () => {
      const { dbName: db055Name, appCfg: appCfg55 } = cloneDb(cluster, db055, 'db_3b_08_restore_live');
      const { dbName: db053Name } = cloneDb(cluster, db053, 'db_3b_08_old053');
      const workDir = fs.mkdtempSync(path.join(cluster.tmpDir, 't08-'));

      // Seed a recognizable live ticket before backup
      const livePool = new Pool(appCfg55);
      let preBackupTicketCount = 0;
      try {
        const { rows: [dept] } = await livePool.query(`SELECT id FROM public.departments LIMIT 1`);
        await livePool.query(`SELECT id FROM public.fn_generate_ticket($1::uuid, 'Pre-Backup VIP', NULL, 'priority')`, [dept.id]);
        const { rows: [cnt] } = await livePool.query(`SELECT COUNT(*)::int AS c FROM public.tickets`);
        preBackupTicketCount = cnt.c;
        assert.ok(preBackupTicketCount >= 2);
      } finally {
        await livePool.end();
      }

      const { pd, vaultFile, vaultSha } = seedIsolatedProgramData(workDir, { port: cluster.port, dbName: db055Name });
      const backup55Root = path.join(workDir, 'bak-055');
      const rBak55 = runPs(BACKUP_SCRIPT, [
        '-ProgramDataDir', pd, '-BackupRoot', backup55Root, '-PgBinDir', PG_BIN_DIR, '-InstallerVersion', '2.0.0'
      ]);
      assert.strictEqual(rBak55.status, 0, rBak55.stdout + rBak55.stderr);

      // 8A: Tampered dump SHA-256 -> rejected with exit 31
      const tamperedRoot = path.join(workDir, 'bak-tampered');
      fs.cpSync(backup55Root, tamperedRoot, { recursive: true });
      fs.appendFileSync(path.join(tamperedRoot, 'hospital_qms.pre-upgrade.sql'), '\n-- tampered\n');
      const rTamper = runPs(RESTORE_SCRIPT, [
        '-BackupRoot', tamperedRoot, '-PgBinDir', PG_BIN_DIR, '-ProgramDataDir', pd, '-MigrationsDir', MIGRATIONS_DIR, '-VerifyOnly'
      ]);
      assert.strictEqual(rTamper.status, 31, `Tampered dump must exit 31, got ${rTamper.status}\n${rTamper.stdout}`);
      assert.ok(rTamper.stdout.includes('RESTORE_FAILED_CHECKSUM_MISMATCH'));

      // 8B: Truncated dump (missing footer even with matching SHA-256) -> rejected with exit 31
      const truncRoot = path.join(workDir, 'bak-trunc');
      fs.cpSync(backup55Root, truncRoot, { recursive: true });
      const truncSqlPath = path.join(truncRoot, 'hospital_qms.pre-upgrade.sql');
      const stripped = fs.readFileSync(truncSqlPath, 'utf8').replace('-- PostgreSQL database dump complete', '-- truncated');
      fs.writeFileSync(truncSqlPath, stripped, 'utf8');
      const truncManifest = JSON.parse(fs.readFileSync(path.join(truncRoot, 'manifest.json'), 'utf8'));
      truncManifest.dumpSha256 = sha256File(truncSqlPath);
      truncManifest.fileSha256['hospital_qms.pre-upgrade.sql'] = truncManifest.dumpSha256;
      fs.writeFileSync(path.join(truncRoot, 'manifest.json'), JSON.stringify(truncManifest, null, 2), 'utf8');
      const rTrunc = runPs(RESTORE_SCRIPT, [
        '-BackupRoot', truncRoot, '-PgBinDir', PG_BIN_DIR, '-ProgramDataDir', pd, '-MigrationsDir', MIGRATIONS_DIR, '-VerifyOnly'
      ]);
      assert.strictEqual(rTrunc.status, 31, `Truncated dump must exit 31, got ${rTrunc.status}\n${rTrunc.stdout}`);
      assert.ok(rTrunc.stdout.includes('RESTORE_FAILED_TRUNCATED_DUMP'));

      // 8C: 055 backup restored under older binary (migs053Dir) -> rejected with exit 33!
      const rIncompat = runPs(RESTORE_SCRIPT, [
        '-BackupRoot', backup55Root, '-PgBinDir', PG_BIN_DIR, '-ProgramDataDir', pd, '-MigrationsDir', migs053Dir, '-VerifyOnly'
      ]);
      assert.strictEqual(rIncompat.status, 33, `Newer backup on older build must exit 33, got ${rIncompat.status}\n${rIncompat.stdout}`);
      assert.ok(rIncompat.stdout.includes('RESTORE_BLOCKED_SCHEMA_INCOMPATIBLE'));

      // 8D: Pre-055 backup restored onto a v2-active live DB -> rejected with exit 34!
      const work53 = fs.mkdtempSync(path.join(cluster.tmpDir, 't08-53-'));
      const { pd: pd53 } = seedIsolatedProgramData(work53, { port: cluster.port, dbName: db053Name });
      const backup53Root = path.join(workDir, 'bak-053');
      const rBak53 = runPs(BACKUP_SCRIPT, [
        '-ProgramDataDir', pd53, '-BackupRoot', backup53Root, '-PgBinDir', PG_BIN_DIR, '-InstallerVersion', '2.0.0'
      ]);
      assert.strictEqual(rBak53.status, 0, rBak53.stdout + rBak53.stderr);

      // Mark live db055Name as protocol v2 active
      const v2Pool = new Pool(appCfg55);
      try {
        await v2Pool.query(
          `UPDATE public.head_office_sync_progress
              SET watermarks_reconciled_at = NOW(),
                  sync_protocol_version = 2,
                  required_protocol_version = 2
            WHERE id = 1`
        );
      } finally {
        await v2Pool.end();
      }
      const rV2Regress = runPs(RESTORE_SCRIPT, [
        '-BackupRoot', backup53Root, '-PgBinDir', PG_BIN_DIR, '-ProgramDataDir', pd, '-MigrationsDir', MIGRATIONS_DIR, '-VerifyOnly'
      ]);
      assert.strictEqual(rV2Regress.status, 34, `Pre-055 backup onto v2 DB must exit 34, got ${rV2Regress.status}\n${rV2Regress.stdout}`);
      assert.ok(rV2Regress.stdout.includes('RESTORE_BLOCKED_CLOUD_PROTOCOL_REGRESSION'));

      // 8E: Valid 055 backup -> -VerifyOnly succeeds cleanly (live DB untouched!)
      const rVerify = runPs(RESTORE_SCRIPT, [
        '-BackupRoot', backup55Root, '-PgBinDir', PG_BIN_DIR, '-ProgramDataDir', pd, '-MigrationsDir', MIGRATIONS_DIR, '-VerifyOnly'
      ]);
      assert.strictEqual(rVerify.status, 0, `VerifyOnly must exit 0, got ${rVerify.status}\n${rVerify.stdout}\n${rVerify.stderr}`);
      assert.ok(rVerify.stdout.includes('RESTORE_VERIFIED_OK|'));

      // 8F: Simulate accidental data deletion on live DB, then recover cleanly with -ApplyCutover!
      const lossPool = new Pool(appCfg55);
      try {
        await lossPool.query(`DELETE FROM public.tickets`);
        const { rows: [afterLoss] } = await lossPool.query(`SELECT COUNT(*)::int AS c FROM public.tickets`);
        assert.strictEqual(afterLoss.c, 0);
      } finally {
        await lossPool.end();
      }

      const rCutover = runPs(RESTORE_SCRIPT, [
        '-BackupRoot', backup55Root, '-PgBinDir', PG_BIN_DIR, '-ProgramDataDir', pd, '-MigrationsDir', MIGRATIONS_DIR, '-ApplyCutover'
      ]);
      assert.strictEqual(rCutover.status, 0, `ApplyCutover must exit 0, got ${rCutover.status}\n${rCutover.stdout}\n${rCutover.stderr}`);
      assert.ok(rCutover.stdout.includes('RESTORE_CUTOVER_OK|'));

      // Verify all pre-backup tickets recovered AND live DPAPI vault untouched!
      const postPool = new Pool(appCfg55);
      try {
        const { rows: [recovered] } = await postPool.query(`SELECT COUNT(*)::int AS c FROM public.tickets`);
        assert.strictEqual(recovered.c, preBackupTicketCount, `Expected ${preBackupTicketCount} recovered tickets, got ${recovered.c}`);
      } finally {
        await postPool.end();
      }
      assert.strictEqual(sha256File(vaultFile), vaultSha, 'Live DPAPI vault must remain untouched after cutover');
    });

    // ------------------------------------------------------------------------
    // Test 9: Backend JSON backupHelper verification & schema compatibility
    // ------------------------------------------------------------------------
    await test('9. Backend backupHelper records schemaMetadata, catches envelope tampering, and blocks schema-incompatible restore', async () => {
      const { appCfg: cfg55 } = cloneDb(cluster, db055, 'db_3b_09_json_55');
      const { appCfg: cfg53 } = cloneDb(cluster, db053, 'db_3b_09_json_53');
      const pool55 = new Pool(cfg55);
      const pool53 = new Pool(cfg53);
      const prevTestDir = process.env.TEST_BACKUP_DIR;
      const bakDir = fs.mkdtempSync(path.join(cluster.tmpDir, 't09-json-'));
      process.env.TEST_BACKUP_DIR = bakDir;
      try {
        const created = await createAndVerifyPreResetBackup({ dbConnection: pool55 });
        assert.strictEqual(created.verified, true);
        assert.strictEqual(created.schemaMetadata.highestAppliedMigrationNumber, 55);
        assert.ok(created.envelopeChecksum);

        // 9A: Verify passes against compatible 055 DB + 055 build
        const vOk = await verifyBackupFile({ filePath: created.filePath, clientOrPool: pool55, migrationsDir: MIGRATIONS_DIR });
        assert.strictEqual(vOk.verified, true);

        // 9B: Restore against older build (migs053Dir) -> rejected BACKUP_SCHEMA_INCOMPATIBLE (409)
        await assert.rejects(
          () => restorePreResetBackup({ filePath: created.filePath, clientOrPool: pool55, migrationsDir: migs053Dir }),
          (err) => err && err.code === 'BACKUP_SCHEMA_INCOMPATIBLE' && err.status === 409
        );

        // 9C: Restore against older pre-054 DB (pool53) -> rejected BACKUP_SCHEMA_INCOMPATIBLE (409)
        await assert.rejects(
          () => restorePreResetBackup({ filePath: created.filePath, clientOrPool: pool53, migrationsDir: MIGRATIONS_DIR }),
          (err) => err && err.code === 'BACKUP_SCHEMA_INCOMPATIBLE' && err.status === 409
        );

        // 9D: Tamper with schemaMetadata (downgrade forged metadata to 53 without updating envelopeChecksum) -> rejected!
        const forgedPath = path.join(bakDir, 'forged-meta.json');
        const parsed = JSON.parse(fs.readFileSync(created.filePath, 'utf8'));
        parsed.schemaMetadata.highestAppliedMigrationNumber = 53;
        fs.writeFileSync(forgedPath, JSON.stringify(parsed, null, 2), 'utf8');
        await assert.rejects(
          () => verifyBackupFile({ filePath: forgedPath, clientOrPool: pool53, migrationsDir: MIGRATIONS_DIR }),
          (err) => err && err.code === 'BACKUP_CHECKSUM_MISMATCH'
        );
      } finally {
        if (prevTestDir === undefined) delete process.env.TEST_BACKUP_DIR;
        else process.env.TEST_BACKUP_DIR = prevTestDir;
        await pool55.end();
        await pool53.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 10: Static contract checks for NSIS hooks, install-pg, and C# Updater
    // ------------------------------------------------------------------------
    await test('10. NSIS hooks, install-pg Stage 10, and C# Updater wire schema-aware downgrade guards', async () => {
      const nsh = fs.readFileSync(path.join(root, 'installer', 'nsis', 'installer-hooks.nsh'), 'utf8');
      assert.ok(nsh.includes('QMS_MAX_SUPPORTED_MIGRATION'));
      assert.ok(nsh.includes('-MaxSupportedMigration'));
      assert.ok(nsh.includes('SCHEMA_INCOMPATIBLE'));

      const installPg = fs.readFileSync(path.join(root, 'installer', 'postgresql', 'install-pg.ps1'), 'utf8');
      assert.ok(installPg.includes('SCHEMA_DOWNGRADE_BLOCKED'));
      assert.ok(installPg.includes('MIGRATION_CHECKSUM_MISMATCH'));
      assert.ok(installPg.includes('highestAppliedMigrationNumber'));

      const manifestCs = fs.readFileSync(path.join(root, 'updater', 'src', 'HitzQMS.Updater.Core', 'Models', 'ReleaseManifest.cs'), 'utf8');
      const orchCs = fs.readFileSync(path.join(root, 'updater', 'src', 'HitzQMS.Updater.Core', 'Services', 'UpdateOrchestrator.cs'), 'utf8');
      const verProvCs = fs.readFileSync(path.join(root, 'updater', 'src', 'HitzQMS.Updater.Core', 'Services', 'InstalledVersionProvider.cs'), 'utf8');
      const healthCs = fs.readFileSync(path.join(root, 'updater', 'src', 'HitzQMS.Updater.Core', 'Services', 'QmsHealthVerifier.cs'), 'utf8');
      const schemaJson = JSON.parse(fs.readFileSync(path.join(root, 'updater', 'schemas', 'release-manifest.v1.schema.json'), 'utf8'));

      assert.ok(manifestCs.includes('MaxSupportedMigration'));
      assert.ok(orchCs.includes('SCHEMA_DOWNGRADE_REJECTED'));
      assert.ok(verProvCs.includes('highestAppliedMigrationNumber'));
      assert.ok(healthCs.includes('SCHEMA_INCOMPATIBLE') && healthCs.includes('migrationsReady'));
      assert.ok(schemaJson.properties.maxSupportedMigration, 'release-manifest schema must define maxSupportedMigration');
    });
  } finally {
    cluster.stop();
  }

  console.log('\n======================================================================');
  console.log(`Summary: ${passed.length} passed, ${failed.length} failed`);
  console.log('======================================================================\n');

  if (failed.length > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
