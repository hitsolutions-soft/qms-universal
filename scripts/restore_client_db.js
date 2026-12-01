const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
const dumpPath = path.resolve('backups/pre_fresh_client_setup_2026-10-19T16-39-53-329Z/hospital_qms_2026-10-19T16-39-53-329Z.dump');

const env = {
  ...process.env,
  PGPASSWORD: creds.password
};

const pgRestore = 'C:\\Program Files\\PostgreSQL\\15\\bin\\pg_restore.exe';
const cmd = `"${pgRestore}" -h ${creds.host} -p ${creds.port} -U ${creds.user} -d ${creds.database} --clean --if-exists "${dumpPath}"`;

console.log('Restoring client database from backup...');
try {
  const out = execSync(cmd, { env, encoding: 'utf8', stdio: 'pipe' });
  console.log('Restore output:', out);
} catch (e) {
  // pg_restore returns non-zero if warnings (e.g. drop if exists on non-existent object) occur
  console.log('Restore finished with notice/warnings (expected for --clean):', e.stderr || e.message);
}

// Verify counts
const { Client } = require('../backend/node_modules/pg');
const client = new Client(creds);
async function verify() {
  await client.connect();
  const tCount = (await client.query('SELECT COUNT(*) FROM tickets')).rows[0].count;
  const cCount = (await client.query('SELECT COUNT(*) FROM counters')).rows[0].count;
  const dCount = (await client.query('SELECT COUNT(*) FROM departments')).rows[0].count;
  const dispCount = (await client.query('SELECT COUNT(*) FROM dispensers')).rows[0].count;
  const dispScreenCount = (await client.query('SELECT COUNT(*) FROM displays')).rows[0].count;
  console.log(`Verified Client Data:
    Tickets: ${tCount}
    Counters: ${cCount}
    Departments: ${dCount}
    Dispensers: ${dispCount}
    Displays: ${dispScreenCount}`);

  const t008 = (await client.query("SELECT id, ticket_number, status, department_id, assigned_counter_id, assigned_counter_number FROM tickets WHERE ticket_number LIKE '%008%'")).rows;
  console.log('Ticket 008 details:', t008);
  await client.end();
}
verify().catch(console.error);
