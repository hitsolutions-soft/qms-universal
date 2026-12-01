const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function run() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const c = new Client(creds);
  await c.connect();
  await c.query("UPDATE displays SET enabled = true, is_deleted = false, active = true, status = 'online' WHERE display_id IN ('WAIT-03', 'WAIT-02')");
  const res = await c.query('SELECT display_id, name, type, enabled, active, is_deleted, status FROM displays');
  console.log('Displays:', res.rows);
  await c.end();
}

run().catch(console.error);
