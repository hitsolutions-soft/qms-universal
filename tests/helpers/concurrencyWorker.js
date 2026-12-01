'use strict';

/**
 * Worker process for testing multi-process PostgreSQL ticket sequence concurrency.
 * Spawned by tests/ticketSequenceConcurrency.test.js.
 */

const { Pool } = require('../../backend/node_modules/pg');

process.on('message', async (msg) => {
  if (msg.action !== 'start') return;

  const { deptId, count, dbConfig } = msg;
  const pool = new Pool({
    ...dbConfig,
    max: Math.min(count, 15),
    connectionTimeoutMillis: 5000,
  });

  const tickets = [];
  const errors = [];

  try {
    const tasks = Array.from({ length: count }, async (_, i) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL statement_timeout = '15s'");

        const res = await client.query(
          'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, NULL, NULL, NULL, NULL)',
          [deptId, `Worker-${process.pid}-P${i}`, null, 'normal']
        );
        const ticket = res.rows[0];
        await client.query('COMMIT');
        tickets.push({
          id: ticket.id,
          ticketNumber: ticket.ticket_number,
          pid: process.pid,
        });
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        errors.push({ pid: process.pid, error: err.message, code: err.code });
      } finally {
        client.release();
      }
    });

    await Promise.all(tasks);
    await pool.end();

    process.send({
      success: errors.length === 0,
      pid: process.pid,
      tickets,
      errors,
    }, () => {
      process.exit(errors.length === 0 ? 0 : 1);
    });
  } catch (fatal) {
    try { await pool.end(); } catch (_) {}
    process.send({
      success: false,
      pid: process.pid,
      tickets,
      errors: [{ fatal: fatal.message }],
    }, () => {
      process.exit(1);
    });
  }
});
