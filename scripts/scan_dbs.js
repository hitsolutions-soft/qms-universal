const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function scan() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const dbsClient = new Client({ ...creds, database: 'postgres' });
  await dbsClient.connect();
  const dbs = (await dbsClient.query("SELECT datname FROM pg_database WHERE datistemplate = false")).rows.map(r => r.datname);
  await dbsClient.end();

  for (const db of dbs) {
    try {
      const c = new Client({ ...creds, database: db });
      await c.connect();
      const hasTickets = await c.query("SELECT to_regclass('tickets') as reg");
      if (hasTickets.rows[0].reg) {
        const count = (await c.query('SELECT COUNT(*) FROM tickets')).rows[0].count;
        if (parseInt(count) > 0) {
          console.log(`Database ${db} has ${count} tickets!`);
          const t008 = (await c.query("SELECT id, ticket_number, status, department_id, assigned_counter_id, created_at FROM tickets WHERE ticket_number LIKE '%008%' OR ticket_number LIKE '%0008%'")).rows;
          if (t008.length > 0) {
            console.log(`  Matching 008 tickets in ${db}:`, t008);
          }
        }
      }
      await c.end();
    } catch (e) {
      // ignore
    }
  }
}
scan().catch(console.error);
