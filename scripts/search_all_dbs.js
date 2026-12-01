const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function main() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const client = new Client({ ...creds, database: 'postgres' });
  await client.connect();
  const dbs = (await client.query("SELECT datname FROM pg_database WHERE datistemplate = false")).rows.map(r => r.datname);
  await client.end();

  for (const db of dbs) {
    try {
      const c = new Client({ ...creds, database: db });
      await c.connect();
      const hasTickets = await c.query("SELECT to_regclass('tickets') as reg");
      if (hasTickets.rows[0].reg) {
        const count = await c.query("SELECT count(*) FROM tickets");
        const t008 = await c.query("SELECT * FROM tickets WHERE ticket_number LIKE '%008%' OR ticket_number LIKE '%0008%'");
        if (Number(count.rows[0].count) > 0 || t008.rows.length > 0) {
          console.log(`Database [${db}]: total tickets = ${count.rows[0].count}, matches = ${t008.rows.length}`);
          if (t008.rows.length > 0) {
            console.log('Matches in', db, t008.rows);
          }
        }
      }
      await c.end();
    } catch (err) {
      // ignore
    }
  }
}

main().catch(console.error);
