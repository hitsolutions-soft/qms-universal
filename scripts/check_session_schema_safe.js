/**
 * Read-only check that hospital_qms has session-renewal schema.
 * Loads credentials from ProgramData without printing secrets.
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('../backend/node_modules/pg');

const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
if (!fs.existsSync(credPath)) {
  console.error('MISSING_CREDENTIALS_FILE');
  process.exit(2);
}
const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));
const pool = new Pool({
  host: creds.host || '127.0.0.1',
  port: parseInt(creds.port || '5433', 10),
  user: creds.user || 'postgres',
  password: creds.password || '',
  database: 'hospital_qms'
});

(async () => {
  try {
    const db = await pool.query('SELECT current_database() AS n');
    if (db.rows[0].n !== 'hospital_qms') throw new Error('unexpected database ' + db.rows[0].n);

    const cols = await pool.query(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'user_refresh_tokens'
        AND column_name IN ('rotation_proof_hash', 'revocation_reason', 'family_id')
      ORDER BY 1
    `);
    const names = cols.rows.map((r) => r.column_name);
    const fam = await pool.query(`SELECT to_regclass('public.revoked_session_families') AS t`);
    const mig = await pool.query(`
      SELECT version FROM schema_migrations
      WHERE version IN ('025_session_revocation', '026_refresh_attempt_proof')
      ORDER BY 1
    `).catch(() => ({ rows: [] }));

    console.log(JSON.stringify({
      ok: names.includes('rotation_proof_hash')
        && names.includes('revocation_reason')
        && names.includes('family_id')
        && Boolean(fam.rows[0]?.t),
      columns: names,
      revoked_session_families: Boolean(fam.rows[0]?.t),
      migrations: mig.rows.map((r) => r.version)
    }, null, 2));
  } finally {
    await pool.end();
  }
})().catch((err) => {
  console.error('SCHEMA_CHECK_FAILED', err.message);
  process.exit(1);
});
