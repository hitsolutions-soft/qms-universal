const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function main() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const client = new Client(creds);
  await client.connect();

  console.log('=== USERS ===');
  const u = await client.query("SELECT id, username, role FROM users");
  console.log(u.rows);

  console.log('=== DEPARTMENTS ===');
  const d = await client.query("SELECT id, name, code, prefix FROM departments");
  console.log(d.rows);

  console.log('=== COUNTERS ===');
  const c = await client.query("SELECT * FROM counters");
  console.log(c.rows);

  console.log('=== DISPENSERS ===');
  const disp = await client.query("SELECT * FROM dispensers");
  console.log(disp.rows);

  console.log('=== DISPLAYS ===');
  const dispLay = await client.query("SELECT * FROM displays");
  console.log(dispLay.rows);

  console.log('=== DISPLAY_DEPARTMENTS ===');
  const dd = await client.query("SELECT * FROM display_departments");
  console.log(dd.rows);

  console.log('=== DISPLAY_COUNTERS ===');
  const dc = await client.query("SELECT * FROM display_counters");
  console.log(dc.rows);

  console.log('=== DEVICES ===');
  const dev = await client.query("SELECT * FROM devices");
  console.log(dev.rows);

  console.log('=== TICKETS (ALL) ===');
  const t = await client.query("SELECT * FROM tickets ORDER BY created_at ASC");
  console.log(`Ticket count: ${t.rows.length}`);
  for (const row of t.rows) {
    console.log(JSON.stringify(row));
  }

  await client.end();
}

main().catch(console.error);
