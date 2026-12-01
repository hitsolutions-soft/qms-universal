const crypto = require('crypto');
function invalid(message, status = 400) { return Object.assign(new Error(message), { status }); }
function dateRange(input = {}, now = new Date()) {
  const today = new Date(now.getTime() + 5 * 3600000).toISOString().slice(0, 10);
  const startDate = input.mode === 'today' ? today : input.startDate;
  const endDate = input.mode === 'today' ? today : input.endDate;
  if (!['today','custom'].includes(input.mode)) throw invalid('Choose Today or Custom date range.');
  for (const value of [startDate, endDate]) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        Number.isNaN(Date.parse(value)) || new Date(value + 'T00:00:00Z').toISOString().slice(0,10) !== value) throw invalid('Invalid date.');
  }
  if (startDate > endDate || endDate > today) throw invalid('Choose a valid range ending today or earlier.');
  return { mode: input.mode, startDate, endDate, timezone: 'Asia/Karachi',
    start: new Date(startDate + 'T00:00:00+05:00').toISOString(),
    end: new Date(Date.parse(endDate + 'T00:00:00+05:00') + 86400000).toISOString() };
}
const eligible = `t.status = 'waiting' AND NOT EXISTS (SELECT 1 FROM counters c WHERE c.current_ticket_id = t.id)`;
class PendingQueueService {
  constructor(pool) { this.pool = pool; }
  async preview(adminId, input) {
    const range = dateRange(input);
    const { rows } = await this.pool.query(`SELECT t.id FROM tickets t WHERE ${eligible}
      AND COALESCE(t.generated_at,t.created_at) >= $1 AND COALESCE(t.generated_at,t.created_at) < $2
      ORDER BY t.id LIMIT 50001`, [range.start, range.end]);
    if (rows.length > 50000) throw invalid('Select a smaller date range.');
    const id = crypto.randomUUID();
    await this.pool.query(`INSERT INTO qms_pending_clear_requests(id,admin_id,selection,ticket_ids)
      VALUES($1,$2,$3,$4)`, [id, adminId, JSON.stringify(range), rows.map(r => r.id)]);
    return { id, count: rows.length, range, expiresInSeconds: 600 };
  }
  async clear(adminId, adminName, id) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw invalid('Preview required.');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SET LOCAL statement_timeout = '30s'");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('qms_queue_maintenance_lock'))");
      const { rows: previews } = await client.query('SELECT * FROM qms_pending_clear_requests WHERE id=$1 AND admin_id=$2 FOR UPDATE', [id,adminId]);
      const preview = previews[0];
      if (!preview) throw invalid('Preview not found. Create a new preview.',404);
      if (preview.completed_at) { await client.query('COMMIT'); return preview.result; }
      if (new Date(preview.expires_at).getTime() < Date.now()) throw invalid('Preview expired. Create a new preview.',409);
      // Same table lock order as existing queue maintenance; blocks a concurrent call
      // from assigning a previewed waiting ticket during the status change.
      await client.query('LOCK TABLE counters, departments IN SHARE ROW EXCLUSIVE MODE');
      await client.query('LOCK TABLE tickets IN SHARE ROW EXCLUSIVE MODE');
      const { rows } = await client.query(`UPDATE tickets t SET status='cancelled',cancelled_at=NOW(),
        queue_closed_at=NOW(),queue_close_reason='Closed without service',updated_at=NOW()
        WHERE t.id = ANY($1::uuid[]) AND ${eligible} RETURNING t.*`, [preview.ticket_ids]);
      for (const ticket of rows) {
        await client.query(`INSERT INTO activities(action,ticket_id,department_id,details,"user")
          VALUES('PENDING_TICKET_CLOSED',$1,$2,$3,$4)`, [ticket.id,ticket.department_id,
          'Closed without service; ticket and report history retained. Batch ' + id,adminName]);
      }
      // Existing database triggers enqueue ticket UPDATEs; do not suppress/delete outbox.
      const result = { success:true, cleared:rows.length, previewCount:preview.ticket_ids.length,
        excludedSincePreview:preview.ticket_ids.length-rows.length, range:preview.selection,
        message:'Pending tickets closed without service. History and numbering preserved.' };
      await client.query('UPDATE qms_pending_clear_requests SET completed_at=NOW(),result=$2 WHERE id=$1', [id,JSON.stringify(result)]);
      await client.query('COMMIT');
      return result;
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
}
module.exports = { PendingQueueService, dateRange };
