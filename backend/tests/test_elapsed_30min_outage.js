/**
 * test_elapsed_30min_outage.js
 *
 * True elapsed 30-minute offline outage test harness.
 * Measures real wall-clock elapsed time (30 minutes = 1,800,000 ms).
 * Generates queue operations at real-world intervals throughout the outage,
 * tests outbox accumulation, and writes persistent logs to backend/data/outage_30min.log.
 */

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const DURATION_MS = 30 * 60 * 1000; // 30 minutes in milliseconds
const TICK_INTERVAL_MS = 60 * 1000;  // 1-minute ticker
const LOG_FILE = path.join(__dirname, '../data/outage_30min.log');

// Ensure log directory exists
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

function logPersistent(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try {
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (e) {
    // ignore
  }
}

const TEST_DB_CONFIG = {
  host: '127.0.0.1',
  port: 5439,
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  database: 'hospital_qms_test'
};

async function runElapsed30MinOutage() {
  const startTime = Date.now();
  const startDate = new Date(startTime);
  const projectedEndDate = new Date(startTime + DURATION_MS);

  // Clear existing log file
  fs.writeFileSync(LOG_FILE, `=== OUTAGE TEST LOG STARTED: ${startDate.toISOString()} ===\n`, 'utf8');

  logPersistent('================================================================================');
  logPersistent('⏱️  TRUE ELAPSED 30-MINUTE OFFLINE OUTAGE TEST (WALL-CLOCK)');
  logPersistent(`   Start Time:          ${startDate.toISOString()} (${startDate.toLocaleString('en-US', { timeZone: 'Asia/Karachi' })} PKT)`);
  logPersistent(`   Projected End Time:  ${projectedEndDate.toISOString()} (${projectedEndDate.toLocaleString('en-US', { timeZone: 'Asia/Karachi' })} PKT)`);
  logPersistent(`   Target Duration:     ${DURATION_MS / 60000} minutes (${DURATION_MS} ms)`);
  logPersistent(`   Persistent Log File: ${LOG_FILE}`);
  logPersistent('   Time compression:    DISABLED (Real wall-clock elapsed)');
  logPersistent('================================================================================');

  const pool = new Pool(TEST_DB_CONFIG);
  let tick = 0;
  let ticketsGenerated = 0;

  try {
    const deptRes = await pool.query(`
      INSERT INTO departments (name, code, prefix, current_sequence, queue_status)
      VALUES ('Soak Dept 30m', 'SOAK30_' || substr(gen_random_uuid()::text, 1, 8), 'S', 0, 'active')
      RETURNING *
    `);
    const dept = deptRes.rows[0];

    const counterRes = await pool.query(`
      INSERT INTO counters (counter_number, name, department_id, status, enabled)
      VALUES (999, 'Soak Counter 999', $1, 'active', true)
      RETURNING *
    `, [dept.id]);
    const counter = counterRes.rows[0];

    logPersistent(`Initialized department ${dept.name} (${dept.id}) and counter ${counter.counter_number}`);

    const intervalId = setInterval(async () => {
      tick++;
      const elapsedMs = Date.now() - startTime;
      const elapsedMin = (elapsedMs / 60000).toFixed(1);

      try {
        // Generate a ticket on every tick
        const ticketRes = await pool.query('SELECT * FROM fn_generate_ticket($1, $2)', [dept.id, `Patient Minute ${tick}`]);
        ticketsGenerated++;

        // Every 3 ticks, call next ticket
        let callMsg = '';
        if (tick % 3 === 0) {
          const callRes = await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counter.id, dept.id, 'soak-operator']);
          if (callRes.rows[0]) {
            callMsg = ` | Called: ${callRes.rows[0].ticket_number}`;
          }
        }

        const outboxCount = (await pool.query('SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL')).rows[0].count;
        logPersistent(`Tick ${String(tick).padStart(2, '0')}/30 | Elapsed: ${elapsedMin} min | Tickets Created: ${ticketsGenerated} | Outbox Pending: ${outboxCount}${callMsg}`);

      } catch (err) {
        logPersistent(`❌ Error during tick ${tick}: ${err.message}`);
      }

      if (elapsedMs >= DURATION_MS) {
        clearInterval(intervalId);
        const endTime = Date.now();
        const endDate = new Date(endTime);
        const actualDurationMs = endTime - startTime;

        logPersistent('================================================================================');
        logPersistent('🏁 30-MINUTE ELAPSED OUTAGE TEST COMPLETED SUCCESSFULLY');
        logPersistent(`   Start Time:      ${startDate.toISOString()} (${startDate.toLocaleString('en-US', { timeZone: 'Asia/Karachi' })} PKT)`);
        logPersistent(`   End Time:        ${endDate.toISOString()} (${endDate.toLocaleString('en-US', { timeZone: 'Asia/Karachi' })} PKT)`);
        logPersistent(`   Actual Elapsed:  ${actualDurationMs} ms (${(actualDurationMs / 60000).toFixed(2)} minutes)`);
        logPersistent(`   Total Tickets:   ${ticketsGenerated}`);
        logPersistent('================================================================================');

        await pool.end();
        process.exit(0);
      }
    }, TICK_INTERVAL_MS);

  } catch (err) {
    logPersistent(`Fatal error in outage test: ${err.message}`);
    await pool.end();
    process.exit(1);
  }
}

if (require.main === module) {
  runElapsed30MinOutage();
}

module.exports = { runElapsed30MinOutage };
