const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function main() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const client = new Client(creds);
  await client.connect();

  console.log('--- COLUMNS OF TICKETS ---');
  const cols = await client.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'tickets'");
  console.log(cols.rows.map(r => r.column_name));

  console.log('\n--- ALL TICKETS ---');
  const allRes = await client.query("SELECT * FROM tickets ORDER BY created_at DESC");
  console.log(`Total tickets: ${allRes.rows.length}`);
  for (const t of allRes.rows) {
    console.log(`ID: ${t.id} | No: ${t.ticket_number} | Status: ${t.status} | Dept: ${t.department_id} | Created: ${t.created_at} | Called: ${t.called_at || t.served_at}`);
  }

  console.log('\n--- COUNTERS ---');
  const cRes = await client.query("SELECT * FROM counters");
  console.log(cRes.rows);

  console.log('\n--- DEPARTMENTS ---');
  const dRes = await client.query("SELECT * FROM departments");
  console.log(dRes.rows);

  console.log('\n--- WAITING DISPLAYS ---');
  const wRes = await client.query("SELECT * FROM waiting_displays");
  console.log(wRes.rows);

  console.log('\n--- DISPENSERS ---');
  const dispRes = await client.query("SELECT * FROM ticket_dispensers");
  console.log(dispRes.rows);

  await client.end();
}

main().catch(console.error);
