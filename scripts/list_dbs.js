const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function main() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const client = new Client({ ...creds, database: 'postgres' });
  await client.connect();

  const dbs = await client.query("SELECT datname FROM pg_database WHERE datistemplate = false");
  console.log('Databases:', dbs.rows.map(r => r.datname));

  await client.end();
}

main().catch(console.error);
