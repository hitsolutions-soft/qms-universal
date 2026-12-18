'use strict';

/**
 * C-4 Phase 3A: Migration Runner & Migration 054 Safety + Scale Benchmark Suite
 *
 * Runs strictly against an isolated, disposable local PostgreSQL 15.x cluster in os.tmpdir().
 * Never touches production, development databases, remote migrations, or Portal files.
 *
 * Verifies:
 *  1. Real installation role (`qms_app`) ownership & execution + fail-fast privilege preflight.
 *  2. Dedicated timeout handling (never inherits app pool statement_timeout; faithfully restores it).
 *  3. Checksum verification (valid pass, Revision 1 legacy 054 compatibility, tampering rejected).
 *  4. Refusal when DB contains unsupported newer migrations (downgrade protection).
 *  5. Competing migrators serialized via PostgreSQL advisory lock (zero race errors).
 *  6. Interrupted Migration 054 recovery across all failpoints + leftover INVALID index cleanup
 *     + Head Office publisher fail-closed gate while backfill is incomplete.
 *  7. Clean rollback (`rollback_055` + `rollback_054`) and re-application.
 *  8. 200,000-row and 500,000-row online Migration 054 benchmarks under `qms_app` with
 *     `statement_timeout: 30000` and continuous concurrent ticket writes.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const { Pool } = require(path.join(root, 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(root, 'backend', 'db', 'migrator'));
const HeadOfficeSyncPublisher = require(path.join(root, 'backend', 'services', 'headOfficeSyncPublisher')).constructor;

const PG_BIN_DIR = path.join(root, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');
const MIGRATIONS_DIR = path.join(root, 'backend', 'db', 'migrations');

const APP_USER = 'qms_app';
const APP_PASS = 'qms_phase3a_test_pass';
const UNPRIV_USER = 'qms_unpriv_tester';
const UNPRIV_PASS = 'qms_unpriv_pass';

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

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

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function listForwardMigrations() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
    .sort();
}

async function startDisposableCluster() {
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-phase3a-pg-'));
  const pgDataDir = path.join(tmpDir, 'pgdata');

  execFileSync(
    INITDB_EXE,
    ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'],
    { stdio: 'pipe', windowsHide: true }
  );

  execFileSync(
    PG_CTL_EXE,
    ['-D', pgDataDir, '-l', path.join(tmpDir, 'pg.log'), '-o', `-p ${port} -k "${tmpDir}" -h 127.0.0.1 -c shared_buffers=256MB -c work_mem=32MB -c maintenance_work_mem=128MB -c max_wal_size=2GB`, 'start'],
    { stdio: 'ignore', windowsHide: true }
  );

  const runPsql = (sql, db = 'postgres') => execFileSync(
    PSQL_EXE,
    ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { stdio: 'pipe', windowsHide: true }
  );

  runPsql(`CREATE ROLE ${APP_USER} LOGIN PASSWORD '${APP_PASS}';`);
  runPsql(`CREATE ROLE ${UNPRIV_USER} LOGIN PASSWORD '${UNPRIV_PASS}';`);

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

/**
 * Build a reusable template database `tpl_pre054` with migrations 001..053 applied using
 * the EXACT real installation role model (install-pg.ps1):
 *   - 001..046 applied as `qms_app` (so `qms_app` owns tables/functions/sequences)
 *   - 047 applied as `postgres` (superuser)
 *   - 048..053 applied as `qms_app`
 * Subsequent tests clone `tpl_pre054` via `CREATE DATABASE ... TEMPLATE tpl_pre054` in <100ms!
 */
async function buildPre054Template(cluster) {
  const dbName = 'tpl_pre054';
  cluster.runPsql(`CREATE DATABASE ${dbName} OWNER ${APP_USER};`);
  cluster.runPsql(`GRANT USAGE, CREATE ON SCHEMA public TO ${APP_USER};`, dbName);

  const superPool = new Pool({ host: '127.0.0.1', port: cluster.port, database: dbName, user: 'postgres', password: '' });
  const appPool = new Pool({ host: '127.0.0.1', port: cluster.port, database: dbName, user: APP_USER, password: APP_PASS });

  try {
    await appPool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        checksum TEXT
      );
    `);

    const allFiles = listForwardMigrations();
    const pre054Files = allFiles.filter((f) => f < '054_');

    for (const filename of pre054Files) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
      const is047 = filename.startsWith('047_');
      const pool = is047 ? superPool : appPool;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [filename, md5(sql)]
        );
        await client.query('COMMIT');
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw new Error(`Template pre-054 failed on ${filename}: ${err.message}`);
      } finally {
        client.release();
      }
    }

    // Seed one hospital, one department, one counter so concurrent ticket tests work out-of-the-box.
    const { rows: [hosp] } = await appPool.query(
      `INSERT INTO public.hospitals (name, code) VALUES ('Phase3A Test Hospital', 'P3A') RETURNING id`
    );
    const { rows: [dept] } = await appPool.query(
      `INSERT INTO public.departments (hospital_id, name, code, prefix, active)
       VALUES ($1, 'General OPD', 'OPD', 'A', TRUE) RETURNING id`,
      [hosp.id]
    );
    await appPool.query(
      `INSERT INTO public.counters (hospital_id, department_id, name, counter_number, enabled, status)
       VALUES ($1, $2, 'Counter 1', 1, TRUE, 'active')`,
      [hosp.id, dept.id]
    );
  } finally {
    await appPool.end();
    await superPool.end();
  }

  return dbName;
}

async function clonePre054Db(cluster, templateDb, newDbName) {
  cluster.runPsql(`CREATE DATABASE ${newDbName} OWNER ${APP_USER} TEMPLATE ${templateDb};`);
  return {
    appCfg: { host: '127.0.0.1', port: cluster.port, database: newDbName, user: APP_USER, password: APP_PASS },
    superCfg: { host: '127.0.0.1', port: cluster.port, database: newDbName, user: 'postgres', password: '' },
    unprivCfg: { host: '127.0.0.1', port: cluster.port, database: newDbName, user: UNPRIV_USER, password: UNPRIV_PASS }
  };
}

async function seedLegacyOutboxRows(pool, totalRows, { ticketAggregates = 2000, deliveredRatio = 0.7 } = {}) {
  const { rows: [dept] } = await pool.query(`SELECT id, hospital_id FROM public.departments LIMIT 1`);
  const { rows: [counter] } = await pool.query(`SELECT id FROM public.counters LIMIT 1`);
  const deliveredCutoff = Math.floor(totalRows * deliveredRatio);

  // Fast set-based bulk insert of realistic mixed-aggregate legacy outbox rows (ticket, counter, department)
  await pool.query(
    `WITH rows_src AS (
       SELECT
         n,
         md5('ticket-agg-' || (((n - 1) % $2::int) + 1)::text)::uuid AS tid,
         CASE
           WHEN n % 25 = 0 THEN 'counter'
           WHEN n % 100 = 0 THEN 'department'
           ELSE 'ticket'
         END AS entity_type,
         CASE WHEN n <= $2::int THEN 'INSERT' ELSE 'UPDATE' END AS operation,
         CASE WHEN n <= $5::int THEN NOW() - interval '1 hour' ELSE NULL END AS synced_at,
         NOW() - ((($1::int - n) || ' milliseconds')::interval) AS created_at
       FROM generate_series(1, $1::int) n
     )
     INSERT INTO public.sync_outbox (entity_type, entity_id, operation, payload, synced_at, created_at)
     SELECT
       entity_type,
       CASE
         WHEN entity_type = 'counter' THEN $4::uuid
         WHEN entity_type = 'department' THEN $3::uuid
         ELSE tid
       END AS entity_id,
       operation,
       CASE
         WHEN entity_type = 'counter' THEN jsonb_build_object('id', $4::uuid, 'status', 'active')
         WHEN entity_type = 'department' THEN jsonb_build_object('id', $3::uuid, 'name', 'General OPD')
         ELSE jsonb_build_object('id', tid, 'status', 'waiting', 'call_count', (n % 3))
       END AS payload,
       synced_at,
       created_at
     FROM rows_src`,
    [totalRows, ticketAggregates, dept.id, counter.id, deliveredCutoff]
  );

  return { deptId: dept.id, hospitalId: dept.hospital_id, counterId: counter.id };
}

async function verifyOutboxSequenceIntegrity(pool) {
  const { rows: [checks] } = await pool.query(`
    SELECT
      (SELECT COUNT(*)::bigint FROM public.sync_outbox) AS total_rows,
      (SELECT COUNT(*)::bigint FROM public.sync_outbox WHERE aggregate_sequence IS NULL) AS null_rows,
      (SELECT COUNT(*)::bigint FROM public.sync_outbox WHERE aggregate_sequence <= 0) AS non_positive_rows,
      (SELECT COUNT(*)::bigint FROM (
        SELECT public.fn_canonical_outbox_aggregate_type(entity_type, operation) AS t, entity_id, aggregate_sequence
          FROM public.sync_outbox
         GROUP BY 1, 2, 3
        HAVING COUNT(*) > 1
      ) dup) AS duplicate_seqs,
      (SELECT COUNT(*)::bigint FROM (
        SELECT
          id,
          aggregate_sequence,
          LAG(aggregate_sequence) OVER (
            PARTITION BY public.fn_canonical_outbox_aggregate_type(entity_type, operation), entity_id
            ORDER BY id
          ) AS prev_seq
        FROM public.sync_outbox
      ) ord WHERE prev_seq IS NOT NULL AND aggregate_sequence <= prev_seq) AS non_monotonic_rows,
      (SELECT a.attnotnull FROM pg_attribute a
        WHERE a.attrelid = 'public.sync_outbox'::regclass AND a.attname = 'aggregate_sequence' AND NOT a.attisdropped) AS col_not_null,
      (SELECT bool_and(i.indisvalid AND i.indisready AND i.indisunique)
         FROM pg_index i
         JOIN pg_class ic ON ic.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = ic.relnamespace
        WHERE n.nspname = 'public' AND ic.relname = 'uq_sync_outbox_aggregate_sequence') AS unique_index_valid,
      (SELECT c.convalidated FROM pg_constraint c
        WHERE c.conname = 'chk_sync_outbox_aggregate_sequence_positive' AND c.conrelid = 'public.sync_outbox'::regclass) AS check_validated,
      (SELECT status FROM public.sync_outbox_sequence_backfill_state WHERE id = 1) AS backfill_status
  `);

  assert.strictEqual(Number(checks.null_rows), 0, `Expected 0 NULL aggregate_sequence rows, got ${checks.null_rows}`);
  assert.strictEqual(Number(checks.non_positive_rows), 0, `Expected 0 non-positive aggregate_sequence rows`);
  assert.strictEqual(Number(checks.duplicate_seqs), 0, `Expected 0 duplicate (agg_type, entity_id, aggregate_sequence) rows`);
  assert.strictEqual(Number(checks.non_monotonic_rows), 0, `Expected 0 non-monotonic sequences in id order`);
  assert.strictEqual(checks.col_not_null, true, 'Expected sync_outbox.aggregate_sequence to be NOT NULL');
  assert.strictEqual(checks.unique_index_valid, true, 'Expected uq_sync_outbox_aggregate_sequence to be valid & unique');
  assert.strictEqual(checks.check_validated, true, 'Expected chk_sync_outbox_aggregate_sequence_positive to be validated');
  assert.strictEqual(checks.backfill_status, 'complete', `Expected backfill_status='complete', got ${checks.backfill_status}`);

  return checks;
}

async function runTests() {
  const passed = [];
  const failed = [];
  const benchmarks = [];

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

  console.log('\n🧪 C-4 Phase 3A: Migration Runner & Migration 054 Safety + Scale Benchmarks');
  console.log('   Starting isolated disposable PostgreSQL 15.x cluster...');
  const cluster = await startDisposableCluster();
  try {
    const templateDb = await buildPre054Template(cluster);
    console.log(`   Template ${templateDb} ready (001..053 applied under real install ownership: qms_app).\n`);

    // ------------------------------------------------------------------------
    // Test 1: Ownership & privileges under actual installation role (qms_app)
    //         + fail-fast privilege preflight for non-owner role
    // ------------------------------------------------------------------------
    await test('1. Real installation role (qms_app) ownership execution & fail-fast privilege preflight', async () => {
      const { appCfg, superCfg, unprivCfg } = await clonePre054Db(cluster, templateDb, 'db_test_01_privs');
      const superPool = new Pool(superCfg);
      const unprivPool = new Pool(unprivCfg);
      const appPool = new Pool(appCfg);
      try {
        // Confirm real-install ownership: qms_app owns sync_outbox, head_office_sync_progress, fn_capture_sync_outbox
        const { rows: owners } = await appPool.query(`
          SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname IN ('sync_outbox', 'head_office_sync_progress', 'schema_migrations')
           ORDER BY c.relname
        `);
        for (const o of owners) {
          assert.strictEqual(o.owner, APP_USER, `Expected ${o.name} to be owned by ${APP_USER}, got ${o.owner}`);
        }

        // Grant read/connect to unprivileged role (NO ownership of sync_outbox, NO CREATE on public)
        await superPool.query(`
          GRANT CONNECT ON DATABASE db_test_01_privs TO ${UNPRIV_USER};
          GRANT USAGE ON SCHEMA public TO ${UNPRIV_USER};
          GRANT SELECT ON TABLE public.schema_migrations, public.sync_outbox TO ${UNPRIV_USER};
        `);

        // Unprivileged role MUST fail fast in preflight with MIGRATION_PRIVILEGE_ERROR before DDL runs
        const unprivMigrator = new Migrator(unprivPool, MIGRATIONS_DIR, { logger: silentLogger, inlineRowThreshold: 0 });
        const unprivRes = await unprivMigrator.migrate();
        assert.strictEqual(unprivRes.fatalCode, 'MIGRATION_PRIVILEGE_ERROR', `Expected MIGRATION_PRIVILEGE_ERROR, got ${JSON.stringify(unprivRes)}`);
        assert.strictEqual(unprivRes.applied.length, 0);
        assert.ok(unprivRes.errors[0].error.includes('sync_outbox'), 'Privilege error should name unowned table sync_outbox');

        // Confirm zero partial DDL was executed
        const { rows: colCheck } = await appPool.query(`
          SELECT 1 FROM pg_attribute
           WHERE attrelid = 'public.sync_outbox'::regclass AND attname = 'aggregate_sequence' AND NOT attisdropped
        `);
        assert.strictEqual(colCheck.length, 0, 'Failed privilege preflight must not partially alter sync_outbox');

        // Now run as real installation role `qms_app` forcing online path (inlineRowThreshold: 0)
        await seedLegacyOutboxRows(appPool, 300, { ticketAggregates: 50 });
        const appMigrator = new Migrator(appPool, MIGRATIONS_DIR, {
          logger: silentLogger,
          inlineRowThreshold: 0,
          onlineOptions: { batchSize: 100, batchPauseMs: 0 }
        });
        const appRes = await appMigrator.migrate();
        assert.strictEqual(appRes.errors.length, 0, `qms_app migration failed: ${JSON.stringify(appRes.errors)}`);
        assert.deepStrictEqual(appRes.applied, [
          '054_sync_outbox_aggregate_sequence.sql',
          '055_sync_watermark_reconciliation.sql'
        ]);
        await verifyOutboxSequenceIntegrity(appPool);
      } finally {
        await unprivPool.end();
        await appPool.end();
        await superPool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 2: Dedicated timeout handling (never inherits app statement_timeout)
    // ------------------------------------------------------------------------
    await test('2. Dedicated timeout handling overrides app pool statement_timeout and restores it cleanly', async () => {
      const { appCfg } = await clonePre054Db(cluster, templateDb, 'db_test_02_timeout');
      // Tight 120ms app pool timeout (simulating the 30s localPgPool timeout, compressed for fast testing)
      const tightPool = new Pool({ ...appCfg, max: 1, statement_timeout: 120 });
      const tmpMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-timeout-migs-'));
      try {
        // Copy all migrations into tmp dir and append a 056 migration that sleeps 350ms (> 120ms app timeout)
        for (const f of listForwardMigrations()) {
          fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(tmpMigDir, f));
        }
        fs.writeFileSync(
          path.join(tmpMigDir, '056_test_slow_ddl.sql'),
          'SELECT pg_sleep(0.35); CREATE TABLE IF NOT EXISTS public._test_slow_ddl_ok (id INT PRIMARY KEY);\n'
        );

        // Verify normal app query hits the 120ms statement_timeout
        await assert.rejects(
          () => tightPool.query('SELECT pg_sleep(0.35)'),
          (err) => err && err.code === '57014',
          'Baseline app pool query must hit 57014 statement_timeout at 120ms'
        );

        // Migrator must override session timeout and succeed cleanly on 054 (online) + 055 + 056 (350ms sleep)
        await seedLegacyOutboxRows(tightPool, 500, { ticketAggregates: 40 });
        const migrator = new Migrator(tightPool, tmpMigDir, {
          logger: silentLogger,
          inlineRowThreshold: 0,
          migrationStatementTimeoutMs: 0,
          onlineOptions: { batchSize: 150, batchPauseMs: 0 }
        });
        const res = await migrator.migrate();
        assert.strictEqual(res.errors.length, 0, `Expected 0 errors, got ${JSON.stringify(res.errors)}`);
        assert.ok(res.applied.includes('056_test_slow_ddl.sql'));

        // Verify returned pooled client had its original 120ms statement_timeout restored!
        const { rows: [st] } = await tightPool.query('SHOW statement_timeout');
        assert.strictEqual(st.statement_timeout, '120ms', `Expected restored statement_timeout=120ms, got ${st.statement_timeout}`);
        await assert.rejects(
          () => tightPool.query('SELECT pg_sleep(0.35)'),
          (err) => err && err.code === '57014',
          'Pooled client must still enforce 120ms app statement_timeout after migrate() releases it'
        );
      } finally {
        await tightPool.end();
        fs.rmSync(tmpMigDir, { recursive: true, force: true });
      }
    });

    // ------------------------------------------------------------------------
    // Test 3: Checksum verification & legacy Revision 1 054 compatibility
    // ------------------------------------------------------------------------
    await test('3. Checksum verification detects drift/tampering and allows compatible Revision 1 054', async () => {
      const { appCfg } = await clonePre054Db(cluster, templateDb, 'db_test_03_checksum');
      const appPool = new Pool(appCfg);
      try {
        // Apply 054 + 055 normally
        const m1 = new Migrator(appPool, MIGRATIONS_DIR, { logger: silentLogger });
        const r1 = await m1.migrate();
        assert.strictEqual(r1.errors.length, 0);

        // Simulate Revision 1 of 054 (old MD5 checksum, no backfill state table, Revision 1 objects intact)
        await appPool.query(`DROP TABLE public.sync_outbox_sequence_backfill_state, public.sync_outbox_sequence_backfill_plan`);
        await appPool.query(
          `UPDATE schema_migrations SET checksum = $1 WHERE filename = '054_sync_outbox_aggregate_sequence.sql'`,
          ['678c56f344b927c03d58c07b5830a954']
        );
        const rRev1 = await new Migrator(appPool, MIGRATIONS_DIR, { logger: silentLogger }).migrate();
        assert.strictEqual(rRev1.errors.length, 0, `Legacy Revision 1 054 must be accepted cleanly: ${JSON.stringify(rRev1)}`);

        // Now tamper with an applied migration checksum -> MUST refuse with MIGRATION_CHECKSUM_MISMATCH
        const upd = await appPool.query(
          `UPDATE schema_migrations SET checksum = 'deadbeefdeadbeefdeadbeefdeadbeef' WHERE filename = '053_head_office_department_snapshots.sql'`
        );
        assert.strictEqual(upd.rowCount, 1, 'Expected to update checksum for 053_head_office_department_snapshots.sql');
        const rTamper = await new Migrator(appPool, MIGRATIONS_DIR, { logger: silentLogger }).migrate();
        assert.strictEqual(rTamper.fatalCode, 'MIGRATION_CHECKSUM_MISMATCH', `Expected MIGRATION_CHECKSUM_MISMATCH, got ${JSON.stringify(rTamper)}`);
        assert.strictEqual(rTamper.errors.length, 1);
        assert.strictEqual(rTamper.errors[0].fatal, true);
      } finally {
        await appPool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 4: Unsupported newer migrations refusal (downgrade protection)
    // ------------------------------------------------------------------------
    await test('4. Refuses startup when DB contains unsupported newer migrations', async () => {
      const { appCfg } = await clonePre054Db(cluster, templateDb, 'db_test_04_future');
      const appPool = new Pool(appCfg);
      try {
        await appPool.query(
          `INSERT INTO schema_migrations (filename, checksum) VALUES ('099_future_incompatible_schema.sql', '0123456789abcdef0123456789abcdef')`
        );
        const migrator = new Migrator(appPool, MIGRATIONS_DIR, { logger: silentLogger });
        const status = await migrator.getStatus();
        assert.strictEqual(status.isCompatible, false);
        assert.deepStrictEqual(status.unknownApplied, ['099_future_incompatible_schema.sql']);

        const res = await migrator.migrate();
        assert.strictEqual(res.fatalCode, 'UNSUPPORTED_NEWER_MIGRATIONS');
        assert.deepStrictEqual(res.unknownMigrations, ['099_future_incompatible_schema.sql']);
        assert.strictEqual(res.applied.length, 0, 'Must NOT apply pending migrations when schema is newer than app');
        assert.strictEqual(res.errors[0].fatal, true);
      } finally {
        await appPool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 5: Competing migrators serialized cleanly via PostgreSQL advisory lock
    // ------------------------------------------------------------------------
    await test('5. Three competing migrators serialize cleanly via advisory lock with zero race errors', async () => {
      const { appCfg } = await clonePre054Db(cluster, templateDb, 'db_test_05_race');
      const pool1 = new Pool(appCfg);
      const pool2 = new Pool(appCfg);
      const pool3 = new Pool(appCfg);
      try {
        await seedLegacyOutboxRows(pool1, 2000, { ticketAggregates: 200 });

        const opts = {
          logger: silentLogger,
          inlineRowThreshold: 0,
          onlineOptions: { batchSize: 400, batchPauseMs: 5 }
        };
        const [r1, r2, r3] = await Promise.all([
          new Migrator(pool1, MIGRATIONS_DIR, opts).migrate(),
          new Migrator(pool2, MIGRATIONS_DIR, opts).migrate(),
          new Migrator(pool3, MIGRATIONS_DIR, opts).migrate()
        ]);

        for (const r of [r1, r2, r3]) {
          assert.strictEqual(r.errors.length, 0, `Competing migrator errored: ${JSON.stringify(r.errors)}`);
        }
        const totalApplied = r1.applied.length + r2.applied.length + r3.applied.length;
        assert.strictEqual(totalApplied, 2, `Exactly one migrator should apply 054 & 055 (totalApplied=${totalApplied})`);
        await verifyOutboxSequenceIntegrity(pool1);
      } finally {
        await Promise.all([pool1.end(), pool2.end(), pool3.end()]);
      }
    });

    // ------------------------------------------------------------------------
    // Test 6: Interrupted Migration 054 crash recovery across all failpoints,
    //         INVALID index cleanup, live writes during outage, & fail-closed publisher
    // ------------------------------------------------------------------------
    await test('6. Interrupted migration recovery (all failpoints + INVALID index + fail-closed publisher)', async () => {
      const { appCfg } = await clonePre054Db(cluster, templateDb, 'db_test_06_recovery');
      const appPool = new Pool(appCfg);
      try {
        const { deptId, hospitalId } = await seedLegacyOutboxRows(appPool, 1200, { ticketAggregates: 120 });

        const pub = new HeadOfficeSyncPublisher();
        pub.setPool(appPool);

        // Before 054: genuine pre_054
        const preSchema = await pub._inspectSyncSchema();
        assert.strictEqual(preSchema.schemaState, 'pre_054');

        // Simulate crash at EVERY phase boundary sequentially
        const failpointStages = [
          { name: 'afterPlan', hook: () => { throw new Error('CRASH_AFTER_PLAN'); } },
          { name: 'afterActivate', hook: () => { throw new Error('CRASH_AFTER_ACTIVATE'); } },
          { name: 'afterBatches', hook: (batchNum) => { if (batchNum === 2) throw new Error('CRASH_MID_BACKFILL'); } },
          { name: 'beforeIndex', hook: () => { throw new Error('CRASH_BEFORE_INDEX'); } },
          { name: 'afterUniqueIndex', hook: () => { throw new Error('CRASH_AFTER_UNIQUE_INDEX'); } },
          { name: 'beforeComplete', hook: () => { throw new Error('CRASH_BEFORE_COMPLETE'); } }
        ];

        for (const stage of failpointStages) {
          const crashRes = await new Migrator(appPool, MIGRATIONS_DIR, {
            logger: silentLogger,
            inlineRowThreshold: 0,
            onlineOptions: { batchSize: 250, batchPauseMs: 0 },
            failpoints: { [stage.name]: stage.hook }
          }).migrate();

          assert.strictEqual(crashRes.errors.length, 1, `Expected simulated crash at ${stage.name}`);
          assert.ok(crashRes.errors[0].error.includes('CRASH_'), `Unexpected error at ${stage.name}: ${crashRes.errors[0].error}`);

          // Head Office publisher MUST classify incomplete 054 as post_054_incomplete (fail-closed!)
          const midSchema = await pub._inspectSyncSchema();
          assert.strictEqual(
            midSchema.schemaState,
            'post_054_incomplete',
            `Publisher must fail closed at stage ${stage.name}, got ${midSchema.schemaState}`
          );

          // Simulate live ticket writes while Migration 054 is paused/interrupted!
          await appPool.query(
            `SELECT id FROM public.fn_generate_ticket($1::uuid, NULL, NULL, 'normal')`,
            [deptId]
          );
        }

        // Also simulate a leftover INVALID index before final recovery!
        await appPool.query(`DROP INDEX IF EXISTS public.uq_sync_outbox_aggregate_sequence`);
        await appPool.query(`
          CREATE UNIQUE INDEX uq_sync_outbox_aggregate_sequence
            ON public.sync_outbox (public.fn_canonical_outbox_aggregate_type(entity_type, operation), entity_id, aggregate_sequence)
        `);
        // Mark it invalid in pg_index? Non-superuser cannot update pg_index directly, so verify via superuser!
        const superPool = new Pool({ ...appCfg, user: 'postgres', password: '' });
        try {
          await superPool.query(`
            UPDATE pg_index SET indisvalid = FALSE
             WHERE indexrelid = 'public.uq_sync_outbox_aggregate_sequence'::regclass
          `);
        } finally {
          await superPool.end();
        }

        // Verify publisher ALSO fails closed when unique index is INVALID
        const invSchema = await pub._inspectSyncSchema();
        assert.strictEqual(invSchema.schemaState, 'post_054_incomplete', 'Publisher must fail closed on INVALID unique index');

        // Final resume without failpoints -> must drop INVALID index, rebuild concurrently, complete 054, apply 055!
        const finalRes = await new Migrator(appPool, MIGRATIONS_DIR, {
          logger: silentLogger,
          inlineRowThreshold: 0,
          onlineOptions: { batchSize: 250, batchPauseMs: 0 }
        }).migrate();
        assert.strictEqual(finalRes.errors.length, 0, `Final recovery failed: ${JSON.stringify(finalRes.errors)}`);
        assert.deepStrictEqual(finalRes.applied, ['055_sync_watermark_reconciliation.sql']);

        await verifyOutboxSequenceIntegrity(appPool);

        // Publisher now sees complete post_055!
        const postSchema = await pub._inspectSyncSchema();
        assert.strictEqual(postSchema.schemaState, 'post_055');
      } finally {
        await appPool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Test 7: Clean rollback (055 + 054) and re-application
    // ------------------------------------------------------------------------
    await test('7. Rollback 055 + 054 removes all Revision 2 objects cleanly and re-applies cleanly', async () => {
      const { appCfg } = await clonePre054Db(cluster, templateDb, 'db_test_07_rollback');
      const appPool = new Pool(appCfg);
      try {
        await seedLegacyOutboxRows(appPool, 400, { ticketAggregates: 50 });

        const r1 = await new Migrator(appPool, MIGRATIONS_DIR, {
          logger: silentLogger,
          inlineRowThreshold: 0,
          onlineOptions: { batchSize: 150, batchPauseMs: 0 }
        }).migrate();
        assert.strictEqual(r1.errors.length, 0);
        await verifyOutboxSequenceIntegrity(appPool);

        const rb055 = fs.readFileSync(path.join(MIGRATIONS_DIR, 'rollback_055_sync_watermark_reconciliation.sql'), 'utf8');
        const rb054 = fs.readFileSync(path.join(MIGRATIONS_DIR, 'rollback_054_sync_outbox_aggregate_sequence.sql'), 'utf8');
        await appPool.query(rb055);
        await appPool.query(rb054);
        await appPool.query(`
          DELETE FROM schema_migrations
           WHERE filename IN ('054_sync_outbox_aggregate_sequence.sql', '055_sync_watermark_reconciliation.sql')
        `);

        // Verify Revision 2 state tables and functions are completely gone
        const { rows: [leftover] } = await appPool.query(`
          SELECT
            to_regclass('public.sync_outbox_sequence_backfill_state') AS st,
            to_regclass('public.sync_outbox_sequence_backfill_plan') AS pl,
            to_regclass('public.sync_aggregate_sequences') AS seq
        `);
        assert.strictEqual(leftover.st, null);
        assert.strictEqual(leftover.pl, null);
        assert.strictEqual(leftover.seq, null);

        // Re-apply cleanly
        const r2 = await new Migrator(appPool, MIGRATIONS_DIR, {
          logger: silentLogger,
          inlineRowThreshold: 0,
          onlineOptions: { batchSize: 150, batchPauseMs: 0 }
        }).migrate();
        assert.strictEqual(r2.errors.length, 0);
        await verifyOutboxSequenceIntegrity(appPool);
      } finally {
        await appPool.end();
      }
    });

    // ------------------------------------------------------------------------
    // Benchmarks: 200,000 rows AND 500,000 rows with 30 s app pool timeout
    //             and continuous concurrent live ticket writes!
    // ------------------------------------------------------------------------
    for (const rowCount of [200000, 500000]) {
      await test(`8. Scale Benchmark (${rowCount.toLocaleString()} outbox rows, 30s app pool timeout, concurrent ticket writes)`, async () => {
        const dbName = `db_bench_${rowCount}`;
        const { appCfg } = await clonePre054Db(cluster, templateDb, dbName);
        // Simulate real production localPgPool config: qms_app role + statement_timeout: 30000
        const appPool = new Pool({ ...appCfg, max: 6, statement_timeout: 30000 });
        const writerPool = new Pool({ ...appCfg, max: 4, statement_timeout: 30000 });
        const seedPool = new Pool({ ...appCfg, max: 2, statement_timeout: 0 });
        try {
          const seedT0 = Date.now();
          const { deptId, hospitalId } = await seedLegacyOutboxRows(seedPool, rowCount, {
            ticketAggregates: Math.floor(rowCount / 10),
            deliveredRatio: 0.85
          });
          await seedPool.query('ANALYZE public.sync_outbox');
          await seedPool.end();
          const seedMs = Date.now() - seedT0;

          // Continuous concurrent ticket writer loop throughout Migration 054 + 055
          let stopWriter = false;
          const writeLatencies = [];
          const writeErrors = [];
          const liveTicketIds = [];

          const writerPromise = (async () => {
            while (!stopWriter) {
              const wt0 = Date.now();
              try {
                const { rows } = await writerPool.query(
                  `SELECT id FROM public.fn_generate_ticket($1::uuid, NULL, NULL, 'normal')`,
                  [deptId]
                );
                const ticketId = rows[0] && rows[0].id;
                if (ticketId) {
                  liveTicketIds.push(ticketId);
                  await writerPool.query(
                    `UPDATE public.tickets SET status = 'called', call_count = COALESCE(call_count, 0) + 1, updated_at = NOW() WHERE id = $1`,
                    [ticketId]
                  );
                }
                writeLatencies.push(Date.now() - wt0);
              } catch (err) {
                writeErrors.push({ ms: Date.now() - wt0, code: err.code, message: err.message });
              }
              await new Promise((r) => setTimeout(r, 25));
            }
          })();

          const phaseTimestamps = {};
          const batchDurations = [];
          const migT0 = Date.now();

          const migrator = new Migrator(appPool, MIGRATIONS_DIR, {
            logger: silentLogger,
            onProgress: (ev) => {
              if (!phaseTimestamps[ev.phase]) phaseTimestamps[ev.phase] = Date.now() - migT0;
              if (ev.phase === 'backfilling' && typeof ev.batchMs === 'number') {
                batchDurations.push(ev.batchMs);
              }
            }
          });

          const res = await migrator.migrate();
          const migTotalMs = Date.now() - migT0;

          stopWriter = true;
          await writerPromise;

          assert.strictEqual(res.errors.length, 0, `Benchmark ${rowCount} migration failed: ${JSON.stringify(res.errors)}`);
          assert.strictEqual(writeErrors.length, 0, `Concurrent ticket writes failed during ${rowCount} benchmark: ${JSON.stringify(writeErrors.slice(0, 5))}`);
          assert.ok(liveTicketIds.length >= 10, `Expected >=10 concurrent live tickets written during migration, got ${liveTicketIds.length}`);

          const integrity = await verifyOutboxSequenceIntegrity(appPool);

          // Verify every live ticket written concurrently has valid strictly-increasing outbox sequences (INSERT + UPDATE)
          const { rows: [liveCheck] } = await appPool.query(
            `SELECT COUNT(*)::int AS live_outbox_rows,
                    COUNT(DISTINCT entity_id)::int AS live_tickets_seen
               FROM public.sync_outbox
              WHERE entity_id = ANY($1::uuid[])
                AND aggregate_sequence IS NOT NULL
                AND aggregate_sequence > 0`,
            [liveTicketIds]
          );
          assert.strictEqual(liveCheck.live_tickets_seen, liveTicketIds.length, 'Every concurrent live ticket must appear in sync_outbox with valid sequence');

          const sortedWrites = [...writeLatencies].sort((a, b) => a - b);
          const sortedBatches = [...batchDurations].sort((a, b) => a - b);
          const maxWriteMs = sortedWrites[sortedWrites.length - 1] || 0;
          const p95WriteMs = percentile(sortedWrites, 95);
          const p50WriteMs = percentile(sortedWrites, 50);

          // No prolonged write blocking (well below 5 s lock timeout and nowhere near the old 30 s stall)
          assert.ok(maxWriteMs < 5000, `Max concurrent ticket write latency ${maxWriteMs}ms exceeded 5000ms threshold`);

          const summary = {
            rowCount,
            seedMs,
            migTotalMs,
            batches: batchDurations.length,
            batchP50Ms: percentile(sortedBatches, 50),
            batchP95Ms: percentile(sortedBatches, 95),
            batchMaxMs: sortedBatches[sortedBatches.length - 1] || 0,
            phaseOffsetsMs: phaseTimestamps,
            concurrentTicketsWritten: liveTicketIds.length,
            concurrentWriteErrors: writeErrors.length,
            writeP50Ms: p50WriteMs,
            writeP95Ms: p95WriteMs,
            writeMaxMs: maxWriteMs,
            finalOutboxRows: Number(integrity.total_rows)
          };
          benchmarks.push(summary);
          console.log(
            `     📊 ${rowCount.toLocaleString()} rows: total=${migTotalMs}ms | ` +
            `batches=${summary.batches} (p50=${summary.batchP50Ms}ms, p95=${summary.batchP95Ms}ms, max=${summary.batchMaxMs}ms) | ` +
            `concurrent_tickets=${summary.concurrentTicketsWritten} (errors=0, p50=${p50WriteMs}ms, p95=${p95WriteMs}ms, max=${maxWriteMs}ms)`
          );
        } finally {
          try { await seedPool.end(); } catch (_) {}
          await writerPool.end();
          await appPool.end();
        }
      });
    }
  } finally {
    cluster.stop();
  }

  console.log('\n======================================================================');
  console.log(`Summary: ${passed.length} passed, ${failed.length} failed`);
  if (benchmarks.length > 0) {
    console.log('Benchmarks JSON:', JSON.stringify(benchmarks, null, 2));
  }
  console.log('======================================================================\n');

  if (failed.length > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
