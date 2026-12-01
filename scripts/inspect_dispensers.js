const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function run() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const c = new Client(creds);
  await c.connect();
  const res = await c.query('SELECT id, dispenser_id, name, enabled, settings, status, is_deleted, device_token FROM dispensers');
  console.log('Dispensers in DB:');
  for (const d of res.rows) {
    console.log(`- ${d.dispenser_id} (${d.name}): enabled=${d.enabled}, is_deleted=${d.is_deleted}, mode=${d.settings?.printMode}, printer=${d.settings?.printerName}, useLocal=${d.settings?.useLocalPrinter}`);
  }
  await c.end();
}

run().catch(console.error);
