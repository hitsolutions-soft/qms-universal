const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function main() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const client = new Client(creds);
  await client.connect();

  const tables = await client.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog')");
  console.log('Tables in hospital_qms:', tables.rows);

  await client.end();
}

main().catch(console.error);
