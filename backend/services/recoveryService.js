const localDAL = require('../config/dal');
const { getTodayBounds, resolveBranchTimezoneFromPool } = require('../utils/branchTimezone');

/**
 * RecoveryService — Server Restart Recovery Logic
 *
 * Ensures uninterrupted, consistent queue operation across server restarts:
 * 1. Restores active ticket queue states (waiting, called, serving, hold) for today.
 * 2. Audits and reconciles counter assignments against real ticket records.
 * 3. Preserves department sequential numbering in the configured branch-local timezone
 *    without violating Migration 047 active-consultation protection.
 * 4. Provides audio/print guard timestamp (`serverRestartedAt`) to prevent replay storms.
 * 5. Emits `system-recovery-complete` event to connected LAN clients via Socket.IO.
 */
class RecoveryService {
  constructor() {
    this.serverRestartedAt = new Date();
    this.isRecovered = false;
    this.recoveryReport = null;
  }

  /**
   * Run recovery sequence after database connection and migrations
   * @param {object} dalInstance - DAL instance (defaults to dal.js)
   * @param {object} io - Socket.IO server instance
   * @param {object} [options] - Optional deterministic overrides ({ now, timeZone }) for tests
   */
  async performStartupRecovery(dalInstance, io, options = {}) {
    const dal = dalInstance || localDAL;
    console.log(`\n========================================`);
    console.log(`🏥 [QMS RECOVERY] Starting Server Restart Recovery (${this.serverRestartedAt.toISOString()})...`);
    console.log(`========================================`);

    const now = options.now instanceof Date ? options.now : new Date();
    const report = {
      restartedAt: this.serverRestartedAt.toISOString(),
      timezone: null,
      todayDate: null,
      activeTicketsRestored: 0,
      countersRestored: 0,
      staleCountersCleared: 0,
      departmentsActive: 0,
      rolledOverCount: 0,
      deferredDueToActiveConsultations: 0,
      recoveredAt: null,
      success: false
    };

    try {
      const branchTz = options.timeZone || (await resolveBranchTimezoneFromPool(dal.pool));
      const bounds = getTodayBounds(branchTz, now);
      const todayStart = bounds.startISO;
      const todayLocal = bounds.todayDateStr;
      report.timezone = branchTz;
      report.todayDate = todayLocal;

      // Detect Migration 051 reset-metadata columns outside the transaction (never abort TX on pre-051 DBs)
      const { rows: colCheck } = await dal.pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'departments'
           AND column_name IN ('last_sequence_reset_at', 'last_sequence_reset_type')`
      );
      const has051MetadataCols = (colCheck[0]?.cnt || 0) === 2;

      // 1. Audit active tickets (preserves active tickets across midnight and restart indefinitely)
      const { rows: activeTickets } = await dal.pool.query(
        `SELECT id, ticket_number, status, department_id, assigned_counter_id, generated_at
         FROM tickets
         WHERE status IN ('waiting', 'called', 'serving', 'hold')
         ORDER BY priority_score DESC, generated_at ASC`
      );
      report.activeTicketsRestored = activeTickets.length;
      console.log(`📋 [QMS RECOVERY] Found ${activeTickets.length} active ticket(s) in queue (preserved across midnight/restart)`);

      // 2. Audit and reconcile counter assignments
      const { rows: countersWithTickets } = await dal.pool.query(
        `SELECT c.id, c.counter_number, c.current_ticket_id, c.status,
                t.status AS ticket_status, t.ticket_number
         FROM counters c
         LEFT JOIN tickets t ON t.id = c.current_ticket_id
         WHERE c.current_ticket_id IS NOT NULL AND c.is_deleted = FALSE`
      );

      for (const row of countersWithTickets) {
        // If ticket doesn't exist, or is already completed/skipped/cancelled, clear counter assignment
        if (!row.ticket_status || ['completed', 'skipped', 'cancelled'].includes(row.ticket_status)) {
          console.log(`🧹 [QMS RECOVERY] Clearing stale ticket reference from Counter ${row.counter_number} (ticket ${row.current_ticket_id})`);
          await dal.pool.query(
            `UPDATE counters SET current_ticket_id = NULL, status = 'active', updated_at = NOW() WHERE id = $1`,
            [row.id]
          );
          report.staleCountersCleared++;
        } else {
          console.log(`✅ [QMS RECOVERY] Restored Counter ${row.counter_number} -> Ticket ${row.ticket_number} (${row.ticket_status})`);
          report.countersRestored++;
        }
      }

      const client = await dal.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'))");

        // 3. Departments check & branch-local sequence preservation / recovery
        const { rows: activeDepts } = await client.query(
          `SELECT d.id, d.name, d.prefix, d.current_sequence, d.sequence_date,
                  TO_CHAR(d.sequence_date, 'YYYY-MM-DD') AS sequence_date_str,
                  (SELECT s.reset_at FROM qms_sequence_reset_state s WHERE s.department_id = d.id) AS numbering_reset_at
           FROM departments d
           WHERE d.active = TRUE
           ORDER BY d.id
           FOR UPDATE`
        );
        report.departmentsActive = activeDepts.length;

        for (const d of activeDepts) {
          const prefix = d.prefix == null ? 'A' : d.prefix;
          const sequenceStart = d.numbering_reset_at && new Date(d.numbering_reset_at) > new Date(todayStart)
            ? d.numbering_reset_at
            : todayStart;
          const { rows: seqRows } = await client.query(
            `SELECT COALESCE(MAX(
               CASE
                 WHEN LEFT(ticket_number, LENGTH($1)) = $1 AND SUBSTRING(ticket_number FROM LENGTH($1) + 1) ~ '^[0-9]+$'
                 THEN CAST(SUBSTRING(ticket_number FROM LENGTH($1) + 1) AS BIGINT)
                 ELSE NULL
               END
             ), 0) AS max_today_seq
             FROM tickets
             WHERE department_id = $2 AND generated_at >= $3`,
            [prefix, d.id, sequenceStart]
          );
          const maxTodaySeq = parseInt(seqRows[0]?.max_today_seq || '0', 10);
          // Compare pure PostgreSQL YYYY-MM-DD calendar date directly against branch-local date
          const sequenceDay = d.sequence_date_str || null;

          if (maxTodaySeq === 0 && (!sequenceDay || sequenceDay < todayLocal)) {
            // Preserve Migration 047 active-ticket protection: never reset current_sequence to 0
            // while active consultations (called/serving/hold) are in progress. Leave sequence_date
            // on the prior day so fn_generate_ticket atomically rolls the first new-day ticket to initial_sequence.
            const { rows: activeRows } = await client.query(
              `SELECT COUNT(*)::int AS cnt
               FROM tickets
               WHERE department_id = $1 AND status IN ('called', 'serving', 'hold')`,
              [d.id]
            );
            const activeConsultations = activeRows[0]?.cnt || 0;

            if (activeConsultations === 0) {
              if (has051MetadataCols) {
                await client.query(
                  `UPDATE departments
                   SET current_sequence = 0,
                       sequence_date = $1::DATE,
                       last_sequence_reset_at = NOW(),
                       last_sequence_reset_type = 'auto_daily',
                       updated_at = NOW()
                   WHERE id = $2`,
                  [todayLocal, d.id]
                );
              } else {
                await client.query(
                  `UPDATE departments
                   SET current_sequence = 0,
                       sequence_date = $1::DATE,
                       updated_at = NOW()
                   WHERE id = $2`,
                  [todayLocal, d.id]
                );
              }

              await client.query(
                `INSERT INTO activities (action, department_id, details, "user")
                 VALUES ('TICKET_SEQUENCE_AUTO_ROLLOVER', $1, $2, 'System')`,
                [
                  d.id,
                  JSON.stringify({
                    previousDate: sequenceDay,
                    newDate: todayLocal,
                    timezone: branchTz,
                    previousSequence: d.current_sequence,
                    newSequence: 0,
                    source: 'startup_recovery',
                    historyPreserved: true
                  })
                ]
              );

              await client.query(
                `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
                 VALUES ('system_settings', $1, 'SEQUENCE_RESET', $2, NOW())`,
                [
                  d.id,
                  JSON.stringify({
                    department_id: d.id,
                    department_name: d.name,
                    previous_sequence: d.current_sequence,
                    new_sequence: 0,
                    sequence_date: todayLocal,
                    timezone: branchTz,
                    reset_boundary_at: todayStart,
                    reset_reason: `Automated branch-local startup rollover (${branchTz})`,
                    reset_by: 'system_startup_recovery'
                  })
                ]
              );

              d.current_sequence = 0;
              report.rolledOverCount += 1;
              console.log(`🔄 [QMS RECOVERY] Department "${d.name}" sequence rolled over to 0 for new day (${todayLocal} ${branchTz})`);
            } else {
              report.deferredDueToActiveConsultations += 1;
              console.log(`ℹ️ [QMS RECOVERY] Preserving ${activeConsultations} active consultation(s) for "${d.name}"; atomic rollover deferred to fn_generate_ticket.`);
            }
          } else if (maxTodaySeq > d.current_sequence) {
            await client.query(
              `UPDATE departments
               SET current_sequence = $1,
                   sequence_date = $2::DATE,
                   updated_at = NOW()
               WHERE id = $3`,
              [maxTodaySeq, todayLocal, d.id]
            );
            console.log(`🔄 [QMS RECOVERY] Department "${d.name}" sequence recovered to committed max ${maxTodaySeq} (${todayLocal} ${branchTz})`);
            d.current_sequence = maxTodaySeq;
          }
          console.log(`🏢 [QMS RECOVERY] Department "${d.name}" (${d.prefix}) current sequence: ${d.current_sequence}`);
        }

        await client.query('COMMIT');

        if (report.rolledOverCount > 0) {
          try {
            const { requestCloudSync } = require('../utils/requestCloudSync');
            requestCloudSync('startup_recovery_midnight_reset');
          } catch (_) {}
        }
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }

      // 4. Mark recovery complete
      this.isRecovered = true;
      report.recoveredAt = new Date().toISOString();
      report.success = true;
      this.recoveryReport = report;

      console.log(`========================================`);
      console.log(`✅ [QMS RECOVERY] Recovery Complete. System is operational.`);
      console.log(`========================================\n`);

      // 5. Broadcast recovery complete to all connected Socket.IO clients if available
      if (io) {
        io.emit('system-recovery-complete', {
          serverRestartedAt: this.serverRestartedAt.toISOString(),
          recoveredAt: report.recoveredAt,
          activeTicketsCount: report.activeTicketsRestored
        });
      }

      return report;
    } catch (err) {
      console.error(`❌ [QMS RECOVERY] Recovery encountered an error:`, err.message);
      report.error = err.message;
      this.recoveryReport = report;
      return report;
    }
  }

  /**
   * Guard for voice announcement and print handlers:
   * Returns true if a timestamp occurred before this server instance started,
   * helping avoid replaying stale queues.
   */
  isFromBeforeRestart(timestamp) {
    if (!timestamp) return false;
    const time = new Date(timestamp).getTime();
    return time < this.serverRestartedAt.getTime();
  }
}

const recoveryService = new RecoveryService();
module.exports = recoveryService;
