const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function main() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const c = new Client({ ...creds, database: 'hospital_qms_isolated_diag' });
  await c.connect();
  const res = await c.query("SELECT id, ticket_number, status, department_id, assigned_counter_number, called_at FROM tickets ORDER BY created_at ASC");
  console.log(res.rows);
  const displays = await c.query("SELECT * FROM displays");
  console.log('Displays:', displays.rows);
  const counters = await c.query("SELECT * FROM counters");
  console.log('Counters:', counters.rows);
  const depts = await c.query("SELECT * FROM departments");
  console.log('Depts:', depts.rows);
  await c.end();
}

main().catch(console.error);
