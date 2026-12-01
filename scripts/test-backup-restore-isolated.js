#!/usr/bin/env node
/**
 * Isolated backup/restore verification using disposable Peshawar data only.
 * Never touches Branch 1 credentials or hospital_qms@5433.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require(path.join(__dirname, '..', 'backend', 'node_modules', 'bcryptjs'));

const WORKSPACE = path.resolve(__dirname, '..');
const RUNTIME = path.join(WORKSPACE, '.peshawar-dev', 'runtime');
const CREDENTIALS = path.join(RUNTIME, 'credentials.json');
const BACKUP_DIR = path.join(RUNTIME, 'backups-disposable-test');

function fail(msg) {
  console.error('❌ ' + msg);
  process.exit(1);
}

if (!fs.existsSync(CREDENTIALS)) {
  fail('Missing isolated credentials. Run npm run dev:peshawar:init-db first.');
}
const creds = JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8'));
if (Number(creds.port) === 5433 || creds.database === 'hospital_qms') {
  fail('Refusing Branch 1 database target.');
}

process.env.QMS_PESHAWAR_DEV = '1';
process.env.QMS_RUNTIME_ROOT = RUNTIME;
process.env.TEST_BACKUP_DIR = BACKUP_DIR;
process.env.LOCAL_PG_HOST = creds.host;
process.env.LOCAL_PG_PORT = String(creds.port);
process.env.LOCAL_PG_DATABASE = creds.database;
process.env.LOCAL_PG_USER = creds.user;
process.env.LOCAL_PG_PASSWORD = creds.password;
process.env.QMS_DISABLE_CLOUD_SYNC = '1';

if (fs.existsSync(BACKUP_DIR)) {
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
}
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const { Pool } = require(path.join(WORKSPACE, 'backend', 'node_modules', 'pg'));
const backupHelper = require(path.join(WORKSPACE, 'backend', 'utils', 'backupHelper'));

let passed = 0;
let failed = 0;
function assert(cond, name, detail = '') {
  if (cond) {
    passed += 1;
    console.log('  ✅ ' + name);
  } else {
    failed += 1;
    console.error('  ❌ ' + name + (detail ? ' — ' + detail : ''));
  }
}

async function main() {
  console.log('\n🧪 Isolated backup/restore tests (disposable data only)');
  console.log(`   DB ${creds.database}@${creds.port}`);
  console.log(`   Backup dir ${BACKUP_DIR}\n`);

  const pool = new Pool({
    host: creds.host,
    port: Number(creds.port),
    database: creds.database,
    user: creds.user,
    password: creds.password,
  });

  const marker = crypto.randomBytes(4).toString('hex');
  const deptId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const ticketId = crypto.randomUUID();
  const username = `bak_user_${marker}`;
    const ticketNumber = `Z${marker.toUpperCase().slice(0, 4)}`;
  const hospitalName = `Backup Test Hospital ${marker}`;
  const passwordHash = await bcrypt.hash('TempPass123!', 8);

  try {
    const prefix = `Z${marker.slice(0, 2).toUpperCase()}`;
    await pool.query(`
      INSERT INTO departments (id, name, code, prefix, current_sequence, sequence_date, active)
      VALUES ($1, $2, $3, $4, 1, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE)
    `, [deptId, `Backup Dept ${marker}`, `BAK-${marker}`, prefix]);

    await pool.query(`
      INSERT INTO users (id, username, password, role, is_active, is_deleted, permissions)
      VALUES ($1, $2, $3, 'admin', TRUE, FALSE, '{}'::jsonb)
    `, [userId, username, passwordHash]);

    await pool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, patient_name, generated_at)
      VALUES ($1, $2, $3, 'waiting', 'Backup Patient', NOW())
    `, [ticketId, ticketNumber, deptId]);

    // Ensure system_settings row can be updated for hospital name marker
    const { rows: settingsRows } = await pool.query('SELECT id FROM system_settings LIMIT 1');
    if (settingsRows[0]) {
      await pool.query('UPDATE system_settings SET hospital_name = $1, updated_at = NOW() WHERE id = $2', [
        hospitalName, settingsRows[0].id
      ]);
    } else {
      await pool.query(`
        INSERT INTO system_settings (hospital_name, is_setup_complete, auto_call)
        VALUES ($1, FALSE, FALSE)
      `, [hospitalName]);
    }

    const backup = await backupHelper.createAndVerifyPreResetBackup({
      dal: { pool, getSystemSettings: async () => ({}) },
      dbConnection: pool,
      adminUser: { id: userId, username },
    });
    assert(backup.verified === true, 'Backup created and verified');
    assert(backup.ticketCount >= 1, 'Backup includes tickets');
    assert(backup.userCount >= 1, 'Backup includes users');
    assert(backup.settingsCount >= 1, 'Backup includes settings');
    assert(fs.existsSync(backup.filePath), 'Backup file exists under isolated dir');
    assert(backup.filePath.startsWith(BACKUP_DIR), 'Backup file is under disposable isolated directory');

    // Mutate / delete disposable records
    await pool.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.query('UPDATE system_settings SET hospital_name = $1', [`WIPED ${marker}`]);

    const { rows: goneTickets } = await pool.query('SELECT 1 FROM tickets WHERE id = $1', [ticketId]);
    assert(goneTickets.length === 0, 'Disposable ticket removed before restore');

    const restore = await backupHelper.restorePreResetBackup({
      filePath: backup.filePath,
      clientOrPool: pool,
    });
    assert(restore.success === true, 'Restore reports success');
    assert(restore.restoredTickets >= 1, 'Restore restored tickets');
    assert(restore.restoredUsers >= 1, 'Restore restored users');
    assert(restore.restoredSettings >= 1, 'Restore restored settings');

    const { rows: ticketCheck } = await pool.query(
      'SELECT ticket_number, patient_name FROM tickets WHERE id = $1', [ticketId]
    );
    assert(ticketCheck[0]?.ticket_number === ticketNumber, 'Restored ticket number matches');
    assert(ticketCheck[0]?.patient_name === 'Backup Patient', 'Restored ticket patient matches');

    const { rows: userCheck } = await pool.query(
      'SELECT username, role FROM users WHERE id = $1', [userId]
    );
    assert(userCheck[0]?.username === username, 'Restored user username matches');
    assert(userCheck[0]?.role === 'admin', 'Restored user role matches');

    const { rows: settingsCheck } = await pool.query('SELECT hospital_name FROM system_settings LIMIT 1');
    assert(settingsCheck[0]?.hospital_name === hospitalName, 'Restored settings hospital_name matches', settingsCheck[0]?.hospital_name);

    // Cleanup disposable rows (leave other isolated DB data alone)
    await pool.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.query('DELETE FROM departments WHERE id = $1', [deptId]);
  } finally {
    await pool.end();
    try { fs.rmSync(BACKUP_DIR, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('❌ Backup/restore isolated test crashed:', err);
  process.exit(1);
});
