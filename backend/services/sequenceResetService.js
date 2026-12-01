'use strict';

/**
 * SequenceResetService — restart department ticket numbering while retaining history.
 * Milestone: M2.3-H — Active Ticket Protection & Sequence Reset Policy Hardening
 *
 * Distinct from PendingQueueService (clear pending waiting tickets) and from retired
 * destructive global resets.
 *
 * MANDATORY RESET POLICY (M2.3-H):
 * 1. Blocking States: Tickets in 'called', 'serving', or 'hold' represent active patient
 *    consultations at counter desks and strictly BLOCK sequence reset, unless an explicit,
 *    authorized supervisor override is supplied.
 * 2. Non-Blocking States: 'waiting', 'skipped', 'blocked', 'completed', 'cancelled', and
 *    'transferred' tickets NEVER automatically block a sequence restart.
 * 3. Reset only sets departments.current_sequence = 0 so the next issued ticket is prefix+001.
 * 4. Existing ticket rows (UUID, printed number, status, timestamps, queue position, reports)
 *    are left untouched. Duplicate printed numbers across series are prevented from concurrent
 *    active consultations via partial unique index idx_tickets_active_consultation_unique.
 * 5. Daily maintenance uses qms_sequence_reset_state.reset_at so pre-reset tickets do not
 *    pull the counter back up.
 */

const crypto = require('crypto');
const supervisorKeyService = require('./supervisorKeyService');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** Active operational statuses that represent live counter consultations and BLOCK reset. */
const ACTIVE_CONSULTATION_STATUSES = ['called', 'serving', 'hold'];

/** Informational live-queue statuses query fragment (retained for backward compatibility). */
const LIVE_QUEUE_STATUSES = `t.status IN ('waiting','called','serving','hold')`;

const liveCountSql = `SELECT COUNT(*)::int AS count FROM tickets t WHERE ${LIVE_QUEUE_STATUSES} AND (
  t.department_id = $1
  OR (
    LEFT(t.ticket_number, LENGTH($2)) = $2
    AND SUBSTRING(t.ticket_number FROM LENGTH($2) + 1) ~ '^[0-9]+$'
  )
)`;

const activeConsultationCountSql = `SELECT COUNT(*)::int AS count FROM tickets t WHERE t.status IN ('called','serving','hold') AND (
  t.department_id = $1
  OR (
    LEFT(t.ticket_number, LENGTH($2)) = $2
    AND SUBSTRING(t.ticket_number FROM LENGTH($2) + 1) ~ '^[0-9]+$'
  )
)`;

const waitingCountSql = `SELECT COUNT(*)::int AS count FROM tickets t WHERE t.status = 'waiting' AND (
  t.department_id = $1
  OR (
    LEFT(t.ticket_number, LENGTH($2)) = $2
    AND SUBSTRING(t.ticket_number FROM LENGTH($2) + 1) ~ '^[0-9]+$'
  )
)`;

const historicalSkipped = `SELECT COUNT(*)::int AS count FROM tickets t WHERE t.status = 'skipped' AND (
  t.department_id = $1
  OR (
    LEFT(t.ticket_number, LENGTH($2)) = $2
    AND SUBSTRING(t.ticket_number FROM LENGTH($2) + 1) ~ '^[0-9]+$'
  )
)`;

class SequenceResetService {
  constructor(pool) {
    this.pool = pool;
  }

  async list() {
    const { rows } = await this.pool.query(`
      SELECT d.id, d.name, d.prefix, d.current_sequence, d.sequence_date,
             s.request_id AS reset_id
        FROM departments d
        LEFT JOIN qms_sequence_reset_state s ON s.department_id = d.id
       ORDER BY d.name, d.id`);

    for (const d of rows) {
      const prefix = d.prefix == null ? 'A' : d.prefix;
      
      const liveRes = await this.pool.query(liveCountSql, [d.id, prefix]);
      const liveCount = liveRes.rows[0].count;

      const activeRes = await this.pool.query(activeConsultationCountSql, [d.id, prefix]);
      const activeCount = activeRes.rows[0].count;

      const waitingRes = await this.pool.query(waitingCountSql, [d.id, prefix]);
      const waitingCount = waitingRes.rows[0].count;

      const skippedRes = await this.pool.query(historicalSkipped, [d.id, prefix]);
      const skippedCount = skippedRes.rows[0].count;

      d.activeTickets = liveCount; // Total live queue tickets (waiting, called, serving, hold)
      d.activeConsultations = activeCount; // Active desk consultations (called, serving, hold)
      d.waitingTickets = waitingCount;
      d.historicalSkippedTickets = skippedCount;
      d.nextAfterReset = `${prefix}001`;

      // Policy M2.3-H: Active consultation tickets block reset. Waiting & skipped tickets do not block.
      d.blockedByLiveTickets = activeCount > 0;
      d.blockedBySkipped = false;
      d.canReset = activeCount === 0;
    }
    return { departments: rows };
  }

  async reset(adminId, adminName, input) {
    if (input.confirmation !== 'RESET NUMBERING') {
      throw fail('Type RESET NUMBERING to confirm.');
    }
    if (!uuid.test(input.requestId || '')) {
      throw fail('A request ID is required. Refresh the preview.');
    }
    if (!Array.isArray(input.departments) || !input.departments.length || input.departments.length > 1000) {
      throw fail('Select departments.');
    }

    const ids = input.departments.map((d) => String(d.id || '').toLowerCase()).sort();
    if (ids.some((id) => !uuid.test(id)) || new Set(ids).size !== ids.length) {
      throw fail('Invalid department selection.');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SET LOCAL statement_timeout = '30s'");

      // 1. Transaction-level advisory lock serializes reset vs fn_generate_ticket's shared lock
      await client.query("SELECT pg_advisory_xact_lock(hashtext('qms_queue_maintenance_lock'))");

      // 2. Check previous request idempotency
      const previous = (await client.query(
        'SELECT * FROM qms_sequence_reset_requests WHERE id = $1',
        [input.requestId]
      )).rows[0];

      if (previous) {
        if (previous.admin_id !== adminId || JSON.stringify(previous.selection) !== JSON.stringify(ids)) {
          throw fail('Request ID belongs to a different operation.', 409);
        }
        await client.query('COMMIT');
        return { ...previous.result, replayed: true };
      }

      // 3. Freeze concurrent status transitions and departments
      await client.query('LOCK TABLE counters, departments IN SHARE ROW EXCLUSIVE MODE');
      await client.query('LOCK TABLE tickets IN SHARE MODE');

      // 4. Lock selected departments in sorted order FOR UPDATE OF d
      const { rows } = await client.query(`
        SELECT d.id, d.name, d.prefix, d.current_sequence, d.sequence_date,
               s.request_id AS reset_id
          FROM departments d
          LEFT JOIN qms_sequence_reset_state s ON s.department_id = d.id
         WHERE d.id = ANY($1::uuid[])
         ORDER BY d.id FOR UPDATE OF d`, [ids]);

      if (rows.length !== ids.length) {
        throw fail('A selected department no longer exists.', 409);
      }

      // 5. Stale preview guard
      for (const d of rows) {
        const expected = input.departments.find((x) => x.id.toLowerCase() === d.id);
        if (
          expected.current_sequence !== d.current_sequence
          || expected.reset_id !== d.reset_id
          || expected.prefix !== d.prefix
        ) {
          throw fail('Numbering changed since the preview. Close this window and preview again.', 409);
        }
      }

      // 6. Query ACTIVE consultation tickets across all selected departments
      // States that block reset: called, serving, hold
      // States that do not block: waiting, skipped, blocked, completed, cancelled
      const { rows: activeTickets } = await client.query(`
        SELECT t.id, t.ticket_number, t.status, t.department_id, d.name AS department_name
          FROM tickets t
          JOIN departments d ON d.id = t.department_id
         WHERE (
           t.department_id = ANY($1::uuid[])
           OR (
             t.status IN ('called', 'serving', 'hold')
             AND EXISTS (
               SELECT 1 FROM departments d2
                WHERE d2.id = ANY($1::uuid[])
                  AND d2.prefix IS NOT NULL
                  AND LEFT(t.ticket_number, LENGTH(d2.prefix)) = d2.prefix
                  AND SUBSTRING(t.ticket_number FROM LENGTH(d2.prefix) + 1) ~ '^[0-9]+$'
             )
           )
         )
         AND t.status IN ('called', 'serving', 'hold')
         ORDER BY d.name, t.ticket_number`, [ids]);

      let isSupervisorOverride = false;
      if (activeTickets.length > 0) {
        // Active consultation tickets exist! Check for supervisor override.
        if (input.supervisorOverride === true) {
          // Strong server-side role verification against database users table
          const { rows: userRows } = await client.query(
            'SELECT id, username, role, is_active FROM users WHERE id = $1',
            [adminId]
          );
          const user = userRows[0];
          if (!user || user.role !== 'admin' || !user.is_active) {
            throw fail('Supervisor override rejected: administrative role required.', 403);
          }
          if (input.supervisorConfirmation !== 'OVERRIDE ACTIVE TICKETS') {
            throw fail('Type OVERRIDE ACTIVE TICKETS to confirm supervisor override.', 400);
          }
          if (!input.supervisorReason || typeof input.supervisorReason !== 'string' || input.supervisorReason.trim().length < 5) {
            throw fail('A valid supervisor reason is required to override active tickets.', 400);
          }

          isSupervisorOverride = true;
        } else {
          const summary = activeTickets.map(t => `${t.ticket_number} (${t.status} in ${t.department_name})`).join(', ');
          throw fail(
            `Cannot restart numbering: ${activeTickets.length} active ticket(s) in progress: ${summary}. Conclude consultations or provide supervisor override.`,
            409
          );
        }
      }

      // 7. Atomic reset execution within this protected transaction
      const resetAt = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at;
      const result = {
        success: true,
        requestId: input.requestId,
        resetAt,
        supervisorOverride: isSupervisorOverride,
        departments: rows.map((d) => ({
          id: d.id,
          name: d.name,
          previousSequence: d.current_sequence,
          nextNumber: `${d.prefix == null ? 'A' : d.prefix}001`,
          activeTicketsAtReset: activeTickets.filter(t => t.department_id === d.id).length
        })),
        message: isSupervisorOverride
          ? 'Numbering restarted via supervisor override. Existing active and queued tickets keep their IDs, printed numbers, status, and history.'
          : 'Numbering restarted. Existing tickets keep their IDs, printed numbers, status, and history. Next new ticket for each selected department is prefix+001.'
      };

      // 8. Record request idempotency
      await client.query(
        'INSERT INTO qms_sequence_reset_requests(id, admin_id, selection, result) VALUES($1, $2, $3, $4)',
        [input.requestId, adminId, ids, JSON.stringify(result)]
      );

      // 9. Update state, reset sequence, and record activity audit log
      for (const d of rows) {
        const prefix = d.prefix == null ? 'A' : d.prefix;
        const nextNumber = `${prefix}001`;

        if (isSupervisorOverride) {
          // M2.3-H2: Privileged Cryptographic Authorization via DPAPI Vault & HMAC-SHA256
          const keyData = supervisorKeyService.getOrGenerateSigningKey();
          const nonce = crypto.randomUUID();
          const nowEpoch = Math.floor(Date.now() / 1000);
          const issuedAt = nowEpoch;
          const expiresAt = nowEpoch + 180; // 3-minute validity window

          const canonicalPayload = supervisorKeyService.buildCanonicalPayload({
            adminId,
            departmentId: d.id,
            requestId: input.requestId,
            confirmation: input.supervisorConfirmation,
            reason: input.supervisorReason,
            issuedAt,
            expiresAt,
            nonce
          });

          const signature = supervisorKeyService.signPayload(keyData.keySecret, canonicalPayload);

          await client.query(`
            SELECT fn_supervisor_override_sequence_reset(
              $1::uuid,
              $2::uuid,
              $3::text,
              $4::text,
              $5::uuid,
              $6::bigint,
              $7::bigint,
              $8::uuid,
              $9::varchar,
              $10::varchar
            )`,
            [
              d.id,
              adminId,
              input.supervisorConfirmation,
              input.supervisorReason,
              input.requestId,
              issuedAt,
              expiresAt,
              nonce,
              keyData.keyId,
              signature
            ]
          );
        } else {
          // Standard un-overridden reset (when zero active consultation tickets exist)
          await client.query(`
            INSERT INTO qms_sequence_reset_state(department_id, reset_at, request_id)
            VALUES($1, $2, $3)
            ON CONFLICT(department_id) DO UPDATE
              SET reset_at = EXCLUDED.reset_at,
                  request_id = EXCLUDED.request_id`,
            [d.id, resetAt, input.requestId]
          );

          await client.query(`
            UPDATE departments
               SET current_sequence = 0,
                   sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE,
                   updated_at = NOW()
             WHERE id = $1`, [d.id]);

          const auditDetails = {
            requestId: input.requestId,
            previousSequence: d.current_sequence,
            nextNumber,
            historyPreserved: true,
            liveTicketsDoNotBlock: true,
            waitingTicketsDoNotBlock: true,
            skippedTicketsDoNotBlock: true,
            activeTicketsBlocked: true,
            supervisorOverride: false,
            supervisorId: null,
            supervisorName: null,
            supervisorReason: null,
            activeTicketsAtReset: []
          };

          await client.query(`
            INSERT INTO activities(action, department_id, details, "user")
            VALUES($1, $2, $3, $4)`,
            ['TICKET_SEQUENCE_RESTARTED', d.id, JSON.stringify(auditDetails), adminName]
          );
        }

        // M2.4-B: Record transactional outbox event for Head Office sequence reset parity
        await client.query(`
          INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
          VALUES ('system_settings', $1, 'SEQUENCE_RESET', $2, NOW())
        `, [
          d.id,
          JSON.stringify({
            department_id: d.id,
            department_name: d.name,
            previous_sequence: d.current_sequence,
            new_sequence: 0,
            reset_boundary_at: resetAt,
            reset_reason: isSupervisorOverride ? `Supervisor override: ${input.supervisorReason}` : 'Department sequence restart',
            reset_by: adminName || 'supervisor',
            request_id: input.requestId
          })
        ]);
      }

      await client.query('COMMIT');

      try {
        const { requestCloudSync } = require('../utils/requestCloudSync');
        requestCloudSync('department_sequence_reset');
      } catch (_) {}

      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      if (['55P03', '40P01', '57014'].includes(e.code)) {
        throw fail('Queue is busy. No numbering changed. Retry shortly.', 409);
      }
      throw e;
    } finally {
      client.release();
    }
  }
}

module.exports = { SequenceResetService, LIVE_QUEUE_STATUSES, ACTIVE_CONSULTATION_STATUSES };
