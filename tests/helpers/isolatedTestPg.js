'use strict';

/**
 * Shared disposable PostgreSQL test-cluster harness for QMS integration tests.
 *
 * Guarantees that test suites NEVER silently connect to or contaminate shared
 * development databases (.lahore-dev, .qms-dev, .peshawar-dev, or hospital_qms).
 *
 * Lifecycle:
 *  - Picks an ephemeral localhost TCP port.
 *  - Creates a temporary directory in os.tmpdir() containing pgdata/ and runtime/.
 *  - Redirects QMS_RUNTIME_ROOT to the temporary runtime/ dir so DPAPI vaults stay isolated.
 *  - Initializes PostgreSQL 15.x, creates non-superuser app role (`qms_app`), runs all
 *    migrations, preserves migration 047 table revocations, and optionally provisions
 *    a test supervisor signing key inside the temporary cluster.
 *  - Provides superuser transactional cleanup with leftover-row verification and
 *    guaranteed cluster teardown + temp-directory removal.
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Pool } = require(path.join(__dirname, '..', '..', 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(__dirname, '..', '..', 'backend', 'db', 'migrator'));
const { provisionSupervisorKey } = require(path.join(__dirname, '..', '..', 'scripts', 'provision-supervisor-key'));

const root = path.resolve(__dirname, '..', '..');
const PG_BIN_DIR = path.join(root, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');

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

async function startIsolatedTestCluster({
  tmpPrefix = 'qms-isolated-pg-',
  dbName = 'qms_test_isolated',
  appUser = 'qms_app',
  appPass = 'isolated_test_pass',
  provisionSupervisor = false,
} = {}) {
  for (const bin of [INITDB_EXE, PG_CTL_EXE, PSQL_EXE]) {
    if (!fs.existsSync(bin)) {
      throw new Error(`Bundled PostgreSQL binary not found: ${bin}`);
    }
  }

  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  const pgDataDir = path.join(tmpDir, 'pgdata');
  const runtimeDir = path.join(tmpDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });

  const previousEnv = {
    QMS_DEV: process.env.QMS_DEV,
    QMS_LAHORE_DEV: process.env.QMS_LAHORE_DEV,
    QMS_RUNTIME_ROOT: process.env.QMS_RUNTIME_ROOT,
  };

  // Isolate supervisor DPAPI vault and runtime files inside tmpDir
  process.env.QMS_DEV = '1';
  process.env.QMS_LAHORE_DEV = '1';
  process.env.QMS_RUNTIME_ROOT = runtimeDir;

  let started = false;
  try {
    execFileSync(
      INITDB_EXE,
      ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'],
      { stdio: 'pipe', windowsHide: true }
    );

    execFileSync(
      PG_CTL_EXE,
      ['-D', pgDataDir, '-l', path.join(tmpDir, 'pg.log'), '-o', `-p ${port} -k "${tmpDir}" -h 127.0.0.1`, 'start'],
      { stdio: 'ignore', windowsHide: true }
    );
    started = true;

    execFileSync(
      PSQL_EXE,
      ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-c', `CREATE ROLE ${appUser} LOGIN PASSWORD '${appPass}';`],
      { stdio: 'pipe', windowsHide: true }
    );
    execFileSync(
      PSQL_EXE,
      ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-c', `CREATE DATABASE ${dbName} OWNER ${appUser};`],
      { stdio: 'pipe', windowsHide: true }
    );

    const superCfg = { host: '127.0.0.1', port, database: dbName, user: 'postgres', password: '' };
    const appCfg = { host: '127.0.0.1', port, database: dbName, user: appUser, password: appPass };

    const superPool = new Pool(superCfg);
    try {
      const migRes = await new Migrator(superPool).migrate();
      if (migRes.errors && migRes.errors.length > 0) {
        throw new Error(`Isolated test migrations failed: ${JSON.stringify(migRes.errors)}`);
      }

      // Grant operational privileges to non-superuser app role while preserving migration 047 revocations
      await superPool.query(`
        GRANT USAGE, CREATE ON SCHEMA public TO ${appUser};
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${appUser};
        GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${appUser};
        GRANT EXECUTE ON FUNCTION public.fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR) TO ${appUser};
        REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM ${appUser};
        REVOKE ALL ON TABLE public.qms_supervisor_override_nonces FROM ${appUser};
        REVOKE ALL ON TABLE public.qms_supervisor_override_active_overrides FROM ${appUser};
        REVOKE ALL ON TABLE public.qms_supervisor_override_authorizations FROM ${appUser};
      `);
    } finally {
      await superPool.end();
    }

    if (provisionSupervisor) {
      await provisionSupervisorKey(superCfg);
    }

    const cluster = {
      tmpDir,
      pgDataDir,
      runtimeDir,
      appCfg,
      superCfg,
      stopped: false,
      stop() {
        if (this.stopped) return;
        this.stopped = true;
        stopIsolatedTestCluster(this, previousEnv);
      },
    };
    return cluster;
  } catch (err) {
    stopIsolatedTestCluster({ tmpDir, pgDataDir: started ? pgDataDir : null }, previousEnv);
    throw err;
  }
}

function stopIsolatedTestCluster(cluster, previousEnv = null) {
  if (cluster && cluster.pgDataDir && fs.existsSync(cluster.pgDataDir)) {
    try {
      execFileSync(PG_CTL_EXE, ['-D', cluster.pgDataDir, '-m', 'immediate', 'stop'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      console.error('⚠️ Failed to stop isolated test PostgreSQL cluster:', err.message);
    }
  }
  if (cluster && cluster.tmpDir && fs.existsSync(cluster.tmpDir)) {
    try {
      fs.rmSync(cluster.tmpDir, { recursive: true, force: true });
    } catch (err) {
      console.error('⚠️ Failed to remove isolated test temp directory:', err.message);
    }
  }
  if (previousEnv) {
    for (const [key, val] of Object.entries(previousEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

/**
 * Superuser transactional cleanup for sequence-reset fixture records.
 * Verifies zero leftover rows and throws on any failure so leaks are never silent.
 */
async function cleanupFixtureDepartment(superCfg, deptId, { adminId = null } = {}) {
  const superPool = new Pool({
    host: superCfg.host,
    port: superCfg.port,
    database: superCfg.database,
    user: superCfg.user || 'postgres',
    password: superCfg.password || '',
    connectionTimeoutMillis: 5000,
  });

  const client = await superPool.connect();
  try {
    await client.query('BEGIN');

    if (deptId) {
      const ticketRes = await client.query('SELECT id FROM tickets WHERE department_id = $1', [deptId]);
      const entityIds = [deptId, ...ticketRes.rows.map((r) => r.id)];

      await client.query('DELETE FROM activities WHERE department_id = $1', [deptId]);
      await client.query('DELETE FROM qms_sequence_reset_state WHERE department_id = $1', [deptId]);
      await client.query('DELETE FROM qms_sequence_reset_requests WHERE $1 = ANY(selection)', [deptId]);

      for (const secTbl of [
        'qms_supervisor_override_nonces',
        'qms_supervisor_override_active_overrides',
        'qms_supervisor_override_authorizations',
      ]) {
        const reg = await client.query('SELECT to_regclass($1) AS r', [`public.${secTbl}`]);
        if (reg.rows[0].r) {
          await client.query(`DELETE FROM public.${secTbl} WHERE department_id = $1`, [deptId]);
        }
      }

      await client.query('DELETE FROM tickets WHERE department_id = $1', [deptId]);
      await client.query('DELETE FROM departments WHERE id = $1', [deptId]);

      const outboxReg = await client.query('SELECT to_regclass($1) AS r', ['public.sync_outbox']);
      if (outboxReg.rows[0].r) {
        await client.query('DELETE FROM public.sync_outbox WHERE entity_id = ANY($1::uuid[])', [entityIds]);
      }
    }

    if (adminId) {
      await client.query('DELETE FROM users WHERE id = $1', [adminId]);
    }

    await client.query('COMMIT');

    // Verify zero leftover fixture rows
    const leftovers = {};
    if (deptId) {
      const checks = [
        ['departments', 'SELECT COUNT(*)::int AS c FROM departments WHERE id = $1', [deptId]],
        ['tickets', 'SELECT COUNT(*)::int AS c FROM tickets WHERE department_id = $1', [deptId]],
        ['activities', 'SELECT COUNT(*)::int AS c FROM activities WHERE department_id = $1', [deptId]],
        ['qms_sequence_reset_state', 'SELECT COUNT(*)::int AS c FROM qms_sequence_reset_state WHERE department_id = $1', [deptId]],
        ['qms_sequence_reset_requests', 'SELECT COUNT(*)::int AS c FROM qms_sequence_reset_requests WHERE $1 = ANY(selection)', [deptId]],
      ];
      for (const [label, sql, params] of checks) {
        const { rows } = await client.query(sql, params);
        if (rows[0].c > 0) leftovers[label] = rows[0].c;
      }
    }
    if (adminId) {
      const { rows } = await client.query('SELECT COUNT(*)::int AS c FROM users WHERE id = $1', [adminId]);
      if (rows[0].c > 0) leftovers.users = rows[0].c;
    }

    if (Object.keys(leftovers).length > 0) {
      throw new Error(`Fixture cleanup left residual rows: ${JSON.stringify(leftovers)}`);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await superPool.end().catch(() => {});
  }
}

module.exports = {
  startIsolatedTestCluster,
  stopIsolatedTestCluster,
  cleanupFixtureDepartment,
};
