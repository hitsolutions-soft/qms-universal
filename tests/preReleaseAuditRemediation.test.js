'use strict';

/**
 * ============================================================================
 * QMS Universal — Pre-Release Audit Remediation Regression Suite
 * ============================================================================
 *
 * Strictly isolated against a disposable PostgreSQL 15 cluster (zero impact on
 * any existing branch or production database).
 *
 * Covers every audit remediation finding end-to-end:
 *   - C-1: Full Migration 051 apply -> rollback_051 -> generate ticket -> re-apply 051 -> generate ticket
 *   - H-3: SequenceResetService list(), manual reset(), and supervisor override reset() on BOTH
 *          pre-051 (rolled-back) AND post-051 schemas with zero SQLSTATE 25P02 transaction aborts
 *   - H-1: Actual recoveryService.performStartupRecovery() for:
 *          * Asia/Dubai branch
 *          * America/New_York branch when Karachi date differs from branch-local date
 *          * Overnight serving, called, and hold tickets (preserving Migration 047 protection)
 *          * Restarts immediately before and after branch-local midnight (no duplicate resets)
 *   - H-2: Admin UI accessibility of Ticket Sequence, All Tickets, Clear Pending Tickets without
 *          duplicate sequence-reset buttons
 *   - M-1: Branch-local waiting queue & waiting count boundaries in localDAL
 *   - M-3: Server-side ticket number validation in feedbackService.submitFeedbackSubmission()
 *          and POST /api/feedback/submissions (valid, invalid, omitted/anonymous, expired, bad ticketId)
 *   - L-1: Ticket-mode dispenser device-specific questionnaire assignment while keeping ticket printing
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
module.paths.push(path.join(ROOT, 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { startIsolatedTestCluster } = require('./helpers/isolatedTestPg');

const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');
const ROLLBACK_051_PATH = path.join(MIGRATIONS_DIR, 'rollback_051_automatic_branch_timezone_sequence_rollover.sql');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ FAIL: ${name}`);
    console.error('    ', err && err.stack ? err.stack : err);
  }
}

function makeHttpRequest(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : {}; } catch (_) { parsed = { raw: data }; }
        resolve({ status: res.statusCode, body: parsed, text: data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  console.log('\n========================================================================');
  console.log('  QMS UNIVERSAL — PRE-RELEASE AUDIT REMEDIATION SUITE');
  console.log('========================================================================\n');

  const savedEnv = { ...process.env };
  const cluster = await startIsolatedTestCluster({
    tmpPrefix: 'qms-audit-rem-',
    dbName: 'qms_audit_rem_test',
    provisionSupervisor: true
  });
  let appPool = null;
  let superPool = null;
  let appServer = null;

  try {
    process.env.NODE_ENV = 'test';
    process.env.QMS_DEV = '1';
    process.env.QMS_LAHORE_DEV = '1';
    process.env.QMS_RUNTIME_ROOT = cluster.runtimeDir;
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';

    appPool = new Pool(cluster.appCfg);
    superPool = new Pool(cluster.superCfg);

    const localPgPool = require('../backend/config/localPgPool');
    localPgPool._pool = appPool;
    localPgPool._state = localPgPool.PG_STATES.CONNECTED;

    const dal = require('../backend/config/dal');
    const Migrator = require('../backend/db/migrator');
    const { SequenceResetService } = require('../backend/services/sequenceResetService');
    const recoveryService = require('../backend/services/recoveryService');
    const jwtSecretService = require('../backend/services/jwtSecretService');

    const adminUser = await dal.createUser({
      username: 'audit_admin',
      password: 'hashed_password',
      role: 'admin',
      permissions: { canGenerateTickets: true, canCallTokens: true, canManageCounters: true, canViewReports: true },
      isActive: true
    });
    const adminToken = jwt.sign(
      { userId: adminUser.id, id: adminUser.id, username: adminUser.username, role: adminUser.role, tokenVersion: adminUser.token_version || 1 },
      jwtSecretService.getJwtSecret(),
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    const adminAuth = { Authorization: `Bearer ${adminToken}` };

    const app = express();
    app.use(express.json());
    app.set('io', { emit: () => {}, to: () => ({ emit: () => {} }) });
    app.use('/api/feedback', require('../backend/routes/feedback'));
    app.use('/api/tickets', require('../backend/routes/tickets'));

    appServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const appPort = appServer.address().port;

    const dept1 = await dal.createDepartment({
      name: 'Audit General',
      code: 'AUDGEN',
      prefix: 'M',
      active: true
    });
    const dept2 = await dal.createDepartment({
      name: 'Audit Priority',
      code: 'AUDPRI',
      prefix: 'N',
      active: true
    });
    const ticketDisp = await dal.createDispenser({
      dispenserId: 'DISP-AUD-1',
      name: 'Audit Ticket Dispenser',
      location: 'Hall 1',
      deviceMode: 'ticket',
      enabled: true,
      departments: [dept1.id, dept2.id]
    });

    // Mirror production install-pg.ps1 ownership model: ordinary app objects (departments,
    // fn_generate_ticket, fn_get_branch_timezone) are owned by unprivileged qms_app while
    // Migration 047 security objects remain owned by qms_security_owner.
    await superPool.query(`
      ALTER TABLE public.departments OWNER TO qms_app;
      ALTER TABLE public.schema_migrations OWNER TO qms_app;
      ALTER FUNCTION public.fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID, UUID, TEXT) OWNER TO qms_app;
      ALTER FUNCTION public.fn_get_branch_timezone() OWNER TO qms_app;
    `);

    const seqService = new SequenceResetService(appPool);

    // ========================================================================
    // 1. C-1 & H-3: FULL MIGRATION 051 APPLY -> ROLLBACK -> PRE-051 -> RE-APPLY
    // ========================================================================
    console.log('── Section 1: C-1 (Migration 051 Cycle) & H-3 (Pre-051 & Post-051 SequenceResetService) ──');

    await runTest('R1.1: Migration 051 initial state verified (signature, ownership, 047 invariants, ticket M001)', async () => {
      const fnMeta = await appPool.query(`
        SELECT p.proname, p.pronargs, pg_get_userbyid(p.proowner) AS owner_role
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'fn_generate_ticket'
      `);
      assert.strictEqual(fnMeta.rows.length, 1, 'Exactly one canonical fn_generate_ticket must exist');
      assert.strictEqual(fnMeta.rows[0].pronargs, 8);
      assert.strictEqual(fnMeta.rows[0].owner_role, 'qms_app');

      const tzFn = await appPool.query(`SELECT fn_get_branch_timezone() AS tz`);
      assert.strictEqual(tzFn.rows[0].tz, 'Asia/Karachi');

      const ovrMeta = await superPool.query(`
        SELECT pg_get_userbyid(p.proowner) AS owner_role
        FROM pg_proc p
        WHERE p.proname = 'fn_supervisor_override_sequence_reset'
      `);
      assert.strictEqual(ovrMeta.rows[0].owner_role, 'qms_security_owner', 'Migration 047 owner must remain qms_security_owner');

      const t1 = await dal.generateTicket({
        departmentId: dept1.id,
        dispenserId: ticketDisp.id,
        requestId: crypto.randomUUID()
      });
      assert.strictEqual(t1.ticketNumber, 'M001');
    });

    await runTest('R1.2: Transactional rollback_051 succeeds as qms_app, restores Migration 044 fn_generate_ticket, preserves data, and allows ticket M002', async () => {
      const rollbackSql = fs.readFileSync(ROLLBACK_051_PATH, 'utf8');
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(rollbackSql);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }

      // Verify Migration 051 helper & columns are cleanly removed
      const tzExists = await appPool.query(
        `SELECT COUNT(*)::int AS c FROM pg_proc WHERE proname = 'fn_get_branch_timezone'`
      );
      assert.strictEqual(tzExists.rows[0].c, 0, 'fn_get_branch_timezone must be dropped after rollback');

      const cols051 = await appPool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'departments'
          AND column_name IN ('initial_sequence', 'last_sequence_reset_at', 'last_sequence_reset_type')
      `);
      assert.strictEqual(cols051.rows.length, 0, 'All 3 Migration 051 columns must be dropped');

      const migRow = await appPool.query(
        `SELECT COUNT(*)::int AS c FROM schema_migrations WHERE filename = '051_automatic_branch_timezone_sequence_rollover.sql'`
      );
      assert.strictEqual(migRow.rows[0].c, 0, 'Migration 051 tracking row must be removed on rollback');

      // Verify restored canonical 8-parameter fn_generate_ticket works immediately
      const fnMeta = await appPool.query(`
        SELECT p.pronargs, pg_get_userbyid(p.proowner) AS owner_role
        FROM pg_proc p WHERE p.proname = 'fn_generate_ticket'
      `);
      assert.strictEqual(fnMeta.rows.length, 1);
      assert.strictEqual(fnMeta.rows[0].pronargs, 8);
      assert.strictEqual(fnMeta.rows[0].owner_role, 'qms_app');

      // Existing M001 preserved & new ticket M002 succeeds cleanly
      const t2ReqId = crypto.randomUUID();
      const t2 = await dal.generateTicket({
        departmentId: dept1.id,
        dispenserId: ticketDisp.id,
        requestId: t2ReqId
      });
      assert.strictEqual(t2.ticketNumber, 'M002', 'Ticket generation after rollback_051 must succeed cleanly at M002');

      // Idempotency preserved on restored Migration 044 function
      const t2Replay = await dal.generateTicket({
        departmentId: dept1.id,
        dispenserId: ticketDisp.id,
        requestId: t2ReqId
      });
      assert.strictEqual(t2Replay.id, t2.id, 'Idempotency must remain intact after rollback');
    });

    await runTest('R1.3 (H-3): SequenceResetService list(), manual reset(), and supervisor override succeed on pre-051 schema with zero 25P02', async () => {
      // 1. Pre-051 list()
      const listed = await seqService.list();
      const d1 = listed.departments.find((d) => d.id === dept1.id);
      assert.ok(d1 && d1.current_sequence === 2 && d1.initialSequence === 1);

      // 2. Pre-051 standard manual reset (no active consultations)
      const manualRes = await seqService.reset(adminUser.id, adminUser.username, {
        requestId: crypto.randomUUID(),
        confirmation: 'RESET NUMBERING',
        departments: [{ id: d1.id, current_sequence: d1.current_sequence, reset_id: d1.reset_id, prefix: d1.prefix }]
      });
      assert.strictEqual(manualRes.success, true);

      const tAfterManual = await dal.generateTicket({
        departmentId: dept1.id,
        dispenserId: ticketDisp.id,
        requestId: crypto.randomUUID()
      });
      assert.strictEqual(tAfterManual.ticketNumber, 'M001');

      // 3. Pre-051 supervisor override with active serving ticket
      await appPool.query(`UPDATE tickets SET status = 'serving' WHERE id = $1`, [tAfterManual.id]);
      const listedActive = await seqService.list();
      const d1Active = listedActive.departments.find((d) => d.id === dept1.id);

      const ovrRes = await seqService.reset(adminUser.id, adminUser.username, {
        requestId: crypto.randomUUID(),
        confirmation: 'RESET NUMBERING',
        supervisorOverride: true,
        supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
        supervisorReason: 'Pre-051 audit remediation verification override',
        departments: [{ id: d1Active.id, current_sequence: d1Active.current_sequence, reset_id: d1Active.reset_id, prefix: d1Active.prefix }]
      });
      assert.strictEqual(ovrRes.success, true);
      assert.strictEqual(ovrRes.supervisorOverride, true);

      // Active serving ticket must remain completely untouched
      const chkServing = await appPool.query(`SELECT status, ticket_number FROM tickets WHERE id = $1`, [tAfterManual.id]);
      assert.strictEqual(chkServing.rows[0].status, 'serving');
      assert.strictEqual(chkServing.rows[0].ticket_number, 'M001');
      await appPool.query(`UPDATE tickets SET status = 'completed' WHERE id = $1`, [tAfterManual.id]);
    });

    await runTest('R1.4: Re-applying Migration 051 via Migrator succeeds, generates next ticket cleanly, and updates post-051 reset metadata', async () => {
      const migrator = new Migrator(appPool, MIGRATIONS_DIR);
      const migRes = await migrator.migrate();
      assert.strictEqual(migRes.errors.length, 0, `Re-apply 051 failed: ${JSON.stringify(migRes.errors)}`);
      assert.deepStrictEqual(migRes.applied, ['051_automatic_branch_timezone_sequence_rollover.sql']);

      // Generate ticket after re-apply -> starts at M001 cleanly after prior reset
      const tPostReapply = await dal.generateTicket({
        departmentId: dept1.id,
        dispenserId: ticketDisp.id,
        requestId: crypto.randomUUID()
      });
      assert.strictEqual(tPostReapply.ticketNumber, 'M001');

      const tPostReapply2 = await dal.generateTicket({
        departmentId: dept1.id,
        dispenserId: ticketDisp.id,
        requestId: crypto.randomUUID()
      });
      assert.strictEqual(tPostReapply2.ticketNumber, 'M002');

      // Post-051 manual reset updates last_sequence_reset_at & last_sequence_reset_type = 'manual'
      const listedPost = await seqService.list();
      const d1Post = listedPost.departments.find((d) => d.id === dept1.id);
      const resetPost = await seqService.reset(adminUser.id, adminUser.username, {
        requestId: crypto.randomUUID(),
        confirmation: 'RESET NUMBERING',
        departments: [{ id: d1Post.id, current_sequence: d1Post.current_sequence, reset_id: d1Post.reset_id, prefix: d1Post.prefix }]
      });
      assert.strictEqual(resetPost.success, true);

      const metaRow = (await appPool.query(
        `SELECT current_sequence, last_sequence_reset_at, last_sequence_reset_type FROM departments WHERE id = $1`,
        [dept1.id]
      )).rows[0];
      assert.strictEqual(metaRow.current_sequence, 0);
      assert.ok(metaRow.last_sequence_reset_at, 'Post-051 manual reset must populate last_sequence_reset_at');
      assert.strictEqual(metaRow.last_sequence_reset_type, 'manual');

      // Post-051 supervisor override updates last_sequence_reset_type = 'supervisor_override'
      const tServ = await dal.generateTicket({ departmentId: dept1.id, dispenserId: ticketDisp.id, requestId: crypto.randomUUID() });
      await appPool.query(`UPDATE tickets SET status = 'serving' WHERE id = $1`, [tServ.id]);
      const listedPost2 = await seqService.list();
      const d1Post2 = listedPost2.departments.find((d) => d.id === dept1.id);
      const ovrPost = await seqService.reset(adminUser.id, adminUser.username, {
        requestId: crypto.randomUUID(),
        confirmation: 'RESET NUMBERING',
        supervisorOverride: true,
        supervisorConfirmation: 'OVERRIDE ACTIVE TICKETS',
        supervisorReason: 'Post-051 supervisor metadata verification',
        departments: [{ id: d1Post2.id, current_sequence: d1Post2.current_sequence, reset_id: d1Post2.reset_id, prefix: d1Post2.prefix }]
      });
      assert.strictEqual(ovrPost.success, true);

      const metaOvr = (await appPool.query(
        `SELECT current_sequence, last_sequence_reset_at, last_sequence_reset_type FROM departments WHERE id = $1`,
        [dept1.id]
      )).rows[0];
      assert.strictEqual(metaOvr.current_sequence, 0);
      assert.strictEqual(metaOvr.last_sequence_reset_type, 'supervisor_override');

      await appPool.query(`UPDATE tickets SET status = 'completed' WHERE id = $1`, [tServ.id]);
    });

    // ========================================================================
    // 2. H-1: STARTUP RECOVERY (NON-PKT TIMEZONES & OVERNIGHT ACTIVE TICKETS)
    // ========================================================================
    console.log('\n── Section 2: H-1 (recoveryService.performStartupRecovery) & M-1 (Branch-Local Queue Counts) ──');

    await runTest('R2.1 (H-1): Asia/Dubai startup recovery when PKT is already tomorrow does NOT prematurely reset', async () => {
      try {
        await appPool.query(`UPDATE system_settings SET timezone = 'Asia/Dubai', updated_at = NOW()`);
        // 2026-12-01T19:30:00Z = 2026-12-02 00:30 PKT (tomorrow!), 2026-12-01 23:30 Dubai (still today!)
        const dubaiPreMidnight = new Date('2026-12-01T19:30:00.000Z');
        await appPool.query(
          `UPDATE departments SET current_sequence = 18, sequence_date = '2026-12-01' WHERE id = $1`,
          [dept1.id]
        );
        await appPool.query(
          `UPDATE departments SET current_sequence = 7, sequence_date = '2026-12-01' WHERE id = $1`,
          [dept2.id]
        );

        const report = await recoveryService.performStartupRecovery(dal, null, { now: dubaiPreMidnight });
        assert.strictEqual(report.success, true);
        assert.strictEqual(report.timezone, 'Asia/Dubai');
        assert.strictEqual(report.todayDate, '2026-12-01');
        assert.strictEqual(report.rolledOverCount, 0, 'Must NOT reset before Dubai midnight even though PKT is already Dec 2');

        const d1Row = (await appPool.query(
          `SELECT current_sequence, TO_CHAR(sequence_date, 'YYYY-MM-DD') AS sd FROM departments WHERE id = $1`,
          [dept1.id]
        )).rows[0];
        assert.strictEqual(d1Row.current_sequence, 18);
        assert.strictEqual(d1Row.sd, '2026-12-01');
      } finally {
        await appPool.query(`UPDATE system_settings SET timezone = 'Asia/Karachi', updated_at = NOW()`);
      }
    });

    await runTest('R2.2 (H-1): America/New_York startup recovery immediately before & after local midnight (no duplicate resets)', async () => {
      try {
        await appPool.query(`UPDATE system_settings SET timezone = 'America/New_York', updated_at = NOW()`);
        await appPool.query(`UPDATE departments SET current_sequence = 33, sequence_date = '2026-12-01' WHERE id = $1`, [dept1.id]);
        await appPool.query(`UPDATE departments SET current_sequence = 12, sequence_date = '2026-12-01' WHERE id = $1`, [dept2.id]);
        // Ensure prior test tickets are older than 2026-12-02 00:00 EST (2026-12-02T05:00:00Z)
        await appPool.query(`UPDATE tickets SET generated_at = '2026-12-01T18:00:00.000Z', status = 'completed'`);

        // 2026-12-02T04:55:00Z = 2026-12-01 23:55 EST (5 min before NY midnight; PKT is already 09:55 Dec 2!)
        const beforeNyMidnight = new Date('2026-12-02T04:55:00.000Z');
        const repBefore = await recoveryService.performStartupRecovery(dal, null, { now: beforeNyMidnight });
        assert.strictEqual(repBefore.success, true);
        assert.strictEqual(repBefore.timezone, 'America/New_York');
        assert.strictEqual(repBefore.todayDate, '2026-12-01');
        assert.strictEqual(repBefore.rolledOverCount, 0, 'Restart 5 min before NY midnight must NOT reset');

        // 2026-12-02T05:05:00Z = 2026-12-02 00:05 EST (5 min after NY midnight)
        const afterNyMidnight = new Date('2026-12-02T05:05:00.000Z');
        const repAfter = await recoveryService.performStartupRecovery(dal, null, { now: afterNyMidnight });
        assert.strictEqual(repAfter.success, true);
        assert.strictEqual(repAfter.todayDate, '2026-12-02');
        assert.ok(repAfter.rolledOverCount >= 2, 'Both idle departments should roll over after NY midnight');

        const d1After = (await appPool.query(
          `SELECT current_sequence, TO_CHAR(sequence_date, 'YYYY-MM-DD') AS sd, last_sequence_reset_type FROM departments WHERE id = $1`,
          [dept1.id]
        )).rows[0];
        assert.strictEqual(d1After.current_sequence, 0);
        assert.strictEqual(d1After.sd, '2026-12-02');
        assert.strictEqual(d1After.last_sequence_reset_type, 'auto_daily');

        // Second restart 5 min later must NOT cause a duplicate reset
        const secondRestart = new Date('2026-12-02T05:10:00.000Z');
        const repSecond = await recoveryService.performStartupRecovery(dal, null, { now: secondRestart });
        assert.strictEqual(repSecond.success, true);
        assert.strictEqual(repSecond.rolledOverCount, 0, 'Repeated restart after midnight must produce zero duplicate resets');
      } finally {
        await appPool.query(`UPDATE system_settings SET timezone = 'Asia/Karachi', updated_at = NOW()`);
      }
    });

    for (const activeStatus of ['serving', 'called', 'hold']) {
      await runTest(`R2.3 (H-1): Overnight '${activeStatus}' ticket does not break startup recovery & atomic rollover preserves active ticket`, async () => {
        // Insert an overnight active ticket from yesterday
        const ins = await appPool.query(
          `INSERT INTO tickets (ticket_number, department_id, priority, status, generated_at)
           VALUES ($1, $2, 'normal', $3, NOW() - INTERVAL '18 hours')
           RETURNING id, ticket_number, status`,
          [`M088`, dept1.id, activeStatus]
        );
        const overnightTicket = ins.rows[0];

        // Put dept1 on yesterday with positive sequence
        await appPool.query(
          `UPDATE departments SET current_sequence = 88, sequence_date = ((NOW() AT TIME ZONE 'Asia/Karachi')::DATE - 1) WHERE id = $1`,
          [dept1.id]
        );

        // Startup recovery MUST succeed (never hit Migration 047 23514!) and defer zero-reset
        const report = await recoveryService.performStartupRecovery(dal, null);
        assert.strictEqual(report.success, true, `Startup recovery failed with overnight '${activeStatus}' ticket: ${report.error}`);
        assert.ok(report.deferredDueToActiveConsultations >= 1, `Expected rollover deferred for active '${activeStatus}' ticket`);

        // Verify department stayed on yesterday's sequence_date so fn_generate_ticket atomically rolls over
        const deptBefore = (await appPool.query(
          `SELECT current_sequence, TO_CHAR(sequence_date, 'YYYY-MM-DD') AS sd FROM departments WHERE id = $1`,
          [dept1.id]
        )).rows[0];
        assert.strictEqual(deptBefore.current_sequence, 88);

        // First new-day ticket atomically rolls over to M001 inside fn_generate_ticket
        const newDayTicket = await dal.generateTicket({
          departmentId: dept1.id,
          dispenserId: ticketDisp.id,
          requestId: crypto.randomUUID()
        });
        assert.strictEqual(newDayTicket.ticketNumber, 'M001', `First new-day ticket with overnight '${activeStatus}' ticket must roll over to M001`);

        // Overnight active ticket must remain completely unmodified
        const checkOvernight = (await appPool.query(
          `SELECT id, ticket_number, status FROM tickets WHERE id = $1`,
          [overnightTicket.id]
        )).rows[0];
        assert.strictEqual(checkOvernight.id, overnightTicket.id);
        assert.strictEqual(checkOvernight.ticket_number, 'M088');
        assert.strictEqual(checkOvernight.status, activeStatus, `Overnight '${activeStatus}' ticket status must never be modified`);

        // Clean up active status and age newDayTicket back to yesterday so next iteration starts with maxTodaySeq = 0
        await appPool.query(`UPDATE tickets SET status = 'completed' WHERE id = $1`, [overnightTicket.id]);
        await appPool.query(`UPDATE tickets SET status = 'completed', generated_at = NOW() - INTERVAL '25 hours' WHERE id = $1`, [newDayTicket.id]);
      });
    }

    await runTest('R2.4 (M-1): localDAL.getWaitingQueue & getWaitingCount respect configured branch timezone', async () => {
      try {
        await appPool.query(`UPDATE system_settings SET timezone = 'America/New_York', updated_at = NOW()`);
        // Clear waiting tickets in dept2
        await appPool.query(`UPDATE tickets SET status = 'completed' WHERE department_id = $1`, [dept2.id]);

        const { getTodayBounds } = require('../backend/utils/branchTimezone');
        const nyBounds = getTodayBounds('America/New_York', new Date());
        const nyMidnightMs = new Date(nyBounds.startISO).getTime();

        // Insert 1 waiting ticket 10 minutes BEFORE NY midnight (yesterday in NY) and 1 ticket 10 minutes AFTER NY midnight (today in NY)
        await appPool.query(
          `INSERT INTO tickets (ticket_number, department_id, priority, status, generated_at)
           VALUES ('N901', $1, 'normal', 'waiting', $2),
                  ('N001', $1, 'normal', 'waiting', $3)`,
          [dept2.id, new Date(nyMidnightMs - 10 * 60 * 1000).toISOString(), new Date(nyMidnightMs + 10 * 60 * 1000).toISOString()]
        );

        const waitingQueue = await dal.getWaitingQueue(dept2.id);
        const waitingCount = await dal.getWaitingCount(dept2.id);
        assert.strictEqual(waitingCount, 1, 'getWaitingCount must count only branch-local today waiting tickets');
        assert.strictEqual(waitingQueue.length, 1);
        assert.strictEqual(waitingQueue[0].ticketNumber, 'N001');
      } finally {
        await appPool.query(`UPDATE system_settings SET timezone = 'Asia/Karachi', updated_at = NOW()`);
      }
    });

    // ========================================================================
    // 3. M-3: SERVER-SIDE FEEDBACK TICKET NUMBER VALIDATION & L-1 DEVICE ASSIGN
    // ========================================================================
    console.log('\n── Section 3: M-3 (Direct Feedback Ticket Validation), H-2 (Admin Controls) & L-1 ──');

    // Create a clean published questionnaire for direct feedback tests
    const qCreate = await makeHttpRequest(appPort, 'POST', '/api/feedback/questionnaires', adminAuth, {
      code: 'audit-remediation-fb',
      title: { en: 'Audit Survey', ur: 'آڈٹ سروے' },
      channels: ['dispenser'],
      isDefault: true,
      supportedLanguages: ['en', 'ur'],
      defaultLanguage: 'en',
      questions: [
        { questionKey: 'overall', questionType: 'rating', label: { en: 'Overall Rating', ur: 'مجموعی درجہ بندی' }, isRequired: true, displayOrder: 1 }
      ]
    });
    assert.strictEqual(qCreate.status, 201, `Create questionnaire failed: ${qCreate.text}`);
    const qId = qCreate.body.questionnaire.id;
    const qPub = await makeHttpRequest(appPort, 'POST', `/api/feedback/questionnaires/${qId}/publish`, adminAuth, {});
    assert.strictEqual(qPub.status, 200);
    const qVerId = qPub.body.questionnaire.activeVersion.id;

    await runTest('R3.1 (M-3): Direct POST /api/feedback/submissions rejects invalid/unknown ticketNumber with 404 (zero rows stored)', async () => {
      const before = (await appPool.query('SELECT COUNT(*)::int AS c FROM feedback_submissions')).rows[0].c;
      const res = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: qId,
        questionnaireVersionId: qVerId,
        ticketNumber: 'FAKE999',
        language: 'en',
        idempotencyKey: crypto.randomUUID(),
        answers: [{ questionKey: 'overall', value: 4 }]
      });
      assert.strictEqual(res.status, 404, `Expected 404 for invalid ticketNumber, got ${res.status}: ${res.text}`);
      assert.strictEqual(res.body.code, 'TICKET_NOT_FOUND');

      const after = (await appPool.query('SELECT COUNT(*)::int AS c FROM feedback_submissions')).rows[0].c;
      assert.strictEqual(after, before, 'Invalid ticketNumber must not persist any feedback row');
    });

    await runTest('R3.2 (M-3): Direct POST /api/feedback/submissions rejects expired/out-of-window ticketNumber', async () => {
      await appPool.query(
        `INSERT INTO tickets (ticket_number, department_id, priority, status, generated_at)
         VALUES ('M777', $1, 'normal', 'completed', NOW() - INTERVAL '72 hours')`,
        [dept1.id]
      );
      const before = (await appPool.query('SELECT COUNT(*)::int AS c FROM feedback_submissions')).rows[0].c;
      const res = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: qId,
        questionnaireVersionId: qVerId,
        ticketNumber: 'M777',
        language: 'en',
        idempotencyKey: crypto.randomUUID(),
        answers: [{ questionKey: 'overall', value: 3 }]
      });
      assert.ok([404, 410].includes(res.status), `Expected 404/410 for expired ticketNumber, got ${res.status}: ${res.text}`);
      const after = (await appPool.query('SELECT COUNT(*)::int AS c FROM feedback_submissions')).rows[0].c;
      assert.strictEqual(after, before);
    });

    await runTest('R3.3 (M-3): Direct POST /api/feedback/submissions validates & links genuine ticketNumber, preserves anonymous, and rejects invalid ticketId', async () => {
      // 1. Valid local ticketNumber without ticketId -> resolves local ticket & links ticket_id
      const freshTicket = await dal.generateTicket({
        departmentId: dept1.id,
        dispenserId: ticketDisp.id,
        requestId: crypto.randomUUID()
      });
      const validRes = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: qId,
        questionnaireVersionId: qVerId,
        ticketNumber: freshTicket.ticketNumber.toLowerCase(),
        language: 'en',
        idempotencyKey: crypto.randomUUID(),
        answers: [{ questionKey: 'overall', value: 5 }]
      });
      assert.strictEqual(validRes.status, 201, `Valid ticketNumber submission failed: ${validRes.text}`);
      const dbRow = (await appPool.query(
        `SELECT ticket_id, ticket_number_snapshot, is_anonymous FROM feedback_submissions WHERE id = $1`,
        [validRes.body.submissionId]
      )).rows[0];
      assert.strictEqual(dbRow.ticket_id, freshTicket.id, 'Resolved ticket_id must match local ticket');
      assert.strictEqual(dbRow.ticket_number_snapshot, freshTicket.ticketNumber);
      assert.strictEqual(dbRow.is_anonymous, false);

      // 2. Omitted ticketNumber -> anonymous submission succeeds
      const anonRes = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: qId,
        questionnaireVersionId: qVerId,
        departmentId: dept1.id,
        language: 'ur',
        idempotencyKey: crypto.randomUUID(),
        answers: [{ questionKey: 'overall', value: 4 }]
      });
      assert.strictEqual(anonRes.status, 201, `Anonymous submission failed: ${anonRes.text}`);
      const anonDb = (await appPool.query(
        `SELECT ticket_id, ticket_number_snapshot, is_anonymous FROM feedback_submissions WHERE id = $1`,
        [anonRes.body.submissionId]
      )).rows[0];
      assert.strictEqual(anonDb.ticket_id, null);
      assert.strictEqual(anonDb.ticket_number_snapshot, null);
      assert.strictEqual(anonDb.is_anonymous, true);

      // 3. Invalid non-UUID ticketId -> 400 INVALID_TICKET_ID
      const badIdRes = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: qId,
        questionnaireVersionId: qVerId,
        ticketId: 'not-a-uuid',
        language: 'en',
        idempotencyKey: crypto.randomUUID(),
        answers: [{ questionKey: 'overall', value: 5 }]
      });
      assert.strictEqual(badIdRes.status, 400);
      assert.strictEqual(badIdRes.body.code, 'INVALID_TICKET_ID');

      // 4. Unknown valid UUID ticketId -> 404 TICKET_NOT_FOUND
      const unknownIdRes = await makeHttpRequest(appPort, 'POST', '/api/feedback/submissions', adminAuth, {
        questionnaireId: qId,
        questionnaireVersionId: qVerId,
        ticketId: crypto.randomUUID(),
        language: 'en',
        idempotencyKey: crypto.randomUUID(),
        answers: [{ questionKey: 'overall', value: 5 }]
      });
      assert.strictEqual(unknownIdRes.status, 404);
      assert.strictEqual(unknownIdRes.body.code, 'TICKET_NOT_FOUND');
    });

    await runTest('R3.4 (H-2 & L-1): Admin UI preserves Ticket Sequence + All Tickets + Clear Pending Tickets, and ticket-mode dispenser supports questionnaire assignment', async () => {
      const adminSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/AdminDashboard.js'), 'utf8');
      const clearSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/PendingQueueClear.js'), 'utf8');
      const regSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/TicketRegister.js'), 'utf8');
      const tsqSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/TicketSequenceControl.js'), 'utf8');

      assert.ok(adminSrc.includes('<TicketSequenceControl />'));
      assert.ok(adminSrc.includes('<TicketRegister />'));
      assert.ok(adminSrc.includes('<PendingQueueClear />'));
      assert.ok(tsqSrc.includes('Ticket Sequence'));
      assert.ok(regSrc.includes('All Tickets'));
      assert.ok(clearSrc.includes('Clear Pending Tickets'));
      assert.strictEqual(clearSrc.includes('Reset Ticket Number Sequence'), false);
      assert.strictEqual(clearSrc.includes('HitzQmsSequenceReset'), false);

      // L-1: Ticket-mode dispenser appears in /api/feedback/devices and accepts questionnaire assignment
      const assignRes = await makeHttpRequest(appPort, 'PUT', `/api/feedback/questionnaires/${qId}/assign-devices`, adminAuth, {
        dispenserIds: [ticketDisp.id]
      });
      assert.strictEqual(assignRes.status, 200);
      const devRes = await makeHttpRequest(appPort, 'GET', '/api/feedback/devices', adminAuth);
      assert.strictEqual(devRes.status, 200);
      const found = devRes.body.devices.find((d) => d.id === ticketDisp.id);
      assert.ok(found && found.assignedQuestionnaireId === qId, 'Ticket-mode dispenser must support device-specific questionnaire assignment');
    });

  } finally {
    if (appServer) await new Promise((r) => appServer.close(r));
    if (appPool) await appPool.end().catch(() => {});
    if (superPool) await superPool.end().catch(() => {});
    Object.keys(process.env).forEach((k) => {
      if (!(k in savedEnv)) delete process.env[k];
    });
    Object.assign(process.env, savedEnv);
    cluster.stop();
  }

  console.log('\n========================================================================');
  console.log(`  PRE-RELEASE AUDIT REMEDIATION SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
