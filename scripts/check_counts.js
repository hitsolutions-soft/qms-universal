const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function run() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const c = new Client(creds);
  await c.connect();
  const tables = await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
  for (const t of tables.rows) {
    const res = await c.query(`SELECT COUNT(*) FROM "${t.table_name}"`);
    const count = parseInt(res.rows[0].count);
    if (count > 0) {
      console.log(`${t.table_name}: ${count}`);
    }
  }
  await c.end();
}

run().catch(console.error);
