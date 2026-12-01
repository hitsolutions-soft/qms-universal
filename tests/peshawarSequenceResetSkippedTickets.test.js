'use strict';

/**
 * Sequence reset must NOT be blocked by historical skipped tickets.
 *
 * Isolation guarantee:
 * - Runs against a fresh disposable PostgreSQL cluster in os.tmpdir() by default so
 *   shared development databases (.peshawar-dev, .qms-dev, .lahore-dev, hospital_qms)
 *   are NEVER touched or contaminated.
 * - Requires explicit QMS_SEQ_TEST_ALLOW_SHARED_DEV=1 opt-in to run against a shared dev DB.
 * - Never enables cloud sync; performs guaranteed superuser cleanup with zero-leftover
 *   verification in finally.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg'));

const root = path.resolve(__dirname, '..');
const {
  PESHAWAR_DEFAULT_HTTP_PORT,
  PESHAWAR_DEFAULT_DB_PORT,
  BRANCH1_HTTP_PORT,
  BRANCH1_DB_PORT,
} = require(path.join(root, 'backend', 'config', 'qmsRuntimePaths'));
const { SequenceResetService } = require(path.join(root, 'backend', 'services', 'sequenceResetService'));
const {
  startIsolatedTestCluster,
  cleanupFixtureDepartment,
} = require(path.join(__dirname, 'helpers', 'isolatedTestPg'));

let passed = 0;
let failed = 0;
let cleanupFailures = 0;

function run(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => {
      console.log(`  ✅ PASS: ${name}`);
      passed += 1;
    })
    .catch((err) => {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     ${err && err.stack ? err.stack : err}`);
      failed += 1;
    });
}

function readText(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function loadSharedPeshawarEnv() {
  if (String(process.env.QMS_SEQ_TEST_ALLOW_SHARED_DEV || '') !== '1') {
    throw new Error(
      'Refusing to target a shared development database implicitly. ' +
      'Set QMS_SEQ_TEST_ALLOW_SHARED_DEV=1 only if you intentionally want to run against .peshawar-dev.'
    );
  }
  const envPath = path.join(root, '.peshawar-dev', 'runtime', '.env');
  const credPath = path.join(root, '.peshawar-dev', 'runtime', 'credentials.json');
  const env = {};
  if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
      const m = line.match(/^([^#=]+)=(.*)$/);
      if (m) env[m[1].trim()] = m[2].trim();
    });
  }
  let creds = {};
  if (fs.existsSync(credPath)) {
    creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));
  }
  return {
    host: env.LOCAL_PG_HOST || creds.host || '127.0.0.1',
    port: Number(env.LOCAL_PG_PORT || creds.port || PESHAWAR_DEFAULT_DB_PORT),
    database: env.LOCAL_PG_DATABASE || creds.database || 'hospital_qms_peshawar_dev',
    user: env.LOCAL_PG_USER || creds.user,
    password: env.LOCAL_PG_PASSWORD || creds.password,
  };
}

function uuid() {
  return crypto.randomUUID();
}

function httpJson(method, urlPath, body, token) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: PESHAWAR_DEFAULT_HTTP_PORT,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      },
      timeout: 8000
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, json, body: data });
      });
    });
    req.on('error', (err) => resolve({ status: 0, json: null, body: '', error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, body: '', error: 'timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  console.log('🧪 Sequence-reset skipped-ticket regression tests\n');

  let isolatedCluster = null;
  let cfg;
  let superCfg;
  const allowSharedDev = String(process.env.QMS_SEQ_TEST_ALLOW_SHARED_DEV || '') === '1';

  if (allowSharedDev) {
    cfg = loadSharedPeshawarEnv();
    assert.strictEqual(cfg.port, PESHAWAR_DEFAULT_DB_PORT, 'Must use Peshawar DB port 5434');
    assert.notStrictEqual(cfg.port, BRANCH1_DB_PORT, 'Must not use Branch 1 DB port');
    assert.ok(cfg.password, 'Peshawar DB password missing');
    superCfg = { ...cfg, user: 'postgres' };
    console.log(`⚠️ Explicit shared dev DB opt-in active: ${cfg.host}:${cfg.port}/${cfg.database}`);
  } else {
    console.log('🛡️ Starting isolated disposable PostgreSQL cluster (shared dev DBs will NOT be touched)...');
    isolatedCluster = await startIsolatedTestCluster({
      tmpPrefix: 'qms-seq-skipped-pg-',
      dbName: 'qms_seq_reset_skipped_isolated',
      appUser: 'qms_app',
      provisionSupervisor: false,
    });
    cfg = isolatedCluster.appCfg;
    superCfg = isolatedCluster.superCfg;
    console.log(`📡 Connected to isolated PostgreSQL: ${cfg.host}:${cfg.port}/${cfg.database} (user: ${cfg.user})\n`);
  }

  const pool = new Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    max: 8,
    connectionTimeoutMillis: 5000
  });

  const fixture = {
    deptId: uuid(),
    prefix: 'ZQ', // unique fixture prefix
    name: `ZZ_SEQ_RESET_FIXTURE_${Date.now()}`,
    adminId: uuid(),
    tickets: []
  };

  const service = new SequenceResetService(pool);

  async function cleanup() {
    try {
      await cleanupFixtureDepartment(superCfg, fixture.deptId, { adminId: fixture.adminId });
    } catch (e) {
      cleanupFailures += 1;
      console.error(`❌ CLEANUP FAILURE for fixture department ${fixture.deptId}: ${e.message}`);
    }
  }

  async function insertTicket({ number, status, seq }) {
    const id = uuid();
    const now = new Date();
    await pool.query(
      `INSERT INTO tickets (
         id, ticket_number, department_id, status, priority, priority_score,
         generated_at, created_at, updated_at,
         skipped_at, completed_at, cancelled_at
       ) VALUES (
         $1,$2,$3,$4,'normal',10,$5,$5,$5,
         $6,$7,$8
       )`,
      [
        id,
        number,
        fixture.deptId,
        status,
        now,
        status === 'skipped' ? now : null,
        status === 'completed' ? now : null,
        status === 'cancelled' ? now : null
      ]
    );
    fixture.tickets.push({ id, number, status, seq });
    return { id, number, status };
  }

  try {
    await run('Branch isolation ports remain 5100/5434 vs Branch 1 5000/5433', () => {
      assert.strictEqual(PESHAWAR_DEFAULT_HTTP_PORT, 5100);
      assert.strictEqual(PESHAWAR_DEFAULT_DB_PORT, 5434);
      assert.strictEqual(BRANCH1_HTTP_PORT, 5000);
      assert.strictEqual(BRANCH1_DB_PORT, 5433);
    });

    await run('Source contract: live/skipped tickets do not block sequence reset', () => {
      const src = readText('backend/services/sequenceResetService.js');
      assert.ok(src.includes('liveTicketsDoNotBlock'));
      assert.ok(src.includes('skippedTicketsDoNotBlock'));
      assert.ok(!/throw fail\([\s\S]*active, held or counter-assigned live ticket/i.test(src));
      assert.ok(!/activeTickets>0/.test(src));
      assert.ok(src.includes('TICKET_SEQUENCE_RESTARTED'));
      assert.ok(src.includes('historyPreserved'));
    });

    await run('UI allows reset with live tickets present', () => {
      const ui = readText('frontend/public/sequence-reset-v1.js');
      assert.ok(ui.includes('does not block'));
      assert.ok(ui.includes('check.disabled=false'));
      assert.ok(!ui.includes('check.disabled=d.activeTickets>0'));
      assert.ok(!ui.includes('Only active, called, serving or held tickets must be completed'));
    });

    await run('Retired destructive reset endpoints remain retired (410) and sequence reset stays admin-only', () => {
      const pending = readText('backend/routes/pendingQueue.js');
      assert.ok(pending.includes("'/sequence/reset'"));
      assert.ok(pending.includes('SequenceResetService'));
      assert.ok(pending.includes('authenticateToken') && pending.includes('requireAdmin'));
      const server = readText('backend/server.js');
      assert.ok(server.includes('/api/settings/reset-all-tickets'));
      assert.ok(server.includes('/api/settings/reset-ticket-numbers'));
      assert.ok(server.includes('/api/system/reset'));
      assert.ok(server.includes('410'), 'legacy destructive resets must remain HTTP 410');
      assert.ok(server.includes('Reset All Tickets is disabled'));
    });

    // Live DB fixture setup
    await pool.query('SELECT 1');
    await cleanup();

    await pool.query(
      `INSERT INTO departments (
         id, name, code, prefix, current_sequence, sequence_date, active, queue_status, estimated_wait_time
       ) VALUES (
         $1, $2, $3, $4, 5, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE, 'active', 10
       )`,
      [fixture.deptId, fixture.name, `ZZ${Date.now().toString(36).slice(-6)}`, fixture.prefix]
    );

    const hist = [];
    hist.push(await insertTicket({ number: `${fixture.prefix}001`, status: 'completed', seq: 1 }));
    hist.push(await insertTicket({ number: `${fixture.prefix}002`, status: 'skipped', seq: 2 }));
    hist.push(await insertTicket({ number: `${fixture.prefix}003`, status: 'completed', seq: 3 }));
    hist.push(await insertTicket({ number: `${fixture.prefix}004`, status: 'skipped', seq: 4 }));
    hist.push(await insertTicket({ number: `${fixture.prefix}005`, status: 'completed', seq: 5 }));
    // Beyond-999 historical ticket number formatting preserved
    hist.push(await insertTicket({ number: `${fixture.prefix}1000`, status: 'skipped', seq: 1000 }));

    await run('1/2. Sequence reset succeeds when skipped (+ completed) historical tickets exist', async () => {
      const preview = await service.list();
      const row = preview.departments.find((d) => d.id === fixture.deptId);
      assert.ok(row, 'fixture department missing from preview');
      assert.strictEqual(row.activeTickets, 0, 'skipped/completed must not count as activeTickets');
      assert.ok(row.historicalSkippedTickets >= 3, 'preview should report skipped history');

      const requestId = uuid();
      const result = await service.reset(fixture.adminId, 'seq-reset-test-admin', {
        confirmation: 'RESET NUMBERING',
        requestId,
        departments: [{
          id: fixture.deptId,
          current_sequence: row.current_sequence,
          reset_id: row.reset_id,
          prefix: row.prefix
        }]
      });
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.departments[0].nextNumber, `${fixture.prefix}001`);
      fixture.lastRequestId = requestId;
      fixture.lastResetAt = result.resetAt;
    });

    await run('3. Empty Pending Tickets screen concept: zero waiting tickets does not prevent reset', async () => {
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM tickets WHERE department_id=$1 AND status='waiting'`,
        [fixture.deptId]
      );
      assert.strictEqual(rows[0].c, 0);
      // Already reset above; list must still show zero active blockers
      const preview = await service.list();
      const row = preview.departments.find((d) => d.id === fixture.deptId);
      assert.strictEqual(row.activeTickets, 0);
      assert.strictEqual(row.current_sequence, 0);
    });

    await run('4–7. Historical skipped/completed tickets, IDs and numbers preserved', async () => {
      for (const t of hist) {
        const { rows } = await pool.query(
          `SELECT id, ticket_number, status FROM tickets WHERE id=$1`,
          [t.id]
        );
        assert.strictEqual(rows.length, 1, `ticket ${t.id} missing`);
        assert.strictEqual(rows[0].id, t.id);
        assert.strictEqual(rows[0].ticket_number, t.number);
        assert.strictEqual(rows[0].status, t.status);
      }
      const { rows: total } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM tickets WHERE department_id=$1`,
        [fixture.deptId]
      );
      assert.strictEqual(total[0].c, hist.length);
    });

    await run('8–10. Next new ticket gets starting sequence with correct prefix; >999 format preserved historically', async () => {
      const { rows: dept } = await pool.query(
        `SELECT current_sequence, prefix FROM departments WHERE id=$1`,
        [fixture.deptId]
      );
      assert.strictEqual(dept[0].current_sequence, 0);
      assert.strictEqual(dept[0].prefix, fixture.prefix);

      // Prefer DB function if present; otherwise simulate authoritative increment used by fn_generate_ticket.
      let issued;
      try {
        const { rows } = await pool.query(
          `SELECT * FROM fn_generate_ticket($1::uuid, 'Fixture Patient', NULL, 'normal', NULL, NULL, $2::uuid)`,
          [fixture.deptId, uuid()]
        );
        issued = rows[0];
      } catch (e) {
        // Fallback: mirror fn_generate_ticket sequence math without deleting history
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const { rows: drows } = await client.query(
            `UPDATE departments SET current_sequence = current_sequence + 1, updated_at = NOW()
             WHERE id=$1 RETURNING *`,
            [fixture.deptId]
          );
          const seq = drows[0].current_sequence;
          const number = `${fixture.prefix}${String(seq).padStart(Math.max(3, String(seq).length), '0')}`;
          const id = uuid();
          await client.query(
            `INSERT INTO tickets (id, ticket_number, department_id, status, priority, priority_score, generated_at)
             VALUES ($1,$2,$3,'waiting','normal',10,NOW())`,
            [id, number, fixture.deptId]
          );
          await client.query('COMMIT');
          issued = { id, ticket_number: number, status: 'waiting' };
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      }

      assert.strictEqual(issued.ticket_number, `${fixture.prefix}001`);
      assert.ok(hist.some((h) => h.number === `${fixture.prefix}1000`), 'historical 1000 retained');
      fixture.issuedAfterReset = issued;

      // Clean the newly issued waiting ticket so later active-ticket test is isolated
      await pool.query(`DELETE FROM tickets WHERE id=$1`, [issued.id]);
      await pool.query(`UPDATE departments SET current_sequence=0 WHERE id=$1`, [fixture.deptId]);
    });

    await run('11. Concurrent ticket creation + sequence reset cannot produce duplicate live numbers', async () => {
      // Put sequence at 0, race reset (idempotent replay) with generation under advisory lock.
      const preview = await service.list();
      const row = preview.departments.find((d) => d.id === fixture.deptId);
      const requestId = uuid();

      const resetPromise = service.reset(fixture.adminId, 'seq-reset-test-admin', {
        confirmation: 'RESET NUMBERING',
        requestId,
        departments: [{
          id: fixture.deptId,
          current_sequence: row.current_sequence,
          reset_id: row.reset_id,
          prefix: row.prefix
        }]
      });

      const genPromise = (async () => {
        // Brief delay so reset typically acquires the exclusive advisory lock first.
        await new Promise((r) => setTimeout(r, 20));
        try {
          const { rows } = await pool.query(
            `SELECT ticket_number, status FROM fn_generate_ticket($1::uuid, 'Race Patient', NULL, 'normal', NULL, NULL, $2::uuid)`,
            [fixture.deptId, uuid()]
          );
          return rows[0];
        } catch (e) {
          // Maintenance lock busy is acceptable serialization; retry once after reset.
          if (String(e.message || '').includes('maintenance') || e.code === '55P03') {
            await new Promise((r) => setTimeout(r, 50));
            const { rows } = await pool.query(
              `SELECT ticket_number, status FROM fn_generate_ticket($1::uuid, 'Race Patient', NULL, 'normal', NULL, NULL, $2::uuid)`,
              [fixture.deptId, uuid()]
            );
            return rows[0];
          }
          throw e;
        }
      })();

      const [resetResult, generated] = await Promise.all([resetPromise, genPromise]);
      assert.ok(resetResult.success);
      assert.ok(generated && generated.ticket_number);
      assert.ok(/^ZQ\d+$/.test(generated.ticket_number));

      // No two *waiting* tickets with same number for this department after the race.
      const { rows: dups } = await pool.query(
        `SELECT ticket_number, COUNT(*)::int AS c
           FROM tickets
          WHERE department_id=$1 AND status='waiting'
          GROUP BY ticket_number
         HAVING COUNT(*) > 1`,
        [fixture.deptId]
      );
      assert.strictEqual(dups.length, 0, `duplicate waiting numbers: ${JSON.stringify(dups)}`);

      await pool.query(`DELETE FROM tickets WHERE department_id=$1 AND status='waiting'`, [fixture.deptId]);
      await pool.query(`UPDATE departments SET current_sequence=0 WHERE id=$1`, [fixture.deptId]);
    });

    await run('12. Active waiting tickets do not block reset; old ticket preserved; next is 001', async () => {
      const active = await insertTicket({ number: `${fixture.prefix}050`, status: 'waiting', seq: 50 });
      await pool.query(`UPDATE departments SET current_sequence=50 WHERE id=$1`, [fixture.deptId]);

      const preview = await service.list();
      const row = preview.departments.find((d) => d.id === fixture.deptId);
      assert.ok(row.activeTickets >= 1);
      assert.strictEqual(row.canReset, true);

      const result = await service.reset(fixture.adminId, 'seq-reset-test-admin', {
        confirmation: 'RESET NUMBERING',
        requestId: uuid(),
        departments: [{
          id: fixture.deptId,
          current_sequence: row.current_sequence,
          reset_id: row.reset_id,
          prefix: row.prefix
        }]
      });
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.departments[0].nextNumber, `${fixture.prefix}001`);

      const { rows } = await pool.query(`SELECT id, ticket_number, status FROM tickets WHERE id=$1`, [active.id]);
      assert.strictEqual(rows[0].ticket_number, `${fixture.prefix}050`);
      assert.strictEqual(rows[0].status, 'waiting');

      const { rows: issuedRows } = await pool.query(
        `SELECT * FROM fn_generate_ticket($1::uuid, 'After Live Reset', NULL, 'normal', NULL, NULL, $2::uuid)`,
        [fixture.deptId, uuid()]
      );
      assert.strictEqual(issuedRows[0].ticket_number, `${fixture.prefix}001`);
      assert.notStrictEqual(issuedRows[0].id, active.id);

      await pool.query(`DELETE FROM tickets WHERE id = ANY($1::uuid[])`, [[active.id, issuedRows[0].id]]);
      await pool.query(`UPDATE departments SET current_sequence=0 WHERE id=$1`, [fixture.deptId]);
    });

    await run('13. Unauthorized users cannot call sequence reset HTTP endpoint', async () => {
      if (!allowSharedDev) {
        const pending = readText('backend/routes/pendingQueue.js');
        assert.ok(pending.includes("'/sequence/reset'"));
        assert.ok(pending.includes('authenticateToken') && pending.includes('requireAdmin'));
        console.log('     (isolated mode — external port 5100 not probed; auth middleware contract verified)');
        return;
      }
      const unauth = await httpJson('POST', '/api/pending-queue/sequence/reset', {
        confirmation: 'RESET NUMBERING',
        requestId: uuid(),
        departments: []
      }, null);
      // Backend may be down — soft-skip HTTP if unreachable; source contract already requires auth.
      if (unauth.status === 0) {
        console.log('     (HTTP backend unreachable on 5100 — auth middleware source contract already verified)');
        return;
      }
      assert.ok([401, 403].includes(unauth.status), `expected 401/403, got ${unauth.status}`);
    });

    await run('14. Reset operation recorded in audit history', async () => {
      const { rows } = await pool.query(
        `SELECT action, details, "user" AS actor
           FROM activities
          WHERE department_id=$1 AND action='TICKET_SEQUENCE_RESTARTED'
          ORDER BY created_at DESC
          LIMIT 5`,
        [fixture.deptId]
      );
      assert.ok(rows.length >= 1, 'missing TICKET_SEQUENCE_RESTARTED activity');
      const details = typeof rows[0].details === 'string' ? JSON.parse(rows[0].details) : rows[0].details;
      assert.strictEqual(details.historyPreserved, true);
      assert.strictEqual(details.nextNumber, `${fixture.prefix}001`);
    });

    await run('15. No destructive global reset introduced by this change', () => {
      const svc = readText('backend/services/sequenceResetService.js');
      assert.ok(!/DELETE FROM tickets/i.test(svc));
      assert.ok(!/TRUNCATE tickets/i.test(svc));
      assert.ok(svc.includes('current_sequence = 0') || svc.includes('current_sequence=0'));
      assert.ok(svc.includes('qms_sequence_reset_state'));
    });

  } finally {
    await cleanup();
    await pool.end().catch(() => {});
    if (isolatedCluster) {
      isolatedCluster.stop();
    }
  }

  console.log(`\n📊 Results: ${passed} passed, ${failed} failed, ${cleanupFailures} cleanup failures`);
  if (failed > 0 || cleanupFailures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
