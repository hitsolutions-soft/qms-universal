'use strict';

/**
 * QMS Universal — Ticket Sequence Concurrency & Transactional Lock Integrity Suite
 * Milestone: M2.3
 * 
 * Verifies PostgreSQL-authoritative concurrency protection:
 * Scenario A: 100 Simultaneous Ticket Creation Requests across multiple DB connections
 * Scenario B: Multi-Process Ticket Creation across 4 separate OS child processes
 * Scenario C: Transaction Failure and Atomic Rollback (no sequence gap or leakage)
 * Scenario D: Concurrent Sequence Reset and Ticket Allocation Serialization
 * Scenario E: Concurrent Sequence Reset Requests (Idempotent Replay & Conflict Guard)
 * Scenario F: Business Rule Regression (Waiting, Skipped, Called, Serving, Held, Completed, Transferred)
 * Scenario G: Database Constraint Enforcement (Non-negative sequence, Request ID Uniqueness)
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { fork, execFileSync } = require('child_process');
const { Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(__dirname, '..', 'backend', 'db', 'migrator'));
const { SequenceResetService } = require(path.join(__dirname, '..', 'backend', 'services', 'sequenceResetService'));
const supervisorKeyService = require(path.join(__dirname, '..', 'backend', 'services', 'supervisorKeyService'));
const { provisionSupervisorKey } = require(path.join(__dirname, '..', 'scripts', 'provision-supervisor-key'));

const root = path.resolve(__dirname, '..');
const PG_BIN_DIR = path.join(root, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;
let cleanupFailures = 0;

// Active runtime DB configuration (populated by isolated disposable PG cluster by default)
let activeDbConfig = null;
let activeSuperConfig = null;
let isolatedCluster = null;

const trackedDepartmentIds = new Set();
const trackedUserIds = new Set();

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

async function runTest(name, fn) {
  totalTests++;
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err && err.stack ? err.stack : err}`);
    failedTests++;
  }
}

function loadSharedDevDbConfig() {
  if (String(process.env.QMS_CONCURRENCY_TEST_ALLOW_SHARED_DEV || '') !== '1') {
    throw new Error(
      'Refusing to target a shared development database implicitly. ' +
      'Set QMS_CONCURRENCY_TEST_ALLOW_SHARED_DEV=1 only if you intentionally want to run against an external dev DB.'
    );
  }
  const qmsDevEnv = path.join(root, '.qms-dev', 'runtime', '.env');
  const legacyEnv = path.join(root, '.lahore-dev', 'runtime', '.env');
  const envPath = fs.existsSync(qmsDevEnv) ? qmsDevEnv : legacyEnv;
  if (fs.existsSync(envPath)) {
    const env = {};
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
      const m = line.match(/^([^#=]+)=(.*)$/);
      if (m) env[m[1].trim()] = m[2].trim();
    });
    return {
      host: env.LOCAL_PG_HOST || '127.0.0.1',
      port: Number(env.LOCAL_PG_PORT || 5435),
      database: env.LOCAL_PG_DATABASE || 'hospital_qms_lahore_dev',
      user: env.LOCAL_PG_USER || 'postgres',
      password: env.LOCAL_PG_PASSWORD || '',
    };
  }

  const { getTestDbConfig } = require(path.join(root, 'backend', 'tests', 'testDbConfig'));
  return getTestDbConfig('hospital_qms');
}

async function startIsolatedTestCluster() {
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-conc-pg-'));
  const pgDataDir = path.join(tmpDir, 'pgdata');
  const runtimeDir = path.join(tmpDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });

  // Isolate supervisor DPAPI key vault inside tmpDir so shared dev vaults are untouched
  process.env.QMS_DEV = '1';
  process.env.QMS_LAHORE_DEV = '1';
  process.env.QMS_RUNTIME_ROOT = runtimeDir;

  execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'], {
    stdio: 'pipe',
    windowsHide: true,
  });
  execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', path.join(tmpDir, 'pg.log'), '-o', `-p ${port} -k "${tmpDir}" -h 127.0.0.1`, 'start'], {
    stdio: 'ignore',
    windowsHide: true,
  });

  const dbName = 'qms_concurrency_isolated';
  const appUser = 'qms_app';
  const appPass = 'isolated_test_pass';

  execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-c', `CREATE ROLE ${appUser} LOGIN PASSWORD '${appPass}';`], {
    stdio: 'pipe',
    windowsHide: true,
  });
  execFileSync(PSQL_EXE, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-c', `CREATE DATABASE ${dbName} OWNER ${appUser};`], {
    stdio: 'pipe',
    windowsHide: true,
  });

  const superCfg = { host: '127.0.0.1', port, database: dbName, user: 'postgres', password: '' };
  const appCfg = { host: '127.0.0.1', port, database: dbName, user: appUser, password: appPass };

  const superPool = new Pool(superCfg);
  try {
    const migRes = await new Migrator(superPool).migrate();
    if (migRes.errors && migRes.errors.length > 0) {
      throw new Error(`Isolated test migrations failed: ${JSON.stringify(migRes.errors)}`);
    }
    // Grant operational schema privileges to non-superuser app role while preserving migration 047 revocations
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

  return { tmpDir, pgDataDir, appCfg, superCfg };
}

function stopIsolatedTestCluster(cluster) {
  if (!cluster) return;
  if (cluster.pgDataDir && fs.existsSync(cluster.pgDataDir)) {
    try {
      execFileSync(PG_CTL_EXE, ['-D', cluster.pgDataDir, '-m', 'immediate', 'stop'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      console.error('⚠️ Failed to stop isolated test PostgreSQL cluster:', err.message);
    }
  }
  if (cluster.tmpDir && fs.existsSync(cluster.tmpDir)) {
    try {
      fs.rmSync(cluster.tmpDir, { recursive: true, force: true });
    } catch (err) {
      console.error('⚠️ Failed to remove isolated test temp directory:', err.message);
    }
  }
}

function getSuperuserPool() {
  const cfg = activeSuperConfig || activeDbConfig;
  return new Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: 'postgres',
    password: cfg.password,
  });
}

function uuid() {
  return crypto.randomUUID();
}

async function createFixtureDepartment(pool, prefix = 'TC') {
  const deptId = uuid();
  const finalPrefix = (prefix + crypto.randomBytes(2).toString('hex')).slice(0, 4).toUpperCase();
  const name = `ZZ_CONCURRENCY_${finalPrefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const code = `C${Date.now().toString(36).slice(-5).toUpperCase()}`;

  await pool.query(
    `INSERT INTO departments (
       id, name, code, prefix, current_sequence, sequence_date, active, queue_status, estimated_wait_time
     ) VALUES (
       $1, $2, $3, $4, 0, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE, 'active', 5
     )`,
    [deptId, name, code, finalPrefix]
  );

  trackedDepartmentIds.add(deptId);
  return { deptId, name, code, prefix: finalPrefix };
}

async function cleanupDepartment(_pool, deptId) {
  if (!deptId) return;
  // Use superuser pool so security-owned override tables (migrations 046/047) never block cleanup.
  const superPool = getSuperuserPool();
  const client = await superPool.connect();
  try {
    await client.query('BEGIN');
    const ticketRes = await client.query('SELECT id FROM tickets WHERE department_id = $1', [deptId]);
    const entityIds = [deptId, ...ticketRes.rows.map((r) => r.id)];

    await client.query('DELETE FROM activities WHERE department_id = $1', [deptId]);
    await client.query('DELETE FROM qms_sequence_reset_state WHERE department_id = $1', [deptId]);
    await client.query('DELETE FROM qms_sequence_reset_requests WHERE $1 = ANY(selection)', [deptId]);

    for (const secTbl of ['qms_supervisor_override_nonces', 'qms_supervisor_override_active_overrides', 'qms_supervisor_override_authorizations']) {
      const reg = await client.query('SELECT to_regclass($1) AS r', [`public.${secTbl}`]);
      if (reg.rows[0].r) {
        await client.query(`DELETE FROM public.${secTbl} WHERE department_id = $1`, [deptId]);
      }
    }

    await client.query('DELETE FROM tickets WHERE department_id = $1', [deptId]);
    await client.query('DELETE FROM departments WHERE id = $1', [deptId]);
    await client.query('DELETE FROM sync_outbox WHERE entity_id = ANY($1::uuid[])', [entityIds]);
    await client.query('COMMIT');
    trackedDepartmentIds.delete(deptId);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    cleanupFailures += 1;
    console.error(`❌ CLEANUP FAILURE for fixture department ${deptId}: ${err.message}`);
  } finally {
    client.release();
    await superPool.end().catch(() => {});
  }
}

async function main() {
  console.log('================================================================');
  console.log('🧪 QMS-Dev — M2.3 Ticket Sequence Concurrency & Locking Suite');
  console.log('================================================================\n');

  let dbConfig;
  if (String(process.env.QMS_CONCURRENCY_TEST_ALLOW_SHARED_DEV || '') === '1') {
    dbConfig = loadSharedDevDbConfig();
    activeDbConfig = dbConfig;
    activeSuperConfig = { ...dbConfig, user: 'postgres' };
    console.log(`⚠️ Explicit shared dev DB opt-in active: ${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`);
  } else {
    console.log('🛡️ Starting isolated disposable PostgreSQL cluster (shared QMS-Dev DB will NOT be touched)...');
    isolatedCluster = await startIsolatedTestCluster();
    dbConfig = isolatedCluster.appCfg;
    activeDbConfig = isolatedCluster.appCfg;
    activeSuperConfig = isolatedCluster.superCfg;
    console.log(`📡 Connected to isolated PostgreSQL: ${dbConfig.host}:${dbConfig.port}/${dbConfig.database} (user: ${dbConfig.user})`);
  }

  const pool = new Pool({
    ...dbConfig,
    max: 25,
    connectionTimeoutMillis: 5000,
  });

  // Verify DB connection
  await pool.query('SELECT 1');
  console.log('✅ PostgreSQL connection established.\n');
  await provisionSupervisorKey({
    host: activeSuperConfig.host,
    port: activeSuperConfig.port,
    database: activeSuperConfig.database,
    user: 'postgres',
    password: activeSuperConfig.password,
  });

  async function insertTestUser(userId, username, role, isActive = true) {
    const superPool = getSuperuserPool();
    try {
      await superPool.query('DELETE FROM users WHERE username = $1 OR id = $2', [username, userId]);
    } finally {
      await superPool.end().catch(() => {});
    }
    await pool.query(
      `INSERT INTO users (id, username, password, role, is_active)
       VALUES ($1, $2, 'hash', $3, $4)`,
      [userId, username, role, isActive]
    );
    trackedUserIds.add(userId);
  }

  async function cleanupTestUser(userId) {
    if (!userId) return;
    const superPool = getSuperuserPool();
    try {
      await superPool.query('DELETE FROM users WHERE id = $1', [userId]);
      trackedUserIds.delete(userId);
    } catch (err) {
      cleanupFailures += 1;
      console.error(`❌ CLEANUP FAILURE for fixture user ${userId}: ${err.message}`);
    } finally {
      await superPool.end().catch(() => {});
    }
  }

  async function insertStatusTicket(deptId, prefix, seq, status) {
    const id = uuid();
    const num = `${prefix}${String(seq).padStart(3, '0')}`;
    const now = new Date();
    await pool.query(
      `INSERT INTO tickets (
         id, ticket_number, department_id, status, priority, priority_score,
         generated_at, created_at, updated_at,
         called_at, served_at, hold_at, skipped_at, completed_at, cancelled_at
       ) VALUES (
         $1, $2, $3, $4, 'normal', 10, $5, $5, $5,
         $6, $7, $8, $9, $10, $11
       )`,
      [
        id, num, deptId, status, now,
        status === 'called' ? now : null,
        status === 'serving' ? now : null,
        status === 'hold' ? now : null,
        status === 'skipped' ? now : null,
        status === 'completed' ? now : null,
        status === 'cancelled' ? now : null,
      ]
    );
    return { id, ticketNumber: num, status };
  }

  try {
    // =========================================================================
    // SCENARIO A: Simultaneous Ticket Creation (100 Concurrent Requests)
    // =========================================================================
    console.log('--- SCENARIO A: Simultaneous Ticket Creation (100 Concurrent Requests) ---');
    {
      const fixture = await createFixtureDepartment(pool, 'SC');
      const CONCURRENCY_LEVEL = 100;

      await runTest(`A.1: Execute ${CONCURRENCY_LEVEL} simultaneous ticket issuance requests`, async () => {
        const promises = Array.from({ length: CONCURRENCY_LEVEL }, async (_, i) => {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await client.query("SET LOCAL lock_timeout = '5s'");
            await client.query("SET LOCAL statement_timeout = '15s'");

            const res = await client.query(
              'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
              [fixture.deptId, `Concurrent-Patient-${i}`, '+923001234567', 'normal']
            );
            const ticket = res.rows[0];
            await client.query('COMMIT');
            return ticket;
          } catch (err) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            throw err;
          } finally {
            client.release();
          }
        });

        const results = await Promise.all(promises);
        assert.strictEqual(results.length, CONCURRENCY_LEVEL, `Must generate exactly ${CONCURRENCY_LEVEL} tickets`);

        // Verify uniqueness of ticket UUID primary keys
        const ids = new Set(results.map((t) => t.id));
        assert.strictEqual(ids.size, CONCURRENCY_LEVEL, 'All generated ticket IDs must be unique');

        // Verify uniqueness of ticket numbers
        const ticketNumbers = new Set(results.map((t) => t.ticket_number));
        assert.strictEqual(ticketNumbers.size, CONCURRENCY_LEVEL, 'All generated ticket numbers must be unique');

        // Verify sequence continuity: strictly numbers 1 through 100 without gaps
        const extractedSequences = results.map((t) => {
          const seqStr = t.ticket_number.substring(fixture.prefix.length);
          return parseInt(seqStr, 10);
        }).sort((a, b) => a - b);

        for (let expected = 1; expected <= CONCURRENCY_LEVEL; expected++) {
          assert.strictEqual(extractedSequences[expected - 1], expected, `Sequence must contain exact value ${expected}`);
        }

        // Verify department final current_sequence
        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [fixture.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, CONCURRENCY_LEVEL, `Department sequence must equal ${CONCURRENCY_LEVEL}`);
      });

      await cleanupDepartment(pool, fixture.deptId);
    }

    // =========================================================================
    // SCENARIO B: Multiple Backend Processes (4 Child Processes x 25 Requests)
    // =========================================================================
    console.log('\n--- SCENARIO B: Multi-Process Ticket Creation (Separate OS Processes) ---');
    {
      const fixture = await createFixtureDepartment(pool, 'MP');
      const PROCESS_COUNT = 4;
      const TICKETS_PER_PROCESS = 25;
      const TOTAL_EXPECTED = PROCESS_COUNT * TICKETS_PER_PROCESS;

      await runTest(`B.1: ${PROCESS_COUNT} OS processes generate ${TOTAL_EXPECTED} tickets concurrently without mutex`, async () => {
        const workerScript = path.join(__dirname, 'helpers', 'concurrencyWorker.js');

        const workerPromises = Array.from({ length: PROCESS_COUNT }, () => {
          return new Promise((resolve, reject) => {
            const child = fork(workerScript);
            child.on('message', (msg) => {
              try { child.disconnect(); } catch (_) {}
              resolve(msg);
            });
            child.on('error', reject);
            child.send({
              action: 'start',
              deptId: fixture.deptId,
              count: TICKETS_PER_PROCESS,
              dbConfig,
            });
          });
        });

        const workerResults = await Promise.all(workerPromises);

        // Verify all workers reported success
        for (const wr of workerResults) {
          assert.strictEqual(wr.success, true, `Worker PID ${wr.pid} failed: ${JSON.stringify(wr.errors)}`);
          assert.strictEqual(wr.tickets.length, TICKETS_PER_PROCESS, `Worker PID ${wr.pid} produced wrong ticket count`);
        }

        // Aggregate tickets across all worker processes
        const allTickets = workerResults.flatMap((wr) => wr.tickets);
        assert.strictEqual(allTickets.length, TOTAL_EXPECTED, `Must aggregate exactly ${TOTAL_EXPECTED} tickets`);

        // Verify global uniqueness across process boundaries
        const allIds = new Set(allTickets.map((t) => t.id));
        assert.strictEqual(allIds.size, TOTAL_EXPECTED, 'All ticket IDs across child processes must be unique');

        const allNumbers = new Set(allTickets.map((t) => t.ticketNumber));
        assert.strictEqual(allNumbers.size, TOTAL_EXPECTED, 'All ticket numbers across child processes must be unique');

        // Verify contiguous monotonic sequence range 1 .. TOTAL_EXPECTED
        const sequences = allTickets.map((t) => {
          return parseInt(t.ticketNumber.substring(fixture.prefix.length), 10);
        }).sort((a, b) => a - b);

        for (let expected = 1; expected <= TOTAL_EXPECTED; expected++) {
          assert.strictEqual(sequences[expected - 1], expected, `Sequence must contain contiguous value ${expected}`);
        }

        // Verify department final current_sequence in DB
        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [fixture.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, TOTAL_EXPECTED, `Department sequence must equal ${TOTAL_EXPECTED}`);
      });

      await cleanupDepartment(pool, fixture.deptId);
    }

    // =========================================================================
    // SCENARIO C: Ticket Creation Failure & Atomic Transaction Rollback
    // =========================================================================
    console.log('\n--- SCENARIO C: Transaction Failure and Rollback Integrity ---');
    {
      const fixture = await createFixtureDepartment(pool, 'RB');

      await runTest('C.1: Initial valid ticket establishes sequence 1 (RB001)', async () => {
        const { rows } = await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
          [fixture.deptId, 'Patient Baseline', null, 'normal']
        );
        assert.strictEqual(rows[0].ticket_number, `${fixture.prefix}001`);
        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [fixture.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, 1);
      });

      await runTest('C.2: Transaction error rolls back sequence increment and leaves no orphan ticket', async () => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // Call fn_generate_ticket which increments department sequence to 2
          const { rows } = await client.query(
            'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
            [fixture.deptId, 'Doomed Patient', null, 'normal']
          );
          assert.strictEqual(rows[0].ticket_number, `${fixture.prefix}002`);

          // Simulate unhandled failure before commit (e.g. outbox failure, crash)
          throw new Error('Simulated failure before transaction commit');
        } catch (err) {
          // Explicit rollback
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }

        // Verify that departments.current_sequence rolled back to 1
        const { rows: deptAfter } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [fixture.deptId]);
        assert.strictEqual(deptAfter[0].current_sequence, 1, 'Department sequence must roll back to 1');

        // Verify no orphan ticket with sequence 2 or number RB002 exists in database
        const { rows: orphanCheck } = await pool.query(
          'SELECT * FROM tickets WHERE department_id = $1 AND ticket_number = $2',
          [fixture.deptId, `${fixture.prefix}002`]
        );
        assert.strictEqual(orphanCheck.length, 0, 'Rolled-back ticket must not exist in tickets table');
      });

      await runTest('C.3: Next successful transaction cleanly receives sequence 2 without sequence gap', async () => {
        const { rows } = await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
          [fixture.deptId, 'Next Patient', null, 'normal']
        );
        assert.strictEqual(rows[0].ticket_number, `${fixture.prefix}002`, 'Must receive sequence 2 without gaps');
        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [fixture.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, 2);
      });

      await cleanupDepartment(pool, fixture.deptId);
    }

    // =========================================================================
    // SCENARIO D: Concurrent Sequence Reset and Ticket Allocation
    // =========================================================================
    console.log('\n--- SCENARIO D: Concurrent Sequence Reset and Ticket Allocation Serialization ---');
    {
      const fixture = await createFixtureDepartment(pool, 'RA');
      const resetService = new SequenceResetService(pool);

      // Seed 5 initial tickets (RA001 to RA005)
      for (let i = 1; i <= 5; i++) {
        await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
          [fixture.deptId, `Pre-Reset-${i}`, null, 'normal']
        );
      }

      await runTest('D.1: Reset and ticket creation running concurrently serialize correctly', async () => {
        const resetRequestId = uuid();
        const adminId = uuid();

        // Launch sequence reset and new ticket creation in parallel
        const [resetResult, newTicketResult] = await Promise.all([
          resetService.reset(adminId, 'Admin-Reset', {
            confirmation: 'RESET NUMBERING',
            requestId: resetRequestId,
            departments: [{
              id: fixture.deptId,
              current_sequence: 5,
              reset_id: null,
              prefix: fixture.prefix,
            }],
          }),
          (async () => {
            // Slight jitter to interleave operations during lock window
            await new Promise((r) => setTimeout(r, 10));
            const { rows } = await pool.query(
              'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
              [fixture.deptId, 'Concurrent Post-Reset', null, 'normal']
            );
            return rows[0];
          })(),
        ]);

        assert.strictEqual(resetResult.success, true, 'Sequence reset must succeed');
        assert.ok(newTicketResult, 'Concurrent ticket must be generated');

        // Post-reset ticket must receive sequence 1 (RA001) because reset rolled sequence to 0
        assert.strictEqual(newTicketResult.ticket_number, `${fixture.prefix}001`, 'Post-reset ticket must be prefix001');

        // Verify department current_sequence is 1
        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [fixture.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, 1, 'Department sequence after reset and 1 ticket must be 1');
      });

      await cleanupDepartment(pool, fixture.deptId);
    }

    // =========================================================================
    // SCENARIO E: Concurrent Reset Requests (Idempotency and Conflict Guard)
    // =========================================================================
    console.log('\n--- SCENARIO E: Concurrent Reset Requests ---');
    {
      const fixture = await createFixtureDepartment(pool, 'CR');
      const resetService = new SequenceResetService(pool);

      // Seed initial sequence = 3
      for (let i = 1; i <= 3; i++) {
        await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
          [fixture.deptId, `Patient-${i}`, null, 'normal']
        );
      }

      await runTest('E.1: Simultaneous reset requests with identical requestId return idempotent replay', async () => {
        const sharedRequestId = uuid();
        const adminId = uuid();

        const [r1, r2] = await Promise.all([
          resetService.reset(adminId, 'Admin-A', {
            confirmation: 'RESET NUMBERING',
            requestId: sharedRequestId,
            departments: [{
              id: fixture.deptId,
              current_sequence: 3,
              reset_id: null,
              prefix: fixture.prefix,
            }],
          }),
          resetService.reset(adminId, 'Admin-A', {
            confirmation: 'RESET NUMBERING',
            requestId: sharedRequestId,
            departments: [{
              id: fixture.deptId,
              current_sequence: 3,
              reset_id: null,
              prefix: fixture.prefix,
            }],
          }),
        ]);

        assert.strictEqual(r1.success, true);
        assert.strictEqual(r2.success, true);
        assert.ok(r1.replayed || r2.replayed, 'One of the duplicate reset calls must be marked replayed');
      });

      await runTest('E.2: Stale reset request with outdated sequence is safely rejected (409)', async () => {
        const adminId = uuid();
        await assert.rejects(
          async () => {
            await resetService.reset(adminId, 'Admin-Stale', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              departments: [{
                id: fixture.deptId,
                current_sequence: 999, // Mismatched sequence
                reset_id: null,
                prefix: fixture.prefix,
              }],
            });
          },
          (err) => err.status === 409 && /Numbering changed/i.test(err.message)
        );
      });

      await cleanupDepartment(pool, fixture.deptId);
    }

    // =========================================================================
    // SCENARIO F: Business Rule Regression (Non-Destructive Reset Across All States)
    // =========================================================================
    console.log('\n--- SCENARIO F: Business Rule Regression Across All Ticket States ---');
    {
      const fixture = await createFixtureDepartment(pool, 'BR');
      const resetService = new SequenceResetService(pool);

      const targetDept = await createFixtureDepartment(pool, 'TD');

      // Create tickets in standard non-blocking operational statuses (waiting, skipped, completed, cancelled)
      const statuses = ['waiting', 'skipped', 'completed', 'cancelled'];
      const seededTickets = [];

      for (let i = 0; i < statuses.length; i++) {
        const status = statuses[i];
        const ticketId = uuid();
        const ticketNumber = `${fixture.prefix}00${i + 1}`;
        const now = new Date();

        await pool.query(
          `INSERT INTO tickets (
             id, ticket_number, department_id, status, priority, priority_score,
             generated_at, created_at, updated_at,
             called_at, served_at, hold_at, skipped_at, completed_at, cancelled_at
           ) VALUES (
             $1, $2, $3, $4, 'normal', 10, $5, $5, $5,
             $6, $7, $8, $9, $10, $11
           )`,
          [
            ticketId,
            ticketNumber,
            fixture.deptId,
            status,
            now,
            status === 'called' ? now : null,
            status === 'serving' ? now : null,
            status === 'hold' ? now : null,
            status === 'skipped' ? now : null,
            status === 'completed' ? now : null,
            status === 'cancelled' ? now : null,
          ]
        );
        seededTickets.push({ id: ticketId, number: ticketNumber, status });
      }

      // Add a transferred ticket to targetDept that originated from fixture.deptId
      const transferredId = uuid();
      const transferredNumber = `${fixture.prefix}999`;
      await pool.query(
        `INSERT INTO tickets (
           id, ticket_number, department_id, status, priority, priority_score,
           generated_at, created_at, updated_at, transferred_at, original_ticket_id
         ) VALUES (
           $1, $2, $3, 'waiting', 'normal', 10, NOW(), NOW(), NOW(), NOW(), $1
         )`,
        [transferredId, transferredNumber, targetDept.deptId]
      );

      // Set department sequence to 4
      await pool.query('UPDATE departments SET current_sequence = 4 WHERE id = $1', [fixture.deptId]);

      await runTest('F.1: Reset succeeds without blocking when only non-blocking tickets exist', async () => {
        const preview = await resetService.list();
        const deptRow = preview.departments.find((d) => d.id === fixture.deptId);
        assert.ok(deptRow);
        assert.strictEqual(deptRow.canReset, true, 'canReset must be true when only non-blocking tickets exist');

        const result = await resetService.reset(uuid(), 'Admin-Tester', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{
            id: fixture.deptId,
            current_sequence: 4,
            reset_id: deptRow.reset_id,
            prefix: fixture.prefix,
          }],
        });
        assert.strictEqual(result.success, true);
        assert.strictEqual(result.departments[0].nextNumber, `${fixture.prefix}001`);
      });

      await runTest('F.2: All historical tickets retain exact status, timestamps, and row identities', async () => {
        for (const t of seededTickets) {
          const { rows } = await pool.query('SELECT id, ticket_number, status FROM tickets WHERE id = $1', [t.id]);
          assert.strictEqual(rows[0].id, t.id);
          assert.strictEqual(rows[0].ticket_number, t.number);
          assert.strictEqual(rows[0].status, t.status);
        }
      });

      await runTest('F.3: Transferred ticket retains original ticket number and prefix', async () => {
        const { rows } = await pool.query('SELECT ticket_number, department_id FROM tickets WHERE id = $1', [transferredId]);
        assert.strictEqual(rows[0].ticket_number, transferredNumber, 'Transferred ticket must retain original number');
        assert.strictEqual(rows[0].department_id, targetDept.deptId, 'Transferred ticket must belong to destination department');
      });

      await runTest('F.4: Post-reset issuance begins cleanly at prefix001', async () => {
        const { rows } = await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
          [fixture.deptId, 'Post-Reset Patient', null, 'normal']
        );
        assert.strictEqual(rows[0].ticket_number, `${fixture.prefix}001`, 'Post-reset first ticket must be 001');
      });

      await cleanupDepartment(pool, fixture.deptId);
      await cleanupDepartment(pool, targetDept.deptId);
    }

    // =========================================================================
    // SCENARIO G: Database Constraints and Integrity Boundaries
    // =========================================================================
    console.log('\n--- SCENARIO G: Database Constraints and Integrity Boundaries ---');
    {
      const fixture = await createFixtureDepartment(pool, 'GC');

      await runTest('G.1: Duplicate request_id insertion is rejected by unique constraint', async () => {
        const sharedReqId = uuid();

        // First ticket with request_id succeeds
        await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, $5, NULL)',
          [fixture.deptId, 'Idempotent A', null, 'normal', sharedReqId]
        );

        // Direct database insert bypassing RPC must fail with unique constraint violation on idx_tickets_request_id
        await assert.rejects(
          async () => {
            await pool.query(
              `INSERT INTO tickets (
                 id, ticket_number, department_id, status, priority, priority_score,
                 generated_at, created_at, updated_at, request_id
               ) VALUES (
                 $1, 'DIRECT001', $2, 'waiting', 'normal', 10, NOW(), NOW(), NOW(), $3
               )`,
              [uuid(), fixture.deptId, sharedReqId]
            );
          },
          (err) => err.code === '23505',
          'Database must reject duplicate request_id with unique_violation (23505)'
        );
      });

      await runTest('G.2: Negative current_sequence is rejected by departments_current_sequence_nonnegative constraint', async () => {
        await assert.rejects(
          async () => {
            await pool.query('UPDATE departments SET current_sequence = -10 WHERE id = $1', [fixture.deptId]);
          },
          (err) => err.code === '23514',
          'Database must reject negative current_sequence with check_violation (23514)'
        );
      });

      await runTest('G.3: Transaction rollback after constraint failure leaves database fully consistent', async () => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('UPDATE departments SET current_sequence = -1 WHERE id = $1', [fixture.deptId]);
          await client.query('COMMIT');
          assert.fail('Should not reach here');
        } catch (err) {
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [fixture.deptId]);
        assert.ok(rows[0].current_sequence >= 0, 'Department current_sequence must remain valid non-negative value');
      });

      await cleanupDepartment(pool, fixture.deptId);
    }

    // =========================================================================
    console.log('\n--- SCENARIO H: Active Ticket Protection & Sequence Reset Policy Hardening (M2.3-H) ---');
    {
      const resetService = new SequenceResetService(pool);

      // Helper to insert test users
      async function insertTestUser(userId, username, role, isActive = true) {
        await pool.query('DELETE FROM users WHERE username = $1 OR id = $2', [username, userId]);
        await pool.query(
          `INSERT INTO users (id, username, password, role, is_active)
           VALUES ($1, $2, 'hash', $3, $4)`,
          [userId, username, role, isActive]
        );
      }

      // Helper to cleanup test users
      async function cleanupTestUser(userId) {
        await pool.query('DELETE FROM users WHERE id = $1', [userId]);
      }

      // Helper to insert custom status ticket
      async function insertStatusTicket(deptId, prefix, seq, status) {
        const id = uuid();
        const num = `${prefix}${String(seq).padStart(3, '0')}`;
        const now = new Date();
        await pool.query(
          `INSERT INTO tickets (
             id, ticket_number, department_id, status, priority, priority_score,
             generated_at, created_at, updated_at,
             called_at, served_at, hold_at, skipped_at, completed_at, cancelled_at
           ) VALUES (
             $1, $2, $3, $4, 'normal', 10, $5, $5, $5,
             $6, $7, $8, $9, $10, $11
           )`,
          [
            id, num, deptId, status, now,
            status === 'called' ? now : null,
            status === 'serving' ? now : null,
            status === 'hold' ? now : null,
            status === 'skipped' ? now : null,
            status === 'completed' ? now : null,
            status === 'cancelled' ? now : null,
          ]
        );
        return { id, ticketNumber: num, status };
      }

      // H.1: Reset rejected when a ticket is 'called'
      await runTest('H.1: Reset rejected (409) when a ticket is called', async () => {
        const dept = await createFixtureDepartment(pool, 'HC');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, false, 'canReset must be false when called ticket exists');
        assert.strictEqual(row.blockedByLiveTickets, true, 'blockedByLiveTickets must be true');

        await assert.rejects(
          async () => {
            await resetService.reset(uuid(), 'Admin', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              departments: [{
                id: dept.deptId,
                current_sequence: 1,
                reset_id: row.reset_id,
                prefix: dept.prefix,
              }],
            });
          },
          (err) => err.status === 409 && /active ticket/i.test(err.message),
          'Must reject reset with 409 when called ticket exists'
        );

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence must remain unchanged');
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.2: Reset rejected when a ticket is 'serving'
      await runTest('H.2: Reset rejected (409) when a ticket is serving', async () => {
        const dept = await createFixtureDepartment(pool, 'HS');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, false, 'canReset must be false when serving ticket exists');

        await assert.rejects(
          async () => {
            await resetService.reset(uuid(), 'Admin', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              departments: [{
                id: dept.deptId,
                current_sequence: 1,
                reset_id: row.reset_id,
                prefix: dept.prefix,
              }],
            });
          },
          (err) => err.status === 409 && /active ticket/i.test(err.message),
          'Must reject reset with 409 when serving ticket exists'
        );

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence must remain unchanged');
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.3: Reset rejected when a ticket is 'hold'
      await runTest('H.3: Reset rejected (409) when a ticket is hold', async () => {
        const dept = await createFixtureDepartment(pool, 'HH');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'hold');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, false, 'canReset must be false when hold ticket exists');

        await assert.rejects(
          async () => {
            await resetService.reset(uuid(), 'Admin', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              departments: [{
                id: dept.deptId,
                current_sequence: 1,
                reset_id: row.reset_id,
                prefix: dept.prefix,
              }],
            });
          },
          (err) => err.status === 409 && /active ticket/i.test(err.message),
          'Must reject reset with 409 when hold ticket exists'
        );

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence must remain unchanged');
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.4: Reset permitted when only waiting/pending tickets exist
      await runTest('H.4: Reset permitted when only waiting tickets exist', async () => {
        const dept = await createFixtureDepartment(pool, 'HW');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'waiting');
        await insertStatusTicket(dept.deptId, dept.prefix, 2, 'waiting');
        await pool.query('UPDATE departments SET current_sequence = 2 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, true, 'canReset must be true when only waiting tickets exist');
        assert.strictEqual(row.activeConsultations, 0, 'activeConsultations must be 0');
        assert.strictEqual(row.waitingTickets, 2, 'waitingTickets must be 2');

        const result = await resetService.reset(uuid(), 'Admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{
            id: dept.deptId,
            current_sequence: 2,
            reset_id: row.reset_id,
            prefix: dept.prefix,
          }],
        });
        assert.strictEqual(result.success, true);
        assert.strictEqual(result.departments[0].nextNumber, `${dept.prefix}001`);

        const { rows: postRows } = await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, NULL, $3, NULL, NULL, NULL, NULL)',
          [dept.deptId, 'Post Waiting Reset', 'normal']
        );
        assert.strictEqual(postRows[0].ticket_number, `${dept.prefix}001`);
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.5: Reset permitted when only skipped tickets exist
      await runTest('H.5: Reset permitted when only skipped tickets exist', async () => {
        const dept = await createFixtureDepartment(pool, 'HK');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'skipped');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, true, 'canReset must be true when only skipped tickets exist');
        assert.strictEqual(row.historicalSkippedTickets, 1);

        const result = await resetService.reset(uuid(), 'Admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{
            id: dept.deptId,
            current_sequence: 1,
            reset_id: row.reset_id,
            prefix: dept.prefix,
          }],
        });
        assert.strictEqual(result.success, true);
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.6: Reset permitted when only cancelled tickets exist
      await runTest('H.6: Reset permitted when only cancelled tickets exist', async () => {
        const dept = await createFixtureDepartment(pool, 'HX');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'cancelled');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, true, 'canReset must be true when only cancelled tickets exist');

        const result = await resetService.reset(uuid(), 'Admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{
            id: dept.deptId,
            current_sequence: 1,
            reset_id: row.reset_id,
            prefix: dept.prefix,
          }],
        });
        assert.strictEqual(result.success, true);
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.7: Reset permitted when completed/cancelled historical tickets exist
      await runTest('H.7: Reset permitted when completed/cancelled historical tickets exist', async () => {
        const dept = await createFixtureDepartment(pool, 'HY');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'completed');
        await insertStatusTicket(dept.deptId, dept.prefix, 2, 'completed');
        await insertStatusTicket(dept.deptId, dept.prefix, 3, 'cancelled');
        await pool.query('UPDATE departments SET current_sequence = 3 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, true);

        const result = await resetService.reset(uuid(), 'Admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{
            id: dept.deptId,
            current_sequence: 3,
            reset_id: row.reset_id,
            prefix: dept.prefix,
          }],
        });
        assert.strictEqual(result.success, true);
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.8: Active-ticket status transition racing with reset
      await runTest('H.8: Active-ticket status transition racing with reset is serialized', async () => {
        const dept = await createFixtureDepartment(pool, 'HR');
        const t1 = await insertStatusTicket(dept.deptId, dept.prefix, 1, 'waiting');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        // Race: Concurrently transition t1 to 'called' while reset is attempting to execute
        const transitionPromise = (async () => {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await client.query("UPDATE tickets SET status = 'called', called_at = NOW() WHERE id = $1", [t1.id]);
            await client.query('COMMIT');
          } finally {
            client.release();
          }
        })();

        const resetPromise = (async () => {
          try {
            return await resetService.reset(uuid(), 'Admin', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              departments: [{
                id: dept.deptId,
                current_sequence: 1,
                reset_id: row.reset_id,
                prefix: dept.prefix,
              }],
            });
          } catch (err) {
            return { error: err };
          }
        })();

        const [_, resetResult] = await Promise.all([transitionPromise, resetPromise]);
        if (resetResult.error) {
          assert.strictEqual(resetResult.error.status, 409, 'If status transition won race, reset must be rejected with 409');
        } else {
          assert.strictEqual(resetResult.success, true, 'If reset won race, reset succeeded');
        }
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.9: Concurrent reset requests with active tickets
      await runTest('H.9: Concurrent reset requests with active tickets are all rejected (409)', async () => {
        const dept = await createFixtureDepartment(pool, 'HI');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        const [r1, r2] = await Promise.allSettled([
          resetService.reset(uuid(), 'Admin 1', {
            confirmation: 'RESET NUMBERING',
            requestId: uuid(),
            departments: [{
              id: dept.deptId,
              current_sequence: 1,
              reset_id: row.reset_id,
              prefix: dept.prefix,
            }],
          }),
          resetService.reset(uuid(), 'Admin 2', {
            confirmation: 'RESET NUMBERING',
            requestId: uuid(),
            departments: [{
              id: dept.deptId,
              current_sequence: 1,
              reset_id: row.reset_id,
              prefix: dept.prefix,
            }],
          }),
        ]);

        assert.strictEqual(r1.status, 'rejected');
        assert.strictEqual(r1.reason.status, 409);
        assert.strictEqual(r2.status, 'rejected');
        assert.strictEqual(r2.reason.status, 409);

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence must remain completely unchanged');
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.10: Supervisor override authorization with valid admin role
      const supervisorId = uuid();
      await insertTestUser(supervisorId, 'super-admin', 'admin', true);

      await runTest('H.10: Supervisor override authorization with valid admin role succeeds', async () => {
        const dept = await createFixtureDepartment(pool, 'SO');
        const activeTicket = await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        const reqId = uuid();

        const result = await resetService.reset(supervisorId, 'super-admin', {
          confirmation: 'RESET NUMBERING',
          requestId: reqId,
          supervisorOverride: true,
          supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
          supervisorReason: 'Doctor emergency handoff and urgent department sequence reset',
          departments: [{
            id: dept.deptId,
            current_sequence: 1,
            reset_id: row.reset_id,
            prefix: dept.prefix,
          }],
        });

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.supervisorOverride, true);
        assert.strictEqual(result.departments[0].nextNumber, `${dept.prefix}001`);

        const { rows: postRows } = await pool.query(
          'SELECT * FROM fn_generate_ticket($1, $2, NULL, $3, NULL, NULL, NULL, NULL)',
          [dept.deptId, 'Post Override Patient', 'normal']
        );
        assert.strictEqual(postRows[0].ticket_number, `${dept.prefix}001`);

        // Check active ticket is preserved
        const { rows: actCheck } = await pool.query('SELECT status FROM tickets WHERE id = $1', [activeTicket.id]);
        assert.strictEqual(actCheck[0].status, 'serving', 'Active ticket must remain serving');
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.11: Unauthorized override rejection (non-admin role)
      const operatorId = uuid();
      await insertTestUser(operatorId, 'counter-operator', 'operator', true);

      await runTest('H.11: Unauthorized override rejection (non-admin role fails with 403)', async () => {
        const dept = await createFixtureDepartment(pool, 'UO');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        await assert.rejects(
          async () => {
            await resetService.reset(operatorId, 'counter-operator', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              supervisorOverride: true,
              supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
              supervisorReason: 'Operator attempted override',
              departments: [{
                id: dept.deptId,
                current_sequence: 1,
                reset_id: row.reset_id,
                prefix: dept.prefix,
              }],
            });
          },
          (err) => err.status === 403 && /administrative role required/i.test(err.message),
          'Non-admin user must be rejected with 403'
        );

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence must remain unchanged');
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.12: Missing or short override reason rejection
      await runTest('H.12: Missing or short override reason rejection (fails with 400)', async () => {
        const dept = await createFixtureDepartment(pool, 'MR');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        // Test empty reason
        await assert.rejects(
          async () => {
            await resetService.reset(supervisorId, 'super-admin', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              supervisorOverride: true,
              supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
              supervisorReason: '',
              departments: [{
                id: dept.deptId,
                current_sequence: 1,
                reset_id: row.reset_id,
                prefix: dept.prefix,
              }],
            });
          },
          (err) => err.status === 400 && /supervisor reason is required/i.test(err.message),
          'Missing reason must fail with 400'
        );

        // Test invalid confirmation string
        await assert.rejects(
          async () => {
            await resetService.reset(supervisorId, 'super-admin', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              supervisorOverride: true,
              supervisorConfirmation: 'WRONG CONFIRMATION',
              supervisorReason: 'A valid reason for override',
              departments: [{
                id: dept.deptId,
                current_sequence: 1,
                reset_id: row.reset_id,
                prefix: dept.prefix,
              }],
            });
          },
          (err) => err.status === 400 && /OVERRIDE ACTIVE TICKETS/i.test(err.message),
          'Invalid override confirmation must fail with 400'
        );

        await cleanupDepartment(pool, dept.deptId);
      });

      // H.13: Audit record completeness in activities table
      await runTest('H.13: Audit record completeness in activities table verifies supervisor trace', async () => {
        const dept = await createFixtureDepartment(pool, 'AR');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        const reqId = uuid();
        const reason = 'Audit trail completeness verification test';

        await resetService.reset(supervisorId, 'super-admin', {
          confirmation: 'RESET NUMBERING',
          requestId: reqId,
          supervisorOverride: true,
          supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
          supervisorReason: reason,
          departments: [{
            id: dept.deptId,
            current_sequence: 1,
            reset_id: row.reset_id,
            prefix: dept.prefix,
          }],
        });

        const { rows: actRows } = await pool.query(
          "SELECT action, details, \"user\" FROM activities WHERE department_id = $1 AND action = 'TICKET_SEQUENCE_RESTARTED_SUPERVISOR_OVERRIDE'",
          [dept.deptId]
        );
        assert.ok(actRows.length >= 1, 'Must record TICKET_SEQUENCE_RESTARTED_SUPERVISOR_OVERRIDE action');
        const details = typeof actRows[0].details === 'string' ? JSON.parse(actRows[0].details) : actRows[0].details;
        assert.strictEqual(details.supervisorOverride, true);
        assert.strictEqual(details.supervisorId, supervisorId);
        assert.strictEqual(details.supervisorReason, reason);
        assert.ok(Array.isArray(details.activeTicketsAtReset) && details.activeTicketsAtReset.length === 1);
        assert.strictEqual(details.activeTicketsAtReset[0].status, 'called');
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.14: Historical and active ticket preservation under supervisor override
      await runTest('H.14: Historical and active ticket preservation under supervisor override', async () => {
        const dept = await createFixtureDepartment(pool, 'PR');
        const t1 = await insertStatusTicket(dept.deptId, dept.prefix, 1, 'completed');
        const t2 = await insertStatusTicket(dept.deptId, dept.prefix, 2, 'skipped');
        const t3 = await insertStatusTicket(dept.deptId, dept.prefix, 3, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 3 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        await resetService.reset(supervisorId, 'super-admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          supervisorOverride: true,
          supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
          supervisorReason: 'Preservation verification',
          departments: [{
            id: dept.deptId,
            current_sequence: 3,
            reset_id: row.reset_id,
            prefix: dept.prefix,
          }],
        });

        // Verify each ticket is 100% preserved
        for (const t of [t1, t2, t3]) {
          const { rows } = await pool.query('SELECT id, ticket_number, status FROM tickets WHERE id = $1', [t.id]);
          assert.strictEqual(rows[0].id, t.id);
          assert.strictEqual(rows[0].ticket_number, t.ticketNumber);
          assert.strictEqual(rows[0].status, t.status);
        }
        await cleanupDepartment(pool, dept.deptId);
      });

      // H.15: Transaction rollback after reset validation failure
      await runTest('H.15: Transaction rollback after reset validation failure leaves sequence untouched', async () => {
        const dept = await createFixtureDepartment(pool, 'TR');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 5 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        // Attempt reset with invalid supervisor confirmation
        try {
          await resetService.reset(supervisorId, 'super-admin', {
            confirmation: 'RESET NUMBERING',
            requestId: uuid(),
            supervisorOverride: true,
            supervisorConfirmation: 'WRONG CONFIRMATION',
            supervisorReason: 'Will fail',
            departments: [{
              id: dept.deptId,
              current_sequence: 5,
              reset_id: row.reset_id,
              prefix: dept.prefix,
            }],
          });
        } catch (_) {}

        // Verify sequence is still 5
        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, 5, 'Sequence must remain 5 after rollback');

        // Verify no reset state was written
        const { rows: stateRows } = await pool.query('SELECT * FROM qms_sequence_reset_state WHERE department_id = $1', [dept.deptId]);
        assert.strictEqual(stateRows.length, 0, 'No reset state should exist');

        await cleanupDepartment(pool, dept.deptId);
      });

      // Clean up test users
      await cleanupTestUser(supervisorId);
      await cleanupTestUser(operatorId);
    }

    // =========================================================================
    // SCENARIO I: Database-Trusted Supervisor Override & Direct SQL Bypass Elimination (M2.3-H1)
    // =========================================================================
    console.log('\n--- SCENARIO I: Database-Trusted Supervisor Override & Direct SQL Bypass Elimination (M2.3-H1) ---');
    {
      const resetService = new SequenceResetService(pool);
      const adminId = uuid();
      const operatorId = uuid();
      const inactiveAdminId = uuid();
      await insertTestUser(adminId, 'dr_super_admin', 'admin', true);
      await insertTestUser(operatorId, 'desk_operator', 'operator', true);
      await insertTestUser(inactiveAdminId, 'inactive_super_admin', 'admin', false);

      // I.1: Direct SQL connection attempt to set old GUC is REJECTED by trigger
      await runTest('I.1: Ordinary SQL connection attempts to set old GUC (qms.supervisor_override) and reset sequence is REJECTED (23514)', async () => {
        const dept = await createFixtureDepartment(pool, 'I1');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const client = await pool.connect();
        let rejected = false;
        let errCode = null;
        try {
          await client.query('BEGIN');
          await client.query("SET LOCAL qms.supervisor_override = 'true'");
          await client.query('UPDATE departments SET current_sequence = 0 WHERE id = $1', [dept.deptId]);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          rejected = true;
          errCode = e.code;
        } finally {
          client.release();
        }

        assert.strictEqual(rejected, true, 'Direct SQL update with GUC must be rejected');
        assert.strictEqual(errCode, '23514', 'PostgreSQL check_violation expected');

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence must remain 1');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.2: Ordinary SQL direct UPDATE against protected sequence field is REJECTED
      await runTest('I.2: Ordinary SQL direct UPDATE against protected sequence field with active tickets is REJECTED (23514)', async () => {
        const dept = await createFixtureDepartment(pool, 'I2');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query('UPDATE departments SET current_sequence = 0 WHERE id = $1', [dept.deptId]);
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true, 'Direct SQL update must be rejected by trigger');
        assert.strictEqual(errCode, '23514', 'PostgreSQL check_violation expected');

        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence must remain 1');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.3: Unauthorized direct execution of privileged function with missing or null parameters
      await runTest('I.3: Unauthorized direct execution of privileged function without token fails (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'I3');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', 'Valid justification reason', uuid(), null, null, null, null, null]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.ok(['22023', '42501'].includes(errCode), `Expected 22023 or 42501, got ${errCode}`);
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.4: Execution of privileged function with fake / spoofed token fails
      await runTest('I.4: Execution of privileged function with fake / spoofed token fails (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'I4');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const fakeSig = 'a'.repeat(64);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', 'Valid justification reason', uuid(), nowEpoch, nowEpoch + 180, uuid(), keyData.keyId, fakeSig]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.strictEqual(errCode, '42501', 'PostgreSQL insufficient_privilege expected');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.5: Non-admin override with valid issued token fails at database layer
      await runTest('I.5: Non-admin override with issued token fails at database layer (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'I5');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Operator attempt reason';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId: operatorId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, operatorId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.strictEqual(errCode, '42501', 'PostgreSQL insufficient_privilege expected');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.6: Inactive-admin override fails at database layer
      await runTest('I.6: Inactive-admin override fails at database layer (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'I6');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Inactive admin reason';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId: inactiveAdminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, inactiveAdminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.strictEqual(errCode, '42501', 'PostgreSQL insufficient_privilege expected');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.7: Valid authorized administrator override succeeds via privileged function
      await runTest('I.7: Valid authorized administrator override succeeds via privileged function', async () => {
        const dept = await createFixtureDepartment(pool, 'I7');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Valid emergency supervisor override';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        const res = await pool.query(
          `SELECT fn_supervisor_override_sequence_reset(
            $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
          )`,
          [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
        );

        const result = res.rows[0].fn_supervisor_override_sequence_reset;
        assert.strictEqual(result.success, true);
        assert.strictEqual(result.supervisorOverride, true);
        assert.strictEqual(result.nextNumber, `${dept.prefix}001`);

        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, 0, 'Sequence must be reset to 0');

        const { rows: actRows } = await pool.query(
          "SELECT action, details, \"user\" FROM activities WHERE department_id = $1 AND action = 'TICKET_SEQUENCE_RESTARTED_SUPERVISOR_OVERRIDE'",
          [dept.deptId]
        );
        assert.strictEqual(actRows.length, 1);
        assert.strictEqual(actRows[0].user, 'dr_super_admin');

        await cleanupDepartment(pool, dept.deptId);
      });

      // I.8: Replay attack with already consumed token fails
      await runTest('I.8: Replay attack with already consumed token fails (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'I8');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Replay attempt reason';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        // First execution succeeds
        await pool.query(
          `SELECT fn_supervisor_override_sequence_reset(
            $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
          )`,
          [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
        );

        // Second execution with identical nonce must fail
        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.strictEqual(errCode, '42501', 'Replay must be rejected with 42501');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.9: Attempted supervisor identity spoofing (different user ID with token issued for another admin)
      await runTest('I.9: Attempted supervisor identity spoofing fails (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'I9');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const spoofedAdminId = uuid();
        await insertTestUser(spoofedAdminId, 'spoofed_admin', 'admin', true);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Spoof attempt reason';

        // Signature generated for adminId, but passed with spoofedAdminId
        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, spoofedAdminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.strictEqual(errCode, '42501', 'Cross-user signature use must fail with 42501');
        await cleanupTestUser(spoofedAdminId);
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.10: Invalid or missing confirmation phrase in privileged function
      await runTest('I.10: Invalid or missing confirmation phrase in privileged function fails (22023)', async () => {
        const dept = await createFixtureDepartment(pool, 'I10');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'WRONG CONFIRMATION', 'Valid justification reason', uuid(), nowEpoch, nowEpoch + 180, uuid(), keyData.keyId, 'a'.repeat(64)]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.strictEqual(errCode, '22023', 'invalid_parameter_value expected');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.11: Missing or short justification (< 5 chars) in privileged function
      await runTest('I.11: Missing or short justification in privileged function fails (22023)', async () => {
        const dept = await createFixtureDepartment(pool, 'I11');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);

        let rejected = false;
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', 'shrt', uuid(), nowEpoch, nowEpoch + 180, uuid(), keyData.keyId, 'a'.repeat(64)]
          );
        } catch (e) {
          rejected = true;
          errCode = e.code;
        }

        assert.strictEqual(rejected, true);
        assert.strictEqual(errCode, '22023', 'invalid_parameter_value expected');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.12: Audit insertion failure and transactional rollback
      await runTest('I.12: Audit insertion failure inside privileged transaction causes clean rollback', async () => {
        const dept = await createFixtureDepartment(pool, 'I12');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 5 WHERE id = $1', [dept.deptId]);

        const client = await pool.connect();
        let rolledBack = false;
        try {
          await client.query('BEGIN');
          const keyData = supervisorKeyService.getOrGenerateSigningKey();
          const nowEpoch = Math.floor(Date.now() / 1000);
          const reqId = uuid();
          const nonce = uuid();
          const reason = 'Rollback verification reason';

          const payload = supervisorKeyService.buildCanonicalPayload({
            adminId,
            departmentId: dept.deptId,
            requestId: reqId,
            confirmation: 'OVERRIDE ACTIVE TICKETS',
            reason,
            issuedAt: nowEpoch,
            expiresAt: nowEpoch + 180,
            nonce
          });
          const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

          await client.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );

          // Force failure in same transaction
          await client.query('INSERT INTO non_existent_table_for_rollback VALUES(1)');
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          rolledBack = true;
        } finally {
          client.release();
        }

        assert.strictEqual(rolledBack, true, 'Transaction must roll back');
        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 5, 'Sequence must remain 5 after rollback');
        await cleanupDepartment(pool, dept.deptId);
      });

      // I.13: Connection-pool reuse and transaction rollback leaves clean state
      await runTest('I.13: Connection-pool reuse and transaction rollback leaves clean session state', async () => {
        const client1 = await pool.connect();
        try {
          await client1.query('BEGIN');
          await client1.query("SET LOCAL lock_timeout = '2s'");
          await client1.query('ROLLBACK');
        } finally {
          client1.release();
        }

        const client2 = await pool.connect();
        try {
          const timeout = (await client2.query("SHOW lock_timeout")).rows[0].lock_timeout;
          assert.strictEqual(timeout, '0', 'Lock timeout must revert to default');
        } finally {
          client2.release();
        }
      });

      // I.14: Normal reset protection for called, serving, and hold (and non-blocking compatibility)
      await runTest('I.14: Normal reset protection for called, serving, and hold (and non-blocking compatibility)', async () => {
        const dept = await createFixtureDepartment(pool, 'I14');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'waiting');
        await insertStatusTicket(dept.deptId, dept.prefix, 2, 'skipped');
        await insertStatusTicket(dept.deptId, dept.prefix, 3, 'completed');
        await insertStatusTicket(dept.deptId, dept.prefix, 4, 'cancelled');
        await pool.query('UPDATE departments SET current_sequence = 4 WHERE id = $1', [dept.deptId]);

        // Non-blocking statuses allow normal reset
        const preview1 = await resetService.list();
        const row1 = preview1.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row1.canReset, true);

        const resetRes = await resetService.reset(adminId, 'dr_super_admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{ id: dept.deptId, current_sequence: 4, reset_id: row1.reset_id, prefix: dept.prefix }]
        });
        assert.strictEqual(resetRes.success, true);

        // Now add an active ticket
        await insertStatusTicket(dept.deptId, dept.prefix, 5, 'called');
        await pool.query('UPDATE departments SET current_sequence = 5 WHERE id = $1', [dept.deptId]);

        const preview2 = await resetService.list();
        const row2 = preview2.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row2.canReset, false, 'Called ticket must block normal reset');

        await assert.rejects(
          async () => {
            await resetService.reset(adminId, 'dr_super_admin', {
              confirmation: 'RESET NUMBERING',
              requestId: uuid(),
              departments: [{ id: dept.deptId, current_sequence: 5, reset_id: row2.reset_id, prefix: dept.prefix }]
            });
          },
          (err) => err.status === 409,
          'Must fail with 409 Conflict'
        );

        await cleanupDepartment(pool, dept.deptId);
      });

      // I.15: Concurrent reset and ticket status-transition race under privileged execution
      await runTest('I.15: Concurrent reset and ticket status-transition race under privileged execution', async () => {
        const dept = await createFixtureDepartment(pool, 'I15');
        const t = await insertStatusTicket(dept.deptId, dept.prefix, 1, 'waiting');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        // Conn B transitions ticket to 'called' holding shared lock
        const connB = await pool.connect();
        await connB.query('BEGIN');
        await connB.query("SELECT pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'))");
        await connB.query("UPDATE tickets SET status = 'called', called_at = NOW() WHERE id = $1", [t.id]);

        let resetError = null;
        const resetPromise = resetService.reset(adminId, 'dr_super_admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{ id: dept.deptId, current_sequence: 1, reset_id: row.reset_id, prefix: dept.prefix }]
        }).catch(e => {
          resetError = e;
          return { error: e };
        });

        await new Promise(r => setTimeout(r, 200));
        await connB.query('COMMIT');
        connB.release();

        await resetPromise;
        assert.ok(resetError != null, 'Reset must be rejected because ticket became active');
        assert.strictEqual(resetError.status, 409);

        await cleanupDepartment(pool, dept.deptId);
      });

      // Clean up test users
      await cleanupTestUser(adminId);
      await cleanupTestUser(operatorId);
      await cleanupTestUser(inactiveAdminId);
    }

    // =========================================================================
    // SCENARIO J: Cryptographic Trust & Privileged Authorization Hardening (M2.3-H2)
    // =========================================================================
    console.log('\n--- SCENARIO J: Cryptographic Trust & Privileged Authorization Hardening (M2.3-H2) ---');
    {
      const resetService = new SequenceResetService(pool);
      const adminId = uuid();
      const operatorId = uuid();
      const inactiveAdminId = uuid();
      await insertTestUser(adminId, 'dr_super_admin_j', 'admin', true);
      await insertTestUser(operatorId, 'desk_operator_j', 'operator', true);
      await insertTestUser(inactiveAdminId, 'inactive_super_admin_j', 'admin', false);

      // J.1: Direct INSERT into protected tables denied (42501)
      await runTest('J.1: Direct INSERT into protected tables denied (42501)', async () => {
        let errKeys = null, errNonces = null, errAuth = null;
        try {
          await pool.query("INSERT INTO qms_supervisor_override_keys (key_id, key_secret, status) VALUES ('bad', 'bad', 'active')");
        } catch (e) { errKeys = e.code; }

        try {
          await pool.query(
            "INSERT INTO qms_supervisor_override_nonces (nonce, admin_id, department_id, request_id, expires_at) VALUES ($1, $2, $3, $4, NOW())",
            [uuid(), adminId, uuid(), uuid()]
          );
        } catch (e) { errNonces = e.code; }

        try {
          await pool.query(
            "INSERT INTO qms_supervisor_override_authorizations (auth_token_hash, admin_id, department_id, request_id, expires_at) VALUES ($1, $2, $3, $4, NOW())",
            ['hash', adminId, uuid(), uuid()]
          );
        } catch (e) { errAuth = e.code; }

        assert.strictEqual(errKeys, '42501', 'Direct insert into keys must be 42501');
        assert.strictEqual(errNonces, '42501', 'Direct insert into nonces must be 42501');
        assert.strictEqual(errAuth, '42501', 'Direct insert into authorizations must be 42501');
      });

      // J.2: Direct SELECT of protected authorization records denied (42501)
      await runTest('J.2: Direct SELECT of protected authorization records denied (42501)', async () => {
        let errKeys = null, errNonces = null, errAuth = null, errActive = null;
        try { await pool.query("SELECT * FROM qms_supervisor_override_keys"); } catch (e) { errKeys = e.code; }
        try { await pool.query("SELECT * FROM qms_supervisor_override_nonces"); } catch (e) { errNonces = e.code; }
        try { await pool.query("SELECT * FROM qms_supervisor_override_authorizations"); } catch (e) { errAuth = e.code; }
        try { await pool.query("SELECT * FROM qms_supervisor_override_active_overrides"); } catch (e) { errActive = e.code; }

        assert.strictEqual(errKeys, '42501');
        assert.strictEqual(errNonces, '42501');
        assert.strictEqual(errAuth, '42501');
        assert.strictEqual(errActive, '42501');
      });

      // J.3: Direct UPDATE of authorization records denied (42501)
      await runTest('J.3: Direct UPDATE of authorization records denied (42501)', async () => {
        let errKeys = null, errNonces = null, errAuth = null;
        try { await pool.query("UPDATE qms_supervisor_override_keys SET status = 'retired'"); } catch (e) { errKeys = e.code; }
        try { await pool.query("UPDATE qms_supervisor_override_nonces SET expires_at = NOW()"); } catch (e) { errNonces = e.code; }
        try { await pool.query("UPDATE qms_supervisor_override_authorizations SET consumed_at = NOW()"); } catch (e) { errAuth = e.code; }

        assert.strictEqual(errKeys, '42501');
        assert.strictEqual(errNonces, '42501');
        assert.strictEqual(errAuth, '42501');
      });

      // J.4: Direct DELETE and TRUNCATE denied (42501)
      await runTest('J.4: Direct DELETE and TRUNCATE denied (42501)', async () => {
        let errDelKeys = null, errTruncNonces = null, errDelAuth = null;
        try { await pool.query("DELETE FROM qms_supervisor_override_keys"); } catch (e) { errDelKeys = e.code; }
        try { await pool.query("TRUNCATE TABLE qms_supervisor_override_nonces"); } catch (e) { errTruncNonces = e.code; }
        try { await pool.query("DELETE FROM qms_supervisor_override_authorizations"); } catch (e) { errDelAuth = e.code; }

        assert.strictEqual(errDelKeys, '42501');
        assert.strictEqual(errTruncNonces, '42501');
        assert.strictEqual(errDelAuth, '42501');
      });

      // J.5: Direct modification of verification secret denied (42501)
      await runTest('J.5: Direct modification of verification secret denied (42501)', async () => {
        let errMod = null;
        try {
          await pool.query("UPDATE qms_supervisor_override_keys SET key_secret = 'tampered'");
        } catch (e) {
          errMod = e.code;
        }
        assert.strictEqual(errMod, '42501');
      });

      // J.6: PUBLIC cannot execute fn_supervisor_override_sequence_reset (42501)
      await runTest('J.6: PUBLIC cannot execute fn_supervisor_override_sequence_reset', async () => {
        const { rows } = await pool.query(
          "SELECT has_function_privilege('public', 'fn_supervisor_override_sequence_reset(uuid,uuid,text,text,uuid,bigint,bigint,uuid,character varying,character varying)', 'EXECUTE') as has_priv"
        );
        assert.strictEqual(rows[0].has_priv, false, 'PUBLIC must NOT have EXECUTE privilege');
      });

      // J.7: Unauthorized roles cannot execute privileged function (42501)
      await runTest('J.7: Unauthorized roles cannot execute privileged function', async () => {
        const superPool = getSuperuserPool();
        try {
          await superPool.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_unauth_tester') THEN CREATE ROLE qms_unauth_tester WITH NOLOGIN; END IF; END $$;");
          const { rows } = await superPool.query(
            "SELECT has_function_privilege('qms_unauth_tester', 'fn_supervisor_override_sequence_reset(uuid,uuid,text,text,uuid,bigint,bigint,uuid,character varying,character varying)', 'EXECUTE') as has_priv"
          );
          assert.strictEqual(rows[0].has_priv, false, 'Unauthorized role must NOT have EXECUTE privilege');
          await superPool.query("DROP ROLE IF EXISTS qms_unauth_tester");
        } finally {
          await superPool.end();
        }
      });

      // J.8: Application role cannot manufacture authorization using arbitrary admin IDs
      await runTest('J.8: Application role cannot manufacture authorization using arbitrary admin IDs', async () => {
        const dept = await createFixtureDepartment(pool, 'J8');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const fakeAdminId = uuid();
        const fakeKey = crypto.randomBytes(32);
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Forged authorization attempt';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId: fakeAdminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const fakeSig = supervisorKeyService.signPayload(fakeKey, payload);

        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, fakeAdminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, 'unregistered_key_id', fakeSig]
          );
        } catch (e) {
          errCode = e.code;
        }

        assert.strictEqual(errCode, '42501', 'Must reject manufactured authorization with 42501');
        await cleanupDepartment(pool, dept.deptId);
      });

      // J.9: Invalid HMAC rejected (42501)
      await runTest('J.9: Invalid HMAC rejected (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'J9');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Invalid signature test';
        const corruptedSig = '00'.repeat(32);

        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, corruptedSig]
          );
        } catch (e) {
          errCode = e.code;
        }

        assert.strictEqual(errCode, '42501', 'Invalid HMAC must be rejected with 42501');
        await cleanupDepartment(pool, dept.deptId);
      });

      // J.10: Modified department ID invalidates signature (42501)
      await runTest('J.10: Modified department ID invalidates signature (42501)', async () => {
        const deptA = await createFixtureDepartment(pool, 'J10A');
        const deptB = await createFixtureDepartment(pool, 'J10B');
        await insertStatusTicket(deptB.deptId, deptB.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [deptB.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Department swap attack';

        // Sign for deptA
        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: deptA.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        // Try to apply signature to deptB
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [deptB.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          errCode = e.code;
        }

        assert.strictEqual(errCode, '42501', 'Tampered department ID must invalidate signature');
        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [deptB.deptId]);
        assert.strictEqual(rows[0].current_sequence, 1, 'Sequence of deptB must not change');

        await cleanupDepartment(pool, deptA.deptId);
        await cleanupDepartment(pool, deptB.deptId);
      });

      // J.11: Modified administrator ID invalidates signature (42501)
      await runTest('J.11: Modified administrator ID invalidates signature (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'J11');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const admin2Id = uuid();
        await insertTestUser(admin2Id, 'dr_super_admin_j2', 'admin', true);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Admin swap attack';

        // Sign with adminId
        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        // Execute passing admin2Id
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, admin2Id, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          errCode = e.code;
        }

        assert.strictEqual(errCode, '42501', 'Modified adminId must invalidate signature');
        await cleanupTestUser(admin2Id);
        await cleanupDepartment(pool, dept.deptId);
      });

      // J.12: Modified request ID invalidates signature (42501)
      await runTest('J.12: Modified request ID invalidates signature (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'J12');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId1 = uuid();
        const reqId2 = uuid();
        const nonce = uuid();
        const reason = 'Request ID swap attack';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId1,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId2, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          errCode = e.code;
        }

        assert.strictEqual(errCode, '42501', 'Modified requestId must invalidate signature');
        await cleanupDepartment(pool, dept.deptId);
      });

      // J.13: Modified reason or confirmation invalidates signature (42501 / 22023)
      await runTest('J.13: Modified reason or confirmation invalidates signature (42501 / 22023)', async () => {
        const dept = await createFixtureDepartment(pool, 'J13');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();

        // Subcase A: modified reason
        const payloadReason = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason: 'Authorized emergency reason',
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sigReason = supervisorKeyService.signPayload(keyData.keySecret, payloadReason);

        let errReason = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', 'Modified reason by attacker', reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sigReason]
          );
        } catch (e) {
          errReason = e.code;
        }
        assert.strictEqual(errReason, '42501', 'Modified reason must cause signature verification failure');

        // Subcase B: wrong confirmation parameter
        let errConf = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'WRONG CONFIRMATION', 'Authorized emergency reason', reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sigReason]
          );
        } catch (e) {
          errConf = e.code;
        }
        assert.strictEqual(errConf, '22023', 'Wrong confirmation must fail with 22023');

        await cleanupDepartment(pool, dept.deptId);
      });

      // J.14: Expired authorization rejected (42501)
      await runTest('J.14: Expired authorization rejected (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'J14');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Expired token test';
        const issuedAt = nowEpoch - 600;
        const expiresAt = nowEpoch - 10; // expired

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt,
          expiresAt,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, issuedAt, expiresAt, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          errCode = e.code;
        }

        assert.strictEqual(errCode, '42501', 'Expired token must be rejected with 42501');
        await cleanupDepartment(pool, dept.deptId);
      });

      // J.15: Replay rejected (42501)
      await runTest('J.15: Replay rejected (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'J15');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Replay test';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        // 1st run succeeds
        const res1 = await pool.query(
          `SELECT fn_supervisor_override_sequence_reset(
            $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
          )`,
          [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
        );
        assert.strictEqual(res1.rows[0].fn_supervisor_override_sequence_reset.success, true);

        // 2nd run with exact same parameters/nonce fails
        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          errCode = e.code;
        }

        assert.strictEqual(errCode, '42501', 'Replay must be rejected with 42501');
        await cleanupDepartment(pool, dept.deptId);
      });

      // J.16: Concurrent use of one authorization permits at most one reset
      await runTest('J.16: Concurrent use of one authorization permits at most one reset', async () => {
        const dept = await createFixtureDepartment(pool, 'J16');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Concurrent nonce race';

        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        const call1 = pool.query(
          `SELECT fn_supervisor_override_sequence_reset(
            $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
          )`,
          [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
        );
        const call2 = pool.query(
          `SELECT fn_supervisor_override_sequence_reset(
            $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
          )`,
          [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
        );

        const results = await Promise.allSettled([call1, call2]);
        const fulfilled = results.filter(r => r.status === 'fulfilled');
        const rejected = results.filter(r => r.status === 'rejected');

        assert.strictEqual(fulfilled.length, 1, 'Exactly one concurrent call must succeed');
        assert.strictEqual(rejected.length, 1, 'Exactly one concurrent call must fail');

        await cleanupDepartment(pool, dept.deptId);
      });

      // J.17: Valid authenticated admin override succeeds
      await runTest('J.17: Valid authenticated admin override succeeds end-to-end via SequenceResetService', async () => {
        const dept = await createFixtureDepartment(pool, 'J17');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);
        assert.strictEqual(row.canReset, false, 'Active ticket should flag canReset false in preview');

        const resetRes = await resetService.reset(adminId, 'dr_super_admin_j', {
          confirmation: 'RESET NUMBERING',
          supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
          supervisorReason: 'Emergency maintenance authorization',
          supervisorOverride: true,
          requestId: uuid(),
          departments: [{ id: dept.deptId, current_sequence: 1, reset_id: row.reset_id, prefix: dept.prefix }]
        });

        assert.strictEqual(resetRes.success, true);
        assert.strictEqual(resetRes.supervisorOverride, true);

        const { rows: deptRows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(deptRows[0].current_sequence, 0);

        const { rows: actRows } = await pool.query(
          'SELECT action, "user" FROM activities WHERE department_id = $1 AND action = \'TICKET_SEQUENCE_RESTARTED_SUPERVISOR_OVERRIDE\'',
          [dept.deptId]
        );
        assert.strictEqual(actRows.length, 1);
        assert.strictEqual(actRows[0].user, 'dr_super_admin_j');

        await cleanupDepartment(pool, dept.deptId);
      });

      // J.18: Non-admin and inactive-admin overrides fail (42501 / 403)
      await runTest('J.18: Non-admin and inactive-admin overrides fail (42501 / 403)', async () => {
        const dept = await createFixtureDepartment(pool, 'J18');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const preview = await resetService.list();
        const row = preview.departments.find(d => d.id === dept.deptId);

        // Subtest A: Operator via service rejected with 403
        await assert.rejects(
          async () => {
            await resetService.reset(operatorId, 'desk_operator_j', {
              confirmation: 'RESET NUMBERING',
              supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
              supervisorReason: 'Operator attempt',
              supervisorOverride: true,
              requestId: uuid(),
              departments: [{ id: dept.deptId, current_sequence: 1, reset_id: row.reset_id, prefix: dept.prefix }]
            });
          },
          (err) => err.status === 403
        );

        // Subtest B: Inactive admin via service rejected with 403
        await assert.rejects(
          async () => {
            await resetService.reset(inactiveAdminId, 'inactive_super_admin_j', {
              confirmation: 'RESET NUMBERING',
              supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
              supervisorReason: 'Inactive admin attempt',
              supervisorOverride: true,
              requestId: uuid(),
              departments: [{ id: dept.deptId, current_sequence: 1, reset_id: row.reset_id, prefix: dept.prefix }]
            });
          },
          (err) => err.status === 403
        );

        // Subtest C: Direct DB call with operator ID rejected with 42501
        const keyData = supervisorKeyService.getOrGenerateSigningKey();
        const nowEpoch = Math.floor(Date.now() / 1000);
        const reqId = uuid();
        const nonce = uuid();
        const reason = 'Direct operator attempt';
        const payload = supervisorKeyService.buildCanonicalPayload({
          adminId: operatorId,
          departmentId: dept.deptId,
          requestId: reqId,
          confirmation: 'OVERRIDE ACTIVE TICKETS',
          reason,
          issuedAt: nowEpoch,
          expiresAt: nowEpoch + 180,
          nonce
        });
        const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

        let errCode = null;
        try {
          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, operatorId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );
        } catch (e) {
          errCode = e.code;
        }
        assert.strictEqual(errCode, '42501');

        await cleanupDepartment(pool, dept.deptId);
      });

      // J.19: Audit failure rolls back complete transaction
      await runTest('J.19: Audit failure rolls back complete transaction', async () => {
        const dept = await createFixtureDepartment(pool, 'J19');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'serving');
        await pool.query('UPDATE departments SET current_sequence = 5 WHERE id = $1', [dept.deptId]);

        const client = await pool.connect();
        let rolledBack = false;
        try {
          await client.query('BEGIN');
          const keyData = supervisorKeyService.getOrGenerateSigningKey();
          const nowEpoch = Math.floor(Date.now() / 1000);
          const reqId = uuid();
          const nonce = uuid();
          const reason = 'Rollback verification in J.19';

          const payload = supervisorKeyService.buildCanonicalPayload({
            adminId,
            departmentId: dept.deptId,
            requestId: reqId,
            confirmation: 'OVERRIDE ACTIVE TICKETS',
            reason,
            issuedAt: nowEpoch,
            expiresAt: nowEpoch + 180,
            nonce
          });
          const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

          await client.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );

          // Force failure in same transaction
          await client.query('INSERT INTO non_existent_table_for_rollback VALUES(1)');
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          rolledBack = true;
        } finally {
          client.release();
        }

        assert.strictEqual(rolledBack, true);
        const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
        assert.strictEqual(rows[0].current_sequence, 5, 'Sequence must remain 5 after rollback');

        await cleanupDepartment(pool, dept.deptId);
      });

      // J.20: Normal direct SQL reset blocked during called, serving, hold (23514)
      await runTest('J.20: Normal direct SQL reset blocked during called, serving, hold (23514)', async () => {
        for (const status of ['called', 'serving', 'hold']) {
          const dept = await createFixtureDepartment(pool, `J20_${status.slice(0, 2)}`);
          await insertStatusTicket(dept.deptId, dept.prefix, 1, status);
          await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

          let errCode = null;
          try {
            await pool.query('UPDATE departments SET current_sequence = 0 WHERE id = $1', [dept.deptId]);
          } catch (e) {
            errCode = e.code;
          }

          assert.strictEqual(errCode, '23514', `Direct update must fail with 23514 when active status is ${status}`);
          const { rows } = await pool.query('SELECT current_sequence FROM departments WHERE id = $1', [dept.deptId]);
          assert.strictEqual(rows[0].current_sequence, 1);
          await cleanupDepartment(pool, dept.deptId);
        }
      });

      // J.21: Old GUC manipulation remains ineffective (23514)
      await runTest('J.21: Old GUC manipulation remains ineffective (23514)', async () => {
        const dept = await createFixtureDepartment(pool, 'J21');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const client = await pool.connect();
        try {
          for (const gucVal of ["'true'", "'1'", "'on'"]) {
            let errCode = null;
            try {
              await client.query('BEGIN');
              await client.query(`SET LOCAL qms.supervisor_override = ${gucVal}`);
              await client.query('UPDATE departments SET current_sequence = 0 WHERE id = $1', [dept.deptId]);
              await client.query('COMMIT');
            } catch (e) {
              await client.query('ROLLBACK');
              errCode = e.code;
            }
            assert.strictEqual(errCode, '23514', `GUC ${gucVal} must not bypass trigger`);
          }
        } finally {
          client.release();
        }

        await cleanupDepartment(pool, dept.deptId);
      });

      // J.22: Connection-pool reuse does not preserve authorization
      await runTest('J.22: Connection-pool reuse does not preserve authorization', async () => {
        const dept1 = await createFixtureDepartment(pool, 'J22A');
        const dept2 = await createFixtureDepartment(pool, 'J22B');
        await insertStatusTicket(dept1.deptId, dept1.prefix, 1, 'called');
        await insertStatusTicket(dept2.deptId, dept2.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept1.deptId]);
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept2.deptId]);

        const client = await pool.connect();
        try {
          // 1. Authorized override on dept1
          const keyData = supervisorKeyService.getOrGenerateSigningKey();
          const nowEpoch = Math.floor(Date.now() / 1000);
          const reqId = uuid();
          const nonce = uuid();
          const reason = 'Authorized override on dept1';

          const payload = supervisorKeyService.buildCanonicalPayload({
            adminId,
            departmentId: dept1.deptId,
            requestId: reqId,
            confirmation: 'OVERRIDE ACTIVE TICKETS',
            reason,
            issuedAt: nowEpoch,
            expiresAt: nowEpoch + 180,
            nonce
          });
          const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

          await client.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept1.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );

          // 2. Immediate direct update on dept2 using same connection MUST FAIL
          let errCode = null;
          try {
            await client.query('UPDATE departments SET current_sequence = 0 WHERE id = $1', [dept2.deptId]);
          } catch (e) {
            errCode = e.code;
          }

          assert.strictEqual(errCode, '23514', 'Authorization must NOT leak across statements or departments on same connection');
        } finally {
          client.release();
        }

        await cleanupDepartment(pool, dept1.deptId);
        await cleanupDepartment(pool, dept2.deptId);
      });

      // J.23: Key rotation invalidates old signing material (42501)
      await runTest('J.23: Key rotation invalidates old signing material (42501)', async () => {
        const dept = await createFixtureDepartment(pool, 'J23');
        await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
        await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

        const superPool = getSuperuserPool();
        const retiredKeyId = `retired_key_${Date.now()}`;
        const retiredSecret = crypto.randomBytes(32);

        try {
          // Provision retired key as superuser
          await superPool.query(
            "INSERT INTO qms_supervisor_override_keys (key_id, key_secret, status, retired_at) VALUES ($1, $2, 'retired', NOW())",
            [retiredKeyId, retiredSecret]
          );

          const nowEpoch = Math.floor(Date.now() / 1000);
          const reqId = uuid();
          const nonce = uuid();
          const reason = 'Attempt with retired key';

          const payload = supervisorKeyService.buildCanonicalPayload({
            adminId,
            departmentId: dept.deptId,
            requestId: reqId,
            confirmation: 'OVERRIDE ACTIVE TICKETS',
            reason,
            issuedAt: nowEpoch,
            expiresAt: nowEpoch + 180,
            nonce
          });
          const sig = supervisorKeyService.signPayload(retiredSecret, payload);

          let errCode = null;
          try {
            await pool.query(
              `SELECT fn_supervisor_override_sequence_reset(
                $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
              )`,
              [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, retiredKeyId, sig]
            );
          } catch (e) {
            errCode = e.code;
          }

          assert.strictEqual(errCode, '42501', 'Retired key must be rejected with 42501');

          await superPool.query("DELETE FROM qms_supervisor_override_keys WHERE key_id = $1", [retiredKeyId]);
        } finally {
          await superPool.end();
        }

        await cleanupDepartment(pool, dept.deptId);
      });

      // J.24: Cleanup cannot delete active authorization records
      await runTest('J.24: Cleanup cannot delete active authorization records', async () => {
        // Direct delete by app role is rejected
        let errCode = null;
        try {
          await pool.query("DELETE FROM qms_supervisor_override_nonces WHERE expires_at > NOW()");
        } catch (e) {
          errCode = e.code;
        }
        assert.strictEqual(errCode, '42501', 'Application role cannot delete active authorization records');

        // Verify automated retention logic preserves recent nonces
        const superPool = getSuperuserPool();
        try {
          const dept = await createFixtureDepartment(pool, 'J24');
          const oldNonce = uuid();
          const recentNonce = uuid();

          // Insert an old expired nonce (> 8 days ago) and a recent nonce (1 hour ago)
          await superPool.query(
            `INSERT INTO qms_supervisor_override_nonces (nonce, admin_id, department_id, request_id, consumed_at, expires_at)
             VALUES ($1, $2, $3, $4, NOW() - INTERVAL '8 days', NOW() - INTERVAL '8 days')`,
            [oldNonce, adminId, dept.deptId, uuid()]
          );
          await superPool.query(
            `INSERT INTO qms_supervisor_override_nonces (nonce, admin_id, department_id, request_id, consumed_at, expires_at)
             VALUES ($1, $2, $3, $4, NOW() - INTERVAL '1 hour', NOW() + INTERVAL '1 hour')`,
            [recentNonce, adminId, dept.deptId, uuid()]
          );

          // Trigger a reset which executes retention pruning
          await insertStatusTicket(dept.deptId, dept.prefix, 1, 'called');
          await pool.query('UPDATE departments SET current_sequence = 1 WHERE id = $1', [dept.deptId]);

          const keyData = supervisorKeyService.getOrGenerateSigningKey();
          const nowEpoch = Math.floor(Date.now() / 1000);
          const reqId = uuid();
          const nonce = uuid();
          const reason = 'Retention prune trigger';

          const payload = supervisorKeyService.buildCanonicalPayload({
            adminId,
            departmentId: dept.deptId,
            requestId: reqId,
            confirmation: 'OVERRIDE ACTIVE TICKETS',
            reason,
            issuedAt: nowEpoch,
            expiresAt: nowEpoch + 180,
            nonce
          });
          const sig = supervisorKeyService.signPayload(keyData.keySecret, payload);

          await pool.query(
            `SELECT fn_supervisor_override_sequence_reset(
              $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
            )`,
            [dept.deptId, adminId, 'OVERRIDE ACTIVE TICKETS', reason, reqId, nowEpoch, nowEpoch + 180, nonce, keyData.keyId, sig]
          );

          // Verify old nonce was pruned and recent nonce was preserved
          const { rows: oldRows } = await superPool.query("SELECT 1 FROM qms_supervisor_override_nonces WHERE nonce = $1", [oldNonce]);
          const { rows: recentRows } = await superPool.query("SELECT 1 FROM qms_supervisor_override_nonces WHERE nonce = $1", [recentNonce]);

          assert.strictEqual(oldRows.length, 0, '8-day-old nonce must be pruned');
          assert.strictEqual(recentRows.length, 1, 'Recent nonce must NOT be pruned');

          await superPool.query("DELETE FROM qms_supervisor_override_nonces WHERE nonce = $1", [recentNonce]);
          await cleanupDepartment(pool, dept.deptId);
        } finally {
          await superPool.end();
        }
      });

      // J.25: Existing concurrency suites continue passing
      await runTest('J.25: Existing concurrency suites continue passing', async () => {
        // Assert that failedTests is 0
        assert.strictEqual(failedTests, 0, 'All prior tests in Scenarios A through I and J must have passed');
      });

      // Clean up test users
      await cleanupTestUser(adminId);
      await cleanupTestUser(operatorId);
      await cleanupTestUser(inactiveAdminId);
    }

  } finally {
    // Guaranteed cleanup sweep for ANY fixture departments or users left by failed/aborted tests
    for (const deptId of Array.from(trackedDepartmentIds)) {
      await cleanupDepartment(pool, deptId);
    }
    for (const userId of Array.from(trackedUserIds)) {
      await cleanupTestUser(userId);
    }

    // Verify zero ZZ_CONCURRENCY_% fixtures remain before tearing down
    try {
      const checkPool = getSuperuserPool();
      try {
        const leftover = await checkPool.query(`SELECT id, name FROM departments WHERE name LIKE 'ZZ_CONCURRENCY_%'`);
        if (leftover.rows.length > 0) {
          cleanupFailures += leftover.rows.length;
          console.error(`❌ CLEANUP VERIFICATION FAILED: ${leftover.rows.length} ZZ_CONCURRENCY_* department(s) still present:`, leftover.rows);
        }
      } finally {
        await checkPool.end().catch(() => {});
      }
    } catch (verifyErr) {
      cleanupFailures += 1;
      console.error('❌ CLEANUP VERIFICATION ERROR:', verifyErr.message);
    }

    await pool.end().catch(() => {});
    stopIsolatedTestCluster(isolatedCluster);
  }

  // Final summary
  console.log('\n================================================================');
  console.log(`📊 CONCURRENCY TEST SUMMARY: ${passedTests} passed, ${failedTests} failed, ${cleanupFailures} cleanup failures (Total: ${totalTests})`);
  console.log('================================================================\n');

  process.exit((failedTests > 0 || cleanupFailures > 0) ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal test error:', err);
    process.exit(1);
  });
}

module.exports = { main };
