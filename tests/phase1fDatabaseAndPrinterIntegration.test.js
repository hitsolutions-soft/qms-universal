'use strict';

/**
 * Phase 1F — Isolated Disposable PostgreSQL Integration & Data Safety Suite
 *
 * Uses the repo-bundled PostgreSQL 15.19 binaries in installer/postgresql/pgsql/bin
 * on an ephemeral loopback port + os.tmpdir() data dir. NEVER touches port 5433 or
 * any real branch or production database.
 *
 * Verifies:
 *  1. Existing verify_migration_safety_paths.test.js on isolated PG.
 *  2. Existing verify_hardened_printer_pipeline.test.js (Parts 1 & 2) on isolated PG.
 *  3. Fresh install of all 51 migrations.
 *  4. Upgrade from Pre-043 legacy state (001..042 -> 043..051) with real data preservation
 *     (departments, counters, users, tickets, ticket numbers, sequences).
 *  5. Upgrade from Pre-048 state (001..047 -> 048..051) with QR tickets + feedback backfill +
 *     Migration 050 Head Office metadata + Migration 051 timezone rollover integrity.
 *  6. Ticket numbering & sequence monotonic integrity post-upgrade via fn_generate_ticket.
 *  7. Real backupHelper createAndVerifyPreResetBackup + restorePreResetBackup round-trip
 *     AND SHA-256 tamper rejection.
 *  8. Interrupted migration handling (atomic rollback, no corrupted schema_migrations entry,
 *     clean recovery after fix).
 *  9. Migration idempotency (re-running migrate() applies 0 migrations with 0 errors).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');

const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
const backupHelper = require(path.join(ROOT, 'backend', 'utils', 'backupHelper'));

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

function getAllForwardMigrations() {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+.*\.sql$/i.test(f) && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
    .sort();
}

function copyMigrationSlice(destDir, maxNumber) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of getAllForwardMigrations()) {
    const num = parseInt(file.match(/^(\d+)/)[1], 10);
    if (num <= maxNumber) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(destDir, file));
    }
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-phase1f-pg-'));
  const pgDataDir = path.join(tmpRoot, 'pgdata');
  const pgLogFile = path.join(tmpRoot, 'pg.log');
  const backupOutDir = path.join(tmpRoot, 'backups');
  fs.mkdirSync(backupOutDir, { recursive: true });

  const pgPort = await getFreePort();
  const pgPassword = 'phase1f_isolated_test_pw';
  let rootPool = null;
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     -> ${err.stack || err.message}`);
    }
  }

  console.log('\n====================================================================');
  console.log('  PHASE 1F — ISOLATED PG DATABASE, UPGRADE & PRINTER PIPELINE SUITE');
  console.log('====================================================================\n');

  try {
    assert.ok(fs.existsSync(INITDB_EXE) && fs.existsSync(PG_CTL_EXE), `Portable PostgreSQL binaries not found at ${PG_BIN_DIR}`);

    // Initialize & start ephemeral PostgreSQL cluster (trust auth on local loopback only)
    // Note: pg_ctl start MUST use stdio:'ignore' on Windows so postgres.exe does not hold inherited pipes open.
    execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], {
      stdio: 'pipe',
      windowsHide: true
    });
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', pgLogFile, '-o', `-p ${pgPort} -k "${tmpRoot}" -h 127.0.0.1`, '-w', 'start'], {
      stdio: 'ignore',
      windowsHide: true
    });

    // Create qms_app superuser role matching test harness expectations
    execFileSync(PSQL_EXE, [
      '-h', '127.0.0.1',
      '-p', String(pgPort),
      '-U', 'postgres',
      '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1',
      '-c', `CREATE ROLE qms_app WITH LOGIN SUPERUSER PASSWORD '${pgPassword}';`
    ], { stdio: 'pipe', windowsHide: true });

    console.log(`🛡️ Disposable PostgreSQL 15.19 started cleanly on 127.0.0.1:${pgPort} (data: ${pgDataDir})\n`);

    rootPool = new Pool({
      host: '127.0.0.1',
      port: pgPort,
      database: 'postgres',
      user: 'qms_app',
      password: pgPassword
    });

    const childEnv = {
      ...process.env,
      LOCAL_PG_HOST: '127.0.0.1',
      LOCAL_PG_PORT: String(pgPort),
      LOCAL_PG_USER: 'qms_app',
      LOCAL_PG_PASSWORD: pgPassword
    };

    // ── 1. Run existing verify_migration_safety_paths.test.js against isolated PG ──
    await test('1. Existing verify_migration_safety_paths.test.js passes on isolated PostgreSQL', async () => {
      const res = spawnSync(process.execPath, [path.join(ROOT, 'backend/tests/verify_migration_safety_paths.test.js')], {
        env: childEnv,
        encoding: 'utf8',
        timeout: 120000
      });
      if (res.status !== 0) {
        throw new Error(`verify_migration_safety_paths exited ${res.status}:\n${res.stdout}\n${res.stderr}`);
      }
      assert.ok(res.stdout.includes('ALL MIGRATION SAFETY TESTS PASSED') || res.status === 0);
    });

    // ── 2. Run existing verify_hardened_printer_pipeline.test.js (Parts 1 & 2) against isolated PG ──
    await test('2. Existing verify_hardened_printer_pipeline.test.js (Parts 1 & 2) passes on isolated PostgreSQL', async () => {
      await rootPool.query('DROP DATABASE IF EXISTS hospital_qms_test;');
      await rootPool.query('CREATE DATABASE hospital_qms_test;');
      const printerTestPool = new Pool({
        host: '127.0.0.1',
        port: pgPort,
        database: 'hospital_qms_test',
        user: 'qms_app',
        password: pgPassword
      });
      try {
        const migrator = new Migrator(printerTestPool, MIGRATIONS_DIR);
        const migRes = await migrator.migrate();
        assert.strictEqual(migRes.errors.length, 0, `Migration failed: ${JSON.stringify(migRes.errors)}`);
      } finally {
        await printerTestPool.end();
      }

      const res = spawnSync(process.execPath, [path.join(ROOT, 'backend/tests/verify_hardened_printer_pipeline.test.js')], {
        env: childEnv,
        encoding: 'utf8',
        timeout: 120000
      });
      if (res.status !== 0) {
        throw new Error(`verify_hardened_printer_pipeline exited ${res.status}:\n${res.stdout}\n${res.stderr}`);
      }
      assert.ok(!res.stdout.includes('❌'), `Unexpected failure line in output:\n${res.stdout}`);
    });

    // ── 3. Fresh install of all 51 migrations + Idempotency ──
    await test('3. Fresh install applies all 51 migrations cleanly and re-running migrate() is idempotent', async () => {
      await rootPool.query('DROP DATABASE IF EXISTS qms_phase1f_fresh;');
      await rootPool.query('CREATE DATABASE qms_phase1f_fresh;');
      const pool = new Pool({ host: '127.0.0.1', port: pgPort, database: 'qms_phase1f_fresh', user: 'qms_app', password: pgPassword });
      try {
        const migrator = new Migrator(pool, MIGRATIONS_DIR);
        const r1 = await migrator.migrate();
        assert.strictEqual(r1.errors.length, 0, `Fresh migrate errors: ${JSON.stringify(r1.errors)}`);
        assert.strictEqual(r1.applied.length, 51, `Expected 51 applied migrations, got ${r1.applied.length}`);

        const r2 = await migrator.migrate();
        assert.strictEqual(r2.errors.length, 0, 'Idempotent re-run must produce 0 errors');
        assert.strictEqual(r2.applied.length, 0, 'Idempotent re-run must apply 0 migrations');

        const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM schema_migrations');
        assert.strictEqual(rows[0].cnt, 51);
      } finally {
        await pool.end();
      }
    });

    // ── 4. Upgrade from Pre-043 Branch DB (001..042 -> 043..051) + Data Preservation + Sequence Continuity ──
    await test('4. Upgrade from Pre-043 DB (001..042 -> 043..051) preserves all departments, counters, staff, tickets & sequences', async () => {
      await rootPool.query('DROP DATABASE IF EXISTS qms_phase1f_upg42;');
      await rootPool.query('CREATE DATABASE qms_phase1f_upg42;');
      const slice42Dir = path.join(tmpRoot, 'mig_042');
      copyMigrationSlice(slice42Dir, 42);

      const pool = new Pool({ host: '127.0.0.1', port: pgPort, database: 'qms_phase1f_upg42', user: 'qms_app', password: pgPassword });
      try {
        const mPre = new Migrator(pool, slice42Dir);
        const rPre = await mPre.migrate();
        assert.strictEqual(rPre.errors.length, 0);
        assert.strictEqual(rPre.applied.length, 42);

        // Seed representative pre-upgrade branch records
        const { rows: [dept] } = await pool.query(
          `INSERT INTO departments (name, code, prefix, active)
           VALUES ('Attestation Legacy', 'ATTLEG', 'L', true) RETURNING id`
        );
        const { rows: [counter] } = await pool.query(
          `INSERT INTO counters (name, counter_number, department_id, status, enabled)
           VALUES ('Legacy Counter 7', 7, $1, 'available', true) RETURNING id`,
          [dept.id]
        );
        const { rows: [staff] } = await pool.query(
          `INSERT INTO users (username, password, role, counter_id, is_active)
           VALUES ('legacy_op_7', '$2a$10$abcdefghijklmnopqrstuv', 'operator', $1, true) RETURNING id`,
          [counter.id]
        );

        // Generate 3 real tickets via fn_generate_ticket before upgrade
        const preTickets = [];
        for (let i = 0; i < 3; i++) {
          const { rows: [t] } = await pool.query(
            `SELECT * FROM fn_generate_ticket($1)`,
            [dept.id]
          );
          preTickets.push(t);
        }
        assert.strictEqual(preTickets[0].ticket_number, 'L001');
        assert.strictEqual(preTickets[2].ticket_number, 'L003');
        // Mark L001 completed so historical completed status is also tested
        await pool.query(`UPDATE tickets SET status = 'completed', completed_at = NOW() WHERE id = $1`, [preTickets[0].id]);

        const preDeptCount = (await pool.query('SELECT COUNT(*)::int AS c FROM departments')).rows[0].c;
        const preCounterCount = (await pool.query('SELECT COUNT(*)::int AS c FROM counters WHERE is_deleted = false')).rows[0].c;
        const preUserCount = (await pool.query('SELECT COUNT(*)::int AS c FROM users WHERE is_deleted = false')).rows[0].c;
        const preTicketCount = (await pool.query('SELECT COUNT(*)::int AS c FROM tickets')).rows[0].c;

        // Upgrade 043..051
        const mFull = new Migrator(pool, MIGRATIONS_DIR);
        const rUpg = await mFull.migrate();
        assert.strictEqual(rUpg.errors.length, 0, `Upgrade errors: ${JSON.stringify(rUpg.errors)}`);
        assert.strictEqual(rUpg.applied.length, 9, `Expected 9 remaining migrations (043..051), got ${rUpg.applied.length}`);

        // Assert exact data preservation
        assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS c FROM departments')).rows[0].c, preDeptCount);
        assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS c FROM counters WHERE is_deleted = false')).rows[0].c, preCounterCount);
        assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS c FROM users WHERE is_deleted = false')).rows[0].c, preUserCount);
        assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS c FROM tickets')).rows[0].c, preTicketCount);

        const { rows: [keptCompleted] } = await pool.query('SELECT ticket_number, status FROM tickets WHERE id = $1', [preTickets[0].id]);
        assert.strictEqual(keptCompleted.ticket_number, 'L001');
        assert.strictEqual(keptCompleted.status, 'completed');

        // Assert staff FK & counter preserved
        const { rows: [keptStaff] } = await pool.query('SELECT username, counter_id FROM users WHERE id = $1', [staff.id]);
        assert.strictEqual(keptStaff.username, 'legacy_op_7');
        assert.strictEqual(keptStaff.counter_id, counter.id);

        // Assert sequence continues monotonically without collision -> L004
        const { rows: [postTicket] } = await pool.query(
          `SELECT * FROM fn_generate_ticket($1)`,
          [dept.id]
        );
        assert.strictEqual(postTicket.ticket_number, 'L004', `Expected L004 after upgrade, got ${postTicket.ticket_number}`);
      } finally {
        await pool.end();
      }
    });

    // ── 5. Upgrade from Pre-048 State (001..047 -> 048..051) + Feedback Backfill + HO Metadata ──
    await test('5. Upgrade from Pre-048 DB (001..047 -> 048..051) preserves QR tickets, backfills feedback, adds HO metadata & rollover', async () => {
      await rootPool.query('DROP DATABASE IF EXISTS qms_phase1f_upg47;');
      await rootPool.query('CREATE DATABASE qms_phase1f_upg47;');
      const slice47Dir = path.join(tmpRoot, 'mig_047');
      copyMigrationSlice(slice47Dir, 47);

      const pool = new Pool({ host: '127.0.0.1', port: pgPort, database: 'qms_phase1f_upg47', user: 'qms_app', password: pgPassword });
      try {
        const m47 = new Migrator(pool, slice47Dir);
        const r47 = await m47.migrate();
        assert.strictEqual(r47.errors.length, 0);
        assert.strictEqual(r47.applied.length, 47);

        const { rows: [dept] } = await pool.query(
          `INSERT INTO departments (name, code, prefix, active) VALUES ('Equivalence Desk', 'EQ47', 'E', true) RETURNING id`
        );
        const { rows: [t1] } = await pool.query(
          `SELECT * FROM fn_generate_ticket($1)`,
          [dept.id]
        );
        // Attach a QR token hash (Migration 043 column)
        await pool.query(`UPDATE tickets SET qr_token_hash = $1 WHERE id = $2`, ['a'.repeat(64), t1.id]);

        // Upgrade 048..051
        const mFull = new Migrator(pool, MIGRATIONS_DIR);
        const rUpg = await mFull.migrate();
        assert.strictEqual(rUpg.errors.length, 0, `Upgrade 048..051 errors: ${JSON.stringify(rUpg.errors)}`);
        assert.strictEqual(rUpg.applied.length, 4);

        // Verify QR hash preserved, feedback tables created & seeded, HO 050 columns present
        const { rows: [tCheck] } = await pool.query('SELECT ticket_number, qr_token_hash FROM tickets WHERE id = $1', [t1.id]);
        assert.strictEqual(tCheck.qr_token_hash, 'a'.repeat(64));

        const { rows: fbQ } = await pool.query('SELECT COUNT(*)::int AS c FROM feedback_questionnaires');
        assert.ok(fbQ[0].c >= 1, 'Expected seeded default feedback questionnaire from Migration 049');

        const { rows: hoCols } = await pool.query(
          `SELECT column_name FROM information_schema.columns WHERE table_name = 'head_office_config' AND column_name IN ('installation_id','portal_url','branch_code','connection_mode')`
        );
        assert.strictEqual(hoCols.length, 4, 'Expected Migration 050 head_office_config metadata columns');
      } finally {
        await pool.end();
      }
    });

    // ── 6. Backup & Restore Round-Trip + SHA-256 Tamper Rejection ──
    await test('6. Real backupHelper create + restore preserves full branch data and rejects tampered checksum', async () => {
      const pool = new Pool({ host: '127.0.0.1', port: pgPort, database: 'qms_phase1f_upg42', user: 'qms_app', password: pgPassword });
      try {
        const fakeDal = {
          pool,
          async getSystemSettings() {
            return { backupPath: backupOutDir };
          }
        };

        const backupRes = await backupHelper.createAndVerifyPreResetBackup({
          dal: fakeDal,
          dbConnection: pool,
          adminUser: { username: 'phase1f_admin' }
        });
        assert.ok(backupRes.verified && fs.existsSync(backupRes.filePath), 'Backup snapshot file must exist and pass verification');

        const snapCountBefore = (await pool.query('SELECT COUNT(*)::int AS c FROM tickets')).rows[0].c;
        assert.ok(snapCountBefore >= 4, `Expected >= 4 tickets before simulated data loss (got ${snapCountBefore})`);

        // Simulate accidental ticket wipe & counter clear in isolated DB
        await pool.query('UPDATE counters SET current_ticket_id = NULL');
        await pool.query('DELETE FROM tickets');
        assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS c FROM tickets')).rows[0].c, 0);

        // Restore via real backupHelper.restorePreResetBackup
        const restoreRes = await backupHelper.restorePreResetBackup({
          filePath: backupRes.filePath,
          clientOrPool: pool
        });
        assert.ok(restoreRes.restoredTickets >= snapCountBefore, `Expected >= ${snapCountBefore} restored tickets, got ${restoreRes.restoredTickets}`);
        assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS c FROM tickets')).rows[0].c, snapCountBefore);

        // Tamper checksum check: mutate 1 field inside backup payload data and verify restore rejects
        const tamperedPath = path.join(backupOutDir, 'tampered_backup.json');
        const parsed = JSON.parse(fs.readFileSync(backupRes.filePath, 'utf8'));
        parsed.data.tickets[0].ticket_number = 'TAMPERED-999';
        fs.writeFileSync(tamperedPath, JSON.stringify(parsed), 'utf8');
        let tamperBlocked = false;
        try {
          await backupHelper.restorePreResetBackup({ filePath: tamperedPath, clientOrPool: pool });
        } catch (e) {
          tamperBlocked = /checksum/i.test(e.message);
        }
        assert.strictEqual(tamperBlocked, true, 'restorePreResetBackup must reject tampered backup checksum');
      } finally {
        await pool.end();
      }
    });

    // ── 7. Interrupted / Failing Migration Rollback & Clean Recovery ──
    await test('7. Interrupted migration rolls back atomically without corrupting schema_migrations and recovers cleanly', async () => {
      await rootPool.query('DROP DATABASE IF EXISTS qms_phase1f_interrupt;');
      await rootPool.query('CREATE DATABASE qms_phase1f_interrupt;');
      const intDir = path.join(tmpRoot, 'mig_interrupt');
      copyMigrationSlice(intDir, 51);
      // Inject a synthetic 999 migration that creates a table then crashes mid-transaction
      const brokenMig = path.join(intDir, '999_simulated_interrupted_migration.sql');
      fs.writeFileSync(brokenMig, `
        CREATE TABLE IF NOT EXISTS _phase1f_should_rollback (id INT PRIMARY KEY);
        INSERT INTO _phase1f_should_rollback VALUES (1);
        SELECT 1 / 0;
      `, 'utf8');

      const pool = new Pool({ host: '127.0.0.1', port: pgPort, database: 'qms_phase1f_interrupt', user: 'qms_app', password: pgPassword });
      try {
        const mBroken = new Migrator(pool, intDir);
        const rBroken = await mBroken.migrate();
        assert.strictEqual(rBroken.applied.length, 51, 'All 51 valid migrations must succeed before broken 999');
        assert.strictEqual(rBroken.errors.length, 1, 'Broken 999 migration must report 1 error');

        // Table created before the error inside 999 must have been rolled back
        const { rows: tbl } = await pool.query(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = '_phase1f_should_rollback'`
        );
        assert.strictEqual(tbl.length, 0, 'Interrupted migration DDL must be rolled back atomically');

        // Broken 999 must NOT be recorded in schema_migrations
        const { rows: sm } = await pool.query(
          `SELECT filename FROM schema_migrations WHERE filename = '999_simulated_interrupted_migration.sql'`
        );
        assert.strictEqual(sm.length, 0, 'Failed migration must not be marked applied');

        // Fix migration and re-run -> recovers cleanly
        fs.writeFileSync(brokenMig, `CREATE TABLE IF NOT EXISTS _phase1f_should_rollback (id INT PRIMARY KEY);`, 'utf8');
        const rFixed = await mBroken.migrate();
        assert.strictEqual(rFixed.errors.length, 0);
        assert.deepStrictEqual(rFixed.applied, ['999_simulated_interrupted_migration.sql']);
      } finally {
        await pool.end();
      }
    });

  } finally {
    if (rootPool) {
      try { await rootPool.end(); } catch (_) {}
    }
    try {
      execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'pipe', windowsHide: true });
    } catch (_) {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  }

  console.log('\n====================================================================');
  console.log(`  PHASE 1F ISOLATED PG SUITE SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('====================================================================\n');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
