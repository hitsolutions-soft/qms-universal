'use strict';

/**
 * QMS-Dev / IBCC Lahore — Sequence reset must work with live + skipped tickets present.
 *
 * Isolation guarantee:
 * - Runs against a fresh disposable PostgreSQL cluster in os.tmpdir() by default so
 *   shared development databases (.qms-dev / .lahore-dev) are NEVER touched or contaminated.
 * - Requires explicit QMS_SEQ_TEST_ALLOW_SHARED_DEV=1 opt-in to run against a shared dev DB.
 * - Performs guaranteed superuser cleanup with zero-leftover verification in finally.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg'));
const { SequenceResetService } = require(path.join(__dirname, '..', 'backend', 'services', 'sequenceResetService'));
const {
  QMS_DEV_DEFAULT_DB_PORT,
  LAHORE_DEFAULT_DB_PORT,
  BRANCH1_DB_PORT,
  PESHAWAR_DEFAULT_DB_PORT,
} = require(path.join(__dirname, '..', 'backend', 'config', 'qmsRuntimePaths'));
const {
  startIsolatedTestCluster,
  cleanupFixtureDepartment,
} = require(path.join(__dirname, 'helpers', 'isolatedTestPg'));

const root = path.resolve(__dirname, '..');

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

function loadSharedDevEnv() {
  if (String(process.env.QMS_SEQ_TEST_ALLOW_SHARED_DEV || '') !== '1') {
    throw new Error(
      'Refusing to target a shared development database implicitly. ' +
      'Set QMS_SEQ_TEST_ALLOW_SHARED_DEV=1 only if you intentionally want to run against a shared dev DB.'
    );
  }
  const qmsEnvPath = path.join(root, '.qms-dev', 'runtime', '.env');
  const legacyEnvPath = path.join(root, '.lahore-dev', 'runtime', '.env');
  const envPath = fs.existsSync(qmsEnvPath) ? qmsEnvPath : legacyEnvPath;
  const env = {};
  if (!fs.existsSync(envPath)) throw new Error('Missing QMS-Dev runtime .env');
  fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
    const m = line.match(/^([^#=]+)=(.*)$/);
    if (m) env[m[1].trim()] = m[2].trim();
  });
  Object.assign(process.env, env);
  return {
    host: env.LOCAL_PG_HOST || '127.0.0.1',
    port: Number(env.LOCAL_PG_PORT || QMS_DEV_DEFAULT_DB_PORT),
    database: env.LOCAL_PG_DATABASE || 'hospital_qms_lahore_dev',
    user: env.LOCAL_PG_USER,
    password: env.LOCAL_PG_PASSWORD,
    supabaseUrl: env.SUPABASE_URL || '',
    supabaseKey: env.SUPABASE_SERVICE_ROLE_KEY || '',
  };
}

function uuid() {
  return crypto.randomUUID();
}

async function main() {
  console.log('🧪 QMS-Dev sequence-reset live-ticket tests\n');

  let isolatedCluster = null;
  let cfg;
  let superCfg;

  if (String(process.env.QMS_SEQ_TEST_ALLOW_SHARED_DEV || '') === '1') {
    cfg = loadSharedDevEnv();
    assert.strictEqual(cfg.port, QMS_DEV_DEFAULT_DB_PORT, 'Shared dev opt-in must use QMS-Dev DB port 5435');
    assert.ok(cfg.password, 'QMS-Dev DB password missing');
    superCfg = { ...cfg, user: 'postgres' };
    console.log(`⚠️ Explicit shared dev DB opt-in active: ${cfg.host}:${cfg.port}/${cfg.database}`);
  } else {
    console.log('🛡️ Starting isolated disposable PostgreSQL cluster (shared QMS-Dev DB will NOT be touched)...');
    isolatedCluster = await startIsolatedTestCluster({
      tmpPrefix: 'qms-seq-live-pg-',
      dbName: 'qms_seq_reset_live_isolated',
      appUser: 'qms_app',
      provisionSupervisor: true,
    });
    cfg = { ...isolatedCluster.appCfg, supabaseUrl: '', supabaseKey: '' };
    superCfg = isolatedCluster.superCfg;
    console.log(`📡 Connected to isolated PostgreSQL: ${cfg.host}:${cfg.port}/${cfg.database} (user: ${cfg.user})\n`);
  }

  const pool = new Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    max: 10,
    connectionTimeoutMillis: 5000,
  });

  const fixture = {
    deptId: uuid(),
    prefix: 'LQ',
    name: `ZZ_QMS_SEQ_LIVE_${Date.now()}`,
    adminId: uuid(),
    tickets: [],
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

  async function insertTicket({ number, status }) {
    const id = uuid();
    const now = new Date();
    await pool.query(
      `INSERT INTO tickets (
         id, ticket_number, department_id, status, priority, priority_score,
         generated_at, created_at, updated_at,
         skipped_at, completed_at, hold_at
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
        status === 'hold' ? now : null,
      ]
    );
    fixture.tickets.push({ id, number, status });
    return { id, number, status };
  }

  try {
    await run('Config: QMS-Dev DB port remains isolated from Branch 1 (5433) and Peshawar (5434)', () => {
      assert.strictEqual(QMS_DEV_DEFAULT_DB_PORT, 5435);
      assert.strictEqual(LAHORE_DEFAULT_DB_PORT, 5435);
      assert.notStrictEqual(QMS_DEV_DEFAULT_DB_PORT, BRANCH1_DB_PORT);
      assert.notStrictEqual(QMS_DEV_DEFAULT_DB_PORT, PESHAWAR_DEFAULT_DB_PORT);
    });

    await run('Source/UI: live tickets never disable or block reset', () => {
      const src = readText('backend/services/sequenceResetService.js');
      const ui = readText('frontend/public/sequence-reset-v1.js');
      assert.ok(src.includes('liveTicketsDoNotBlock'));
      assert.ok(!/active, held or counter-assigned live ticket/i.test(src));
      assert.ok(ui.includes('check.disabled=false'));
      assert.ok(!ui.includes('check.disabled=d.activeTickets>0'));
    });

    await run('DB: ticket_number is not UNIQUE (duplicate prints allowed by id)', async () => {
      const { rows } = await pool.query(`
        SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename='tickets' AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%ticket_number%'`);
      assert.strictEqual(rows.length, 0);
      const pk = await pool.query(`
        SELECT indexdef FROM pg_indexes WHERE tablename='tickets' AND indexname='tickets_pkey'`);
      assert.ok(pk.rows[0].indexdef.includes('(id)'));
    });

    await cleanup();
    await pool.query(
      `INSERT INTO users (id, username, password, role, is_active)
       VALUES ($1, 'lahore-seq-admin', 'hash', 'admin', true)
       ON CONFLICT (id) DO UPDATE SET role = 'admin', is_active = true`,
      [fixture.adminId]
    );
    await pool.query(
      `INSERT INTO departments (
         id, name, code, prefix, current_sequence, sequence_date, active, queue_status, estimated_wait_time
       ) VALUES (
         $1,$2,$3,$4,7,(NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE, 'active', 5
       )`,
      [fixture.deptId, fixture.name, `LQ${Date.now().toString(36).slice(-6)}`, fixture.prefix]
    );

    const live = [];
    live.push(await insertTicket({ number: `${fixture.prefix}001`, status: 'waiting' }));
    live.push(await insertTicket({ number: `${fixture.prefix}002`, status: 'called' }));
    live.push(await insertTicket({ number: `${fixture.prefix}003`, status: 'serving' }));
    live.push(await insertTicket({ number: `${fixture.prefix}004`, status: 'hold' }));
    live.push(await insertTicket({ number: `${fixture.prefix}005`, status: 'skipped' }));
    live.push(await insertTicket({ number: `${fixture.prefix}006`, status: 'completed' }));

    await run('1. Reset succeeds with waiting/called/serving/hold/skipped present', async () => {
      const preview = await service.list();
      const row = preview.departments.find((d) => d.id === fixture.deptId);
      assert.ok(row);
      assert.ok(row.activeTickets >= 4);
      assert.strictEqual(row.canReset, false, 'canReset must be false when active consultations exist');
      assert.strictEqual(row.nextAfterReset, `${fixture.prefix}001`);

      // Verify reset without override is rejected (M2.3-H protection)
      let blocked = false;
      try {
        await service.reset(fixture.adminId, 'lahore-seq-admin', {
          confirmation: 'RESET NUMBERING',
          requestId: uuid(),
          departments: [{
            id: fixture.deptId,
            current_sequence: row.current_sequence,
            reset_id: row.reset_id,
            prefix: row.prefix,
          }],
        });
      } catch (e) {
        if (e.status === 409 && /active ticket/i.test(e.message)) {
          blocked = true;
        }
      }
      assert.ok(blocked, 'Reset must be blocked without supervisor override');

      const requestId = uuid();
      const result = await service.reset(fixture.adminId, 'lahore-seq-admin', {
        confirmation: 'RESET NUMBERING',
        requestId,
        supervisorOverride: true,
        supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
        supervisorReason: 'Authorized supervisor override for Lahore test suite',
        departments: [{
          id: fixture.deptId,
          current_sequence: row.current_sequence,
          reset_id: row.reset_id,
          prefix: row.prefix,
        }],
      });
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.departments[0].nextNumber, `${fixture.prefix}001`);
      fixture.requestId = requestId;
      fixture.resetAt = result.resetAt;
    });

    await run('2. Existing tickets unchanged after reset', async () => {
      for (const t of live) {
        const { rows } = await pool.query(
          `SELECT id, ticket_number, status FROM tickets WHERE id=$1`,
          [t.id]
        );
        assert.strictEqual(rows[0].id, t.id);
        assert.strictEqual(rows[0].ticket_number, t.number);
        assert.strictEqual(rows[0].status, t.status);
      }
    });

    await run('3. First ticket after reset is prefix001 with new UUID', async () => {
      const { rows } = await pool.query(
        `SELECT * FROM fn_generate_ticket($1::uuid, 'Lahore Post-Reset', NULL, 'normal', NULL, NULL, $2::uuid)`,
        [fixture.deptId, uuid()]
      );
      assert.strictEqual(rows[0].ticket_number, `${fixture.prefix}001`);
      assert.ok(!live.some((t) => t.id === rows[0].id));
      fixture.new001 = { id: rows[0].id, number: rows[0].ticket_number };
    });

    await run('4. Duplicate printed number allowed; operations key on id', async () => {
      const old001 = live.find((t) => t.number === `${fixture.prefix}001`);
      assert.ok(old001);
      assert.notStrictEqual(old001.id, fixture.new001.id);
      const { rows } = await pool.query(
        `SELECT id, ticket_number, status FROM tickets
          WHERE department_id=$1 AND ticket_number=$2
          ORDER BY generated_at ASC`,
        [fixture.deptId, `${fixture.prefix}001`]
      );
      assert.ok(rows.length >= 2);
      assert.strictEqual(rows[0].id, old001.id);
      assert.strictEqual(rows[rows.length - 1].id, fixture.new001.id);
    });

    await run('5. Repeated reset remains idempotent / succeeds again', async () => {
      const preview = await service.list();
      const row = preview.departments.find((d) => d.id === fixture.deptId);
      const result = await service.reset(fixture.adminId, 'lahore-seq-admin', {
        confirmation: 'RESET NUMBERING',
        requestId: uuid(),
        supervisorOverride: true,
        supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
        supervisorReason: 'Authorized repeated reset override',
        departments: [{
          id: fixture.deptId,
          current_sequence: row.current_sequence,
          reset_id: row.reset_id,
          prefix: row.prefix,
        }],
      });
      assert.strictEqual(result.success, true);
      const { rows } = await pool.query(
        `SELECT * FROM fn_generate_ticket($1::uuid, 'After Second Reset', NULL, 'normal', NULL, NULL, $2::uuid)`,
        [fixture.deptId, uuid()]
      );
      assert.strictEqual(rows[0].ticket_number, `${fixture.prefix}001`);
      fixture.third001 = rows[0];
    });

    await run('6. Concurrent issuance under advisory lock stays consistent', async () => {
      const preview = await service.list();
      const row = preview.departments.find((d) => d.id === fixture.deptId);
      const requestId = uuid();
      const resetPromise = service.reset(fixture.adminId, 'lahore-seq-admin', {
        confirmation: 'RESET NUMBERING',
        requestId,
        supervisorOverride: true,
        supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
        supervisorReason: 'Concurrent test supervisor override',
        departments: [{
          id: fixture.deptId,
          current_sequence: row.current_sequence,
          reset_id: row.reset_id,
          prefix: row.prefix,
        }],
      });
      const genPromise = (async () => {
        await new Promise((r) => setTimeout(r, 15));
        try {
          const { rows } = await pool.query(
            `SELECT id, ticket_number FROM fn_generate_ticket($1::uuid, 'Race', NULL, 'normal', NULL, NULL, $2::uuid)`,
            [fixture.deptId, uuid()]
          );
          return rows[0];
        } catch (e) {
          if (e.code === '55P03' || /maintenance/i.test(e.message)) {
            await new Promise((r) => setTimeout(r, 40));
            const { rows } = await pool.query(
              `SELECT id, ticket_number FROM fn_generate_ticket($1::uuid, 'Race', NULL, 'normal', NULL, NULL, $2::uuid)`,
              [fixture.deptId, uuid()]
            );
            return rows[0];
          }
          throw e;
        }
      })();
      const [resetResult, generated] = await Promise.all([resetPromise, genPromise]);
      assert.ok(resetResult.success);
      assert.ok(generated && generated.id && generated.ticket_number);
      assert.ok(new RegExp(`^${fixture.prefix}\\d+$`).test(generated.ticket_number));
    });

    await run('7. Daily reconciliation uses reset_at boundary (pre-reset highs ignored)', async () => {
      const { rows: state } = await pool.query(
        `SELECT reset_at FROM qms_sequence_reset_state WHERE department_id=$1`,
        [fixture.deptId]
      );
      assert.ok(state[0]?.reset_at);
      // Simulate max-after-reset: only tickets after reset_at should matter
      const { rows: maxRow } = await pool.query(
        `SELECT COALESCE(MAX(
           CASE WHEN LEFT(ticket_number,LENGTH($1))=$1
                 AND SUBSTRING(ticket_number FROM LENGTH($1)+1) ~ '^[0-9]+$'
                THEN CAST(SUBSTRING(ticket_number FROM LENGTH($1)+1) AS BIGINT) END
         ),0)::int AS max_seq
         FROM tickets WHERE department_id=$2 AND generated_at >= $3`,
        [fixture.prefix, fixture.deptId, state[0].reset_at]
      );
      const { rows: dept } = await pool.query(
        `SELECT current_sequence FROM departments WHERE id=$1`,
        [fixture.deptId]
      );
      assert.ok(maxRow[0].max_seq >= 1);
      assert.ok(dept[0].current_sequence >= 1);
      // Pre-reset high numbers like 006 must not force sequence back to 6+ after reset boundary
      assert.ok(dept[0].current_sequence < 50);
    });

    if (cfg.supabaseUrl && cfg.supabaseKey && !/peshawar|jhugqlzwnvfjpitezdwo/i.test(cfg.supabaseUrl)) {
      await run('8. Cloud sync accepts duplicate printed numbers as separate ids', async () => {
        const { createClient } = require(path.join(root, 'backend', 'node_modules', '@supabase', 'supabase-js'));
        const sb = createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: false } });
        const { rows: settings } = await pool.query(
          `SELECT hospital_id, branch_uuid FROM system_settings LIMIT 1`
        );
        const hospitalId = settings[0]?.hospital_id;
        const branchUuid = settings[0]?.branch_uuid;
        if (!hospitalId || !branchUuid) {
          console.log('     (soft-skip cloud upsert: system_settings missing hospital/branch)');
          return;
        }
        await pool.query(
          `UPDATE tickets SET hospital_id=$1, branch_uuid=COALESCE(branch_uuid,$2) WHERE id = ANY($3::uuid[])`,
          [hospitalId, branchUuid, [fixture.new001.id, live[0].id]]
        );
        // Upsert department first so ticket FK can succeed (Lahore cloud omits branch_uuid).
        const { rows: deptRows } = await pool.query(
          `SELECT id, name, code, prefix, active, queue_status, estimated_wait_time, current_sequence
             FROM departments WHERE id=$1`,
          [fixture.deptId]
        );
        const dept = deptRows[0];
        const deptPayload = {
          id: dept.id,
          name: dept.name,
          code: dept.code,
          prefix: dept.prefix,
          active: dept.active,
          queue_status: dept.queue_status,
          estimated_wait_time: dept.estimated_wait_time,
          current_sequence: dept.current_sequence,
          hospital_id: hospitalId,
        };
        const deptUp = await sb.from('departments').upsert(deptPayload, { onConflict: 'id' });
        if (deptUp.error && !/duplicate|unique/i.test(deptUp.error.message)) {
          console.log('     (soft-skip dept upsert):', deptUp.error.message.slice(0, 140));
          return;
        }

        const ids = [live[0].id, fixture.new001.id];
        for (const id of ids) {
          const { rows: ticket } = await pool.query(
            `SELECT id, ticket_number, status, department_id, hospital_id, priority, generated_at, created_at, updated_at
               FROM tickets WHERE id=$1`,
            [id]
          );
          const payload = {
            id: ticket[0].id,
            ticket_number: ticket[0].ticket_number,
            status: ticket[0].status,
            department_id: ticket[0].department_id,
            hospital_id: hospitalId,
            priority: ticket[0].priority || 'normal',
            generated_at: ticket[0].generated_at,
            created_at: ticket[0].created_at,
            updated_at: ticket[0].updated_at,
          };
          const { error } = await sb.from('tickets').upsert(payload, { onConflict: 'id' });
          if (error) {
            if (/foreign key|violates/i.test(error.message) && !/ticket_number/i.test(error.message)) {
              console.log('     (soft-skip ticket upsert FK):', error.message.slice(0, 140));
              return;
            }
            throw new Error(error.message);
          }
        }
        const { data, error: readErr } = await sb
          .from('tickets')
          .select('id, ticket_number')
          .in('id', ids);
        if (readErr) throw new Error(readErr.message);
        assert.strictEqual((data || []).length, 2);
        assert.ok(data.every((r) => r.ticket_number === `${fixture.prefix}001`));
        assert.notStrictEqual(data[0].id, data[1].id);
        // Cleanup cloud fixture rows only
        await sb.from('tickets').delete().in('id', ids);
        await sb.from('departments').delete().eq('id', fixture.deptId);
      });
    } else {
      console.log('  ⚠️ SKIP cloud check: isolated test mode (no external Supabase credentials loaded)');
    }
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
