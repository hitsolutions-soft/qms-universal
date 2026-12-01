const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function check() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const c = new Client({ ...creds, database: 'hospital_qms_isolated_diag' });
  await c.connect();
  const tables = await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
  for (const t of tables.rows) {
    const res = await c.query(`SELECT COUNT(*) FROM "${t.table_name}"`);
    const count = parseInt(res.rows[0].count);
    if (count > 0) console.log(`${t.table_name}: ${count}`);
  }
  const tickets = await c.query("SELECT ticket_number, status, department_id, assigned_counter_id, assigned_counter_number, called_at FROM tickets");
  console.log('Tickets:', tickets.rows);
  const displays = await c.query("SELECT * FROM displays");
  console.log('Displays:', displays.rows);
  const counters = await c.query("SELECT * FROM counters");
  console.log('Counters:', counters.rows);
  await c.end();
}
check().catch(console.error);
